import { Router } from "express";
import { z } from "zod";
import { mapLimit } from "../concurrency.js";
import {
  CONGESTED_BELOW,
  FREE_FLOW_PERCENTILE,
  MIN_FREE_FLOW_DAYS,
  REFERENCE_FREE_FLOW_MPH,
  sensorCongestion,
  SLOW_BELOW,
  STALE_AFTER_MINUTES,
  type SensorCongestion,
} from "../congestion.js";
import { HttpError } from "../errors.js";
import { forecastSensor, HISTORY_DAYS, justAfter, MINUTE_MS } from "../forecasting.js";
import type { Cache, ForecastPoint, LatestSpeed, MlClient, ModelVersion, Repository, Sensor } from "../types.js";

/** The map shows the level now and at each of these horizons. */
export const CONGESTION_HORIZONS = [15, 30, 60];
/** Speed forecasts made on demand at once; the model service answers each in a few milliseconds. */
const FORECAST_CONCURRENCY = 4;

const congestionQuery = z.object({
  source: z.string().min(1).max(64),
  model: z.string().min(1).max(64).default("baseline"),
});

export interface CongestionRouterDeps {
  repo: Repository;
  cache: Cache;
  ml: MlClient;
  cacheTtlSeconds: number;
}

export interface CongestionData {
  source: string;
  model: string;
  modelVersion: string;
  horizonsMinutes: number[];
  thresholds: typeof THRESHOLDS;
  sensors: SensorCongestion[];
}

export const THRESHOLDS = {
  freeFlowPercentile: FREE_FLOW_PERCENTILE,
  minFreeFlowDays: MIN_FREE_FLOW_DAYS,
  referenceFreeFlowMph: REFERENCE_FREE_FLOW_MPH,
  slowBelow: SLOW_BELOW,
  congestedBelow: CONGESTED_BELOW,
  staleAfterMinutes: STALE_AFTER_MINUTES,
};

/** The newest reading time across `latest`, or "" when there is none. */
export const newestOf = (latest: LatestSpeed[]) => latest.reduce((max, l) => (l.observedAt > max ? l.observedAt : max), "");

/**
 * Every sensor's level now and at each horizon, from the cache when nothing has changed since.
 * Forecasts the live worker has not made yet (a historical region, or a model trained since) are
 * made here and stored.
 */
export async function congestionData(
  { repo, cache, ml, cacheTtlSeconds }: CongestionRouterDeps,
  source: string,
  version: ModelVersion,
  latest: LatestSpeed[],
): Promise<{ body: string; hit: boolean }> {
  const deps = { repo, cache, ml };
  const newest = newestOf(latest);
  const key = `congestion:${source}:${version.name}:${version.version}:${newest}`;
  const cached = await cache.get(key);
  if (cached) return { body: cached, hit: true };

  async function speedForecasts(sensor: Sensor | undefined, l: LatestSpeed) {
    const from = new Date(l.observedAt);
    const stored = await repo.getPredictions(
      l.sensorId,
      justAfter(from),
      new Date(from.getTime() + Math.max(...CONGESTION_HORIZONS) * MINUTE_MS + 1),
      version,
    );
    const made = (p: ForecastPoint) => new Date(p.targetTime).getTime() - p.horizonMinutes * MINUTE_MS === from.getTime();
    const fromLatest = stored.filter(made);
    // A speed model forecasts from the newest speed. Without one now (no vehicles passed), its forecasts
    // would start from an older reading and not line up with this one, so there are none.
    if (fromLatest.length >= CONGESTION_HORIZONS.length || !sensor || l.speedMph === null) {
      return { points: fromLatest, failed: false };
    }
    try {
      const { points } = await forecastSensor(deps, sensor, from, version, CONGESTION_HORIZONS);
      return { points, failed: false };
    } catch {
      return { points: fromLatest, failed: true };
    }
  }

  const sensors = new Map((await repo.listSensors()).map((s) => [s.id, s]));
  const newestMs = new Date(newest).getTime();
  let incomplete = false;
  const rows: SensorCongestion[] = await mapLimit(latest, FORECAST_CONCURRENCY, async (l) => {
    if (newestMs - new Date(l.observedAt).getTime() > STALE_AFTER_MINUTES * MINUTE_MS) {
      return sensorCongestion(l, [], CONGESTION_HORIZONS, true);
    }
    const { points, failed } = await speedForecasts(sensors.get(l.sensorId), l);
    incomplete ||= failed;
    return sensorCongestion(l, points, CONGESTION_HORIZONS);
  });

  const data: CongestionData = {
    source,
    model: version.name,
    modelVersion: version.version,
    horizonsMinutes: CONGESTION_HORIZONS,
    thresholds: THRESHOLDS,
    sensors: rows,
  };
  const body = JSON.stringify({ data });
  // A forecast that failed (model service down) is retried on the next request instead of cached as missing.
  if (!incomplete) await cache.set(key, body, cacheTtlSeconds);
  return { body, hit: false };
}

/** How congested every sensor in a region is now and over the next hour, for the map. */
export function congestionRouter(deps: CongestionRouterDeps): Router {
  const router = Router();
  router.get("/", async (req, res) => {
    const { source, model } = congestionQuery.parse(req.query);
    const version = await deps.repo.getActiveModelVersion({ name: model, target: "speed" });
    if (!version) throw new HttpError(400, `No active speed version of model "${model}"`);
    const { body, hit } = await congestionData(deps, source, version, await deps.repo.latestSpeeds(source, HISTORY_DAYS));
    res.set("x-cache", hit ? "HIT" : "MISS").type("application/json").send(body);
  });
  return router;
}
