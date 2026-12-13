export interface Sensor {
  id: string;
  name: string;
  road: string | null;
  direction: string | null;
  latitude: number;
  longitude: number;
  lanes: number | null;
  source: string;
  latestReadingAt: string | null;
}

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

export interface Comparison {
  horizonMinutes: number;
  model: string;
  metrics: ErrorMetrics;
  points: ComparisonPoint[];
}

/** Walk-forward scores recorded by `python -m app.train`. */
export interface WalkForward {
  evaluation: "walk-forward";
  fold_days: number;
  folds: { test_from: string; test_to: string; train_rows: number; test_rows: number; trees: number }[];
  /** Horizon in minutes -> model name -> scores, all on the same test forecasts. */
  horizons: Record<string, Record<string, ErrorMetrics>>;
  sources?: string[];
  sensors?: number;
  /** Newest target time in the data the published model was trained on. */
  data_to?: string;
}

export interface ModelSummary {
  name: string;
  version: string;
  algorithm: string;
  trainedAt: string;
  /** Empty for the hand-written baselines. */
  metrics: Partial<WalkForward>;
}

export interface IngestionRun {
  id: number;
  source: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed";
  rowsInserted: number;
  rowsRejected: number;
  rejectedReasons: Record<string, number>;
  error: string | null;
}

export interface FeedStatus {
  source: string;
  health: "healthy" | "stale" | "failing";
  problem: string | null;
  expectedEveryMinutes: number | null;
  newestReadingAt: string | null;
  lastRun: IngestionRun;
  lastSuccessAt: string | null;
  runs: number;
  failedRuns: number;
  rowsInserted: number;
  rowsRejected: number;
  rejectedReasons: Record<string, number>;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body.data as T;
}

export const api = {
  sensors: () => request<Sensor[]>("/api/sensors"),
  feeds: (hours = 24) => request<FeedStatus[]>(`/api/ingestion-runs/summary?hours=${hours}`),
  models: () => request<ModelSummary[]>("/api/models"),
  comparison: (id: string, hours: number, horizon: number, model: string) =>
    request<Comparison>(
      `/api/sensors/${encodeURIComponent(id)}/comparison?hours=${hours}&horizon=${horizon}&model=${encodeURIComponent(model)}`,
    ),
  forecast: (id: string, horizonsMinutes: number[], model: string) =>
    request<{ saved: number }>(`/api/sensors/${encodeURIComponent(id)}/forecast`, {
      method: "POST",
      body: JSON.stringify({ horizonsMinutes, model }),
    }),
  backfill: (id: string, hours: number, horizonsMinutes: number[], model: string) =>
    request<{ saved: number; cutoffs: number }>(`/api/sensors/${encodeURIComponent(id)}/backfill`, {
      method: "POST",
      body: JSON.stringify({ hours, horizonsMinutes, model }),
    }),
};
