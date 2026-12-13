import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { ComparisonPoint } from "../api";

/** Longer than this without data counts as an outage, and the line is broken instead of drawn across it. */
const MAX_GAP_MS = 30 * 60 * 1000;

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

export function ForecastChart({ points, timeZone }: { points: ComparisonPoint[]; timeZone: string }) {
  const timeFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", timeZone });
  if (points.length === 0) {
    return <p className="empty">No readings for this sensor yet. The ingestion scheduler loads them in the background.</p>;
  }
  const actual = seriesWithGaps(points, "actual");
  const predicted = seriesWithGaps(points, "predicted");
  // A freshly started live sensor has only a few points, which a line alone does not show.
  const dotFor = (series: SeriesPoint[]) => (series.length < 40 ? { r: 3 } : false);
  return (
    <ResponsiveContainer width="100%" height={340}>
      <LineChart margin={{ top: 8, right: 16, bottom: 8, left: 8 }}>
        <CartesianGrid stroke="var(--grid)" vertical={false} />
        <XAxis
          dataKey="t"
          type="number"
          scale="time"
          domain={["dataMin", "dataMax"]}
          tickFormatter={(t) => timeFmt.format(t)}
          stroke="var(--muted)"
          fontSize={12}
        />
        <YAxis stroke="var(--muted)" fontSize={12} width={56} unit="" />
        <Tooltip
          labelFormatter={(t) => timeFmt.format(Number(t))}
          formatter={(v, name) => [`${Math.round(Number(v)).toLocaleString()} veh/h`, name]}
        />
        <Legend />
        <Line name="Actual" data={actual} dataKey="v" stroke="var(--actual)" dot={dotFor(actual)} strokeWidth={2} />
        <Line
          name="Predicted"
          data={predicted}
          dataKey="v"
          stroke="var(--predicted)"
          dot={dotFor(predicted)}
          strokeWidth={2}
          strokeDasharray="5 4"
        />
      </LineChart>
    </ResponsiveContainer>
  );
}
