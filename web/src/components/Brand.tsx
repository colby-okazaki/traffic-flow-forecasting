import type { CongestionLevel } from "../api";
import { LEVEL_COLORS, LEVEL_LABELS } from "../congestion";

/** The site's mark: two freeway lanes, the right one coloured like the map's traffic lines. */
export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="5" fill="#111827" />
      <path d="M8.5 19.5 10.5 4.5" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M15.5 19.5 13.5 4.5" stroke="#22a35a" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/** "I-405" -> an Interstate shield showing 405; "SR-2" -> a state route; "US-101" -> a US route. */
export function RoadShield({ road, large = false }: { road: string | null; large?: boolean }) {
  if (!road) return null;
  const [kind, number] = road.includes("-") ? road.split("-", 2) : ["", road];
  const style = kind === "SR" ? "state" : kind === "US" ? "us" : "";
  return (
    <span className={["shield", style, large ? "shield-lg" : ""].filter(Boolean).join(" ")} role="img" aria-label={road} title={road}>
      {number}
    </span>
  );
}

export function LevelPill({ level }: { level: CongestionLevel }) {
  return (
    <span className="level-pill" style={{ ["--pill-color" as string]: LEVEL_COLORS[level] }}>
      {LEVEL_LABELS[level]}
    </span>
  );
}

export const DIRECTIONS: Record<string, string> = { N: "Northbound", S: "Southbound", E: "Eastbound", W: "Westbound" };

/** "I-405 Northbound: Wilshire Blvd" -> "Wilshire Blvd". */
export const placeName = (name: string) => name.split(": ").slice(1).join(": ") || name;

export function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}
