import { describe, expect, it } from "vitest";
import { clampOffset, dayLabel, offsetLabel, sliderRange } from "./timeline";

const TZ = "America/Los_Angeles";
const newest = new Date("2026-12-07T19:40:00Z"); // Monday 11:40 a.m. in Los Angeles

describe("map timeline", () => {
  it("names days in Los Angeles time", () => {
    expect(dayLabel(newest, newest, TZ)).toBe("Today");
    expect(dayLabel(new Date("2026-12-08T07:30:00Z"), newest, TZ)).toBe("Today"); // 11:30 p.m. Monday
    expect(dayLabel(new Date("2026-12-08T08:30:00Z"), newest, TZ)).toBe("Tomorrow");
    expect(dayLabel(new Date("2026-12-06T19:00:00Z"), newest, TZ)).toBe("Yesterday");
    expect(dayLabel(new Date("2026-12-10T01:00:00Z"), newest, TZ)).toBe("Wed, Dec 9");
  });

  it("keeps the slider within a week either way", () => {
    expect(sliderRange(0)).toEqual({ min: -1440, max: 1440 });
    expect(sliderRange(7)).toEqual({ min: 6 * 1440, max: 7 * 1440 });
    expect(clampOffset(-20000)).toBe(-7 * 1440);
  });

  it("describes offsets from now", () => {
    expect(offsetLabel(0)).toBe("now");
    expect(offsetLabel(90)).toBe("+1 h 30 min");
    expect(offsetLabel(-45)).toBe("−45 min");
    expect(offsetLabel(1440 + 60)).toBe("+1 d 1 h");
  });
});
