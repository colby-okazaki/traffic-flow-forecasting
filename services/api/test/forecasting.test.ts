import { beforeEach, describe, expect, it } from "vitest";
import { MemoryCache } from "../src/cache.js";
import { runForecastCycle } from "../src/forecasting.js";
import { FakeMlClient, FakeRepository, sampleSensor } from "./fakes.js";

const NOW = new Date("2026-11-29T15:00:00Z");
const minutesBefore = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const options = { sources: ["pems"], targets: ["flow" as const], models: ["baseline"], horizonsMinutes: [15, 30], maxStaleMinutes: 30 };

describe("live forecast cycle", () => {
  let repo: FakeRepository;
  let ml: FakeMlClient;
  let cache: MemoryCache;

  beforeEach(() => {
    repo = new FakeRepository();
    ml = new FakeMlClient();
    cache = new MemoryCache();
    repo.sensors.push(
      { ...sampleSensor, id: "live-fresh", source: "pems" },
      { ...sampleSensor, id: "live-stale", source: "pems" },
      { ...sampleSensor, id: "historical", source: "synthetic" },
      { ...sampleSensor, id: "live-empty", source: "pems" },
    );
    const reading = (sensorId: string, observedAt: string, flowVph: number) =>
      repo.readings.push({ sensorId, observedAt, flowVph, speedMph: 60, occupancy: null });
    reading("live-fresh", minutesBefore(10), 900);
    reading("live-fresh", minutesBefore(5), 1000);
    reading("live-stale", minutesBefore(120), 500);
    reading("historical", minutesBefore(5), 700);
  });

  it("forecasts fresh live sensors only and saves the predictions", async () => {
    await cache.set("predictions:live-fresh:x", "stale", 60);
    const r = await runForecastCycle({ repo, cache, ml }, options, new Map(), NOW);

    expect(r.forecasted).toEqual([{ model: "baseline", target: "flow", sensorId: "live-fresh" }]);
    expect(r.skippedStale).toBe(1);
    expect(ml.calls).toHaveLength(1);
    expect(ml.calls[0].history.map((h) => h.flowVph)).toEqual([900, 1000]);
    expect(repo.predictions.map((p) => [p.targetTime, p.horizonMinutes, p.predictedValue])).toEqual([
      ["2026-11-29T15:10:00.000Z", 15, 1000],
      ["2026-11-29T15:25:00.000Z", 30, 1000],
    ]);
    expect(await cache.get("predictions:live-fresh:x")).toBeNull();
  });

  it("forecasts each new reading exactly once", async () => {
    const state = new Map<string, string>();
    await runForecastCycle({ repo, cache, ml }, options, state, NOW);
    const second = await runForecastCycle({ repo, cache, ml }, options, state, NOW);
    expect(second.forecasted).toEqual([]);
    expect(second.skippedUnchanged).toBe(1);

    repo.readings.push({ sensorId: "live-fresh", observedAt: minutesBefore(0), flowVph: 1100, speedMph: 60, occupancy: null });
    const third = await runForecastCycle({ repo, cache, ml }, options, state, NOW);
    expect(third.forecasted).toEqual([{ model: "baseline", target: "flow", sensorId: "live-fresh" }]);
    expect(ml.calls).toHaveLength(2);
  });

  it("keeps going when one sensor fails", async () => {
    repo.readings.push({ sensorId: "live-empty", observedAt: minutesBefore(5), flowVph: 10, speedMph: null, occupancy: null });
    const original = ml.forecast.bind(ml);
    ml.forecast = async (req) => {
      if (req.sensorId === "live-fresh") throw new Error("model service timeout");
      return original(req);
    };
    const state = new Map<string, string>();
    const r = await runForecastCycle({ repo, cache, ml }, options, state, NOW);
    expect(r.failed).toEqual([{ model: "baseline", target: "flow", sensorId: "live-fresh", error: "model service timeout" }]);
    expect(r.forecasted).toEqual([{ model: "baseline", target: "flow", sensorId: "live-empty" }]);
    expect(state.has("flow|baseline|live-fresh")).toBe(false); // retried next cycle
  });

  it("forecasts every sensor once per model, under that model's version", async () => {
    repo.models.push({ id: 7, name: "xgboost", target: "flow", version: "2026-12-01T00-00-00", active: true });
    const state = new Map<string, string>();
    const r = await runForecastCycle({ repo, cache, ml }, { ...options, models: ["baseline", "xgboost"] }, state, NOW);
    expect(r.forecasted).toEqual([
      { model: "baseline", target: "flow", sensorId: "live-fresh" },
      { model: "xgboost", target: "flow", sensorId: "live-fresh" },
    ]);
    expect(ml.calls.map((c) => c.model)).toEqual(["baseline", "xgboost"]);
    expect(new Set(repo.predictions.map((p) => p.modelVersionId))).toEqual(new Set([1, 7]));

    const again = await runForecastCycle({ repo, cache, ml }, { ...options, models: ["baseline", "xgboost"] }, state, NOW);
    expect(again.forecasted).toEqual([]);
    expect(again.skippedUnchanged).toBe(2);
  });

  it("skips models with no active version and keeps forecasting with the rest", async () => {
    const r = await runForecastCycle({ repo, cache, ml }, { ...options, models: ["xgboost", "baseline"] }, new Map(), NOW);
    expect(r.skippedModels).toEqual(["xgboost/flow"]);
    expect(r.forecasted).toEqual([{ model: "baseline", target: "flow", sensorId: "live-fresh" }]);
  });

  it("forecasts speed with the speed version of each model", async () => {
    repo.models.push({ id: 8, name: "xgboost", target: "speed", version: "2026-12-02T00-00-00", active: true });
    const r = await runForecastCycle(
      { repo, cache, ml },
      { ...options, targets: ["flow", "speed"], models: ["xgboost", "baseline"] },
      new Map(),
      NOW,
    );
    expect(r.skippedModels).toEqual(["xgboost/flow"]);
    expect(r.forecasted.map((f) => `${f.model}/${f.target}`)).toEqual(["baseline/flow", "xgboost/speed", "baseline/speed"]);
    const speedCall = ml.calls.find((c) => c.target === "speed")!;
    expect(speedCall.model).toBe("xgboost");
    expect(speedCall.history.map((h) => h.speedMph)).toEqual([60, 60]);
    const speedPredictions = repo.predictions.filter((p) => p.modelVersionId === 8);
    expect(speedPredictions.map((p) => p.predictedValue)).toEqual([60, 60]);
  });

  it("reads each sensor's history once per cycle, whatever the number of models and targets", async () => {
    repo.models.push(
      { id: 2, name: "persistence", target: "flow", version: "v1", active: true },
      { id: 102, name: "persistence", target: "speed", version: "v1", active: true },
    );
    let reads = 0;
    const getReadings = repo.getReadings.bind(repo);
    repo.getReadings = async (...args) => {
      reads++;
      return getReadings(...args);
    };
    const r = await runForecastCycle(
      { repo, cache, ml },
      { ...options, targets: ["flow", "speed"], models: ["baseline", "persistence"] },
      new Map(),
      NOW,
    );
    expect(r.forecasted).toHaveLength(4);
    expect(reads).toBe(1);
  });
});
