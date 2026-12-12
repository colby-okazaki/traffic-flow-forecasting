import { z } from "zod";
import { parseSchedules } from "./feedStatus.js";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().default("postgres://traffic:traffic@localhost:5432/traffic"),
  // Both optional: without Redis the API caches in memory; without the model service it serves only
  // forecasts already stored (as when hosted, where a scheduled job makes them).
  REDIS_URL: z.string().url().optional(),
  ML_SERVICE_URL: z.string().url().optional(),
  PREDICTION_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  // Minutes between expected ingestion runs per source; a feed that misses several in a row is reported stale.
  FEED_SCHEDULES: z
    .string()
    .default("pems=5")
    .transform((text, ctx) => {
      try {
        return parseSchedules(text);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
        return z.NEVER;
      }
    }),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
