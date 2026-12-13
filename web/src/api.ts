/** What a model forecasts: traffic flow or average speed. */
export type Target = "flow" | "speed";
export const UNITS: Record<Target, string> = { flow: "veh/h", speed: "mph" };

export interface Sensor {
  id: string;
  name: string;
  road: string | null;
  direction: string | null;
  latitude: number;
  longitude: number;
  lanes: number | null;
  source: string;
  /** Miles along the road; orders a road's sensors so the map can draw it as a line. */
  postmile: number | null;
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

/** The newest forecast run: target times are `issuedFrom` plus each horizon. */
export interface UpcomingForecast {
  issuedFrom: string;
  points: { time: string; horizonMinutes: number; predicted: number }[];
}

export interface Comparison {
  horizonMinutes: number;
  model: string;
  target: Target;
  metrics: ErrorMetrics;
  points: ComparisonPoint[];
  upcoming: UpcomingForecast | null;
}

/** How often a speed model got the congestion level right (see services/ml/app/congestion.py). */
export interface LevelScores {
  n: number;
  accuracy: number | null;
  slowdowns: number;
  slowdown_recall: number | null;
  slowdown_precision: number | null;
}

/** Walk-forward scores recorded by `python -m app.train`. */
export interface WalkForward {
  evaluation: "walk-forward";
  target?: Target;
  units?: string;
  fold_days: number;
  folds: { test_from: string; test_to: string; train_rows: number; test_rows: number; trees: number }[];
  /** Horizon in minutes -> model name -> scores, all on the same test forecasts. */
  horizons: Record<string, Record<string, ErrorMetrics>>;
  sources?: string[];
  sensors?: number;
  /** Newest target time in the data the published model was trained on. */
  data_to?: string;
  /** Speed models only: horizon in minutes -> model name -> congestion level scores (percentages). */
  congestion?: Record<string, Record<string, LevelScores>>;
}

export interface ModelSummary {
  name: string;
  target: Target;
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

/** free: at least 85% of free-flow speed; slow: 50-85%; congested: below 50%; unknown: no current speed. */
export type CongestionLevel = "free" | "slow" | "congested" | "unknown";

export interface SpeedAt {
  time: string;
  speedMph: number | null;
  level: CongestionLevel;
}

export interface SensorCongestion {
  sensorId: string;
  /** 85th percentile of the sensor's recent speeds: how fast traffic moves there when the road is clear. */
  freeFlowMph: number | null;
  /** The detector stopped measuring a while ago, so there is no current level. */
  stale: boolean;
  now: SpeedAt & { flowVph: number };
  forecasts: (SpeedAt & { horizonMinutes: number })[];
}

export interface Congestion {
  source: string;
  model: string;
  modelVersion: string;
  horizonsMinutes: number[];
  thresholds: {
    freeFlowPercentile: number;
    minFreeFlowDays: number;
    referenceFreeFlowMph: number;
    slowBelow: number;
    congestedBelow: number;
    staleAfterMinutes: number;
  };
  sensors: SensorCongestion[];
}

/** live: newest readings; history: measured at a past time; forecast: the speed model, up to an hour ahead; typical: further ahead. */
export type TrafficMode = "live" | "history" | "forecast" | "typical";

export interface SensorTraffic {
  sensorId: string;
  speedMph: number | null;
  flowVph: number | null;
  freeFlowMph: number | null;
  level: CongestionLevel;
  /** When it was measured, or the time it is forecast or typical for. */
  time: string;
  /** Typical speeds: readings averaged, and whether from the same weekday or any day. */
  samples?: number;
  basis?: "weekday" | "any day";
  stale?: boolean;
  /** Caltrans' estimate for a station that was not measuring; shown on the map only. */
  estimated?: boolean;
  /** Not measuring: taken from the nearest measured detectors on the same road and direction. */
  inferred?: boolean;
}

export interface Traffic {
  source: string;
  at: string | null;
  mode: TrafficMode;
  newestReadingAt: string | null;
  timeZone: string;
  model?: string;
  modelVersion?: string;
  horizonMinutes?: number;
  thresholds: Congestion["thresholds"];
  sensors: SensorTraffic[];
}

export interface OutlookPoint {
  time: string;
  value: number;
  samples: number;
  basis: "weekday" | "any day";
}

export interface Outlook {
  target: Target;
  timeZone: string;
  typicalDays: number;
  points: OutlookPoint[];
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

export interface Health {
  status: "ok" | "degraded";
  db: string;
  redis: string;
  ml: string;
}

export const api = {
  health: async (): Promise<Health> => (await fetch("/health")).json(),
  sensors: () => request<Sensor[]>("/api/sensors"),
  feeds: (hours = 24) => request<FeedStatus[]>(`/api/ingestion-runs/summary?hours=${hours}`),
  models: () => request<ModelSummary[]>("/api/models"),
  congestion: (source: string, model: string) =>
    request<Congestion>(`/api/congestion?source=${encodeURIComponent(source)}&model=${encodeURIComponent(model)}`),
  traffic: (source: string, model: string, at?: string) =>
    request<Traffic>(
      `/api/traffic?source=${encodeURIComponent(source)}&model=${encodeURIComponent(model)}${at ? `&at=${encodeURIComponent(at)}` : ""}`,
    ),
  outlook: (id: string, target: Target, pastHours: number, hours: number) =>
    request<Outlook>(`/api/sensors/${encodeURIComponent(id)}/outlook?target=${target}&pastHours=${pastHours}&hours=${hours}`),
  comparison: (id: string, hours: number, horizon: number, model: string, target: Target) =>
    request<Comparison>(
      `/api/sensors/${encodeURIComponent(id)}/comparison?hours=${hours}&horizon=${horizon}` +
        `&model=${encodeURIComponent(model)}&target=${target}`,
    ),
  forecast: (id: string, horizonsMinutes: number[], model: string, target: Target) =>
    request<{ saved: number }>(`/api/sensors/${encodeURIComponent(id)}/forecast`, {
      method: "POST",
      body: JSON.stringify({ horizonsMinutes, model, target }),
    }),
  backfill: (id: string, hours: number, horizonsMinutes: number[], model: string, target: Target) =>
    request<{ saved: number; cutoffs: number }>(`/api/sensors/${encodeURIComponent(id)}/backfill`, {
      method: "POST",
      body: JSON.stringify({ hours, horizonsMinutes, model, target }),
    }),
};
