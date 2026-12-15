import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, UNITS, type Comparison, type ModelSummary, type Outlook, type Sensor, type Target, type Traffic } from "../api";
import { CloseIcon, DIRECTIONS, LevelPill, placeName, RoadShield } from "../components/Brand";
import { ForecastChart } from "../components/ForecastChart";
import { StretchList } from "../components/StretchList";
import { LEVEL_COLORS, speedRatio } from "../congestion";
import { timeAgo } from "../format";
import { modelLabel, trainedOnWindow } from "../models";
import { alongRoad, forecastTiles, speedOrigin, stoppedSince, type ForecastTile } from "../outlook";
import { href, navigate } from "../router";
import { clockLabel, dayLabel } from "../timeline";

const HORIZONS = [15, 30, 60];
const REFRESH_MS = 60_000;
const WINDOWS = [
  { hours: 6, label: "6 h" },
  { hours: 24, label: "24 h" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
];

interface Props {
  id: string;
  sensors: Sensor[];
  /** Newest readings for the region, for the current speed and the stations along the road. */
  traffic: Traffic | null;
  models: ModelSummary[];
  timeZone: string;
  live: boolean;
  now: number;
  /** The API has a model service, so forecasts and backtests can be run on request. */
  canRunModels: boolean;
  attribution?: string;
  loaded: boolean;
  onHover: (id: string | null) => void;
}

/** The side panel for one detector: its speed now, forecast, chart and accuracy. The map shows where it is. */
export function StationPage({ id, sensors, traffic, models, timeZone, live, now, canRunModels, attribution, loaded, onHover }: Props) {
  const sensor = sensors.find((s) => s.id === id);
  const [target, setTarget] = useState<Target>("speed");
  const [hours, setHours] = useState(6);
  const [horizon, setHorizon] = useState(15);
  const [model, setModel] = useState("baseline");
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [outlook, setOutlook] = useState<Outlook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const targetModels = useMemo(() => models.filter((m) => m.target === target), [models, target]);
  useEffect(() => {
    if (!targetModels.length) return;
    const learned = targetModels.some((m) => m.name === "xgboost");
    setModel((cur) => (learned && cur === "baseline" ? "xgboost" : targetModels.some((m) => m.name === cur) ? cur : "baseline"));
  }, [targetModels]);

  // Counts loads, so an answer for a detector or option that is no longer shown is dropped when it arrives late.
  const loads = useRef(0);
  const load = useCallback(async () => {
    const current = ++loads.current;
    if (!sensor?.latestReadingAt) return;
    try {
      const [c, o] = await Promise.all([
        api.comparison(id, hours, horizon, model, target),
        // The strip looks six hours ahead; the chart's typical line covers the same span ahead as behind, up to a day.
        api.outlook(id, target, hours, Math.max(6, Math.min(hours, 24))).catch(() => null),
      ]);
      if (current !== loads.current) return;
      setComparison(c);
      setOutlook(o);
      setError(null);
    } catch (e) {
      if (current === loads.current) setError((e as Error).message);
    }
  }, [id, sensor?.latestReadingAt, hours, horizon, model, target]);

  const latestLoad = useRef(load);
  useEffect(() => {
    latestLoad.current = load;
    void load();
  }, [load]);

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [live, load]);

  // A different detector starts from a clean slate.
  useEffect(() => {
    setComparison(null);
    setOutlook(null);
    setError(null);
  }, [id]);

  // Escape closes the detector, like closing a place on a map site.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.key === "Escape" && !["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) navigate({ page: "map" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!sensor) {
    return (
      <div className="panel-body">
        <PanelBar />
        <section className="panel-section">
          <h1 className="panel-title">{loaded ? "Detector not found" : "Loading…"}</h1>
          {loaded && (
            <p className="muted">
              There is no detector with the id “{id}”. <a href={href({ page: "map" })}>Back to the map</a>.
            </p>
          )}
        </section>
      </div>
    );
  }

  const row = traffic?.sensors.find((t) => t.sensorId === id);
  const unit = UNITS[target];
  const actual = (comparison?.points ?? []).filter((p) => p.actual !== null);
  const last = actual.at(-1);
  const tiles = forecastTiles({
    now: last ? { time: Date.parse(last.time), value: last.actual! } : null,
    upcoming: comparison?.upcoming ?? null,
    typical: outlook?.points ?? [],
    freeFlowMph: target === "speed" ? (row?.freeFlowMph ?? null) : null,
    thresholds: traffic?.thresholds ?? { slowBelow: 0.85, congestedBelow: 0.5 },
  });
  const m = comparison?.metrics;
  const trainedThrough = trainedOnWindow(
    models.find((x) => x.name === model && x.target === target),
    sensor,
    hours,
  );
  const road = alongRoad(sensors, id, 4);
  const trafficById = new Map((traffic?.sensors ?? []).map((t) => [t.sensorId, t]));
  const direction = sensor.direction ? DIRECTIONS[sensor.direction] : "";
  const share = row ? speedRatio(row) : null;
  const stopped = stoppedSince(sensor.latestReadingAt, traffic?.newestReadingAt ?? null, traffic?.thresholds.staleAfterMinutes ?? 30, timeZone);

  async function run(label: string, action: () => Promise<unknown>) {
    setBusy(label);
    try {
      await action();
      // The detector or options may have changed while this ran.
      await latestLoad.current();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="panel-body">
      <PanelBar />

      <section className="panel-section station-head">
        <div className="station-title">
          <RoadShield road={sensor.road} large />
          <div>
            <h1 className="panel-title">{placeName(sensor.name)}</h1>
            <p className="panel-sub">
              {[`${sensor.road ?? ""} ${direction}`.trim(), sensor.lanes ? `${sensor.lanes} lanes` : null, sensor.postmile !== null ? `PM ${sensor.postmile.toFixed(1)}` : null, `VDS ${sensor.id.replace(/^pems-/, "")}`]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        </div>
        <div className="current" aria-live="polite">
          {row?.speedMph !== null && row?.speedMph !== undefined ? (
            <>
              <div className="current-speed">
                <strong>{Math.round(row.speedMph)}</strong>
                <span>mph</span>
                <LevelPill level={row.level} />
              </div>
              <p className="current-meta">
                {share !== null && row.freeFlowMph !== null ? `${Math.round(share * 100)}% of free flow (${Math.round(row.freeFlowMph)} mph)` : null}
                {row.flowVph !== null ? `${share !== null ? " · " : ""}${row.flowVph.toLocaleString()} veh/h` : ""}
              </p>
              <p className="current-meta muted">
                {speedOrigin(row, timeZone)}
                {live && !row.inferred && !row.estimated ? ` (${timeAgo(row.time, now)})` : ""}
              </p>
            </>
          ) : (
            <span className="muted">{traffic ? "No current speed" : "Loading…"}</span>
          )}
        </div>
      </section>

      {error && <div className="error panel-section">{error}</div>}

      {stopped && (
        <p className="note-warn" role="note">
          Not measuring right now. Last reading {stopped}; the forecast and chart start from then.
        </p>
      )}

      <section className="panel-section" aria-labelledby="strip-heading">
        <div className="section-row">
          <h2 id="strip-heading" className="section-heading">
            Next 6 hours
          </h2>
          <Segmented
            label="Measure"
            value={target}
            options={[
              { value: "speed", label: "Speed" },
              { value: "flow", label: "Volume" },
            ]}
            onChange={(v) => setTarget(v as Target)}
          />
        </div>
        {tiles.length ? (
          <ol className="forecast-list">
            {tiles.map((t) => (
              <ForecastRow key={t.time} tile={t} unit={unit} timeZone={timeZone} newest={Date.parse(last!.time)} />
            ))}
          </ol>
        ) : (
          <p className="muted">{comparison ? "No readings in this window yet." : "Loading…"}</p>
        )}
        <p className="fine-print">
          {modelLabel(model)} forecast for the next hour, then typical {target === "speed" ? "speed" : "volume"} for the weekday and time.
        </p>
      </section>

      <section className="panel-section" aria-labelledby="chart-heading">
        <div className="section-row">
          <h2 id="chart-heading" className="section-heading">
            Forecast vs. measured
          </h2>
          {targetModels.length > 1 && (
            <label>
              <span className="visually-hidden">Model</span>
              <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
                {targetModels.map((x) => (
                  <option key={x.name} value={x.name}>
                    {modelLabel(x.name)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="chart-options">
          <Segmented
            label="Window"
            value={String(hours)}
            options={WINDOWS.map((w) => ({ value: String(w.hours), label: w.label }))}
            onChange={(v) => setHours(Number(v))}
          />
          <Segmented
            label="Forecast made"
            value={String(horizon)}
            options={HORIZONS.map((h) => ({ value: String(h), label: `${h} min` }))}
            onChange={(v) => setHorizon(Number(v))}
          />
        </div>
        <ForecastChart
          points={comparison?.points ?? []}
          upcoming={comparison?.upcoming}
          typical={outlook?.points ?? []}
          now={sensor.latestReadingAt ? Date.parse(sensor.latestReadingAt) : null}
          horizon={horizon}
          timeZone={timeZone}
          unit={unit}
          height={240}
        />
      </section>

      <section className="panel-section" aria-labelledby="accuracy-heading">
        <h2 id="accuracy-heading" className="section-heading">
          Accuracy here
        </h2>
        {m && m.n > 0 && m.mae !== null ? (
          <p className="headline-number">
            Off by <strong>{m.mae.toLocaleString()}</strong> {unit} on average
            <span className="muted">
              {" "}
              · {horizon} min ahead, last {WINDOWS.find((w) => w.hours === hours)?.label}
            </span>
          </p>
        ) : (
          <p className="muted">No forecasts in this window have reached their time yet.</p>
        )}
        <dl className="metrics">
          <Metric label="MAE" value={m?.mae} unit={unit} />
          <Metric label="RMSE" value={m?.rmse} unit={unit} />
          <Metric label="MAPE" value={m?.mape} unit="%" />
          <Metric label="Scored" value={m?.n} />
        </dl>
        {trainedThrough && (
          <p className="note-warn" role="note">
            This {modelLabel(model)} version was trained on data that includes this window, so these scores flatter it. See{" "}
            <a href={href({ page: "accuracy" })}>accuracy</a> for scores on unseen data.
          </p>
        )}
      </section>

      <section className="panel-section" aria-labelledby="road-heading">
        <h2 id="road-heading" className="section-heading">
          Along {sensor.road} {direction}
        </h2>
        <StretchList
          rows={road.map((s) => ({ sensorId: s.id, sensor: s, traffic: trafficById.get(s.id) }))}
          currentId={id}
          showRoad={false}
          onHover={onHover}
        />
      </section>

      {canRunModels && (
        <details className="panel-section dev-tools">
          <summary>Developer tools</summary>
          <div className="controls">
            <button
              className="secondary"
              disabled={busy !== null}
              onClick={() => run("backtest", () => api.backfill(id, hours, HORIZONS, model, target))}
            >
              {busy === "backtest" ? "Backtesting…" : "Backtest this window"}
            </button>
            <button disabled={busy !== null} onClick={() => run("forecast", () => api.forecast(id, HORIZONS, model, target))}>
              {busy === "forecast" ? "Forecasting…" : "Forecast next hour now"}
            </button>
          </div>
        </details>
      )}

      {attribution && <p className="fine-print panel-section">{attribution}</p>}
    </div>
  );
}

/** Back to the overview, and a close button, at the top of the panel. */
function PanelBar() {
  return (
    <div className="panel-bar">
      <a href={href({ page: "map" })} className="panel-back">
        ‹ All freeways
      </a>
      <a href={href({ page: "map" })} className="icon-button" aria-label="Close detector">
        <CloseIcon />
      </a>
    </div>
  );
}

const KIND: Record<ForecastTile["kind"], string> = { now: "Now", forecast: "Forecast", typical: "Typical" };

function ForecastRow({ tile, unit, timeZone, newest }: { tile: ForecastTile; unit: string; timeZone: string; newest: number }) {
  const t = new Date(tile.time);
  const day = dayLabel(t, new Date(newest), timeZone);
  const when =
    tile.kind === "now"
      ? clockLabel(t, timeZone)
      : tile.kind === "forecast"
        ? tile.minutesAhead < 60
          ? `In ${tile.minutesAhead} min`
          : `In ${tile.minutesAhead / 60} h`
        : `${day === "Today" ? "" : `${day} `}${clockLabel(t, timeZone).replace(":00", "")}`;
  return (
    <li className={`forecast-row kind-${tile.kind}`}>
      <span className="forecast-when">{when}</span>
      <span className="forecast-kind">{KIND[tile.kind]}</span>
      <span className="forecast-level" style={{ background: LEVEL_COLORS[tile.level] }} aria-hidden />
      <span className="forecast-value">
        {Math.round(tile.value).toLocaleString()} <small>{unit}</small>
      </span>
    </li>
  );
}

function Segmented({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Metric({ label, value, unit }: { label: string; value: number | null | undefined; unit?: string }) {
  return (
    <div className="metric">
      <dt>{label}</dt>
      <dd>
        {value === null || value === undefined ? "—" : value.toLocaleString()}
        {value !== null && value !== undefined && unit ? <small> {unit}</small> : null}
      </dd>
    </div>
  );
}
