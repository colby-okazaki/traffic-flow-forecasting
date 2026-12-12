import type { SlotAverage } from "./types.js";

/**
 * Typical traffic: what a sensor usually reads at a given weekday and time of day, the way map sites
 * estimate traffic for a time further ahead than a short-term forecast can see.
 *
 * Readings are grouped by local weekday and 15-minute slot (rush hour is 8 a.m. where the road is, so
 * this is local time, daylight saving included) over the last four weeks. A time is typically the
 * mean at its weekday and slot; with no readings at that weekday yet, the mean at that slot on any day.
 */
export const LOCAL_TIME_ZONE = "America/Los_Angeles";
export const SLOT_MINUTES = 15;
export const TYPICAL_DAYS = 28;

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

/** ISO weekday (Monday = 1) and 15-minute slot (0-95) of `t` in `timeZone`. */
export function localSlot(t: Date, timeZone = LOCAL_TIME_ZONE): { weekday: number; slot: number } {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" });
    formatters.set(timeZone, fmt);
  }
  const parts = Object.fromEntries(fmt.formatToParts(t).map((p) => [p.type, p.value]));
  return { weekday: WEEKDAYS[parts.weekday], slot: Number(parts.hour) * 4 + Math.floor(Number(parts.minute) / SLOT_MINUTES) };
}

export interface Typical {
  value: number;
  samples: number;
  /** "weekday": readings at the same weekday and time; "any day": at the same time on any day. */
  basis: "weekday" | "any day";
}

/** Looks up typical values in one sensor's slot averages. */
export class TypicalProfile {
  private readonly byWeekday = new Map<string, SlotAverage>();
  private readonly anyDay = new Map<number, { total: number; samples: number }>();

  constructor(averages: SlotAverage[]) {
    for (const a of averages) {
      this.byWeekday.set(`${a.weekday}:${a.slot}`, a);
      const day = this.anyDay.get(a.slot) ?? { total: 0, samples: 0 };
      day.total += a.value * a.samples;
      day.samples += a.samples;
      this.anyDay.set(a.slot, day);
    }
  }

  at(weekday: number, slot: number): Typical | null {
    const same = this.byWeekday.get(`${weekday}:${slot}`);
    if (same) return { value: same.value, samples: same.samples, basis: "weekday" };
    const any = this.anyDay.get(slot);
    return any && any.samples ? { value: any.total / any.samples, samples: any.samples, basis: "any day" } : null;
  }
}

/** Slot averages per sensor id. */
export function profilesBySensor(averages: SlotAverage[]): Map<string, TypicalProfile> {
  const grouped = new Map<string, SlotAverage[]>();
  for (const a of averages) grouped.set(a.sensorId, [...(grouped.get(a.sensorId) ?? []), a]);
  return new Map([...grouped].map(([id, rows]) => [id, new TypicalProfile(rows)]));
}
