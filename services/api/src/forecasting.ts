import type { Cache, ForecastResult, MlClient, ModelVersion, Repository, Sensor } from "./types.js";

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const HISTORY_DAYS = 28; // four weeks of weekday/time-of-day seasonality
export const MAX_ROWS_PER_DAY = 24 * 12; // 5-minute intervals, the finest any source provides

export interface ForecastDeps {
  repo: Repository;
  cache: Cache;
  ml: MlClient;
}

/** Exclusive upper bound that still includes `d`. */
export function justAfter(d: Date): Date {
  return new Date(d.getTime() + 1);
}

export async function savePoints({ repo, cache }: ForecastDeps, sensor: Sensor, modelVersionId: number, result: ForecastResult) {
  const saved = await repo.savePredictions(
    result.points.map((p) => ({
      sensorId: sensor.id,
      modelVersionId,
      targetTime: p.targetTime,
      horizonMinutes: p.horizonMinutes,
      predictedFlow: p.predictedFlow,
    })),
  );
  await cache.delByPrefix(`predictions:${sensor.id}:`);
  return saved;
}

/** Forecast forward from the sensor's newest reading: history -> model service -> persist -> invalidate cache. */
export async function forecastSensor(
  deps: ForecastDeps,
  sensor: Sensor,
  latest: Date,
  model: string,
  modelVersion: ModelVersion,
  horizonsMinutes: number[],
) {
  const from = new Date(latest.getTime() - HISTORY_DAYS * DAY_MS);
  const history = await deps.repo.getReadings(sensor.id, from, justAfter(latest), HISTORY_DAYS * MAX_ROWS_PER_DAY);
  const result = await deps.ml.forecast({
    sensorId: sensor.id,
    model,
    horizonsMinutes,
    history: history.map((h) => ({ observedAt: h.observedAt, flowVph: h.flowVph })),
  });
  const saved = await savePoints(deps, sensor, modelVersion.id, result);
  return { saved, points: result.points };
}

export interface CycleOptions {
  sources: string[];
  model: string;
  horizonsMinutes: number[];
  /** Skip sensors whose newest reading is older than this; their feed is down and the forecast would be stale. */
  maxStaleMinutes: number;
}

export interface CycleResult {
  forecasted: string[];
  skippedUnchanged: number;
  skippedStale: number;
  failed: { sensorId: string; error: string }[];
}

/**
 * One pass of the live forecasting loop. Forecasts every live sensor that has a reading
 * newer than the one it was last forecast from, so each new reading gets exactly one forecast.
 * `lastForecastFrom` carries that state between passes.
 */
export async function runForecastCycle(
  deps: ForecastDeps,
  opts: CycleOptions,
  lastForecastFrom: Map<string, string>,
  now: Date = new Date(),
): Promise<CycleResult> {
  const result: CycleResult = { forecasted: [], skippedUnchanged: 0, skippedStale: 0, failed: [] };
  const modelVersion = await deps.repo.getActiveModelVersion(opts.model);
  if (!modelVersion) throw new Error(`No active version of model "${opts.model}"`);

  const sensors = (await deps.repo.listSensors()).filter((s) => opts.sources.includes(s.source));
  for (const sensor of sensors) {
    if (!sensor.latestReadingAt) continue;
    const latest = new Date(sensor.latestReadingAt);
    if (now.getTime() - latest.getTime() > opts.maxStaleMinutes * MINUTE_MS) {
      result.skippedStale++;
      continue;
    }
    if (lastForecastFrom.get(sensor.id) === sensor.latestReadingAt) {
      result.skippedUnchanged++;
      continue;
    }
    try {
      await forecastSensor(deps, sensor, latest, opts.model, modelVersion, opts.horizonsMinutes);
      lastForecastFrom.set(sensor.id, sensor.latestReadingAt);
      result.forecasted.push(sensor.id);
    } catch (e) {
      result.failed.push({ sensorId: sensor.id, error: (e as Error).message });
    }
  }
  return result;
}
