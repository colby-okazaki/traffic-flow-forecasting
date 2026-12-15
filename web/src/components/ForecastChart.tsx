import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ComparisonPoint, OutlookPoint, UpcomingForecast } from "../api";

/** Longer than this without data counts as an outage, and the line is broken instead of drawn across it. */
const MAX_GAP_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const TICK_STEPS_H = [1, 2, 3, 6, 12, 24, 48];

type SeriesPoint = { t: number; v: number | null };

/** One series' non-empty values, with a null inserted inside every outage so the line stops there. */
export function seriesWithGaps(points: ComparisonPoint[], key: "actual" | "predicted"): SeriesPoint[] {
  const out: SeriesPoint[] = [];
  for (const p of points) {
    const v = p[key];
    if (v === null) continue;
    const t = new Date(p.time).getTime();
    const prev = out.at(-1);
    if (prev && t - prev.t > MAX_GAP_MS) out.push({ t: (prev.t + t) / 2, v: null });
    out.push({ t, v });
  }
  return out;
}

/** Minutes the time zone is ahead of UTC at time t (negative in Los Angeles). */
function zoneOffsetMs(t: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(t);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute")) - Math.floor(t / 60_000) * 60_000;
}

/** About eight ticks on whole local hours (midnight, 6 AM, ...), for a window from `start` to `end`. */
export function timeTicks(start: number, end: number, timeZone: string): number[] {
  const hours = (end - start) / HOUR_MS;
  const step = (TICK_STEPS_H.find((h) => hours / h <= 8) ?? 48) * HOUR_MS;
  const offset = zoneOffsetMs(start, timeZone);
  const ticks = [];
  for (let t = Math.ceil((start + offset) / step) * step - offset; t <= end; t += step) ticks.push(t);
  return ticks;
}

interface Props {
  /** Measured values and the forecasts made `horizon` minutes before each, for the window up to now. */
  points: ComparisonPoint[];
  /** The newest forecast run, from the newest reading. */
  upcoming?: UpcomingForecast | null;
  /** Typical values over the whole window (the outlook beyond the model's forecasts). */
  typical?: OutlookPoint[];
  /** The newest reading, marked as "Now". */
  now?: number | null;
  horizon: number;
  timeZone: string;
  unit: string;
  height?: number;
}

/**
 * Left of "Now": what the detector measured, and what the model had forecast for those times, so the two
 * can be compared. Right of "Now": the newest forecast. Each minute the next reading lands, the newest
 * forecast is replaced by one made from it, and the old forecast stays on the chart next to what happened.
 */
export function ForecastChart({ points, upcoming = null, typical = [], now = null, horizon, timeZone, unit, height = 340 }: Props) {
  const timeFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", timeZone });
  const actual = seriesWithGaps(points, "actual");
  // Before now the forecasts can be scored; anything after now is shown as the newest forecast instead.
  const scored = seriesWithGaps(
    points.filter((p) => now === null || new Date(p.time).getTime() <= now),
    "predicted",
  );
  const lastActual = actual.filter((p) => p.v !== null).at(-1);
  const ahead: SeriesPoint[] = (upcoming?.points ?? []).map((p) => ({ t: new Date(p.time).getTime(), v: p.predicted }));
  // The newest forecast starts from the newest reading, so it reads as a continuation of the measured line.
  const latest = ahead.length && lastActual && upcoming && Date.parse(upcoming.issuedFrom) === lastActual.t ? [lastActual, ...ahead] : ahead;
  const usual: SeriesPoint[] = typical.map((p) => ({ t: new Date(p.time).getTime(), v: p.value }));

  const times = [...actual, ...scored, ...latest, ...usual].map((p) => p.t);
  if (times.length === 0) {
    return <p className="empty">No readings in this window yet. The live feed adds one every 5 minutes.</p>;
  }
  const start = Math.min(...times);
  const end = Math.max(...times);
  const ticks = timeTicks(start, end, timeZone);
  const tickFmt = new Intl.DateTimeFormat(
    undefined,
    end - start > 30 * HOUR_MS ? { weekday: "short", hour: "numeric", timeZone } : { hour: "numeric", minute: "2-digit", timeZone },
  );
  // A freshly started live sensor has only a few points, which a line alone does not show.
  const dotFor = (series: SeriesPoint[]) => (series.length < 40 ? { r: 2.5 } : false);

  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart margin={{ top: 18, right: 8, bottom: 0, left: -12 }}>
        <CartesianGrid stroke="var(--grid)" vertical={false} />
        <XAxis
          dataKey="t"
          type="number"
          scale="time"
          domain={[start, end]}
          ticks={ticks}
          tickFormatter={(t) => tickFmt.format(t)}
          stroke="var(--muted)"
          fontSize={11}
          tickLine={false}
          allowDuplicatedCategory={false}
        />
        <YAxis stroke="var(--muted)" fontSize={11} width={48} tickLine={false} axisLine={false} />
        <Tooltip
          labelFormatter={(t) => timeFmt.format(Number(t))}
          formatter={(v, name) => [`${Math.round(Number(v)).toLocaleString()} ${unit}`, name]}
        />
        <Legend iconType="plainline" iconSize={14} wrapperStyle={{ fontSize: 11 }} />
        {now !== null && now < end && (
          <ReferenceArea x1={now} x2={end} fill="var(--predicted)" fillOpacity={0.05} ifOverflow="hidden" />
        )}
        {now !== null && (
          <ReferenceLine
            x={now}
            stroke="var(--muted)"
            strokeDasharray="2 3"
            label={{ value: "Now", position: "top", fill: "var(--muted)", fontSize: 11 }}
          />
        )}
        {usual.length > 0 && (
          <Line name="Typical" data={usual} dataKey="v" stroke="var(--typical)" dot={false} strokeWidth={2} strokeDasharray="1 4" strokeLinecap="round" />
        )}
        <Line name="Actual" data={actual} dataKey="v" stroke="var(--actual)" dot={dotFor(actual)} strokeWidth={2.5} />
        {/* Drawn over the measured line, so where the two agree the dashes still show. */}
        <Line
          name={`Forecast made ${horizon} min before`}
          data={scored}
          dataKey="v"
          stroke="var(--predicted)"
          dot={false}
          strokeWidth={2}
          strokeDasharray="5 4"
        />
        {latest.length > 0 && (
          <Line name="Newest forecast" data={latest} dataKey="v" stroke="var(--predicted)" dot={{ r: 3.5 }} strokeWidth={2.5} />
        )}
      </LineChart>
    </ResponsiveContainer>
  );
}
