import type { Prediction, Reading, Target } from "./types.js";

export interface ComparisonPoint {
  time: string;
  actual: number | null;
  predicted: number | null;
}

export interface ErrorMetrics {
  n: number;
  mae: number | null;
  rmse: number | null;
  mape: number | null;
}

/** The value of `target` in a reading: flow in veh/h, or speed in mph (null when none was reported). */
export function actualValue(r: Reading, target: Target): number | null {
  return target === "flow" ? r.flowVph : r.speedMph;
}

/** Outer-join actuals and predictions on timestamp, sorted by time. */
export function mergeActualVsPredicted(readings: Reading[], predictions: Prediction[], target: Target = "flow"): ComparisonPoint[] {
  const byTime = new Map<string, ComparisonPoint>();
  for (const r of readings) {
    const actual = actualValue(r, target);
    if (actual !== null) byTime.set(r.observedAt, { time: r.observedAt, actual, predicted: null });
  }
  for (const p of predictions) {
    const existing = byTime.get(p.targetTime);
    if (existing) existing.predicted = p.predictedValue;
    else byTime.set(p.targetTime, { time: p.targetTime, actual: null, predicted: p.predictedValue });
  }
  return [...byTime.values()].sort((a, b) => a.time.localeCompare(b.time));
}

/** Error metrics over points that have both an actual and a predicted value. */
export function computeErrorMetrics(points: ComparisonPoint[]): ErrorMetrics {
  const pairs = points.filter(
    (p): p is ComparisonPoint & { actual: number; predicted: number } => p.actual !== null && p.predicted !== null,
  );
  if (pairs.length === 0) return { n: 0, mae: null, rmse: null, mape: null };

  let absSum = 0;
  let sqSum = 0;
  let pctSum = 0;
  let pctCount = 0;
  for (const { actual, predicted } of pairs) {
    const err = predicted - actual;
    absSum += Math.abs(err);
    sqSum += err * err;
    // MAPE is undefined at zero (e.g. no traffic at 3 a.m.), so skip those points.
    if (actual !== 0) {
      pctSum += Math.abs(err / actual);
      pctCount++;
    }
  }
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    n: pairs.length,
    mae: round(absSum / pairs.length),
    rmse: round(Math.sqrt(sqSum / pairs.length)),
    mape: pctCount ? round((pctSum / pctCount) * 100) : null,
  };
}

export interface UpcomingForecast {
  /** The reading the forecast starts from: its target times are this plus each horizon. */
  issuedFrom: string;
  points: { time: string; horizonMinutes: number; predicted: number }[];
}

/**
 * The newest forecast run: of the predictions for times still ahead, those made from the latest data.
 * Older runs also have targets ahead (a 60-minute forecast made 5 minutes ago), but they are superseded.
 */
export function latestForecast(predictions: Prediction[]): UpcomingForecast | null {
  const issued = (p: Prediction) => new Date(p.targetTime).getTime() - p.horizonMinutes * 60_000;
  if (predictions.length === 0) return null;
  const newest = Math.max(...predictions.map(issued));
  const points = predictions
    .filter((p) => issued(p) === newest)
    .sort((a, b) => a.targetTime.localeCompare(b.targetTime))
    .map((p) => ({ time: p.targetTime, horizonMinutes: p.horizonMinutes, predicted: p.predictedValue }));
  return { issuedFrom: new Date(newest).toISOString(), points };
}
