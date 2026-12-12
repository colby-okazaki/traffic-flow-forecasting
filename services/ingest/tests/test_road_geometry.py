import json
import urllib.parse

from ingest.records import SensorRecord
from ingest.road_geometry import Router, bearing, build, driving_order, headings, runs, simplify


def station(vds: str, postmile: float, direction: str = "N", lat: float | None = None) -> SensorRecord:
    return SensorRecord(
        id=f"pems-{vds}",
        name=vds,
        road="I-405",
        direction=direction,
        latitude=lat if lat is not None else 34 + postmile / 69,
        longitude=-118.4,
        lanes=4,
        source="pems",
        postmile=postmile,
    )


def test_driving_order_follows_postmiles_by_direction():
    stations = [station("b", 2), station("a", 1), station("c", 3)]
    assert [s.name for s in driving_order(stations)] == ["a", "b", "c"]
    south = [station("b", 2, "S"), station("a", 1, "S"), station("c", 3, "S")]
    assert [s.name for s in driving_order(south)] == ["c", "b", "a"]


def test_runs_break_at_long_gaps_and_drop_lone_stations():
    ordered = [station("a", 0), station("b", 1), station("c", 5), station("d", 9), station("e", 10)]
    assert [[s.name for s in r] for r in runs(ordered)] == [["a", "b"], ["d", "e"]]


def test_headings_point_along_the_road():
    north = [station("a", 0), station("b", 1), station("c", 2)]
    assert headings(north) == [0, 0, 0]
    assert bearing(north[1], north[0]) == 180


def test_simplify_keeps_corners_and_drops_straight_points():
    line = [(0.0, 0.0), (0.0, 0.5), (0.0, 1.0), (1.0, 1.0)]
    assert simplify(line, 0.01) == [(0.0, 0.0), (0.0, 1.0), (1.0, 1.0)]


class FakeOsrm:
    """Routes each leg along a bend, except legs to or from a station named "far", which detour 5 miles."""

    def __init__(self, stations):
        self.by_coord = {f"{s.longitude:.6f},{s.latitude:.6f}": s for s in stations}
        self.urls = []

    def __call__(self, url: str) -> bytes:
        self.urls.append(url)
        path = urllib.parse.urlsplit(url).path  # urlparse would split ";" off as path parameters
        points = [self.by_coord[c] for c in path.rsplit("/", 1)[1].split(";")]
        legs = []
        for a, b in zip(points, points[1:]):
            mid = [a.longitude + 0.001, (a.latitude + b.latitude) / 2]
            coords = [[a.longitude, a.latitude], mid, [b.longitude, b.latitude]]
            miles = 5 if "far" in (a.name, b.name) else abs(b.postmile - a.postmile)
            legs.append({"distance": miles * 1609.344, "steps": [{"geometry": {"coordinates": coords}}]})
        return json.dumps({"code": "Ok", "routes": [{"legs": legs}]}).encode()


def test_build_keys_legs_by_postmile_and_skips_detours():
    stations = [
        station("a", 0, "S"),
        station("b", 1, "S"),
        station("far", 2, "S"),
        station("n1", 10, "N"),
        station("n2", 11, "N"),
    ]
    osrm = FakeOsrm(stations)
    legs, stats = build(stations, Router("http://osrm", http_get=osrm, pause=0))
    # Southbound is routed from b to a, but stored from the lower postmile (a) to the higher (b).
    assert set(legs) == {"pems-a>pems-b", "pems-n1>pems-n2"}
    a_to_b = legs["pems-a>pems-b"]
    assert a_to_b[0] == (round(stations[0].latitude, 5), -118.4)
    assert a_to_b[-1] == (round(stations[1].latitude, 5), -118.4)
    assert len(a_to_b) == 3  # the bend is kept
    assert stats == {"pairs": 3, "routed": 2, "retried": 0, "off_road": 1, "failed": 0}
    assert all("bearings=" in u for u in osrm.urls)


def test_build_falls_back_without_bearings_then_gives_up():
    stations = [station("a", 0), station("b", 1)]
    calls = []

    def failing(url: str) -> bytes:
        calls.append(url)
        return json.dumps({"code": "NoSegment"}).encode()

    legs, stats = build(stations, Router("http://osrm", http_get=failing, pause=0))
    assert legs == {}
    assert stats["failed"] == 1
    assert "bearings=" in calls[0] and "bearings=" not in calls[1]


def test_build_retries_a_detour_on_its_own():
    stations = [station("a", 0), station("b", 1), station("c", 2)]
    osrm = FakeOsrm(stations)
    calls = {"n": 0}

    def flaky(url: str) -> bytes:
        calls["n"] += 1
        body = json.loads(osrm(url))
        if calls["n"] == 1:  # the long route detours between b and c
            body["routes"][0]["legs"][1]["distance"] *= 10
        return json.dumps(body).encode()

    legs, stats = build(stations, Router("http://osrm", http_get=flaky, pause=0))
    assert set(legs) == {"pems-a>pems-b", "pems-b>pems-c"}
    assert stats["retried"] == 1 and stats["off_road"] == 0
