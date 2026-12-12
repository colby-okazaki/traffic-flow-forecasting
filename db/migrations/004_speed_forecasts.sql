-- Models now forecast either traffic flow (veh/h) or average speed (mph).
-- Each model name has one active version per target, and predictions hold the value in the
-- units of their model version's target.

-- migrate:up

-- Average speed is undefined when no vehicles passed. Some feeds report 0 mph instead,
-- which would read as a standstill, so store it as missing. Ingestion does the same from now on.
UPDATE readings SET speed_mph = NULL WHERE flow_vph = 0 AND speed_mph IS NOT NULL;
ALTER TABLE readings ADD CONSTRAINT readings_speed_needs_traffic CHECK (flow_vph > 0 OR speed_mph IS NULL);

ALTER TABLE model_versions
    ADD COLUMN target TEXT NOT NULL DEFAULT 'flow' CHECK (target IN ('flow', 'speed'));
ALTER TABLE model_versions DROP CONSTRAINT model_versions_name_version_key;
ALTER TABLE model_versions ADD CONSTRAINT model_versions_name_target_version_key UNIQUE (name, target, version);
DROP INDEX model_versions_one_active;
CREATE UNIQUE INDEX model_versions_one_active ON model_versions (name, target) WHERE is_active;

ALTER TABLE predictions RENAME COLUMN predicted_flow TO predicted_value;

-- The baselines forecast any target. Trained speed models are registered by `python -m app.train`.
INSERT INTO model_versions (name, version, algorithm, target, is_active)
VALUES ('baseline', 'v1', 'seasonal-average', 'speed', true),
       ('persistence', 'v1', 'last-value', 'speed', true)
ON CONFLICT (name, target, version) DO NOTHING;

-- migrate:down
-- The 0 mph readings cleared above are not restored; they were never real speeds.
DELETE FROM predictions
 WHERE model_version_id IN (SELECT id FROM model_versions WHERE target = 'speed');
DELETE FROM model_versions WHERE target = 'speed';

ALTER TABLE predictions RENAME COLUMN predicted_value TO predicted_flow;

DROP INDEX model_versions_one_active;
CREATE UNIQUE INDEX model_versions_one_active ON model_versions (name) WHERE is_active;
ALTER TABLE model_versions DROP CONSTRAINT model_versions_name_target_version_key;
ALTER TABLE model_versions ADD CONSTRAINT model_versions_name_version_key UNIQUE (name, version);
ALTER TABLE model_versions DROP COLUMN target;

ALTER TABLE readings DROP CONSTRAINT readings_speed_needs_traffic;
