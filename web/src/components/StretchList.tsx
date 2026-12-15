import type { Sensor, SensorTraffic } from "../api";
import { LEVEL_COLORS, speedRatio } from "../congestion";
import { href } from "../router";
import { DIRECTIONS, placeName, RoadShield } from "./Brand";

interface Row {
  sensor: Sensor | undefined;
  sensorId: string;
  traffic: SensorTraffic | undefined;
}

interface Props {
  rows: Row[];
  currentId?: string;
  showRoad?: boolean;
  /** Called with a detector while the pointer or focus is on its row, and with null when it leaves. */
  onHover?: (id: string | null) => void;
}

/** Stretches of road with their speed; each one with a detector links to its page. */
export function StretchList({ rows, currentId, showRoad = true, onHover }: Props) {
  return (
    <ol className="stretch-list" onMouseLeave={() => onHover?.(null)}>
      {rows.map(({ sensor, sensorId, traffic: t }) => {
        const share = t ? speedRatio(t) : null;
        const content = (
          <>
            <span className="level-bar" style={{ background: LEVEL_COLORS[t?.level ?? "unknown"] }} aria-hidden />
            {showRoad && <RoadShield road={sensor?.road ?? null} />}
            <span className="stretch-row-name">
              <strong>
                {sensor ? placeName(sensor.name) : sensorId}
                {t?.estimated && <span className="est-tag">est.</span>}
              </strong>
              <span>{sensor?.direction ? DIRECTIONS[sensor.direction] : ""}</span>
            </span>
            <span className="stretch-row-speed">
              {t?.speedMph !== null && t?.speedMph !== undefined ? (
                <>
                  <strong>{Math.round(t.speedMph)}</strong> mph
                  {share !== null && <small>{Math.round(share * 100)}% of free flow</small>}
                </>
              ) : (
                <span className="muted">No speed</span>
              )}
            </span>
          </>
        );
        const className = sensorId === currentId ? "stretch-row is-current" : "stretch-row";
        const hover = {
          onMouseEnter: () => onHover?.(sensorId),
          onFocus: () => onHover?.(sensorId),
          onBlur: () => onHover?.(null),
        };
        // Caltrans estimates have no history of their own, so they have no page.
        return (
          <li key={sensorId}>
            {sensor?.latestReadingAt && !t?.estimated && sensorId !== currentId ? (
              <a className={className} href={href({ page: "station", id: sensorId })} {...hover}>
                {content}
              </a>
            ) : (
              <div
                className={className}
                title={t?.estimated ? "Caltrans estimate: this detector was not reporting, so it has no page" : undefined}
                {...hover}
              >
                {content}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}
