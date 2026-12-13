import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { feedStatus, parseSchedules } from "../src/feedStatus.js";
import type { SourceRunStats } from "../src/types.js";
import { sampleRun, sampleSensor } from "./fakes.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const schedules = { mndot: 5, webtris: 360 };

function stats(source: string, lastRunMinutesAgo: number, overrides: Partial<SourceRunStats> = {}): SourceRunStats {
  const lastRun = sampleRun(source, lastRunMinutesAgo, NOW);
  return {
    source,
    lastRun,
    lastSuccessAt: lastRun.finishedAt,
    runs: 1,
    failedRuns: 0,
    rowsInserted: 20,
    rowsRejected: 0,
    rejectedReasons: {},
    ...overrides,
  };
}

describe("feed schedules", () => {
  it("parses source=minutes pairs", () => {
    expect(parseSchedules("mndot=5, webtris=360")).toEqual({ mndot: 5, webtris: 360 });
    expect(parseSchedules("")).toEqual({});
  });

  it("rejects malformed schedules, including from the environment", () => {
    expect(() => parseSchedules("mndot")).toThrow(/Invalid feed schedule "mndot"/);
    expect(() => parseSchedules("mndot=0")).toThrow();
    expect(() => loadConfig({ FEED_SCHEDULES: "mndot=fast" })).toThrow(/Invalid feed schedule/);
    expect(loadConfig({}).FEED_SCHEDULES).toEqual({ mndot: 5, webtris: 360 });
  });
});

describe("feed health", () => {
  it("is healthy while runs keep succeeding on schedule", () => {
    const s = feedStatus(stats("mndot", 4), schedules, [], NOW);
    expect(s.health).toBe("healthy");
    expect(s.problem).toBeNull();
    expect(s.expectedEveryMinutes).toBe(5);
  });

  it("goes stale after missing three expected runs", () => {
    expect(feedStatus(stats("mndot", 14), schedules, [], NOW).health).toBe("healthy");
    const stale = feedStatus(stats("mndot", 16), schedules, [], NOW);
    expect(stale.health).toBe("stale");
    expect(stale.problem).toBe("No successful run for 16 min (expected every 5 min)");
    // WebTRIS runs every 6 hours, so 16 minutes is fine and 19 hours is not.
    expect(feedStatus(stats("webtris", 16), schedules, [], NOW).health).toBe("healthy");
    expect(feedStatus(stats("webtris", 19 * 60), schedules, [], NOW).problem).toBe(
      "No successful run for 19 h (expected every 6 h)",
    );
  });

  it("is failing when the most recent run failed, whatever the schedule", () => {
    const failed = stats("synthetic", 1, { lastRun: sampleRun("synthetic", 1, NOW, { status: "failed", error: "connection refused" }) });
    const s = feedStatus(failed, schedules, [], NOW);
    expect(s.health).toBe("failing");
    expect(s.problem).toBe("Last run failed: connection refused");
  });

  it("never reports unscheduled sources stale, and flags scheduled ones that never succeeded", () => {
    expect(feedStatus(stats("synthetic", 60 * 24 * 30), schedules, [], NOW).health).toBe("healthy");
    const firstRun = (minutesAgo: number) =>
      stats("webtris", minutesAgo, {
        lastRun: sampleRun("webtris", minutesAgo, NOW, { status: "running", finishedAt: null }),
        lastSuccessAt: null,
      });
    // A first backfill that is still running is not a problem yet...
    expect(feedStatus(firstRun(10), schedules, [], NOW).health).toBe("healthy");
    // ...but one that has been going for longer than three intervals is.
    expect(feedStatus(firstRun(19 * 60), schedules, [], NOW)).toMatchObject({ health: "stale", problem: "No successful run yet" });
  });

  it("reports the newest reading across the source's sensors", () => {
    const sensors = [
      { ...sampleSensor, id: "a", source: "mndot", latestReadingAt: "2026-12-04T11:50:00.000Z" },
      { ...sampleSensor, id: "b", source: "mndot", latestReadingAt: "2026-12-04T11:55:00.000Z" },
      { ...sampleSensor, id: "c", source: "mndot", latestReadingAt: null },
      { ...sampleSensor, id: "d", source: "webtris", latestReadingAt: "2026-12-04T11:59:00.000Z" },
    ];
    expect(feedStatus(stats("mndot", 1), schedules, sensors, NOW).newestReadingAt).toBe("2026-12-04T11:55:00.000Z");
    expect(feedStatus(stats("synthetic", 1), schedules, sensors, NOW).newestReadingAt).toBeNull();
  });
});
