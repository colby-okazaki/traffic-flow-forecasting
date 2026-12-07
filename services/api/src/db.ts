import pg from "pg";
import type {
  IngestionRun,
  ModelSummary,
  ModelVersion,
  NewPrediction,
  Prediction,
  Reading,
  Repository,
  Sensor,
  SourceRunStats,
} from "./types.js";

export class PgRepository implements Repository {
  constructor(private readonly pool: pg.Pool) {}

  static fromUrl(url: string): PgRepository {
    return new PgRepository(new pg.Pool({ connectionString: url, max: 10 }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  // The LATERAL subquery reads one index entry per sensor via the (sensor_id, observed_at) primary key.
  private static readonly SENSOR_SELECT = `
    SELECT s.id, s.name, s.road, s.direction, s.latitude, s.longitude, s.lanes, s.source,
           latest.observed_at AS "latestReadingAt"
      FROM sensors s
      LEFT JOIN LATERAL (
        SELECT observed_at FROM readings r
         WHERE r.sensor_id = s.id
         ORDER BY observed_at DESC
         LIMIT 1
      ) latest ON true`;

  private static toSensor(row: Sensor & { latestReadingAt: Date | null }): Sensor {
    return { ...row, latestReadingAt: row.latestReadingAt ? new Date(row.latestReadingAt).toISOString() : null };
  }

  async listSensors(): Promise<Sensor[]> {
    const { rows } = await this.pool.query(`${PgRepository.SENSOR_SELECT} ORDER BY s.road, s.id`);
    return rows.map(PgRepository.toSensor);
  }

  async getSensor(id: string): Promise<Sensor | null> {
    const { rows } = await this.pool.query(`${PgRepository.SENSOR_SELECT} WHERE s.id = $1`, [id]);
    return rows[0] ? PgRepository.toSensor(rows[0]) : null;
  }

  async getReadings(sensorId: string, from: Date, to: Date, limit: number): Promise<Reading[]> {
    // Take the most recent `limit` rows in the window, then return them oldest-first.
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT sensor_id   AS "sensorId",
                observed_at AS "observedAt",
                flow_vph    AS "flowVph",
                speed_mph   AS "speedMph",
                occupancy
           FROM readings
          WHERE sensor_id = $1 AND observed_at >= $2 AND observed_at < $3
          ORDER BY observed_at DESC
          LIMIT $4
       ) recent ORDER BY "observedAt"`,
      [sensorId, from, to, limit],
    );
    return rows.map((r) => ({ ...r, observedAt: new Date(r.observedAt).toISOString() }));
  }

  async getPredictions(
    sensorId: string,
    from: Date,
    to: Date,
    model: string,
    horizonMinutes?: number,
  ): Promise<Prediction[]> {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (p.target_time, p.horizon_minutes)
              p.sensor_id        AS "sensorId",
              p.model_version_id AS "modelVersionId",
              p.made_at          AS "madeAt",
              p.target_time      AS "targetTime",
              p.horizon_minutes  AS "horizonMinutes",
              p.predicted_flow   AS "predictedFlow"
         FROM predictions p
         JOIN model_versions mv ON mv.id = p.model_version_id
        WHERE p.sensor_id = $1 AND p.target_time >= $2 AND p.target_time < $3
          AND mv.name = $4
          AND ($5::int IS NULL OR p.horizon_minutes = $5)
        ORDER BY p.target_time, p.horizon_minutes, p.made_at DESC`,
      [sensorId, from, to, model, horizonMinutes ?? null],
    );
    return rows.map((r) => ({
      ...r,
      madeAt: new Date(r.madeAt).toISOString(),
      targetTime: new Date(r.targetTime).toISOString(),
    }));
  }

  async getActiveModelVersion(name: string): Promise<ModelVersion | null> {
    const { rows } = await this.pool.query(
      `SELECT id, name, version FROM model_versions WHERE name = $1 AND is_active`,
      [name],
    );
    return rows[0] ?? null;
  }

  async listActiveModels(): Promise<ModelSummary[]> {
    const { rows } = await this.pool.query(
      `SELECT name, version, algorithm, trained_at AS "trainedAt", metrics
         FROM model_versions WHERE is_active ORDER BY name`,
    );
    return rows.map((r) => ({ ...r, trainedAt: new Date(r.trainedAt).toISOString() }));
  }

  async savePredictions(rows: NewPrediction[]): Promise<number> {
    if (rows.length === 0) return 0;
    // Bulk upsert via UNNEST so one round trip handles any batch size.
    const result = await this.pool.query(
      `INSERT INTO predictions (sensor_id, model_version_id, target_time, horizon_minutes, predicted_flow)
       SELECT * FROM UNNEST($1::text[], $2::int[], $3::timestamptz[], $4::int[], $5::real[])
       ON CONFLICT (sensor_id, model_version_id, target_time, horizon_minutes)
       DO UPDATE SET predicted_flow = EXCLUDED.predicted_flow, made_at = now()`,
      [
        rows.map((r) => r.sensorId),
        rows.map((r) => r.modelVersionId),
        rows.map((r) => r.targetTime),
        rows.map((r) => r.horizonMinutes),
        rows.map((r) => r.predictedFlow),
      ],
    );
    return result.rowCount ?? 0;
  }

  private static readonly RUN_COLUMNS = `
    id::int          AS "id",
    source,
    started_at       AS "startedAt",
    finished_at      AS "finishedAt",
    status,
    rows_inserted    AS "rowsInserted",
    rows_rejected    AS "rowsRejected",
    rejected_reasons AS "rejectedReasons",
    error`;

  private static toRun(row: Record<string, unknown>): IngestionRun {
    const iso = (d: unknown) => (d ? new Date(d as Date).toISOString() : null);
    return { ...(row as unknown as IngestionRun), startedAt: iso(row.startedAt)!, finishedAt: iso(row.finishedAt) };
  }

  async listIngestionRuns({ source, limit }: { source?: string; limit: number }): Promise<IngestionRun[]> {
    const { rows } = await this.pool.query(
      `SELECT ${PgRepository.RUN_COLUMNS}
         FROM ingestion_runs
        WHERE $1::text IS NULL OR source = $1
        ORDER BY started_at DESC, id DESC
        LIMIT $2`,
      [source ?? null, limit],
    );
    return rows.map(PgRepository.toRun);
  }

  async ingestionStats(since: Date): Promise<SourceRunStats[]> {
    // DISTINCT ON reads the newest row per source from the (source, started_at DESC) index.
    const [last, lastOk, totals, reasons] = await Promise.all([
      this.pool.query(
        `SELECT DISTINCT ON (source) ${PgRepository.RUN_COLUMNS}
           FROM ingestion_runs ORDER BY source, started_at DESC, id DESC`,
      ),
      this.pool.query(
        `SELECT DISTINCT ON (source) source, finished_at AS "finishedAt"
           FROM ingestion_runs WHERE status = 'succeeded' ORDER BY source, started_at DESC, id DESC`,
      ),
      this.pool.query(
        `SELECT source,
                count(*)::int                                 AS runs,
                count(*) FILTER (WHERE status = 'failed')::int AS "failedRuns",
                sum(rows_inserted)::int                       AS "rowsInserted",
                sum(rows_rejected)::int                       AS "rowsRejected"
           FROM ingestion_runs WHERE started_at >= $1 GROUP BY source`,
        [since],
      ),
      this.pool.query(
        `SELECT source, reason, sum(n::int)::int AS count
           FROM ingestion_runs, jsonb_each_text(rejected_reasons) AS r(reason, n)
          WHERE started_at >= $1
          GROUP BY source, reason`,
        [since],
      ),
    ]);
    const okAt = new Map(lastOk.rows.map((r) => [r.source as string, new Date(r.finishedAt).toISOString()]));
    const totalsBySource = new Map(totals.rows.map((r) => [r.source as string, r]));
    const reasonsBySource = new Map<string, Record<string, number>>();
    for (const r of reasons.rows) {
      const bucket = reasonsBySource.get(r.source) ?? {};
      bucket[r.reason] = r.count;
      reasonsBySource.set(r.source, bucket);
    }
    return last.rows.map((row) => {
      const t = totalsBySource.get(row.source);
      return {
        source: row.source,
        lastRun: PgRepository.toRun(row),
        lastSuccessAt: okAt.get(row.source) ?? null,
        runs: t?.runs ?? 0,
        failedRuns: t?.failedRuns ?? 0,
        rowsInserted: t?.rowsInserted ?? 0,
        rowsRejected: t?.rowsRejected ?? 0,
        rejectedReasons: reasonsBySource.get(row.source) ?? {},
      };
    });
  }
}
