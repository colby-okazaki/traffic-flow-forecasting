import { Router } from "express";
import { z } from "zod";
import { computeErrorMetrics, latestForecast, mergeActualVsPredicted } from "../comparison.js";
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
  toHistory,
} from "../forecasting.js";
import { localSlot, LOCAL_TIME_ZONE, SLOT_MINUTES, TYPICAL_DAYS, TypicalProfile } from "../typical.js";
import { TARGETS, type Cache, type MlClient, type ModelRef, type Repository, type Sensor } from "../types.js";

const readingsQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 90).default(24),
  limit: z.coerce.number().int().min(1).max(50_000).default(5_000),
});

const model = z.string().min(1).max(64).default("baseline");
/** Flow (veh/h) or average speed (mph). */
const target = z.enum(TARGETS).default("flow");

const predictionsQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 7).default(24),
  horizon: z.coerce.number().int().positive().optional(),
  model,
  target,
});

const comparisonQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 30).default(24),
  horizon: z.coerce.number().int().positive().default(15),
  model,
  target,
});

const outlookQuery = z.object({
  target,
  pastHours: z.coerce.number().int().min(0).max(24 * 7).default(24),
  hours: z.coerce.number().int().min(1).max(24 * 7).default(24),
});

const horizons = z.array(z.number().int().positive().max(24 * 60)).min(1).max(12).default([15, 30, 60]);

const forecastBody = z.object({
  model,
  target,
  horizonsMinutes: horizons,
});

const backfillBody = z.object({
  model,
  target,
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

  async function activeModel(ref: ModelRef) {
    const version = await repo.getActiveModelVersion(ref);
    if (!version) throw new HttpError(400, `No active ${ref.target} version of model "${ref.name}"`);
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
    const { hours, horizon, model, target } = predictionsQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);

    const key = `predictions:${sensor.id}:${sensor.latestReadingAt}:${target}:${model}:${horizon ?? "all"}:${hours}`;
    const cached = await cache.get(key);
    if (cached) {
      res.set("x-cache", "HIT").type("application/json").send(cached);
      return;
    }

    const data = latest
      ? await repo.getPredictions(sensor.id, justAfter(latest), new Date(latest.getTime() + hours * HOUR_MS), { name: model, target }, horizon)
      : [];
    const body = JSON.stringify({ data, asOf: sensor.latestReadingAt });
    await cache.set(key, body, cacheTtlSeconds);
    res.set("x-cache", "MISS").type("application/json").send(body);
  });

  router.get("/:id/comparison", async (req, res) => {
    const { hours, horizon, model, target } = comparisonQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);
    if (!latest) {
      res.json({ data: { horizonMinutes: horizon, model, target, metrics: computeErrorMetrics([]), points: [], upcoming: null }, asOf: null });
      return;
    }
    const from = new Date(latest.getTime() - hours * HOUR_MS);
    // Extend predictions past the newest reading so the latest forecast shows up ahead of the actuals.
    const predictionsTo = new Date(latest.getTime() + horizon * MINUTE_MS + 1);
    const [readings, predictions, ahead] = await Promise.all([
      repo.getReadings(sensor.id, from, justAfter(latest), 50_000),
      repo.getPredictions(sensor.id, from, predictionsTo, { name: model, target }, horizon),
      // Every horizon of the newest forecast run, for the stretch of the chart after "now".
      repo.getPredictions(sensor.id, justAfter(latest), new Date(latest.getTime() + DAY_MS), { name: model, target }),
    ]);
    const points = mergeActualVsPredicted(readings, predictions, target);
    res.json({
      data: { horizonMinutes: horizon, model, target, metrics: computeErrorMetrics(points), points, upcoming: latestForecast(ahead) },
      asOf: sensor.latestReadingAt,
    });
  });

  // Typical values around the newest reading: the long-range outlook, and what is normal for the past.
  router.get("/:id/outlook", async (req, res) => {
    const { target, pastHours, hours } = outlookQuery.parse(req.query);
    const sensor = await requireSensor(req.params.id);
    const latest = asOf(sensor);
    if (!latest) {
      res.json({ data: { target, timeZone: LOCAL_TIME_ZONE, typicalDays: TYPICAL_DAYS, points: [] }, asOf: null });
      return;
    }
    const profile = new TypicalProfile(
      await repo.slotAverages({ sensorId: sensor.id, target, before: latest, days: TYPICAL_DAYS, timeZone: LOCAL_TIME_ZONE }),
    );
    const step = SLOT_MINUTES * MINUTE_MS;
    const start = Math.ceil((latest.getTime() - pastHours * HOUR_MS) / step) * step;
    const end = latest.getTime() + hours * HOUR_MS;
    const points = [];
    for (let t = start; t <= end; t += step) {
      const { weekday, slot } = localSlot(new Date(t));
      const typical = profile.at(weekday, slot);
      if (typical) points.push({ time: new Date(t).toISOString(), value: Math.round(typical.value * 10) / 10, samples: typical.samples, basis: typical.basis });
    }
    res.json({ data: { target, timeZone: LOCAL_TIME_ZONE, typicalDays: TYPICAL_DAYS, points }, asOf: sensor.latestReadingAt });
  });

  // Forecast forward from the newest reading: history -> ML service -> persist -> invalidate cache.
  router.post("/:id/forecast", async (req, res) => {
    const { model, target, horizonsMinutes } = forecastBody.parse(req.body ?? {});
    const sensor = await requireSensor(req.params.id);
    const latest = requireData(sensor);
    const modelVersion = await activeModel({ name: model, target });

    const { saved, points } = await forecastSensor(deps, sensor, latest, modelVersion, horizonsMinutes);

    res.status(201).json({
      data: { sensorId: sensor.id, model, target, modelVersion: modelVersion.version, asOf: sensor.latestReadingAt, saved, points },
    });
  });

  // Replay the model over the last `hours` of data, forecasting at every step as if it were live,
  // so actual-vs-predicted charts and error metrics can be computed without waiting for new data.
  router.post("/:id/backfill", async (req, res) => {
    const { model, target, horizonsMinutes, hours, stepMinutes } = backfillBody.parse(req.body ?? {});
    const sensor = await requireSensor(req.params.id);
    const latest = requireData(sensor);
    const modelVersion = await activeModel({ name: model, target });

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
      target,
      horizonsMinutes,
      cutoffs,
      history: toHistory(history),
    });
    const saved = await savePoints(deps, sensor, modelVersion.id, result);

    res.status(201).json({
      data: {
        sensorId: sensor.id,
        model,
        target,
        modelVersion: modelVersion.version,
        asOf: sensor.latestReadingAt,
        cutoffs: cutoffs.length,
        saved,
      },
    });
  });

  return router;
}
