import { describe, it, expect } from "vitest";
import { pointsForVote, tallyPoints } from "./points.js";

describe("pointsForVote", () => {
  it("1st place: totalDurationSec / spokenSeconds, e.g. 1800/120 = 15", () => {
    expect(pointsForVote(1800, 120, 1)).toBe(15);
  });

  it("2nd place is 0.5x the 1st-place formula", () => {
    expect(pointsForVote(1800, 120, 2)).toBe(7.5);
  });

  it("3rd place is 0.25x the 1st-place formula", () => {
    expect(pointsForVote(1800, 120, 3)).toBe(3.75);
  });

  it("returns 0 for a user with no recorded speaking time, never divides by zero", () => {
    expect(pointsForVote(1800, 0, 1)).toBe(0);
  });
});

describe("tallyPoints", () => {
  it("sums points across multiple votes for the same user", () => {
    const votes = [
      { rank: 1 as const, votedUserId: "a" },
      { rank: 1 as const, votedUserId: "a" },
    ];
    const spoken = new Map([["a", 120]]);
    const result = tallyPoints(votes, 1800, spoken);
    expect(result).toEqual([{ userId: "a", points: 30 }]);
  });

  it("keeps separate totals per voted user", () => {
    const votes = [
      { rank: 1 as const, votedUserId: "a" },
      { rank: 2 as const, votedUserId: "b" },
    ];
    const spoken = new Map([
      ["a", 120],
      ["b", 60],
    ]);
    const result = tallyPoints(votes, 1800, spoken);
    const byUser = Object.fromEntries(result.map((r) => [r.userId, r.points]));
    expect(byUser.a).toBe(15);
    expect(byUser.b).toBe(15); // 1800/60 * 0.5 = 15
  });
});
