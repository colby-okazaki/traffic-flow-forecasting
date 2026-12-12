import { describe, expect, it } from "vitest";
import { fillGaps, type FillableRow } from "../src/fill.js";
import { congestionLevel } from "../src/congestion.js";

const T = "2026-12-09T20:30:00.000Z";
const at = (id: string, postmile: number | null, road = "I-5", direction: "N" | "S" = "N") => ({ id, road, direction, postmile });
const measured = (sensorId: string, speedMph: number, freeFlowMph = 65): FillableRow => ({
  sensorId,
  speedMph,
  flowVph: 4000,
  freeFlowMph,
  level: congestionLevel(speedMph, freeFlowMph),
  time: T,
});
const estimate = (sensorId: string, speedMph: number) => ({ sensorId, observedAt: T, flowVph: 5000, speedMph, freeFlowMph: 65 });
const byId = (rows: FillableRow[]) => Object.fromEntries(rows.map((r) => [r.sensorId, r]));

describe("fillGaps", () => {
  it("interpolates between the measured stations on either side", () => {
    const rows = byId(fillGaps([measured("a", 60), measured("b", 20)], [at("a", 10), at("x", 11), at("b", 12)], [estimate("x", 63)]));
    expect(rows.x).toMatchObject({ speedMph: 40, freeFlowMph: 65, level: "slow", inferred: true, flowVph: null });
    expect(rows.x.estimated).toBeUndefined();
    expect(rows.a).toEqual(measured("a", 60));
  });

  it("copies the one measured neighbour in reach and ignores the far one", () => {
    const rows = byId(fillGaps([measured("a", 30), measured("b", 65)], [at("a", 10), at("x", 11.5), at("b", 20)]));
    expect(rows.x).toMatchObject({ speedMph: 30, inferred: true });
  });

  it("falls back to Caltrans' estimate when no measured station is close", () => {
    const rows = byId(fillGaps([measured("a", 30)], [at("a", 10), at("x", 15)], [estimate("x", 63)]));
    expect(rows.x).toMatchObject({ speedMph: 63, estimated: true, level: "free" });
    expect(rows.x.inferred).toBeUndefined();
  });

  it("only uses stations on the same road and direction", () => {
    const rows = byId(fillGaps([measured("a", 20)], [at("a", 10, "I-5", "S"), at("x", 10, "I-5", "N"), at("y", 10, "I-405", "N")]));
    expect(rows.x).toBeUndefined();
    expect(rows.y).toBeUndefined();
  });

  it("replaces a station that stopped measuring, and leaves one without a postmile alone", () => {
    const stale: FillableRow = { ...measured("x", 65), stale: true, level: "unknown" };
    const rows = byId(fillGaps([measured("a", 25), stale], [at("a", 10), at("x", 10.5), at("n", null)], [estimate("n", 40)]));
    expect(rows.x).toMatchObject({ speedMph: 25, inferred: true });
    expect(rows.n).toMatchObject({ speedMph: 40, estimated: true });
  });
});
