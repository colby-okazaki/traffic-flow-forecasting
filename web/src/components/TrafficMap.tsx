import { useEffect, useMemo, useRef, useState } from "react";
import { CircleMarker, MapContainer, Pane, Polyline, TileLayer, Tooltip, useMap, useMapEvents } from "react-leaflet";
import type { Sensor, SensorTraffic, Traffic } from "../api";
import { LEVEL_COLORS, LEVEL_LABELS } from "../congestion";
import { RoadShield } from "./Brand";
import { buildRoadLines, coreBounds, offsetLine, parseRoadShapes, sideOf, type RoadLine, type RoadShapes } from "../roads";

interface Props {
  /** The region shown; the map fits its sensors when it changes. */
  region: string;
  /** Every sensor of the region, measuring or not: together they trace the roads. */
  sensors: Sensor[];
  traffic: Traffic | null;
  onSelect: (id: string) => void;
  timeZone: string;
}

const LOS_ANGELES: [number, number] = [34.05, -118.25];
const NO_DATA_COLOR = "#a3abb8";
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services";
const ROADS_CREDIT = 'Road shapes &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/** Basemaps to choose from, like a map site's map types. Labels of the plain ones are drawn above the traffic lines. */
export type BasemapId = "terrain" | "satellite";
interface Basemap {
  label: string;
  url: string;
  labels?: string;
  maxNativeZoom: number;
  className?: string;
  attribution: string;
}

function basemaps(): Record<BasemapId, Basemap> {
  return {
    terrain: {
      label: "Terrain",
      url: `${ESRI}/World_Topo_Map/MapServer/tile/{z}/{y}/{x}`,
      maxNativeZoom: 19,
      // Slightly muted, so the map's own road colours do not compete with the traffic colours.
      className: "basemap-terrain",
      attribution: `Tiles &copy; <a href="https://www.esri.com/">Esri</a> and its data providers &middot; ${ROADS_CREDIT}`,
    },
    satellite: {
      label: "Satellite",
      url: `${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
      labels: `${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`,
      maxNativeZoom: 19,
      attribution: `Imagery &copy; <a href="https://www.esri.com/">Esri</a>, Maxar, Earthstar Geographics &middot; ${ROADS_CREDIT}`,
    },
  };
}

const BASEMAP_KEY = "traffic-map-basemap";

function useBasemap(): [BasemapId, (id: BasemapId) => void] {
  const [id, setId] = useState<BasemapId>(() => {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem(BASEMAP_KEY) : null;
    return saved === "satellite" ? saved : "terrain";
  });
  const choose = (next: BasemapId) => {
    setId(next);
    try {
      localStorage.setItem(BASEMAP_KEY, next);
    } catch {
      // Private browsing: the choice just is not remembered.
    }
  };
  return [id, choose];
}

const DIRECTIONS: Record<string, string> = {
  N: "Northbound",
  S: "Southbound",
  E: "Eastbound",
  W: "Westbound",
};

const prefersDark = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;

/** "I-405 Northbound: Wilshire Blvd" -> "Wilshire Blvd". */
const placeOf = (s: Sensor) => s.name.split(": ").slice(1).join(": ") || s.name;

/** Fits the map to the sensors once per region, so live updates never move the map under the user. */
function FitOnce({ sensors, region }: { sensors: Sensor[]; region: string }) {
  const map = useMap();
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    if (sensors.length === 0 || fitted.current === region) return;
    fitted.current = region;
    map.fitBounds(coreBounds(sensors), { padding: [16, 16], maxZoom: 12 });
  }, [map, sensors, region]);
  return null;
}

/**
 * Scrolling the page over the map should scroll the page, so the wheel zooms only after the map is
 * clicked, until the pointer leaves it (the way embedded maps behave).
 */
function WheelZoomOnClick() {
  const map = useMap();
  useMapEvents({
    click: () => map.scrollWheelZoom.enable(),
    mouseout: () => map.scrollWheelZoom.disable(),
  });
  return null;
}

/** Lines are offset in screen pixels, so they are recomputed when the zoom changes. */
function useZoom() {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) });
  return zoom;
}

function whenText(t: SensorTraffic, traffic: Traffic, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  });
  const when = fmt.format(new Date(t.time));
  if (t.estimated) return `Caltrans estimate for ${when}: no detector is measuring nearby`;
  if (t.inferred) return `From the nearest measuring detectors, ${when}; this one is not reporting`;
  switch (traffic.mode) {
    case "live":
      return t.stale ? `Last measured ${when}; not measuring now` : `Measured ${when}`;
    case "history":
      return `Measured ${when}`;
    case "forecast":
      return `Forecast for ${when}`;
    case "typical":
      return `Typical for ${when}, from ${t.samples} past reading${t.samples === 1 ? "" : "s"}${
        t.basis === "any day" ? " at this time on any day" : ""
      }`;
  }
}

function StretchCard({ line, traffic, timeZone }: { line: RoadLine; traffic: Traffic | null; timeZone: string }) {
  const t = line.traffic;
  const same = line.from.id === line.to.id || placeOf(line.from) === placeOf(line.to);
  return (
    <div className="stretch-card">
      <div className="stretch-road">
        <RoadShield road={line.road} /> {DIRECTIONS[line.direction] ?? line.direction}
      </div>
      <div className="stretch-place">{same ? placeOf(line.from) : `${placeOf(line.from)} to ${placeOf(line.to)}`}</div>
      {t && traffic ? (
        <>
          <div className="stretch-speed">
            <span className="level-dot" style={{ background: LEVEL_COLORS[t.level] }} />
            <strong>{t.speedMph === null ? "—" : `${Math.round(t.speedMph)} mph`}</strong>
            <span>{t.speedMph === null && t.flowVph === 0 ? "No vehicles counted" : LEVEL_LABELS[t.level]}</span>
          </div>
          <div className="stretch-meta">
            {[
              t.freeFlowMph !== null ? `Free flow ${Math.round(t.freeFlowMph)} mph` : null,
              t.flowVph !== null ? `${Math.round(t.flowVph).toLocaleString()} veh/h` : null,
              line.from.lanes ? `${line.from.lanes} lanes` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <div className="stretch-meta">{whenText(t, traffic, timeZone)}</div>
          {line.distanceMiles !== null && line.distanceMiles >= 0.25 && (
            <div className="stretch-meta">From the detector {line.distanceMiles.toFixed(1)} mi along the road</div>
          )}
        </>
      ) : (
        <div className="stretch-meta">
          No detector measuring near here
          {traffic?.mode === "typical" ? " in the last 4 weeks" : ""}
        </div>
      )}
    </div>
  );
}

function RoadLayer({
  lines,
  traffic,
  timeZone,
  onSelect,
  dark,
}: {
  lines: RoadLine[];
  traffic: Traffic | null;
  timeZone: string;
  onSelect: (id: string) => void;
  dark: boolean;
}) {
  const map = useMap();
  const zoom = useZoom();
  // Zoomed out, the two directions of a freeway are drawn as one line (the slower on top); zoomed in,
  // side by side with a white edge, the way traffic maps show them.
  const split = zoom >= 12;
  const px = zoom >= 14 ? 4.5 : zoom >= 13 ? 3.5 : split ? 2.5 : 0;
  const weight = zoom >= 14 ? 6 : zoom >= 13 ? 5 : split ? 4 : zoom >= 10 ? 3 : 2;
  const shifted = useMemo(
    () =>
      lines.map((line) => {
        const screen = line.points.map((p) => map.project(p, zoom));
        const moved = offsetLine(screen, px * sideOf(line.direction));
        return moved.map((p) => {
          const ll = map.unproject([p.x, p.y], zoom);
          return [ll.lat, ll.lng] as [number, number];
        });
      }),
    [lines, map, zoom, px],
  );
  // Uncoloured roads underneath, then free, slow and congested on top.
  const order = { nodata: 0, unknown: 1, free: 2, slow: 3, congested: 4 };
  const drawn = lines.map((line, i) => ({ line, points: shifted[i] })).sort((a, b) => order[a.line.level] - order[b.line.level]);
  return (
    <>
      {/* A white edge under every coloured line keeps it crisp against the basemap. */}
      {split &&
        drawn
          .filter(({ line }) => line.level !== "nodata")
          .map(({ line, points }) => (
            <Polyline
              key={`${line.key}|casing`}
              positions={points}
              interactive={false}
              pathOptions={{
                color: dark ? "#111827" : "#ffffff",
                weight: weight + 2.5,
                opacity: 0.9,
                lineCap: "round",
                lineJoin: "round",
              }}
            />
          ))}
      {drawn.map(({ line, points }) => (
        <Polyline
          key={`${line.key}|${line.level}`}
          positions={points}
          pathOptions={{
            color: line.level === "nodata" ? NO_DATA_COLOR : LEVEL_COLORS[line.level],
            // Caltrans' estimates mostly follow the usual pattern, so they are drawn fainter than measured traffic.
            weight: line.level === "nodata" || line.traffic?.estimated ? Math.max(2, weight - 1.5) : weight,
            opacity: line.level === "nodata" ? 0.7 : line.traffic?.estimated ? 0.45 : 1,
            lineCap: "round",
            lineJoin: "round",
          }}
          // Estimated and filled-in stations have no measurements to chart, so only measured stretches can be picked.
          eventHandlers={{
            click: () => line.traffic && !line.traffic.estimated && !line.traffic.inferred && onSelect(line.traffic.sensorId),
          }}
        >
          <Tooltip sticky direction="top" offset={[0, -8]} className="stretch-tooltip">
            <StretchCard line={line} traffic={traffic} timeZone={timeZone} />
          </Tooltip>
        </Polyline>
      ))}
    </>
  );
}

function useRoadShapes(region: string): RoadShapes {
  const [shapes, setShapes] = useState<RoadShapes>(new Map());
  useEffect(() => {
    let cancelled = false;
    setShapes(new Map());
    if (!region) return;
    fetch(`/roads/${encodeURIComponent(region)}.json`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => !cancelled && setShapes(parseRoadShapes(json)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [region]);
  return shapes;
}

export function TrafficMap({ region, sensors, traffic, onSelect, timeZone }: Props) {
  const [dark, setDark] = useState(prefersDark);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const update = () => setDark(mq.matches);
    mq?.addEventListener("change", update);
    return () => mq?.removeEventListener("change", update);
  }, []);

  const byId = useMemo(() => new Map((traffic?.sensors ?? []).map((t) => [t.sensorId, t])), [traffic]);
  const shapes = useRoadShapes(region);
  const lines = useMemo(() => buildRoadLines(sensors, byId, shapes), [sensors, byId, shapes]);
  // Regions without postmiles (the synthetic one) cannot be drawn as roads, so their sensors are dots.
  const dots = sensors.filter((s) => s.postmile === null && byId.has(s.id));
  const [basemapId, setBasemap] = useBasemap();
  const maps = basemaps();
  const basemap = maps[basemapId];

  return (
    <>
      <MapContainer center={LOS_ANGELES} zoom={10} maxZoom={18} className="map" scrollWheelZoom={false} preferCanvas>
        <WheelZoomOnClick />
        <TileLayer
          key={`${basemapId}-${dark}`}
          attribution={basemap.attribution}
          url={basemap.url}
          className={basemap.className}
          maxNativeZoom={basemap.maxNativeZoom}
          maxZoom={18}
        />
        {basemap.labels && (
          <Pane name="labels" style={{ zIndex: 450, pointerEvents: "none" }}>
            <TileLayer
              key={`${basemapId}-${dark}-labels`}
              url={basemap.labels}
              maxNativeZoom={basemap.maxNativeZoom}
              maxZoom={18}
            />
          </Pane>
        )}
        <FitOnce sensors={sensors.filter((s) => s.latestReadingAt)} region={region} />
        <RoadLayer lines={lines} traffic={traffic} timeZone={timeZone} onSelect={onSelect} dark={dark} />
        {dots.map((s) => {
          const t = byId.get(s.id)!;
          return (
            <CircleMarker
              key={s.id}
              center={[s.latitude, s.longitude]}
              radius={7}
              pathOptions={{
                color: "#ffffff",
                weight: 1.5,
                fillColor: LEVEL_COLORS[t.level],
                fillOpacity: 0.95,
              }}
              eventHandlers={{ click: () => onSelect(s.id) }}
            >
              <Tooltip direction="top" className="stretch-tooltip">
                <StretchCard
                  line={{
                    key: s.id,
                    road: s.road ?? "",
                    direction: s.direction ?? "",
                    points: [],
                    level: t.level,
                    traffic: t,
                    distanceMiles: 0,
                    from: s,
                    to: s,
                  }}
                  traffic={traffic}
                  timeZone={timeZone}
                />
              </Tooltip>
            </CircleMarker>
          );
        })}
      </MapContainer>
      <div className="basemap-switch" role="radiogroup" aria-label="Map type">
        {(Object.keys(maps) as BasemapId[]).map((id) => (
          <button
            key={id}
            role="radio"
            aria-checked={id === basemapId}
            className={id === basemapId ? "active" : ""}
            onClick={() => setBasemap(id)}
          >
            {maps[id].label}
          </button>
        ))}
      </div>
    </>
  );
}
