import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type FeedStatus, type ModelSummary, type Sensor, type Traffic } from "./api";
import { SiteFooter, SiteHeader } from "./components/SiteChrome";
import { TimeBar } from "./components/TimeBar";
import { TrafficMap } from "./components/TrafficMap";
import { sortModels } from "./models";
import { AboutPage, AccuracyPage } from "./pages/InfoPages";
import { OverviewPanel, type OutlookEntry } from "./pages/OverviewPanel";
import { StationPage } from "./pages/StationPage";
import { REGION_ORDER, REGIONS, regionFor, shownSources } from "./regions";
import { navigate, useRoute } from "./router";
import { DAY_MINUTES } from "./timeline";

/** How often live data and feed health are refreshed. */
const REFRESH_MS = 60_000;
const FEED_WINDOW_HOURS = 24;
/** The network outlook: the model's next hour, then typical traffic later today and tomorrow. */
const OUTLOOK_MINUTES = [0, 60, 180, 360, DAY_MINUTES];

export default function App() {
  const route = useRoute();
  const [sensors, setSensors] = useState<Sensor[]>([]);
  const [sensorsLoaded, setSensorsLoaded] = useState(false);
  const [source, setSource] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [feeds, setFeeds] = useState<FeedStatus[] | null>(null);
  const [models, setModels] = useState<ModelSummary[]>([]);
  const [canRunModels, setCanRunModels] = useState(false);
  const [liveTraffic, setLiveTraffic] = useState<Traffic | null>(null);
  const [mapTraffic, setMapTraffic] = useState<Traffic | null>(null);
  const [trafficError, setTrafficError] = useState<string | null>(null);
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [outlook, setOutlook] = useState<Record<number, Traffic>>({});
  // The map's time, in minutes after the newest reading, and the centre of its slider in days.
  const [offset, setOffset] = useState(0);
  const [centerDays, setCenterDays] = useState(0);
  // A detector pointed at in a list, outlined on the map.
  const [hoverId, setHoverId] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);

  const loadSensors = useCallback(async () => {
    try {
      const list = await api.sensors();
      setSensors(list);
      setNow(Date.now());
      setError(null);
      // Open on the live region when it has data, otherwise the first region that does.
      setSource((cur) => {
        if (cur) return cur;
        const withData = new Set(shownSources([...new Set(list.filter((x) => x.latestReadingAt).map((x) => x.source))]));
        return REGION_ORDER.find((r) => withData.has(r)) ?? list[0]?.source ?? null;
      });
    } catch (e) {
      setError(`Traffic data is unavailable right now (${(e as Error).message}). It will be retried automatically.`);
    } finally {
      setSensorsLoaded(true);
    }
  }, []);

  // Feed health is secondary, so a failure here leaves the rest of the site alone.
  const loadFeeds = useCallback(async () => {
    try {
      setFeeds(await api.feeds(FEED_WINDOW_HOURS));
    } catch {
      setFeeds(null);
    }
  }, []);

  useEffect(() => {
    api
      .models()
      .then((list) => setModels(sortModels(list)))
      .catch(() => setModels([]));
    // On-request forecasts need the model service, which the hosted site runs without.
    api
      .health()
      .then((h) => setCanRunModels(h.ml === "ok"))
      .catch(() => setCanRunModels(false));
  }, []);

  useEffect(() => {
    void loadSensors();
    void loadFeeds();
    const timer = setInterval(() => {
      void loadSensors();
      void loadFeeds();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadSensors, loadFeeds]);

  // The map shows speed, so it uses the learned speed model once there is one.
  const mapModel = models.some((m) => m.name === "xgboost" && m.target === "speed") ? "xgboost" : "baseline";
  const regionSensors = useMemo(() => sensors.filter((x) => x.source === source), [sensors, source]);
  const region = regionFor(source ?? "");
  const timeZone = region.timeZone;
  const newestIso = regionSensors.reduce<string | null>(
    (max, s) => (s.latestReadingAt && (!max || s.latestReadingAt > max) ? s.latestReadingAt : max),
    null,
  );
  const newest = useMemo(() => (newestIso ? new Date(newestIso) : null), [newestIso]);

  // Live traffic: refreshed whenever a newer reading arrives.
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    api
      .traffic(source, mapModel)
      .then((t) => {
        if (cancelled) return;
        setLiveTraffic(t);
        setTrafficError(null);
      })
      .catch((e) => !cancelled && setTrafficError(`Traffic is unavailable: ${(e as Error).message}`));
    return () => {
      cancelled = true;
    };
  }, [source, mapModel, newestIso]);

  // Another time on the map. Dragging the slider asks for many times; only the one it stops on is loaded,
  // and an answer that arrives after the time has changed again is dropped.
  useEffect(() => {
    if (!source || offset === 0 || !newestIso) {
      setMapTraffic(null);
      return;
    }
    const at = new Date(Date.parse(newestIso) + offset * 60_000).toISOString();
    let cancelled = false;
    const timer = setTimeout(() => {
      setTrafficLoading(true);
      api
        .traffic(source, mapModel, at)
        .then((t) => {
          if (cancelled) return;
          setMapTraffic(t);
          setTrafficError(null);
        })
        .catch((e) => !cancelled && setTrafficError(`Traffic is unavailable: ${(e as Error).message}`))
        .finally(() => !cancelled && setTrafficLoading(false));
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setTrafficLoading(false);
    };
  }, [source, mapModel, offset, newestIso]);

  // The network outlook, once per new reading and only where it is shown.
  useEffect(() => {
    if (!source || !newestIso || route.page !== "map") return;
    let cancelled = false;
    void Promise.all(
      OUTLOOK_MINUTES.filter((m) => m !== 0).map((m) =>
        api
          .traffic(source, mapModel, new Date(Date.parse(newestIso) + m * 60_000).toISOString())
          .then((t) => [m, t] as const)
          .catch(() => null),
      ),
    ).then((results) => {
      if (!cancelled) setOutlook(Object.fromEntries(results.filter((r) => r !== null)));
    });
    return () => {
      cancelled = true;
    };
  }, [source, mapModel, newestIso, route.page]);

  // A new detector, or back to the overview, starts at the top of the panel.
  const panelKey = route.page === "station" ? route.id : route.page;
  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0 });
    setHoverId(null);
  }, [panelKey]);

  const traffic = offset === 0 ? liveTraffic : mapTraffic;
  const outlookEntries: OutlookEntry[] = OUTLOOK_MINUTES.map((m) => ({ minutes: m, traffic: m === 0 ? liveTraffic : (outlook[m] ?? null) }));
  const sources = shownSources(
    REGION_ORDER.filter((r) => sensors.some((x) => x.source === r)).concat([...new Set(sensors.map((x) => x.source))].filter((r) => !REGIONS[r])),
  );

  const onMap = route.page === "map" || route.page === "station";
  const changeTime = (o: number, c: number) => {
    setOffset(o);
    setCenterDays(c);
  };

  const header = <SiteHeader route={route} sensors={regionSensors} newestIso={newestIso} live={region.live} now={now} />;
  const errorBanner = error && (
    <div className="error" role="alert">
      {error}
    </div>
  );

  if (!onMap) {
    return (
      <div className="doc-shell">
        {header}
        {errorBanner && <div className="container">{errorBanner}</div>}
        {route.page === "accuracy" && <AccuracyPage models={models} mapModel={mapModel} />}
        {route.page === "about" && <AboutPage feeds={feeds} feedHours={FEED_WINDOW_HOURS} now={now} />}
        <SiteFooter />
      </div>
    );
  }

  return (
    <div className="app-shell">
      {header}
      <div className="workspace">
        <aside className="side-panel" ref={panelRef} aria-label={route.page === "station" ? "Detector" : "Overview"}>
          {errorBanner}
          {sources.length > 1 && (
            <label className="region-select">
              <span>Region</span>
              <select
                value={source ?? ""}
                onChange={(e) => {
                  setSource(e.target.value);
                  changeTime(0, 0);
                }}
              >
                {sources.map((r) => (
                  <option key={r} value={r}>
                    {regionFor(r).label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {route.page === "station" ? (
            <StationPage
              id={route.id}
              sensors={regionSensors.length ? regionSensors : sensors}
              traffic={liveTraffic}
              models={models}
              timeZone={timeZone}
              live={region.live}
              now={now}
              canRunModels={canRunModels}
              attribution={region.attribution}
              loaded={sensorsLoaded}
              onHover={setHoverId}
            />
          ) : (
            <OverviewPanel
              sensors={regionSensors}
              traffic={traffic}
              newest={newest}
              offset={offset}
              onTimeChange={changeTime}
              timeZone={timeZone}
              outlook={outlookEntries}
              notice={region.devOnly ? region.attribution : undefined}
              onHover={setHoverId}
            />
          )}
        </aside>
        <main className="map-area" aria-label="Traffic map">
          <TrafficMap
            region={source ?? ""}
            sensors={regionSensors}
            traffic={traffic}
            onSelect={(id) => navigate({ page: "station", id })}
            timeZone={timeZone}
            selectedId={route.page === "station" ? route.id : null}
            hoverId={hoverId}
          />
          <TimeBar
            newest={newest}
            offset={offset}
            centerDays={centerDays}
            onChange={changeTime}
            traffic={traffic}
            loading={trafficLoading}
            error={trafficError}
            timeZone={timeZone}
          />
        </main>
      </div>
    </div>
  );
}
