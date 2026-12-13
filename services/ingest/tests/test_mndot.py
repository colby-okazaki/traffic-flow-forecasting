import gzip
from datetime import datetime, timedelta, timezone

import pytest

from ingest.live import FiveMinuteAggregator, LiveIngester, bucket_start
from ingest.sources.mndot import FeedError, MnDotFeed, parse_samples, parse_stations, parse_timestamp

CONFIG = b"""<?xml version='1.0' encoding='UTF-8'?>
<tms_config time_stamp='Sat Nov 28 20:00:04 CST 2026'>
<corridor route='I-94' dir='EB'>
  <r_node name='rnd_1' station_id='S779' label='Kittson St' lon='-93.08035' lat='44.9535' lanes='5'>
    <detector name='1' lane='1'/>
  </r_node>
  <r_node name='rnd_2' station_id='S999' label='Elsewhere' lon='-93.1' lat='44.9' lanes='3'/>
</corridor>
<corridor route='I-35W' dir='SB'>
  <r_node name='rnd_3' station_id='S14' label='Diamond Lake Rd' lon='-93.27509' lat='44.90227' lanes='5'/>
</corridor>
</tms_config>"""


def samples_xml(stamp: str, rows: str) -> bytes:
    return gzip.compress(
        f"<?xml version='1.0'?><traffic_sample time_stamp='{stamp}' period='30'>{rows}</traffic_sample>".encode()
    )


def snapshot_at(t: datetime, flow: int = 300, speed: str = "60", station: str = "S779"):
    """A parsed snapshot whose 30-second period ends at UTC time `t`."""
    local = t - timedelta(hours=6)
    stamp = local.strftime("%a %b %d %H:%M:%S CST %Y")
    return parse_samples(samples_xml(stamp, f"<sample sensor='{station}' flow='{flow}' speed='{speed}' occ='5.0'/>"))


def test_parse_timestamp_handles_standard_and_daylight_time():
    assert parse_timestamp("Sun Nov 29 02:08:00 CST 2026") == datetime(2026, 11, 29, 8, 8, tzinfo=timezone.utc)
    assert parse_timestamp("Wed Jul 01 17:00:30 CDT 2026") == datetime(2026, 7, 1, 22, 0, 30, tzinfo=timezone.utc)
    with pytest.raises(FeedError):
        parse_timestamp("Sun Nov 29 02:08:00 PST 2026")


def test_parse_stations_keeps_requested_order_and_describes_each():
    sensors = parse_stations(gzip.compress(CONFIG), ["S14", "S779", "S-missing"])
    assert [s.id for s in sensors] == ["mndot-S14", "mndot-S779"]
    kittson = sensors[1]
    assert kittson.name == "I-94 Eastbound at Kittson St"
    assert (kittson.road, kittson.direction, kittson.lanes, kittson.source) == ("I-94", "E", 5, "mndot")
    assert kittson.latitude == pytest.approx(44.9535)
    assert sensors[0].direction == "S"


def test_parse_samples_treats_missing_and_unknown_values_as_none():
    snap = parse_samples(
        samples_xml(
            "Sun Nov 29 02:08:00 CST 2026",
            "<sample sensor='S1' flow='210' speed='62' occ='1.36'/><sample sensor='S2' flow='0'/>"
            "<sample sensor='S3' flow='UNKNOWN'/>",
        )
    )
    assert snap.ends_at == datetime(2026, 11, 29, 8, 8, tzinfo=timezone.utc)
    assert snap.starts_at == datetime(2026, 11, 29, 8, 7, 30, tzinfo=timezone.utc)
    assert snap.samples["S1"].flow_per_lane_vph == 210 and snap.samples["S1"].occupancy_pct == 1.36
    assert snap.samples["S2"].speed_mph is None
    assert snap.samples["S3"].flow_per_lane_vph is None


def test_truncated_download_is_a_feed_error():
    body = samples_xml("Sun Nov 29 02:08:00 CST 2026", "<sample sensor='S1' flow='1'/>")
    with pytest.raises(FeedError):
        parse_samples(body[: len(body) // 2])


def test_feed_retries_a_half_written_file():
    good = samples_xml("Sun Nov 29 02:08:00 CST 2026", "<sample sensor='S779' flow='100'/>")
    responses = [good[:20], good]
    sleeps: list[float] = []
    feed = MnDotFeed(http_get=lambda url: responses.pop(0), sleep=sleeps.append)
    assert feed.snapshot().samples["S779"].flow_per_lane_vph == 100
    assert len(sleeps) == 1


def test_feed_gives_up_after_retries():
    feed = MnDotFeed(http_get=lambda url: b"not gzip", retries=2, sleep=lambda s: None)
    with pytest.raises(FeedError):
        feed.snapshot()


def sensors():
    return parse_stations(gzip.compress(CONFIG), ["S779", "S14"])


def test_aggregator_rolls_a_full_bucket_into_one_total_flow_reading():
    agg = FiveMinuteAggregator(sensors())
    base = datetime(2026, 11, 29, 14, 0, tzinfo=timezone.utc)
    for i in range(1, 11):
        agg.add(snapshot_at(base + timedelta(seconds=30 * i), flow=200 if i % 2 else 400, speed="50" if i % 2 else "65"))
    # Nothing is emitted while the bucket is still open.
    assert agg.pop_completed(base + timedelta(minutes=4, seconds=30)) == []
    [reading] = agg.pop_completed(base + timedelta(minutes=5))
    assert reading.sensor_id == "mndot-S779"
    assert reading.observed_at == base
    assert reading.flow_vph == 1500  # 300 per lane x 5 lanes
    assert reading.speed_mph == pytest.approx((50 * 200 + 65 * 400) / 600, abs=0.1)  # flow-weighted
    assert reading.occupancy == 0.05


def test_aggregator_ignores_repeated_snapshots_and_drops_thin_buckets():
    agg = FiveMinuteAggregator(sensors())
    base = datetime(2026, 11, 29, 14, 0, tzinfo=timezone.utc)
    first = snapshot_at(base + timedelta(seconds=30))
    assert agg.add(first) is True
    assert agg.add(first) is False  # same file fetched twice
    for i in range(2, 4):
        agg.add(snapshot_at(base + timedelta(seconds=30 * i)))
    assert agg.pop_completed(base + timedelta(minutes=5)) == []  # 3 of 10 samples is too thin
    assert agg.dropped_incomplete == 1


def test_aggregator_ignores_untracked_stations():
    agg = FiveMinuteAggregator(sensors())
    base = datetime(2026, 11, 29, 14, 0, tzinfo=timezone.utc)
    for i in range(1, 11):
        agg.add(snapshot_at(base + timedelta(seconds=30 * i), station="S999"))
    assert agg.pop_completed(base + timedelta(minutes=5)) == []


def test_bucket_start_floors_to_five_minutes():
    t = datetime(2026, 11, 29, 14, 7, 59, tzinfo=timezone.utc)
    assert bucket_start(t) == datetime(2026, 11, 29, 14, 5, tzinfo=timezone.utc)


class FakeFeed:
    def __init__(self, snaps):
        self.snaps = list(snaps)

    def sensors(self):
        return sensors()

    def snapshot(self):
        return self.snaps.pop(0)


def test_live_ingester_emits_readings_once_the_feed_moves_past_a_bucket(capsys):
    base = datetime(2026, 11, 29, 14, 0, tzinfo=timezone.utc)
    snaps = [snapshot_at(base + timedelta(seconds=30 * i)) for i in range(1, 12)]
    ingester = LiveIngester(FakeFeed(snaps))  # no connection: dry run
    emitted = [ingester.poll_once(base) for _ in snaps]
    assert sum(len(e) for e in emitted) == 1
    assert emitted[9][0].observed_at == base  # the 10th snapshot ends the 14:00 bucket
    assert "1 readings, 0 rejected" in capsys.readouterr().out


def test_live_ingester_reports_an_interval_where_every_station_was_dropped(capsys):
    base = datetime(2026, 11, 29, 14, 0, tzinfo=timezone.utc)
    # Three samples in the 14:00 bucket (too few), then the feed moves on to 14:05.
    snaps = [snapshot_at(base + timedelta(seconds=30 * i)) for i in (1, 2, 3)]
    snaps.append(snapshot_at(base + timedelta(minutes=5, seconds=30)))
    ingester = LiveIngester(FakeFeed(snaps))
    emitted = [ingester.poll_once(base) for _ in snaps]
    assert emitted == [[], [], [], []]
    out = capsys.readouterr().out
    assert "0 readings, 1 rejected {'incomplete_interval': 1}" in out
