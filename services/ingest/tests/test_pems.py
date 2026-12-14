from datetime import datetime, timedelta, timezone

import pytest

from ingest.live import LiveIngester
from ingest.sources.pems import (
    FeedError,
    PemsFeed,
    file_interval,
    parse_five_minute,
    parse_stations,
    place_name,
    route_name,
    to_estimates,
    to_readings,
)

CONFIG = """<?xml version="1.0" encoding="UTF-8"?>
<pems coordinate_system="Geographic NAD 83" date="12/07/2026 04:02:07">
  <district id="4" name="Bay Area"><detector_stations>
    <vds id="400001" name="ELSEWHERE" type="ML" county_id="37" freeway_id="101" freeway_dir="N" lanes="4" latitude="37.3" longitude="-121.9"/>
  </detector_stations></district>
  <district id="7" name="Los Angeles"><detector_stations>
    <vds id="717046" name="WILSHIRE BLVD" type="ML" county_id="37" city_id="44000" freeway_id="405" freeway_dir="N" lanes="5" abs_pm="31.2" latitude="34.059" longitude="-118.448"/>
    <vds id="717047" name="E/O ROUTE 110" type="ML" county_id="37" freeway_id="10" freeway_dir="W" lanes="4" latitude="34.03" longitude="-118.27"/>
    <vds id="717048" name="WILSHIRE BLVD" type="OR" county_id="37" freeway_id="405" freeway_dir="N" lanes="1" latitude="34.059" longitude="-118.448"/>
    <vds id="717049" name="VENTURA" type="ML" county_id="111" freeway_id="101" freeway_dir="N" lanes="3" latitude="34.2" longitude="-119.1"/>
    <vds id="717050" name="SR 2" type="ML" county_id="37" freeway_id="2" freeway_dir="N" lanes="3" latitude="34.1" longitude="-118.25"/>
    <vds id="760349" name="LEIBACHER" type="ML" county_id="37" freeway_id="105" freeway_dir="E" lanes="2" latitude="" longitude=""/>
  </detector_stations></district>
</pems>"""

# One measured station, one estimated by Caltrans (0% observed), one partly measured, one untracked.
FILE = """12/07/2026 10:50:00
717046,452,.1109,59,280.24,4.7,59,,.44,50,100
717047,459,.1041,59.6,229.5,3.9,59.6,,.32,0,0
999999,500,.1,60,1,1,60,,0,40,100
"""


def test_tracks_mainline_stations_on_every_freeway_in_los_angeles_county():
    sensors = parse_stations(CONFIG)
    # Not the on-ramp, the Ventura County station, the Bay Area one or the station with no location.
    assert [s.id for s in sensors] == ["pems-717046", "pems-717047", "pems-717050"]
    s = sensors[0]
    assert (s.name, s.road, s.direction, s.lanes, s.source) == ("I-405 Northbound: Wilshire Blvd", "I-405", "N", 5, "pems")
    assert (s.latitude, s.longitude, s.postmile) == (34.059, -118.448, 31.2)
    assert sensors[1].postmile is None
    assert sensors[1].name == "I-10 Westbound: E/O Route 110"
    assert sensors[2].road == "SR-2"


def test_names_routes_the_way_drivers_do():
    assert [route_name(n) for n in (5, 101, 134, 2, 405)] == ["I-5", "US-101", "SR-134", "SR-2", "I-405"]


def test_place_names_keep_abbreviations():
    assert place_name("LA CIENEGA BLVD") == "La Cienega Blvd"
    assert place_name("N/O 101 RTE") == "N/O 101 Rte"
    assert place_name("E OF 710") == "E of 710"
    assert place_name("GREENLEAF/SEPULVEDA") == "Greenleaf/Sepulveda"
    assert place_name("S/B 605 TO E/B 10") == "S/B 605 to E/B 10"
    assert place_name("CONN ROUTE 134 EB TO N/O MOUNTAIN") == "Conn Route 134 EB to N/O Mountain"
    assert place_name("AT THE BRIDGE") == "At the Bridge"


def test_reads_the_interval_in_pacific_time():
    assert parse_five_minute(FILE).interval_start == datetime(2026, 12, 7, 18, 50, tzinfo=timezone.utc)  # PST, UTC-8
    summer = parse_five_minute("07/01/2026 08:00:00\n" + FILE.splitlines()[1])
    assert summer.interval_start == datetime(2026, 7, 1, 15, 0, tzinfo=timezone.utc)  # PDT, UTC-7
    assert file_interval("5minagg_20261207105000.txt") == datetime(2026, 12, 7, 18, 50, tzinfo=timezone.utc)
    assert file_interval("5minagg_latest.txt") is None


def test_keeps_only_measured_readings_of_tracked_stations():
    readings, skipped = to_readings(parse_five_minute(FILE), {"pems-717046", "pems-717047"})
    assert len(readings) == 1
    r = readings[0]
    assert (r.sensor_id, r.flow_vph, r.speed_mph, r.occupancy) == ("pems-717046", 452 * 12, 59.0, 0.1109)
    assert skipped == {"imputed": 1}


def test_keeps_caltrans_estimates_apart_for_the_map():
    text = "12/07/2026 10:50:00\n717046,452,.11,59,1,1,59,,0,40,100\n717047,300,.1,58,1,1,58,,0,0,0\n717048,10,.1,200,1,1,1,,0,0,0\n"
    estimates = to_estimates(parse_five_minute(text), {"pems-717046", "pems-717047", "pems-717048"})
    assert [(e.sensor_id, e.flow_vph, e.speed_mph) for e in estimates] == [("pems-717047", 3600, 58.0), ("pems-717048", 120, None)]


def test_partly_estimated_stations_need_most_lanes_measured():
    text = "12/07/2026 10:50:00\n717046,452,.11,59,1,1,59,,0,40,75\n717047,300,.1,58,1,1,58,,0,20,50\n"
    readings, skipped = to_readings(parse_five_minute(text), {"pems-717046", "pems-717047"})
    assert [r.sensor_id for r in readings] == ["pems-717046"]
    assert skipped == {"imputed": 1}


@pytest.mark.parametrize("text", ["", "not a date\n717046,1,1,1,1,1,1,,1,1,100", "12/07/2026 10:50:00\n", "12/07/2026 10:50:00\n717046,1,2\n"])
def test_rejects_incomplete_files(text):
    with pytest.raises(FeedError):
        parse_five_minute(text)


class FakeHttp:
    """Serves the directory listing, files and station config; the first fetch of a file can be half-written."""

    def __init__(self, files: dict[str, str], half_written: set[str] = frozenset()):
        self.files = files
        self.half_written = set(half_written)
        self.urls: list[str] = []

    def __call__(self, url: str) -> bytes:
        self.urls.append(url)
        if url.endswith("vds_config.xml"):
            return CONFIG.encode()
        if url.endswith("/5min/"):
            links = "".join(f'<a href="{n}">{n}</a>' for n in [*self.files, "5minagg_latest.txt"])
            return f"<html>{links}</html>".encode()
        name = url.rsplit("/", 1)[1]
        if name in self.half_written:
            self.half_written.discard(name)
            return b"12/07/2026 10:50:00\n"
        return self.files[name].encode()


def file_at(minute: int) -> tuple[str, str]:
    t = datetime(2026, 12, 7, 10, minute)
    return f"5minagg_{t:%Y%m%d%H%M%S}.txt", FILE.replace("10:50:00", f"10:{minute:02d}:00")


def test_feed_lists_timestamped_files_and_retries_half_written_ones():
    files = dict([file_at(50), file_at(45)])
    http = FakeHttp(files, half_written={file_at(50)[0]})
    feed = PemsFeed(http_get=http, sleep=lambda s: None)
    assert feed.list_files() == [file_at(45)[0], file_at(50)[0]]
    assert parse_five_minute(feed.fetch_text(file_at(50)[0])).rows[0].vds_id == "717046"
    assert sum(u.endswith(file_at(50)[0]) for u in http.urls) == 2


def test_poller_downloads_each_new_file_once_and_keeps_raw_copies(tmp_path, capsys):
    files = dict([file_at(45), file_at(50)])
    http = FakeHttp(files)
    ingester = LiveIngester(PemsFeed(http_get=http, sleep=lambda s: None), raw_dir=tmp_path)
    now = datetime(2026, 12, 7, 19, 0, tzinfo=timezone.utc)
    assert ingester.poll_once(now) == 2
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted(files)
    assert ingester.poll_once(now + timedelta(minutes=1)) == 0

    files.update([file_at(55)])
    assert ingester.poll_once(now + timedelta(minutes=5)) == 1
    assert "1 readings, 1 skipped {'imputed': 1}" in capsys.readouterr().out


def test_poller_skips_files_older_than_what_is_stored_but_loading_saved_files_does_not(tmp_path):
    name, text = file_at(45)
    (tmp_path / name).write_text(text)
    ingester = LiveIngester(PemsFeed(http_get=FakeHttp(dict([file_at(45), file_at(50)])), sleep=lambda s: None))
    now = datetime(2026, 12, 7, 19, 0, tzinfo=timezone.utc)
    ingester.refresh_sensors(now)
    ingester.stored_through = datetime(2026, 12, 7, 18, 45, tzinfo=timezone.utc)  # 10:45 Pacific is stored
    assert ingester.pending([file_at(45)[0], file_at(50)[0]]) == [file_at(50)[0]]
    assert ingester.load_dir(tmp_path, now) == 1


def test_poller_still_stores_readings_when_the_raw_copy_cannot_be_written(tmp_path, capsys):
    blocked = tmp_path / "not-a-directory"
    blocked.write_text("")
    ingester = LiveIngester(PemsFeed(http_get=FakeHttp(dict([file_at(45)])), sleep=lambda s: None), raw_dir=blocked)
    assert ingester.poll_once(datetime(2026, 12, 7, 19, 0, tzinfo=timezone.utc)) == 1
    out = capsys.readouterr()
    assert "could not keep a copy" in out.err
    assert "1 readings" in out.out


def test_a_failed_single_poll_is_reported_to_whatever_started_it(monkeypatch, capsys):
    from ingest import live

    def unreachable(url: str) -> bytes:
        raise OSError("feed unreachable")

    monkeypatch.setattr(live, "PemsFeed", lambda: PemsFeed(http_get=unreachable, sleep=lambda s: None))
    assert live.run(live.parse_args(["--once", "--dry-run"])) == 1
    assert "poll failed" in capsys.readouterr().err

    monkeypatch.setattr(live, "PemsFeed", lambda: PemsFeed(http_get=FakeHttp(dict([file_at(45)])), sleep=lambda s: None))
    assert live.run(live.parse_args(["--once", "--dry-run"])) == 0


class FakeClock:
    """Stands in for the time module: sleeping moves the clock and records how long."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def test_a_timed_run_polls_until_its_time_is_up(monkeypatch):
    from ingest import live

    clock, http = FakeClock(), FakeHttp(dict([file_at(45)]))
    monkeypatch.setattr(live, "time", clock)
    monkeypatch.setattr(live, "PemsFeed", lambda: PemsFeed(http_get=http, sleep=lambda s: None))
    assert live.run(live.parse_args(["--poll", "15m", "--run-for", "345m", "--dry-run"])) == 0
    assert sum(u.endswith("/5min/") for u in http.urls) == 24  # at 0, 15, ... 345 minutes
    assert clock.now == 345 * 60


def test_a_timed_run_retries_sooner_after_a_failure_and_reports_a_failed_ending(monkeypatch, capsys):
    from ingest import live

    clock, working = FakeClock(), FakeHttp(dict([file_at(45)]))

    def feed(down_from: float, down_until: float):
        def get(url: str) -> bytes:
            if down_from <= clock.now < down_until:
                raise OSError("feed unreachable")
            return working(url)

        return lambda: PemsFeed(http_get=get, sleep=lambda s: None)

    monkeypatch.setattr(live, "time", clock)
    args = live.parse_args(["--poll", "15m", "--run-for", "40m", "--dry-run"])

    monkeypatch.setattr(live, "PemsFeed", feed(0, 8 * 60))
    assert live.run(args) == 0
    assert clock.sleeps == [300, 300, 900, 900]
    assert capsys.readouterr().err.count("poll failed") == 2

    clock.now = 0.0
    monkeypatch.setattr(live, "PemsFeed", feed(10 * 60, 10**9))
    assert live.run(args) == 1
