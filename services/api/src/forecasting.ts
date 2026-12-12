import { mapLimit } from "./concurrency.js";
import type { Cache, ForecastRequest, ForecastResult, MlClient, ModelVersion, Reading, Repository, Sensor, Target } from "./types.js";

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const HISTORY_DAYS = 28; // four weeks of weekday/time-of-day seasonality
export const MAX_ROWS_PER_DAY = 24 * 12; // 5-minute intervals, the finest any source provides
/** Sensors forecast at once in each cycle; each one's history is read once and shared by every model. */
export const CYCLE_CONCURRENCY = 4;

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
      predictedValue: p.predictedValue,
    })),
  );
  await Promise.all([cache.delByPrefix(`predictions:${sensor.id}:`), cache.delByPrefix(`congestion:${sensor.source}:`)]);
  return saved;
}

/** What the model service needs from each reading; it picks flow or speed by the request's target. */
export function toHistory(readings: Reading[]): ForecastRequest["history"] {
  return readings.map((r) => ({ observedAt: r.observedAt, flowVph: r.flowVph, speedMph: r.speedMph }));
}

/** Everything the models look at: the sensor's readings over the last four weeks, up to `latest`. */
export function loadHistory({ repo }: ForecastDeps, sensor: Sensor, latest: Date): Promise<Reading[]> {
  const from = new Date(latest.getTime() - HISTORY_DAYS * DAY_MS);
  return repo.getReadings(sensor.id, from, justAfter(latest), HISTORY_DAYS * MAX_ROWS_PER_DAY);
}

/** History -> model service -> persist -> invalidate cache. Forecasts start from the newest reading in `history`. */
export async function forecastFromHistory(
  deps: ForecastDeps,
  sensor: Sensor,
  history: Reading[],
  modelVersion: ModelVersion,
  horizonsMinutes: number[],
) {
  const result = await deps.ml.forecast({
    sensorId: sensor.id,
    model: modelVersion.name,
    target: modelVersion.target,
    horizonsMinutes,
    history: toHistory(history),
  });
  const saved = await savePoints(deps, sensor, modelVersion.id, result);
  return { saved, points: result.points };
}

/** Forecast forward from the sensor's newest reading. */
export async function forecastSensor(
  deps: ForecastDeps,
  sensor: Sensor,
  latest: Date,
  modelVersion: ModelVersion,
  horizonsMinutes: number[],
) {
  return forecastFromHistory(deps, sensor, await loadHistory(deps, sensor, latest), modelVersion, horizonsMinutes);
}

export interface CycleOptions {
  sources: string[];
  /** Flow, speed or both; each model forecasts each target it has an active version for. */
  targets: Target[];
  /** Every model forecasts every live sensor, so their live accuracy can be compared. */
  models: string[];
  horizonsMinutes: number[];
  /** Skip sensors whose newest reading is older than this; their feed is down and the forecast would be stale. */
  maxStaleMinutes: number;
}

export interface CycleResult {
  forecasted: { model: string; target: Target; sensorId: string }[];
  skippedUnchanged: number;
  skippedStale: number;
  /** "model/target" pairs with no active version yet, such as "xgboost/speed" before its first training run. */
  skippedModels: string[];
  failed: { model: string; target: Target; sensorId: string; error: string }[];
}

/**
 * One pass of the live forecasting loop. Forecasts every live sensor that has a reading newer than
 * the one it was last forecast from, with each model and target, so each new reading gets exactly one
 * forecast per model and target. `lastForecastFrom` carries that state between passes.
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

  const versions: ModelVersion[] = [];
  for (const target of opts.targets) {
    for (const model of opts.models) {
      const modelVersion = await deps.repo.getActiveModelVersion({ name: model, target });
      if (modelVersion) versions.push(modelVersion);
      else result.skippedModels.push(`${model}/${target}`);
    }
  }
  const keyOf = (v: ModelVersion, sensor: Sensor) => `${v.target}|${v.name}|${sensor.id}`;

  const perSensor = await mapLimit(fresh, CYCLE_CONCURRENCY, async (sensor) => {
    const forecasted: CycleResult["forecasted"] = [];
    const failed: CycleResult["failed"] = [];
    const due = versions.filter((v) => lastForecastFrom.get(keyOf(v, sensor)) !== sensor.latestReadingAt);
    result.skippedUnchanged += versions.length - due.length;
    if (!due.length) return { forecasted, failed };

    let history: Reading[];
    try {
      history = await loadHistory(deps, sensor, new Date(sensor.latestReadingAt!));
    } catch (e) {
      for (const v of due) failed.push({ model: v.name, target: v.target, sensorId: sensor.id, error: (e as Error).message });
      return { forecasted, failed };
    }
    for (const v of due) {
      try {
        await forecastFromHistory(deps, sensor, history, v, opts.horizonsMinutes);
        lastForecastFrom.set(keyOf(v, sensor), sensor.latestReadingAt!);
        forecasted.push({ model: v.name, target: v.target, sensorId: sensor.id });
      } catch (e) {
        failed.push({ model: v.name, target: v.target, sensorId: sensor.id, error: (e as Error).message });
      }
    }
    return { forecasted, failed };
  });
  for (const r of perSensor) {
    result.forecasted.push(...r.forecasted);
    result.failed.push(...r.failed);
  }
  return result;
}
