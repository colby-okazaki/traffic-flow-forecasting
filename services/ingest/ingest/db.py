from __future__ import annotations

from datetime import datetime
from typing import Mapping, Sequence

import psycopg
from psycopg.types.json import Jsonb

from .records import ReadingRecord, SensorRecord


def upsert_sensors(conn: psycopg.Connection, sensors: Sequence[SensorRecord]) -> None:
    """Add new sensors and update changed ones. Unchanged rows are not rewritten, since this runs on every start."""
    with conn.cursor() as cur:
        cur.executemany(
            """
            INSERT INTO sensors (id, name, road, direction, latitude, longitude, lanes, source, postmile)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name, road = EXCLUDED.road, direction = EXCLUDED.direction,
                latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude,
                lanes = EXCLUDED.lanes, source = EXCLUDED.source, postmile = EXCLUDED.postmile
            WHERE (sensors.name, sensors.road, sensors.direction, sensors.latitude, sensors.longitude,
                   sensors.lanes, sensors.source, sensors.postmile)
               IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.road, EXCLUDED.direction, EXCLUDED.latitude, EXCLUDED.longitude,
                   EXCLUDED.lanes, EXCLUDED.source, EXCLUDED.postmile)
            """,
            [(s.id, s.name, s.road, s.direction, s.latitude, s.longitude, s.lanes, s.source, s.postmile) for s in sensors],
        )


def insert_readings(conn: psycopg.Connection, readings: Sequence[ReadingRecord]) -> int:
    """COPY into a temp table, then merge. Much faster than row-by-row INSERTs and idempotent on re-runs."""
    with conn.cursor() as cur:
        cur.execute(
            """
            CREATE TEMP TABLE staging_readings (LIKE readings INCLUDING DEFAULTS) ON COMMIT DROP
            """
        )
        with cur.copy(
            "COPY staging_readings (sensor_id, observed_at, flow_vph, speed_mph, occupancy) FROM STDIN"
        ) as copy:
            for r in readings:
                copy.write_row((r.sensor_id, r.observed_at, round(r.flow_vph), r.speed_mph, r.occupancy))
        cur.execute(
            """
            INSERT INTO readings SELECT * FROM staging_readings
            ON CONFLICT (sensor_id, observed_at) DO NOTHING
            """
        )
        return cur.rowcount


def insert_estimates(conn: psycopg.Connection, estimates: Sequence[ReadingRecord]) -> int:
    """Caltrans' estimates for stations that are not measuring; idempotent like insert_readings."""
    with conn.cursor() as cur:
        cur.execute("CREATE TEMP TABLE staging_estimates (LIKE estimates INCLUDING DEFAULTS) ON COMMIT DROP")
        with cur.copy("COPY staging_estimates (sensor_id, observed_at, flow_vph, speed_mph) FROM STDIN") as copy:
            for e in estimates:
                copy.write_row((e.sensor_id, e.observed_at, round(e.flow_vph), e.speed_mph))
        cur.execute("INSERT INTO estimates SELECT * FROM staging_estimates ON CONFLICT (sensor_id, observed_at) DO NOTHING")
        return cur.rowcount


def refresh_estimates(
    conn: psycopg.Connection,
    source: str,
    keep_hours: int = 28 * 24,
    percentile: float = 0.85,
    min_days: int = 3,
    reference_mph: float = 65.0,
) -> None:
    """Drop estimates older than `keep_hours` and store each station's free-flow speed over the rest, by the
    API's rule for measured readings (services/api/src/congestion.ts): the 85th percentile once there are
    `min_days` of history, and the 65 mph reference before that."""
    with conn.cursor() as cur:
        cur.execute("DELETE FROM estimates WHERE observed_at < now() - make_interval(hours => %s)", (keep_hours,))
        cur.execute(
            """
            UPDATE sensors s
               SET estimate_free_flow_mph = CASE WHEN ff.span >= make_interval(days => %s) THEN ff.speed ELSE %s END
              FROM (SELECT e.sensor_id,
                           percentile_cont(%s) WITHIN GROUP (ORDER BY e.speed_mph) AS speed,
                           max(e.observed_at) - min(e.observed_at) AS span
                      FROM estimates e WHERE e.speed_mph IS NOT NULL GROUP BY e.sensor_id) ff
             WHERE s.id = ff.sensor_id AND s.source = %s
            """,
            (min_days, reference_mph, percentile, source),
        )


def latest_reading_time(conn: psycopg.Connection, source: str) -> datetime | None:
    """Newest reading stored for any sensor from `source`, used as the start of incremental runs."""
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT max(r.observed_at)
              FROM readings r JOIN sensors s ON s.id = r.sensor_id
             WHERE s.source = %s
            """,
            (source,),
        )
        (latest,) = cur.fetchone()
    return latest


def start_run(conn: psycopg.Connection, source: str) -> int:
    with conn.cursor() as cur:
        cur.execute("INSERT INTO ingestion_runs (source) VALUES (%s) RETURNING id", (source,))
        (run_id,) = cur.fetchone()
    conn.commit()
    return run_id


def finish_run(
    conn: psycopg.Connection,
    run_id: int,
    *,
    status: str,
    inserted: int = 0,
    reasons: Mapping[str, int] | None = None,
    error: str | None = None,
) -> None:
    """Close an audit row. `reasons` counts rejected rows by why they were rejected; their sum is `rows_rejected`."""
    reasons = {k: v for k, v in (reasons or {}).items() if v}
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE ingestion_runs
               SET finished_at = now(), status = %s, rows_inserted = %s,
                   rows_rejected = %s, rejected_reasons = %s, error = %s
             WHERE id = %s
            """,
            (status, inserted, sum(reasons.values()), Jsonb(reasons), error, run_id),
        )
    conn.commit()
