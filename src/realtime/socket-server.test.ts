import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, Server as HttpServer } from "node:http";
import { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { io as connect, Socket } from "socket.io-client";
import type { Redis } from "ioredis";
import { buildSocketServer } from "./socket-server.js";
import { InMemoryGdsRepository } from "../gds/repository.js";

const SECRET = "test-secret";

// the socket server only uses get/set on Redis
function fakeRedis(): Redis {
  const store = new Map<string, string>();
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    },
  } as unknown as Redis;
}

let httpServer: HttpServer;
let url: string;
let clock: number;
let repo: InMemoryGdsRepository;
let gdId: string;
const clients: Socket[] = [];

function client(userId: string): Socket {
  const s = connect(url, { auth: { token: jwt.sign({ sub: userId }, SECRET) }, transports: ["websocket"] });
  clients.push(s);
  return s;
}

function next<T>(s: Socket, event: string): Promise<T> {
  return new Promise((resolve) => s.once(event, resolve));
}

beforeEach(async () => {
  clock = 1_000_000;
  repo = new InMemoryGdsRepository();
  const gd = await repo.create({
    organizerUserId: "org-1",
    topic: "t",
    scheduledAt: new Date().toISOString(),
    durationMins: 10,
    entryFeeCents: 0,
  });
  gdId = gd.id;
  await repo.createParticipant(gdId, "p-1");

  httpServer = createServer();
  buildSocketServer({ httpServer, redis: fakeRedis(), gdsRepository: repo, jwtSecret: SECRET, now: () => clock });
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await new Promise((r) => httpServer.close(r));
});

describe("GD live room", () => {
  it("keeps people who haven't joined the GD out of the room", async () => {
    const outsider = client("stranger");
    const denied = next<{ reason: string }>(outsider, "join_denied");
    outsider.emit("join_gd", { gdId });
    expect((await denied).reason).toBe("not_a_participant");
  });

  it("times a turn on the server and tells everyone when it ends", async () => {
    const speaker = client("p-1");
    const organizer = client("org-1");
    for (const s of [speaker, organizer]) {
      const joined = next(s, "speaking_state");
      s.emit("join_gd", { gdId });
      await joined;
    }

    const started = next<{ speakers: { userId: string; speakingSince: number }[] }>(organizer, "speaking_state");
    speaker.emit("speak_start", { gdId });
    expect((await started).speakers).toEqual([expect.objectContaining({ userId: "p-1", speakingSince: 1_000_000 })]);

    clock += 7_400;
    const stopped = next<{ speakers: unknown[] }>(organizer, "speaking_state");
    // whatever the browser claims, the server counts the 7 seconds it measured
    speaker.emit("speak_stop", { gdId, elapsedSeconds: 0 });
    expect((await stopped).speakers).toEqual([]);
    expect((await repo.getParticipant(gdId, "p-1"))?.spokenSeconds).toBe(7);
  });

  it("ends a turn when the speaker disconnects", async () => {
    const speaker = client("p-1");
    const organizer = client("org-1");
    for (const s of [speaker, organizer]) {
      const joined = next(s, "speaking_state");
      s.emit("join_gd", { gdId });
      await joined;
    }
    const started = next(organizer, "speaking_state");
    speaker.emit("speak_start", { gdId });
    await started;

    clock += 3_000;
    const stopped = next<{ speakers: unknown[] }>(organizer, "speaking_state");
    speaker.close();
    expect((await stopped).speakers).toEqual([]);
    expect((await repo.getParticipant(gdId, "p-1"))?.spokenSeconds).toBe(3);
  });
});
