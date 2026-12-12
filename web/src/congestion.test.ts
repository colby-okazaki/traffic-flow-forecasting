import { describe, expect, it } from "vitest";
import type { SensorTraffic } from "./api";
import { countLevels, describeSpeed, slowest } from "./congestion";

const row = (sensorId: string, speedMph: number | null, overrides: Partial<SensorTraffic> = {}): SensorTraffic => ({
  sensorId,
  speedMph,
  flowVph: 4000,
  freeFlowMph: 66.4,
  level: speedMph === null ? "unknown" : speedMph / 66.4 < 0.5 ? "congested" : speedMph / 66.4 < 0.85 ? "slow" : "free",
  time: "2026-12-07T19:00:00.000Z",
  ...overrides,
});

describe("congestion summary", () => {
  it("counts sensors per level", () => {
    expect(countLevels([row("a", 60), row("b", 41), row("c", 20), row("d", null)])).toEqual({ free: 1, slow: 1, congested: 1, unknown: 1 });
  });

  it("lists the slow and congested sensors, slowest relative to free flow first", () => {
    const rows = [row("a", 60), row("b", 41), row("c", 20), row("d", null), row("e", 30, { freeFlowMph: 35, level: "free" })];
    expect(slowest(rows, 2).map((r) => r.sensorId)).toEqual(["c", "b"]);
    expect(slowest(rows, 5).map((r) => r.sensorId)).toEqual(["c", "b"]); // moving freely is not slow
  });

  it("leaves out stations filled in from a measured neighbour", () => {
    const rows = [row("a", 20), row("b", 20, { inferred: true }), row("c", 30, { estimated: true })];
    expect(slowest(rows, 5).map((r) => r.sensorId)).toEqual(["a", "c"]);
  });

  it("describes a speed", () => {
    expect(describeSpeed(row("a", 41.2))).toBe("41 mph, slow (free flow 66 mph)");
    expect(describeSpeed(row("a", null, { flowVph: 0 }))).toBe("No vehicles counted");
    expect(describeSpeed(row("a", 60, { stale: true }))).toBe("Not measuring right now");
    expect(describeSpeed(undefined)).toBe("No data at this time");
  });
});
