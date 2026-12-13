import type {
  ForecastPoint,
  ForecastRequest,
  IngestionRun,
  MlClient,
  ModelVersion,
  NewPrediction,
  Prediction,
  Reading,
  Repository,
  Sensor,
  SourceRunStats,
} from "../src/types.js";

export class FakeRepository implements Repository {
  sensors: Sensor[] = [];
  readings: Reading[] = [];
  predictions: Prediction[] = [];
  models: (ModelVersion & { active: boolean; metrics?: Record<string, unknown> })[] = [
    { id: 1, name: "baseline", version: "v1", active: true },
  ];

  async ping() {}

  private withLatest(s: Sensor): Sensor {
    const times = this.readings.filter((r) => r.sensorId === s.id).map((r) => r.observedAt);
    return { ...s, latestReadingAt: times.length ? times.sort().at(-1)! : null };
  }

  async listSensors() {
    return this.sensors.map((s) => this.withLatest(s));
  }

  async getSensor(id: string) {
    const s = this.sensors.find((x) => x.id === id);
    return s ? this.withLatest(s) : null;
  }

  async getReadings(sensorId: string, from: Date, to: Date, limit: number) {
    return this.readings
      .filter((r) => r.sensorId === sensorId && new Date(r.observedAt) >= from && new Date(r.observedAt) < to)
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
      .slice(-limit);
  }

  async getPredictions(sensorId: string, from: Date, to: Date, model: string, horizon?: number) {
    const versions = new Set(this.models.filter((m) => m.name === model).map((m) => m.id));
    return this.predictions.filter(
      (p) =>
        p.sensorId === sensorId &&
        versions.has(p.modelVersionId) &&
        new Date(p.targetTime) >= from &&
        new Date(p.targetTime) < to &&
        (horizon === undefined || p.horizonMinutes === horizon),
    );
  }

  async getActiveModelVersion(name: string) {
    const m = this.models.find((m) => m.name === name && m.active);
    return m ? { id: m.id, name: m.name, version: m.version } : null;
  }

  async listActiveModels() {
    return this.models
      .filter((m) => m.active)
      .map((m) => ({ name: m.name, version: m.version, algorithm: m.name, trainedAt: "2026-12-01T00:00:00.000Z", metrics: m.metrics ?? {} }));
  }

  async savePredictions(rows: NewPrediction[]) {
    const madeAt = new Date().toISOString();
    this.predictions.push(...rows.map((r) => ({ ...r, madeAt })));
    return rows.length;
  }

  runs: IngestionRun[] = [];

  private newestFirst() {
    return [...this.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id - a.id);
  }

  async listIngestionRuns({ source, limit }: { source?: string; limit: number }) {
    return this.newestFirst()
      .filter((r) => source === undefined || r.source === source)
      .slice(0, limit);
  }

  async ingestionStats(since: Date): Promise<SourceRunStats[]> {
    const sources = [...new Set(this.runs.map((r) => r.source))].sort();
    return sources.map((source) => {
      const all = this.newestFirst().filter((r) => r.source === source);
      const recent = all.filter((r) => new Date(r.startedAt) >= since);
      const rejectedReasons: Record<string, number> = {};
      for (const r of recent) {
        for (const [reason, n] of Object.entries(r.rejectedReasons)) rejectedReasons[reason] = (rejectedReasons[reason] ?? 0) + n;
      }
      return {
        source,
        lastRun: all[0],
        lastSuccessAt: all.find((r) => r.status === "succeeded")?.finishedAt ?? null,
        runs: recent.length,
        failedRuns: recent.filter((r) => r.status === "failed").length,
        rowsInserted: recent.reduce((n, r) => n + r.rowsInserted, 0),
        rowsRejected: recent.reduce((n, r) => n + r.rowsRejected, 0),
        rejectedReasons,
      };
    });
  }
}

let nextRunId = 1;

/** A finished run `minutesAgo` before `now`, succeeded unless overridden. */
export function sampleRun(source: string, minutesAgo: number, now: Date, overrides: Partial<IngestionRun> = {}): IngestionRun {
  const started = new Date(now.getTime() - minutesAgo * 60_000);
  return {
    id: nextRunId++,
    source,
    startedAt: started.toISOString(),
    finishedAt: new Date(started.getTime() + 1_000).toISOString(),
    status: "succeeded",
    rowsInserted: 20,
    rowsRejected: 0,
    rejectedReasons: {},
    error: null,
    ...overrides,
  };
}

export class FakeMlClient implements MlClient {
  calls: ForecastRequest[] = [];
  healthy = true;

  async health() {
    if (!this.healthy) throw new Error("down");
  }

  async forecast(req: ForecastRequest) {
    this.calls.push(req);
    const last = req.history[req.history.length - 1];
    return { modelVersion: "v1", points: lastValuePoints(last, req.horizonsMinutes) };
  }

  /** Mirrors the real service: at each cutoff, forecast from the last reading strictly before it. */
  async backfill(req: ForecastRequest & { cutoffs: string[] }) {
    this.backfillCalls.push(req);
    const byKey = new Map<string, ForecastPoint>();
    for (const cutoff of req.cutoffs) {
      const visible = req.history.filter((h) => h.observedAt < cutoff);
      if (!visible.length) continue;
      for (const p of lastValuePoints(visible[visible.length - 1], req.horizonsMinutes)) {
        byKey.set(`${p.targetTime}|${p.horizonMinutes}`, p);
      }
    }
    return { modelVersion: "v1", points: [...byKey.values()] };
  }

  backfillCalls: (ForecastRequest & { cutoffs: string[] })[] = [];
}

function lastValuePoints(last: { observedAt: string; flowVph: number }, horizons: number[]): ForecastPoint[] {
  return horizons.map((h) => ({
    targetTime: new Date(new Date(last.observedAt).getTime() + h * 60_000).toISOString(),
    horizonMinutes: h,
    predictedFlow: last.flowVph,
  }));
}

export const sampleSensor: Sensor = {
  id: "s-1",
  name: "I-405 NB @ Wilshire",
  road: "I-405",
  direction: "N",
  latitude: 34.06,
  longitude: -118.45,
  lanes: 5,
  source: "synthetic",
  latestReadingAt: null,
};
