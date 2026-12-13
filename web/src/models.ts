import type { LevelScores, ModelSummary, Sensor } from "./api";

const LABELS: Record<string, string> = {
  xgboost: "XGBoost",
  baseline: "Seasonal average",
  persistence: "Last value",
};

/** Learned model first, then the baselines; unknown models last, alphabetically. */
const ORDER = ["xgboost", "baseline", "persistence"];

export function modelLabel(name: string): string {
  return LABELS[name] ?? name;
}

export function sortModels(models: ModelSummary[]): ModelSummary[] {
  const rank = (n: string) => (ORDER.includes(n) ? ORDER.indexOf(n) : ORDER.length);
  return [...models].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

/**
 * The end of the model's training data, if the chart window for this sensor falls inside it.
 * Scores over that window are in-sample, so they overstate how well the model forecasts.
 */
export function trainedOnWindow(model: ModelSummary | undefined, sensor: Sensor | undefined, hours: number): Date | null {
  const end = model?.metrics.data_to;
  if (!end || !sensor?.latestReadingAt || !model.metrics.sources?.includes(sensor.source)) return null;
  const windowStart = new Date(sensor.latestReadingAt).getTime() - hours * 3_600_000;
  return windowStart < new Date(end).getTime() ? new Date(end) : null;
}

export interface ScoreRow {
  horizon: number;
  xgboost: number | null;
  baseline: number | null;
  persistence: number | null;
  /** Percentage MAE reduction against the better of the two baselines; negative if XGBoost is worse. */
  improvement: number | null;
}

/** One row per horizon from a model's walk-forward scores, shortest horizon first. */
export function scoreRows(model: ModelSummary): ScoreRow[] {
  const horizons = model.metrics.horizons ?? {};
  return Object.keys(horizons)
    .map(Number)
    .sort((a, b) => a - b)
    .map((h) => {
      const s = horizons[String(h)];
      const mae = (name: string) => s[name]?.mae ?? null;
      const ours = mae("xgboost");
      const baselines = [mae("baseline"), mae("persistence")].filter((v): v is number => v !== null && v > 0);
      const best = baselines.length ? Math.min(...baselines) : null;
      return {
        horizon: h,
        xgboost: ours,
        baseline: mae("baseline"),
        persistence: mae("persistence"),
        improvement: ours !== null && best !== null ? Math.round((1 - ours / best) * 1000) / 10 : null,
      };
    });
}

export interface LevelRow {
  horizon: number;
  /** Model name -> congestion level scores, for the models scored at this horizon. */
  scores: Record<string, LevelScores>;
}

/** A speed model's congestion level scores, one row per horizon, shortest first; empty for flow models. */
export function levelRows(model: ModelSummary): LevelRow[] {
  const byHorizon = model.metrics.congestion ?? {};
  return Object.keys(byHorizon)
    .map(Number)
    .sort((a, b) => a - b)
    .map((h) => ({ horizon: h, scores: byHorizon[String(h)] }));
}
