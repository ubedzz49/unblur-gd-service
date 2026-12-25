export interface Gd {
  id: string;
  organizerUserId: string;
  topic: string;
  scheduledAt: string;
  durationMins: number;
  entryFeeCents: number;
  organizerPaymentId: string | null;
  joinUrl: string | null;
  providerRoomId: string | null;
  status: "scheduled" | "live" | "completed" | "cancelled";
  // the organiser speaks too but has no participant row, so their time lives on the GD
  organizerSpokenSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface Participant {
  id: string;
  gdId: string;
  userId: string;
  paymentId: string | null;
  spokenSeconds: number;
  status: "joined" | "removed" | "completed";
  createdAt: string;
}

export interface Vote {
  id: string;
  gdId: string;
  voterUserId: string;
  rank: 1 | 2 | 3;
  votedUserId: string;
  createdAt: string;
}

export interface SpeakerPoints {
  id: string;
  gdId: string;
  userId: string;
  points: number;
  rankInGd: 1 | 2 | 3;
}

export interface CreateGdInput {
  organizerUserId: string;
  topic: string;
  scheduledAt: string;
  durationMins: number;
  entryFeeCents: number;
}

export interface ListGdsQuery {
  upcoming?: boolean;
  organizerUserId?: string;
}

// A person's record across finished GDs, for their public communication profile.
export interface UserGdStats {
  discussions: number;
  organised: number;
  topThreeFinishes: number;
  firstPlaces: number;
  spokenSeconds: number;
  points: number;
}

export class DuplicateParticipantError extends Error {}
export class DuplicateVoteError extends Error {}

export interface GdsRepository {
  create(input: CreateGdInput): Promise<Gd>;
  findById(id: string): Promise<Gd | null>;
  list(query: ListGdsQuery): Promise<Gd[]>;
  update(id: string, patch: Partial<Pick<Gd, "status" | "organizerPaymentId">>): Promise<Gd | null>;
  setJoinUrl(id: string, joinUrl: string, providerRoomId: string): Promise<void>;

  createParticipant(gdId: string, userId: string): Promise<Participant>;
  attachParticipantPayment(participantId: string, paymentId: string): Promise<void>;
  getParticipant(gdId: string, userId: string): Promise<Participant | null>;
  listParticipants(gdId: string): Promise<Participant[]>;
  removeParticipant(gdId: string, userId: string): Promise<void>;
  // stores a participant's speaking time, or the organiser's when userId is the organiser
  setSpokenSeconds(gdId: string, userId: string, spokenSeconds: number): Promise<void>;

  createVote(gdId: string, voterUserId: string, rank: 1 | 2 | 3, votedUserId: string): Promise<Vote>;
  listVotes(gdId: string): Promise<Vote[]>;

  saveSpeakerPoints(gdId: string, results: { userId: string; points: number; rankInGd: 1 | 2 | 3 }[]): Promise<void>;
  listSpeakerPoints(gdId: string): Promise<SpeakerPoints[]>;

  // lifecycle sweep
  listDueToStart(now: Date): Promise<Gd[]>;
  listDueToFinish(now: Date): Promise<Gd[]>;
  listDueForTally(votingClosedBefore: Date): Promise<Gd[]>;
  // marks the GD tallied only if nobody has yet; true means this caller does the tally
  claimTally(id: string): Promise<boolean>;
  // undoes a claim whose tally failed, so the sweep tries again
  releaseTally(id: string): Promise<void>;

  userStats(userId: string): Promise<UserGdStats>;
}

// Speaking time of everyone who could be voted for: the organiser and each participant.
export function speakingTimes(gd: Pick<Gd, "organizerUserId" | "organizerSpokenSeconds">, participants: Pick<Participant, "userId" | "spokenSeconds">[]): Map<string, number> {
  return new Map([[gd.organizerUserId, gd.organizerSpokenSeconds], ...participants.map((p) => [p.userId, p.spokenSeconds] as [string, number])]);
}

export function gdEndsAt(gd: Pick<Gd, "scheduledAt" | "durationMins">): number {
  return new Date(gd.scheduledAt).getTime() + gd.durationMins * 60_000;
}

// test-only
export class InMemoryGdsRepository implements GdsRepository {
  private gds = new Map<string, Gd>();
  private participants = new Map<string, Participant>();
  private votes: Vote[] = [];
  private speakerPoints: SpeakerPoints[] = [];
  private tallied = new Set<string>();
  private nextId = 1;

  async create(input: CreateGdInput): Promise<Gd> {
    const id = `gd-${this.nextId++}`;
    const now = new Date().toISOString();
    const gd: Gd = {
      id,
      organizerUserId: input.organizerUserId,
      topic: input.topic,
      scheduledAt: input.scheduledAt,
      durationMins: input.durationMins,
      entryFeeCents: input.entryFeeCents,
      organizerPaymentId: null,
      joinUrl: null,
      providerRoomId: null,
      status: "scheduled",
      organizerSpokenSeconds: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.gds.set(id, gd);
    return gd;
  }

  async findById(id: string): Promise<Gd | null> {
    return this.gds.get(id) ?? null;
  }

  async list(query: ListGdsQuery): Promise<Gd[]> {
    let all = Array.from(this.gds.values());
    if (query.organizerUserId) all = all.filter((g) => g.organizerUserId === query.organizerUserId);
    if (query.upcoming) {
      all = all.filter(
        (g) =>
          (g.status === "scheduled" || g.status === "live") &&
          new Date(g.scheduledAt).getTime() + g.durationMins * 60_000 > Date.now(),
      );
    }
    return all.sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
  }

  async update(id: string, patch: Partial<Gd>): Promise<Gd | null> {
    const existing = this.gds.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.gds.set(id, updated);
    return updated;
  }

  async setJoinUrl(id: string, joinUrl: string, providerRoomId: string): Promise<void> {
    const existing = this.gds.get(id);
    if (!existing) return;
    this.gds.set(id, { ...existing, joinUrl, providerRoomId, updatedAt: new Date().toISOString() });
  }

  async createParticipant(gdId: string, userId: string): Promise<Participant> {
    if (Array.from(this.participants.values()).some((p) => p.gdId === gdId && p.userId === userId)) {
      throw new DuplicateParticipantError();
    }
    const participant: Participant = {
      id: `participant-${this.nextId++}`,
      gdId,
      userId,
      paymentId: null,
      spokenSeconds: 0,
      status: "joined",
      createdAt: new Date().toISOString(),
    };
    this.participants.set(`${gdId}:${userId}`, participant);
    return participant;
  }

  async attachParticipantPayment(participantId: string, paymentId: string): Promise<void> {
    for (const [key, p] of this.participants) {
      if (p.id === participantId) {
        this.participants.set(key, { ...p, paymentId });
        return;
      }
    }
  }

  async getParticipant(gdId: string, userId: string): Promise<Participant | null> {
    return this.participants.get(`${gdId}:${userId}`) ?? null;
  }

  async listParticipants(gdId: string): Promise<Participant[]> {
    return Array.from(this.participants.values()).filter((p) => p.gdId === gdId);
  }

  async removeParticipant(gdId: string, userId: string): Promise<void> {
    const key = `${gdId}:${userId}`;
    const existing = this.participants.get(key);
    if (existing) this.participants.set(key, { ...existing, status: "removed" });
  }

  async setSpokenSeconds(gdId: string, userId: string, spokenSeconds: number): Promise<void> {
    const key = `${gdId}:${userId}`;
    const existing = this.participants.get(key);
    if (existing) {
      this.participants.set(key, { ...existing, spokenSeconds });
      return;
    }
    const gd = this.gds.get(gdId);
    if (gd && gd.organizerUserId === userId) this.gds.set(gdId, { ...gd, organizerSpokenSeconds: spokenSeconds });
  }

  async createVote(gdId: string, voterUserId: string, rank: 1 | 2 | 3, votedUserId: string): Promise<Vote> {
    if (this.votes.some((v) => v.gdId === gdId && v.voterUserId === voterUserId && v.rank === rank)) {
      throw new DuplicateVoteError();
    }
    const vote: Vote = { id: `vote-${this.nextId++}`, gdId, voterUserId, rank, votedUserId, createdAt: new Date().toISOString() };
    this.votes.push(vote);
    return vote;
  }

  async listVotes(gdId: string): Promise<Vote[]> {
    return this.votes.filter((v) => v.gdId === gdId);
  }

  async saveSpeakerPoints(gdId: string, results: { userId: string; points: number; rankInGd: 1 | 2 | 3 }[]): Promise<void> {
    this.speakerPoints = this.speakerPoints.filter((sp) => sp.gdId !== gdId);
    for (const r of results) {
      this.speakerPoints.push({ id: `points-${this.nextId++}`, gdId, userId: r.userId, points: r.points, rankInGd: r.rankInGd });
    }
  }

  async listSpeakerPoints(gdId: string): Promise<SpeakerPoints[]> {
    return this.speakerPoints.filter((sp) => sp.gdId === gdId);
  }

  async listDueToStart(now: Date): Promise<Gd[]> {
    return Array.from(this.gds.values()).filter(
      (g) => g.status === "scheduled" && new Date(g.scheduledAt).getTime() <= now.getTime() && gdEndsAt(g) > now.getTime(),
    );
  }

  async listDueToFinish(now: Date): Promise<Gd[]> {
    return Array.from(this.gds.values()).filter(
      (g) => (g.status === "scheduled" || g.status === "live") && gdEndsAt(g) <= now.getTime(),
    );
  }

  async listDueForTally(votingClosedBefore: Date): Promise<Gd[]> {
    return Array.from(this.gds.values()).filter(
      (g) => g.status === "completed" && !this.tallied.has(g.id) && gdEndsAt(g) <= votingClosedBefore.getTime(),
    );
  }

  async claimTally(id: string): Promise<boolean> {
    if (this.tallied.has(id)) return false;
    this.tallied.add(id);
    return true;
  }

  async releaseTally(id: string): Promise<void> {
    this.tallied.delete(id);
  }

  async userStats(userId: string): Promise<UserGdStats> {
    const completed = [...this.gds.values()].filter((g) => g.status === "completed");
    const completedIds = new Set(completed.map((g) => g.id));
    const joined = [...this.participants.values()].filter((p) => p.userId === userId && p.status !== "removed" && completedIds.has(p.gdId));
    const organised = completed.filter((g) => g.organizerUserId === userId);
    const mine = this.speakerPoints.filter((sp) => sp.userId === userId);
    return {
      discussions: joined.length + organised.length,
      organised: organised.length,
      topThreeFinishes: mine.length,
      firstPlaces: mine.filter((sp) => sp.rankInGd === 1).length,
      spokenSeconds: joined.reduce((n, p) => n + p.spokenSeconds, 0) + organised.reduce((n, g) => n + g.organizerSpokenSeconds, 0),
      points: mine.reduce((n, sp) => n + sp.points, 0),
    };
  }
}
