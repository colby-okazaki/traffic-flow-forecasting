/** The map's time control, in minutes after the newest reading (negative is the past). */
export const STEP_MINUTES = 15;
export const DAY_MINUTES = 24 * 60;
/** The slider shows a day either side of its centre; the centre moves a day at a time, up to a week away. */
export const MAX_DAYS = 7;

export const clampOffset = (minutes: number) => Math.max(-MAX_DAYS * DAY_MINUTES, Math.min(MAX_DAYS * DAY_MINUTES, minutes));

/** The slider's range around a centre given in days. */
export function sliderRange(centerDays: number): { min: number; max: number } {
  return {
    min: clampOffset(centerDays * DAY_MINUTES - DAY_MINUTES),
    max: clampOffset(centerDays * DAY_MINUTES + DAY_MINUTES),
  };
}

/** "Today", "Tomorrow", "Yesterday" or "Wed, Dec 9", in the region's time zone. */
export function dayLabel(t: Date, newest: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const daysBetween = Math.round((Date.parse(day.format(t)) - Date.parse(day.format(newest))) / 86_400_000);
  if (daysBetween === 0) return "Today";
  if (daysBetween === 1) return "Tomorrow";
  if (daysBetween === -1) return "Yesterday";
  return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone }).format(t);
}

/** "11:40 AM". */
export const clockLabel = (t: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(t);

/** "+1 h 30 min", "−45 min", "now". */
export function offsetLabel(minutes: number): string {
  if (minutes === 0) return "now";
  const sign = minutes > 0 ? "+" : "−";
  const abs = Math.abs(minutes);
  const days = Math.floor(abs / DAY_MINUTES);
  const hours = Math.floor((abs % DAY_MINUTES) / 60);
  const mins = abs % 60;
  return sign + [days ? `${days} d` : "", hours ? `${hours} h` : "", mins ? `${mins} min` : ""].filter(Boolean).join(" ");
}
