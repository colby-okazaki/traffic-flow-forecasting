"""Delete old rows so the database fits a small free plan.

    python -m ingest.prune              # retention from the environment; unset means keep everything
    RETAIN_READINGS_DAYS=60 RETAIN_PREDICTIONS_DAYS=2 RETAIN_ESTIMATES_HOURS=24 python -m ingest.prune

Measured readings are what the models learn from, so they are kept longest; forecasts are only
needed until they have been compared with what happened; Caltrans' estimates only fill in the map
for the recent past. Measured on District 7 (Dec 2026): ~47k readings a day at ~120 bytes each with
indexes (~6 MB), ~260k forecasts at ~185 bytes (~48 MB) and ~450k estimates at ~125 bytes (~55 MB).
Keeping 60 days / 2 days / 24 hours comes to about 500 MB, inside a 1 GB free plan.
"""

from __future__ import annotations

import os
import sys

import psycopg

RETENTION = {
    # table: (environment variable, time column, unit)
    "readings": ("RETAIN_READINGS_DAYS", "observed_at", "days"),
    "predictions": ("RETAIN_PREDICTIONS_DAYS", "target_time", "days"),
    "estimates": ("RETAIN_ESTIMATES_HOURS", "observed_at", "hours"),
    "ingestion_runs": ("RETAIN_RUNS_DAYS", "started_at", "days"),
}


def retention_from_env(env=os.environ) -> dict[str, tuple[int, str]]:
    out = {}
    for table, (var, _, unit) in RETENTION.items():
        if env.get(var):
            out[table] = (int(env[var]), unit)
    return out


def prune(conn: psycopg.Connection, keep: dict[str, tuple[int, str]]) -> dict[str, int]:
    """Delete rows older than each table's retention, relative to now. Returns rows deleted per table."""
    deleted = {}
    with conn.cursor() as cur:
        for table, (amount, unit) in keep.items():
            column = RETENTION[table][1]
            cur.execute(f"DELETE FROM {table} WHERE {column} < now() - make_interval({unit} => %s)", (amount,))
            deleted[table] = cur.rowcount
    conn.commit()
    return deleted


def main() -> int:
    url = os.environ.get("DATABASE_URL")
    if not url:
        print("DATABASE_URL is not set", file=sys.stderr)
        return 2
    keep = retention_from_env()
    with psycopg.connect(url) as conn:
        deleted = prune(conn, keep)
        size = conn.execute("SELECT pg_size_pretty(pg_database_size(current_database()))").fetchone()[0]
    print(f"pruned {deleted or 'nothing (no retention set)'}; database size {size}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
