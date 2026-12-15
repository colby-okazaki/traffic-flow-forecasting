import gzip
from datetime import date, datetime, timezone

from ingest.archive import day_file, days_to_export, file_day, write_gzip


def test_file_names_round_trip():
    assert day_file(date(2026, 12, 8)) == "readings-2026-12-08.csv.gz"
    assert file_day("readings-2026-12-08.csv.gz") == date(2026, 12, 8)
    assert file_day("archive/readings-2026-12-08.csv.gz") == date(2026, 12, 8)
    for other in ("sensors.csv.gz", "readings-2026-12-08.csv", "readings-2026-12-08.csv.gz.part", "notes.txt"):
        assert file_day(other) is None


def test_only_finished_days_are_exported():
    first = date(2026, 12, 7)
    # Dec 14 ended at midnight UTC; two hours later it counts as finished.
    assert days_to_export(first, datetime(2026, 12, 15, 1, 59, tzinfo=timezone.utc), set())[-1] == date(2026, 12, 13)
    assert days_to_export(first, datetime(2026, 12, 15, 2, 0, tzinfo=timezone.utc), set())[-1] == date(2026, 12, 14)
    # Times in other zones are compared in UTC.
    late_in_la = datetime.fromisoformat("2026-12-14T18:30:00-08:00")  # 02:30 UTC on Dec 15
    assert days_to_export(first, late_in_la, set())[-1] == date(2026, 12, 14)


def test_archived_days_are_skipped():
    now = datetime(2026, 12, 12, 9, 30, tzinfo=timezone.utc)
    archived = {date(2026, 12, 7), date(2026, 12, 9)}
    assert days_to_export(date(2026, 12, 7), now, archived) == [date(2026, 12, 8), date(2026, 12, 10), date(2026, 12, 11)]
    assert days_to_export(date(2026, 12, 12), now, set()) == []


def test_gzip_files_are_reproducible(tmp_path):
    rows = [b"sensor_id,observed_at\n", b"pems-1,2026-12-08T00:00:00Z\n"]
    write_gzip(tmp_path / "a.csv.gz", iter(rows))
    write_gzip(tmp_path / "b.csv.gz", iter(rows))
    assert (tmp_path / "a.csv.gz").read_bytes() == (tmp_path / "b.csv.gz").read_bytes()
    assert gzip.decompress((tmp_path / "a.csv.gz").read_bytes()) == b"".join(rows)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["a.csv.gz", "b.csv.gz"]  # no .part left behind
