import type { Traffic } from "../api";
import { modelLabel } from "../models";
import { clampOffset, clockLabel, DAY_MINUTES, dayLabel, MAX_DAYS, offsetLabel, sliderRange, STEP_MINUTES } from "../timeline";

interface Props {
  newest: Date | null;
  /** Minutes after the newest reading. */
  offset: number;
  /** Centre of the slider, in days from now. */
  centerDays: number;
  onChange: (offset: number, centerDays: number) => void;
  traffic: Traffic | null;
  loading: boolean;
  error: string | null;
  timeZone: string;
}

const QUICK = [
  { label: "−1 h", minutes: -60 },
  { label: "Now", minutes: 0 },
  { label: "+15 min", minutes: 15 },
  { label: "+1 h", minutes: 60 },
  { label: "+3 h", minutes: 180 },
  { label: "Tomorrow", minutes: DAY_MINUTES },
];

function modeText(traffic: Traffic | null): { badge: string; detail: string; tone: string } {
  switch (traffic?.mode) {
    case "history":
      return { badge: "Measured", detail: "Measured speeds, with Caltrans estimates where detectors were down", tone: "history" };
    case "forecast":
      return { badge: "Forecast", detail: `${modelLabel(traffic.model ?? "")} model, from the newest reading`, tone: "forecast" };
    case "typical":
      return { badge: "Typical", detail: "Average for this weekday and time over the last 4 weeks", tone: "typical" };
    default:
      return { badge: "Live", detail: "", tone: "live" };
  }
}

/** Picks the time the map shows, from a week back to a week ahead. Floats over the bottom of the map. */
export function TimeBar({ newest, offset, centerDays, onChange, traffic, loading, error, timeZone }: Props) {
  const { min, max } = sliderRange(centerDays);
  const at = newest ? new Date(newest.getTime() + offset * 60_000) : null;
  const mode = modeText(traffic);
  const jump = (minutes: number) => {
    const o = clampOffset(minutes);
    onChange(o, Math.max(-MAX_DAYS + 1, Math.min(MAX_DAYS - 1, Math.round(o / DAY_MINUTES))));
  };
  const shiftDay = (days: number) => {
    const center = Math.max(-MAX_DAYS + 1, Math.min(MAX_DAYS - 1, centerDays + days));
    onChange(clampOffset(offset + (center - centerDays) * DAY_MINUTES), center);
  };
  const edge = (minutes: number) => (newest ? new Date(newest.getTime() + minutes * 60_000) : null);
  const nowPct = ((0 - min) / (max - min)) * 100;
  const detail = error ?? [offset === 0 ? "" : offsetLabel(offset), mode.detail].filter(Boolean).join(" · ");

  return (
    <div className="timebar" aria-label="Time shown on the map">
      <div className="timebar-head">
        <div className="timebar-when">
          <span className={`mode-badge mode-${mode.tone}`}>
            {mode.tone === "live" && <span className="live-dot" aria-hidden />}
            {mode.badge}
          </span>
          <strong>{at ? `${dayLabel(at, newest!, timeZone)}, ${clockLabel(at, timeZone)}` : "Waiting for data"}</strong>
          {loading && <span className="spinner" aria-label="Loading" />}
          {detail && <span className={error ? "timebar-detail error-text" : "timebar-detail"}>{detail}</span>}
        </div>
        <div className="quick" role="group" aria-label="Jump to">
          {QUICK.map((q) => (
            <button key={q.label} aria-pressed={q.minutes === offset} onClick={() => jump(q.minutes)} disabled={!newest}>
              {q.label}
            </button>
          ))}
        </div>
      </div>
      <div className="timebar-slider">
        <button className="step" onClick={() => shiftDay(-1)} disabled={!newest || centerDays <= -MAX_DAYS + 1} aria-label="One day earlier">
          ‹
        </button>
        <div className="slider-wrap">
          <input
            type="range"
            min={min}
            max={max}
            step={STEP_MINUTES}
            value={Math.max(min, Math.min(max, offset))}
            onChange={(e) => onChange(Number(e.target.value), centerDays)}
            disabled={!newest}
            aria-label="Time shown on the map"
            aria-valuetext={at ? `${dayLabel(at, newest!, timeZone)} ${clockLabel(at, timeZone)}` : undefined}
          />
          {nowPct > 0 && nowPct < 100 && <span className="now-tick" style={{ left: `${nowPct}%` }} aria-hidden />}
          <div className="slider-labels" aria-hidden>
            <span>{edge(min) && `${dayLabel(edge(min)!, newest!, timeZone)} ${clockLabel(edge(min)!, timeZone)}`}</span>
            <span>
              Measured <span className="slider-sep">|</span> Forecast
            </span>
            <span>{edge(max) && `${dayLabel(edge(max)!, newest!, timeZone)} ${clockLabel(edge(max)!, timeZone)}`}</span>
          </div>
        </div>
        <button className="step" onClick={() => shiftDay(1)} disabled={!newest || centerDays >= MAX_DAYS - 1} aria-label="One day later">
          ›
        </button>
      </div>
    </div>
  );
}
