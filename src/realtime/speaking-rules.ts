// Pure, framework-free speaking-rule logic (per 10_implementation_gd_service.txt section 5) --
// kept separate from the Socket.IO wiring so it's testable without a real socket/Redis.

export interface SpeakerState {
  userId: string;
  spokenSeconds: number;
  mutedUntilTs: number | null;
  lastWarningAt: number | null;
  // set while the user holds the mic; the server times every turn from this, never from a
  // number the client sends
  speakingSince?: number | null;
}

// Seconds of the current turn, measured on the server. Whole seconds, never negative.
export function elapsedTurnSeconds(speakingSince: number | null | undefined, nowMs: number): number {
  if (!speakingSince) return 0;
  return Math.max(0, Math.floor((nowMs - speakingSince) / 1000));
}

// Who may use the live room: the organizer, or a participant who joined and wasn't removed,
// and only while the GD hasn't ended or been cancelled.
export function mayTakePart(
  gd: { organizerUserId: string; status: string },
  participant: { status: string } | null,
  userId: string,
): boolean {
  if (gd.status === "completed" || gd.status === "cancelled") return false;
  if (gd.organizerUserId === userId) return true;
  return participant !== null && participant.status === "joined";
}

export interface GdConstants {
  totalDurationSec: number;
  maxSpeakPerUserSec: number;
  mutePenaltySec: number;
  maxConcurrentSpeakers: number;
}

export function computeConstants(durationMins: number): GdConstants {
  const totalDurationSec = durationMins * 60;
  return {
    totalDurationSec,
    maxSpeakPerUserSec: Math.floor(totalDurationSec / 10),
    mutePenaltySec: Math.floor((totalDurationSec * 2) / 10),
    maxConcurrentSpeakers: 3,
  };
}

export interface SpeakStartResult {
  allowed: boolean;
  reason?: "muted" | "room_full";
}

export function canStartSpeaking(
  speaker: SpeakerState | undefined,
  currentSpeakerCount: number,
  constants: GdConstants,
  nowMs: number,
): SpeakStartResult {
  if (speaker?.mutedUntilTs && speaker.mutedUntilTs > nowMs) {
    return { allowed: false, reason: "muted" };
  }
  if (currentSpeakerCount >= constants.maxConcurrentSpeakers) {
    return { allowed: false, reason: "room_full" };
  }
  return { allowed: true };
}

// 10 seconds left before hitting the per-user cap -- fires once per speaking turn
export function shouldWarn(spokenSeconds: number, constants: GdConstants, alreadyWarned: boolean): boolean {
  return !alreadyWarned && spokenSeconds >= constants.maxSpeakPerUserSec - 10;
}

export interface SpeakStopResult {
  spokenSeconds: number;
  exceededLimit: boolean;
  mutedUntilTs: number | null;
}

// called when a user stops speaking (or is force-stopped for hitting the cap) -- adds the
// elapsed seconds and, if that pushes them at/over the per-user limit, applies the mute penalty
export function applySpeakStop(
  priorSpokenSeconds: number,
  elapsedSeconds: number,
  constants: GdConstants,
  nowMs: number,
): SpeakStopResult {
  const spokenSeconds = priorSpokenSeconds + Math.max(0, elapsedSeconds);
  const exceededLimit = spokenSeconds >= constants.maxSpeakPerUserSec;
  return {
    spokenSeconds,
    exceededLimit,
    mutedUntilTs: exceededLimit ? nowMs + constants.mutePenaltySec * 1000 : null,
  };
}
