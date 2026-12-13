import type { Sensor, SourceRunStats } from "./types.js";

export type FeedHealth = "healthy" | "stale" | "failing";

export interface FeedStatus extends SourceRunStats {
  health: FeedHealth;
  /** Why the feed is not healthy, in plain words. Null when healthy. */
  problem: string | null;
  /** How often this source is expected to write a run, if it runs on a schedule. */
  expectedEveryMinutes: number | null;
  /** Newest reading stored for any of the source's sensors. */
  newestReadingAt: string | null;
}

/** A scheduled feed counts as stale once it has missed this many expected runs in a row. */
export const MISSED_RUNS_BEFORE_STALE = 3;

/**
 * Parse "mndot=5,webtris=360" (minutes between expected runs per source).
 * Sources not listed run on demand and are never reported stale.
 */
export function parseSchedules(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of text.split(",").map((p) => p.trim()).filter(Boolean)) {
    const match = /^([\w-]+)=(\d+)$/.exec(part);
    if (!match || Number(match[2]) <= 0) throw new Error(`Invalid feed schedule "${part}", expected source=minutes`);
    out[match[1]] = Number(match[2]);
  }
  return out;
}

const MINUTE_MS = 60_000;

function describeAge(ms: number) {
  const minutes = Math.round(ms / MINUTE_MS);
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/**
 * Decide whether a source's ingestion is working:
 * - failing: its most recent finished run failed;
 * - stale: it runs on a schedule and has not succeeded for MISSED_RUNS_BEFORE_STALE intervals
 *   (counted from its latest run if it has never succeeded);
 * - healthy otherwise.
 */
export function feedStatus(
  stats: SourceRunStats,
  schedules: Record<string, number>,
  sensors: Sensor[],
  now: Date,
): FeedStatus {
  const expectedEveryMinutes = schedules[stats.source] ?? null;
  const newestReadingAt =
    sensors
      .filter((s) => s.source === stats.source && s.latestReadingAt)
      .map((s) => s.latestReadingAt!)
      .sort()
      .at(-1) ?? null;
  const base = { ...stats, expectedEveryMinutes, newestReadingAt };

  if (stats.lastRun.status === "failed") {
    return { ...base, health: "failing", problem: `Last run failed: ${stats.lastRun.error ?? "unknown error"}` };
  }
  if (expectedEveryMinutes !== null) {
    const staleAfterMs = MISSED_RUNS_BEFORE_STALE * expectedEveryMinutes * MINUTE_MS;
    // A feed that has never succeeded gets the same grace period from its first run (e.g. a long initial backfill).
    const since = stats.lastSuccessAt ?? stats.lastRun.startedAt;
    const sinceSuccess = now.getTime() - new Date(since).getTime();
    if (sinceSuccess > staleAfterMs) {
      const problem = stats.lastSuccessAt
        ? `No successful run for ${describeAge(sinceSuccess)} (expected every ${describeAge(expectedEveryMinutes * MINUTE_MS)})`
        : "No successful run yet";
      return { ...base, health: "stale", problem };
    }
  }
  return { ...base, health: "healthy", problem: null };
}
