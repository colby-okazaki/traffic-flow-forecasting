import { congestionLevel } from "./congestion.js";
import type { EstimateReading, Sensor } from "./types.js";

/**
 * Filling in stations that are not measuring.
 *
 * Caltrans' live feed measures only about one station in eight in Los Angeles; for the rest it publishes
 * an estimate that mostly follows the usual pattern for the time of day, so it misses today's slowdowns.
 * A measured station a short way up or down the same road says more about the traffic there, so a
 * station without its own speed takes it from the nearest measured stations on its road and direction,
 * interpolated by distance. Only where none is close does it fall back to Caltrans' estimate.
 */
export const FILL_WITHIN_MILES = 2;

/** One station's traffic, as the map and the network summary use it. */
export interface FillableRow {
  sensorId: string;
  speedMph: number | null;
  flowVph: number | null;
  freeFlowMph: number | null;
  level: ReturnType<typeof congestionLevel>;
  time: string;
  stale?: boolean;
  /** Caltrans' estimate for a station that was not measuring. */
  estimated?: boolean;
  /** Taken from the nearest measured stations on the same road and direction. */
  inferred?: boolean;
}

type Located = Pick<Sensor, "id" | "road" | "direction" | "postmile">;

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);
const lerp = (a: number | null, b: number | null, w: number) => (a === null ? b : b === null ? a : a + (b - a) * w);

/**
 * Every station of `sensors` that has no current speed of its own in `rows` gets one from measured
 * neighbours within FILL_WITHIN_MILES, or else its Caltrans estimate, or else stays as it was.
 * Rows with their own speed are returned unchanged. Sorted by station id.
 */
export function fillGaps<R extends FillableRow>(rows: R[], sensors: Located[], estimates: EstimateReading[] = []): FillableRow[] {
  const own = new Map(rows.map((r) => [r.sensorId, r]));
  const measured = (id: string) => {
    const r = own.get(id);
    return r && !r.stale && !r.estimated && r.speedMph !== null ? r : undefined;
  };
  const estimateOf = new Map(estimates.map((e) => [e.sensorId, e]));

  // Measured stations along each road and direction, in postmile order.
  const lines = new Map<string, { postmile: number; row: R }[]>();
  for (const s of sensors) {
    const r = measured(s.id);
    if (!r || s.postmile === null || !s.road || !s.direction) continue;
    const key = `${s.road}|${s.direction}`;
    const line = lines.get(key) ?? [];
    line.push({ postmile: s.postmile, row: r });
    lines.set(key, line);
  }
  for (const line of lines.values()) line.sort((a, b) => a.postmile - b.postmile);

  const out = new Map<string, FillableRow>(rows.map((r) => [r.sensorId, r]));
  for (const s of sensors) {
    if (measured(s.id)) continue;
    const near = s.postmile !== null && s.road && s.direction ? neighbours(lines.get(`${s.road}|${s.direction}`) ?? [], s.postmile) : null;
    if (near) {
      out.set(s.id, { ...near, sensorId: s.id });
      continue;
    }
    const e = estimateOf.get(s.id);
    if (e) {
      const speedMph = round1(e.speedMph);
      const freeFlowMph = round1(e.freeFlowMph);
      out.set(s.id, {
        sensorId: s.id,
        speedMph,
        flowVph: e.flowVph,
        freeFlowMph,
        level: congestionLevel(speedMph, freeFlowMph),
        time: e.observedAt,
        estimated: true,
      });
    }
  }
  // Estimates for stations not in `sensors` (if any) are left out: they cannot be placed on a road.
  return [...out.values()].sort((a, b) => a.sensorId.localeCompare(b.sensorId));

  function neighbours(line: { postmile: number; row: R }[], postmile: number): FillableRow | null {
    let before: { postmile: number; row: R } | undefined;
    let after: { postmile: number; row: R } | undefined;
    for (const m of line) {
      if (m.postmile <= postmile) before = m;
      else {
        after = m;
        break;
      }
    }
    if (before && postmile - before.postmile > FILL_WITHIN_MILES) before = undefined;
    if (after && after.postmile - postmile > FILL_WITHIN_MILES) after = undefined;
    if (!before && !after) return null;
    const w = before && after ? (postmile - before.postmile) / (after.postmile - before.postmile || 1) : 0;
    const a = before ?? after!;
    const b = after ?? before!;
    const speedMph = round1(lerp(a.row.speedMph, b.row.speedMph, w));
    const freeFlowMph = round1(lerp(a.row.freeFlowMph, b.row.freeFlowMph, w));
    const nearest = !before ? after! : !after ? before : postmile - before.postmile <= after.postmile - postmile ? before : after;
    return {
      sensorId: "",
      speedMph,
      flowVph: null,
      freeFlowMph,
      level: congestionLevel(speedMph, freeFlowMph),
      time: nearest.row.time,
      inferred: true,
    };
  }
}
