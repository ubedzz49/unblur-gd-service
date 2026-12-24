import { Server as HttpServer } from "node:http";
import { Server as SocketIoServer, Socket } from "socket.io";
import jwt from "jsonwebtoken";
import { Redis } from "ioredis";
import { GdsRepository } from "../gds/repository.js";
import {
  applySpeakStop,
  canStartSpeaking,
  computeConstants,
  elapsedTurnSeconds,
  mayTakePart,
  SpeakerState,
} from "./speaking-rules.js";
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
//
// Speaking time is measured here, not reported by the browser: speak_start stamps the turn,
// speak_stop (or a disconnect, or the cap timer) closes it and adds the elapsed seconds. The cap
// and warning timers live in this process; with more than one instance a turn still gets
// counted correctly on stop, only the automatic cut-off would need a shared scheduler.
export function buildSocketServer(deps: BuildSocketServerDeps): SocketIoServer {
  const now = deps.now ?? (() => Date.now());
  const io = new SocketIoServer(deps.httpServer, { cors: { origin: "*" } });
  const turnTimers = new Map<string, NodeJS.Timeout[]>();

  function clearTurnTimers(gdId: string, userId: string) {
    const key = `${gdId}:${userId}`;
    for (const t of turnTimers.get(key) ?? []) clearTimeout(t);
    turnTimers.delete(key);
  }

  async function broadcastState(gdId: string, maxSpeakPerUserSec: number) {
    const speakers = await currentSpeakerIds(deps.redis, gdId);
    const states = await Promise.all(speakers.map((id) => loadSpeakerState(deps.redis, gdId, id)));
    io.to(`gd:${gdId}`).emit("speaking_state", {
      speakers: states.map((st) => ({
        userId: st.userId,
        spokenSeconds: st.spokenSeconds,
        limitSeconds: maxSpeakPerUserSec,
        speakingSince: st.speakingSince ?? null,
      })),
      serverNow: now(),
    });
  }

  async function endTurn(gdId: string, userId: string) {
    clearTurnTimers(gdId, userId);
    const gd = await deps.gdsRepository.findById(gdId);
    if (!gd) return;
    const constants = computeConstants(gd.durationMins);
    const state = await loadSpeakerState(deps.redis, gdId, userId);
    if (!state.speakingSince) return;
    await forceStopSpeaking(io, deps, gdId, userId, elapsedTurnSeconds(state.speakingSince, now()), constants, now());
    await broadcastState(gdId, constants.maxSpeakPerUserSec);
  }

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
    const joinedGds = new Set<string>();

    async function allowed(gdId: string) {
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd) return null;
      const participant = gd.organizerUserId === userId ? null : await deps.gdsRepository.getParticipant(gdId, userId);
      return mayTakePart(gd, participant, userId) ? gd : null;
    }

    socket.on("join_gd", async (payload: { gdId?: string }) => {
      const gdId = payload?.gdId;
      if (!gdId) return;
      const gd = await allowed(gdId);
      if (!gd) {
        socket.emit("join_denied", { reason: "not_a_participant" });
        return;
      }
      socket.join(`gd:${gdId}`);
      joinedGds.add(gdId);
      const constants = computeConstants(gd.durationMins);
      const speakers = await currentSpeakerIds(deps.redis, gdId);
      const states = await Promise.all(speakers.map((id) => loadSpeakerState(deps.redis, gdId, id)));
      socket.emit("speaking_state", {
        speakers: states.map((st) => ({
          userId: st.userId,
          spokenSeconds: st.spokenSeconds,
          limitSeconds: constants.maxSpeakPerUserSec,
          speakingSince: st.speakingSince ?? null,
        })),
        serverNow: now(),
      });
    });

    socket.on("speak_start", async (payload: { gdId?: string }) => {
      const gdId = payload?.gdId;
      if (!gdId || !joinedGds.has(gdId)) return;
      const gd = await allowed(gdId);
      if (!gd) {
        socket.emit("speak_denied", { reason: "not_a_participant" });
        return;
      }

      const constants = computeConstants(gd.durationMins);
      const state = await loadSpeakerState(deps.redis, gdId, userId);
      if (state.speakingSince) return; // already holding the mic
      const speakers = await currentSpeakerIds(deps.redis, gdId);
      const result = canStartSpeaking(state, speakers.length, constants, now());
      if (!result.allowed) {
        socket.emit("speak_denied", { reason: result.reason });
        return;
      }

      await setCurrentSpeakerIds(deps.redis, gdId, Array.from(new Set([...speakers, userId])));
      await saveSpeakerState(deps.redis, gdId, { ...state, lastWarningAt: null, speakingSince: now() });

      // cut the turn off at the cap, and warn 10 seconds before it
      const remainingSec = Math.max(0, constants.maxSpeakPerUserSec - state.spokenSeconds);
      const timers = [setTimeout(() => void endTurn(gdId, userId), remainingSec * 1000)];
      if (remainingSec > 10) {
        timers.push(setTimeout(() => socket.emit("speak_warning", { secondsLeft: 10 }), (remainingSec - 10) * 1000));
      }
      turnTimers.set(`${gdId}:${userId}`, timers);

      await broadcastState(gdId, constants.maxSpeakPerUserSec);
    });

    socket.on("speak_stop", async (payload: { gdId?: string }) => {
      const gdId = payload?.gdId;
      if (!gdId || !joinedGds.has(gdId)) return;
      await endTurn(gdId, userId);
    });

    // a closed tab or dropped connection must not keep holding a speaking slot
    socket.on("disconnect", () => {
      for (const gdId of joinedGds) void endTurn(gdId, userId);
    });

    socket.on("remove", async (payload: { gdId?: string; userId?: string }) => {
      const gdId = payload?.gdId;
      const targetUserId = payload?.userId;
      if (!gdId || !targetUserId) return;
      const gd = await deps.gdsRepository.findById(gdId);
      if (!gd || gd.organizerUserId !== userId) return;

      await endTurn(gdId, targetUserId);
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
    speakingSince: null,
  });
  await deps.gdsRepository.setSpokenSeconds(gdId, userId, result.spokenSeconds);

  if (result.exceededLimit && result.mutedUntilTs) {
    io.to(`gd:${gdId}`).emit("muted", { userId, mutedUntilTs: result.mutedUntilTs });
    logger.info({ gdId, userId, mutedUntilTs: result.mutedUntilTs }, "speaker muted for exceeding time limit");
  }
}
