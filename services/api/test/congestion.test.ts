import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { MemoryCache } from "../src/cache.js";
import { congestionLevel, sensorCongestion } from "../src/congestion.js";
import { FakeMlClient, FakeRepository, sampleSensor } from "./fakes.js";

const T = new Date("2026-06-29T16:00:00.000Z");
const at = (minutes: number) => new Date(T.getTime() + minutes * 60_000).toISOString();

describe("congestion levels", () => {
  it("compares speed with free-flow speed", () => {
    expect(congestionLevel(60, 60)).toBe("free");
    expect(congestionLevel(51, 60)).toBe("free"); // exactly 85%
    expect(congestionLevel(50.9, 60)).toBe("slow");
    expect(congestionLevel(30, 60)).toBe("slow"); // exactly 50%
    expect(congestionLevel(29.9, 60)).toBe("congested");
    expect(congestionLevel(null, 60)).toBe("unknown");
    expect(congestionLevel(50, null)).toBe("unknown");
  });

  it("rates the newest reading and the forecasts made from it", () => {
    const latest = { sensorId: "s", observedAt: at(0), flowVph: 3000, speedMph: 28.04, freeFlowMph: 66.96 };
    const forecasts = [
      { targetTime: at(15), horizonMinutes: 15, predictedValue: 35.06 },
      { targetTime: at(60), horizonMinutes: 60, predictedValue: 61 },
      { targetTime: at(45), horizonMinutes: 30, predictedValue: 10 }, // made from an older reading
    ];
    expect(sensorCongestion(latest, forecasts, [15, 30, 60])).toEqual({
      sensorId: "s",
      freeFlowMph: 67,
      stale: false,
      now: { time: at(0), flowVph: 3000, speedMph: 28, level: "congested" },
      forecasts: [
        { horizonMinutes: 15, time: at(15), speedMph: 35.1, level: "slow" },
        { horizonMinutes: 60, time: at(60), speedMph: 61, level: "free" },
      ],
    });
  });

  it("has no level when no vehicles passed, since the road may be closed", () => {
    const latest = { sensorId: "s", observedAt: at(0), flowVph: 0, speedMph: null, freeFlowMph: 70 };
    expect(sensorCongestion(latest, [], [15]).now).toMatchObject({ speedMph: null, level: "unknown" });
  });
});

describe("GET /api/congestion", () => {
  let repo: FakeRepository;
  let ml: FakeMlClient;
  let app: ReturnType<typeof createApp>;

  const reading = (sensorId: string, minutes: number, flowVph: number, speedMph: number | null) =>
    repo.readings.push({ sensorId, observedAt: at(minutes), flowVph, speedMph, occupancy: null });

  beforeEach(() => {
    repo = new FakeRepository();
    ml = new FakeMlClient();
    repo.sensors.push(
      { ...sampleSensor, id: "jam", source: "synthetic" },
      { ...sampleSensor, id: "empty", source: "synthetic" },
      { ...sampleSensor, id: "elsewhere", source: "pems" },
    );
    // Every 5 hours over about four days: enough history for each sensor's own free-flow speed.
    for (let i = 1; i <= 20; i++) {
      reading("jam", -300 * i, 3000, 60);
      reading("empty", -300 * i, 400, 70);
    }
    reading("jam", 0, 2500, 25); // 25 of 60 mph: congested
    reading("empty", 0, 0, null); // nobody on the road
    reading("elsewhere", 0, 1000, 10);
    app = createApp({ repo, cache: new MemoryCache(), ml });
  });

  it("rates every sensor in the region now and over the next hour", async () => {
    const res = await request(app).get("/api/congestion?source=synthetic");
    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("MISS");
    const { data } = res.body;
    expect(data).toMatchObject({ source: "synthetic", model: "baseline", modelVersion: "v1", horizonsMinutes: [15, 30, 60] });
    expect(data.thresholds).toEqual({
      freeFlowPercentile: 85,
      minFreeFlowDays: 3,
      referenceFreeFlowMph: 65,
      slowBelow: 0.85,
      congestedBelow: 0.5,
      staleAfterMinutes: 30,
    });

    const [empty, jam] = data.sensors;
    expect(jam).toMatchObject({ sensorId: "jam", freeFlowMph: 60, now: { speedMph: 25, level: "congested" } });
    // The fake model service repeats the last speed, so the jam is forecast to last.
    expect(jam.forecasts.map((f: { horizonMinutes: number; level: string }) => [f.horizonMinutes, f.level])).toEqual([
      [15, "congested"],
      [30, "congested"],
      [60, "congested"],
    ]);
    // No vehicles, so no speed: grey on the map, and nothing to forecast from.
    expect(empty).toMatchObject({ sensorId: "empty", freeFlowMph: 70, now: { flowVph: 0, speedMph: null, level: "unknown" } });
    expect(empty.forecasts).toEqual([]);

    // The forecasts were made with the speed model and stored.
    expect(ml.calls.map((c) => [c.sensorId, c.target, c.model])).toEqual([["jam", "speed", "baseline"]]);
    expect(repo.predictions.filter((p) => p.modelVersionId === 101)).toHaveLength(3);
  });

  it("compares with 65 mph until a sensor has whole days of history", async () => {
    // A few hours of steady 45 mph: its own 85th percentile would be 45 and call the road clear.
    repo.sensors.push({ ...sampleSensor, id: "new", source: "synthetic" });
    for (let i = 0; i <= 30; i++) reading("new", -5 * i, 5000, 45);
    const { body } = await request(app).get("/api/congestion?source=synthetic");
    const fresh = body.data.sensors.find((s: { sensorId: string }) => s.sensorId === "new");
    expect(fresh).toMatchObject({ freeFlowMph: 65, now: { speedMph: 45, level: "slow" } });
  });

  it("serves repeat requests from the cache and only forecasts what is missing", async () => {
    await request(app).get("/api/congestion?source=synthetic");
    const again = await request(app).get("/api/congestion?source=synthetic");
    expect(again.headers["x-cache"]).toBe("HIT");
    expect(ml.calls).toHaveLength(1);

    reading("empty", 5, 300, 69);
    const after = await request(app).get("/api/congestion?source=synthetic");
    expect(after.headers["x-cache"]).toBe("MISS");
    expect(after.body.data.sensors[0].now.level).toBe("free");
    expect(ml.calls.map((c) => c.sensorId)).toEqual(["jam", "empty"]); // "jam" still has its forecasts
  });

  it("still shows current levels when the model service is down, and does not cache them", async () => {
    ml.forecast = async () => {
      throw new Error("ML service returned 503");
    };
    const res = await request(app).get("/api/congestion?source=synthetic");
    expect(res.status).toBe(200);
    expect(res.body.data.sensors.map((s: { now: { level: string }; forecasts: unknown[] }) => [s.now.level, s.forecasts])).toEqual([
      ["unknown", []],
      ["congested", []],
    ]);
    const again = await request(app).get("/api/congestion?source=synthetic");
    expect(again.headers["x-cache"]).toBe("MISS");
  });

  it("greys out sensors that stopped measuring instead of showing an old level", async () => {
    repo.sensors.push({ ...sampleSensor, id: "gone", source: "synthetic" });
    reading("gone", -45, 1200, 20); // 45 minutes older than the region's newest reading
    const res = await request(app).get("/api/congestion?source=synthetic");
    const gone = res.body.data.sensors.find((s: { sensorId: string }) => s.sensorId === "gone");
    expect(gone).toMatchObject({ stale: true, now: { speedMph: 20, level: "unknown" }, forecasts: [] });
    expect(ml.calls.map((c) => c.sensorId)).not.toContain("gone");
  });

  it("needs a region and a model with a speed version", async () => {
    expect((await request(app).get("/api/congestion")).status).toBe(400);
    const res = await request(app).get("/api/congestion?source=synthetic&model=xgboost");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/speed/);
  });
});

describe("speed through the sensor endpoints", () => {
  it("forecasts and scores speed instead of flow when asked", async () => {
    const repo = new FakeRepository();
    const ml = new FakeMlClient();
    repo.sensors.push(sampleSensor);
    for (let i = 0; i < 8; i++) {
      repo.readings.push({ sensorId: "s-1", observedAt: at(-15 * i), flowVph: 2000, speedMph: 50 + i, occupancy: null });
    }
    const app = createApp({ repo, cache: new MemoryCache(), ml });

    const forecast = await request(app).post("/api/sensors/s-1/forecast").send({ target: "speed", horizonsMinutes: [15] });
    expect(forecast.status).toBe(201);
    expect(forecast.body.data).toMatchObject({ target: "speed", points: [{ horizonMinutes: 15, predictedValue: 50 }] });

    await request(app).post("/api/sensors/s-1/backfill").send({ target: "speed", hours: 2, horizonsMinutes: [15] });
    const comparison = await request(app).get("/api/sensors/s-1/comparison?hours=2&horizon=15&target=speed");
    expect(comparison.body.data.target).toBe("speed");
    expect(comparison.body.data.points.at(-1)).toEqual({ time: at(15), actual: null, predicted: 50 });
    // Speed rose by 1 mph every 15 minutes going back, so a last-value forecast is 1 mph off.
    expect(comparison.body.data.metrics).toMatchObject({ mae: 1 });

    const flow = await request(app).get("/api/sensors/s-1/comparison?hours=2&horizon=15");
    expect(flow.body.data.metrics.n).toBe(0); // nothing was forecast for flow

    expect((await request(app).get("/api/sensors/s-1/comparison?target=occupancy")).status).toBe(400);
  });
});
