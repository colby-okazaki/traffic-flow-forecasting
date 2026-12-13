-- Record why rows were rejected on each ingestion run, and index runs for the feed status endpoint.

-- migrate:up
-- Per-reason rejection counts, e.g. {"speed_out_of_range": 3, "incomplete_interval": 12}.
ALTER TABLE ingestion_runs ADD COLUMN IF NOT EXISTS rejected_reasons JSONB NOT NULL DEFAULT '{}';

-- GET /api/ingestion-runs reads the newest runs for each source.
CREATE INDEX IF NOT EXISTS ingestion_runs_source_started_idx ON ingestion_runs (source, started_at DESC);

-- migrate:down
DROP INDEX IF EXISTS ingestion_runs_source_started_idx;
ALTER TABLE ingestion_runs DROP COLUMN IF EXISTS rejected_reasons;
