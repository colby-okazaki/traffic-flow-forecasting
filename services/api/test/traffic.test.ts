import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { MemoryCache } from "../src/cache.js";
import { localSlot, TypicalProfile } from "../src/typical.js";
import { FakeMlClient, FakeRepository, sampleSensor } from "./fakes.js";

// Monday December 7, 2026, 11:00 a.m. in Los Angeles.
const NEWEST = Date.parse("2026-12-07T19:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

/** Sensor "a" crawls at 20 mph from 5 to 6 p.m. on weekdays (local time) and does 60 otherwise. */
function speedOfA(t: number): number {
  const { weekday, slot } = localSlot(new Date(t));
  return weekday <= 5 && slot >= 68 && slot < 72 ? 20 : 60;
}

describe("typical traffic", () => {
  it("uses Los Angeles local time, daylight saving included", () => {
    expect(localSlot(new Date("2026-12-07T19:00:00Z"))).toEqual({ weekday: 1, slot: 44 }); // 11:00 PST
    expect(localSlot(new Date("2026-07-06T18:00:00Z"))).toEqual({ weekday: 1, slot: 44 }); // 11:00 PDT
    expect(localSlot(new Date("2026-12-08T07:59:00Z"))).toEqual({ weekday: 1, slot: 95 }); // 11:59 p.m. Monday, already Tuesday in UTC
  });

  it("prefers the same weekday and falls back to the same time on any day", () => {
    const profile = new TypicalProfile([
      { sensorId: "a", weekday: 2, slot: 68, value: 20, samples: 4 },
      { sensorId: "a", weekday: 6, slot: 68, value: 60, samples: 2 },
    ]);
    expect(profile.at(2, 68)).toEqual({ value: 20, samples: 4, basis: "weekday" });
    expect(profile.at(1, 68)).toEqual({ value: (20 * 4 + 60 * 2) / 6, samples: 6, basis: "any day" });
    expect(profile.at(1, 10)).toBeNull();
  });
});

describe("GET /api/traffic", () => {
  let repo: FakeRepository;
  let ml: FakeMlClient;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    repo = new FakeRepository();
    ml = new FakeMlClient();
    repo.sensors.push({ ...sampleSensor, id: "a" }, { ...sampleSensor, id: "b" });
    // Six days of 15-minute readings for "a", from Tuesday 11 a.m. to Monday 11 a.m.
    for (let t = NEWEST - 6 * 24 * HOUR; t <= NEWEST; t += HOUR / 4) {
      repo.readings.push({ sensorId: "a", observedAt: iso(t), flowVph: 3000, speedMph: speedOfA(t), occupancy: null });
    }
    repo.readings.push({ sensorId: "b", observedAt: iso(NEWEST), flowVph: 2000, speedMph: 65, occupancy: null });
    app = createApp({ repo, cache: new MemoryCache(), ml });
  });

  const get = (at?: number) => request(app).get(`/api/traffic?source=synthetic${at === undefined ? "" : `&at=${iso(at)}`}`);

  it("shows the newest readings by default", async () => {
    const { body } = await get();
    expect(body.data).toMatchObject({ mode: "live", at: iso(NEWEST), newestReadingAt: iso(NEWEST), timeZone: "America/Los_Angeles" });
    expect(body.data.sensors).toEqual([
      { sensorId: "a", speedMph: 60, flowVph: 3000, freeFlowMph: 60, level: "free", time: iso(NEWEST) },
      { sensorId: "b", speedMph: 65, flowVph: 2000, freeFlowMph: 65, level: "free", time: iso(NEWEST) },
    ]);
  });

  it("looks back at what was measured", async () => {
    const fridayRushHour = Date.parse("2026-12-05T01:05:00Z"); // Friday 5:05 p.m.
    const { body } = await get(fridayRushHour);
    expect(body.data.mode).toBe("history");
    expect(body.data.sensors).toEqual([
      { sensorId: "a", speedMph: 20, flowVph: 3000, freeFlowMph: 60, level: "congested", time: "2026-12-05T01:00:00.000Z" },
    ]);
  });

  it("fills in stations that are not measuring with Caltrans' estimates", async () => {
    repo.sensors.push({ ...sampleSensor, id: "c" });
    repo.estimates.push(
      { sensorId: "c", observedAt: iso(NEWEST), flowVph: 4000, speedMph: 25, freeFlowMph: 60 },
      { sensorId: "a", observedAt: iso(NEWEST), flowVph: 1, speedMph: 1, freeFlowMph: 60 }, // "a" is measuring, so ignored
      { sensorId: "c", observedAt: "2026-12-05T01:00:00.000Z", flowVph: 4000, speedMph: 50, freeFlowMph: 60 },
    );
    const live = await get();
    expect(live.body.data.sensors.map((s: { sensorId: string; estimated?: boolean; level: string }) => [s.sensorId, s.level, s.estimated ?? false])).toEqual([
      ["a", "free", false],
      ["b", "free", false],
      ["c", "congested", true],
    ]);
    const past = await get(Date.parse("2026-12-05T01:05:00Z"));
    expect(past.body.data.sensors.find((s: { sensorId: string }) => s.sensorId === "c")).toEqual({
      sensorId: "c",
      speedMph: 50,
      flowVph: 4000,
      freeFlowMph: 60,
      level: "slow", // 83% of free flow,
      time: "2026-12-05T01:00:00.000Z",
      estimated: true,
    });
  });

  it("uses the speed model for the next hour", async () => {
    const { body } = await get(NEWEST + 30 * 60_000);
    expect(body.data).toMatchObject({ mode: "forecast", model: "baseline", horizonMinutes: 30, at: iso(NEWEST + 30 * 60_000) });
    expect(body.data.sensors.map((s: { sensorId: string; level: string }) => [s.sensorId, s.level])).toEqual([
      ["a", "free"],
      ["b", "free"],
    ]);
    expect(ml.calls.every((c) => c.target === "speed")).toBe(true);
  });

  it("uses typical traffic further ahead", async () => {
    const tuesdayRushHour = Date.parse("2026-12-09T01:00:00Z"); // Tuesday 5 p.m.: last Tuesday was 20 mph
    const tuesday = (await get(tuesdayRushHour)).body.data;
    expect(tuesday.mode).toBe("typical");
    expect(tuesday.sensors).toEqual([
      { sensorId: "a", speedMph: 20, flowVph: null, freeFlowMph: 60, level: "congested", time: iso(tuesdayRushHour), samples: 1, basis: "weekday" },
    ]);
    // No Monday 5 p.m. has been recorded yet, so it is the 5 p.m. average over every day: 4 weekdays at 20, 2 weekend days at 60.
    const monday = (await get(Date.parse("2026-12-08T01:00:00Z"))).body.data.sensors[0];
    expect(monday).toMatchObject({ speedMph: 33.3, level: "slow", basis: "any day", samples: 6 }); // 56% of free flow
  });

  it("only goes back over the stored history and a week ahead", async () => {
    expect((await get(NEWEST + 8 * 24 * HOUR)).status).toBe(400);
    expect((await get(NEWEST - 29 * 24 * HOUR)).status).toBe(400);
    expect((await request(app).get("/api/traffic?source=synthetic&at=yesterday")).status).toBe(400);
  });

  it("gives the typical outlook of one sensor", async () => {
    const res = await request(app).get("/api/sensors/a/outlook?target=speed&pastHours=0&hours=24");
    expect(res.status).toBe(200);
    const points: { time: string; value: number; basis: string }[] = res.body.data.points;
    expect(points[0]).toMatchObject({ time: iso(NEWEST), value: 60, basis: "weekday" });
    expect(points.find((p) => p.time === "2026-12-08T01:00:00.000Z")).toMatchObject({ value: 33.3, basis: "any day" });
    expect(points.at(-1)?.time).toBe(iso(NEWEST + 24 * HOUR));
  });
});
