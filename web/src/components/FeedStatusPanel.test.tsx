import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FeedStatus } from "../api";
import { FeedStatusPanel } from "./FeedStatusPanel";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function feed(overrides: Partial<FeedStatus>): FeedStatus {
  return {
    source: "pems",
    health: "healthy",
    problem: null,
    expectedEveryMinutes: 5,
    newestReadingAt: ago(4),
    lastRun: {
      id: 1,
      source: "pems",
      startedAt: ago(2),
      finishedAt: ago(2),
      status: "succeeded",
      rowsInserted: 20,
      rowsRejected: 0,
      rejectedReasons: {},
      error: null,
    },
    lastSuccessAt: ago(2),
    runs: 288,
    failedRuns: 0,
    rowsInserted: 5520,
    rowsRejected: 12,
    rejectedReasons: { incomplete_interval: 12 },
    ...overrides,
  };
}

const render = (feeds: FeedStatus[]) => renderToStaticMarkup(<FeedStatusPanel feeds={feeds} hours={24} now={NOW} />);

describe("FeedStatusPanel", () => {
  it("summarizes a healthy live feed", () => {
    const html = render([feed({})]);
    expect(html).toContain("Los Angeles (live)");
    expect(html).toContain("Healthy");
    expect(html).toContain("Last run 2 min ago · runs every 5 min · newest reading 4 min ago");
    expect(html).toContain("5,520");
    expect(html).toContain("Rejected: incomplete interval 12");
  });

  it("shows the problem and failed runs for an unhealthy feed", () => {
    const html = render([
      feed({ health: "failing", problem: "Last run failed: HTTP 503", failedRuns: 2, rejectedReasons: {}, rowsRejected: 0 }),
    ]);
    expect(html).toContain("Failing");
    expect(html).toContain("Last run failed: HTTP 503");
    expect(html).toContain("2 failed");
    expect(html).not.toContain("Rejected:");
  });

  it("describes historical data by date rather than age", () => {
    const html = render([feed({ source: "synthetic", expectedEveryMinutes: 360, newestReadingAt: "2026-08-31T23:45:00Z" })]);
    expect(html).toContain("Synthetic (Los Angeles)");
    expect(html).toContain("runs every 6 h");
    expect(html).toMatch(/data through [^·<]*2026/);
    expect(html).not.toContain("newest reading");
  });

  it("lists feeds in region-tab order, unknown sources last, and hides synthetic data next to real feeds", () => {
    const html = render([feed({ source: "zeta" }), feed({ source: "synthetic" }), feed({ source: "pems" })]);
    const order = ["Los Angeles (live)", "zeta"].map((label) => html.indexOf(label));
    expect(order.every((pos) => pos >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain("Synthetic");
  });

  it("says so when nothing has run yet", () => {
    expect(render([])).toContain("No ingestion runs recorded yet.");
  });
});
