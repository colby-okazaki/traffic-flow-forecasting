import { describe, expect, it } from "vitest";
import type { Sensor, SensorTraffic } from "./api";
import { alongRoad, forecastTiles, levelOf, speedOrigin, stoppedSince, summarize } from "./outlook";
import { parseRoute, href } from "./router";

const T = { slowBelow: 0.85, congestedBelow: 0.5 };
const NOW = Date.parse("2026-12-07T21:35:00Z"); // 1:35 PM in Los Angeles
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe("forecast strip", () => {
  it("shows now, the model's forecasts, then the typical value at each following whole hour", () => {
    const tiles = forecastTiles({
      now: { time: NOW, value: 62 },
      upcoming: {
        issuedFrom: at(0),
        points: [
          { time: at(15), horizonMinutes: 15, predicted: 55 },
          { time: at(30), horizonMinutes: 30, predicted: 40 },
          { time: at(60), horizonMinutes: 60, predicted: 30 },
        ],
      },
      // Typical values every 15 minutes for the next four hours.
      typical: Array.from({ length: 17 }, (_, i) => ({ time: at(i * 15 - 5), value: 20 + i, samples: 4, basis: "weekday" as const })),
      freeFlowMph: 64,
      thresholds: T,
      hoursAhead: 4,
    });
    expect(tiles.map((t) => [t.kind, t.minutesAhead, t.level])).toEqual([
      ["now", 0, "free"],
      ["forecast", 15, "free"],
      ["forecast", 30, "slow"],
      ["forecast", 60, "congested"],
      ["typical", 85, "congested"], // 3 PM, the first whole hour after the last forecast
      ["typical", 145, "congested"],
      ["typical", 205, "slow"], // 34 mph is 53% of free flow
    ]);
    expect(new Date(tiles[4].time).toISOString()).toBe("2026-12-07T23:00:00.000Z");
  });

  it("is empty without a reading, and leaves flow uncoloured", () => {
    expect(forecastTiles({ now: null, upcoming: null, typical: [], freeFlowMph: 65, thresholds: T })).toEqual([]);
    const [tile] = forecastTiles({ now: { time: NOW, value: 5000 }, upcoming: null, typical: [], freeFlowMph: null, thresholds: T });
    expect(tile.level).toBe("unknown");
  });

  it("levels speeds against free flow", () => {
    expect(levelOf(56, 65, T)).toBe("free");
    expect(levelOf(55, 65, T)).toBe("slow"); // 85% of 65 is 55.25
    expect(levelOf(40, 65, T)).toBe("slow");
    expect(levelOf(30, 65, T)).toBe("congested");
    expect(levelOf(null, 65, T)).toBe("unknown");
  });
});

describe("network summary", () => {
  const row = (speedMph: number | null, level: SensorTraffic["level"], estimated = false): SensorTraffic => ({
    sensorId: "x",
    speedMph,
    flowVph: 1000,
    freeFlowMph: 60,
    level,
    time: at(0),
    estimated,
  });
  it("averages speeds and counts measured, filled-in and estimated stations", () => {
    const s = summarize([row(60, "free"), row(30, "slow", true), row(null, "unknown"), row(66, "free"), { ...row(24, "congested"), inferred: true }]);
    expect(s.measuring).toBe(2);
    expect(s.inferred).toBe(1);
    expect(s.estimated).toBe(1);
    expect(s.avgSpeedMph).toBe(45);
    expect(s.avgShareOfFreeFlow).toBeCloseTo((1 + 0.5 + 1 + 0.4) / 4); // faster than free flow counts as 100%
    expect(s.counts).toEqual({ free: 2, slow: 1, congested: 1, unknown: 1 });
  });
});

describe("along the road", () => {
  const s = (id: string, postmile: number | null, direction = "S"): Sensor => ({
    id,
    name: id,
    road: "I-405",
    direction,
    latitude: 34,
    longitude: -118,
    lanes: 4,
    source: "pems",
    postmile,
    latestReadingAt: null,
  });
  it("lists neighbours in driving order", () => {
    const all = [s("a", 1), s("b", 2), s("c", 3), s("d", 4), s("e", 5), s("n", 3, "N")];
    // Southbound drives down the postmiles.
    expect(alongRoad(all, "c", 1).map((x) => x.id)).toEqual(["d", "c", "b"]);
    expect(alongRoad(all, "e", 2).map((x) => x.id)).toEqual(["e", "d", "c"]);
    expect(alongRoad(all, "missing")).toEqual([]);
  });
});

describe("routes", () => {
  it("round-trips every page through the URL", () => {
    for (const r of [{ page: "map" }, { page: "station", id: "pems-717046" }, { page: "accuracy" }, { page: "about" }] as const) {
      expect(parseRoute(href(r))).toEqual(r);
    }
    expect(parseRoute("")).toEqual({ page: "map" });
    expect(parseRoute("#/nope")).toEqual({ page: "map" });
  });
});

describe("where a detector's speed comes from", () => {
  const TZ = "America/Los_Angeles";
  const row: SensorTraffic = { sensorId: "a", speedMph: 60, flowVph: null, freeFlowMph: 65, level: "free", time: at(0) };

  it("says measured only for the detector's own speed", () => {
    expect(speedOrigin(row, TZ)).toBe("Measured 1:35 PM");
    expect(speedOrigin({ ...row, inferred: true }, TZ)).toBe("From the nearest measuring detectors at 1:35 PM, not measured here");
    expect(speedOrigin({ ...row, estimated: true }, TZ)).toBe("Caltrans estimate for 1:35 PM, not measured here");
    expect(speedOrigin({ ...row, stale: true }, TZ)).toBe("Not measuring right now · last 1:35 PM");
  });

  it("says when a detector that stopped last measured", () => {
    expect(stoppedSince(at(0), at(0), 30, TZ)).toBeNull();
    expect(stoppedSince(at(-30), at(0), 30, TZ)).toBeNull();
    expect(stoppedSince(at(-35), at(0), 30, TZ)).toBe("Today, 1:00 PM");
    expect(stoppedSince(at(-4 * 1440), at(0), 30, TZ)).toBe("Thu, Dec 3, 1:35 PM");
    expect(stoppedSince(null, at(0), 30, TZ)).toBeNull();
  });
});
