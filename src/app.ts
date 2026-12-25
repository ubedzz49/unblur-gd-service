import Fastify, { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InMemoryGdsRepository, Gd, GdsRepository, DuplicateParticipantError, DuplicateVoteError, speakingTimes } from "./gds/repository.js";
import { UserClient, FakeUserClient } from "./users/client.js";
import { PaymentClient, FakePaymentClient } from "./payments/client.js";
import { MeetingClient, FakeMeetingClient } from "./meetings/client.js";
import { NotificationClient, FakeNotificationClient } from "./notifications/client.js";
import { AiNotesClient, FakeAiNotesClient } from "./ainotes/client.js";
import { tallyPoints } from "./gds/points.js";
import { AuditLogClient, FakeAuditLogClient } from "./admin/audit-log-client.js";
import { logger } from "./logger.js";
import { clock } from "./clock.js";

// The stored room link opens the room for whoever holds it (with LiveKit it carries a guest
// token), so user-facing reads never include it: participants get their own link from
// join-url, which checks they joined first. hasRoom tells the UI whether a room exists yet.
export function toPublicGd(gd: Gd): Omit<Gd, "joinUrl" | "providerRoomId"> & { hasRoom: boolean } {
  const { joinUrl, providerRoomId: _providerRoomId, ...rest } = gd;
  return { ...rest, hasRoom: joinUrl !== null };
}

// how long after the scheduled end a personal join link still works
const JOIN_GRACE_MINS = 30;

interface CreateGdBody {
  topic?: string;
  scheduledAt?: string;
  durationMins?: number;
  entryFeeCents?: number;
}

interface VoteBody {
  firstUserId?: string;
  secondUserId?: string;
  thirdUserId?: string;
}

interface RemoveBody {
  userId?: string;
}

const DEFAULT_ORGANIZER_FEE_CENTS = Number(process.env.GD_ORGANIZER_FEE_CENTS ?? 30000);
// how long voting stays open after a GD ends before points are tallied
const VOTING_HOURS = Number(process.env.GD_VOTING_HOURS ?? 24);

export function buildApp(
  gdsRepository: GdsRepository = new InMemoryGdsRepository(),
  userClient: UserClient = new FakeUserClient(),
  paymentClient: PaymentClient = new FakePaymentClient(),
  meetingClient: MeetingClient = new FakeMeetingClient(),
  notificationClient: NotificationClient = new FakeNotificationClient(),
  aiNotesClient: AiNotesClient = new FakeAiNotesClient(),
  internalServiceToken: string | undefined = process.env.INTERNAL_SERVICE_TOKEN,
  auditLogClient: AuditLogClient = new FakeAuditLogClient(),
): FastifyInstance {
  const app = Fastify(
    process.env.NODE_ENV === "test"
      ? { logger: false }
      : { loggerInstance: logger as unknown as FastifyBaseLogger },
  );

  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith("/internal/")) return;
    const token = request.headers["x-internal-service-token"];
    if (!token || token !== internalServiceToken) {
      return reply.code(401).send({ error: "invalid internal service token" });
    }
  });

  const VALID_LOG_LEVELS = ["info", "debug", "error"];

  // runtime-mutable logging verbosity, no redeploy needed -- see src/logger.ts for the custom
  // info<debug<error severity ordering this project uses (not pino's default trace<debug<info<
  // warn<error<fatal). Gated the same as every other /internal/ route.
  app.get("/internal/log-level", async (_request, reply) => {
    return reply.send({ level: logger.level });
  });

  app.post<{ Body: { level?: string } }>("/internal/log-level", async (request, reply) => {
    const { level } = request.body ?? {};
    if (typeof level !== "string" || !VALID_LOG_LEVELS.includes(level)) {
      return reply.code(400).send({ error: `level must be one of ${VALID_LOG_LEVELS.join(", ")}` });
    }
    logger.level = level;
    request.log.info({ level }, "log level changed at runtime");
    return reply.send({ level: logger.level });
  });

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/internal/") || request.url === "/healthz") return;
    const userId = request.headers["x-user-id"];
    if (!userId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }
  });

  function requireAdminRole(request: FastifyRequest, reply: FastifyReply): boolean {
    const role = request.headers["x-user-role"];
    if (role !== "admin" && role !== "superadmin") {
      reply.code(403).send({ error: "admin access required" });
      return false;
    }
    return true;
  }

  app.get("/gds/eligibility", async (request) => {
    const userId = request.headers["x-user-id"] as string;
    return userClient.getEligibility(userId);
  });

  app.post<{ Body: CreateGdBody }>("/gds", async (request, reply) => {
    const organizerUserId = request.headers["x-user-id"] as string;
    const b = request.body ?? {};

    if (typeof b.topic !== "string" || b.topic.trim().length === 0) {
      return reply.code(400).send({ error: "topic is required" });
    }
    if (typeof b.scheduledAt !== "string" || Number.isNaN(new Date(b.scheduledAt).getTime())) {
      return reply.code(400).send({ error: "scheduledAt must be a valid date string" });
    }
    if (typeof b.durationMins !== "number" || b.durationMins <= 0) {
      return reply.code(400).send({ error: "durationMins must be a positive number" });
    }
    if (typeof b.entryFeeCents !== "number" || b.entryFeeCents < 0) {
      return reply.code(400).send({ error: "entryFeeCents must be a non-negative number" });
    }

    const eligibility = await userClient.getEligibility(organizerUserId);
    if (!eligibility.canOrganizeGD) {
      return reply.code(403).send({ error: "not eligible to organize a GD (100+ minutes resolved required)" });
    }

    // Payment Service's reference_id column is a UUID -- the gd row must exist first so its
    // real id can be the payment's referenceId, rather than a synthetic pre-creation key.
    const gd = await gdsRepository.create({
      organizerUserId,
      topic: b.topic.trim(),
      scheduledAt: b.scheduledAt,
      durationMins: b.durationMins,
      entryFeeCents: b.entryFeeCents,
    });

    const { paymentId } = await paymentClient.collectPayment({
      userId: organizerUserId,
      amountCents: DEFAULT_ORGANIZER_FEE_CENTS,
      type: "gd_organizer",
      referenceType: "gd",
      referenceId: gd.id,
    });
    await gdsRepository.update(gd.id, { organizerPaymentId: paymentId });

    request.log.info({ gdId: gd.id, organizerUserId, paymentId }, "gd created");
    return reply.code(201).send({ ...gd, organizerPaymentId: paymentId });
  });

  app.get<{ Querystring: { upcoming?: string; organizerUserId?: string } }>("/gds", async (request) => {
    const { upcoming, organizerUserId } = request.query ?? {};
    return (await gdsRepository.list({ upcoming: upcoming === "true", organizerUserId })).map(toPublicGd);
  });

  app.get<{ Params: { id: string } }>("/gds/:id", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string | undefined;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    // so the page shows the caller as joined after a reload, not the join button again
    const participant = userId ? await gdsRepository.getParticipant(gd.id, userId) : null;
    return { ...toPublicGd(gd), viewerJoined: participant !== null && participant.status !== "removed" };
  });

  app.post<{ Params: { id: string } }>("/gds/:id/join", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    if (gd.status !== "scheduled") return reply.code(409).send({ error: "gd is not open for joining" });
    if (gd.organizerUserId === userId) return reply.code(400).send({ error: "organizer cannot join their own gd as a participant" });

    const eligibility = await userClient.getEligibility(userId);
    if (!eligibility.canAttendGD) {
      return reply.code(403).send({ error: "not eligible to attend a gd (50+ minutes listener required)" });
    }

    let participant;
    try {
      participant = await gdsRepository.createParticipant(gd.id, userId);
    } catch (err) {
      if (err instanceof DuplicateParticipantError) {
        const existing = await gdsRepository.getParticipant(gd.id, userId);
        return reply.code(200).send(existing);
      }
      throw err;
    }

    if (gd.entryFeeCents > 0) {
      const { paymentId } = await paymentClient.collectPayment({
        userId,
        amountCents: gd.entryFeeCents,
        type: "gd_entry",
        referenceType: "gd_participant",
        referenceId: participant.id,
        recipientUserId: gd.organizerUserId,
      });
      await gdsRepository.attachParticipantPayment(participant.id, paymentId);
      participant = { ...participant, paymentId };
    }

    await notificationClient.notify({
      userId: gd.organizerUserId,
      type: "gd_participant_joined",
      referenceType: "gd",
      referenceId: gd.id,
      title: "New participant joined your GD",
    });

    request.log.info({ gdId: gd.id, userId }, "gd participant joined");
    return reply.code(201).send(participant);
  });

  app.get<{ Params: { id: string } }>("/gds/:id/join-url", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });

    const isOrganizer = gd.organizerUserId === userId;
    if (!isOrganizer) {
      const participant = await gdsRepository.getParticipant(gd.id, userId);
      if (!participant || participant.status === "removed") {
        return reply.code(403).send({ error: "must be a joined participant to get the join link" });
      }
    }

    let joinUrl = gd.joinUrl;
    let providerRoomId = gd.providerRoomId;
    if (!joinUrl) {
      const room = await meetingClient.createRoom(gd.id, gd.durationMins);
      await gdsRepository.setJoinUrl(gd.id, room.joinUrl, room.providerRoomId);
      joinUrl = room.joinUrl;
      providerRoomId = room.providerRoomId;
    }
    if (!providerRoomId) return reply.send({ joinUrl });

    // each caller gets their own link; the shared one is only a fallback if minting fails
    const expiresAt = new Date(
      new Date(gd.scheduledAt).getTime() + (gd.durationMins + JOIN_GRACE_MINS) * 60_000,
    ).toISOString();
    try {
      return reply.send({ joinUrl: await meetingClient.mintJoinToken(providerRoomId, joinUrl, userId, expiresAt) });
    } catch (err) {
      request.log.warn({ gdId: gd.id, err }, "minting a personal join link failed, sending the shared one");
      return reply.send({ joinUrl });
    }
  });

  app.post<{ Params: { id: string }; Body: RemoveBody }>("/gds/:id/remove", async (request, reply) => {
    const callerUserId = request.headers["x-user-id"] as string;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    if (gd.organizerUserId !== callerUserId) return reply.code(403).send({ error: "only the organizer can remove a participant" });

    const { userId } = request.body ?? {};
    if (typeof userId !== "string" || userId.length === 0) {
      return reply.code(400).send({ error: "userId is required" });
    }

    await gdsRepository.removeParticipant(gd.id, userId);
    await notificationClient.notify({
      userId,
      type: "gd_removed",
      referenceType: "gd",
      referenceId: gd.id,
      title: "You were removed from a GD",
    });
    request.log.info({ gdId: gd.id, removedUserId: userId }, "gd participant removed");
    return reply.send({ removed: true });
  });

  // Who was in the discussion: the organizer and everyone who joined and wasn't removed. Only
  // they can vote, and only for each other.
  async function roomMembers(gd: Gd) {
    const participants = (await gdsRepository.listParticipants(gd.id)).filter((p) => p.status !== "removed");
    return { participants, memberIds: new Set([gd.organizerUserId, ...participants.map((p) => p.userId)]) };
  }

  // The people a member can rank, and whether they've voted already. Members only.
  app.get<{ Params: { id: string } }>("/gds/:id/participants", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    const { participants, memberIds } = await roomMembers(gd);
    if (!memberIds.has(userId)) return reply.code(403).send({ error: "only people in this gd can see who took part" });
    const votes = await gdsRepository.listVotes(gd.id);
    return reply.send({
      organizerUserId: gd.organizerUserId,
      organizerSpokenSeconds: gd.organizerSpokenSeconds,
      participants: participants.map((p) => ({ userId: p.userId, spokenSeconds: p.spokenSeconds })),
      viewerVoted: votes.some((v) => v.voterUserId === userId),
    });
  });

  app.post<{ Params: { id: string }; Body: VoteBody }>("/gds/:id/vote", async (request, reply) => {
    const voterUserId = request.headers["x-user-id"] as string;
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    if (gd.status !== "completed") return reply.code(409).send({ error: "voting is only open once the gd has ended" });

    const { memberIds } = await roomMembers(gd);
    if (!memberIds.has(voterUserId)) return reply.code(403).send({ error: "only people in this gd can vote" });

    // 1st is required; 2nd and 3rd are optional so a small group can still vote
    const { firstUserId, secondUserId, thirdUserId } = request.body ?? {};
    const picks = [firstUserId, secondUserId, thirdUserId];
    if (!firstUserId || (thirdUserId && !secondUserId)) {
      return reply.code(400).send({ error: "pick at least a 1st place, in order" });
    }
    const chosen = picks.filter((p): p is string => !!p);
    if (new Set(chosen).size !== chosen.length) return reply.code(400).send({ error: "pick a different person for each place" });
    if (chosen.includes(voterUserId)) return reply.code(400).send({ error: "you can't vote for yourself" });
    if (chosen.some((p) => !memberIds.has(p))) return reply.code(400).send({ error: "you can only vote for people in this gd" });

    try {
      for (const [i, votedUserId] of chosen.entries()) {
        await gdsRepository.createVote(gd.id, voterUserId, (i + 1) as 1 | 2 | 3, votedUserId);
      }
    } catch (err) {
      if (err instanceof DuplicateVoteError) {
        return reply.code(409).send({ error: "you have already voted for this gd" });
      }
      throw err;
    }

    request.log.info({ gdId: gd.id, voterUserId }, "gd vote submitted");
    // once everyone in the room has voted there is nothing left to wait for: tally now rather
    // than at the end of the voting window. A failure here is left for the sweep.
    const voters = new Set((await gdsRepository.listVotes(gd.id)).map((v) => v.voterUserId));
    if ([...memberIds].every((id) => voters.has(id))) {
      await tallyGd(gd).catch((err) => request.log.error({ gdId: gd.id, err }, "tally after the last vote failed"));
    }
    return reply.code(201).send({ voted: true });
  });

  app.get<{ Params: { id: string } }>("/gds/:id/results", async (request, reply) => {
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });

    const [votes, participants] = await Promise.all([gdsRepository.listVotes(gd.id), gdsRepository.listParticipants(gd.id)]);
    const spokenSecondsByUserId = speakingTimes(gd, participants);
    const totals = tallyPoints(
      votes.map((v) => ({ rank: v.rank, votedUserId: v.votedUserId })),
      gd.durationMins * 60,
      spokenSecondsByUserId,
    );
    const ranked = totals.sort((a, b) => b.points - a.points);
    return reply.send({ results: ranked });
  });

  // Marks a GD completed: ends the room, credits minutes_listener for attendees, triggers AI
  // notes for everyone with them on, and tells participants voting is open. Votes aren't
  // tallied here: voting stays open for GD_VOTING_HOURS after the end (see tallyGd).
  async function completeGd(gd: Gd): Promise<Gd | null> {
    if (gd.status === "completed" || gd.status === "cancelled") return gd;

    if (gd.providerRoomId) {
      try {
        await meetingClient.endRoom(gd.providerRoomId);
      } catch (err) {
        app.log.warn({ gdId: gd.id, err }, "couldn't end the gd room, completing anyway");
      }
    }
    const updated = await gdsRepository.update(gd.id, { status: "completed" });

    const participants = (await gdsRepository.listParticipants(gd.id)).filter((p) => p.status !== "removed");
    for (const p of participants) {
      await userClient.incrementMinutesListener(p.userId, gd.durationMins);
    }

    const participantUserIds = [gd.organizerUserId, ...participants.map((p) => p.userId)];
    const enabledUserIds = await userClient.getAiNotesEnabledUserIds(participantUserIds);
    if (enabledUserIds.length > 0) {
      await aiNotesClient.trigger({
        referenceType: "gd",
        referenceId: gd.id,
        participantUserIds: enabledUserIds,
        providerRoomId: gd.providerRoomId ?? undefined,
      });
    }

    for (const p of participants) {
      await notificationClient
        .notify({
          userId: p.userId,
          type: "gd_voting_open",
          referenceType: "gd",
          referenceId: gd.id,
          title: "Vote for the best speakers",
          body: `"${gd.topic}" has ended. Rank the three people who spoke best; votes build everyone's GD score.`,
        })
        .catch((err) => app.log.warn({ gdId: gd.id, err }, "voting-open notification failed"));
    }

    app.log.info({ gdId: gd.id }, "gd completed");
    return updated;
  }

  // Tallies votes into gd_speaker_points for the top 3 and credits gd_points on User Service.
  // Runs once per GD: the sweep (voting closed), the last member's vote and an admin can all
  // ask at once, so the GD is claimed first and only the caller that claims it tallies. A tally
  // that fails part-way gives the claim back so the sweep retries it.
  async function tallyGd(gd: Gd) {
    if (!(await gdsRepository.claimTally(gd.id))) {
      return { alreadyTallied: true, results: await gdsRepository.listSpeakerPoints(gd.id) };
    }
    try {
      const [votes, participants] = await Promise.all([gdsRepository.listVotes(gd.id), gdsRepository.listParticipants(gd.id)]);
      if (votes.length === 0) return { alreadyTallied: false, results: [] };

      const totals = tallyPoints(
        votes.map((v) => ({ rank: v.rank, votedUserId: v.votedUserId })),
        gd.durationMins * 60,
        speakingTimes(gd, participants),
      );
      const top3 = totals.sort((a, b) => b.points - a.points).slice(0, 3);
      await gdsRepository.saveSpeakerPoints(
        gd.id,
        top3.map((t, i) => ({ userId: t.userId, points: t.points, rankInGd: (i + 1) as 1 | 2 | 3 })),
      );
      for (const t of top3) {
        await userClient.incrementGdPoints(t.userId, t.points);
      }
      app.log.info({ gdId: gd.id, top3: top3.map((t) => t.userId) }, "gd points tallied");
      return { alreadyTallied: false, results: top3 };
    } catch (err) {
      await gdsRepository.releaseTally(gd.id);
      throw err;
    }
  }

  app.post<{ Params: { id: string } }>("/internal/gds/:id/complete", async (request, reply) => {
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    return reply.send(await completeGd(gd));
  });

  app.post<{ Params: { id: string } }>("/internal/gds/:id/tally-points", async (request, reply) => {
    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    if (gd.status !== "completed") {
      return reply.code(409).send({ error: "gd must be completed before points can be tallied" });
    }
    return reply.send(await tallyGd(gd));
  });

  // The lifecycle, run every minute by index.ts: GDs whose time is up are completed, ones that
  // have started go live, and ones whose voting window has closed get their points tallied.
  // Each GD is handled on its own, so one failure doesn't hold up the rest.
  app.post("/internal/gds/sweep", async (_request, reply) => {
    const now = new Date(clock.now());
    const summary = { started: 0, completed: 0, tallied: 0, failed: 0 };
    const each = async (gds: Gd[], step: (gd: Gd) => Promise<unknown>, key: "started" | "completed" | "tallied") => {
      for (const gd of gds) {
        try {
          await step(gd);
          summary[key]++;
        } catch (err) {
          summary.failed++;
          app.log.error({ gdId: gd.id, err }, `gd sweep: ${key} step failed`);
        }
      }
    };
    await each(await gdsRepository.listDueToFinish(now), completeGd, "completed");
    await each(await gdsRepository.listDueToStart(now), (gd) => gdsRepository.update(gd.id, { status: "live" }), "started");
    const votingClosedBefore = new Date(now.getTime() - VOTING_HOURS * 3_600_000);
    await each(await gdsRepository.listDueForTally(votingClosedBefore), tallyGd, "tallied");
    if (summary.started + summary.completed + summary.tallied + summary.failed > 0) app.log.info(summary, "gd sweep");
    return reply.send(summary);
  });

  // internal: one person's record across finished GDs, for their public communication profile
  app.get<{ Params: { userId: string } }>("/internal/users/:userId/gd-stats", async (request) => {
    return gdsRepository.userStats(request.params.userId);
  });

  // internal: called by the realtime (Socket.IO) layer to persist a live spoken-seconds update
  // without going through the user-facing auth hooks
  app.post<{ Params: { id: string; userId: string }; Body: { spokenSeconds?: number } }>(
    "/internal/gds/:id/participants/:userId/spoken-seconds",
    async (request, reply) => {
      const { spokenSeconds } = request.body ?? {};
      if (typeof spokenSeconds !== "number" || spokenSeconds < 0) {
        return reply.code(400).send({ error: "spokenSeconds must be a non-negative number" });
      }
      await gdsRepository.setSpokenSeconds(request.params.id, request.params.userId, spokenSeconds);
      return reply.send({ ok: true });
    },
  );

  app.get("/admin/gds", async (request, reply) => {
    if (!requireAdminRole(request, reply)) return;
    return gdsRepository.list({});
  });

  // refunds the organizer's fee plus every participant's entry fee -- same fan-out pattern as
  // Seminar Service's admin cancel
  app.post<{ Params: { id: string } }>("/admin/gds/:id/cancel", async (request, reply) => {
    if (!requireAdminRole(request, reply)) return;

    const gd = await gdsRepository.findById(request.params.id);
    if (!gd) return reply.code(404).send({ error: "gd not found" });
    if (gd.status === "cancelled") return reply.send(gd);

    if (gd.organizerPaymentId) {
      try {
        await paymentClient.refundPayment(gd.organizerPaymentId);
      } catch (err) {
        request.log.error({ err, gdId: gd.id }, "admin cancel: failed to refund organizer");
      }
    }
    const participants = await gdsRepository.listParticipants(gd.id);
    for (const p of participants) {
      if (p.paymentId) {
        try {
          await paymentClient.refundPayment(p.paymentId);
        } catch (err) {
          request.log.error({ err, participantId: p.id }, "admin cancel: failed to refund participant");
        }
      }
    }

    const updated = await gdsRepository.update(gd.id, { status: "cancelled" });
    await auditLogClient.record({
      adminUserId: (request.headers["x-user-id"] as string) ?? "unknown",
      adminUsername: (request.headers["x-user-username"] as string) ?? "unknown",
      action: "cancel_gd",
      targetType: "gd",
      targetId: gd.id,
      metadata: { refunded: participants.length + 1 },
    });
    request.log.info({ gdId: gd.id, refunded: participants.length + 1 }, "gd cancelled by admin");
    return reply.send(updated);
  });

  return app;
}
