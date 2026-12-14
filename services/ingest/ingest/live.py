"""Live ingestion: store every 5-minute file Caltrans PeMS publishes for Los Angeles freeways.

    python -m ingest.live                          # poll every minute
    python -m ingest.live --raw-dir data/raw/pems  # also keep each file as downloaded
    python -m ingest.live --load-dir data/raw/pems --once   # load saved files, then exit
    python -m ingest.live --dry-run --once         # print what would be stored
    python -m ingest.live --once --readings-only   # what models learn from, without the map's estimates
    python -m ingest.live --poll 15m --run-for 345m --readings-only   # collect for hours, then exit

The feed keeps only the last ~35 minutes of files. Older days have to be downloaded by hand from the
PeMS Clearinghouse (see ingest.clearinghouse). Each poll downloads every published file not yet stored,
so an outage shorter than ~35 minutes loses nothing. Each file is one run in the ingestion audit log.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .main import parse_duration
from .records import SensorRecord
from .sources.pems import SOURCE, FeedError, PemsFeed, file_interval, parse_five_minute, to_estimates, to_readings
from .validate import validate_readings

SENSOR_REFRESH = timedelta(hours=24)
# How often old estimates are dropped and estimated free-flow speeds recomputed.
ESTIMATE_REFRESH = timedelta(hours=1)
# With polls at least this far apart the database connection is closed in between, so that a hosted
# database can suspend. After a failed poll the next one also comes no later than this.
LONG_WAIT = timedelta(minutes=5)


def parse_duration_seconds(text: str) -> timedelta:
    if text.endswith("s") and text[:-1].isdigit():
        return timedelta(seconds=int(text[:-1]))
    return parse_duration(text)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Store Caltrans PeMS District 7 (Los Angeles) readings as they are published")
    p.add_argument("--poll", type=parse_duration_seconds, default=timedelta(seconds=60), help="poll interval, e.g. 60s")
    p.add_argument("--raw-dir", type=Path, default=os.environ.get("RAW_DIR"), help="keep a copy of every downloaded file here")
    p.add_argument("--load-dir", type=Path, help="load saved 5minagg_*.txt files from this directory before polling")
    p.add_argument("--once", action="store_true", help="exit after loading saved files and one poll")
    p.add_argument("--run-for", type=parse_duration_seconds, help="exit after polling for this long, e.g. 345m (default: never)")
    p.add_argument("--readings-only", action="store_true", help="do not store Caltrans' estimates, which only fill in the map")
    p.add_argument("--dry-run", action="store_true", help="print readings instead of writing them")
    p.add_argument("--database-url", default=os.environ.get("DATABASE_URL"))
    return p.parse_args(argv)


class LiveIngester:
    def __init__(
        self, feed: PemsFeed, conn=None, raw_dir: Path | None = None, estimate_hours: int = 28 * 24, readings_only: bool = False
    ) -> None:
        self.feed = feed
        self.conn = conn
        self.raw_dir = raw_dir
        self.sensors: list[SensorRecord] = []
        self.sensors_loaded_at: datetime | None = None
        self.stored: set[str] = set()  # file names already handled this session
        self.stored_through: datetime | None = None  # newest interval already in the database
        self.estimates_refreshed_at: datetime | None = None
        # How long Caltrans' estimates are kept; a small free database keeps only the last day.
        self.estimate_hours = estimate_hours
        # Estimates are about ten times as many rows as readings, and models never use them.
        self.readings_only = readings_only

    def refresh_sensors(self, now: datetime) -> None:
        self.sensors = self.feed.sensors()
        print(f"[{SOURCE}] tracking {len(self.sensors)} stations", flush=True)
        if self.conn is not None:
            from . import db

            db.upsert_sensors(self.conn, self.sensors)
            self.conn.commit()
            self.stored_through = db.latest_reading_time(self.conn, SOURCE)
        self.sensors_loaded_at = now  # last, so that a database error above is retried on the next poll

    def _ensure_sensors(self, now: datetime) -> None:
        if self.sensors_loaded_at is None or now - self.sensors_loaded_at >= SENSOR_REFRESH:
            self.refresh_sensors(now)

    def pending(self, names: list[str], newer_only: bool = True) -> list[str]:
        """Files not handled yet (and, by default, newer than what the database already holds)."""
        out = []
        for name in names:
            start = file_interval(name)
            if name in self.stored or start is None:
                continue
            if newer_only and self.stored_through is not None and start <= self.stored_through:
                continue
            out.append(name)
        return out

    def poll_once(self, now: datetime) -> int:
        """Download and store every new published file. Returns how many files were stored."""
        self._ensure_sensors(now)
        new = self.pending(self.feed.list_files())
        for name in new:
            text = self.feed.fetch_text(name)
            self.save_raw(name, text)
            self.store(name, text)
        if new:
            self.refresh_estimates(now)
        # Only names still published can come up again; the feed keeps ~35 minutes of them.
        self.stored = {n for n in self.stored if (file_interval(n) or now) > now - timedelta(hours=2)}
        return len(new)

    def refresh_estimates(self, now: datetime, force: bool = False) -> None:
        if self.conn is None or self.readings_only:
            return
        if not force and self.estimates_refreshed_at is not None and now - self.estimates_refreshed_at < ESTIMATE_REFRESH:
            return
        from . import db

        db.refresh_estimates(self.conn, SOURCE, keep_hours=self.estimate_hours)
        self.conn.commit()
        self.estimates_refreshed_at = now

    def save_raw(self, name: str, text: str) -> None:
        """Keep the file as downloaded. A copy that cannot be written is reported, but the readings are still stored."""
        if self.raw_dir is None:
            return
        try:
            self.raw_dir.mkdir(parents=True, exist_ok=True)
            (self.raw_dir / name).write_text(text)
        except OSError as exc:
            print(f"[{SOURCE}] could not keep a copy of {name}: {exc}", file=sys.stderr, flush=True)

    def load_dir(self, directory: Path, now: datetime) -> int:
        """Store saved files (for example from --raw-dir). Rows already stored are left as they are."""
        self._ensure_sensors(now)
        names = self.pending(sorted(p.name for p in directory.glob("5minagg_*.txt")), newer_only=False)
        for name in names:
            try:
                self.store(name, (directory / name).read_text())
            except FeedError as exc:
                print(f"[{SOURCE}] skipping {name}: {exc}", file=sys.stderr, flush=True)
        if names:
            self.refresh_estimates(now, force=True)
        return len(names)

    def store(self, name: str, text: str) -> None:
        tracked = {s.id for s in self.sensors}
        file = parse_five_minute(text)
        readings, skipped = to_readings(file, tracked)
        estimates = [] if self.readings_only else to_estimates(file, tracked)
        report = validate_readings(readings, known_sensors=tracked, lanes={s.id: s.lanes for s in self.sensors})
        reasons = dict(skipped + report.rejected)
        rejected = sum(reasons.values())
        label = name.removeprefix("5minagg_").removesuffix(".txt")
        if self.conn is None:
            for r in report.valid[:10]:
                print(f"  {r.sensor_id:13} {r.observed_at:%H:%M}Z flow={r.flow_vph:>6.0f} speed={r.speed_mph} occ={r.occupancy}")
            print(f"[{SOURCE}] {label}: {len(report.valid)} readings, {rejected} skipped {reasons or ''}, {len(estimates)} estimates", flush=True)
            self.stored.add(name)
            return

        from . import db

        run_id = db.start_run(self.conn, SOURCE)
        try:
            inserted = db.insert_readings(self.conn, report.valid) if report.valid else 0
            estimated = db.insert_estimates(self.conn, estimates) if estimates else 0
            self.conn.commit()
        except Exception as exc:
            self.conn.rollback()
            db.finish_run(self.conn, run_id, status="failed", reasons=reasons, error=str(exc))
            raise
        db.finish_run(self.conn, run_id, status="succeeded", inserted=inserted, reasons=reasons)
        self.stored.add(name)
        print(f"[{SOURCE}] {label}: inserted {inserted}, skipped {rejected} {reasons or ''}, estimates {estimated}", flush=True)


def run(args: argparse.Namespace) -> int:
    conn = None
    if not args.dry_run:
        if not args.database_url:
            print("DATABASE_URL is not set", file=sys.stderr)
            return 2
        import psycopg

        conn = psycopg.connect(args.database_url)

    estimate_hours = int(os.environ.get("RETAIN_ESTIMATES_HOURS") or 28 * 24)
    ingester = LiveIngester(PemsFeed(), conn, args.raw_dir, estimate_hours, args.readings_only)
    if args.load_dir:
        loaded = ingester.load_dir(args.load_dir, datetime.now(timezone.utc))
        print(f"[{SOURCE}] loaded {loaded} saved files from {args.load_dir}", flush=True)
    print(f"[{SOURCE}] polling every {args.poll.total_seconds():.0f}s", flush=True)
    deadline = None if args.run_for is None else time.monotonic() + args.run_for.total_seconds()
    while True:
        wait = args.poll
        try:
            if conn is not None and conn.closed:
                conn = ingester.conn = psycopg.connect(args.database_url)
            ingester.poll_once(datetime.now(timezone.utc))
            failed = False
        except Exception as exc:  # noqa: BLE001 - keep polling through feed or database hiccups
            print(f"[{SOURCE}] poll failed: {exc}", file=sys.stderr, flush=True)
            failed = True
            wait = min(args.poll, LONG_WAIT)
        if conn is not None and (failed or args.poll >= LONG_WAIT):
            conn.close()  # the next poll opens a new one
        if args.once or (deadline is not None and time.monotonic() + wait.total_seconds() > deadline):
            return 1 if failed else 0  # so a scheduled job shows up as failed
        time.sleep(wait.total_seconds())


def main() -> None:
    sys.exit(run(parse_args()))


if __name__ == "__main__":
    main()
