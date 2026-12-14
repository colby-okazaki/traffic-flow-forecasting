import type { CongestionLevel, OutlookPoint, Sensor, SensorTraffic, UpcomingForecast } from "./api";
import { speedRatio } from "./congestion";
import { clockLabel, dayLabel } from "./timeline";

const HOUR_MS = 3_600_000;
/** How far from a whole hour a typical value may be to stand for that hour. */
const NEAREST_MS = 30 * 60_000;

/** One column of a detector's forecast strip, like an hourly weather forecast. */
export interface ForecastTile {
  time: number;
  value: number;
  /** now: measured; forecast: the model, from the newest reading; typical: the usual value at that weekday and time. */
  kind: "now" | "forecast" | "typical";
  /** Minutes after the newest reading. */
  minutesAhead: number;
  level: CongestionLevel;
}

export interface Thresholds {
  slowBelow: number;
  congestedBelow: number;
}

/** A speed's congestion level against free flow, as the map colours it. */
export function levelOf(speed: number | null, freeFlowMph: number | null, t: Thresholds): CongestionLevel {
  if (speed === null || freeFlowMph === null || freeFlowMph <= 0) return "unknown";
  const ratio = speed / freeFlowMph;
  return ratio < t.congestedBelow ? "congested" : ratio < t.slowBelow ? "slow" : "free";
}

interface TileInput {
  /** The newest measured value and its time. */
  now: { time: number; value: number } | null;
  upcoming: UpcomingForecast | null;
  typical: OutlookPoint[];
  /** For colouring speeds; null for flow, which has no levels. */
  freeFlowMph: number | null;
  thresholds: Thresholds;
  hoursAhead?: number;
}

/**
 * Now, then the model's forecasts (up to an hour), then the typical value at each whole hour after that.
 * The model only looks an hour ahead; beyond it, the usual traffic at that weekday and time is the best guide.
 */
export function forecastTiles({ now, upcoming, typical, freeFlowMph, thresholds, hoursAhead = 6 }: TileInput): ForecastTile[] {
  if (!now) return [];
  const level = (v: number) => (freeFlowMph === null ? "unknown" : levelOf(v, freeFlowMph, thresholds));
  const tile = (time: number, value: number, kind: ForecastTile["kind"]): ForecastTile => ({
    time,
    value,
    kind,
    minutesAhead: Math.round((time - now.time) / 60_000),
    level: level(value),
  });

  const tiles = [tile(now.time, now.value, "now")];
  for (const p of upcoming?.points ?? []) {
    const t = Date.parse(p.time);
    if (t > now.time) tiles.push(tile(t, p.predicted, "forecast"));
  }
  const usual = typical.map((p) => ({ t: Date.parse(p.time), v: p.value }));
  const end = now.time + hoursAhead * HOUR_MS;
  // Whole hours, after the last forecast (Los Angeles is a whole number of hours from UTC).
  for (let t = Math.floor(tiles.at(-1)!.time / HOUR_MS + 1) * HOUR_MS; t <= end; t += HOUR_MS) {
    let best: { t: number; v: number } | null = null;
    for (const p of usual) if (Math.abs(p.t - t) <= NEAREST_MS && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
    if (best) tiles.push(tile(t, best.v, "typical"));
  }
  return tiles;
}

/**
 * Where a detector page's current speed comes from. Only a speed the detector measured itself is called
 * measured; one filled in from its neighbours or from Caltrans' estimate says so.
 */
export function speedOrigin(t: SensorTraffic, timeZone: string): string {
  const when = clockLabel(new Date(t.time), timeZone);
  if (t.estimated) return `Caltrans estimate for ${when}, not measured here`;
  if (t.inferred) return `From the nearest measuring detectors at ${when}, not measured here`;
  return t.stale ? `Not measuring right now · last ${when}` : `Measured ${when}`;
}

/** When a detector last measured ("Tue, Dec 8, 11:55 PM"), if it stopped a while before the rest of the region; null while it is measuring. */
export function stoppedSince(lastReadingAt: string | null, newestReadingAt: string | null, staleAfterMinutes: number, timeZone: string): string | null {
  if (!lastReadingAt || !newestReadingAt) return null;
  const last = new Date(lastReadingAt);
  const newest = new Date(newestReadingAt);
  if (newest.getTime() - last.getTime() <= staleAfterMinutes * 60_000) return null;
  return `${dayLabel(last, newest, timeZone)}, ${clockLabel(last, timeZone)}`;
}

export interface NetworkSummary {
  /** Detectors measuring now, stations filled in from measuring neighbours, and ones with Caltrans estimates. */
  measuring: number;
  inferred: number;
  estimated: number;
  /** Mean speed and share of free flow over every station with a speed. */
  avgSpeedMph: number | null;
  avgShareOfFreeFlow: number | null;
  counts: Record<CongestionLevel, number>;
}

export function summarize(rows: SensorTraffic[]): NetworkSummary {
  const counts: Record<CongestionLevel, number> = { free: 0, slow: 0, congested: 0, unknown: 0 };
  let speeds = 0;
  let speedCount = 0;
  let shares = 0;
  let shareCount = 0;
  let measuring = 0;
  let inferred = 0;
  let estimated = 0;
  for (const r of rows) {
    counts[r.level]++;
    if (r.speedMph === null) continue;
    if (r.estimated) estimated++;
    else if (r.inferred) inferred++;
    else measuring++;
    speeds += r.speedMph;
    speedCount++;
    const share = speedRatio(r);
    if (share !== null) {
      shares += Math.min(share, 1);
      shareCount++;
    }
  }
  return {
    measuring,
    inferred,
    estimated,
    avgSpeedMph: speedCount ? speeds / speedCount : null,
    avgShareOfFreeFlow: shareCount ? shares / shareCount : null,
    counts,
  };
}

/** Stations on the same road and direction as `id`, in driving order, up to `n` either side of it. */
export function alongRoad(sensors: Sensor[], id: string, n = 4): Sensor[] {
  const self = sensors.find((s) => s.id === id);
  if (!self || self.postmile === null) return self ? [self] : [];
  const ascending = self.direction === "N" || self.direction === "E";
  const road = sensors
    .filter((s) => s.road === self.road && s.direction === self.direction && s.postmile !== null)
    .sort((a, b) => (ascending ? a.postmile! - b.postmile! : b.postmile! - a.postmile!));
  const i = road.findIndex((s) => s.id === id);
  return road.slice(Math.max(0, i - n), i + n + 1);
}
