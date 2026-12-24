import { describe, it, expect } from "vitest";
import { applySpeakStop, canStartSpeaking, computeConstants, elapsedTurnSeconds, mayTakePart, shouldWarn } from "./speaking-rules.js";

describe("computeConstants", () => {
  it("derives the 1/10 speak cap and 2/10 mute penalty from total duration", () => {
    const c = computeConstants(30); // 1800 seconds
    expect(c.totalDurationSec).toBe(1800);
    expect(c.maxSpeakPerUserSec).toBe(180);
    expect(c.mutePenaltySec).toBe(360);
    expect(c.maxConcurrentSpeakers).toBe(3);
  });
});

describe("canStartSpeaking", () => {
  const constants = computeConstants(30);

  it("allows speaking when under the concurrent cap and not muted", () => {
    const result = canStartSpeaking(undefined, 2, constants, 1000);
    expect(result.allowed).toBe(true);
  });

  it("blocks when 3 speakers are already active", () => {
    const result = canStartSpeaking(undefined, 3, constants, 1000);
    expect(result).toEqual({ allowed: false, reason: "room_full" });
  });

  it("blocks a still-muted user even if the room has space", () => {
    const speaker = { userId: "u1", spokenSeconds: 180, mutedUntilTs: 5000, lastWarningAt: null };
    const result = canStartSpeaking(speaker, 0, constants, 1000);
    expect(result).toEqual({ allowed: false, reason: "muted" });
  });

  it("allows a previously-muted user once the mute window has passed", () => {
    const speaker = { userId: "u1", spokenSeconds: 180, mutedUntilTs: 500, lastWarningAt: null };
    const result = canStartSpeaking(speaker, 0, constants, 1000);
    expect(result.allowed).toBe(true);
  });
});

describe("shouldWarn", () => {
  const constants = computeConstants(30); // cap = 180s

  it("fires once spokenSeconds is within 10s of the cap", () => {
    expect(shouldWarn(170, constants, false)).toBe(true);
    expect(shouldWarn(169, constants, false)).toBe(false);
  });

  it("never fires twice for the same speaking turn", () => {
    expect(shouldWarn(175, constants, true)).toBe(false);
  });
});

describe("applySpeakStop", () => {
  const constants = computeConstants(30); // cap 180s, mute penalty 360s

  it("adds elapsed seconds without muting when under the cap", () => {
    const result = applySpeakStop(100, 50, constants, 1000);
    expect(result).toEqual({ spokenSeconds: 150, exceededLimit: false, mutedUntilTs: null });
  });

  it("mutes for exactly 2/10 of total duration once the cap is reached", () => {
    const result = applySpeakStop(170, 15, constants, 1000);
    expect(result.exceededLimit).toBe(true);
    expect(result.spokenSeconds).toBe(185);
    expect(result.mutedUntilTs).toBe(1000 + 360 * 1000);
  });

  it("treats hitting the cap exactly as exceeding it", () => {
    const result = applySpeakStop(170, 10, constants, 1000);
    expect(result.spokenSeconds).toBe(180);
    expect(result.exceededLimit).toBe(true);
  });
});

describe("elapsedTurnSeconds", () => {
  it("counts whole seconds since the turn started, never negative", () => {
    expect(elapsedTurnSeconds(1_000, 8_900)).toBe(7);
    expect(elapsedTurnSeconds(null, 8_900)).toBe(0);
    expect(elapsedTurnSeconds(9_000, 8_000)).toBe(0);
  });
});

describe("mayTakePart", () => {
  const gd = { organizerUserId: "org-1", status: "live" };
  it("lets in the organizer and joined participants only", () => {
    expect(mayTakePart(gd, null, "org-1")).toBe(true);
    expect(mayTakePart(gd, { status: "joined" }, "p-1")).toBe(true);
    expect(mayTakePart(gd, { status: "removed" }, "p-1")).toBe(false);
    expect(mayTakePart(gd, null, "stranger")).toBe(false);
  });
  it("closes the room once the GD has ended", () => {
    expect(mayTakePart({ ...gd, status: "completed" }, null, "org-1")).toBe(false);
  });
});
