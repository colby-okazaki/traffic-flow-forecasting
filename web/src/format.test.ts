import { describe, expect, it } from "vitest";
import { formatReasons, interval, timeAgo } from "./format";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

describe("timeAgo", () => {
  it("picks a unit that reads naturally", () => {
    expect(timeAgo(ago(0.2), NOW)).toBe("just now");
    expect(timeAgo(ago(12), NOW)).toBe("12 min ago");
    expect(timeAgo(ago(119), NOW)).toBe("119 min ago");
    expect(timeAgo(ago(300), NOW)).toBe("5 h ago");
    expect(timeAgo(ago(60 * 24 * 3), NOW)).toBe("3 days ago");
  });

  it("treats clock skew (a time slightly in the future) as just now", () => {
    expect(timeAgo(ago(-2), NOW)).toBe("just now");
  });
});

describe("interval", () => {
  it("shows minutes under two hours and hours above", () => {
    expect(interval(5)).toBe("5 min");
    expect(interval(360)).toBe("6 h");
  });
});

describe("formatReasons", () => {
  it("lists reasons largest first with readable names", () => {
    expect(formatReasons({ impossible_speed: 2, incomplete_interval: 1200, duplicate: 2 })).toBe(
      "incomplete interval 1,200, duplicate 2, impossible speed 2",
    );
  });

  it("is empty when nothing was rejected", () => {
    expect(formatReasons({})).toBe("");
    expect(formatReasons({ duplicate: 0 })).toBe("");
  });
});
