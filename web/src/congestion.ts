import type { CongestionLevel, SensorTraffic } from "./api";

/** The map's colours: green, orange and red for how busy the road is, as on most traffic maps; grey when there is no current speed. */
export const LEVEL_COLORS: Record<CongestionLevel, string> = {
  free: "#22a35a",
  slow: "#f08c00",
  congested: "#d93025",
  unknown: "#9aa0a6",
};

export const LEVEL_LABELS: Record<CongestionLevel, string> = {
  free: "Moving freely",
  slow: "Slow",
  congested: "Congested",
  unknown: "No current speed",
};

export const LEVELS: CongestionLevel[] = ["free", "slow", "congested", "unknown"];

/** How many sensors are at each level. */
export function countLevels(rows: SensorTraffic[]): Record<CongestionLevel, number> {
  const counts: Record<CongestionLevel, number> = { free: 0, slow: 0, congested: 0, unknown: 0 };
  for (const row of rows) counts[row.level]++;
  return counts;
}

/** Speed as a share of free-flow speed, or null when either is missing. */
export const speedRatio = (t: SensorTraffic) =>
  t.speedMph !== null && t.freeFlowMph !== null && t.freeFlowMph > 0 ? t.speedMph / t.freeFlowMph : null;

/** The slow and congested sensors, slowest relative to their free-flow speed first. */
export function slowest(rows: SensorTraffic[], n: number): SensorTraffic[] {
  return rows
    // Stations filled in from a measured neighbour would repeat that neighbour, so only their own speeds count.
    .filter((t) => !t.inferred && speedRatio(t) !== null && (t.level === "slow" || t.level === "congested"))
    .sort((a, b) => speedRatio(a)! - speedRatio(b)!)
    .slice(0, n);
}

/** "41 mph, slow (free flow 66 mph)". */
export function describeSpeed(t: SensorTraffic | undefined): string {
  if (!t) return "No data at this time";
  if (t.stale) return "Not measuring right now";
  if (t.speedMph === null) return t.flowVph === 0 ? "No vehicles counted" : "No speed";
  const freeFlow = t.freeFlowMph === null ? "" : ` (free flow ${Math.round(t.freeFlowMph)} mph)`;
  return `${Math.round(t.speedMph)} mph, ${LEVEL_LABELS[t.level].toLowerCase()}${freeFlow}`;
}
