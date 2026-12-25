import { Pool } from "pg";
import {
  CreateGdInput,
  DuplicateParticipantError,
  DuplicateVoteError,
  Gd,
  GdsRepository,
  ListGdsQuery,
  Participant,
  SpeakerPoints,
  UserGdStats,
  Vote,
} from "./repository.js";

function rowToGd(row: Record<string, unknown>): Gd {
  return {
    id: row.id as string,
    organizerUserId: row.organizer_user_id as string,
    topic: row.topic as string,
    scheduledAt: (row.scheduled_at as Date).toISOString(),
    durationMins: row.duration_mins as number,
    entryFeeCents: row.entry_fee_cents as number,
    organizerPaymentId: (row.organizer_payment_id as string | null) ?? null,
    joinUrl: (row.join_url as string | null) ?? null,
    providerRoomId: (row.provider_room_id as string | null) ?? null,
    status: row.status as Gd["status"],
    organizerSpokenSeconds: Number(row.organizer_spoken_seconds ?? 0),
    createdAt: (row.created_at as Date).toISOString(),
    updatedAt: (row.updated_at as Date).toISOString(),
  };
}

function rowToParticipant(row: Record<string, unknown>): Participant {
  return {
    id: row.id as string,
    gdId: row.gd_id as string,
    userId: row.user_id as string,
    paymentId: (row.payment_id as string | null) ?? null,
    spokenSeconds: row.spoken_seconds as number,
    status: row.status as Participant["status"],
    createdAt: (row.created_at as Date).toISOString(),
  };
}

function rowToVote(row: Record<string, unknown>): Vote {
  return {
    id: row.id as string,
    gdId: row.gd_id as string,
    voterUserId: row.voter_user_id as string,
    rank: row.rank as 1 | 2 | 3,
    votedUserId: row.voted_user_id as string,
    createdAt: (row.created_at as Date).toISOString(),
  };
}

export class PostgresGdsRepository implements GdsRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateGdInput): Promise<Gd> {
    const { rows } = await this.pool.query(
      `INSERT INTO gds (organizer_user_id, topic, scheduled_at, duration_mins, entry_fee_cents)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [input.organizerUserId, input.topic, input.scheduledAt, input.durationMins, input.entryFeeCents],
    );
    return rowToGd(rows[0]);
  }

  async findById(id: string): Promise<Gd | null> {
    const { rows } = await this.pool.query("SELECT * FROM gds WHERE id = $1", [id]);
    return rows[0] ? rowToGd(rows[0]) : null;
  }

  async list(query: ListGdsQuery): Promise<Gd[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query.organizerUserId) {
      params.push(query.organizerUserId);
      clauses.push(`organizer_user_id = $${params.length}`);
    }
    // upcoming = still open to join: not completed or cancelled, and not past its end yet,
    // so one that is live right now still shows for latecomers
    if (query.upcoming) {
      clauses.push(`status IN ('scheduled', 'live') AND scheduled_at + duration_mins * interval '1 minute' > now()`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const { rows } = await this.pool.query(`SELECT * FROM gds ${where} ORDER BY scheduled_at ASC`, params);
    return rows.map(rowToGd);
  }

  async update(id: string, patch: Record<string, unknown>): Promise<Gd | null> {
    const columns: Record<string, string> = { status: "status", organizerPaymentId: "organizer_payment_id" };
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in columns)) continue;
      params.push(value);
      sets.push(`${columns[key]} = $${params.length}`);
    }
    if (sets.length === 0) return this.findById(id);
    params.push(id);
    const { rows } = await this.pool.query(
      `UPDATE gds SET ${sets.join(", ")}, updated_at = now() WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return rows[0] ? rowToGd(rows[0]) : null;
  }

  async setJoinUrl(id: string, joinUrl: string, providerRoomId: string): Promise<void> {
    await this.pool.query("UPDATE gds SET join_url = $1, provider_room_id = $2, updated_at = now() WHERE id = $3", [
      joinUrl,
      providerRoomId,
      id,
    ]);
  }

  async createParticipant(gdId: string, userId: string): Promise<Participant> {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO gd_participants (gd_id, user_id) VALUES ($1,$2) RETURNING *`,
        [gdId, userId],
      );
      return rowToParticipant(rows[0]);
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        throw new DuplicateParticipantError();
      }
      throw err;
    }
  }

  async attachParticipantPayment(participantId: string, paymentId: string): Promise<void> {
    await this.pool.query("UPDATE gd_participants SET payment_id = $1 WHERE id = $2", [paymentId, participantId]);
  }

  async getParticipant(gdId: string, userId: string): Promise<Participant | null> {
    const { rows } = await this.pool.query("SELECT * FROM gd_participants WHERE gd_id = $1 AND user_id = $2", [gdId, userId]);
    return rows[0] ? rowToParticipant(rows[0]) : null;
  }

  async listParticipants(gdId: string): Promise<Participant[]> {
    const { rows } = await this.pool.query("SELECT * FROM gd_participants WHERE gd_id = $1", [gdId]);
    return rows.map(rowToParticipant);
  }

  async removeParticipant(gdId: string, userId: string): Promise<void> {
    await this.pool.query("UPDATE gd_participants SET status = 'removed' WHERE gd_id = $1 AND user_id = $2", [gdId, userId]);
  }

  async setSpokenSeconds(gdId: string, userId: string, spokenSeconds: number): Promise<void> {
    const { rowCount } = await this.pool.query(
      "UPDATE gd_participants SET spoken_seconds = $1 WHERE gd_id = $2 AND user_id = $3",
      [spokenSeconds, gdId, userId],
    );
    if (rowCount === 0) {
      await this.pool.query("UPDATE gds SET organizer_spoken_seconds = $1 WHERE id = $2 AND organizer_user_id = $3", [
        spokenSeconds,
        gdId,
        userId,
      ]);
    }
  }

  async createVote(gdId: string, voterUserId: string, rank: 1 | 2 | 3, votedUserId: string): Promise<Vote> {
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO gd_votes (gd_id, voter_user_id, rank, voted_user_id) VALUES ($1,$2,$3,$4) RETURNING *`,
        [gdId, voterUserId, rank, votedUserId],
      );
      return rowToVote(rows[0]);
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        throw new DuplicateVoteError();
      }
      throw err;
    }
  }

  async listVotes(gdId: string): Promise<Vote[]> {
    const { rows } = await this.pool.query("SELECT * FROM gd_votes WHERE gd_id = $1", [gdId]);
    return rows.map(rowToVote);
  }

  async saveSpeakerPoints(gdId: string, results: { userId: string; points: number; rankInGd: 1 | 2 | 3 }[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM gd_speaker_points WHERE gd_id = $1", [gdId]);
      for (const r of results) {
        await client.query(
          "INSERT INTO gd_speaker_points (gd_id, user_id, points, rank_in_gd) VALUES ($1,$2,$3,$4)",
          [gdId, r.userId, r.points, r.rankInGd],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listSpeakerPoints(gdId: string): Promise<SpeakerPoints[]> {
    const { rows } = await this.pool.query("SELECT * FROM gd_speaker_points WHERE gd_id = $1", [gdId]);
    return rows.map((row) => ({
      id: row.id,
      gdId: row.gd_id,
      userId: row.user_id,
      points: Number(row.points),
      rankInGd: row.rank_in_gd,
    }));
  }

  async listDueToStart(now: Date): Promise<Gd[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM gds WHERE status = 'scheduled' AND scheduled_at <= $1
         AND scheduled_at + duration_mins * interval '1 minute' > $1`,
      [now.toISOString()],
    );
    return rows.map(rowToGd);
  }

  async listDueToFinish(now: Date): Promise<Gd[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM gds WHERE status IN ('scheduled', 'live')
         AND scheduled_at + duration_mins * interval '1 minute' <= $1`,
      [now.toISOString()],
    );
    return rows.map(rowToGd);
  }

  async listDueForTally(votingClosedBefore: Date): Promise<Gd[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM gds WHERE status = 'completed' AND points_tallied_at IS NULL
         AND scheduled_at + duration_mins * interval '1 minute' <= $1`,
      [votingClosedBefore.toISOString()],
    );
    return rows.map(rowToGd);
  }

  async claimTally(id: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("UPDATE gds SET points_tallied_at = now() WHERE id = $1 AND points_tallied_at IS NULL", [id]);
    return (rowCount ?? 0) > 0;
  }

  async releaseTally(id: string): Promise<void> {
    await this.pool.query("UPDATE gds SET points_tallied_at = NULL WHERE id = $1", [id]);
  }

  // one round trip: each figure is a scalar subquery over its own index
  // (gd_participants by user, gds by organiser, gd_speaker_points by user)
  async userStats(userId: string): Promise<UserGdStats> {
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT count(*) FROM gd_participants p JOIN gds g ON g.id = p.gd_id
            WHERE p.user_id = $1 AND p.status <> 'removed' AND g.status = 'completed') AS joined,
         (SELECT count(*) FROM gds WHERE organizer_user_id = $1 AND status = 'completed') AS organised,
         (SELECT count(*) FROM gd_speaker_points WHERE user_id = $1) AS top_three,
         (SELECT count(*) FROM gd_speaker_points WHERE user_id = $1 AND rank_in_gd = 1) AS firsts,
         (SELECT coalesce(sum(p.spoken_seconds), 0) FROM gd_participants p JOIN gds g ON g.id = p.gd_id
            WHERE p.user_id = $1 AND p.status <> 'removed' AND g.status = 'completed') AS joined_seconds,
         (SELECT coalesce(sum(organizer_spoken_seconds), 0) FROM gds WHERE organizer_user_id = $1 AND status = 'completed') AS organised_seconds,
         (SELECT coalesce(sum(points), 0) FROM gd_speaker_points WHERE user_id = $1) AS points`,
      [userId],
    );
    const r = rows[0];
    return {
      discussions: Number(r.joined) + Number(r.organised),
      organised: Number(r.organised),
      topThreeFinishes: Number(r.top_three),
      firstPlaces: Number(r.firsts),
      spokenSeconds: Number(r.joined_seconds) + Number(r.organised_seconds),
      points: Number(r.points),
    };
  }
}
