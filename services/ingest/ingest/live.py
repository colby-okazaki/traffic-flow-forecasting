"""Live ingestion: poll the Minnesota DOT feed and store 5-minute readings as they complete.

Run with:  python -m ingest.live [--poll 20s] [--dry-run]

Each 30-second snapshot is added to an in-memory 5-minute bucket. When the feed moves
past the end of a bucket, the bucket is rolled up into one reading per station,
validated and written. Intervals with too few samples (for example right after a
restart, or during a feed outage) are dropped rather than stored as misleading values.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from statistics import fmean

from .main import parse_duration
from .records import ReadingRecord, SensorRecord
from .sources.mndot import MnDotFeed, Snapshot, StationSample
from .validate import validate_readings

BUCKET = timedelta(minutes=5)
SENSOR_REFRESH = timedelta(hours=24)


def bucket_start(t: datetime) -> datetime:
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    return epoch + ((t - epoch) // BUCKET) * BUCKET


@dataclass
class _Bucket:
    snapshots: int = 0
    samples: dict[str, list[StationSample]] = field(default_factory=lambda: defaultdict(list))


class FiveMinuteAggregator:
    """Rolls 30-second station samples up into 5-minute readings.

    `min_coverage` is the share of a bucket's expected samples a station needs
    for its reading to be kept.
    """

    def __init__(self, sensors: list[SensorRecord], period: timedelta = timedelta(seconds=30), min_coverage: float = 0.5):
        self.lanes = {s.id.removeprefix("mndot-"): s.lanes for s in sensors}
        self.expected = BUCKET // period
        self.min_coverage = min_coverage
        self._buckets: dict[datetime, _Bucket] = {}
        self._seen: set[datetime] = set()
        self.dropped_incomplete = 0

    def add(self, snap: Snapshot) -> bool:
        """Add a snapshot. Returns False if it was already seen (the file had not changed)."""
        if snap.ends_at in self._seen:
            return False
        self._seen.add(snap.ends_at)
        bucket = self._buckets.setdefault(bucket_start(snap.starts_at), _Bucket())
        bucket.snapshots += 1
        for station_id, sample in snap.samples.items():
            if station_id in self.lanes and sample.flow_per_lane_vph is not None:
                bucket.samples[station_id].append(sample)
        return True

    def pop_completed(self, now: datetime) -> list[ReadingRecord]:
        """Return readings for every bucket that ended at or before `now`."""
        out: list[ReadingRecord] = []
        for start in sorted(b for b in self._buckets if b + BUCKET <= now):
            bucket = self._buckets.pop(start)
            for station_id, samples in bucket.samples.items():
                if len(samples) < self.min_coverage * self.expected:
                    self.dropped_incomplete += 1
                    continue
                out.append(self._roll_up(station_id, start, samples))
        self._seen = {t for t in self._seen if t > now - 2 * BUCKET}
        return out

    def _roll_up(self, station_id: str, start: datetime, samples: list[StationSample]) -> ReadingRecord:
        flows = [s.flow_per_lane_vph for s in samples if s.flow_per_lane_vph is not None]
        lanes = self.lanes.get(station_id) or 1
        # Station flow is published per lane; store the total across lanes like other sources.
        flow_total = fmean(flows) * lanes
        speeds = [(s.speed_mph, s.flow_per_lane_vph or 0) for s in samples if s.speed_mph is not None]
        weight = sum(w for _, w in speeds)
        if not speeds:
            speed = None
        elif weight > 0:
            speed = sum(v * w for v, w in speeds) / weight  # flow-weighted, so empty lanes don't skew it
        else:
            speed = fmean(v for v, _ in speeds)
        occs = [s.occupancy_pct for s in samples if s.occupancy_pct is not None]
        return ReadingRecord(
            sensor_id=f"mndot-{station_id}",
            observed_at=start,
            flow_vph=round(flow_total, 1),
            speed_mph=round(speed, 1) if speed is not None else None,
            occupancy=round(fmean(occs) / 100, 4) if occs else None,
        )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Poll the Minnesota DOT live feed into the forecasting database")
    p.add_argument("--poll", type=parse_duration_seconds, default=timedelta(seconds=20), help="poll interval, e.g. 20s")
    p.add_argument("--dry-run", action="store_true", help="print readings instead of writing them")
    p.add_argument("--database-url", default=os.environ.get("DATABASE_URL"))
    return p.parse_args(argv)


def parse_duration_seconds(text: str) -> timedelta:
    if text.endswith("s") and text[:-1].isdigit():
        return timedelta(seconds=int(text[:-1]))
    return parse_duration(text)


class LiveIngester:
    def __init__(self, feed: MnDotFeed, conn=None) -> None:
        self.feed = feed
        self.conn = conn
        self.sensors: list[SensorRecord] = []
        self.sensors_loaded_at: datetime | None = None
        self.aggregator: FiveMinuteAggregator | None = None

    def refresh_sensors(self, now: datetime) -> None:
        self.sensors = self.feed.sensors()
        self.sensors_loaded_at = now
        if self.aggregator is None:
            self.aggregator = FiveMinuteAggregator(self.sensors)
        else:
            self.aggregator.lanes = {s.id.removeprefix("mndot-"): s.lanes for s in self.sensors}
        print(f"[mndot] tracking {len(self.sensors)} stations", flush=True)
        if self.conn is not None:
            from . import db

            db.upsert_sensors(self.conn, self.sensors)
            self.conn.commit()

    def poll_once(self, now: datetime) -> list[ReadingRecord]:
        if self.sensors_loaded_at is None or now - self.sensors_loaded_at >= SENSOR_REFRESH:
            self.refresh_sensors(now)
        assert self.aggregator is not None
        snap = self.feed.snapshot()
        self.aggregator.add(snap)
        completed = self.aggregator.pop_completed(snap.ends_at)
        # Record a run even when every station was dropped, so an outage shows up in the audit log.
        if completed or self.aggregator.dropped_incomplete:
            self.store(completed)
        return completed

    def store(self, readings: list[ReadingRecord]) -> None:
        report = validate_readings(
            readings, known_sensors={s.id for s in self.sensors}, lanes={s.id: s.lanes for s in self.sensors}
        )
        reasons = dict(report.rejected)
        if self.aggregator and self.aggregator.dropped_incomplete:
            reasons["incomplete_interval"] = self.aggregator.dropped_incomplete
            self.aggregator.dropped_incomplete = 0
        rejected = sum(reasons.values())
        label = f"{readings[0].observed_at:%H:%M}Z" if readings else "interval"
        if self.conn is None:
            for r in report.valid:
                print(f"  {r.sensor_id:12} {r.observed_at:%H:%M}Z flow={r.flow_vph:>7} speed={r.speed_mph} occ={r.occupancy}")
            print(f"[mndot] {label}: {len(report.valid)} readings, {rejected} rejected {reasons or ''}", flush=True)
            return

        from . import db

        run_id = db.start_run(self.conn, "mndot")
        try:
            inserted = db.insert_readings(self.conn, report.valid) if report.valid else 0
            self.conn.commit()
        except Exception as exc:
            self.conn.rollback()
            db.finish_run(self.conn, run_id, status="failed", reasons=reasons, error=str(exc))
            raise
        db.finish_run(self.conn, run_id, status="succeeded", inserted=inserted, reasons=reasons)
        print(f"[mndot] {label}: inserted {inserted}, rejected {rejected} {reasons or ''}", flush=True)


def run(args: argparse.Namespace) -> int:
    conn = None
    if not args.dry_run:
        if not args.database_url:
            print("DATABASE_URL is not set", file=sys.stderr)
            return 2
        import psycopg

        conn = psycopg.connect(args.database_url)

    ingester = LiveIngester(MnDotFeed(), conn)
    print(f"[mndot] polling every {args.poll.total_seconds():.0f}s", flush=True)
    while True:
        try:
            ingester.poll_once(datetime.now(timezone.utc))
        except Exception as exc:  # noqa: BLE001 - keep polling through feed or database hiccups
            print(f"[mndot] poll failed: {exc}", file=sys.stderr, flush=True)
            if conn is not None:
                if conn.closed:
                    import psycopg

                    conn = ingester.conn = psycopg.connect(args.database_url)
                else:
                    conn.rollback()  # clear any aborted transaction before the next poll
        time.sleep(args.poll.total_seconds())


def main() -> None:
    sys.exit(run(parse_args()))


if __name__ == "__main__":
    main()
