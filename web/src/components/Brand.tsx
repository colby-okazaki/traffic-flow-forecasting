import type { CongestionLevel } from "../api";
import { LEVEL_COLORS, LEVEL_LABELS } from "../congestion";

/** The site's mark: a measured line that continues as forecast dots. */
export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#1747d1" />
      <path d="M6.5 21.5 11.5 15l4.5 3.5 5-6.5" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24.4" cy="9.4" r="1.5" fill="#86efac" />
      <circle cx="27.2" cy="6.6" r="1.2" fill="#86efac" opacity=".7" />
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
