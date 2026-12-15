import { describe, expect, it } from "vitest";
import type { Sensor, SensorTraffic } from "./api";
import { buildRoadLines, networkBounds, offsetLine, parseRoadShapes, sideOf } from "./roads";

const station = (id: string, postmile: number, direction = "N", road = "I-405"): Sensor => ({
  id,
  name: `${road} ${direction}: ${id}`,
  road,
  direction,
  latitude: 34 + postmile / 100,
  longitude: -118.4,
  lanes: 4,
  source: "pems",
  postmile,
  latestReadingAt: null,
});

const data = (sensorId: string, level: SensorTraffic["level"]): SensorTraffic => ({
  sensorId,
  speedMph: 40,
  flowVph: 4000,
  freeFlowMph: 65,
  level,
  time: "2026-12-07T19:00:00.000Z",
});

describe("road lines", () => {
  it("joins stations in postmile order and colours each stretch from the nearest data", () => {
    const sensors = [
      station("c", 1.0),
      station("a", 0),
      station("b", 0.5),
      station("d", 1.5),
      station("e", 2.0),
      station("f", 3.4),
    ];
    const traffic = new Map([
      ["a", data("a", "slow")],
      ["d", data("d", "congested")],
    ]);
    const lines = buildRoadLines(sensors, traffic);
    expect(lines.map((l) => [l.from.id, l.to.id, l.level, l.traffic?.sensorId ?? null])).toEqual([
      ["a", "c", "slow", "a"], // a-b and b-c, both nearest to a
      ["c", "f", "congested", "d"], // c is 0.5 mi from d, as close as from a; d's stretch runs on to f
    ]);
    expect(lines[0].points).toHaveLength(3);
  });

  it("leaves roads with no data nearby uncoloured and breaks at long gaps", () => {
    const sensors = [station("a", 0), station("b", 0.5), station("c", 4), station("d", 4.5)];
    const lines = buildRoadLines(sensors, new Map([["a", data("a", "free")]]));
    expect(lines.map((l) => [l.from.id, l.to.id, l.level])).toEqual([
      ["a", "b", "free"],
      ["c", "d", "nodata"],
    ]);
  });

  it("follows the freeway's shape between stations when one is known", () => {
    const sensors = [station("a", 0), station("b", 0.5), station("c", 1.0)];
    const shapes = parseRoadShapes({
      legs: {
        "a>b": [
          [34, -118.4],
          [34.002, -118.401],
          [34.004, -118.402],
          [34.005, -118.4],
        ],
        broken: [[1, 2]],
      },
    });
    expect(shapes.has("broken")).toBe(false);
    const [line] = buildRoadLines(sensors, new Map([["a", data("a", "free")]]), shapes);
    // a-b along its 4-point shape, then b-c straight: shared points are not repeated.
    expect(line.points).toEqual([
      [34, -118.4],
      [34.002, -118.401],
      [34.004, -118.402],
      [34.005, -118.4],
      [34.01, -118.4],
    ]);
    expect(parseRoadShapes(null).size).toBe(0);
  });

  it("keeps each road and direction separate and skips stations without a postmile", () => {
    const sensors = [
      station("n1", 0),
      station("n2", 0.5),
      station("s1", 0, "S"),
      station("s2", 0.5, "S"),
      { ...station("x", 1), postmile: null },
    ];
    const lines = buildRoadLines(sensors, new Map());
    expect(lines.map((l) => `${l.road} ${l.direction}`).sort()).toEqual(["I-405 N", "I-405 S"]);
  });

  it("draws the two directions on either side of the road", () => {
    const north = [
      { x: 0, y: 10 },
      { x: 0, y: 0 },
    ]; // up the screen
    expect(offsetLine(north, 3 * sideOf("N"))).toEqual([
      { x: 3, y: 10 },
      { x: 3, y: 0 },
    ]); // northbound on the east side
    expect(offsetLine(north, 3 * sideOf("S"))[0].x).toBe(-3);
  });
});

describe("map framing", () => {
  it("frames every sensor of the network, leaving out lone ones far from the rest", () => {
    const spots = Array.from({ length: 40 }, (_, i) => ({ latitude: 34 + i / 100, longitude: -118 - i / 100 }));
    expect(networkBounds(spots)).toEqual([
      [34, -118.39],
      [34.39, -118],
    ]);
    spots.push({ latitude: 34.7, longitude: -118.1 }); // a lone station about 35 km north of the rest
    expect(networkBounds(spots)).toEqual([
      [34, -118.39],
      [34.39, -118],
    ]);
    // Two sensors far apart are all there is, so both count.
    expect(networkBounds([spots[0], spots[40]])).toEqual([
      [34, -118.1],
      [34.7, -118],
    ]);
  });
});
