/**
 * Live forecasting worker. Every interval it forecasts each live sensor that has a new reading,
 * so predictions exist before the traffic they describe happens and get scored automatically
 * once the real readings arrive.
 *
 * With --once it runs a single cycle and exits, for a scheduler (such as a scheduled CI job) to start it.
 */
import { z } from "zod";
import { cacheFor } from "./cache.js";
import { loadConfig } from "./config.js";
import { PgRepository } from "./db.js";
import { runForecastCycle } from "./forecasting.js";
import { HttpMlClient } from "./mlClient.js";
import { TARGETS } from "./types.js";

const workerConfig = z
  .object({
    FORECAST_SOURCES: z.string().default("pems"),
    FORECAST_MODELS: z.string().default("baseline"),
    FORECAST_TARGETS: z.string().default("flow,speed"),
    FORECAST_HORIZONS: z.string().default("15,30,60"),
    FORECAST_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
    FORECAST_MAX_STALE_MINUTES: z.coerce.number().int().positive().default(30),
  })
  .parse(process.env);

const once = process.argv.includes("--once");
const config = loadConfig();
if (!config.ML_SERVICE_URL) {
  console.error("ML_SERVICE_URL is not set: the worker needs the model service");
  process.exit(2);
}
const deps = {
  repo: PgRepository.fromUrl(config.DATABASE_URL),
  cache: cacheFor(config.REDIS_URL),
  ml: new HttpMlClient(config.ML_SERVICE_URL),
};
const options = {
  sources: workerConfig.FORECAST_SOURCES.split(",").map((s) => s.trim()).filter(Boolean),
  targets: z.array(z.enum(TARGETS)).parse(workerConfig.FORECAST_TARGETS.split(",").map((t) => t.trim()).filter(Boolean)),
  models: workerConfig.FORECAST_MODELS.split(",").map((m) => m.trim()).filter(Boolean),
  horizonsMinutes: workerConfig.FORECAST_HORIZONS.split(",").map(Number),
  maxStaleMinutes: workerConfig.FORECAST_MAX_STALE_MINUTES,
};
const lastForecastFrom = new Map<string, string>();
let stopping = false;
let reportedSkippedModels = "";

/** One cycle; false if it failed outright. */
async function tick(): Promise<boolean> {
  try {
    const r = await runForecastCycle(deps, options, lastForecastFrom);
    if (r.forecasted.length || r.failed.length || once) {
      console.log(
        `forecast cycle: ${r.forecasted.length} forecast, ${r.skippedUnchanged} unchanged, ${r.skippedStale} stale, ${r.failed.length} failed`,
      );
    }
    for (const f of r.failed.slice(0, 20)) console.error(`  ${f.model}/${f.target} ${f.sensorId}: ${f.error}`);
    if (r.failed.length > 20) console.error(`  ... and ${r.failed.length - 20} more`);
    // Say once (not every cycle) which models have no active version yet.
    const skipped = r.skippedModels.join(",");
    if (skipped !== reportedSkippedModels) {
      if (skipped) console.log(`no active version yet, skipping: ${skipped} (train it with: docker compose run --rm train)`);
      reportedSkippedModels = skipped;
    }
    return r.forecasted.length > 0 || r.failed.length === 0;
  } catch (e) {
    console.error(`forecast cycle failed: ${(e as Error).message}`);
    return false;
  }
}

async function loop() {
  await tick();
  if (!stopping) timer = setTimeout(loop, workerConfig.FORECAST_INTERVAL_SECONDS * 1000);
}

console.log(
  `Forecast worker: sources=${options.sources.join(",")} targets=${options.targets.join(",")} models=${options.models.join(",")} ${once ? "once" : `every ${workerConfig.FORECAST_INTERVAL_SECONDS}s`}`,
);
let timer: NodeJS.Timeout | undefined;
if (once) {
  const ok = await tick();
  await Promise.allSettled([deps.repo.close(), deps.cache.close()]);
  process.exit(ok ? 0 : 1);
}
timer = setTimeout(loop, 0);

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  stopping = true;
  clearTimeout(timer);
  await Promise.allSettled([deps.repo.close(), deps.cache.close()]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
