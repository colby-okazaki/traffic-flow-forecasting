import { describe, expect, it } from "vitest";
import { seriesWithGaps, timeTicks } from "./ForecastChart";

const t = (minutes: number) => new Date(Date.UTC(2026, 11, 4, 12, minutes)).toISOString();
const ms = (minutes: number) => Date.UTC(2026, 11, 4, 12, minutes);

describe("seriesWithGaps", () => {
  it("keeps a continuous series as is and skips empty values", () => {
    const points = [
      { time: t(0), actual: 100, predicted: null },
      { time: t(5), actual: 110, predicted: 105 },
      { time: t(10), actual: null, predicted: 120 },
    ];
    expect(seriesWithGaps(points, "actual")).toEqual([
      { t: ms(0), v: 100 },
      { t: ms(5), v: 110 },
    ]);
    expect(seriesWithGaps(points, "predicted").map((p) => p.v)).toEqual([105, 120]);
  });

  it("breaks the line across an outage longer than 30 minutes", () => {
    const points = [
      { time: t(0), actual: 100, predicted: null },
      { time: t(30), actual: 120, predicted: null }, // exactly 30 min: still connected
      { time: t(90), actual: 140, predicted: null }, // 60 min gap
    ];
    expect(seriesWithGaps(points, "actual")).toEqual([
      { t: ms(0), v: 100 },
      { t: ms(30), v: 120 },
      { t: ms(60), v: null },
      { t: ms(90), v: 140 },
    ]);
  });

  it("returns nothing for an empty series", () => {
    expect(seriesWithGaps([], "actual")).toEqual([]);
  });
});

describe("timeTicks", () => {
  it("puts about eight ticks on whole local hours", () => {
    // 6 a.m. to 6 p.m. in Los Angeles (UTC-8 in December): two-hourly ticks from 6 a.m.
    const start = Date.parse("2026-12-07T14:00:00Z");
    const end = Date.parse("2026-12-08T02:00:00Z");
    const ticks = timeTicks(start, end, "America/Los_Angeles");
    expect(ticks).toHaveLength(7);
    expect(new Date(ticks[0]).toISOString()).toBe("2026-12-07T14:00:00.000Z");
    expect(ticks[1] - ticks[0]).toBe(2 * 3600_000);
  });

  it("aligns long windows to local noon and midnight", () => {
    const start = Date.parse("2026-12-07T09:30:00Z"); // 1:30 a.m. Pacific
    const end = start + 3 * 24 * 3600_000;
    const ticks = timeTicks(start, end, "America/Los_Angeles");
    expect(ticks.length).toBeLessThanOrEqual(8);
    // Twelve-hourly: noon, then midnight Pacific.
    expect(new Date(ticks[0]).toISOString()).toBe("2026-12-07T20:00:00.000Z");
    expect(new Date(ticks[1]).toISOString()).toBe("2026-12-08T08:00:00.000Z");
  });
});
