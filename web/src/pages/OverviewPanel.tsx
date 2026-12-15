import { useMemo } from "react";
import type { Sensor, Traffic } from "../api";
import { StretchList } from "../components/StretchList";
import { LEVEL_COLORS, slowest } from "../congestion";
import { summarize } from "../outlook";
import { clockLabel, dayLabel } from "../timeline";

export interface OutlookEntry {
  /** Minutes after the newest reading. */
  minutes: number;
  traffic: Traffic | null;
}

interface Props {
  sensors: Sensor[];
  traffic: Traffic | null;
  newest: Date | null;
  offset: number;
  onTimeChange: (offset: number, centerDays: number) => void;
  timeZone: string;
  outlook: OutlookEntry[];
  /** Shown at the bottom, e.g. that the data is generated rather than real. */
  notice?: string;
  onHover: (id: string | null) => void;
}

const MODE_TITLE: Record<Traffic["mode"], string> = { live: "Right now", history: "Measured", forecast: "Forecast", typical: "Typical" };

/** The side panel when no detector is selected: the whole network at the map's time. */
export function OverviewPanel({ sensors, traffic, newest, offset, onTimeChange, timeZone, outlook, notice, onHover }: Props) {
  const byId = useMemo(() => new Map(sensors.map((s) => [s.id, s])), [sensors]);
  const freeways = useMemo(() => new Set(sensors.map((s) => s.road).filter(Boolean)).size, [sensors]);
  const mapTime = newest ? new Date(newest.getTime() + offset * 60_000) : null;
  const when = mapTime && newest ? `${dayLabel(mapTime, newest, timeZone)}, ${clockLabel(mapTime, timeZone)}` : null;
  const s = traffic ? summarize(traffic.sensors) : null;
  const rated = s ? s.counts.free + s.counts.slow + s.counts.congested : 0;
  const rows = slowest(traffic?.sensors ?? [], 12);

  return (
    <div className="panel-body">
      <section className="panel-section">
        <h1 className="panel-title">Los Angeles County freeways</h1>
        <p className="panel-sub">
          {freeways ? `${freeways} freeways · ` : ""}
          {traffic ? MODE_TITLE[traffic.mode] : "Loading"}
          {when ? ` · ${when}` : ""}
        </p>

        <dl className="summary">
          <div>
            <dt>Average speed</dt>
            <dd>
              {s?.avgSpeedMph ? Math.round(s.avgSpeedMph) : "—"}
              <small> mph</small>
            </dd>
          </div>
          <div>
            <dt>Moving freely</dt>
            <dd>
              {rated ? Math.round((s!.counts.free / rated) * 100) : "—"}
              <small>%</small>
            </dd>
          </div>
          <div>
            <dt>Slow</dt>
            <dd>{s ? s.counts.slow.toLocaleString() : "—"}</dd>
          </div>
          <div>
            <dt>Stop and go</dt>
            <dd>{s ? s.counts.congested.toLocaleString() : "—"}</dd>
          </div>
        </dl>
        {rated > 0 && <LevelBar counts={s!.counts} />}
      </section>

      <Outlook entries={outlook} offset={offset} newest={newest} timeZone={timeZone} onPick={(m) => onTimeChange(m, Math.round(m / (24 * 60)))} />

      <section className="panel-section" aria-labelledby="slowest-heading">
        <h2 id="slowest-heading" className="section-heading">
          Slowest stretches
        </h2>
        {rows.length === 0 ? (
          <p className="muted">{traffic ? "Nothing slower than usual right now." : "Loading…"}</p>
        ) : (
          <StretchList rows={rows.map((r) => ({ sensorId: r.sensorId, sensor: byId.get(r.sensorId), traffic: r }))} onHover={onHover} />
        )}
      </section>

      {notice && <p className="fine-print panel-section">{notice}</p>}
    </div>
  );
}

function LevelBar({ counts }: { counts: Record<"free" | "slow" | "congested", number> }) {
  return (
    <div className="level-share" aria-hidden>
      {(["free", "slow", "congested"] as const).map((l) =>
        counts[l] ? <span key={l} style={{ flex: counts[l], background: LEVEL_COLORS[l] }} /> : null,
      )}
    </div>
  );
}

const KIND_LABEL: Record<string, string> = { live: "Now", history: "Measured", forecast: "Forecast", typical: "Typical" };

/** How much of the network is moving freely now and ahead; picking a row shows that time on the map. */
function Outlook({
  entries,
  offset,
  newest,
  timeZone,
  onPick,
}: {
  entries: OutlookEntry[];
  offset: number;
  newest: Date | null;
  timeZone: string;
  onPick: (minutes: number) => void;
}) {
  if (!newest || entries.every((e) => !e.traffic)) return null;
  return (
    <section className="panel-section" aria-labelledby="outlook-heading">
      <h2 id="outlook-heading" className="section-heading">
        Outlook
      </h2>
      <div className="outlook" role="list">
        {entries.map(({ minutes, traffic }) => {
          if (!traffic) return null;
          const s = summarize(traffic.sensors);
          const total = s.counts.free + s.counts.slow + s.counts.congested;
          // Typical traffic needs a few weeks of history; times without any are left out.
          if (!total) return null;
          const t = new Date(newest.getTime() + minutes * 60_000);
          const day = dayLabel(t, newest, timeZone);
          return (
            <button
              key={minutes}
              role="listitem"
              className="outlook-row"
              onClick={() => onPick(minutes)}
              aria-pressed={minutes === offset}
            >
              <span className="outlook-time">
                {day === "Today" ? clockLabel(t, timeZone) : `${day} ${clockLabel(t, timeZone)}`}
                <span className={`outlook-kind kind-${traffic.mode}`}>{KIND_LABEL[traffic.mode]}</span>
              </span>
              <span className="outlook-bar" aria-hidden>
                {(["free", "slow", "congested"] as const).map((l) =>
                  s.counts[l] ? <span key={l} style={{ flex: s.counts[l], background: LEVEL_COLORS[l] }} /> : null,
                )}
              </span>
              <span className="outlook-value">{Math.round((s.counts.free / total) * 100)}% free</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
