"""Minnesota DOT live freeway detector feed (Minneapolis–St Paul).

The IRIS traffic system publishes a fresh snapshot every 30 seconds as public XML files:
  stat_sample.xml.gz   one sample per station: flow, speed, occupancy over the last 30 s
  metro_config.xml.gz  road network: each station's location, label and lane count

No API key is required. Only the latest snapshot is published, so history has to be
built up by polling (see ingest.live). Station `flow` is the average per lane in
vehicles per hour, `speed` is in mph and `occ` is percent occupancy.
"""

from __future__ import annotations

import gzip
import time
import urllib.error
import urllib.request
import zlib
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable
from xml.etree import ElementTree

from ..records import SensorRecord

BASE_URL = "https://data.dot.state.mn.us/iris_xml"
STATIONS_URL = f"{BASE_URL}/metro_config.xml.gz"
SAMPLES_URL = f"{BASE_URL}/stat_sample.xml.gz"

# Both directions at ten points on the busiest Twin Cities freeways.
DEFAULT_STATION_IDS = [
    "S109", "S86",     # I-94 at LaSalle Ave, downtown Minneapolis
    "S255", "S256",    # I-94 at Lowry Ave, north Minneapolis
    "S489", "S548",    # I-94 at Lexington Pkwy, St Paul
    "S779", "S790",    # I-94 at Kittson St, downtown St Paul
    "S2020", "S2021",  # I-35W at 34th St, south Minneapolis
    "S53", "S14",      # I-35W at Diamond Lake Rd
    "S659", "S686",    # I-35W at I-694, Arden Hills
    "S625", "S638",    # I-35E at Wheelock Pkwy, St Paul
    "S197", "S186",    # I-494 at Xerxes Ave, Bloomington
    "S493", "S506",    # I-494 at 34th Ave, near the airport
]

_DIRECTIONS = {"NB": ("N", "Northbound"), "SB": ("S", "Southbound"), "EB": ("E", "Eastbound"), "WB": ("W", "Westbound")}
# The feed stamps times in US Central time with the abbreviation in the string.
_CENTRAL_OFFSETS = {"CST": timedelta(hours=-6), "CDT": timedelta(hours=-5)}


class FeedError(Exception):
    """The feed returned something unusable (truncated download, bad XML, unknown time zone)."""


@dataclass(frozen=True)
class StationSample:
    """One station's 30-second sample. Flow is per lane, as published."""

    flow_per_lane_vph: float | None
    speed_mph: float | None
    occupancy_pct: float | None


@dataclass(frozen=True)
class Snapshot:
    ends_at: datetime  # end of the sampling period, UTC
    period: timedelta
    samples: dict[str, StationSample]

    @property
    def starts_at(self) -> datetime:
        return self.ends_at - self.period


def parse_timestamp(text: str) -> datetime:
    """Parse "Sun Nov 29 02:08:00 CST 2026" into an aware UTC datetime."""
    parts = text.split()
    if len(parts) != 6 or parts[4] not in _CENTRAL_OFFSETS:
        raise FeedError(f"unexpected timestamp {text!r}")
    local = datetime.strptime(" ".join(parts[:4] + parts[5:]), "%a %b %d %H:%M:%S %Y")
    return local.replace(tzinfo=timezone(_CENTRAL_OFFSETS[parts[4]])).astimezone(timezone.utc)


def _number(value: str | None) -> float | None:
    if value is None or value in ("", "UNKNOWN"):
        return None
    try:
        return float(value)
    except ValueError:
        return None


def _decompress(body: bytes) -> bytes:
    try:
        return gzip.decompress(body)
    except (EOFError, OSError, zlib.error) as exc:  # truncated or corrupt download
        raise FeedError(f"could not decompress feed: {exc}") from exc


def _parse_xml(body: bytes) -> ElementTree.Element:
    try:
        return ElementTree.fromstring(_decompress(body))
    except ElementTree.ParseError as exc:
        raise FeedError(f"could not parse feed XML: {exc}") from exc


def parse_samples(body: bytes) -> Snapshot:
    """Parse a gzipped stat_sample.xml snapshot."""
    root = _parse_xml(body)
    samples = {
        el.get("sensor", ""): StationSample(
            flow_per_lane_vph=_number(el.get("flow")),
            speed_mph=_number(el.get("speed")),
            occupancy_pct=_number(el.get("occ")),
        )
        for el in root.iter("sample")
    }
    return Snapshot(
        ends_at=parse_timestamp(root.get("time_stamp", "")),
        period=timedelta(seconds=int(root.get("period", "30"))),
        samples=samples,
    )


def parse_stations(body: bytes, station_ids: list[str]) -> list[SensorRecord]:
    """Look up the wanted stations in metro_config.xml.gz and describe them as sensors."""
    wanted = set(station_ids)
    found: dict[str, SensorRecord] = {}
    for corridor in _parse_xml(body).iter("corridor"):
        route = corridor.get("route", "")
        direction, direction_word = _DIRECTIONS.get(corridor.get("dir", ""), (None, None))
        for node in corridor.iter("r_node"):
            station_id = node.get("station_id")
            if station_id not in wanted:
                continue
            label = node.get("label") or station_id
            name = f"{route} {direction_word} at {label}" if direction_word else f"{route} at {label}"
            lanes = int(node.get("lanes", "0")) or None
            found[station_id] = SensorRecord(
                id=f"mndot-{station_id}",
                name=name,
                road=route or None,
                direction=direction,
                latitude=float(node.get("lat", "nan")),
                longitude=float(node.get("lon", "nan")),
                lanes=lanes,
                source="mndot",
            )
    return [found[s] for s in station_ids if s in found]


HttpGet = Callable[[str], bytes]


def urllib_get(url: str, timeout: float = 30) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "traffic-flow-forecasting-ingest"})
    with urllib.request.urlopen(request, timeout=timeout) as res:
        return res.read()


class MnDotFeed:
    """Fetches and parses the live feed, retrying network errors and half-written files."""

    name = "mndot"

    def __init__(
        self,
        station_ids: list[str] | None = None,
        http_get: HttpGet | None = None,
        retries: int = 3,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.station_ids = station_ids or DEFAULT_STATION_IDS
        self._get = http_get or urllib_get
        self.retries = retries
        self._sleep = sleep

    def _fetch(self, url: str, parse: Callable[[bytes], object]):
        # The files are rewritten in place every 30 s, so a download can catch one half-written.
        for attempt in range(self.retries + 1):
            try:
                return parse(self._get(url))
            except (FeedError, urllib.error.URLError, TimeoutError, ConnectionError) as exc:
                if attempt == self.retries:
                    raise
                print(f"[mndot] fetch of {url} failed ({exc}); retrying", flush=True)
                self._sleep(2 + 2 * attempt)
        raise AssertionError("unreachable")

    def sensors(self) -> list[SensorRecord]:
        return self._fetch(STATIONS_URL, lambda body: parse_stations(body, self.station_ids))

    def snapshot(self) -> Snapshot:
        return self._fetch(SAMPLES_URL, parse_samples)
