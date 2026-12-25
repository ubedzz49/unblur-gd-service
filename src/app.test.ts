import { describe, it, expect } from "vitest";
import { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { InMemoryGdsRepository } from "./gds/repository.js";
import { FakeUserClient } from "./users/client.js";
import { FakePaymentClient } from "./payments/client.js";
import { FakeMeetingClient } from "./meetings/client.js";
import { FakeNotificationClient } from "./notifications/client.js";
import { FakeAiNotesClient } from "./ainotes/client.js";
import { FakeAuditLogClient } from "./admin/audit-log-client.js";

const TOKEN = "test-internal-token";

function build() {
  const gdsRepository = new InMemoryGdsRepository();
  const userClient = new FakeUserClient();
  const paymentClient = new FakePaymentClient();
  const meetingClient = new FakeMeetingClient();
  const notificationClient = new FakeNotificationClient();
  const aiNotesClient = new FakeAiNotesClient();
  const auditLogClient = new FakeAuditLogClient();
  const app = buildApp(gdsRepository, userClient, paymentClient, meetingClient, notificationClient, aiNotesClient, TOKEN, auditLogClient);
  return { app, gdsRepository, userClient, paymentClient, meetingClient, notificationClient, aiNotesClient, auditLogClient };
}

async function createGd(app: FastifyInstance, organizerUserId: string, overrides: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: "/gds",
    headers: { "x-user-id": organizerUserId },
    payload: {
      topic: "Should social media be regulated?",
      scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
      durationMins: 30,
      entryFeeCents: 1000,
      ...overrides,
    },
  });
}

describe("GET /gds/eligibility", () => {
  it("returns eligibility from user service", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const res = await app.inject({ method: "GET", url: "/gds/eligibility", headers: { "x-user-id": "org-1" } });
    expect(res.json()).toEqual({ canOrganizeGD: true, canAttendGD: false });
  });
});

describe("POST /gds", () => {
  it("blocks creation when not eligible to organize", async () => {
    const { app } = build();
    const res = await createGd(app, "org-1");
    expect(res.statusCode).toBe(403);
  });

  it("charges the organizer fee and creates the gd when eligible", async () => {
    const { app, userClient, paymentClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const res = await createGd(app, "org-1");
    expect(res.statusCode).toBe(201);
    expect(res.json().organizerPaymentId).toBeTruthy();
    expect(paymentClient.collectCalls).toHaveLength(1);
    expect(paymentClient.collectCalls[0].type).toBe("gd_organizer");
  });
});

describe("POST /gds/:id/join", () => {
  it("blocks a user not eligible to attend", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });
    expect(res.statusCode).toBe(403);
  });

  it("collects the entry fee, crediting the organizer as recipient", async () => {
    const { app, userClient, paymentClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().paymentId).toBeTruthy();
    const entryCall = paymentClient.collectCalls.find((c) => c.type === "gd_entry");
    expect(entryCall?.recipientUserId).toBe("org-1");
  });

  it("blocks the organizer from joining their own gd as a participant", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "org-1" } });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /gds/:id", () => {
  it("tells the caller whether they joined", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const gdId = (await createGd(app, "org-1")).json().id;
    await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });

    const mine = await app.inject({ method: "GET", url: `/gds/${gdId}`, headers: { "x-user-id": "attendee-1" } });
    const other = await app.inject({ method: "GET", url: `/gds/${gdId}`, headers: { "x-user-id": "someone-else" } });
    expect(mine.json().viewerJoined).toBe(true);
    expect(other.json().viewerJoined).toBe(false);
  });

  it("does not count a removed participant as joined", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const gdId = (await createGd(app, "org-1")).json().id;
    await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });
    await app.inject({ method: "POST", url: `/gds/${gdId}/remove`, headers: { "x-user-id": "org-1" }, payload: { userId: "attendee-1" } });

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}`, headers: { "x-user-id": "attendee-1" } });
    expect(res.json().viewerJoined).toBe(false);
  });
});

describe("GET /gds/:id/join-url", () => {
  it("creates the room lazily and stores join_url", async () => {
    const { app, userClient, meetingClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "org-1" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().joinUrl).toContain("fake-room");
    expect(meetingClient.createCalls).toHaveLength(1);
  });

  it("gives each caller their own link to the one room", async () => {
    const { app, userClient, meetingClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const gdId = (await createGd(app, "org-1")).json().id;

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "org-1" } });
    expect(res.json().joinUrl).toContain("fake-token-org-1");
    expect(meetingClient.mintCalls).toEqual([{ providerRoomId: "fake-room-1", userId: "org-1" }]);
  });

  it("never puts the room link in the GD list or detail, only whether a room exists", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const gdId = (await createGd(app, "org-1")).json().id;
    await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "org-1" } });

    const detail = await app.inject({ method: "GET", url: `/gds/${gdId}`, headers: { "x-user-id": "stranger" } });
    const list = await app.inject({ method: "GET", url: "/gds?upcoming=true", headers: { "x-user-id": "stranger" } });

    for (const body of [detail.json(), list.json()[0]]) {
      expect(body).not.toHaveProperty("joinUrl");
      expect(body).not.toHaveProperty("providerRoomId");
      expect(body.hasRoom).toBe(true);
    }
  });

  it("falls back to the shared link when a personal one can't be minted", async () => {
    const { app, userClient, meetingClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const gdId = (await createGd(app, "org-1")).json().id;
    meetingClient.failMint = true;

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "org-1" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().joinUrl).toBe("https://meet.fake/fake-room-1");
  });

  it("403s a non-participant, non-organizer", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "stranger" } });
    expect(res.statusCode).toBe(403);
  });
});

describe("POST /gds/:id/remove", () => {
  it("only the organizer can remove", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;
    await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });

    const res = await app.inject({
      method: "POST",
      url: `/gds/${gdId}/remove`,
      headers: { "x-user-id": "attendee-1" },
      payload: { userId: "attendee-1" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("removes a participant and notifies them", async () => {
    const { app, userClient, notificationClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;
    await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });

    const res = await app.inject({
      method: "POST",
      url: `/gds/${gdId}/remove`,
      headers: { "x-user-id": "org-1" },
      payload: { userId: "attendee-1" },
    });
    expect(res.statusCode).toBe(200);
    expect(notificationClient.calls.some((c) => c.userId === "attendee-1" && c.type === "gd_removed")).toBe(true);
  });
});

describe("voting and results", () => {
  async function setupCompletedGd() {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-a", { canOrganizeGD: false, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-b", { canOrganizeGD: false, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("voter-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(ctx.app, "org-1", { entryFeeCents: 0 });
    const gdId = createRes.json().id;
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-a" } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-b" } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "voter-1" } });
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 120);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-b", 60);
    await ctx.app.inject({
      method: "POST",
      url: `/internal/gds/${gdId}/complete`,
      headers: { "x-internal-service-token": TOKEN },
    });
    return { ...ctx, gdId };
  }

  it("rejects voting before the gd is completed", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({
      method: "POST",
      url: `/gds/${gdId}/vote`,
      headers: { "x-user-id": "voter-1" },
      payload: { firstUserId: "a", secondUserId: "b", thirdUserId: "c" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("accepts a vote once completed, rejects a second vote from the same user", async () => {
    const { app, gdId } = await setupCompletedGd();
    const payload = { firstUserId: "speaker-a", secondUserId: "speaker-b", thirdUserId: "org-1" };
    const first = await app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "voter-1" }, payload });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "voter-1" }, payload });
    expect(second.statusCode).toBe(409);
  });

  it("computes results using the 1800/spokenSeconds formula and ranks by points", async () => {
    const { app, gdId } = await setupCompletedGd();
    await app.inject({
      method: "POST",
      url: `/gds/${gdId}/vote`,
      headers: { "x-user-id": "voter-1" },
      payload: { firstUserId: "speaker-a", secondUserId: "speaker-b", thirdUserId: "org-1" },
    });

    const res = await app.inject({ method: "GET", url: `/gds/${gdId}/results`, headers: { "x-user-id": "voter-1" } });
    const results = res.json().results;
    // 30min gd = 1800s total. speaker-a: 1800/120 = 15. speaker-b (2nd, 0.5x): 1800/60*0.5 = 15.
    const byUser = Object.fromEntries(results.map((r: { userId: string; points: number }) => [r.userId, r.points]));
    expect(byUser["speaker-a"]).toBe(15);
    expect(byUser["speaker-b"]).toBe(15);
  });

  it("only lets people in the gd vote, for other people in it, once each", async () => {
    const { app, gdId } = await setupCompletedGd();
    const vote = (user: string, payload: Record<string, string>) =>
      app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": user }, payload });
    expect((await vote("outsider", { firstUserId: "speaker-a" })).statusCode).toBe(403);
    expect((await vote("voter-1", { firstUserId: "voter-1" })).statusCode).toBe(400);
    expect((await vote("voter-1", { firstUserId: "speaker-a", secondUserId: "speaker-a" })).statusCode).toBe(400);
    expect((await vote("voter-1", { firstUserId: "stranger" })).statusCode).toBe(400);
    expect((await vote("voter-1", { firstUserId: "speaker-a", thirdUserId: "speaker-b" })).statusCode).toBe(400);
    // a small group can rank fewer than three
    expect((await vote("voter-1", { firstUserId: "speaker-a" })).statusCode).toBe(201);
  });

  it("lists who took part, and whether the viewer has voted, to members only", async () => {
    const { app, gdId } = await setupCompletedGd();
    const list = (user: string) => app.inject({ method: "GET", url: `/gds/${gdId}/participants`, headers: { "x-user-id": user } });
    expect((await list("outsider")).statusCode).toBe(403);
    const before = (await list("voter-1")).json();
    expect(before.organizerUserId).toBe("org-1");
    expect(before.participants.map((p: { userId: string }) => p.userId).sort()).toEqual(["speaker-a", "speaker-b", "voter-1"]);
    expect(before.viewerVoted).toBe(false);
    await app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "voter-1" }, payload: { firstUserId: "speaker-a" } });
    expect((await list("voter-1")).json().viewerVoted).toBe(true);
  });

  it("credits minutes_listener to every attendee right at completion, before any voting happens", async () => {
    const { userClient } = await setupCompletedGd();
    // setupCompletedGd calls /internal/gds/:id/complete with zero votes cast yet -- voting opens
    // for N hours AFTER a gd ends per the spec, so completion must not depend on votes existing
    expect(userClient.minutesListenerCalls.some((c) => c.userId === "speaker-a" && c.minutes === 30)).toBe(true);
    expect(userClient.minutesListenerCalls.some((c) => c.userId === "speaker-b" && c.minutes === 30)).toBe(true);
  });
});

describe("POST /internal/gds/:id/tally-points", () => {
  it("rejects without a valid internal token", async () => {
    const { app } = build();
    const res = await app.inject({ method: "POST", url: "/internal/gds/does-not-exist/tally-points" });
    expect(res.statusCode).toBe(401);
  });

  it("refuses to tally before the gd is completed", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    expect(res.statusCode).toBe(409);
  });

  it("tallies votes cast after completion and credits gd_points to the top speakers only", async () => {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-a", { canOrganizeGD: false, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-b", { canOrganizeGD: false, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("voter-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(ctx.app, "org-1", { entryFeeCents: 0 });
    const gdId = createRes.json().id;
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-a" } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-b" } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "voter-1" } });
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 120);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-b", 60);

    // complete FIRST, with zero votes -- matches the real flow (voting opens after completion)
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/complete`, headers: { "x-internal-service-token": TOKEN } });
    expect(ctx.userClient.gdPointsCalls).toHaveLength(0);

    // votes arrive during the post-completion voting window
    await ctx.app.inject({
      method: "POST",
      url: `/gds/${gdId}/vote`,
      headers: { "x-user-id": "voter-1" },
      payload: { firstUserId: "speaker-a", secondUserId: "speaker-b", thirdUserId: "org-1" },
    });

    const res = await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    expect(res.statusCode).toBe(200);
    expect(ctx.userClient.gdPointsCalls.some((c) => c.userId === "speaker-a" && c.points === 15)).toBe(true);
    expect(ctx.userClient.gdPointsCalls.some((c) => c.userId === "speaker-b" && c.points === 15)).toBe(true);

    // re-running is a no-op, doesn't double-credit
    ctx.userClient.gdPointsCalls.length = 0;
    const second = await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    expect(second.json().alreadyTallied).toBe(true);
    expect(ctx.userClient.gdPointsCalls).toHaveLength(0);
  });
});

describe("tally when everyone has voted", () => {
  it("credits points as soon as the last person in the room votes, once", async () => {
    const ctx = build();
    for (const id of ["org-1", "speaker-a", "speaker-b"]) ctx.userClient.eligibilityByUser.set(id, { canOrganizeGD: true, canAttendGD: true });
    const gdId = (await createGd(ctx.app, "org-1", { entryFeeCents: 0 })).json().id;
    for (const id of ["speaker-a", "speaker-b"]) await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": id } });
    await ctx.gdsRepository.setSpokenSeconds(gdId, "org-1", 90);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 120);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-b", 60);
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/complete`, headers: { "x-internal-service-token": TOKEN } });

    const vote = (voter: string, first: string) =>
      ctx.app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": voter }, payload: { firstUserId: first } });
    await vote("speaker-a", "org-1");
    await vote("speaker-b", "org-1");
    expect(ctx.userClient.gdPointsCalls).toHaveLength(0); // the organiser hasn't voted yet
    await vote("org-1", "speaker-a");
    // 30 min = 1800s: organiser ranked 1st twice at 90s spoken = 2 x 20; speaker-a once at 120s = 15
    expect(ctx.userClient.gdPointsCalls).toEqual(expect.arrayContaining([{ userId: "org-1", points: 40 }, { userId: "speaker-a", points: 15 }]));

    ctx.userClient.gdPointsCalls.length = 0;
    const again = await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    expect(again.json().alreadyTallied).toBe(true);
    await ctx.app.inject({ method: "POST", url: "/internal/gds/sweep", headers: { "x-internal-service-token": TOKEN } });
    expect(ctx.userClient.gdPointsCalls).toHaveLength(0);
  });

  it("gives the GD back to the sweep when crediting points fails", async () => {
    const ctx = build();
    for (const id of ["org-1", "speaker-a"]) ctx.userClient.eligibilityByUser.set(id, { canOrganizeGD: true, canAttendGD: true });
    const gdId = (await createGd(ctx.app, "org-1", { entryFeeCents: 0 })).json().id;
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-a" } });
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 60);
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/complete`, headers: { "x-internal-service-token": TOKEN } });
    const real = ctx.userClient.incrementGdPoints.bind(ctx.userClient);
    ctx.userClient.incrementGdPoints = async () => {
      throw new Error("user-service down");
    };
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "org-1" }, payload: { firstUserId: "speaker-a" } });
    const voted = await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "speaker-a" }, payload: { firstUserId: "org-1" } });
    expect(voted.statusCode).toBe(201); // the vote stands even though the tally failed

    ctx.userClient.incrementGdPoints = real;
    const retry = await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    expect(retry.json().alreadyTallied).toBe(false);
    expect(ctx.userClient.gdPointsCalls.map((c) => c.userId)).toContain("speaker-a");
  });
});

describe("organiser speaking time", () => {
  it("stores the organiser's speaking time and counts votes for them", async () => {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-a", { canOrganizeGD: false, canAttendGD: true });
    const gdId = (await createGd(ctx.app, "org-1", { entryFeeCents: 0 })).json().id;
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-a" } });

    const spoke = await ctx.app.inject({
      method: "POST",
      url: `/internal/gds/${gdId}/participants/org-1/spoken-seconds`,
      headers: { "x-internal-service-token": TOKEN },
      payload: { spokenSeconds: 90 },
    });
    expect(spoke.statusCode).toBe(200);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 60);

    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/complete`, headers: { "x-internal-service-token": TOKEN } });
    const list = await ctx.app.inject({ method: "GET", url: `/gds/${gdId}/participants`, headers: { "x-user-id": "speaker-a" } });
    expect(list.json().organizerSpokenSeconds).toBe(90);

    await ctx.app.inject({
      method: "POST",
      url: `/gds/${gdId}/vote`,
      headers: { "x-user-id": "speaker-a" },
      payload: { firstUserId: "org-1" },
    });
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });
    // 30 min GD = 1800s, organiser spoke 90s, ranked first: 1800 / 90 = 20
    expect(ctx.userClient.gdPointsCalls).toContainEqual({ userId: "org-1", points: 20 });
  });

  it("ignores a speaking time for someone who is neither organiser nor participant", async () => {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    const gdId = (await createGd(ctx.app, "org-1", { entryFeeCents: 0 })).json().id;
    await ctx.gdsRepository.setSpokenSeconds(gdId, "stranger", 50);
    expect((await ctx.gdsRepository.findById(gdId))?.organizerSpokenSeconds).toBe(0);
  });
});

describe("GET /internal/users/:userId/gd-stats", () => {
  it("sums discussions, organised GDs, top-3 finishes, speaking time and points", async () => {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("speaker-a", { canOrganizeGD: false, canAttendGD: true });
    const gdId = (await createGd(ctx.app, "org-1", { entryFeeCents: 0 })).json().id;
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "speaker-a" } });
    await ctx.gdsRepository.setSpokenSeconds(gdId, "org-1", 90);
    await ctx.gdsRepository.setSpokenSeconds(gdId, "speaker-a", 60);
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/complete`, headers: { "x-internal-service-token": TOKEN } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "speaker-a" }, payload: { firstUserId: "org-1" } });
    await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/vote`, headers: { "x-user-id": "org-1" }, payload: { firstUserId: "speaker-a" } });
    await ctx.app.inject({ method: "POST", url: `/internal/gds/${gdId}/tally-points`, headers: { "x-internal-service-token": TOKEN } });

    const org = await ctx.app.inject({ method: "GET", url: "/internal/users/org-1/gd-stats", headers: { "x-internal-service-token": TOKEN } });
    expect(org.json()).toEqual({ discussions: 1, organised: 1, topThreeFinishes: 1, firstPlaces: 0, spokenSeconds: 90, points: 20 });
    const speaker = await ctx.app.inject({ method: "GET", url: "/internal/users/speaker-a/gd-stats", headers: { "x-internal-service-token": TOKEN } });
    expect(speaker.json()).toMatchObject({ discussions: 1, organised: 0, topThreeFinishes: 1, firstPlaces: 1, spokenSeconds: 60, points: 30 });
  });

  it("is zero for someone who never took part", async () => {
    const { app } = build();
    const res = await app.inject({ method: "GET", url: "/internal/users/nobody/gd-stats", headers: { "x-internal-service-token": TOKEN } });
    expect(res.json()).toEqual({ discussions: 0, organised: 0, topThreeFinishes: 0, firstPlaces: 0, spokenSeconds: 0, points: 0 });
  });

  it("needs the internal token", async () => {
    const { app } = build();
    const res = await app.inject({ method: "GET", url: "/internal/users/nobody/gd-stats" });
    expect(res.statusCode).toBe(401);
  });
});

describe("admin cancel", () => {
  it("requires admin role", async () => {
    const { app } = build();
    const res = await app.inject({ method: "POST", url: "/admin/gds/x/cancel", headers: { "x-user-id": "u1" } });
    expect(res.statusCode).toBe(403);
  });

  it("refunds the organizer and every participant, marks cancelled, and records an audit entry", async () => {
    const { app, userClient, paymentClient, auditLogClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    userClient.eligibilityByUser.set("attendee-1", { canOrganizeGD: false, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;
    await app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": "attendee-1" } });

    const res = await app.inject({
      method: "POST",
      url: `/admin/gds/${gdId}/cancel`,
      headers: { "x-user-id": "admin", "x-user-role": "admin", "x-user-username": "boss" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");
    expect(paymentClient.refundCalls).toHaveLength(2); // organizer fee + participant entry fee
    expect(auditLogClient.calls).toHaveLength(1);
    expect(auditLogClient.calls[0]).toMatchObject({ action: "cancel_gd", adminUsername: "boss", targetId: gdId });
  });

  it("allows a superadmin caller, not just admin", async () => {
    const { app, userClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: true });
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;

    const res = await app.inject({
      method: "POST",
      url: `/admin/gds/${gdId}/cancel`,
      headers: { "x-user-id": "super-1", "x-user-role": "superadmin" },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("POST /internal/gds/:id/complete", () => {
  it("rejects without a valid internal token", async () => {
    const { app } = build();
    const res = await app.inject({ method: "POST", url: "/internal/gds/does-not-exist/complete" });
    expect(res.statusCode).toBe(401);
  });

  it("marks completed, ends the room, and triggers ai notes for enabled participants", async () => {
    const { app, userClient, meetingClient, aiNotesClient } = build();
    userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    userClient.aiNotesEnabledUserIds.add("org-1");
    const createRes = await createGd(app, "org-1");
    const gdId = createRes.json().id;
    await app.inject({ method: "GET", url: `/gds/${gdId}/join-url`, headers: { "x-user-id": "org-1" } });

    const res = await app.inject({
      method: "POST",
      url: `/internal/gds/${gdId}/complete`,
      headers: { "x-internal-service-token": TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("completed");
    expect(meetingClient.endCalls).toHaveLength(1);
    expect(aiNotesClient.calls).toHaveLength(1);
    expect(aiNotesClient.calls[0].participantUserIds).toContain("org-1");
  });
});

describe("log level management", () => {
  it("rejects without a valid internal token", async () => {
    const { app } = build();
    const res = await app.inject({ method: "GET", url: "/internal/log-level" });
    expect(res.statusCode).toBe(401);
  });

  it("reads and changes the runtime log level, then resets it", async () => {
    const { app } = build();
    const get = await app.inject({ method: "GET", url: "/internal/log-level", headers: { "x-internal-service-token": TOKEN } });
    expect(get.json().level).toBe("info");

    const set = await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "debug" },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().level).toBe("debug");

    await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "info" },
    });
  });

  it("rejects an unrecognized level", async () => {
    const { app } = build();
    const res = await app.inject({
      method: "POST",
      url: "/internal/log-level",
      headers: { "x-internal-service-token": TOKEN },
      payload: { level: "verbose" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /internal/gds/sweep", () => {
  const sweep = (app: FastifyInstance) =>
    app.inject({ method: "POST", url: "/internal/gds/sweep", headers: { "x-internal-service-token": TOKEN } });

  async function gdWithTwoPeople(startOffsetMs: number) {
    const ctx = build();
    ctx.userClient.eligibilityByUser.set("org-1", { canOrganizeGD: true, canAttendGD: false });
    ctx.userClient.eligibilityByUser.set("p-1", { canOrganizeGD: false, canAttendGD: true });
    ctx.userClient.eligibilityByUser.set("p-2", { canOrganizeGD: false, canAttendGD: true });
    // created in the future (joining needs a scheduled GD), then moved to the wanted start
    const created = await createGd(ctx.app, "org-1", { durationMins: 30, entryFeeCents: 0 });
    const gdId = created.json().id as string;
    for (const user of ["p-1", "p-2"]) {
      await ctx.app.inject({ method: "POST", url: `/gds/${gdId}/join`, headers: { "x-user-id": user } });
    }
    const gd = (await ctx.gdsRepository.findById(gdId))!;
    (gd as { scheduledAt: string }).scheduledAt = new Date(Date.now() + startOffsetMs).toISOString();
    return { ...ctx, gdId };
  }

  it("needs the internal token", async () => {
    const { app } = build();
    expect((await app.inject({ method: "POST", url: "/internal/gds/sweep" })).statusCode).toBe(401);
  });

  it("leaves a GD that hasn't started alone", async () => {
    const { app, gdsRepository, gdId } = await gdWithTwoPeople(10 * 60_000);
    expect((await sweep(app)).json()).toMatchObject({ started: 0, completed: 0, tallied: 0 });
    expect((await gdsRepository.findById(gdId))!.status).toBe("scheduled");
  });

  it("marks a GD live once it starts", async () => {
    const { app, gdsRepository, gdId } = await gdWithTwoPeople(-5 * 60_000);
    expect((await sweep(app)).json()).toMatchObject({ started: 1, completed: 0 });
    expect((await gdsRepository.findById(gdId))!.status).toBe("live");
  });

  it("completes a GD whose time is up, credits listeners and opens voting", async () => {
    const { app, gdsRepository, userClient, notificationClient, gdId } = await gdWithTwoPeople(-31 * 60_000);
    expect((await sweep(app)).json()).toMatchObject({ completed: 1 });
    expect((await gdsRepository.findById(gdId))!.status).toBe("completed");
    expect(userClient.minutesListenerCalls).toEqual([
      { userId: "p-1", minutes: 30 },
      { userId: "p-2", minutes: 30 },
    ]);
    const voting = notificationClient.calls.filter((c) => c.type === "gd_voting_open");
    expect(voting.map((c) => c.userId).sort()).toEqual(["p-1", "p-2"]);
    // a second sweep doesn't complete it again
    expect((await sweep(app)).json()).toMatchObject({ completed: 0 });
    expect(userClient.minutesListenerCalls).toHaveLength(2);
  });

  it("tallies points once voting closes, exactly once, even with no votes", async () => {
    const { app, gdsRepository, gdId } = await gdWithTwoPeople(-31 * 60_000);
    await sweep(app); // completes
    expect((await sweep(app)).json()).toMatchObject({ tallied: 0 }); // voting still open
    const gd = (await gdsRepository.findById(gdId))!;
    (gd as { scheduledAt: string }).scheduledAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    expect((await sweep(app)).json()).toMatchObject({ tallied: 1 });
    expect((await sweep(app)).json()).toMatchObject({ tallied: 0 });
  });
});
