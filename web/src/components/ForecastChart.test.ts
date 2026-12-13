import { describe, expect, it } from "vitest";
import { seriesWithGaps } from "./ForecastChart";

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
