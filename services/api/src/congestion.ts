import type { ForecastPoint, LatestSpeed } from "./types.js";

/**
 * Congestion levels from average speed, the way the dashboard map colours them.
 *
 * A speed is compared with the sensor's free-flow speed, the 85th percentile of its recent speeds
 * (how fast traffic moves there when the road is clear), or 65 mph while it has under 3 days of history:
 *
 *   free       at least 85% of free-flow speed   green
 *   slow       50% to 85%                         yellow
 *   congested  below 50%                          red
 *   unknown    no speed: no vehicles passed (on freeways, usually an overnight closure), or no data
 *
 * The model service scores speed forecasts with the same definition
 * (services/ml/app/congestion.py); keep the two in step.
 */
export const FREE_FLOW_PERCENTILE = 85;
/**
 * The percentile only means "clear road" over whole days, nights included: over a few hours of steady
 * traffic it is just the current speed, and every road would look clear. Until a sensor has this much
 * history its free-flow speed is the reference instead, the speed Caltrans measures freeway delay against.
 */
export const MIN_FREE_FLOW_DAYS = 3;
export const REFERENCE_FREE_FLOW_MPH = 65;
export const SLOW_BELOW = 0.85;
export const CONGESTED_BELOW = 0.5;
/**
 * A sensor whose newest reading is this much older than the newest in its region has stopped measuring
 * (its detector is down, or Caltrans is estimating it), so it has no current level.
 */
export const STALE_AFTER_MINUTES = 30;

export type CongestionLevel = "free" | "slow" | "congested" | "unknown";

export function congestionLevel(speedMph: number | null, freeFlowMph: number | null): CongestionLevel {
  if (speedMph === null || freeFlowMph === null || freeFlowMph <= 0) return "unknown";
  const ratio = speedMph / freeFlowMph;
  if (ratio < CONGESTED_BELOW) return "congested";
  if (ratio < SLOW_BELOW) return "slow";
  return "free";
}

export interface SpeedAt {
  time: string;
  speedMph: number | null;
  level: CongestionLevel;
}

export interface SensorCongestion {
  sensorId: string;
  freeFlowMph: number | null;
  /** The newest reading is out of date (see STALE_AFTER_MINUTES): no level now and no forecasts. */
  stale: boolean;
  now: SpeedAt & { flowVph: number };
  /** One per horizon that has a speed forecast made from the newest reading. */
  forecasts: (SpeedAt & { horizonMinutes: number })[];
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** The level now, from the newest reading, and at each horizon, from the speed forecasts made from that reading. */
export function sensorCongestion(
  latest: LatestSpeed,
  forecasts: ForecastPoint[],
  horizonsMinutes: number[],
  stale = false,
): SensorCongestion {
  const freeFlowMph = latest.freeFlowMph === null ? null : round1(latest.freeFlowMph);
  const from = new Date(latest.observedAt).getTime();
  const speedMph = latest.speedMph === null ? null : round1(latest.speedMph);
  return {
    sensorId: latest.sensorId,
    freeFlowMph,
    stale,
    now: {
      time: latest.observedAt,
      flowVph: latest.flowVph,
      speedMph,
      level: stale ? "unknown" : congestionLevel(speedMph, freeFlowMph),
    },
    forecasts: (stale ? [] : horizonsMinutes).flatMap((h) => {
      const time = from + h * 60_000;
      const point = forecasts.find((p) => p.horizonMinutes === h && new Date(p.targetTime).getTime() === time);
      if (!point) return [];
      const predicted = round1(point.predictedValue);
      return [{ horizonMinutes: h, time: new Date(time).toISOString(), speedMph: predicted, level: congestionLevel(predicted, freeFlowMph) }];
    }),
  };
}
