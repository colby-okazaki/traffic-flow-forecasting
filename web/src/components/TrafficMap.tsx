import type { Map as LeafletMap, PointTuple } from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleMarker, MapContainer, Pane, Polyline, TileLayer, Tooltip, useMap, useMapEvents } from "react-leaflet";
import type { Sensor, SensorTraffic, Traffic } from "../api";
import { LEVEL_COLORS, LEVEL_LABELS } from "../congestion";
import { DIRECTIONS, placeName, RoadShield } from "./Brand";
import { buildRoadLines, networkBounds, offsetLine, parseRoadShapes, sideOf, type RoadLine, type RoadShapes } from "../roads";

interface Props {
  /** The region shown; the map fits its sensors when it changes. */
  region: string;
  /** Every sensor of the region, measuring or not: together they trace the roads. */
  sensors: Sensor[];
  traffic: Traffic | null;
  onSelect: (id: string) => void;
  timeZone: string;
  /** The detector being looked at: the map moves to the road it covers and outlines it. */
  selectedId?: string | null;
  /** A detector pointed at in a list: its road is outlined without moving the map. */
  hoverId?: string | null;
}

const LOS_ANGELES: [number, number] = [34.05, -118.25];
const NO_DATA_COLOR = "#a3abb8";
const OUTLINE = "#111827";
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
      label: "Map",
      url: `${ESRI}/World_Topo_Map/MapServer/tile/{z}/{y}/{x}`,
      maxNativeZoom: 19,
      // Muted, so the map's own road colours do not compete with the traffic colours.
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

const prefersDark = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;

/** The stretches a detector's readings colour, or, when it has none at this time, the stretches it ends. */
export function linesOf(id: string, lines: RoadLine[]): RoadLine[] {
  const coloured = lines.filter((l) => l.traffic?.sensorId === id);
  return coloured.length ? coloured : lines.filter((l) => l.from.id === id || l.to.id === id);
}

/**
 * The margins to keep clear when framing part of the map: the legend and map buttons along the top and
 * right, and the time control along the bottom, measured as they are drawn at this window size.
 */
function clearOfOverlays(map: LeafletMap): { paddingTopLeft: PointTuple; paddingBottomRight: PointTuple } {
  const box = map.getContainer().getBoundingClientRect();
  const area = map.getContainer().parentElement;
  const rect = (selector: string) => {
    const r = area?.querySelector(selector)?.getBoundingClientRect();
    return r && r.width > 0 ? r : null;
  };
  const gap = 16;
  const tops = [".map-legend", ".map-controls-top"].map(rect).filter((r) => r !== null);
  const zoom = rect(".map-zoom");
  const timebar = rect(".timebar");
  return {
    paddingTopLeft: [gap, Math.max(gap, ...tops.map((r) => r.bottom - box.top + gap))],
    paddingBottomRight: [zoom ? box.right - zoom.left + gap : gap, timebar ? box.bottom - timebar.top + gap : gap],
  };
}

/** How much of a zoom level the opening view may crop off the far ends of a network taller than the window. */
const CROP_ZOOM = 0.5;

/**
 * The opening view: the network's full width, clear of the controls drawn over the map, with no empty
 * space either side. A network taller than the window (long arms of freeway out to the edges of the
 * region) is cropped at the far end by up to half a zoom level, keeping its southern edge just above
 * the time control.
 */
function frameNetwork(map: LeafletMap, sensors: Sensor[]) {
  const [[south, west], [north, east]] = networkBounds(sensors);
  const {
    paddingTopLeft: [left, top],
    paddingBottomRight: [right, bottom],
  } = clearOfOverlays(map);
  const size = map.getSize();
  const clear = { left, top, right: size.x - right, bottom: size.y - bottom };
  const sw0 = map.project([south, west], 0);
  const ne0 = map.project([north, east], 0);
  const fitWidth = Math.log2((clear.right - clear.left) / Math.max(ne0.x - sw0.x, 1e-9));
  const fitHeight = Math.log2((clear.bottom - clear.top) / Math.max(sw0.y - ne0.y, 1e-9));
  const zoom = Math.floor(Math.min(fitWidth, fitHeight + CROP_ZOOM, 12) * 4) / 4;

  const sw = map.project([south, west], zoom);
  const ne = map.project([north, east], zoom);
  const fitsTall = sw.y - ne.y <= clear.bottom - clear.top;
  // Where the network's centre (or, cropped, its southern edge) goes on screen, and so where the map centres.
  const x = (sw.x + ne.x) / 2 + size.x / 2 - (clear.left + clear.right) / 2;
  const y = fitsTall ? (sw.y + ne.y) / 2 + size.y / 2 - (clear.top + clear.bottom) / 2 : sw.y + size.y / 2 - clear.bottom;
  map.setView(map.unproject([x, y], zoom), zoom, { animate: false });
}

/**
 * Frames the coloured roads once per region, as soon as traffic has coloured them; after that, live updates
 * never move the map under the user. A page opened on a detector goes straight to it instead.
 */
function FitOnce({ sensors, lines, region, skip }: { sensors: Sensor[]; lines: RoadLine[]; region: string; skip: boolean }) {
  const map = useMap();
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    if (sensors.length === 0 || fitted.current === region) return;
    // The stations at the ends of every coloured stretch; a region without drawn roads is framed by its sensors.
    const ends = lines.filter((l) => l.level !== "nodata").flatMap((l) => [l.from, l.to]);
    if (lines.length > 0 && ends.length === 0) return; // wait for traffic to colour the roads
    fitted.current = region;
    if (!skip) frameNetwork(map, ends.length ? [...new Set(ends)] : sensors);
  }, [map, sensors, lines, region, skip]);
  return null;
}

/** Moves the map to a newly selected detector's stretch of road, once per selection. */
function FocusOnSelection({ id, sensors, lines }: { id: string | null; sensors: Sensor[]; lines: RoadLine[] }) {
  const map = useMap();
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!id) {
      done.current = null;
      return;
    }
    const sensor = sensors.find((s) => s.id === id);
    // A detector on a drawn road waits for its road's lines, so the map frames the whole stretch.
    if (done.current === id || !sensor || (sensor.postmile !== null && lines.length === 0)) return;
    done.current = id;
    const points = linesOf(id, lines).flatMap((l) => l.points);
    const padding = clearOfOverlays(map);
    if (points.length >= 2) map.flyToBounds(points, { ...padding, maxZoom: 13, duration: 0.6 });
    else map.flyTo([sensor.latitude, sensor.longitude], 13, { duration: 0.6 });
  }, [id, sensors, lines, map]);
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
  const same = line.from.id === line.to.id || placeName(line.from.name) === placeName(line.to.name);
  return (
    <div className="stretch-card">
      <div className="stretch-road">
        <RoadShield road={line.road} /> {DIRECTIONS[line.direction] ?? line.direction}
      </div>
      <div className="stretch-place">
        {same ? placeName(line.from.name) : `${placeName(line.from.name)} to ${placeName(line.to.name)}`}
      </div>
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

const lineColor = (line: RoadLine) => (line.level === "nodata" ? NO_DATA_COLOR : LEVEL_COLORS[line.level]);

function RoadLayer({
  lines,
  traffic,
  timeZone,
  onSelect,
  dark,
  selected,
  focus,
}: {
  lines: RoadLine[];
  traffic: Traffic | null;
  timeZone: string;
  onSelect: (id: string) => void;
  dark: boolean;
  /** A detector is selected, so the rest of the network is drawn fainter. */
  selected: boolean;
  /** The detector whose stretch is outlined: the selected one, or the one pointed at in a list. */
  focus: Sensor | null;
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
  const focusKeys = new Set(focus ? linesOf(focus.id, lines).map((l) => l.key) : []);
  const focused = drawn.filter(({ line }) => focusKeys.has(line.key));
  const fade = selected ? 0.35 : 1;
  return (
    <>
      {/* A white edge under every coloured line keeps it crisp against the basemap. Its own pane keeps it
          underneath, however the lines are added and removed as the zoom changes. */}
      <Pane name="casing" style={{ zIndex: 390, pointerEvents: "none" }}>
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
                  opacity: 0.9 * fade,
                  lineCap: "round",
                  lineJoin: "round",
                }}
              />
            ))}
      </Pane>
      {drawn.map(({ line, points }) => (
        <Polyline
          key={`${line.key}|${line.level}`}
          positions={points}
          pathOptions={{
            color: lineColor(line),
            // Caltrans' estimates mostly follow the usual pattern, so they are drawn fainter than measured traffic.
            weight: line.level === "nodata" || line.traffic?.estimated ? Math.max(2, weight - 1.5) : weight,
            opacity: (line.level === "nodata" ? 0.7 : line.traffic?.estimated ? 0.45 : 1) * fade,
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
      {/* The stretch being looked at: a dark outline and a white edge around a thicker line, above everything else.
          The pane stays mounted: a removed and re-added pane would leave Leaflet drawing on a detached canvas. */}
      <Pane name="focus" style={{ zIndex: 460, pointerEvents: "none" }}>
        {focus && (
          <>
            {focused.map(({ line, points }) => (
              <Polyline
                key={`${line.key}|outline`}
                positions={points}
                interactive={false}
                pathOptions={{
                  color: OUTLINE,
                  weight: weight + 9,
                  opacity: 0.85,
                  lineCap: "round",
                  lineJoin: "round",
                }}
              />
            ))}
            {focused.map(({ line, points }) => (
              <Polyline
                key={`${line.key}|edge`}
                positions={points}
                interactive={false}
                pathOptions={{
                  color: "#ffffff",
                  weight: weight + 5,
                  opacity: 1,
                  lineCap: "round",
                  lineJoin: "round",
                }}
              />
            ))}
            {focused.map(({ line, points }) => (
              <Polyline
                key={`${line.key}|focus|${line.level}`}
                positions={points}
                interactive={false}
                pathOptions={{
                  color: lineColor(line),
                  weight: weight + 2,
                  opacity: 1,
                  lineCap: "round",
                  lineJoin: "round",
                }}
              />
            ))}
            <CircleMarker
              key={focus.id}
              center={[focus.latitude, focus.longitude]}
              radius={6}
              interactive={false}
              pathOptions={{
                color: OUTLINE,
                weight: 3,
                fillColor: "#ffffff",
                fillOpacity: 1,
              }}
            >
              {selected && (
                <Tooltip permanent direction="right" offset={[12, 0]} className="focus-label">
                  <RoadShield road={focus.road} />
                  <span>
                    {placeName(focus.name)}
                    {focus.direction ? ` · ${DIRECTIONS[focus.direction] ?? focus.direction}` : ""}
                  </span>
                </Tooltip>
              )}
            </CircleMarker>
          </>
        )}
      </Pane>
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

export function TrafficMap({ region, sensors, traffic, onSelect, timeZone, selectedId = null, hoverId = null }: Props) {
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
  const focusId = hoverId ?? selectedId;
  const focus = focusId ? (sensors.find((s) => s.id === focusId) ?? null) : null;
  const [map, setMap] = useState<LeafletMap | null>(null);

  return (
    <>
      <MapContainer
        center={LOS_ANGELES}
        zoom={10}
        zoomSnap={0.25}
        maxZoom={18}
        className="map"
        zoomControl={false}
        preferCanvas
        ref={setMap}
      >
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
        <FitOnce sensors={sensors.filter((s) => s.latestReadingAt)} lines={lines} region={region} skip={selectedId !== null} />
        <FocusOnSelection id={selectedId} sensors={sensors} lines={lines} />
        <RoadLayer
          lines={lines}
          traffic={traffic}
          timeZone={timeZone}
          onSelect={onSelect}
          dark={dark}
          selected={selectedId !== null}
          focus={focus}
        />
        {dots.map((s) => {
          const t = byId.get(s.id)!;
          return (
            <CircleMarker
              key={s.id}
              center={[s.latitude, s.longitude]}
              radius={s.id === focusId ? 9 : 7}
              pathOptions={{
                color: s.id === focusId ? OUTLINE : "#ffffff",
                weight: s.id === focusId ? 3 : 1.5,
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
      <div className="map-controls map-controls-top">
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
      </div>
      <div className="map-zoom" role="group" aria-label="Zoom">
        <button aria-label="Zoom in" onClick={() => map?.zoomIn()}>
          +
        </button>
        <button aria-label="Zoom out" onClick={() => map?.zoomOut()}>
          −
        </button>
      </div>
      <div className="map-legend" aria-label="Legend">
        {(["free", "slow", "congested"] as const).map((l) => (
          <span key={l} className="legend-item">
            <span className="legend-line" style={{ background: LEVEL_COLORS[l] }} />
            {l === "free" ? "Fast" : l === "slow" ? "Slow" : "Stop and go"}
          </span>
        ))}
        <span className="legend-item" title="Caltrans estimate: no detector measuring nearby">
          <span className="legend-line estimate" style={{ background: LEVEL_COLORS.free }} />
          Estimate
        </span>
        <span className="legend-item">
          <span className="legend-line nodata" />
          No data
        </span>
      </div>
    </>
  );
}
