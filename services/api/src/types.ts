export interface Sensor {
  id: string;
  name: string;
  road: string | null;
  direction: "N" | "S" | "E" | "W" | null;
  latitude: number;
  longitude: number;
  lanes: number | null;
  source: string;
  /** Newest stored reading. Real feeds can lag by months, so windows are anchored here, not at "now". */
  latestReadingAt: string | null;
}

export interface Reading {
  sensorId: string;
  observedAt: string; // ISO 8601
  flowVph: number;
  speedMph: number | null;
  occupancy: number | null;
}

export interface Prediction {
  sensorId: string;
  modelVersionId: number;
  madeAt: string;
  targetTime: string;
  horizonMinutes: number;
  predictedFlow: number;
}

export interface ModelVersion {
  id: number;
  name: string;
  version: string;
}

/** The active version of a model, as listed by GET /api/models. */
export interface ModelSummary {
  name: string;
  version: string;
  algorithm: string;
  trainedAt: string;
  /** Walk-forward evaluation recorded when the model was trained; empty for the hand-written baselines. */
  metrics: Record<string, unknown>;
}

export type NewPrediction = Omit<Prediction, "madeAt">;

/** One ingestion job or live-feed flush, from the `ingestion_runs` audit table. */
export interface IngestionRun {
  id: number;
  source: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed";
  rowsInserted: number;
  rowsRejected: number;
  /** Rejected rows by reason, e.g. { "impossible_speed": 2 }. */
  rejectedReasons: Record<string, number>;
  error: string | null;
}

/** Run history for one source: its newest run plus totals since a cutoff. */
export interface SourceRunStats {
  source: string;
  lastRun: IngestionRun;
  lastSuccessAt: string | null;
  runs: number;
  failedRuns: number;
  rowsInserted: number;
  rowsRejected: number;
  rejectedReasons: Record<string, number>;
}

/** Everything the HTTP layer needs from storage. Postgres in prod, an in-memory fake in tests. */
export interface Repository {
  ping(): Promise<void>;
  listSensors(): Promise<Sensor[]>;
  getSensor(id: string): Promise<Sensor | null>;
  getReadings(sensorId: string, from: Date, to: Date, limit: number): Promise<Reading[]>;
  /** Newest prediction per (target, horizon) made by any version of `model`. */
  getPredictions(sensorId: string, from: Date, to: Date, model: string, horizonMinutes?: number): Promise<Prediction[]>;
  getActiveModelVersion(name: string): Promise<ModelVersion | null>;
  listActiveModels(): Promise<ModelSummary[]>;
  savePredictions(rows: NewPrediction[]): Promise<number>;
  /** Newest runs first, optionally for one source. */
  listIngestionRuns(opts: { source?: string; limit: number }): Promise<IngestionRun[]>;
  /** One entry per source that has ever run, with totals over runs started at or after `since`. */
  ingestionStats(since: Date): Promise<SourceRunStats[]>;
}

export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  delByPrefix(prefix: string): Promise<void>;
  ping(): Promise<void>;
}

export interface ForecastRequest {
  sensorId: string;
  model: string;
  horizonsMinutes: number[];
  history: { observedAt: string; flowVph: number }[];
}

export interface ForecastPoint {
  targetTime: string;
  horizonMinutes: number;
  predictedFlow: number;
}

export interface ForecastResult {
  modelVersion: string;
  points: ForecastPoint[];
}

export interface MlClient {
  health(): Promise<void>;
  forecast(req: ForecastRequest): Promise<ForecastResult>;
  /** Forecasts as they would have been made at each past cutoff (no look-ahead). */
  backfill(req: ForecastRequest & { cutoffs: string[] }): Promise<ForecastResult>;
}
