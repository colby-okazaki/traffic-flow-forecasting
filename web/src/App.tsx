import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Comparison, type FeedStatus, type ModelSummary, type Sensor } from "./api";
import { FeedStatusPanel } from "./components/FeedStatusPanel";
import { ForecastChart } from "./components/ForecastChart";
import { ModelScoresPanel } from "./components/ModelScoresPanel";
import { SensorMap } from "./components/SensorMap";
import { timeAgo } from "./format";
import { modelLabel, sortModels, trainedOnWindow } from "./models";
import { REGION_ORDER, REGIONS, regionFor } from "./regions";

const HORIZONS = [15, 30, 60];

/** How often live data, forecasts and feed health are refreshed. */
const REFRESH_MS = 60_000;
const FEED_WINDOW_HOURS = 24;

export default function App() {
  const [sensors, setSensors] = useState<Sensor[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [horizon, setHorizon] = useState(15);
  const [hours, setHours] = useState(24);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feeds, setFeeds] = useState<FeedStatus[] | null>(null);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [model, setModel] = useState("baseline");

  const loadSensors = useCallback(async () => {
    try {
      const list = await api.sensors();
      setSensors(list);
      setNow(Date.now());
      // Open on the live region when it has data, otherwise the first region that does.
      setSource((cur) => {
        if (cur) return cur;
        const withData = new Set(list.filter((x) => x.latestReadingAt).map((x) => x.source));
        return REGION_ORDER.find((r) => withData.has(r)) ?? list[0]?.source ?? null;
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  // Feed health is secondary, so a failure here leaves the rest of the dashboard alone.
  const loadFeeds = useCallback(async () => {
    try {
      setFeeds(await api.feeds(FEED_WINDOW_HOURS));
      setNow(Date.now());
    } catch {
      setFeeds(null);
    }
  }, []);

  // Show the learned model by default once one has been trained.
  useEffect(() => {
    api
      .models()
      .then((list) => {
        const sorted = sortModels(list);
        setModels(sorted);
        if (sorted.some((m) => m.name === "xgboost")) setModel("xgboost");
      })
      .catch(() => setModels([]));
  }, []);

  useEffect(() => {
    void loadSensors();
    void loadFeeds();
    const timer = setInterval(() => void loadFeeds(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadSensors, loadFeeds]);

  const sources = REGION_ORDER.filter((r) => sensors.some((x) => x.source === r)).concat(
    [...new Set(sensors.map((x) => x.source))].filter((r) => !REGIONS[r]),
  );
  const visible = useMemo(() => sensors.filter((x) => x.source === source), [sensors, source]);
  const region = regionFor(source ?? "");

  // Keep the selection inside the current region.
  useEffect(() => {
    if (visible.length && !visible.some((x) => x.id === selectedId)) setSelectedId(visible[0].id);
  }, [visible, selectedId]);

  const load = useCallback(async () => {
    if (!selectedId) return;
    try {
      setError(null);
      setComparison(await api.comparison(selectedId, hours, horizon, model));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [selectedId, hours, horizon, model]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live regions: pick up new readings and forecasts as they land.
  useEffect(() => {
    if (!region.live) return;
    const timer = setInterval(() => {
      void loadSensors();
      void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [region.live, load, loadSensors]);

  async function runAction(label: string, action: (id: string) => Promise<unknown>) {
    if (!selectedId) return;
    setBusy(label);
    try {
      await action(selectedId);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const selected = visible.find((s) => s.id === selectedId);
  const timeZone = region.timeZone;
  const dateTimeFmt = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short",
  });
  const m = comparison?.metrics;
  const scored = models.find((x) => x.metrics.horizons);
  const trainedThrough = trainedOnWindow(
    models.find((x) => x.name === model),
    selected,
    hours,
  );

  return (
    <div className="layout">
      <header className="header">
        <div>
          <h1>Traffic Flow Forecasting</h1>
          <p className="muted">Short-term traffic flow forecasting</p>
        </div>
        {sources.length > 1 && (
          <div className="tabs" role="tablist" aria-label="Region">
            {sources.map((r) => (
              <button
                key={r}
                role="tab"
                aria-selected={r === source}
                className={r === source ? "tab active" : "tab"}
                onClick={() => setSource(r)}
              >
                {regionFor(r).live && <span className="live-dot" aria-hidden />}
                {regionFor(r).label}
              </button>
            ))}
          </div>
        )}
      </header>

      {error && <div className="error">{error}</div>}

      <section className="panel map-panel">
        <SensorMap sensors={visible} selectedId={selectedId} onSelect={setSelectedId} />
      </section>

      <section className="panel">
        <div className="toolbar">
          <div>
            <h2>{selected?.name ?? "Select a sensor"}</h2>
            {selected && (
              <p className="muted">
                {[
                  selected.road,
                  selected.lanes ? `${selected.lanes} lanes` : null,
                  selected.latestReadingAt
                    ? region.live
                      ? `latest reading ${timeAgo(selected.latestReadingAt, now)}`
                      : `data through ${dateTimeFmt.format(new Date(selected.latestReadingAt))}`
                    : "no data yet",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
          <div className="controls">
            {models.length > 1 && (
              <label>
                Model
                <select value={model} onChange={(e) => setModel(e.target.value)}>
                  {models.map((x) => (
                    <option key={x.name} value={x.name}>
                      {modelLabel(x.name)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Window
              <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                <option value={6}>6 h</option>
                <option value={24}>24 h</option>
                <option value={72}>3 days</option>
                <option value={168}>7 days</option>
              </select>
            </label>
            <label>
              Horizon
              <select value={horizon} onChange={(e) => setHorizon(Number(e.target.value))}>
                {HORIZONS.map((h) => (
                  <option key={h} value={h}>
                    {h} min
                  </option>
                ))}
              </select>
            </label>
            <button
              className="secondary"
              onClick={() => runAction("backtest", (id) => api.backfill(id, hours, HORIZONS, model))}
              disabled={!selectedId || busy !== null}
              title="Replay the model over this window as if it were live, then score it against what actually happened"
            >
              {busy === "backtest" ? "Backtesting…" : "Backtest window"}
            </button>
            <button
              onClick={() => runAction("forecast", (id) => api.forecast(id, HORIZONS, model))}
              disabled={!selectedId || busy !== null}
            >
              {busy === "forecast" ? "Forecasting…" : "Forecast next hour"}
            </button>
          </div>
        </div>

        <div className="metrics">
          <Metric label="MAE" value={m?.mae} unit="veh/h" />
          <Metric label="RMSE" value={m?.rmse} unit="veh/h" />
          <Metric label="MAPE" value={m?.mape} unit="%" />
          <Metric label="Scored points" value={m?.n} />
        </div>

        <ForecastChart points={comparison?.points ?? []} timeZone={timeZone} />
        {trainedThrough && (
          <p className="note-warn" role="note">
            This {modelLabel(model)} version was trained on data up to {dateTimeFmt.format(trainedThrough)}, which includes
            this window, so these scores are in-sample. The model accuracy table below shows how it does on data it never saw.
          </p>
        )}
        {region.live && (
          <p className="muted attribution">
            Forecasts are made automatically every time a new 5-minute reading arrives, and are scored once the real traffic
            catches up.
          </p>
        )}
        {region.attribution && <p className="muted attribution">{region.attribution}</p>}
      </section>

      {scored && <ModelScoresPanel model={scored} />}

      {feeds && <FeedStatusPanel feeds={feeds} hours={FEED_WINDOW_HOURS} now={now} />}
    </div>
  );
}

function Metric({ label, value, unit }: { label: string; value: number | null | undefined; unit?: string }) {
  return (
    <div className="metric">
      <span className="muted">{label}</span>
      <strong>
        {value === null || value === undefined ? "—" : value.toLocaleString()}
        {value !== null && value !== undefined && unit ? <small> {unit}</small> : null}
      </strong>
    </div>
  );
}
