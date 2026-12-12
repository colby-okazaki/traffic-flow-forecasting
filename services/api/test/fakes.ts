import { FREE_FLOW_PERCENTILE, MIN_FREE_FLOW_DAYS, REFERENCE_FREE_FLOW_MPH } from "../src/congestion.js";
import type {
  EstimateReading,
  ForecastPoint,
  ForecastRequest,
  IngestionRun,
  LatestSpeed,
  MlClient,
  ModelRef,
  ModelVersion,
  NewPrediction,
  Prediction,
  Reading,
  Repository,
  Sensor,
  SlotAverage,
  SourceRunStats,
  SpeedReading,
  Target,
} from "../src/types.js";
import { localSlot } from "../src/typical.js";

export class FakeRepository implements Repository {
  sensors: Sensor[] = [];
  readings: Reading[] = [];
  predictions: Prediction[] = [];
  estimates: EstimateReading[] = [];
  models: (ModelVersion & { active: boolean; metrics?: Record<string, unknown> })[] = [
    { id: 1, name: "baseline", target: "flow", version: "v1", active: true },
    { id: 101, name: "baseline", target: "speed", version: "v1", active: true },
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

  async getPredictions(sensorId: string, from: Date, to: Date, model: ModelRef, horizon?: number) {
    const versions = new Set(this.models.filter((m) => m.name === model.name && m.target === model.target).map((m) => m.id));
    return this.predictions.filter(
      (p) =>
        p.sensorId === sensorId &&
        versions.has(p.modelVersionId) &&
        new Date(p.targetTime) >= from &&
        new Date(p.targetTime) < to &&
        (horizon === undefined || p.horizonMinutes === horizon),
    );
  }

  async getActiveModelVersion({ name, target }: ModelRef) {
    const m = this.models.find((m) => m.name === name && m.target === target && m.active);
    return m ? { id: m.id, name: m.name, target: m.target, version: m.version } : null;
  }

  async listActiveModels() {
    return this.models
      .filter((m) => m.active)
      .map((m) => ({
        name: m.name,
        target: m.target,
        version: m.version,
        algorithm: m.name,
        trainedAt: "2026-12-01T00:00:00.000Z",
        metrics: m.metrics ?? {},
      }));
  }

  /** Same as Postgres: the newest reading, and percentile_cont over the window's speeds. */
  async latestSpeeds(source: string, days: number): Promise<LatestSpeed[]> {
    const out: LatestSpeed[] = [];
    for (const s of this.sensors.filter((x) => x.source === source).sort((a, b) => a.id.localeCompare(b.id))) {
      const own = this.readings.filter((r) => r.sensorId === s.id).sort((a, b) => a.observedAt.localeCompare(b.observedAt));
      const latest = own.at(-1);
      if (!latest) continue;
      const since = new Date(latest.observedAt).getTime() - days * 86_400_000;
      const speeds = own
        .filter((r) => r.speedMph !== null && new Date(r.observedAt).getTime() > since)
        .map((r) => r.speedMph!)
        .sort((a, b) => a - b);
      let freeFlowMph: number | null = null;
      if (speeds.length) {
        const pos = (FREE_FLOW_PERCENTILE / 100) * (speeds.length - 1);
        const lo = Math.floor(pos);
        freeFlowMph = speeds[lo] + (speeds[Math.min(lo + 1, speeds.length - 1)] - speeds[lo]) * (pos - lo);
        const first = own.find((r) => r.speedMph !== null && new Date(r.observedAt).getTime() > since)!;
        const history = new Date(latest.observedAt).getTime() - new Date(first.observedAt).getTime();
        if (history < MIN_FREE_FLOW_DAYS * 86_400_000) freeFlowMph = REFERENCE_FREE_FLOW_MPH;
      }
      out.push({ sensorId: s.id, observedAt: latest.observedAt, flowVph: latest.flowVph, speedMph: latest.speedMph, freeFlowMph });
    }
    return out;
  }

  async readingsAt(source: string, at: Date, toleranceMinutes: number): Promise<SpeedReading[]> {
    const ids = new Set(this.sensors.filter((s) => s.source === source).map((s) => s.id));
    const from = at.getTime() - toleranceMinutes * 60_000;
    const newest = new Map<string, Reading>();
    for (const r of this.readings) {
      const t = new Date(r.observedAt).getTime();
      if (!ids.has(r.sensorId) || t > at.getTime() || t <= from) continue;
      const cur = newest.get(r.sensorId);
      if (!cur || r.observedAt > cur.observedAt) newest.set(r.sensorId, r);
    }
    return [...newest.values()]
      .sort((a, b) => a.sensorId.localeCompare(b.sensorId))
      .map(({ sensorId, observedAt, flowVph, speedMph }) => ({ sensorId, observedAt, flowVph, speedMph }));
  }

  async estimatesAt(source: string, at: Date, toleranceMinutes: number): Promise<EstimateReading[]> {
    const ids = new Set(this.sensors.filter((s) => s.source === source).map((s) => s.id));
    const from = at.getTime() - toleranceMinutes * 60_000;
    const newest = new Map<string, EstimateReading>();
    for (const e of this.estimates) {
      const t = new Date(e.observedAt).getTime();
      if (!ids.has(e.sensorId) || t > at.getTime() || t <= from) continue;
      const cur = newest.get(e.sensorId);
      if (!cur || e.observedAt > cur.observedAt) newest.set(e.sensorId, e);
    }
    return [...newest.values()].sort((a, b) => a.sensorId.localeCompare(b.sensorId));
  }

  async slotAverages(q: {
    source?: string;
    sensorId?: string;
    slot?: number;
    target: Target;
    before: Date;
    days: number;
    timeZone: string;
  }): Promise<SlotAverage[]> {
    const ids = new Set(this.sensors.filter((s) => q.source === undefined || s.source === q.source).map((s) => s.id));
    const from = q.before.getTime() - q.days * 86_400_000;
    const groups = new Map<string, SlotAverage>();
    for (const r of this.readings) {
      const value = q.target === "speed" ? r.speedMph : r.flowVph;
      const t = new Date(r.observedAt).getTime();
      if (!ids.has(r.sensorId) || (q.sensorId && r.sensorId !== q.sensorId) || value === null) continue;
      if (t > q.before.getTime() || t <= from) continue;
      const { weekday, slot } = localSlot(new Date(t), q.timeZone);
      if (q.slot !== undefined && slot !== q.slot) continue;
      const key = `${r.sensorId}:${weekday}:${slot}`;
      const g = groups.get(key) ?? { sensorId: r.sensorId, weekday, slot, value: 0, samples: 0 };
      g.value = (g.value * g.samples + value) / (g.samples + 1);
      g.samples++;
      groups.set(key, g);
    }
    return [...groups.values()];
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
    const series = seriesOf(req);
    if (!series.length) throw new Error(`ML service returned 422: history has no ${req.target} readings`);
    return { modelVersion: "v1", points: lastValuePoints(series[series.length - 1], req.horizonsMinutes) };
  }

  /** Mirrors the real service: at each cutoff, forecast from the last reading strictly before it. */
  async backfill(req: ForecastRequest & { cutoffs: string[] }) {
    this.backfillCalls.push(req);
    const byKey = new Map<string, ForecastPoint>();
    const series = seriesOf(req);
    for (const cutoff of req.cutoffs) {
      const visible = series.filter((h) => h.observedAt < cutoff);
      if (!visible.length) continue;
      for (const p of lastValuePoints(visible[visible.length - 1], req.horizonsMinutes)) {
        byKey.set(`${p.targetTime}|${p.horizonMinutes}`, p);
      }
    }
    return { modelVersion: "v1", points: [...byKey.values()] };
  }

  backfillCalls: (ForecastRequest & { cutoffs: string[] })[] = [];
}

/** The readings of the requested target, like the real service: speed skips readings without one. */
function seriesOf(req: ForecastRequest): { observedAt: string; value: number }[] {
  return req.history.flatMap((h) => {
    const value = req.target === "flow" ? h.flowVph : h.speedMph;
    return value === null ? [] : [{ observedAt: h.observedAt, value }];
  });
}

function lastValuePoints(last: { observedAt: string; value: number }, horizons: number[]): ForecastPoint[] {
  return horizons.map((h) => ({
    targetTime: new Date(new Date(last.observedAt).getTime() + h * 60_000).toISOString(),
    horizonMinutes: h,
    predictedValue: last.value,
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
  postmile: null,
  latestReadingAt: null,
};
