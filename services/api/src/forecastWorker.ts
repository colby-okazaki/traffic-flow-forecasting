/**
 * Live forecasting worker. Every interval it forecasts each live sensor that has a new reading,
 * so predictions exist before the traffic they describe happens and get scored automatically
 * once the real readings arrive.
 */
import { z } from "zod";
import { RedisCache } from "./cache.js";
import { loadConfig } from "./config.js";
import { PgRepository } from "./db.js";
import { runForecastCycle } from "./forecasting.js";
import { HttpMlClient } from "./mlClient.js";

const workerConfig = z
  .object({
    FORECAST_SOURCES: z.string().default("mndot"),
    FORECAST_MODELS: z.string().default("baseline"),
    FORECAST_HORIZONS: z.string().default("15,30,60"),
    FORECAST_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
    FORECAST_MAX_STALE_MINUTES: z.coerce.number().int().positive().default(30),
  })
  .parse(process.env);

const config = loadConfig();
const deps = {
  repo: PgRepository.fromUrl(config.DATABASE_URL),
  cache: new RedisCache(config.REDIS_URL),
  ml: new HttpMlClient(config.ML_SERVICE_URL),
};
const options = {
  sources: workerConfig.FORECAST_SOURCES.split(",").map((s) => s.trim()).filter(Boolean),
  models: workerConfig.FORECAST_MODELS.split(",").map((m) => m.trim()).filter(Boolean),
  horizonsMinutes: workerConfig.FORECAST_HORIZONS.split(",").map(Number),
  maxStaleMinutes: workerConfig.FORECAST_MAX_STALE_MINUTES,
};
const lastForecastFrom = new Map<string, string>();
let stopping = false;
let reportedSkippedModels = "";

async function tick() {
  try {
    const r = await runForecastCycle(deps, options, lastForecastFrom);
    if (r.forecasted.length || r.failed.length) {
      console.log(
        `forecast cycle: ${r.forecasted.length} forecast, ${r.skippedUnchanged} unchanged, ${r.skippedStale} stale, ${r.failed.length} failed`,
      );
    }
    for (const f of r.failed) console.error(`  ${f.model} ${f.sensorId}: ${f.error}`);
    // Say once (not every cycle) which models have no active version yet.
    const skipped = r.skippedModels.join(",");
    if (skipped !== reportedSkippedModels) {
      if (skipped) console.log(`no active version yet, skipping: ${skipped} (train it with: docker compose run --rm train)`);
      reportedSkippedModels = skipped;
    }
  } catch (e) {
    console.error(`forecast cycle failed: ${(e as Error).message}`);
  }
  if (!stopping) timer = setTimeout(tick, workerConfig.FORECAST_INTERVAL_SECONDS * 1000);
}

console.log(
  `Forecast worker: sources=${options.sources.join(",")} models=${options.models.join(",")} every ${workerConfig.FORECAST_INTERVAL_SECONDS}s`,
);
let timer = setTimeout(tick, 0);

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  stopping = true;
  clearTimeout(timer);
  await Promise.allSettled([deps.repo.close(), deps.cache.close()]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
