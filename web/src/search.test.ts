import { describe, expect, it } from "vitest";
import type { Sensor } from "./api";
import { searchSensors } from "./search";

const s = (id: string, road: string, direction: string, place: string, postmile = 1, measuring = true): Sensor => ({
  id,
  name: `${road} ${direction}: ${place}`,
  road,
  direction,
  latitude: 34,
  longitude: -118,
  lanes: 4,
  source: "pems",
  postmile,
  latestReadingAt: measuring ? "2026-12-07T21:35:00Z" : null,
});

const SENSORS = [
  s("a", "I-405", "N", "Wilshire Blvd", 31),
  s("b", "I-405", "S", "Wilshire Blvd", 31),
  s("c", "I-10", "W", "Wilshire Blvd Off", 2),
  s("d", "I-110", "N", "Adams Blvd", 20),
  s("e", "SR-2", "E", "Glendale Blvd", 15),
  s("f", "I-405", "N", "Not reporting", 40, false),
];

describe("search", () => {
  it("matches road numbers however they are typed", () => {
    for (const q of ["405", "I-405", "i405", "I 405"]) {
      expect(searchSensors(SENSORS, q).map((x) => x.id)).toEqual(["a", "b"]);
    }
  });

  it("needs every word to match, including direction and place", () => {
    expect(searchSensors(SENSORS, "405 north").map((x) => x.id)).toEqual(["a"]);
    expect(searchSensors(SENSORS, "wilshire nb").map((x) => x.id)).toEqual(["a"]);
    expect(searchSensors(SENSORS, "glendale").map((x) => x.id)).toEqual(["e"]);
  });

  it("puts the road typed first and leaves out detectors without readings", () => {
    expect(searchSensors(SENSORS, "10").map((x) => x.id)).toEqual(["c", "d"]); // I-10 before I-110
    expect(searchSensors(SENSORS, "reporting")).toEqual([]);
    expect(searchSensors(SENSORS, "  ")).toEqual([]);
  });
});
