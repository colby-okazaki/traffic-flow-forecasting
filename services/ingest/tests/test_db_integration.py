"""Runs against a real PostgreSQL. Skipped unless TEST_DATABASE_URL is set (CI sets it).

WARNING: drops and recreates the `public` schema of the target database.
"""

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from ingest.records import ReadingRecord, SensorRecord

DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL not set")

MIGRATIONS = Path(__file__).resolve().parents[3] / "db" / "migrations"
T0 = datetime(2026, 6, 1, 7, 0, tzinfo=timezone.utc)
SENSOR = SensorRecord("webtris-1", "M4 Westbound (1A)", "M4", "W", 51.49, -0.45, None, "webtris")


@pytest.fixture()
def conn():
    import psycopg

    with psycopg.connect(DATABASE_URL) as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
        for sql in sorted(MIGRATIONS.glob("*.sql")):
            c.execute(sql.read_text().split("-- migrate:down")[0])  # the `up` half of each dbmate migration
        c.commit()
        yield c


def readings(n: int, start: datetime = T0) -> list[ReadingRecord]:
    return [ReadingRecord("webtris-1", start + timedelta(minutes=15 * i), 1000 + i, 60.0, None) for i in range(n)]


def test_insert_is_idempotent_and_tracks_latest_reading(conn):
    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    assert db.insert_readings(conn, readings(8)) == 8
    conn.commit()
    # Re-running an overlapping window inserts only the new rows.
    assert db.insert_readings(conn, readings(12)) == 4
    conn.commit()

    assert db.latest_reading_time(conn, "webtris") == T0 + timedelta(minutes=15 * 11)
    assert db.latest_reading_time(conn, "synthetic") is None


def test_sensor_upsert_updates_metadata(conn):
    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    db.upsert_sensors(conn, [SensorRecord(**{**SENSOR.__dict__, "name": "Renamed"})])
    conn.commit()
    (name,) = conn.execute("SELECT name FROM sensors WHERE id = 'webtris-1'").fetchone()
    assert name == "Renamed"


def test_ingestion_runs_are_audited(conn):
    from ingest import db

    run_id = db.start_run(conn, "webtris")
    db.finish_run(conn, run_id, status="succeeded", inserted=10, reasons={"duplicate": 2, "impossible_speed": 1, "missing_flow": 0})
    status, inserted, rejected, reasons, finished = conn.execute(
        "SELECT status, rows_inserted, rows_rejected, rejected_reasons, finished_at FROM ingestion_runs WHERE id = %s",
        (run_id,),
    ).fetchone()
    assert (status, inserted, rejected) == ("succeeded", 10, 3)
    assert reasons == {"duplicate": 2, "impossible_speed": 1}  # zero counts are left out
    assert finished is not None


def test_live_ingester_audits_each_interval_with_reasons(conn):
    from ingest.live import FiveMinuteAggregator, LiveIngester

    sensor = SensorRecord("mndot-S1", "I-94 Eastbound at Somewhere", "I-94", "E", 44.95, -93.1, 4, "mndot")
    ingester = LiveIngester(feed=None, conn=conn)
    ingester.sensors = [sensor]
    ingester.aggregator = FiveMinuteAggregator([sensor])
    ingester.aggregator.dropped_incomplete = 2  # two thin station-intervals since the last flush
    from ingest import db

    db.upsert_sensors(conn, [sensor])
    conn.commit()
    ingester.store(
        [
            ReadingRecord("mndot-S1", T0, 4000, 61.0, 0.08),
            ReadingRecord("mndot-S1", T0 + timedelta(minutes=5), 4100, 250.0, 0.08),  # impossible speed
        ]
    )
    ingester.aggregator.dropped_incomplete = 3
    ingester.store([])  # an interval where every station was dropped
    rows = conn.execute(
        "SELECT status, rows_inserted, rows_rejected, rejected_reasons FROM ingestion_runs ORDER BY id"
    ).fetchall()
    assert rows == [
        ("succeeded", 1, 3, {"impossible_speed": 1, "incomplete_interval": 2}),
        ("succeeded", 0, 3, {"incomplete_interval": 3}),
    ]


def test_schema_rejects_impossible_values(conn):
    import psycopg

    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    conn.commit()
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO readings (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('webtris-1', now(), 100, 500)"
        )
    conn.rollback()


class _BrokenSource:
    name = "webtris"
    default_lookback_days = 1

    def sensors(self):
        return [SENSOR]

    def readings(self, start, end):
        raise ConnectionError("WebTRIS returned HTTP 503")


def test_a_failed_download_is_recorded_as_a_failed_run(conn, monkeypatch):
    from ingest import main

    monkeypatch.setattr(main, "get_source", lambda name: _BrokenSource())
    args = main.parse_args(["--source", "webtris", "--database-url", DATABASE_URL])
    with pytest.raises(ConnectionError):
        main.run_once(args)

    status, error, finished = conn.execute("SELECT status, error, finished_at FROM ingestion_runs").fetchone()
    assert (status, error) == ("failed", "WebTRIS returned HTTP 503")
    assert finished is not None


def test_a_successful_run_stores_rows_and_reasons(conn, monkeypatch):
    from ingest import main

    class _Source(_BrokenSource):
        def readings(self, start, end):
            yield from readings(3, start=end - timedelta(hours=1))
            yield ReadingRecord("webtris-1", end, -5, 60.0, None)  # negative flow

    monkeypatch.setattr(main, "get_source", lambda name: _Source())
    assert main.run_once(main.parse_args(["--source", "webtris", "--database-url", DATABASE_URL])) == 0

    row = conn.execute("SELECT status, rows_inserted, rows_rejected, rejected_reasons FROM ingestion_runs").fetchone()
    assert row == ("succeeded", 3, 1, {"negative_flow": 1})
