import { describe, expect, it } from "vitest";
import { InMemoryGdsRepository } from "./repository.js";

const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

async function seed(repo: InMemoryGdsRepository, topic: string, scheduledAt: string, status?: "live" | "completed" | "cancelled") {
  const g = await repo.create({ organizerUserId: "org-1", topic, scheduledAt, durationMins: 60, entryFeeCents: 500 });
  if (status) await repo.update(g.id, { status });
}

describe("InMemoryGdsRepository.list upcoming", () => {
  it("keeps discussions still open to join, including one live right now, and drops finished ones", async () => {
    const repo = new InMemoryGdsRepository();
    await seed(repo, "later", minutesFromNow(60));
    await seed(repo, "live now", minutesFromNow(-10), "live");
    await seed(repo, "completed early", minutesFromNow(60), "completed");
    await seed(repo, "cancelled", minutesFromNow(60), "cancelled");
    await seed(repo, "already over", minutesFromNow(-120));

    const topics = (await repo.list({ upcoming: true })).map((g) => g.topic);
    expect(topics).toEqual(["live now", "later"]);
  });
});
