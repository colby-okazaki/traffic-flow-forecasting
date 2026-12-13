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
  /** Every model forecasts every live sensor, so their live accuracy can be compared. */
  models: string[];
  horizonsMinutes: number[];
  /** Skip sensors whose newest reading is older than this; their feed is down and the forecast would be stale. */
  maxStaleMinutes: number;
}

export interface CycleResult {
  forecasted: { model: string; sensorId: string }[];
  skippedUnchanged: number;
  skippedStale: number;
  /** Models with no active version yet, such as XGBoost before its first training run. */
  skippedModels: string[];
  failed: { model: string; sensorId: string; error: string }[];
}

/**
 * One pass of the live forecasting loop. For each model, forecasts every live sensor that has a
 * reading newer than the one it was last forecast from, so each new reading gets exactly one
 * forecast per model. `lastForecastFrom` carries that state between passes.
 */
export async function runForecastCycle(
  deps: ForecastDeps,
  opts: CycleOptions,
  lastForecastFrom: Map<string, string>,
  now: Date = new Date(),
): Promise<CycleResult> {
  const result: CycleResult = { forecasted: [], skippedUnchanged: 0, skippedStale: 0, skippedModels: [], failed: [] };
  const live = (await deps.repo.listSensors()).filter((s) => opts.sources.includes(s.source) && s.latestReadingAt);
  const fresh = live.filter((s) => now.getTime() - new Date(s.latestReadingAt!).getTime() <= opts.maxStaleMinutes * MINUTE_MS);
  result.skippedStale = live.length - fresh.length;

  for (const model of opts.models) {
    const modelVersion = await deps.repo.getActiveModelVersion(model);
    if (!modelVersion) {
      result.skippedModels.push(model);
      continue;
    }
    for (const sensor of fresh) {
      const key = `${model}|${sensor.id}`;
      if (lastForecastFrom.get(key) === sensor.latestReadingAt) {
        result.skippedUnchanged++;
        continue;
      }
      try {
        await forecastSensor(deps, sensor, new Date(sensor.latestReadingAt!), model, modelVersion, opts.horizonsMinutes);
        lastForecastFrom.set(key, sensor.latestReadingAt!);
        result.forecasted.push({ model, sensorId: sensor.id });
      } catch (e) {
        result.failed.push({ model, sensorId: sensor.id, error: (e as Error).message });
      }
    }
  }
  return result;
}
