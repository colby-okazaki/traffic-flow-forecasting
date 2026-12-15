import type { CongestionLevel, Sensor, SensorTraffic } from "./api";

/**
 * Freeways drawn as coloured lines, the way traffic maps show them.
 *
 * Each road and direction is a line through its detector stations in postmile order. Only about one
 * station in eight is measuring at any time, so every station takes its colour from the nearest station with
 * data on the same road and direction, up to NEAREST_DATA_MILES away; further than that the road is
 * drawn as having no data. Stations more than MAX_GAP_MILES apart are not joined.
 *
 * Between two neighbouring stations the line follows the freeway's shape when one is known
 * (public/roads/<source>.json, built by `python -m ingest.road_geometry`), and is straight otherwise.
 */
export const NEAREST_DATA_MILES = 3;
export const MAX_GAP_MILES = 2;

export interface RoadLine {
  key: string;
  road: string;
  direction: string;
  /** Postmiles increase northbound and eastbound; lines are kept in postmile order. */
  points: [number, number][];
  level: CongestionLevel | "nodata";
  /** The station whose data colours this stretch, and how far along the road it is. */
  traffic: SensorTraffic | null;
  distanceMiles: number | null;
  /** The stations at the ends of the stretch, for naming it. */
  from: Sensor;
  to: Sensor;
}

interface Placed {
  sensor: Sensor;
  traffic: SensorTraffic | null;
  distance: number | null;
}

/** Stations of one road and direction, each with the nearest data along the road. */
function place(stations: Sensor[], traffic: Map<string, SensorTraffic>): Placed[] {
  const withData = stations.filter((s) => traffic.has(s.id));
  return stations.map((sensor) => {
    let best: Sensor | null = null;
    for (const d of withData) {
      const gap = Math.abs(d.postmile! - sensor.postmile!);
      if (gap <= NEAREST_DATA_MILES && (!best || gap < Math.abs(best.postmile! - sensor.postmile!))) best = d;
    }
    return best
      ? { sensor, traffic: traffic.get(best.id)!, distance: Math.abs(best.postmile! - sensor.postmile!) }
      : { sensor, traffic: null, distance: null };
  });
}

/** Freeway shapes between neighbouring stations, keyed "<lower postmile id>><higher postmile id>", in postmile order. */
export type RoadShapes = Map<string, [number, number][]>;

export function parseRoadShapes(json: unknown): RoadShapes {
  const legs = (json as { legs?: Record<string, [number, number][]> } | null)?.legs ?? {};
  return new Map(Object.entries(legs).filter(([, pts]) => Array.isArray(pts) && pts.length >= 2));
}

/** The road between two neighbouring stations (a has the lower postmile). */
function stretch(a: Sensor, b: Sensor, shapes: RoadShapes): [number, number][] {
  return (
    shapes.get(`${a.id}>${b.id}`) ?? [
      [a.latitude, a.longitude],
      [b.latitude, b.longitude],
    ]
  );
}

/** Lines for every road and direction; consecutive stretches coloured by the same station are merged. */
export function buildRoadLines(
  sensors: Sensor[],
  traffic: Map<string, SensorTraffic>,
  shapes: RoadShapes = new Map(),
): RoadLine[] {
  const roads = new Map<string, Sensor[]>();
  for (const s of sensors) {
    if (s.postmile === null || !s.road || !s.direction) continue;
    const key = `${s.road}|${s.direction}`;
    roads.set(key, [...(roads.get(key) ?? []), s]);
  }
  const lines: RoadLine[] = [];
  for (const [key, stations] of roads) {
    stations.sort((a, b) => a.postmile! - b.postmile!);
    const placed = place(stations, traffic);
    let current: RoadLine | null = null;
    for (let i = 0; i + 1 < placed.length; i++) {
      const a = placed[i];
      const b = placed[i + 1];
      if (b.sensor.postmile! - a.sensor.postmile! > MAX_GAP_MILES) {
        current = null;
        continue;
      }
      // A stretch takes the colour of its first station, or of its second if the first has no data nearby.
      const src = a.traffic ? a : b;
      const id = src.traffic?.sensorId ?? null;
      const path = stretch(a.sensor, b.sensor, shapes);
      if (current && (current.traffic?.sensorId ?? null) === id) {
        current.points.push(...path.slice(1));
        current.to = b.sensor;
        continue;
      }
      current = {
        key: `${key}|${a.sensor.id}`,
        road: a.sensor.road!,
        direction: a.sensor.direction!,
        points: [...path],
        level: src.traffic?.level ?? "nodata",
        traffic: src.traffic,
        distanceMiles: src.distance,
        from: a.sensor,
        to: b.sensor,
      };
      lines.push(current);
    }
  }
  return lines;
}

/**
 * Shifts a line sideways by `px` screen pixels, to the right of increasing postmile for positive `px`.
 * Traffic drives on the right, so northbound and eastbound lines go right and the opposite direction
 * left, and the two directions of a freeway show side by side.
 */
export function offsetLine(points: { x: number; y: number }[], px: number): { x: number; y: number }[] {
  if (points.length < 2 || px === 0) return points;
  const normals = points.slice(1).map((p, i) => {
    const dx = p.x - points[i].x;
    const dy = p.y - points[i].y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: -dy / len, y: dx / len }; // right-hand normal in screen coordinates (y grows downwards)
  });
  return points.map((p, i) => {
    const n1 = normals[Math.max(0, i - 1)];
    const n2 = normals[Math.min(normals.length - 1, i)];
    const nx = n1.x + n2.x;
    const ny = n1.y + n2.y;
    const len = Math.hypot(nx, ny) || 1;
    return { x: p.x + (nx / len) * px, y: p.y + (ny / len) * px };
  });
}

/** Which side a direction's line is drawn on, relative to increasing postmile. */
export const sideOf = (direction: string) => (direction === "N" || direction === "E" ? 1 : -1);

/** Beyond this from every other sensor, a sensor is a lone outpost rather than part of the network. */
const LONE_KM = 25;

/** Rough distance in km, plenty for comparing sensors a few miles apart. */
function distanceKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const dy = (a.latitude - b.latitude) * 111;
  const dx = (a.longitude - b.longitude) * 111 * Math.cos((((a.latitude + b.latitude) / 2) * Math.PI) / 180);
  return Math.hypot(dx, dy);
}

/**
 * The box around the network, as [[south, west], [north, east]]: every sensor except lone ones far from all
 * the others (a detector on a mountain pass would otherwise zoom the whole map out for one dot).
 */
export function networkBounds(sensors: { latitude: number; longitude: number }[]): [[number, number], [number, number]] {
  const connected = sensors.filter((s) => sensors.some((o) => o !== s && distanceKm(s, o) <= LONE_KM));
  const shown = connected.length ? connected : sensors;
  const lats = shown.map((s) => s.latitude);
  const lons = shown.map((s) => s.longitude);
  return [
    [Math.min(...lats), Math.min(...lons)],
    [Math.max(...lats), Math.max(...lons)],
  ];
}
