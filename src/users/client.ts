export interface Eligibility {
  canOrganizeGD: boolean;
  canAttendGD: boolean;
}

export interface UserClient {
  getEligibility(userId: string): Promise<Eligibility>;
  getAiNotesEnabledUserIds(userIds: string[]): Promise<string[]>;
  incrementMinutesListener(userId: string, minutes: number): Promise<void>;
  incrementGdPoints(userId: string, points: number): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 2000;

export class HttpUserClient implements UserClient {
  constructor(
    private readonly baseUrl: string = process.env.USER_SERVICE_URL ?? "",
    private readonly internalToken: string = process.env.INTERNAL_SERVICE_TOKEN ?? "",
  ) {}

  async getEligibility(userId: string): Promise<Eligibility> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL(`/internal/users/${userId}/eligibility`, this.baseUrl);
      const res = await fetch(url, {
        headers: { "X-Internal-Service-Token": this.internalToken },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`user service returned ${res.status} fetching eligibility`);
      return (await res.json()) as Eligibility;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getAiNotesEnabledUserIds(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL("/internal/users/bulk", this.baseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Internal-Service-Token": this.internalToken },
        body: JSON.stringify({ userIds }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`user service returned ${res.status} fetching bulk users`);
      const body = (await res.json()) as { users: { id: string; aiNotesAndTranscriptsEnabled: boolean }[] };
      return body.users.filter((u) => u.aiNotesAndTranscriptsEnabled).map((u) => u.id);
    } finally {
      clearTimeout(timeout);
    }
  }

  async incrementMinutesListener(userId: string, minutes: number): Promise<void> {
    if (minutes <= 0) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL(`/internal/users/${userId}/stats/increment-minutes-listener`, this.baseUrl);
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Internal-Service-Token": this.internalToken },
        body: JSON.stringify({ minutes: Math.round(minutes) }),
        signal: controller.signal,
      });
    } catch {
      // degrade gracefully -- a missed minutes_listener credit shouldn't block GD completion
    } finally {
      clearTimeout(timeout);
    }
  }

  async incrementGdPoints(userId: string, points: number): Promise<void> {
    if (points <= 0) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL(`/internal/users/${userId}/stats/increment-gd-points`, this.baseUrl);
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Internal-Service-Token": this.internalToken },
        body: JSON.stringify({ points }),
        signal: controller.signal,
      });
    } catch {
      // degrade gracefully -- same rule as minutes_listener above
    } finally {
      clearTimeout(timeout);
    }
  }
}

// test-only
export class FakeUserClient implements UserClient {
  public eligibilityByUser = new Map<string, Eligibility>();
  public aiNotesEnabledUserIds = new Set<string>();
  public minutesListenerCalls: { userId: string; minutes: number }[] = [];
  public gdPointsCalls: { userId: string; points: number }[] = [];

  async getEligibility(userId: string): Promise<Eligibility> {
    return this.eligibilityByUser.get(userId) ?? { canOrganizeGD: false, canAttendGD: false };
  }

  async getAiNotesEnabledUserIds(userIds: string[]): Promise<string[]> {
    return userIds.filter((id) => this.aiNotesEnabledUserIds.has(id));
  }

  async incrementMinutesListener(userId: string, minutes: number): Promise<void> {
    this.minutesListenerCalls.push({ userId, minutes });
  }

  async incrementGdPoints(userId: string, points: number): Promise<void> {
    this.gdPointsCalls.push({ userId, points });
  }
}
