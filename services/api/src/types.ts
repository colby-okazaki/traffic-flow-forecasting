/** What a model forecasts: traffic flow in vehicles per hour, or average speed in mph. */
export const TARGETS = ["flow", "speed"] as const;
export type Target = (typeof TARGETS)[number];

export interface Sensor {
  id: string;
  name: string;
  road: string | null;
  direction: "N" | "S" | "E" | "W" | null;
  latitude: number;
  longitude: number;
  lanes: number | null;
  source: string;
  /** Miles along the road (Caltrans absolute postmile), for drawing the road as a line; null if unknown. */
  postmile: number | null;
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
  /** In the units of the model version's target: veh/h or mph. */
  predictedValue: number;
}

/** A model is identified by its name and what it forecasts; "xgboost" has a flow and a speed model. */
export interface ModelRef {
  name: string;
  target: Target;
}

export interface ModelVersion extends ModelRef {
  id: number;
  version: string;
}

/** The active version of a model, as listed by GET /api/models. */
export interface ModelSummary {
  name: string;
  target: Target;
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

/** A sensor's newest reading, with the speed traffic usually moves at there when the road is clear. */
/** A sensor's reading at some moment: flow, and speed when vehicles passed. */
export interface SpeedReading {
  sensorId: string;
  observedAt: string;
  flowVph: number;
  speedMph: number | null;
}

/**
 * Caltrans' estimate for a station that was not measuring (db/migrations/006_estimates.sql), with the
 * free-flow speed of its estimates. Used only to fill in the map; models never see estimates.
 */
export interface EstimateReading extends SpeedReading {
  freeFlowMph: number | null;
}

/** Mean of a sensor's readings at one local weekday and 15-minute slot (see typical.ts). */
export interface SlotAverage {
  sensorId: string;
  /** ISO weekday in local time, Monday = 1. */
  weekday: number;
  /** 15-minute slot of the local day, 0-95. */
  slot: number;
  value: number;
  samples: number;
}

export interface LatestSpeed {
  sensorId: string;
  observedAt: string;
  flowVph: number;
  speedMph: number | null;
  /** 85th-percentile speed over the days before the reading; null when the sensor reported no speeds. */
  freeFlowMph: number | null;
}

/** Everything the HTTP layer needs from storage. Postgres in prod, an in-memory fake in tests. */
export interface Repository {
  ping(): Promise<void>;
  listSensors(): Promise<Sensor[]>;
  getSensor(id: string): Promise<Sensor | null>;
  getReadings(sensorId: string, from: Date, to: Date, limit: number): Promise<Reading[]>;
  /** Newest prediction per (target time, horizon) made by any version of `model`. */
  getPredictions(sensorId: string, from: Date, to: Date, model: ModelRef, horizonMinutes?: number): Promise<Prediction[]>;
  getActiveModelVersion(model: ModelRef): Promise<ModelVersion | null>;
  listActiveModels(): Promise<ModelSummary[]>;
  savePredictions(rows: NewPrediction[]): Promise<number>;
  /** The newest reading of every sensor in `source` that has one, with free-flow speed over the `days` before it. */
  latestSpeeds(source: string, days: number): Promise<LatestSpeed[]>;
  /** Each sensor's newest reading in (at - toleranceMinutes, at], for sensors that have one. */
  readingsAt(source: string, at: Date, toleranceMinutes: number): Promise<SpeedReading[]>;
  /** The same for Caltrans' estimates of the stations that were not measuring. */
  estimatesAt(source: string, at: Date, toleranceMinutes: number): Promise<EstimateReading[]>;
  /**
   * Means by local weekday and 15-minute slot of `column` over the `days` before `before`, in `timeZone`.
   * For one sensor (`sensorId`), or for every sensor in `source` restricted to `slot`.
   */
  slotAverages(query: {
    source?: string;
    sensorId?: string;
    slot?: number;
    target: Target;
    before: Date;
    days: number;
    timeZone: string;
  }): Promise<SlotAverage[]>;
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
  close(): Promise<void>;
}

export interface ForecastRequest {
  sensorId: string;
  model: string;
  target: Target;
  horizonsMinutes: number[];
  /** Speed forecasts skip readings without a speed. */
  history: { observedAt: string; flowVph: number; speedMph: number | null }[];
}

export interface ForecastPoint {
  targetTime: string;
  horizonMinutes: number;
  predictedValue: number;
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
