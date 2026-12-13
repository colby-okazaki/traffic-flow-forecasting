"""Freeway shapes between neighbouring detector stations, so the map's traffic lines follow the roads.

    python -m ingest.road_geometry --out ../../web/public/roads/pems.json

Stations of each freeway and direction are put in driving order and sent to an OSRM router as
waypoints, each with the direction of travel, so the route stays on that carriageway. Each leg of the
route is the road between two neighbouring stations. A leg much longer than the postmiles say means the
router left the freeway (for example it snapped a station to a frontage road); such a leg is routed again
on its own, and if that fails too it is left out and the map draws a straight line there instead.

Road geometry comes from OpenStreetMap (c) OpenStreetMap contributors, ODbL, through the public
OSRM demo server, which allows light use only: this is meant to be run once, when stations change.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
import urllib.parse
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from .records import SensorRecord
from .sources.pems import SOURCE, PemsFeed, urllib_get

OSRM_URL = "https://router.project-osrm.org"
# Same as the map: stations further apart than this are not joined.
MAX_GAP_MILES = 2.0
# Waypoints per request; a long freeway is split into overlapping chunks.
CHUNK = 80
BEARING_RANGE = 60
# Simplification tolerance in degrees (about 3 m).
TOLERANCE = 0.00003
METERS_PER_MILE = 1609.344

Point = tuple[float, float]  # (lat, lon)


def driving_order(stations: list[SensorRecord]) -> list[SensorRecord]:
    """Postmiles increase northbound and eastbound, so southbound and westbound drive them downwards."""
    ascending = sorted(stations, key=lambda s: s.postmile or 0.0)
    return ascending if stations[0].direction in ("N", "E") else ascending[::-1]


def runs(ordered: list[SensorRecord]) -> list[list[SensorRecord]]:
    """Split where neighbouring stations are too far apart to be joined."""
    out: list[list[SensorRecord]] = []
    for s in ordered:
        if out and abs((s.postmile or 0) - (out[-1][-1].postmile or 0)) <= MAX_GAP_MILES:
            out[-1].append(s)
        else:
            out.append([s])
    return [r for r in out if len(r) > 1]


def bearing(a: SensorRecord, b: SensorRecord) -> int:
    """Compass bearing from a to b in whole degrees."""
    lat1, lat2 = math.radians(a.latitude), math.radians(b.latitude)
    dlon = math.radians(b.longitude - a.longitude)
    x = math.sin(dlon) * math.cos(lat2)
    y = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    return round(math.degrees(math.atan2(x, y))) % 360


def headings(run: list[SensorRecord]) -> list[int]:
    """Direction of travel at each station, from its neighbours."""
    return [bearing(run[max(0, i - 1)], run[min(len(run) - 1, i + 1)]) for i in range(len(run))]


def simplify(points: list[Point], tolerance: float = TOLERANCE) -> list[Point]:
    """Ramer-Douglas-Peucker."""
    if len(points) < 3:
        return points
    (ax, ay), (bx, by) = points[0], points[-1]
    dx, dy = bx - ax, by - ay
    norm = math.hypot(dx, dy)
    best, index = 0.0, 0
    for i in range(1, len(points) - 1):
        px, py = points[i]
        d = abs(dy * (px - ax) - dx * (py - ay)) / norm if norm else math.hypot(px - ax, py - ay)
        if d > best:
            best, index = d, i
    if best <= tolerance:
        return [points[0], points[-1]]
    return simplify(points[: index + 1], tolerance)[:-1] + simplify(points[index:], tolerance)


def leg_points(leg: dict) -> list[Point]:
    points: list[Point] = []
    for step in leg.get("steps", []):
        for lon, lat in step["geometry"]["coordinates"]:
            p = (round(lat, 5), round(lon, 5))
            if not points or points[-1] != p:
                points.append(p)
    return points


def plausible(leg: dict, a: SensorRecord, b: SensorRecord) -> bool:
    """A leg that is much longer than the road between the two stations went off the freeway."""
    road = abs((a.postmile or 0) - (b.postmile or 0))
    driven = leg["distance"] / METERS_PER_MILE
    return driven <= max(road * 1.5, road + 0.4)


def pair_key(a: SensorRecord, b: SensorRecord) -> str:
    """The map looks legs up by their stations in increasing postmile order."""
    lo, hi = (a, b) if (a.postmile or 0) <= (b.postmile or 0) else (b, a)
    return f"{lo.id}>{hi.id}"


class Router:
    def __init__(self, base_url: str = OSRM_URL, http_get: Callable[[str], bytes] = urllib_get, pause: float = 1.0) -> None:
        self.base_url = base_url.rstrip("/")
        self._get = http_get
        self.pause = pause

    def route(self, run: list[SensorRecord], use_bearings: bool = True) -> list[dict] | None:
        coords = ";".join(f"{s.longitude:.6f},{s.latitude:.6f}" for s in run)
        params = {"overview": "false", "steps": "true", "geometries": "geojson", "continue_straight": "true"}
        if use_bearings:
            params["bearings"] = ";".join(f"{h},{BEARING_RANGE}" for h in headings(run))
        url = f"{self.base_url}/route/v1/driving/{coords}?{urllib.parse.urlencode(params, safe=',;')}"
        try:
            body = json.loads(self._get(url))
        except Exception as exc:  # noqa: BLE001 - a failed chunk falls back to straight lines
            print(f"  request failed: {exc}", file=sys.stderr, flush=True)
            body = {}
        finally:
            time.sleep(self.pause)
        if body.get("code") != "Ok":
            return None
        return body["routes"][0]["legs"]


def build(stations: list[SensorRecord], router: Router) -> tuple[dict[str, list[Point]], dict[str, int]]:
    roads: dict[tuple[str, str], list[SensorRecord]] = defaultdict(list)
    for s in stations:
        if s.postmile is not None and s.road and s.direction:
            roads[(s.road, s.direction)].append(s)
    legs: dict[str, list[Point]] = {}
    stats = {"pairs": 0, "routed": 0, "retried": 0, "off_road": 0, "failed": 0}
    for (road, direction), group in sorted(roads.items()):
        for run in runs(driving_order(group)):
            for start in range(0, len(run) - 1, CHUNK - 1):
                chunk = run[start : start + CHUNK]
                stats["pairs"] += len(chunk) - 1
                result = router.route(chunk) or router.route(chunk, use_bearings=False)
                if result is None:
                    stats["failed"] += len(chunk) - 1
                    continue
                for a, b, leg in zip(chunk, chunk[1:], result):
                    if not plausible(leg, a, b):
                        # A long route snaps some stations poorly; routed on their own, most pairs come out right.
                        retry = router.route([a, b])
                        if retry is None or not plausible(retry[0], a, b):
                            stats["off_road"] += 1
                            continue
                        leg = retry[0]
                        stats["retried"] += 1
                    points = simplify(leg_points(leg))
                    if (a.postmile or 0) > (b.postmile or 0):
                        points = points[::-1]  # stored in increasing postmile order
                    legs[pair_key(a, b)] = points
                    stats["routed"] += 1
        print(f"{road} {direction}: {len(group)} stations", flush=True)
    return legs, stats


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Build freeway shapes between neighbouring PeMS stations for the map")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--osrm-url", default=OSRM_URL)
    args = p.parse_args(argv)

    stations = PemsFeed().sensors()
    legs, stats = build(stations, Router(args.osrm_url))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(
            {
                "source": SOURCE,
                "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "attribution": "Road geometry (c) OpenStreetMap contributors (ODbL), routed with OSRM",
                "legs": legs,
            },
            separators=(",", ":"),
        )
    )
    print(f"{stats} -> {args.out} ({args.out.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
