"""Caltrans PeMS, District 7: Los Angeles County freeways.

The public feed at https://pems.dot.ca.gov/ publishes:

    feeds/D7/Data/5min/5minagg_<YYYYmmddHHMMSS>.txt   one file per 5-minute interval; only the last ~35 minutes are kept
    feeds/vds_config.xml                               every vehicle detector station: freeway, direction, lanes, location

A 5-minute file starts with the interval's start time in Pacific time ("12/07/2026 10:50:00"),
followed by one line per station with 11 comma-separated fields. The field specification published
on the site does not match these files yet, so the layout below was worked out from the values,
which are consistent with each other (VMT = vehicles x station length, VHT = VMT / speed,
delay = VHT - VMT / 65 mph):

    0 station id          4 vehicle-miles (VMT)      8 delay below 65 mph (vehicle-hours)
    1 vehicles in 5 min   5 vehicle-hours (VHT)      9 samples received (10 per lane)
    2 occupancy (0-1)     6 VMT / VHT (mph)         10 share of lanes observed (0-100)
    3 speed (mph)         7 (empty)

Most stations are reported with 0% observed: Caltrans fills in an estimate when a detector is down.
Those rows are not readings: models are trained and scored on measured traffic only. They are kept
separately as estimates (to_estimates), which fill in the traffic map between measuring stations.
"""

from __future__ import annotations

import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable
from zoneinfo import ZoneInfo

from ..records import ReadingRecord, SensorRecord

SOURCE = "pems"
BASE_URL = "https://pems.dot.ca.gov/feeds"
DISTRICT = 7
LOS_ANGELES_COUNTY = "37"
PACIFIC = ZoneInfo("America/Los_Angeles")

# Route numbers that are Interstates or US highways; every other freeway in Los Angeles County is a state route.
INTERSTATES = {5, 10, 15, 40, 105, 110, 210, 405, 605, 710}
US_ROUTES = {101, 395}
DIRECTIONS = {"N": "Northbound", "S": "Southbound", "E": "Eastbound", "W": "Westbound"}

# A reading is kept only if at least this share of the station's lanes was measured, not estimated.
MIN_OBSERVED_PCT = 75
FILE_NAME = re.compile(r"5minagg_(\d{14})\.txt")


class FeedError(Exception):
    """The feed returned something that is not a complete file."""


def station_id(vds_id: str) -> str:
    return f"{SOURCE}-{vds_id}"


SMALL_WORDS = {"OF", "AT", "TO", "AND", "THE"}
# Kept in capitals: directions of travel ("CONN ROUTE 134 EB") and lane types.
ABBREVIATIONS = {"NB", "SB", "EB", "WB", "HOV"}


def _word(word: str, first: bool) -> str:
    if any(c.isdigit() for c in word) or word in ABBREVIATIONS:
        return word  # route numbers and names like "405" or "I5"
    if "/" in word:
        # "E/O" and "S/B" are abbreviations; "GREENLEAF/SEPULVEDA" is two street names.
        return "/".join(part if len(part) <= 2 else part.capitalize() for part in word.split("/"))
    return word.lower() if word in SMALL_WORDS and not first else word.capitalize()


def place_name(name: str) -> str:
    """'LA CIENEGA BLVD' -> 'La Cienega Blvd', 'E OF 710' -> 'E of 710', 'E/O ROUTE 110' -> 'E/O Route 110'."""
    return " ".join(_word(word, i == 0) for i, word in enumerate(name.split()))


def route_name(freeway: int) -> str:
    """PeMS freeway number -> the name drivers use: 405 -> 'I-405', 101 -> 'US-101', 134 -> 'SR-134'."""
    if freeway in INTERSTATES:
        return f"I-{freeway}"
    if freeway in US_ROUTES:
        return f"US-{freeway}"
    return f"SR-{freeway}"


def parse_stations(xml: bytes | str) -> list[SensorRecord]:
    """Mainline stations on every freeway in Los Angeles County, from vds_config.xml.

    Mainline stations measure the general-purpose lanes. HOV lanes, ramps and freeway-to-freeway
    connectors have stations of their own, which are not tracked.
    """
    root = ET.fromstring(xml)
    district = root.find(f"district[@id='{DISTRICT}']")
    if district is None:
        raise FeedError(f"vds_config.xml has no district {DISTRICT}")
    sensors = []
    for vds in district.iter("vds"):
        a = vds.attrib
        freeway = int(a.get("freeway_id") or 0)
        if a.get("type") != "ML" or a.get("county_id") != LOS_ANGELES_COUNTY or freeway <= 0:
            continue
        direction = a.get("freeway_dir")
        if direction not in DIRECTIONS or not a.get("latitude") or not a.get("longitude"):
            continue  # a few stations have no location, so they cannot go on the map
        road = route_name(freeway)
        sensors.append(
            SensorRecord(
                id=station_id(a["id"]),
                name=f"{road} {DIRECTIONS[direction]}: {place_name(a.get('name', a['id']))}",
                road=road,
                direction=direction,
                latitude=float(a["latitude"]),
                longitude=float(a["longitude"]),
                lanes=int(a["lanes"]) if a.get("lanes", "").isdigit() and int(a["lanes"]) > 0 else None,
                source=SOURCE,
                postmile=_number(a.get("abs_pm", "")),
            )
        )
    return sensors


@dataclass(frozen=True)
class StationRow:
    vds_id: str
    vehicles: float | None  # in the 5-minute interval, all lanes
    occupancy: float | None  # 0-1
    speed_mph: float | None
    observed_pct: float  # share of lanes measured rather than estimated


@dataclass(frozen=True)
class FiveMinuteFile:
    interval_start: datetime  # UTC
    rows: list[StationRow]


def _number(text: str) -> float | None:
    return float(text) if text.strip() else None


def parse_interval_start(line: str) -> datetime:
    """'12/07/2026 10:50:00' in Pacific time -> UTC. In the repeated hour when clocks go back, the first one is used."""
    try:
        local = datetime.strptime(line.strip(), "%m/%d/%Y %H:%M:%S")
    except ValueError as exc:
        raise FeedError(f"unexpected header {line.strip()[:40]!r}") from exc
    return local.replace(tzinfo=PACIFIC).astimezone(timezone.utc)


def parse_five_minute(text: str) -> FiveMinuteFile:
    lines = text.splitlines()
    if not lines:
        raise FeedError("empty file")
    start = parse_interval_start(lines[0])
    rows = []
    for line in lines[1:]:
        fields = line.split(",")
        if len(fields) != 11:
            if line.strip():
                raise FeedError(f"expected 11 fields, got {len(fields)}: {line[:60]!r}")
            continue
        rows.append(
            StationRow(
                vds_id=fields[0],
                vehicles=_number(fields[1]),
                occupancy=_number(fields[2]),
                speed_mph=_number(fields[3]),
                observed_pct=_number(fields[10]) or 0.0,
            )
        )
    if not rows:
        raise FeedError("file has a header but no stations (still being written?)")
    return FiveMinuteFile(start, rows)


def to_readings(file: FiveMinuteFile, tracked: set[str]) -> tuple[list[ReadingRecord], Counter[str]]:
    """Readings for the tracked stations that were measured, plus counts of the rows skipped and why."""
    readings: list[ReadingRecord] = []
    skipped: Counter[str] = Counter()
    for row in file.rows:
        sensor = station_id(row.vds_id)
        if sensor not in tracked:
            continue
        if row.observed_pct < MIN_OBSERVED_PCT:
            skipped["imputed"] += 1
            continue
        if row.vehicles is None:
            skipped["missing_flow"] += 1
            continue
        readings.append(
            ReadingRecord(
                sensor_id=sensor,
                observed_at=file.interval_start,
                flow_vph=row.vehicles * 12,  # vehicles in 5 minutes -> vehicles per hour
                speed_mph=row.speed_mph,
                occupancy=row.occupancy,
            )
        )
    return readings, skipped


def to_estimates(file: FiveMinuteFile, tracked: set[str]) -> list[ReadingRecord]:
    """Caltrans' estimates for the tracked stations that were not measured, for the map only."""
    estimates = []
    for row in file.rows:
        sensor = station_id(row.vds_id)
        if sensor not in tracked or row.observed_pct >= MIN_OBSERVED_PCT or row.vehicles is None or row.vehicles < 0:
            continue
        speed = row.speed_mph if row.speed_mph is not None and 0 <= row.speed_mph <= 120 else None
        estimates.append(ReadingRecord(sensor, file.interval_start, row.vehicles * 12, speed, None))
    return estimates


def file_interval(name: str) -> datetime | None:
    """The Pacific-time interval in a file name, as UTC; None for names like 5minagg_latest.txt."""
    match = FILE_NAME.fullmatch(name)
    if not match:
        return None
    return datetime.strptime(match.group(1), "%Y%m%d%H%M%S").replace(tzinfo=PACIFIC).astimezone(timezone.utc)


def urllib_get(url: str, timeout: float = 60) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "traffic-flow-forecasting-ingest"})
    with urllib.request.urlopen(request, timeout=timeout) as res:
        return res.read()


class PemsFeed:
    """Lists, downloads and parses District 7 files, retrying network errors and half-written files."""

    name = SOURCE

    def __init__(
        self,
        base_url: str = BASE_URL,
        http_get: Callable[[str], bytes] | None = None,
        retries: int = 2,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._get = http_get or urllib_get
        self.retries = retries
        self._sleep = sleep

    def _fetch(self, url: str, parse: Callable[[bytes], object]):
        for attempt in range(self.retries + 1):
            try:
                return parse(self._get(url))
            except (FeedError, ET.ParseError, urllib.error.URLError, TimeoutError, ConnectionError) as exc:
                if attempt == self.retries:
                    raise
                print(f"[{SOURCE}] fetch of {url} failed ({exc}); retrying", flush=True)
                self._sleep(5 * (attempt + 1))

    @property
    def files_url(self) -> str:
        return f"{self.base_url}/D{DISTRICT}/Data/5min/"

    def sensors(self) -> list[SensorRecord]:
        return self._fetch(f"{self.base_url}/vds_config.xml", parse_stations)

    def list_files(self) -> list[str]:
        """Timestamped file names currently published, oldest first."""
        page = self._fetch(self.files_url, lambda b: b.decode("utf-8", "replace"))
        return sorted(set(re.findall(r"5minagg_\d{14}\.txt", page)))

    def fetch_text(self, name: str) -> str:
        """One file's text, checked to parse."""

        def parse(body: bytes) -> str:
            text = body.decode("utf-8", "replace")
            parse_five_minute(text)
            return text

        return self._fetch(self.files_url + name, parse)
