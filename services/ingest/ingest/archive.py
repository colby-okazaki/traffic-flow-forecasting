"""Save each day of readings to a compressed file, and load such files back into a database.

    python -m ingest.archive export --out archive/ [--existing names.txt]   # from READINGS_DATABASE_URL
    python -m ingest.archive restore archive/*.csv.gz                         # into DATABASE_URL

The hosted database keeps only the most recent weeks, so a daily job (.github/workflows/archive-readings.yml)
exports every finished UTC day that is not archived yet and keeps the files as release downloads. Each
day is one gzip CSV, readings-YYYY-MM-DD.csv.gz, with one row per station and 5-minute interval, sorted
by time. Times are UTC. sensors.csv.gz holds the stations the readings refer to. The same input always
gives the same bytes.

Restoring adds rows the database is missing and never changes ones it has, so it can be repeated. It
loads station files first, and skips readings of stations the database does not know. Only live PeMS
stations are exported, never synthetic data.
"""

from __future__ import annotations

import argparse
import gzip
import os
import re
import sys
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from .copy_readings import SENSORS
from .sources.pems import SOURCE

COLUMNS = "sensor_id, observed_at, flow_vph, speed_mph, occupancy"
# The feed publishes each interval a few minutes after it ends; this leaves a wide margin.
SETTLE = timedelta(hours=2)
SENSORS_FILE = "sensors.csv.gz"
DAY_FILE = re.compile(r"^readings-(\d{4}-\d{2}-\d{2})\.csv\.gz$")


def day_file(day: date) -> str:
    return f"readings-{day.isoformat()}.csv.gz"


def file_day(name: str) -> date | None:
    m = DAY_FILE.match(Path(name).name)
    return date.fromisoformat(m.group(1)) if m else None


def days_to_export(first: date, now: datetime, archived: set[date], settle: timedelta = SETTLE) -> list[date]:
    """Days from `first` that have ended at least `settle` ago and are not archived yet."""
    last = (now - settle).astimezone(timezone.utc).date() - timedelta(days=1)
    return [first + timedelta(days=i) for i in range((last - first).days + 1) if first + timedelta(days=i) not in archived]


def write_gzip(path: Path, blocks) -> None:
    """Write the blocks gzip-compressed, with no timestamp or name inside, so equal data gives equal files.
    The file appears only once complete."""
    part = path.with_name(path.name + ".part")
    with open(part, "wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        for block in blocks:
            gz.write(block)
    part.replace(path)


def copy_out(conn, query: str, params: tuple = ()):
    with conn.cursor() as cur, cur.copy(f"COPY ({query}) TO STDOUT WITH (FORMAT csv, HEADER)", params) as out:
        yield from out


def export_day(conn, day: date, out: Path, source: str = SOURCE) -> int:
    """Write one UTC day of readings to out/readings-YYYY-MM-DD.csv.gz. Returns the row count; an empty day
    writes no file."""
    start = datetime.combine(day, time(), timezone.utc)
    window = (source, start, start + timedelta(days=1))
    where = "s.source = %s AND r.observed_at >= %s AND r.observed_at < %s"
    frm = "readings r JOIN sensors s ON s.id = r.sensor_id"
    (rows,) = conn.execute(f"SELECT count(*) FROM {frm} WHERE {where}", window).fetchone()
    if rows:
        query = (
            "SELECT r.sensor_id, to_char(r.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS observed_at,"
            f" r.flow_vph, r.speed_mph, r.occupancy FROM {frm} WHERE {where} ORDER BY r.observed_at, r.sensor_id"
        )
        write_gzip(out / day_file(day), copy_out(conn, query, window))
    return rows


def export(conn, out: Path, archived: set[date], now: datetime | None = None, source: str = SOURCE) -> dict[date, int]:
    """Export every finished day not yet archived, and the stations. Returns rows written per day."""
    out.mkdir(parents=True, exist_ok=True)
    (first,) = conn.execute(
        "SELECT min(r.observed_at) FROM readings r JOIN sensors s ON s.id = r.sensor_id WHERE s.source = %s", (source,)
    ).fetchone()
    if first is None:
        return {}
    days = days_to_export(first.astimezone(timezone.utc).date(), now or datetime.now(timezone.utc), archived)
    written = {d: n for d in days if (n := export_day(conn, d, out, source))}
    if written:
        write_gzip(out / SENSORS_FILE, copy_out(conn, f"SELECT {SENSORS} FROM sensors WHERE source = %s ORDER BY id", (source,)))
    return written


def load(conn, path: Path, table: str, columns: str, keep: str = "") -> tuple[int, int]:
    """Add a gzip CSV's rows to table, skipping rows it already has. Returns (rows in file, rows added)."""
    with conn.cursor() as cur:
        cur.execute(f"CREATE TEMP TABLE incoming ON COMMIT DROP AS SELECT {columns} FROM {table} WITH NO DATA")
        with gzip.open(path, "rb") as f, cur.copy(f"COPY incoming ({columns}) FROM STDIN WITH (FORMAT csv, HEADER)") as into:
            while block := f.read(1 << 20):
                into.write(block)
        (total,) = cur.execute("SELECT count(*) FROM incoming").fetchone()
        cur.execute(f"INSERT INTO {table} ({columns}) SELECT {columns} FROM incoming {keep} ON CONFLICT DO NOTHING")
        added = cur.rowcount
    conn.commit()
    return total, added


def restore(conn, paths: list[Path], log=print) -> tuple[int, int]:
    """Load station files, then day files. Returns (readings in the files, readings added)."""
    total = added = 0
    for path in sorted(paths, key=lambda p: (p.name != SENSORS_FILE, p.name)):
        if path.name == SENSORS_FILE:
            n, new = load(conn, path, "sensors", SENSORS)
            log(f"{path.name}: {new} of {n} stations added")
        elif file_day(path.name):
            n, new = load(conn, path, "readings", COLUMNS, "WHERE sensor_id IN (SELECT id FROM sensors)")
            total, added = total + n, added + new
            log(f"{path.name}: {new} of {n} readings added")
        else:
            log(f"{path.name}: skipped, not an archive file")
    return total, added


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Archive readings to daily files, or load them back")
    sub = p.add_subparsers(dest="command", required=True)
    e = sub.add_parser("export", help="write finished days that are not archived yet")
    e.add_argument("--from", dest="db", default=os.environ.get("READINGS_DATABASE_URL"), help="default: READINGS_DATABASE_URL")
    e.add_argument("--out", type=Path, required=True, help="folder for the files")
    e.add_argument("--existing", type=Path, help="file listing archive file names already saved, one per line")
    r = sub.add_parser("restore", help="add the readings in archive files to a database")
    r.add_argument("--to", dest="db", default=os.environ.get("DATABASE_URL"), help="default: DATABASE_URL")
    r.add_argument("files", nargs="+", type=Path)
    args = p.parse_args(argv)
    if not args.db:
        print("no database given (--from or READINGS_DATABASE_URL to export, --to or DATABASE_URL to restore)", file=sys.stderr)
        return 2

    import psycopg

    with psycopg.connect(args.db) as conn:
        if args.command == "export":
            names = args.existing.read_text().split() if args.existing else []
            archived = {d for d in map(file_day, names) if d}
            written = export(conn, args.out, archived)
            for day, rows in written.items():
                print(f"{day_file(day)}: {rows} readings", flush=True)
            print(f"exported {sum(written.values())} readings from {len(written)} new day files", flush=True)
        else:
            total, added = restore(conn, args.files, log=lambda line: print(line, flush=True))
            if added < total:
                print(f"{total - added} readings were already stored or belong to unknown stations", flush=True)
            print(f"added {added} of {total} readings", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
