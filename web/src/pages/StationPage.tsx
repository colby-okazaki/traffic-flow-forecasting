import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, UNITS, type Comparison, type ModelSummary, type Outlook, type Sensor, type Target, type Traffic } from "../api";
import { DIRECTIONS, LevelPill, placeName, RoadShield } from "../components/Brand";
import { ForecastChart } from "../components/ForecastChart";
import { StretchList } from "../components/StretchList";
import { LEVEL_COLORS, speedRatio } from "../congestion";
import { timeAgo } from "../format";
import { modelLabel, trainedOnWindow } from "../models";
import { alongRoad, forecastTiles, speedOrigin, stoppedSince, type ForecastTile } from "../outlook";
import { href } from "../router";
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
}

export function StationPage({ id, sensors, traffic, models, timeZone, live, now, canRunModels, attribution, loaded }: Props) {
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

  if (!sensor) {
    return (
      <main className="page container">
        <Breadcrumb />
        <div className="card">
          <h1>{loaded ? "Detector not found" : "Loading…"}</h1>
          {loaded && (
            <p className="muted">
              There is no detector with the id “{id}”. <a href={href({ page: "map" })}>Back to the traffic map</a>.
            </p>
          )}
        </div>
      </main>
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
    <main className="page container">
      <Breadcrumb road={`${sensor.road ?? ""} ${direction}`.trim()} />

      <section className="card station-hero">
        <div className="station-title">
          <RoadShield road={sensor.road} large />
          <div>
            <h1>{placeName(sensor.name)}</h1>
            <div className="station-facts">
              <span>
                {sensor.road} {direction}
              </span>
              {sensor.lanes && <span>{sensor.lanes} lanes</span>}
              {sensor.postmile !== null && <span>Postmile {sensor.postmile.toFixed(1)}</span>}
              <span>Detector {sensor.id.replace(/^pems-/, "")}</span>
            </div>
          </div>
        </div>
        <div className="current" aria-live="polite">
          {row?.speedMph !== null && row?.speedMph !== undefined ? (
            <>
              <div className="current-speed">
                <strong>{Math.round(row.speedMph)}</strong>
                <span>mph</span>
              </div>
              <div className="current-line">
                <LevelPill level={row.level} />
                {share !== null && row.freeFlowMph !== null && (
                  <span>
                    {Math.round(share * 100)}% of free flow ({Math.round(row.freeFlowMph)} mph)
                  </span>
                )}
              </div>
              <span className="muted">
                {speedOrigin(row, timeZone)}
                {live && !row.inferred && !row.estimated ? ` (${timeAgo(row.time, now)})` : ""}
                {row.flowVph !== null ? ` · ${row.flowVph.toLocaleString()} vehicles/h` : ""}
              </span>
            </>
          ) : (
            <span className="muted">{traffic ? "No current speed" : "Loading…"}</span>
          )}
        </div>
      </section>

      {error && <div className="error">{error}</div>}

      {stopped && (
        <p className="note-warn" role="note">
          This detector is not measuring right now. Its last reading was {stopped}, so the forecast and chart below start from then:
          “Now” on them means that reading.
        </p>
      )}

      <section className="card" aria-labelledby="strip-heading">
        <div className="card-head">
          <div>
            <h2 id="strip-heading">Next 6 hours</h2>
            <p className="muted">
              {modelLabel(model)} forecast for the next hour, made from the newest reading; after that, the typical {target} at
              this weekday and time over the last {outlook?.typicalDays ?? 28} days.
            </p>
          </div>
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
          <div className="tiles" role="list">
            {tiles.map((t) => (
              <Tile key={t.time} tile={t} unit={unit} timeZone={timeZone} newest={Date.parse(last!.time)} />
            ))}
          </div>
        ) : (
          <p className="muted">{comparison ? "No readings in this window yet." : "Loading…"}</p>
        )}
      </section>

      <section className="card" aria-labelledby="chart-heading">
        <div className="card-head">
          <div>
            <h2 id="chart-heading">Forecast vs. measured</h2>
            <p className="muted">
              Left of Now, the dashed line is what the model forecast {horizon} minutes before each time; right of Now is the
              newest forecast.
            </p>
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
              options={HORIZONS.map((h) => ({ value: String(h), label: `${h} min before` }))}
              onChange={(v) => setHorizon(Number(v))}
            />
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
        </div>
        <ForecastChart
          points={comparison?.points ?? []}
          upcoming={comparison?.upcoming}
          typical={outlook?.points ?? []}
          now={sensor.latestReadingAt ? Date.parse(sensor.latestReadingAt) : null}
          horizon={horizon}
          timeZone={timeZone}
          unit={unit}
        />
        <p className="chart-note">
          <strong>Actual</strong> is what the detector measured. A new forecast is made from every reading, and when its time
          arrives the measured value is drawn next to it. <strong>Typical</strong> is the average at the same weekday and time
          over the last {outlook?.typicalDays ?? 28} days.
        </p>
      </section>

      <div className="two-col">
        <section className="card" aria-labelledby="accuracy-heading">
          <h2 id="accuracy-heading">How accurate it has been here</h2>
          {m && m.n > 0 && m.mae !== null ? (
            <>
              <p className="headline-number" style={{ marginTop: 12 }}>
                Off by <strong>{m.mae.toLocaleString()}</strong> {unit} on average
              </p>
              <p className="muted">
                {modelLabel(model)} forecasts made {horizon} minutes ahead, over the last {WINDOWS.find((w) => w.hours === hours)?.label}{" "}
                ({m.n.toLocaleString()} forecasts).
              </p>
            </>
          ) : (
            <p className="muted" style={{ marginTop: 8 }}>
              No forecasts in this window have reached their time yet. Scores appear once they do.
            </p>
          )}
          <div className="metrics">
            <Metric label="Mean absolute error" value={m?.mae} unit={unit} />
            <Metric label="Root mean square error" value={m?.rmse} unit={unit} />
            <Metric label="Mean absolute % error" value={m?.mape} unit="%" />
            <Metric label="Forecasts scored" value={m?.n} />
          </div>
          {trainedThrough && (
            <p className="note-warn" role="note">
              This {modelLabel(model)} version was trained on data that includes this window, so these scores flatter it. The{" "}
              <a href={href({ page: "accuracy" })}>accuracy page</a> shows how it does on data it never saw.
            </p>
          )}
        </section>

        <section className="card" aria-labelledby="road-heading">
          <h2 id="road-heading">
            Along {sensor.road} {direction}
          </h2>
          <p className="muted">Neighbouring stations in driving order, right now.</p>
          <div style={{ marginTop: 8 }}>
            <StretchList
              rows={road.map((s) => ({ sensorId: s.id, sensor: s, traffic: trafficById.get(s.id) }))}
              currentId={id}
              showRoad={false}
            />
          </div>
        </section>
      </div>

      {canRunModels && (
        <details className="card dev-tools">
          <summary>Developer tools</summary>
          <p className="muted" style={{ marginBottom: 12 }}>
            Run the model on request. Backtest replays it over the chart window as if it were live, then scores it against what
            happened.
          </p>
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

      {attribution && <p className="muted attribution">{attribution}</p>}
    </main>
  );
}

function Breadcrumb({ road }: { road?: string }) {
  return (
    <nav className="breadcrumb" aria-label="Breadcrumb">
      <a href={href({ page: "map" })}>Traffic map</a>
      {road && (
        <>
          <span aria-hidden>›</span>
          <span>{road}</span>
        </>
      )}
    </nav>
  );
}

const KIND: Record<ForecastTile["kind"], string> = { now: "Now", forecast: "Forecast", typical: "Typical" };

function Tile({ tile, unit, timeZone, newest }: { tile: ForecastTile; unit: string; timeZone: string; newest: number }) {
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
    <div className={`tile${tile.kind === "typical" ? " typical" : ""}`} role="listitem">
      <span className={`tile-kind kind-${tile.kind}`}>{KIND[tile.kind]}</span>
      <span className="tile-time">{when}</span>
      <span className="tile-value">
        {Math.round(tile.value).toLocaleString()}
        <small>{unit}</small>
      </span>
      <span className="tile-level" style={{ background: LEVEL_COLORS[tile.level] }} aria-hidden />
      {tile.level !== "unknown" && <span className="tile-sub">{tile.level === "free" ? "Moving freely" : tile.level === "slow" ? "Slow" : "Congested"}</span>}
    </div>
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
      <span>{label}</span>
      <strong>
        {value === null || value === undefined ? "—" : value.toLocaleString()}
        {value !== null && value !== undefined && unit ? <small> {unit}</small> : null}
      </strong>
    </div>
  );
}
