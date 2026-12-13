import { Router } from "express";
import { z } from "zod";
import { congestionLevel, STALE_AFTER_MINUTES, type CongestionLevel } from "../congestion.js";
import { HttpError } from "../errors.js";
import { DAY_MS, HISTORY_DAYS, MINUTE_MS } from "../forecasting.js";
import { fillGaps } from "../fill.js";
import type { LatestSpeed } from "../types.js";
import { localSlot, LOCAL_TIME_ZONE, profilesBySensor, TYPICAL_DAYS } from "../typical.js";
import { CONGESTION_HORIZONS, congestionData, newestOf, THRESHOLDS, type CongestionData, type CongestionRouterDeps } from "./congestion.js";

/** How far from the newest reading the map can go: back over the stored history, ahead a week. */
export const MAX_PAST_DAYS = HISTORY_DAYS;
export const MAX_AHEAD_DAYS = 7;
/** A requested time this close to the newest reading (or a model horizon after it) counts as that time. */
const SNAP_MS = 2.5 * MINUTE_MS;
/** In the past, a sensor shows its newest reading in the 10 minutes up to the requested time. */
const HISTORY_TOLERANCE_MINUTES = 10;

const trafficQuery = z.object({
  source: z.string().min(1).max(64),
  model: z.string().min(1).max(64).default("baseline"),
  at: z.string().datetime({ offset: true }).optional(),
});

/**
 * live      the newest reading of every sensor
 * history   what the sensors measured at a past time
 * forecast  the speed model's forecast, 15, 30 or 60 minutes after the newest reading
 * typical   further ahead: the average at that weekday and time of day over the last four weeks
 */
export type TrafficMode = "live" | "history" | "forecast" | "typical";

export interface SensorTraffic {
  sensorId: string;
  speedMph: number | null;
  /** Measured readings only; forecasts and typical speeds have no flow. */
  flowVph: number | null;
  freeFlowMph: number | null;
  level: CongestionLevel;
  /** When the speed was measured, or the time it is forecast or typical for. */
  time: string;
  /** Typical speeds: how many past readings the average is over, and whether they are from the same weekday. */
  samples?: number;
  basis?: "weekday" | "any day";
  /** Live only: the sensor stopped measuring a while before the others, so it has no current level. */
  stale?: boolean;
  /** Live and past times: Caltrans' estimate for a station that was not measuring (map only). */
  estimated?: boolean;
  /** Not measuring: taken from the nearest measured stations on the same road and direction (see fill.ts). */
  inferred?: boolean;
}

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

function row(sensorId: string, speed: number | null, freeFlow: number | null, time: string, extra: Partial<SensorTraffic> = {}): SensorTraffic {
  const speedMph = round1(speed);
  const freeFlowMph = round1(freeFlow);
  return { sensorId, speedMph, flowVph: null, freeFlowMph, level: congestionLevel(speedMph, freeFlowMph), time, ...extra };
}

/**
 * Traffic on every sensor of a region at one time, past or future, for the map's time slider.
 * Levels always compare with each sensor's current free-flow speed, so colours mean the same thing
 * at every time.
 */
export function trafficRouter(deps: CongestionRouterDeps): Router {
  const { repo, cache, cacheTtlSeconds } = deps;
  const router = Router();

  router.get("/", async (req, res) => {
    const q = trafficQuery.parse(req.query);
    const latest = await repo.latestSpeeds(q.source, HISTORY_DAYS);
    const newestIso = newestOf(latest);
    const base = { source: q.source, timeZone: LOCAL_TIME_ZONE, thresholds: THRESHOLDS, newestReadingAt: newestIso || null };
    if (!newestIso) {
      res.json({ data: { ...base, at: null, mode: "live", sensors: [] } });
      return;
    }
    const newest = new Date(newestIso).getTime();
    const at = q.at ? new Date(q.at).getTime() : newest;
    if (at < newest - MAX_PAST_DAYS * DAY_MS || at > newest + MAX_AHEAD_DAYS * DAY_MS) {
      throw new HttpError(400, `"at" must be within ${MAX_PAST_DAYS} days before and ${MAX_AHEAD_DAYS} days after the newest reading (${newestIso})`);
    }
    const freeFlow = new Map(latest.map((l) => [l.sensorId, l.freeFlowMph]));
    const placed = (await repo.listSensors()).filter((s) => s.source === q.source);
    const offset = at - newest;
    const horizon = CONGESTION_HORIZONS.find((h) => Math.abs(offset - h * MINUTE_MS) <= SNAP_MS);

    if (Math.abs(offset) <= SNAP_MS) {
      const estimates = await repo.estimatesAt(q.source, new Date(newest), HISTORY_TOLERANCE_MINUTES);
      res.json({ data: { ...base, at: newestIso, mode: "live", sensors: fillGaps(liveRows(latest, newest), placed, estimates) } });
      return;
    }

    if (horizon !== undefined) {
      const version = await repo.getActiveModelVersion({ name: q.model, target: "speed" });
      if (!version) throw new HttpError(400, `No active speed version of model "${q.model}"`);
      const { data } = JSON.parse((await congestionData(deps, q.source, version, latest)).body) as { data: CongestionData };
      const time = new Date(newest + horizon * MINUTE_MS).toISOString();
      const sensors = data.sensors.map((c) => {
        const f = c.stale ? undefined : c.forecasts.find((p) => p.horizonMinutes === horizon);
        return row(c.sensorId, f?.speedMph ?? null, c.freeFlowMph, time);
      });
      const filled = fillGaps(sensors, placed);
      res.json({ data: { ...base, at: time, mode: "forecast", model: version.name, modelVersion: version.version, horizonMinutes: horizon, sensors: filled } });
      return;
    }

    const mode: TrafficMode = offset < 0 ? "history" : "typical";
    const atDate = new Date(Math.floor(at / MINUTE_MS) * MINUTE_MS);
    const key = `congestion:${q.source}:traffic:${mode}:${atDate.toISOString()}:${newestIso}`;
    const cached = await cache.get(key);
    if (cached) {
      res.set("x-cache", "HIT").type("application/json").send(cached);
      return;
    }

    let sensors: SensorTraffic[];
    if (mode === "history") {
      const [readings, estimates] = await Promise.all([
        repo.readingsAt(q.source, atDate, HISTORY_TOLERANCE_MINUTES),
        repo.estimatesAt(q.source, atDate, HISTORY_TOLERANCE_MINUTES),
      ]);
      const measured = readings.map((r) => ({ ...row(r.sensorId, r.speedMph, freeFlow.get(r.sensorId) ?? null, r.observedAt), flowVph: r.flowVph }));
      sensors = fillGaps(measured, placed, estimates);
    } else {
      const { weekday, slot } = localSlot(atDate);
      const averages = await repo.slotAverages({
        source: q.source,
        slot,
        target: "speed",
        before: new Date(newest),
        days: TYPICAL_DAYS,
        timeZone: LOCAL_TIME_ZONE,
      });
      sensors = [...profilesBySensor(averages)]
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([sensorId, profile]) => {
          const t = profile.at(weekday, slot);
          return t ? [row(sensorId, t.value, freeFlow.get(sensorId) ?? null, atDate.toISOString(), { samples: t.samples, basis: t.basis })] : [];
        });
      sensors = fillGaps(sensors, placed);
    }
    const body = JSON.stringify({ data: { ...base, at: atDate.toISOString(), mode, sensors } });
    await cache.set(key, body, cacheTtlSeconds);
    res.set("x-cache", "MISS").type("application/json").send(body);
  });

  return router;
}

/** Newest readings; a sensor that stopped measuring a while before the others has no current level. */
function liveRows(latest: LatestSpeed[], newest: number): SensorTraffic[] {
  return latest.map((l) => {
    const stale = newest - new Date(l.observedAt).getTime() > STALE_AFTER_MINUTES * MINUTE_MS;
    const r = { ...row(l.sensorId, l.speedMph, l.freeFlowMph, l.observedAt), flowVph: l.flowVph };
    return stale ? { ...r, level: "unknown" as const, stale: true } : r;
  });
}
