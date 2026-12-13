import { Router } from "express";
import { z } from "zod";
import { feedStatus } from "../feedStatus.js";
import type { Repository } from "../types.js";

const listQuery = z.object({
  source: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const summaryQuery = z.object({
  hours: z.coerce.number().int().min(1).max(24 * 30).default(24),
});

export interface IngestionRouterDeps {
  repo: Repository;
  /** Minutes between expected runs, per scheduled source. */
  feedSchedules: Record<string, number>;
  now: () => Date;
}

export function ingestionRouter({ repo, feedSchedules, now }: IngestionRouterDeps): Router {
  const router = Router();

  // Health of every data feed: is it running, when did it last succeed, and what did it reject.
  router.get("/summary", async (req, res) => {
    const { hours } = summaryQuery.parse(req.query);
    const at = now();
    const [stats, sensors] = await Promise.all([
      repo.ingestionStats(new Date(at.getTime() - hours * 3_600_000)),
      repo.listSensors(),
    ]);
    res.json({ data: stats.map((s) => feedStatus(s, feedSchedules, sensors, at)), hours, generatedAt: at.toISOString() });
  });

  // The audit log itself, newest first.
  router.get("/", async (req, res) => {
    const { source, limit } = listQuery.parse(req.query);
    res.json({ data: await repo.listIngestionRuns({ source, limit }) });
  });

  return router;
}
