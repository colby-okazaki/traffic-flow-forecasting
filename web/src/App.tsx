import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Comparison, type Sensor } from "./api";
import { ForecastChart } from "./components/ForecastChart";
import { SensorMap } from "./components/SensorMap";

const HORIZONS = [15, 30, 60];

const LIVE_REFRESH_MS = 60_000;

interface Region {
  label: string;
  /** Traffic patterns only make sense in local clock time (rush hour is 8 a.m. where the road is). */
  timeZone: string;
  live: boolean;
  attribution?: string;
}

const REGIONS: Record<string, Region> = {
  mndot: {
    label: "Minneapolis–St Paul (live)",
    timeZone: "America/Chicago",
    live: true,
    attribution: "Traffic data: Minnesota Department of Transportation, updated every 30 seconds. Times shown in Central time.",
  },
  webtris: {
    label: "London (historical)",
    timeZone: "Europe/London",
    live: false,
    attribution: "Traffic data: National Highways WebTRIS, published under the Open Government Licence. Times shown in UK local time.",
  },
  synthetic: { label: "Synthetic (Los Angeles)", timeZone: "America/Los_Angeles", live: false },
};
const regionFor = (source: string): Region => REGIONS[source] ?? { label: source, timeZone: "UTC", live: false };
const REGION_ORDER = Object.keys(REGIONS);

function minutesAgo(iso: string, now: number) {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  return m < 1 ? "just now" : m < 120 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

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

  useEffect(() => {
    void loadSensors();
  }, [loadSensors]);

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
      setComparison(await api.comparison(selectedId, hours, horizon));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [selectedId, hours, horizon]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live regions: pick up new readings and forecasts as they land.
  useEffect(() => {
    if (!region.live) return;
    const timer = setInterval(() => {
      void loadSensors();
      void load();
    }, LIVE_REFRESH_MS);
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
                      ? `latest reading ${minutesAgo(selected.latestReadingAt, now)}`
                      : `data through ${dateTimeFmt.format(new Date(selected.latestReadingAt))}`
                    : "no data yet",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
          <div className="controls">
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
              onClick={() => runAction("backtest", (id) => api.backfill(id, hours, HORIZONS))}
              disabled={!selectedId || busy !== null}
              title="Replay the model over this window as if it were live, then score it against what actually happened"
            >
              {busy === "backtest" ? "Backtesting…" : "Backtest window"}
            </button>
            <button
              onClick={() => runAction("forecast", (id) => api.forecast(id, HORIZONS))}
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
        {region.live && (
          <p className="muted attribution">
            Forecasts are made automatically every time a new 5-minute reading arrives, and are scored once the real traffic
            catches up.
          </p>
        )}
        {region.attribution && <p className="muted attribution">{region.attribution}</p>}
      </section>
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
