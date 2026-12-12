/**
 * Runs PgRepository against a real PostgreSQL. Skipped unless TEST_DATABASE_URL is set (CI sets it).
 * WARNING: drops and recreates the `public` schema of the target database.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PgRepository } from "../src/db.js";

const url = process.env.TEST_DATABASE_URL;
const migrationsDir = join(import.meta.dirname, "../../../db/migrations");
const T0 = new Date("2026-06-01T07:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
/** The `up` half of a dbmate migration file. */
const upSection = (sql: string) => sql.split(/^-- migrate:down/m)[0];
const flow = (name: string) => ({ name, target: "flow" as const });
const speed = (name: string) => ({ name, target: "speed" as const });

describe.skipIf(!url)("PgRepository (integration)", () => {
  const pool = new pg.Pool({ connectionString: url });
  const repo = new PgRepository(pool);

  beforeEach(async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(upSection(readFileSync(join(migrationsDir, file), "utf8")));
    }
    await pool.query(
      `INSERT INTO sensors (id, name, road, direction, latitude, longitude, source)
       VALUES ('w-1', 'I-405 Northbound: Wilshire Blvd', 'I-405', 'N', 34.06, -118.44, 'synthetic'),
              ('w-2', 'I-405 Southbound: Wilshire Blvd', 'I-405', 'S', 34.06, -118.44, 'synthetic')`,
    );
    for (let i = 0; i < 8; i++) {
      await pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph) VALUES ('w-1', $1, $2)`, [
        at(15 * i),
        1000 + i,
      ]);
    }
  });

  afterAll(() => pool.end());

  it("reports each sensor's newest reading", async () => {
    const sensors = await repo.listSensors();
    const byId = Object.fromEntries(sensors.map((s) => [s.id, s.latestReadingAt]));
    expect(byId).toEqual({ "w-1": at(105).toISOString(), "w-2": null });
    expect((await repo.getSensor("w-1"))?.latestReadingAt).toBe(at(105).toISOString());
    expect(await repo.getSensor("missing")).toBeNull();
  });

  it("returns the newest rows in a window, oldest first, honoring the limit", async () => {
    const rows = await repo.getReadings("w-1", at(0), at(1000), 3);
    expect(rows.map((r) => r.flowVph)).toEqual([1005, 1006, 1007]);
    expect(rows[0].observedAt).toBe(at(75).toISOString());
  });

  it("upserts predictions and returns the newest per target and horizon", async () => {
    const model = await repo.getActiveModelVersion(flow("baseline"));
    expect(model).toMatchObject({ version: "v1", target: "flow" });

    const row = { sensorId: "w-1", modelVersionId: model!.id, targetTime: at(120).toISOString(), horizonMinutes: 15 };
    expect(await repo.savePredictions([{ ...row, predictedValue: 900 }])).toBe(1);
    expect(await repo.savePredictions([{ ...row, predictedValue: 950 }])).toBe(1); // same key -> update

    const preds = await repo.getPredictions("w-1", at(0), at(200), flow("baseline"), 15);
    expect(preds).toHaveLength(1);
    expect(preds[0].predictedValue).toBe(950);
    expect(await repo.getPredictions("w-1", at(0), at(200), flow("baseline"), 30)).toEqual([]);
  });

  it("keeps predictions from different models and targets apart", async () => {
    const baseline = await repo.getActiveModelVersion(flow("baseline"));
    const persistence = await repo.getActiveModelVersion(flow("persistence"));
    const baselineSpeed = await repo.getActiveModelVersion(speed("baseline"));
    expect(baselineSpeed!.id).not.toBe(baseline!.id);
    const row = { sensorId: "w-1", targetTime: at(120).toISOString(), horizonMinutes: 15 };
    await repo.savePredictions([
      { ...row, modelVersionId: baseline!.id, predictedValue: 900 },
      { ...row, modelVersionId: persistence!.id, predictedValue: 1007 },
      { ...row, modelVersionId: baselineSpeed!.id, predictedValue: 61.5 },
    ]);
    const values = async (model: { name: string; target: "flow" | "speed" }) =>
      (await repo.getPredictions("w-1", at(0), at(200), model)).map((p) => p.predictedValue);
    expect(await values(flow("baseline"))).toEqual([900]);
    expect(await values(flow("persistence"))).toEqual([1007]);
    expect(await values(speed("baseline"))).toEqual([61.5]);
    expect(await values(flow("xgboost"))).toEqual([]);
  });

  it("finds each sensor's newest reading and its free-flow speed", async () => {
    // w-2: speeds 40..79 over the last four days, then an empty road at the newest reading.
    for (let i = 0; i < 40; i++) {
      await pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('w-2', $1, 900, $2)`, [
        at(-150 * (40 - i)),
        40 + i,
      ]);
    }
    await pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph) VALUES ('w-2', $1, 0)`, [at(0)]);
    // Older than the window, so left out of the percentile.
    await pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('w-2', $1, 900, 5)`, [
      at(-60 * 24 * 40),
    ]);
    const rows = await repo.latestSpeeds("synthetic", 28);
    expect(rows.map((r) => r.sensorId)).toEqual(["w-1", "w-2"]);
    expect(rows[0]).toEqual({ sensorId: "w-1", observedAt: at(105).toISOString(), flowVph: 1007, speedMph: null, freeFlowMph: null });
    expect(rows[1]).toMatchObject({ observedAt: at(0).toISOString(), flowVph: 0, speedMph: null });
    expect(rows[1].freeFlowMph).toBeCloseTo(40 + 0.85 * 39, 5);
    // Over the last day only, there is too little history for a percentile, so the reference speed is used.
    expect((await repo.latestSpeeds("synthetic", 1))[1].freeFlowMph).toBe(65);
    expect(await repo.latestSpeeds("pems", 28)).toEqual([]);
  });

  it("finds readings at a past time and averages them by local weekday and time of day", async () => {
    await pool.query("UPDATE sensors SET postmile = 31.2 WHERE id = 'w-1'");
    expect((await repo.getSensor("w-1"))?.postmile).toBeCloseTo(31.2, 4);

    expect(await repo.readingsAt("synthetic", at(50), 10)).toEqual([
      { sensorId: "w-1", observedAt: at(45).toISOString(), flowVph: 1003, speedMph: null },
    ]);
    expect(await repo.readingsAt("synthetic", at(55), 5)).toEqual([]);

    await pool.query("UPDATE sensors SET estimate_free_flow_mph = 62 WHERE id = 'w-1'");
    await pool.query(`INSERT INTO estimates (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('w-1', $1, 4000, 41.5)`, [at(50)]);
    expect(await repo.estimatesAt("synthetic", at(52), 10)).toEqual([
      { sensorId: "w-1", observedAt: at(50).toISOString(), flowVph: 4000, speedMph: 41.5, freeFlowMph: 62 },
    ]);

    // T0 is midnight on a Monday in Los Angeles (07:00 UTC), so the readings fill slots 0-7 of weekday 1.
    const window = { target: "flow" as const, before: at(105), days: 28, timeZone: "America/Los_Angeles" };
    const all = await repo.slotAverages({ source: "synthetic", ...window });
    expect(all).toHaveLength(8);
    expect(all[1]).toEqual({ sensorId: "w-1", weekday: 1, slot: 1, value: 1001, samples: 1 });

    // The Monday before, at midnight: averaged into the same weekday and slot.
    await pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph) VALUES ('w-1', $1, 2000)`, [at(-7 * 24 * 60)]);
    expect(await repo.slotAverages({ sensorId: "w-1", slot: 0, ...window })).toEqual([
      { sensorId: "w-1", weekday: 1, slot: 0, value: 1500, samples: 2 },
    ]);
    expect(await repo.slotAverages({ source: "synthetic", ...window, target: "speed" })).toEqual([]);
  });

  it("refuses a speed on a reading with no traffic", async () => {
    await expect(
      pool.query(`INSERT INTO readings (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('w-2', $1, 0, 0)`, [at(0)]),
    ).rejects.toThrow(/readings_speed_needs_traffic/);
  });

  it("lists only the active version of each model", async () => {
    await pool.query(
      `INSERT INTO model_versions (name, target, version, algorithm, metrics, is_active)
       VALUES ('xgboost', 'flow', 'old', 'xgboost', '{}', false),
              ('xgboost', 'flow', 'new', 'xgboost', '{"evaluation": "walk-forward"}', true),
              ('xgboost', 'speed', 'new', 'xgboost', '{}', true)`,
    );
    const models = await repo.listActiveModels();
    expect(models.map((m) => `${m.name}/${m.target}@${m.version}`)).toEqual([
      "baseline/flow@v1",
      "persistence/flow@v1",
      "xgboost/flow@new",
      "baseline/speed@v1",
      "persistence/speed@v1",
      "xgboost/speed@new",
    ]);
    expect(models[2].metrics).toEqual({ evaluation: "walk-forward" });
    expect(models[2].trainedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("handles large prediction batches in one round trip", async () => {
    const model = await repo.getActiveModelVersion(flow("baseline"));
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      sensorId: "w-1",
      modelVersionId: model!.id,
      targetTime: at(15 * i).toISOString(),
      horizonMinutes: 15,
      predictedValue: i,
    }));
    expect(await repo.savePredictions(rows)).toBe(2000);
  });

  it("lists ingestion runs and summarizes them per source", async () => {
    const run = (source: string, startedMin: number, status: string, inserted: number, reasons: Record<string, number>) =>
      pool.query(
        `INSERT INTO ingestion_runs (source, started_at, finished_at, status, rows_inserted, rows_rejected, rejected_reasons, error)
         VALUES ($1, $2, $2::timestamptz + interval '2 seconds', $3, $4, $5, $6, $7)`,
        [
          source,
          at(startedMin),
          status,
          inserted,
          Object.values(reasons).reduce((a, b) => a + b, 0),
          JSON.stringify(reasons),
          status === "failed" ? "boom" : null,
        ],
      );
    await run("pems", 0, "succeeded", 20, { incomplete_interval: 2 });
    await run("pems", 5, "succeeded", 19, { incomplete_interval: 1, impossible_speed: 1 });
    await run("pems", 10, "failed", 0, {});
    await run("synthetic", -600, "succeeded", 500, { duplicate: 4 });

    const runs = await repo.listIngestionRuns({ limit: 10 });
    expect(runs.map((r) => [r.source, r.status])).toEqual([
      ["pems", "failed"],
      ["pems", "succeeded"],
      ["pems", "succeeded"],
      ["synthetic", "succeeded"],
    ]);
    expect(runs[1]).toMatchObject({ rowsInserted: 19, rowsRejected: 2, rejectedReasons: { incomplete_interval: 1, impossible_speed: 1 } });
    expect(runs[1].startedAt).toBe(at(5).toISOString());
    expect(await repo.listIngestionRuns({ source: "synthetic", limit: 10 })).toHaveLength(1);

    const stats = await repo.ingestionStats(at(-1));
    expect(stats.map((s) => s.source)).toEqual(["pems", "synthetic"]);
    const [pems, synthetic] = stats;
    expect(pems.lastRun.status).toBe("failed");
    expect(pems.lastSuccessAt).toBe(new Date(at(5).getTime() + 2000).toISOString());
    expect(pems).toMatchObject({ runs: 3, failedRuns: 1, rowsInserted: 39, rowsRejected: 4 });
    expect(pems.rejectedReasons).toEqual({ incomplete_interval: 3, impossible_speed: 1 });
    // The WebTRIS run started before the cutoff: it is still the newest run, but not in the totals.
    expect(synthetic).toMatchObject({ runs: 0, rowsInserted: 0, rejectedReasons: {} });
    expect(synthetic.lastSuccessAt).not.toBeNull();
  });
});
