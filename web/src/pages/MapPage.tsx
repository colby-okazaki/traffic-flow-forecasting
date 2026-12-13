import { useMemo, useRef } from "react";
import type { Sensor, Traffic } from "../api";
import { StretchList } from "../components/StretchList";
import { TimeBar } from "../components/TimeBar";
import { TrafficMap } from "../components/TrafficMap";
import { LEVEL_COLORS, LEVEL_LABELS, slowest } from "../congestion";
import { summarize } from "../outlook";
import { navigate } from "../router";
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
  centerDays: number;
  onTimeChange: (offset: number, centerDays: number) => void;
  loading: boolean;
  error: string | null;
  timeZone: string;
  region: string;
  outlook: OutlookEntry[];
  attribution?: string;
}

export function MapPage({ sensors, traffic, newest, offset, centerDays, onTimeChange, loading, error, timeZone, region, outlook, attribution }: Props) {
  const mapRef = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(sensors.map((s) => [s.id, s])), [sensors]);
  const freeways = useMemo(() => new Set(sensors.map((s) => s.road).filter(Boolean)).size, [sensors]);
  const mapTime = newest ? new Date(newest.getTime() + offset * 60_000) : null;
  const when = mapTime && newest ? `${dayLabel(mapTime, newest, timeZone)}, ${clockLabel(mapTime, timeZone)}` : null;

  return (
    <main className="page container">
      <section className="page-head">
        <div>
          <p className="eyebrow">Los Angeles County{freeways ? ` · ${freeways} freeways` : ""}</p>
          <h1>Freeway traffic now and ahead</h1>
          <p className="lede">
            Live speeds from {sensors.length ? sensors.length.toLocaleString() : "every"} Caltrans stations, refreshed every 5
            minutes, with a forecast for the next hour and typical traffic for later.
          </p>
        </div>
      </section>

      <Conditions traffic={traffic} when={when} />

      <section className="map-layout">
        <div className="card map-card" aria-label="Traffic map" ref={mapRef}>
          <TimeBar
            newest={newest}
            offset={offset}
            centerDays={centerDays}
            onChange={onTimeChange}
            traffic={traffic}
            loading={loading}
            error={error}
            timeZone={timeZone}
          />
          <div className="map-wrap">
            <TrafficMap
              region={region}
              sensors={sensors}
              traffic={traffic}
              onSelect={(id) => navigate({ page: "station", id })}
              timeZone={timeZone}
            />
            <div className="map-legend" aria-label="Legend">
              <span>Fast</span>
              {(["free", "slow", "congested"] as const).map((l) => (
                <span key={l} className="legend-line" style={{ background: LEVEL_COLORS[l] }} title={LEVEL_LABELS[l]} />
              ))}
              <span>Slow</span>
              <span className="legend-line estimate" style={{ background: LEVEL_COLORS.free }} title="Caltrans estimate: no detector measuring nearby" />
              <span>Estimate</span>
              <span className="legend-line nodata" title="No detector measuring" />
              <span>No data</span>
            </div>
          </div>
        </div>
        <aside className="aside-stack">
          <Slowest traffic={traffic} sensors={byId} when={when} />
        </aside>
      </section>

      <NetworkOutlook
        entries={outlook}
        offset={offset}
        newest={newest}
        timeZone={timeZone}
        onPick={(minutes) => {
          onTimeChange(minutes, Math.round(minutes / (24 * 60)));
          mapRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}
      />

      <section className="card">
        <div className="feature-grid">
          <Feature title="Measured every 5 minutes" icon="pulse">
            Speeds come from Caltrans loop detectors in the pavement. Where a detector is down, the map fills in
            from the nearest ones measuring, or else from Caltrans&apos; own estimate, marked as such.
          </Feature>
          <Feature title="Forecast an hour ahead" icon="trend">
            Each new reading gets a fresh forecast 15, 30 and 60 minutes out. Beyond that, the map shows the usual speed for that
            weekday and time.
          </Feature>
          <Feature title="Checked against what happened" icon="check">
            Every forecast is kept and compared with the speed actually measured. <a href="#/accuracy">See how accurate it is</a>.
          </Feature>
        </div>
      </section>

      {attribution && <p className="muted attribution">{attribution}</p>}
    </main>
  );
}

function Conditions({ traffic, when }: { traffic: Traffic | null; when: string | null }) {
  const s = traffic ? summarize(traffic.sensors) : null;
  const n = (v: number | undefined) => (v === undefined ? "—" : v.toLocaleString());
  const kind = traffic?.mode === "forecast" ? "Forecast" : traffic?.mode === "typical" ? "Typical" : "Conditions";
  return (
    <section className="stats" aria-label={`${kind}${when ? `, ${when}` : ""}`}>
      <div className="stat">
        <span className="stat-label">Average speed{when ? ` · ${when}` : ""}</span>
        <span className="stat-value">
          {s?.avgSpeedMph ? Math.round(s.avgSpeedMph) : "—"}
          <small>mph</small>
        </span>
        <span className="stat-sub">
          {s ? `${(s.measuring + s.inferred + s.estimated).toLocaleString()} stations with a speed` : "Loading…"}
        </span>
      </div>
      <div className="stat" style={{ ["--stat-color" as string]: LEVEL_COLORS.free }}>
        <span className="stat-label">Moving freely</span>
        <span className="stat-value">
          {s && s.measuring + s.inferred + s.estimated ? Math.round((s.counts.free / (s.measuring + s.inferred + s.estimated)) * 100) : "—"}
          <small>%</small>
        </span>
        <span className="stat-sub">of stations at 85% of free-flow speed or more</span>
      </div>
      <div className="stat" style={{ ["--stat-color" as string]: LEVEL_COLORS.slow }}>
        <span className="stat-label">Slow</span>
        <span className="stat-value">{n(s?.counts.slow)}</span>
        <span className="stat-sub">stations at 50–85% of free flow</span>
      </div>
      <div className="stat" style={{ ["--stat-color" as string]: LEVEL_COLORS.congested }}>
        <span className="stat-label">Congested</span>
        <span className="stat-value">{n(s?.counts.congested)}</span>
        <span className="stat-sub">stations below half of free flow</span>
      </div>
    </section>
  );
}

function Slowest({ traffic, sensors, when }: { traffic: Traffic | null; sensors: Map<string, Sensor>; when: string | null }) {
  const rows = slowest(traffic?.sensors ?? [], 9);
  const t = traffic?.thresholds;
  return (
    <section className="card">
      <div className="card-head" style={{ marginBottom: 8 }}>
        <div>
          <h2>Slowest stretches</h2>
          <p className="muted">{when ? `${when} · against each road's free-flow speed` : "Loading…"}</p>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="muted">{traffic ? "Nothing slower than usual right now." : "Loading…"}</p>
      ) : (
        <StretchList rows={rows.map((r) => ({ sensorId: r.sensorId, sensor: sensors.get(r.sensorId), traffic: r }))} />
      )}
      {t && (
        <p className="legend-note">
          Free-flow speed is each detector&apos;s {t.freeFlowPercentile}th-percentile speed, or {t.referenceFreeFlowMph} mph until
          it has {t.minFreeFlowDays} days of history. Where a detector is not reporting, the map uses
          the nearest measuring detectors within 2 miles on the same road; beyond that it shows Caltrans&apos; estimate, drawn faded and
          marked <span className="est-tag">est.</span>
        </p>
      )}
    </section>
  );
}

const KIND_LABEL: Record<string, string> = { live: "Now", history: "Measured", forecast: "Forecast", typical: "Typical" };

function NetworkOutlook({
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
    <section className="card" aria-labelledby="outlook-heading">
      <div className="card-head">
        <div>
          <h2 id="outlook-heading">Network outlook</h2>
          <p className="muted">
            How much of the network is moving freely, now and ahead. The next hour is the model&apos;s forecast; later times are
            typical traffic for that weekday and time. Pick one to see it on the map.
          </p>
        </div>
      </div>
      <div className="tiles">
        {entries.map(({ minutes, traffic }) => {
          if (!traffic) return null;
          const s = summarize(traffic.sensors);
          const total = s.counts.free + s.counts.slow + s.counts.congested;
          // Typical traffic needs a few weeks of history; times without any are left out.
          if (!total) return null;
          const t = new Date(newest.getTime() + minutes * 60_000);
          const kind = traffic.mode;
          return (
            <button
              key={minutes}
              className={`tile${kind === "typical" ? " typical" : ""}${minutes === offset ? " active" : ""}`}
              onClick={() => onPick(minutes)}
              aria-pressed={minutes === offset}
            >
              <span className={`tile-kind kind-${kind === "live" ? "now" : kind}`}>{KIND_LABEL[kind]}</span>
              <span className="tile-time">
                {dayLabel(t, newest, timeZone) === "Today" ? clockLabel(t, timeZone) : `${dayLabel(t, newest, timeZone)} ${clockLabel(t, timeZone)}`}
              </span>
              <span className="tile-value">
                {total ? Math.round((s.counts.free / total) * 100) : "—"}
                <small>% free</small>
              </span>
              <span className="tile-bar" aria-hidden>
                {(["free", "slow", "congested"] as const).map((l) =>
                  s.counts[l] ? <span key={l} style={{ flex: s.counts[l], background: LEVEL_COLORS[l] }} /> : null,
                )}
              </span>
              <span className="tile-sub">
                {s.counts.congested.toLocaleString()} congested · {s.counts.slow.toLocaleString()} slow
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

const ICONS: Record<string, string> = {
  pulse: "M3 12h4l3-8 4 16 3-8h4",
  trend: "M3 17l6-6 4 4 8-8M15 7h6v6",
  check: "M20 6 9 17l-5-5",
};

function Feature({ title, icon, children }: { title: string; icon: string; children: React.ReactNode }) {
  return (
    <div className="feature">
      <span className="feature-icon" aria-hidden>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d={ICONS[icon]} />
        </svg>
      </span>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
