import { Router } from "express";
import type { Repository } from "../types.js";

/** The active version of every model, with the walk-forward scores recorded when it was trained. */
export function modelRouter({ repo }: { repo: Repository }): Router {
  const router = Router();
  router.get("/", async (_req, res) => {
    res.json({ data: await repo.listActiveModels() });
  });
  return router;
}
