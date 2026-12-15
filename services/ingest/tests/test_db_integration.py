"""Runs against a real PostgreSQL. Skipped unless TEST_DATABASE_URL is set (CI sets it).

WARNING: drops and recreates the `public` schema of the target database.
"""

import os
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from ingest.records import ReadingRecord, SensorRecord

DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not DATABASE_URL, reason="TEST_DATABASE_URL not set")

MIGRATIONS = Path(__file__).resolve().parents[3] / "db" / "migrations"
T0 = datetime(2026, 6, 1, 7, 0, tzinfo=timezone.utc)
SENSOR = SensorRecord("pems-717046", "I-405 Northbound: Wilshire Blvd", "I-405", "N", 34.059, -118.448, 5, "pems", 31.2)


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
    return [ReadingRecord("pems-717046", start + timedelta(minutes=5 * i), 1000 + i, 60.0, None) for i in range(n)]


def test_insert_is_idempotent_and_tracks_latest_reading(conn):
    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    assert db.insert_readings(conn, readings(8)) == 8
    conn.commit()
    # Re-running an overlapping window inserts only the new rows.
    assert db.insert_readings(conn, readings(12)) == 4
    conn.commit()

    assert db.latest_reading_time(conn, "pems") == T0 + timedelta(minutes=5 * 11)
    assert db.latest_reading_time(conn, "synthetic") is None


def test_sensor_upsert_updates_metadata(conn):
    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    db.upsert_sensors(conn, [SensorRecord(**{**SENSOR.__dict__, "name": "Renamed"})])
    conn.commit()
    (name,) = conn.execute("SELECT name FROM sensors WHERE id = 'pems-717046'").fetchone()
    assert name == "Renamed"


def test_ingestion_runs_are_audited(conn):
    from ingest import db

    run_id = db.start_run(conn, "pems")
    db.finish_run(conn, run_id, status="succeeded", inserted=10, reasons={"duplicate": 2, "impossible_speed": 1, "missing_flow": 0})
    status, inserted, rejected, reasons, finished = conn.execute(
        "SELECT status, rows_inserted, rows_rejected, rejected_reasons, finished_at FROM ingestion_runs WHERE id = %s",
        (run_id,),
    ).fetchone()
    assert (status, inserted, rejected) == ("succeeded", 10, 3)
    assert reasons == {"duplicate": 2, "impossible_speed": 1}  # zero counts are left out
    assert finished is not None


def test_live_ingester_audits_each_file_with_reasons(conn):
    from ingest import db
    from ingest.live import LiveIngester

    sensors = [SENSOR, SensorRecord("pems-717047", "I-10 Westbound: Alameda St", "I-10", "W", 34.03, -118.27, 4, "pems")]
    ingester = LiveIngester(feed=None, conn=conn)
    ingester.sensors = sensors
    db.upsert_sensors(conn, sensors)
    conn.commit()
    measured = "717046,452,.11,59,1,1,59,,0,50,100\n"
    ingester.store("a", "12/07/2026 10:50:00\n" + measured + "717047,459,.10,59.6,1,1,59.6,,0,0,0\n")
    ingester.store("b", "12/07/2026 10:55:00\n717046,452,.11,250,1,1,250,,0,50,100\n")  # impossible speed
    ingester.store("c", "12/07/2026 10:50:00\n" + measured)  # the same interval again
    rows = conn.execute(
        "SELECT status, rows_inserted, rows_rejected, rejected_reasons FROM ingestion_runs ORDER BY id"
    ).fetchall()
    assert rows == [
        ("succeeded", 1, 1, {"imputed": 1}),
        ("succeeded", 0, 1, {"impossible_speed": 1}),
        ("succeeded", 0, 0, {}),
    ]
    flow, speed = conn.execute("SELECT flow_vph, speed_mph FROM readings").fetchone()
    assert (flow, speed) == (452 * 12, 59.0)
    # The estimated station is not a reading, but is kept for the map, with its free-flow speed: 65 mph
    # until it has days of estimates to take a percentile over.
    assert conn.execute("SELECT sensor_id, flow_vph, speed_mph FROM estimates").fetchall() == [("pems-717047", 459 * 12, 59.6)]
    ingester.refresh_estimates(datetime.now(timezone.utc))
    ff = conn.execute("SELECT id, estimate_free_flow_mph FROM sensors ORDER BY id").fetchall()
    assert [(i, round(v, 1) if v else v) for i, v in ff] == [("pems-717046", None), ("pems-717047", 65.0)]


def test_readings_only_stores_no_estimates(conn):
    from ingest import db
    from ingest.live import LiveIngester

    sensors = [SENSOR, SensorRecord("pems-717047", "I-10 Westbound: Alameda St", "I-10", "W", 34.03, -118.27, 4, "pems")]
    ingester = LiveIngester(feed=None, conn=conn, readings_only=True)
    ingester.sensors = sensors
    db.upsert_sensors(conn, sensors)
    ingester.store("a", "12/07/2026 10:50:00\n717046,452,.11,59,1,1,59,,0,50,100\n717047,459,.10,59.6,1,1,59.6,,0,0,0\n")
    ingester.refresh_estimates(datetime.now(timezone.utc), force=True)
    assert conn.execute("SELECT count(*) FROM readings").fetchone()[0] == 1
    assert conn.execute("SELECT count(*) FROM estimates").fetchone()[0] == 0


def test_a_timed_run_survives_losing_the_database(conn, monkeypatch, capsys):
    """Between distant polls the connection is closed. A database that cannot be reached is tried again."""
    import psycopg

    from ingest import live
    from ingest.sources.pems import PemsFeed
    from test_pems import FakeClock, FakeHttp, file_at

    clock, files = FakeClock(), dict([file_at(45)])
    connect, opened = psycopg.connect, []

    def flaky_connect(url):
        if 10 * 60 < clock.now < 18 * 60:  # down for the second poll
            raise psycopg.OperationalError("database unreachable")
        opened.append(connect(url))
        return opened[-1]

    sleep = clock.sleep

    def sleep_while_disconnected(seconds):
        assert all(c.closed for c in opened)
        files.update([file_at(50)])
        sleep(seconds)

    clock.sleep = sleep_while_disconnected
    monkeypatch.setattr(psycopg, "connect", flaky_connect)
    monkeypatch.setattr(live, "time", clock)
    monkeypatch.setattr(live, "PemsFeed", lambda: PemsFeed(http_get=FakeHttp(files), sleep=lambda s: None))
    args = ["--poll", "15m", "--run-for", "30m", "--readings-only", "--database-url", DATABASE_URL]
    assert live.run(live.parse_args(args)) == 0
    assert "database unreachable" in capsys.readouterr().err
    assert conn.execute("SELECT count(DISTINCT observed_at) FROM readings").fetchone() == (2,)


def test_unchanged_sensors_are_not_rewritten(conn):
    from ingest import db

    other = SensorRecord("pems-717047", "I-10 Westbound: Alameda St", "I-10", "W", 34.03, -118.27, 4, "pems")
    db.upsert_sensors(conn, [SENSOR, other])
    conn.commit()
    before = dict(conn.execute("SELECT id, xmin::text FROM sensors").fetchall())
    db.upsert_sensors(conn, [SENSOR, SensorRecord(**{**other.__dict__, "lanes": 5})])
    conn.commit()
    after = dict(conn.execute("SELECT id, xmin::text FROM sensors").fetchall())
    assert after[SENSOR.id] == before[SENSOR.id]
    assert after[other.id] != before[other.id]


def test_copy_readings_fills_gaps_and_leaves_synthetic_data_behind(conn):
    import psycopg

    from ingest import db
    from ingest.copy_readings import copy_readings

    conn.execute("DROP SCHEMA IF EXISTS copy_target CASCADE")
    conn.execute("CREATE SCHEMA copy_target")
    for table in ("sensors", "readings"):
        conn.execute(f"CREATE TABLE copy_target.{table} (LIKE public.{table} INCLUDING ALL)")
    synthetic = SensorRecord("syn-1", "Synthetic", "I-405", "N", 34.0, -118.4, 5, "synthetic")
    db.upsert_sensors(conn, [SENSOR, synthetic])
    db.insert_readings(conn, readings(6) + [ReadingRecord("syn-1", T0, 1000, 60.0, None)])
    conn.commit()
    try:
        with psycopg.connect(DATABASE_URL, options="-c search_path=copy_target") as dst:
            db.upsert_sensors(dst, [SENSOR])
            # It already has the first reading, with its own value, and the fourth; it also has one the source lacks.
            kept = [ReadingRecord(SENSOR.id, T0, 5, 60.0, None), *readings(1, T0 + timedelta(minutes=15))]
            db.insert_readings(dst, kept + readings(1, T0 + timedelta(hours=3)))
            dst.commit()
            assert copy_readings(conn, dst) == (4, 4)
            assert copy_readings(conn, dst) == (0, 0)
            assert dst.execute("SELECT count(*), min(flow_vph) FROM readings").fetchone() == (7, 5)
            assert dst.execute("SELECT array_agg(id) FROM sensors").fetchone()[0] == [SENSOR.id]
    finally:
        conn.rollback()
        conn.execute("DROP SCHEMA copy_target CASCADE")
        conn.commit()


def test_archive_exports_finished_days_and_restores_them(conn, tmp_path):
    import gzip

    import psycopg

    from ingest import db
    from ingest.archive import export, restore

    other = SensorRecord("pems-717047", "I-10 Westbound: Alameda St", "I-10", "W", 34.03, -118.27, 4, "pems")
    synthetic = SensorRecord("syn-1", "Synthetic", "I-405", "N", 34.0, -118.4, 5, "synthetic")
    db.upsert_sensors(conn, [SENSOR, other, synthetic])
    day1 = datetime(2026, 6, 1, 23, 50, tzinfo=timezone.utc)  # three readings cross midnight UTC
    db.insert_readings(
        conn,
        readings(5, day1)
        + [ReadingRecord(other.id, day1, 900, None, 0.12), ReadingRecord("syn-1", day1, 1000, 60.0, None)]
        + readings(1, datetime(2026, 6, 3, 12, 0, tzinfo=timezone.utc)),  # a day that is not finished yet
    )
    conn.commit()
    now = datetime(2026, 6, 3, 13, 0, tzinfo=timezone.utc)

    assert export(conn, tmp_path, set(), now) == {date(2026, 6, 1): 3, date(2026, 6, 2): 3}
    assert sorted(p.name for p in tmp_path.iterdir()) == ["readings-2026-06-01.csv.gz", "readings-2026-06-02.csv.gz", "sensors.csv.gz"]
    lines = gzip.decompress((tmp_path / "readings-2026-06-01.csv.gz").read_bytes()).decode().splitlines()
    assert lines == [
        "sensor_id,observed_at,flow_vph,speed_mph,occupancy",
        "pems-717046,2026-06-01T23:50:00Z,1000,60,",
        "pems-717047,2026-06-01T23:50:00Z,900,,0.12",
        "pems-717046,2026-06-01T23:55:00Z,1001,60,",
    ]
    first = (tmp_path / "readings-2026-06-01.csv.gz").read_bytes()
    assert export(conn, tmp_path, {date(2026, 6, 1)}, now) == {date(2026, 6, 2): 3}
    assert (tmp_path / "readings-2026-06-01.csv.gz").read_bytes() == first

    conn.execute("DROP SCHEMA IF EXISTS copy_target CASCADE")
    conn.execute("CREATE SCHEMA copy_target")
    for table in ("sensors", "readings"):
        conn.execute(f"CREATE TABLE copy_target.{table} (LIKE public.{table} INCLUDING ALL)")
    conn.commit()
    try:
        with psycopg.connect(DATABASE_URL, options="-c search_path=copy_target") as dst:
            files = sorted(tmp_path.iterdir())
            # Without the station file, readings of unknown stations are skipped.
            db.upsert_sensors(dst, [SENSOR])
            dst.commit()
            assert restore(dst, [f for f in files if f.name != "sensors.csv.gz"], log=lambda _: None) == (6, 5)
            assert restore(dst, files, log=lambda _: None) == (6, 1)
            assert restore(dst, files, log=lambda _: None) == (6, 0)
            assert dst.execute("SELECT array_agg(id ORDER BY id) FROM sensors").fetchone()[0] == [SENSOR.id, other.id]
            rows = "SELECT sensor_id, observed_at, flow_vph, speed_mph, occupancy FROM readings {} ORDER BY 1, 2"
            exported = "WHERE observed_at < '2026-06-03' AND sensor_id <> 'syn-1'"
            assert dst.execute(rows.format("")).fetchall() == conn.execute(rows.format(exported)).fetchall()
    finally:
        conn.rollback()
        conn.execute("DROP SCHEMA copy_target CASCADE")
        conn.commit()


def test_schema_rejects_impossible_values(conn):
    import psycopg

    from ingest import db

    db.upsert_sensors(conn, [SENSOR])
    conn.commit()
    with pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO readings (sensor_id, observed_at, flow_vph, speed_mph) VALUES ('pems-717046', now(), 100, 500)"
        )
    conn.rollback()


class _BrokenSource:
    name = "synthetic"
    default_lookback_days = 1

    def sensors(self):
        return [SENSOR]

    def readings(self, start, end):
        raise ConnectionError("source returned HTTP 503")


def test_a_failed_download_is_recorded_as_a_failed_run(conn, monkeypatch):
    from ingest import main

    monkeypatch.setattr(main, "get_source", lambda name: _BrokenSource())
    args = main.parse_args(["--source", "synthetic", "--database-url", DATABASE_URL])
    with pytest.raises(ConnectionError):
        main.run_once(args)

    status, error, finished = conn.execute("SELECT status, error, finished_at FROM ingestion_runs").fetchone()
    assert (status, error) == ("failed", "source returned HTTP 503")
    assert finished is not None


def test_a_successful_run_stores_rows_and_reasons(conn, monkeypatch):
    from ingest import main

    class _Source(_BrokenSource):
        def readings(self, start, end):
            yield from readings(3, start=end - timedelta(hours=1))
            yield ReadingRecord("pems-717046", end, -5, 60.0, None)  # negative flow

    monkeypatch.setattr(main, "get_source", lambda name: _Source())
    assert main.run_once(main.parse_args(["--source", "synthetic", "--database-url", DATABASE_URL])) == 0

    row = conn.execute("SELECT status, rows_inserted, rows_rejected, rejected_reasons FROM ingestion_runs").fetchone()
    assert row == ("succeeded", 3, 1, {"negative_flow": 1})


def test_clearinghouse_day_is_stored_once_and_audited(conn, tmp_path):
    import gzip

    from ingest import db
    from ingest.clearinghouse import load_file

    db.upsert_sensors(conn, [SENSOR])
    conn.commit()
    path = tmp_path / "d07_text_station_5min_2026_11_30.txt.gz"
    with gzip.open(path, "wt") as f:
        f.write("11/30/2026 17:05:00,717046,7,405,N,ML,.5,50,100,452,.1109,59.0\n")
        f.write("11/30/2026 17:10:00,717046,7,405,N,ML,.5,50,0,452,.1109,59.0\n")
    assert load_file(path, [SENSOR], conn) == (1, {"imputed": 1})
    assert load_file(path, [SENSOR], conn)[0] == 0  # loading the same day again adds nothing
    assert conn.execute("SELECT count(*) FROM readings").fetchone()[0] == 1
    runs = conn.execute("SELECT status, rows_inserted FROM ingestion_runs ORDER BY id").fetchall()
    assert runs == [("succeeded", 1), ("succeeded", 0)]


def test_prune_keeps_only_what_each_retention_allows(conn):
    from ingest import db
    from ingest.prune import prune, retention_from_env

    db.upsert_sensors(conn, [SENSOR])
    now = datetime.now(timezone.utc)
    db.insert_readings(conn, readings(1, now - timedelta(days=100)) + readings(1, now - timedelta(days=1)))
    db.insert_estimates(conn, [ReadingRecord("pems-717046", now - timedelta(hours=30), 1000, 60.0, None)])
    conn.commit()
    keep = retention_from_env({"RETAIN_READINGS_DAYS": "90", "RETAIN_ESTIMATES_HOURS": "24"})
    assert keep == {"readings": (90, "days"), "estimates": (24, "hours")}
    assert prune(conn, keep) == {"readings": 1, "estimates": 1}
    assert conn.execute("SELECT count(*) FROM readings").fetchone()[0] == 1
    assert prune(conn, {}) == {}
