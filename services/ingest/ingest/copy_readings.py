"""Copy readings that one database has and another is missing, for example to train locally on collected history.

    python -m ingest.copy_readings --from $READINGS_DATABASE_URL --to $DATABASE_URL

Works in either direction and can be run again at any time. Both sides are first compared by how many
readings they hold for each 5-minute interval, and only intervals with rows missing are sent, so a
repeat run transfers little. Nothing is deleted or overwritten. Only live PeMS stations are copied,
never synthetic data.
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime

from .sources.pems import SOURCE

SENSORS = "id, name, road, direction, latitude, longitude, lanes, source, postmile"
READINGS = "sensor_id, observed_at, flow_vph, speed_mph, occupancy"


def intervals(conn, source: str) -> dict[datetime, int]:
    """How many readings are stored for each interval."""
    rows = conn.execute(
        "SELECT r.observed_at, count(*) FROM readings r JOIN sensors s ON s.id = r.sensor_id WHERE s.source = %s GROUP BY 1",
        (source,),
    )
    return dict(rows.fetchall())


def copy_missing(src, dst, table: str, columns: str, query: str, params: tuple) -> int:
    """Stream a query's rows from src into dst's table, skipping rows dst already has."""
    tmp = f"incoming_{table}"
    with src.cursor() as scur, dst.cursor() as dcur:
        dcur.execute(f"CREATE TEMP TABLE {tmp} ON COMMIT DROP AS SELECT {columns} FROM {table} WITH NO DATA")
        with scur.copy(f"COPY ({query}) TO STDOUT", params) as out, dcur.copy(f"COPY {tmp} ({columns}) FROM STDIN") as into:
            for block in out:
                into.write(block)
        dcur.execute(f"INSERT INTO {table} ({columns}) SELECT {columns} FROM {tmp} ON CONFLICT DO NOTHING")
        return dcur.rowcount


def copy_readings(src, dst, source: str = SOURCE) -> tuple[int, int]:
    """Returns how many intervals were incomplete on dst, and how many readings were added to it."""
    have = intervals(dst, source)
    missing = [t for t, n in intervals(src, source).items() if n > have.get(t, 0)]
    added = 0
    if missing:
        copy_missing(src, dst, "sensors", SENSORS, f"SELECT {SENSORS} FROM sensors WHERE source = %s", (source,))
        added = copy_missing(
            src,
            dst,
            "readings",
            READINGS,
            f"SELECT {READINGS} FROM readings WHERE observed_at = ANY(%s) AND sensor_id IN (SELECT id FROM sensors WHERE source = %s)",
            (missing, source),
        )
    dst.commit()
    return len(missing), added


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Copy readings that one database has and another is missing")
    p.add_argument("--from", dest="src", default=os.environ.get("READINGS_DATABASE_URL"), help="default: READINGS_DATABASE_URL")
    p.add_argument("--to", dest="dst", default=os.environ.get("DATABASE_URL"), help="default: DATABASE_URL")
    args = p.parse_args(argv)
    if not args.src or not args.dst:
        print("set both --from (or READINGS_DATABASE_URL) and --to (or DATABASE_URL)", file=sys.stderr)
        return 2

    import psycopg

    with psycopg.connect(args.src) as src, psycopg.connect(args.dst) as dst:
        missing, added = copy_readings(src, dst)
    print(f"added {added} readings from {missing} incomplete 5-minute intervals", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
