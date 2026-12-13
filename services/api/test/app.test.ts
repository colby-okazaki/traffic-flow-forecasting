import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { MemoryCache } from "../src/cache.js";
import { NoMlClient } from "../src/mlClient.js";
import { FakeMlClient, FakeRepository, sampleRun, sampleSensor } from "./fakes.js";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe("Traffic Flow Forecasting API", () => {
  let repo: FakeRepository;
  let ml: FakeMlClient;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    repo = new FakeRepository();
    ml = new FakeMlClient();
    repo.sensors.push(sampleSensor);
    app = createApp({ repo, cache: new MemoryCache(), ml });
  });

  it("reports health of every dependency", async () => {
    const ok = await request(app).get("/health");
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ status: "ok", db: "ok", redis: "off", ml: "ok" }); // in-memory cache: no Redis to check

    ml.healthy = false;
    const degraded = await request(app).get("/health");
    expect(degraded.status).toBe(503);
    expect(degraded.body.ml).toBe("down");
  });

  it("runs without the model service, serving only stored forecasts", async () => {
    const hosted = createApp({ repo, cache: new MemoryCache(), ml: new NoMlClient() });
    repo.readings.push({ sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1500, speedMph: 50, occupancy: 0.2 });
    expect((await request(hosted).get("/health")).body).toEqual({ status: "ok", db: "ok", redis: "off", ml: "off" });
    const forecast = await request(hosted).post("/api/sensors/s-1/forecast").send({});
    expect(forecast.status).toBe(503);
    expect(forecast.body.error).toMatch(/made on a schedule/);
    expect((await request(hosted).get("/api/sensors/s-1/predictions")).status).toBe(200);
  });

  it("lists sensors and 404s on unknown ids", async () => {
    const list = await request(app).get("/api/sensors");
    expect(list.body.data).toHaveLength(1);

    const missing = await request(app).get("/api/sensors/nope");
    expect(missing.status).toBe(404);
  });

  it("validates query parameters", async () => {
    const res = await request(app).get("/api/sensors/s-1/readings?hours=-5");
    expect(res.status).toBe(400);
  });

  it("returns readings inside the requested window, oldest first", async () => {
    repo.readings.push(
      { sensorId: "s-1", observedAt: minutesAgo(10), flowVph: 1200, speedMph: 55, occupancy: 0.1 },
      { sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1300, speedMph: 52, occupancy: 0.12 },
      { sensorId: "s-1", observedAt: minutesAgo(60 * 48), flowVph: 900, speedMph: 60, occupancy: 0.05 },
    );
    const res = await request(app).get("/api/sensors/s-1/readings?hours=1");
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: { flowVph: number }) => r.flowVph)).toEqual([1200, 1300]);
  });

  it("forecasts, persists predictions, and serves them from cache", async () => {
    repo.readings.push({ sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1500, speedMph: 50, occupancy: 0.2 });

    const forecast = await request(app).post("/api/sensors/s-1/forecast").send({ horizonsMinutes: [15, 30] });
    expect(forecast.status).toBe(201);
    expect(forecast.body.data.saved).toBe(2);
    expect(ml.calls[0].history).toHaveLength(1);
    expect(repo.predictions).toHaveLength(2);

    const first = await request(app).get("/api/sensors/s-1/predictions");
    expect(first.headers["x-cache"]).toBe("MISS");
    expect(first.body.data).toHaveLength(2);

    const second = await request(app).get("/api/sensors/s-1/predictions");
    expect(second.headers["x-cache"]).toBe("HIT");

    // A new forecast must invalidate the cached predictions.
    await request(app).post("/api/sensors/s-1/forecast").send({ horizonsMinutes: [15] });
    const third = await request(app).get("/api/sensors/s-1/predictions");
    expect(third.headers["x-cache"]).toBe("MISS");
  });

  it("keeps each model's predictions and scores separate", async () => {
    repo.models.push({ id: 2, name: "persistence", target: "flow", version: "v1", active: true });
    repo.readings.push({ sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1500, speedMph: 50, occupancy: 0.2 });
    repo.predictions.push({
      sensorId: "s-1",
      modelVersionId: 2,
      madeAt: minutesAgo(60),
      targetTime: minutesAgo(5),
      horizonMinutes: 15,
      predictedValue: 1400,
    });

    const baseline = await request(app).get("/api/sensors/s-1/comparison?hours=1&horizon=15");
    expect(baseline.body.data.model).toBe("baseline");
    expect(baseline.body.data.metrics.n).toBe(0);

    const persistence = await request(app).get("/api/sensors/s-1/comparison?hours=1&horizon=15&model=persistence");
    expect(persistence.body.data.metrics).toMatchObject({ n: 1, mae: 100 });

    const preds = await request(app).get("/api/sensors/s-1/predictions?hours=1&model=persistence");
    expect(preds.body.data).toEqual([]); // predictions are served for targets after the newest reading
  });

  it("lists the active models with their recorded scores", async () => {
    repo.models.push(
      { id: 3, name: "xgboost", target: "flow", version: "old", active: false },
      { id: 4, name: "xgboost", target: "flow", version: "new", active: true, metrics: { evaluation: "walk-forward" } },
    );
    const res = await request(app).get("/api/models");
    expect(res.status).toBe(200);
    expect(res.body.data.map((m: { name: string; target: string; version: string }) => `${m.name}/${m.target}@${m.version}`)).toEqual([
      "baseline/flow@v1",
      "baseline/speed@v1",
      "xgboost/flow@new",
    ]);
    expect(res.body.data[2].metrics).toEqual({ evaluation: "walk-forward" });
  });

  it("refuses to forecast without history or with an unknown model", async () => {
    const noHistory = await request(app).post("/api/sensors/s-1/forecast").send({});
    expect(noHistory.status).toBe(422);

    repo.readings.push({ sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1500, speedMph: 50, occupancy: 0.2 });
    const badModel = await request(app).post("/api/sensors/s-1/forecast").send({ model: "nope" });
    expect(badModel.status).toBe(400);
  });

  it("anchors every window at the newest reading, so months-old feeds still work", async () => {
    const latest = new Date(Date.now() - 150 * 24 * 60 * 60_000); // ~5 months ago, like WebTRIS
    for (let i = 0; i < 8; i++) {
      repo.readings.push({
        sensorId: "s-1",
        observedAt: new Date(latest.getTime() - i * 15 * 60_000).toISOString(),
        flowVph: 4000 + i,
        speedMph: 60,
        occupancy: null,
      });
    }

    const sensors = await request(app).get("/api/sensors");
    expect(sensors.body.data[0].latestReadingAt).toBe(latest.toISOString());

    const readings = await request(app).get("/api/sensors/s-1/readings?hours=1");
    expect(readings.body.asOf).toBe(latest.toISOString());
    expect(readings.body.data).toHaveLength(5); // the newest reading plus four 15-minute steps back

    const forecast = await request(app).post("/api/sensors/s-1/forecast").send({ horizonsMinutes: [15] });
    expect(forecast.status).toBe(201);
    expect(forecast.body.data.points[0].targetTime).toBe(new Date(latest.getTime() + 15 * 60_000).toISOString());

    const comparison = await request(app).get("/api/sensors/s-1/comparison?hours=2&horizon=15");
    expect(comparison.body.data.points.at(-1)).toMatchObject({ actual: null, predicted: 4000 });
    expect(comparison.body.data.upcoming).toEqual({
      issuedFrom: latest.toISOString(),
      points: [{ time: new Date(latest.getTime() + 15 * 60_000).toISOString(), horizonMinutes: 15, predicted: 4000 }],
    });
  });

  it("backfills historical forecasts that can be scored against actuals", async () => {
    const latest = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    for (let i = 0; i < 4 * 24; i++) {
      repo.readings.push({
        sensorId: "s-1",
        observedAt: new Date(latest.getTime() - i * 15 * 60_000).toISOString(),
        flowVph: 1000,
        speedMph: 60,
        occupancy: null,
      });
    }

    const res = await request(app)
      .post("/api/sensors/s-1/backfill")
      .send({ hours: 6, horizonsMinutes: [15], stepMinutes: 15 });
    expect(res.status).toBe(201);
    expect(res.body.data.cutoffs).toBe(25); // 6 hours of 15-minute steps, both ends included
    expect(ml.backfillCalls[0].history.length).toBeGreaterThan(0);

    const comparison = await request(app).get("/api/sensors/s-1/comparison?hours=6&horizon=15");
    const { metrics } = comparison.body.data;
    expect(metrics.n).toBeGreaterThan(20);
    expect(metrics.mae).toBe(0); // constant flow, so a last-value forecast is exact
  });

  it("rejects backfills that are too long", async () => {
    repo.readings.push({ sensorId: "s-1", observedAt: minutesAgo(5), flowVph: 1, speedMph: 1, occupancy: null });
    const res = await request(app).post("/api/sensors/s-1/backfill").send({ hours: 24 * 60 });
    expect(res.status).toBe(400);
  });

  describe("ingestion runs", () => {
    const NOW = new Date("2026-12-04T12:00:00Z");

    beforeEach(() => {
      app = createApp({ repo, cache: new MemoryCache(), ml, now: () => NOW, feedSchedules: { pems: 5 } });
      repo.runs.push(
        sampleRun("pems", 3, NOW, { rowsInserted: 19, rowsRejected: 1, rejectedReasons: { incomplete_interval: 1 } }),
        sampleRun("pems", 8, NOW, { rowsInserted: 18, rowsRejected: 2, rejectedReasons: { incomplete_interval: 2 } }),
        sampleRun("pems", 60 * 30, NOW, { rowsRejected: 7, rejectedReasons: { impossible_speed: 7 } }),
        sampleRun("synthetic", 60, NOW, { status: "failed", error: "HTTP 503", rowsInserted: 0 }),
      );
    });

    it("lists runs newest first, filtered by source", async () => {
      const all = await request(app).get("/api/ingestion-runs");
      expect(all.status).toBe(200);
      expect(all.body.data.map((r: { source: string }) => r.source)).toEqual(["pems", "pems", "synthetic", "pems"]);

      const live = await request(app).get("/api/ingestion-runs?source=pems&limit=2");
      expect(live.body.data).toHaveLength(2);
      expect(live.body.data[0].rejectedReasons).toEqual({ incomplete_interval: 1 });

      expect((await request(app).get("/api/ingestion-runs?limit=0")).status).toBe(400);
      expect((await request(app).get("/api/ingestion-runs?limit=500")).status).toBe(400);
    });

    it("summarizes each feed's health and totals over the window", async () => {
      const res = await request(app).get("/api/ingestion-runs/summary?hours=24");
      expect(res.status).toBe(200);
      expect(res.body.generatedAt).toBe(NOW.toISOString());
      const [pems, synthetic] = res.body.data;
      expect(pems).toMatchObject({
        source: "pems",
        health: "healthy",
        expectedEveryMinutes: 5,
        runs: 2, // the 30-hour-old run is outside the window
        rowsInserted: 37,
        rowsRejected: 3,
        rejectedReasons: { incomplete_interval: 3 },
      });
      expect(synthetic).toMatchObject({ source: "synthetic", health: "failing", problem: "Last run failed: HTTP 503", failedRuns: 1 });

      expect((await request(app).get("/api/ingestion-runs/summary?hours=0")).status).toBe(400);
    });

    it("returns an empty summary before any ingestion has run", async () => {
      repo.runs = [];
      const res = await request(app).get("/api/ingestion-runs/summary");
      expect(res.body.data).toEqual([]);
    });
  });
});
