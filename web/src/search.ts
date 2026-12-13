import type { Sensor } from "./api";

const DIRECTION_WORDS: Record<string, string> = { N: "north northbound nb", S: "south southbound sb", E: "east eastbound eb", W: "west westbound wb" };

/** Lower case, letters and digits only: "I-405" -> "i405". */
const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

function haystack(s: Sensor): string {
  const road = s.road ?? "";
  const number = road.split("-")[1] ?? road;
  return [road, number, s.direction ? DIRECTION_WORDS[s.direction] : "", s.name].map((p) => p.toLowerCase()).join(" ");
}

/**
 * Detectors matching every word of the query, against road ("405", "I-405", "i405"), direction
 * ("north", "NB") and place name. Only detectors with readings, since those are the ones with a page.
 */
export function searchSensors(sensors: Sensor[], query: string, limit = 8): Sensor[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const matches = sensors.filter((s) => {
    if (!s.latestReadingAt) return false;
    const text = haystack(s);
    const compact = normalize(text);
    return words.every((w) => text.includes(w) || compact.includes(normalize(w)));
  });
  // A road number typed alone ("10") should not list every road containing a 10 first.
  const roadFirst = (s: Sensor) => (words.some((w) => normalize(s.road ?? "") === normalize(w) || (s.road ?? "").endsWith(`-${w}`)) ? 0 : 1);
  return matches
    .sort((a, b) => roadFirst(a) - roadFirst(b) || (a.road ?? "").localeCompare(b.road ?? "", "en", { numeric: true }) || (a.postmile ?? 0) - (b.postmile ?? 0))
    .slice(0, limit);
}
