import { Server as HttpServer } from "node:http";
import { Server as SocketIoServer, Socket } from "socket.io";
import jwt from "jsonwebtoken";
import { Redis } from "ioredis";
import { GdsRepository } from "../gds/repository.js";
import { applySpeakStop, canStartSpeaking, computeConstants, shouldWarn, SpeakerState } from "./speaking-rules.js";
import { logger } from "../logger.js";

interface AuthedSocket extends Socket {
  data: { userId: string };
}

function redisKey(gdId: string, userId: string): string {
  return `gd:${gdId}:speaker:${userId}`;
}

async function loadSpeakerState(redis: Redis, gdId: string, userId: string): Promise<SpeakerState> {
  const raw = await redis.get(redisKey(gdId, userId));
  if (!raw) return { userId, spokenSeconds: 0, mutedUntilTs: null, lastWarningAt: null };
  return JSON.parse(raw) as SpeakerState;
}

async function saveSpeakerState(redis: Redis, gdId: string, state: SpeakerState): Promise<void> {
  // TTL well beyond any realistic GD length -- just a safety net against orphaned keys, not a
  // correctness requirement (the gd-end flow reads a live snapshot before this would ever expire)
  await redis.set(redisKey(gdId, state.userId), JSON.stringify(state), "EX", 24 * 60 * 60);
}

async function currentSpeakerIds(redis: Redis, gdId: string): Promise<string[]> {
  const raw = await redis.get(`gd:${gdId}:current-speakers`);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

async function setCurrentSpeakerIds(redis: Redis, gdId: string, ids: string[]): Promise<void> {
  await redis.set(`gd:${gdId}:current-speakers`, JSON.stringify(ids), "EX", 24 * 60 * 60);
}

export interface BuildSocketServerDeps {
  httpServer: HttpServer;
  redis: Redis;
  gdsRepository: GdsRepository;
  jwtSecret: string;
  now?: () => number;
}

// Socket.IO doesn't traverse gateway-core's HTTP middleware chain, so this is the one place in
// the whole project that verifies a JWT directly rather than trusting a gateway-forwarded
// header -- a deliberate, narrow exception, not a pattern to copy into any REST route.
export function buildSocketServer(deps: BuildSocketServerDeps): SocketIoServer {
  const now = deps.now ?? (() => Date.now());
  const io = new SocketIoServer(deps.httpServer, { cors: { origin: "*" } });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) return next(new Error("missing auth token"));
    try {
      const decoded = jwt.verify(token, deps.jwtSecret) as { sub: string };
      (socket as AuthedSocket).data = { userId: decoded.sub };
      next();
    } catch {
      next(new Error("invalid or expired token"));
    }
  });

  io.on("connection", (socket) => {
    const authedSocket = socket as AuthedSocket;
    const userId = authedSocket.data.userId;

    socket.on("join_gd", async (payload: { gdId?: string }) => {
      const gdId = payload?.gdId;
      if (!gdId) return;
      socket.join(`gd:${gdId}`);
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd) return;
      const speakers = await currentSpeakerIds(deps.redis, gdId);
      const constants = computeConstants(gd.durationMins);
      const states = await Promise.all(speakers.map((id) => loadSpeakerState(deps.redis, gdId, id)));
      socket.emit("speaking_state", {
        speakers: states.map((s) => ({ userId: s.userId, spokenSeconds: s.spokenSeconds, limitSeconds: constants.maxSpeakPerUserSec })),
      });
    });

    socket.on("speak_start", async (payload: { gdId?: string }) => {
      const gdId = payload?.gdId;
      if (!gdId) return;
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd) return;

      const constants = computeConstants(gd.durationMins);
      const state = await loadSpeakerState(deps.redis, gdId, userId);
      const speakers = await currentSpeakerIds(deps.redis, gdId);
      const result = canStartSpeaking(state, speakers.length, constants, now());
      if (!result.allowed) {
        socket.emit("speak_denied", { reason: result.reason });
        return;
      }

      const nextSpeakers = Array.from(new Set([...speakers, userId]));
      await setCurrentSpeakerIds(deps.redis, gdId, nextSpeakers);
      await saveSpeakerState(deps.redis, gdId, { ...state, lastWarningAt: null });

      const states = await Promise.all(nextSpeakers.map((id) => loadSpeakerState(deps.redis, gdId, id)));
      io.to(`gd:${gdId}`).emit("speaking_state", {
        speakers: states.map((s) => ({ userId: s.userId, spokenSeconds: s.spokenSeconds, limitSeconds: constants.maxSpeakPerUserSec })),
      });
    });

    socket.on("speak_tick", async (payload: { gdId?: string; elapsedSeconds?: number }) => {
      const gdId = payload?.gdId;
      const elapsedSeconds = payload?.elapsedSeconds ?? 1;
      if (!gdId) return;
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd) return;

      const constants = computeConstants(gd.durationMins);
      const state = await loadSpeakerState(deps.redis, gdId, userId);
      const projectedSeconds = state.spokenSeconds + elapsedSeconds;

      if (shouldWarn(projectedSeconds, constants, state.lastWarningAt !== null)) {
        socket.emit("speak_warning", { secondsLeft: Math.max(0, constants.maxSpeakPerUserSec - projectedSeconds) });
        await saveSpeakerState(deps.redis, gdId, { ...state, lastWarningAt: now() });
      }

      if (projectedSeconds >= constants.maxSpeakPerUserSec) {
        await forceStopSpeaking(io, deps, gdId, userId, elapsedSeconds, constants, now());
      } else {
        await saveSpeakerState(deps.redis, gdId, { ...state, spokenSeconds: projectedSeconds });
        await deps.gdsRepository.setSpokenSeconds(gdId, userId, projectedSeconds);
      }
    });

    socket.on("speak_stop", async (payload: { gdId?: string; elapsedSeconds?: number }) => {
      const gdId = payload?.gdId;
      if (!gdId) return;
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd) return;
      const constants = computeConstants(gd.durationMins);
      await forceStopSpeaking(io, deps, gdId, userId, payload?.elapsedSeconds ?? 0, constants, now());
    });

    socket.on("remove", async (payload: { gdId?: string; userId?: string }) => {
      const gdId = payload?.gdId;
      const targetUserId = payload?.userId;
      if (!gdId || !targetUserId) return;
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd || gd.organizerUserId !== userId) return;

      await deps.gdsRepository.removeParticipant(gdId, targetUserId);
      const speakers = await currentSpeakerIds(deps.redis, gdId);
      await setCurrentSpeakerIds(deps.redis, gdId, speakers.filter((id) => id !== targetUserId));
      io.to(`gd:${gdId}`).emit("removed", { userId: targetUserId });
    });
  });

  return io;
}

async function forceStopSpeaking(
  io: SocketIoServer,
  deps: BuildSocketServerDeps,
  gdId: string,
  userId: string,
  elapsedSeconds: number,
  constants: ReturnType<typeof computeConstants>,
  nowMs: number,
): Promise<void> {
  const state = await loadSpeakerState(deps.redis, gdId, userId);
  const result = applySpeakStop(state.spokenSeconds, elapsedSeconds, constants, nowMs);

  const speakers = await currentSpeakerIds(deps.redis, gdId);
  await setCurrentSpeakerIds(deps.redis, gdId, speakers.filter((id) => id !== userId));
  await saveSpeakerState(deps.redis, gdId, {
    userId,
    spokenSeconds: result.spokenSeconds,
    mutedUntilTs: result.mutedUntilTs,
    lastWarningAt: null,
  });
  await deps.gdsRepository.setSpokenSeconds(gdId, userId, result.spokenSeconds);

  if (result.exceededLimit && result.mutedUntilTs) {
    io.to(`gd:${gdId}`).emit("muted", { userId, mutedUntilTs: result.mutedUntilTs });
    logger.info({ gdId, userId, mutedUntilTs: result.mutedUntilTs }, "speaker muted for exceeding time limit");
  }
}
