import { Router } from "express";
import { z } from "zod";
import { computeErrorMetrics, mergeActualVsPredicted } from "../comparison.js";
import { HttpError } from "../errors.js";
import {
  DAY_MS,
  forecastSensor,
  HISTORY_DAYS,
  HOUR_MS,
  justAfter,
  MAX_ROWS_PER_DAY,
  MINUTE_MS,
  savePoints,
} from "../forecasting.js";
import type { Cache, MlClient, Repository, Sensor } from "../types.js";

const readingsQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 90).default(24),
  limit: z.coerce.number().int().min(1).max(50_000).default(5_000),
});

const model = z.string().min(1).max(64).default("baseline");

const predictionsQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 7).default(24),
  horizon: z.coerce.number().int().positive().optional(),
  model,
});

const comparisonQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 30).default(24),
  horizon: z.coerce.number().int().positive().default(15),
  model,
});

const horizons = z.array(z.number().int().positive().max(24 * 60)).min(1).max(12).default([15, 30, 60]);

const forecastBody = z.object({
  model,
  horizonsMinutes: horizons,
});

const backfillBody = z.object({
  model,
  horizonsMinutes: horizons,
  hours: z.number().int().min(1).max(24 * 14).default(24 * 7),
  stepMinutes: z.number().int().min(5).max(24 * 60).default(15),
});

export interface SensorRouterDeps {
  repo: Repository;
  cache: Cache;
  ml: MlClient;
  cacheTtlSeconds: number;
}

/**
 * All time windows end at the sensor's newest reading ("as of"), not the wall clock,
 * because public traffic feeds are often published weeks or months late.
 */
function asOf(sensor: Sensor): Date | null {
  return sensor.latestReadingAt ? new Date(sensor.latestReadingAt) : null;
}

export function sensorRouter({ repo, cache, ml, cacheTtlSeconds }: SensorRouterDeps): Router {
  const router = Router();
  const deps = { repo, cache, ml };

  async function requireSensor(id: string) {
    const sensor = await repo.getSensor(id);
    if (!sensor) throw new HttpError(404, `Sensor ${id} not found`);
    return sensor;
  }

  function requireData(sensor: Sensor): Date {
    const latest = asOf(sensor);
    if (!latest) throw new HttpError(422, `Sensor ${sensor.id} has no readings yet`);
    return latest;
  }

  async function activeModel(name: string) {
    const version = await repo.getActiveModelVersion(name);
    if (!version) throw new HttpError(400, `No active version of model "${name}"`);
    return version;
  }

  router.get("/", async (_req, res) => {
    res.json({ data: await repo.listSensors() });
  });

  router.get("/:id", async (req, res) => {
    res.json({ data: await requireSensor(req.params.id) });
  });

  router.get("/:id/readings", async (req, res) => {
    const { hours, limit } = readingsQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);
    if (!latest) {
      res.json({ data: [], asOf: null });
      return;
    }
    const from = new Date(latest.getTime() - hours * HOUR_MS);
    res.json({ data: await repo.getReadings(sensor.id, from, justAfter(latest), limit), asOf: sensor.latestReadingAt });
  });

  router.get("/:id/predictions", async (req, res) => {
    const { hours, horizon, model } = predictionsQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);

    const key = `predictions:${sensor.id}:${sensor.latestReadingAt}:${model}:${horizon ?? "all"}:${hours}`;
    const cached = await cache.get(key);
    if (cached) {
      res.set("x-cache", "HIT").type("application/json").send(cached);
      return;
    }

    const data = latest
      ? await repo.getPredictions(sensor.id, justAfter(latest), new Date(latest.getTime() + hours * HOUR_MS), model, horizon)
      : [];
    const body = JSON.stringify({ data, asOf: sensor.latestReadingAt });
    await cache.set(key, body, cacheTtlSeconds);
    res.set("x-cache", "MISS").type("application/json").send(body);
  });

  router.get("/:id/comparison", async (req, res) => {
    const { hours, horizon, model } = comparisonQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);
    if (!latest) {
      res.json({ data: { horizonMinutes: horizon, model, metrics: computeErrorMetrics([]), points: [] }, asOf: null });
      return;
    }
    const from = new Date(latest.getTime() - hours * HOUR_MS);
    // Extend predictions past the newest reading so the latest forecast shows up ahead of the actuals.
    const predictionsTo = new Date(latest.getTime() + horizon * MINUTE_MS + 1);
    const [readings, predictions] = await Promise.all([
      repo.getReadings(sensor.id, from, justAfter(latest), 50_000),
      repo.getPredictions(sensor.id, from, predictionsTo, model, horizon),
    ]);
    const points = mergeActualVsPredicted(readings, predictions);
    res.json({
      data: { horizonMinutes: horizon, model, metrics: computeErrorMetrics(points), points },
      asOf: sensor.latestReadingAt,
    });
  });

  // Forecast forward from the newest reading: history -> ML service -> persist -> invalidate cache.
  router.post("/:id/forecast", async (req, res) => {
    const { model, horizonsMinutes } = forecastBody.parse(req.body ?? {});
    const sensor = await requireSensor(req.params.id);
    const latest = requireData(sensor);
    const modelVersion = await activeModel(model);

    const { saved, points } = await forecastSensor(deps, sensor, latest, model, modelVersion, horizonsMinutes);

    res.status(201).json({
      data: { sensorId: sensor.id, model, modelVersion: modelVersion.version, asOf: sensor.latestReadingAt, saved, points },
    });
  });

  // Replay the model over the last `hours` of data, forecasting at every step as if it were live,
  // so actual-vs-predicted charts and error metrics can be computed without waiting for new data.
  router.post("/:id/backfill", async (req, res) => {
    const { model, horizonsMinutes, hours, stepMinutes } = backfillBody.parse(req.body ?? {});
    const sensor = await requireSensor(req.params.id);
    const latest = requireData(sensor);
    const modelVersion = await activeModel(model);

    const windowStart = latest.getTime() - hours * HOUR_MS;
    const historyDays = HISTORY_DAYS + Math.ceil(hours / 24);
    const history = await repo.getReadings(
      sensor.id,
      new Date(windowStart - HISTORY_DAYS * DAY_MS),
      justAfter(latest),
      historyDays * MAX_ROWS_PER_DAY,
    );
    const cutoffs: string[] = [];
    for (let t = windowStart; t <= latest.getTime(); t += stepMinutes * MINUTE_MS) {
      cutoffs.push(new Date(t).toISOString());
    }

    const result = await ml.backfill({
      sensorId: sensor.id,
      model,
      horizonsMinutes,
      cutoffs,
      history: history.map((h) => ({ observedAt: h.observedAt, flowVph: h.flowVph })),
    });
    const saved = await savePoints(deps, sensor, modelVersion.id, result);

    res.status(201).json({
      data: { sensorId: sensor.id, model, modelVersion: modelVersion.version, asOf: sensor.latestReadingAt, cutoffs: cutoffs.length, saved },
    });
  });

  return router;
}
