// Pure points-formula logic (per 10_implementation_gd_service.txt section 6):
// 1st place: points = total_duration_sec / spoken_seconds. 2nd: 0.5x that. 3rd: 0.25x.

export interface Vote {
  rank: 1 | 2 | 3;
  votedUserId: string;
}

const RANK_MULTIPLIER: Record<1 | 2 | 3, number> = { 1: 1, 2: 0.5, 3: 0.25 };

export function pointsForVote(totalDurationSec: number, spokenSecondsOfVotedUser: number, rank: 1 | 2 | 3): number {
  if (spokenSecondsOfVotedUser <= 0) return 0;
  return (totalDurationSec / spokenSecondsOfVotedUser) * RANK_MULTIPLIER[rank];
}

export interface SpeakerPointsResult {
  userId: string;
  points: number;
}

// tallies every vote into a total per voted user -- one row per (gd, user) in the caller's
// gd_speaker_points table, not per-vote
export function tallyPoints(
  votes: Vote[],
  totalDurationSec: number,
  spokenSecondsByUserId: Map<string, number>,
): SpeakerPointsResult[] {
  const totals = new Map<string, number>();
  for (const vote of votes) {
    const spokenSeconds = spokenSecondsByUserId.get(vote.votedUserId) ?? 0;
    const points = pointsForVote(totalDurationSec, spokenSeconds, vote.rank);
    totals.set(vote.votedUserId, (totals.get(vote.votedUserId) ?? 0) + points);
  }
  return Array.from(totals.entries()).map(([userId, points]) => ({ userId, points }));
}
