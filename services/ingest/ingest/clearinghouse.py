"""Load past days from PeMS Clearinghouse "Station 5-Minute" files, to start with history.

    python -m ingest.clearinghouse ~/Downloads/d07_text_station_5min_2026_11_*.txt.gz
    python -m ingest.clearinghouse --dry-run d07_text_station_5min_2026_11_30.txt.gz

The live feed keeps only ~35 minutes, so anything older comes from the Clearinghouse
(https://pems.dot.ca.gov/?dnode=Clearinghouse, free account). Download District 7, type
"Station 5-Minute", one file per day, in the browser: the site does not allow scripted downloads.

Each file is comma-separated, one row per station and 5-minute interval, in Pacific time:

    0 timestamp (MM/DD/YYYY HH:MM:SS)   4 direction        8 % observed     12+ per-lane columns
    1 station                           5 lane type        9 total flow (vehicles in 5 min)
    2 district                          6 station length  10 average occupancy (0-1)
    3 freeway                           7 samples         11 average speed (mph)

The same rules as the live feed apply: tracked mainline stations only, at least 75% of lanes
observed, then the same validation. Rows already stored are left as they are, so files can be
loaded more than once. Each file is one run in the ingestion audit log.
"""

from __future__ import annotations

import argparse
import gzip
import os
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Iterator

from .records import ReadingRecord, SensorRecord
from .sources.pems import MIN_OBSERVED_PCT, PACIFIC, SOURCE, PemsFeed, station_id
from .validate import validate_readings

BATCH = 50_000


def _number(text: str) -> float | None:
    text = text.strip()
    return float(text) if text else None


def parse_time(text: str) -> datetime:
    """'11/30/2026 17:05:00' in Pacific time -> UTC (the first of a repeated hour when clocks go back)."""
    return datetime.strptime(text.strip(), "%m/%d/%Y %H:%M:%S").replace(tzinfo=PACIFIC).astimezone(timezone.utc)


def readings_from_lines(lines: Iterable[str], tracked: set[str]) -> Iterator[ReadingRecord | str]:
    """Readings for tracked, measured mainline stations; for every other row, the reason it was skipped."""
    for line in lines:
        fields = line.rstrip("\n").split(",")
        if len(fields) < 12:
            if line.strip():
                yield "malformed"
            continue
        sensor = station_id(fields[1].strip())
        if sensor not in tracked or fields[5].strip() != "ML":
            continue  # not a station we track: no reason to count
        try:
            observed = _number(fields[8]) or 0.0
            flow = _number(fields[9])
            when = parse_time(fields[0])
            occupancy = _number(fields[10])
            speed = _number(fields[11])
        except ValueError:
            yield "malformed"
            continue
        if observed < MIN_OBSERVED_PCT:
            yield "imputed"
        elif flow is None:
            yield "missing_flow"
        else:
            yield ReadingRecord(sensor, when, flow * 12, speed, occupancy)


def open_text(path: Path):
    return gzip.open(path, "rt") if path.suffix == ".gz" else path.open()


def load_file(path: Path, sensors: list[SensorRecord], conn=None) -> tuple[int, Counter[str]]:
    """Store one file's readings in batches. Returns how many were inserted and why rows were skipped."""
    tracked = {s.id for s in sensors}
    lanes = {s.id: s.lanes for s in sensors}
    reasons: Counter[str] = Counter()
    inserted = 0
    run_id = None
    if conn is not None:
        from . import db

        run_id = db.start_run(conn, SOURCE)
    try:
        batch: list[ReadingRecord] = []

        def flush() -> None:
            nonlocal inserted
            report = validate_readings(batch, known_sensors=tracked, lanes=lanes)
            reasons.update(dict(report.rejected))
            if conn is not None and report.valid:
                inserted += db.insert_readings(conn, report.valid)
                conn.commit()
            elif conn is None:
                inserted += len(report.valid)
            batch.clear()

        with open_text(path) as f:
            for item in readings_from_lines(f, tracked):
                if isinstance(item, str):
                    reasons[item] += 1
                    continue
                batch.append(item)
                if len(batch) >= BATCH:
                    flush()
        if batch:
            flush()
    except Exception as exc:
        if conn is not None:
            conn.rollback()
            db.finish_run(conn, run_id, status="failed", reasons=dict(reasons), error=str(exc))
        raise
    if conn is not None:
        db.finish_run(conn, run_id, status="succeeded", inserted=inserted, reasons=dict(reasons))
    return inserted, reasons


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Load PeMS Clearinghouse Station 5-Minute files (District 7)")
    p.add_argument("files", nargs="+", type=Path)
    p.add_argument("--dry-run", action="store_true", help="count what would be stored, without a database")
    p.add_argument("--database-url", default=os.environ.get("DATABASE_URL"))
    args = p.parse_args(argv)

    sensors = PemsFeed().sensors()
    conn = None
    if not args.dry_run:
        if not args.database_url:
            print("DATABASE_URL is not set", file=sys.stderr)
            return 2
        import psycopg

        from . import db

        conn = psycopg.connect(args.database_url)
        db.upsert_sensors(conn, sensors)
        conn.commit()
    for path in sorted(args.files):
        inserted, reasons = load_file(path, sensors, conn)
        verb = "would store" if conn is None else "inserted"
        print(f"[{SOURCE}] {path.name}: {verb} {inserted}, skipped {sum(reasons.values())} {dict(reasons) or ''}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
