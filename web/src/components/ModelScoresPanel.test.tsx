import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelSummary } from "../api";
import { scoreRows, sortModels, trainedOnWindow } from "../models";
import { ModelScoresPanel } from "./ModelScoresPanel";

const scores = (xgboost: number, baseline: number, persistence: number) => ({
  xgboost: { n: 100, mae: xgboost, rmse: 1, mape: 1 },
  baseline: { n: 100, mae: baseline, rmse: 1, mape: 1 },
  persistence: { n: 100, mae: persistence, rmse: 1, mape: 1 },
});

const trained: ModelSummary = {
  name: "xgboost",
  target: "flow",
  version: "2026-12-07T10-00-00",
  algorithm: "xgboost",
  trainedAt: "2026-12-07T10:00:00.000Z",
  metrics: {
    evaluation: "walk-forward",
    fold_days: 7,
    sensors: 12,
    folds: [
      { test_from: "2026-06-08T00:00:00+00:00", test_to: "2026-06-15T00:00:00+00:00", train_rows: 1, test_rows: 1, trees: 1 },
      { test_from: "2026-06-15T00:00:00+00:00", test_to: "2026-06-22T00:00:00+00:00", train_rows: 1, test_rows: 1, trees: 1 },
    ],
    horizons: { "60": scores(130, 150, 290), "15": scores(100, 150, 125) },
  },
};

describe("model scores", () => {
  it("compares against the better baseline at each horizon, shortest horizon first", () => {
    expect(scoreRows(trained)).toEqual([
      { horizon: 15, xgboost: 100, baseline: 150, persistence: 125, improvement: 20 },
      { horizon: 60, xgboost: 130, baseline: 150, persistence: 290, improvement: 13.3 },
    ]);
  });

  it("reports a loss as a negative improvement", () => {
    const worse = { ...trained, metrics: { ...trained.metrics, horizons: { "15": scores(130, 150, 120) } } };
    expect(scoreRows(worse)[0].improvement).toBe(-8.3);
  });

  it("renders the table with the test period", () => {
    const html = renderToStaticMarkup(<ModelScoresPanel model={trained} />);
    expect(html).toContain("2 test windows of 7 days, Jun 8, 2026 to Jun 22, 2026");
    expect(html).toContain("12 sensors");
    expect(html).toContain("−20% MAE");
    expect(html).toContain("Version 2026-12-07T10-00-00");
  });

  it("shows speed errors in mph with how well each model called the congestion level", () => {
    const level = (accuracy: number, recall: number) => ({
      n: 100,
      accuracy,
      slowdowns: 20,
      slowdown_recall: recall,
      slowdown_precision: 80,
    });
    const speed: ModelSummary = {
      ...trained,
      target: "speed",
      metrics: {
        ...trained.metrics,
        horizons: { "15": scores(1.4, 2.4, 1.4) },
        congestion: { "15": { xgboost: level(93.5, 71), baseline: level(88, 40), persistence: level(93, 75) } },
      },
    };
    const html = renderToStaticMarkup(<ModelScoresPanel model={speed} />);
    expect(html).toContain("Model accuracy: speed");
    expect(html).toContain("Mean absolute error in miles per hour");
    expect(html).toContain("93.5% right");
    expect(html).toContain("75% of slowdowns");
    expect(renderToStaticMarkup(<ModelScoresPanel model={trained} />)).not.toContain("Congestion level");
  });

  it("renders nothing for a model without recorded scores", () => {
    const baseline = { ...trained, name: "baseline", metrics: {} };
    expect(renderToStaticMarkup(<ModelScoresPanel model={baseline} />)).toBe("");
  });

  it("flags chart windows that overlap the model's training data", () => {
    const model = { ...trained, metrics: { ...trained.metrics, sources: ["pems"], data_to: "2026-06-29T23:45:00+00:00" } };
    const sensor = {
      id: "pems-717046",
      name: "I-405 Northbound: Wilshire Blvd",
      road: "I-405",
      direction: "N",
      latitude: 0,
      longitude: 0,
      lanes: 3,
      source: "pems",
      postmile: 31.2,
      latestReadingAt: "2026-06-29T23:45:00.000Z",
    };
    expect(trainedOnWindow(model, sensor, 24)?.toISOString()).toBe("2026-06-29T23:45:00.000Z");
    // Live data after the training period is out-of-sample.
    expect(trainedOnWindow(model, { ...sensor, latestReadingAt: "2026-12-07T12:00:00.000Z" }, 24)).toBeNull();
    // So is any sensor from a source the model was not trained on.
    expect(trainedOnWindow(model, { ...sensor, source: "synthetic" }, 24)).toBeNull();
    expect(trainedOnWindow({ ...model, metrics: {} }, sensor, 24)).toBeNull();
  });

  it("lists the learned model first", () => {
    const names = sortModels([
      { ...trained, name: "persistence" },
      { ...trained, name: "baseline" },
      trained,
    ]).map((m) => m.name);
    expect(names).toEqual(["xgboost", "baseline", "persistence"]);
  });
});
