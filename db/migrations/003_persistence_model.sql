-- Registers last-value persistence, the second baseline every learned model must beat.
-- Trained models (XGBoost) are registered by `python -m app.train`, not by migrations.

-- migrate:up
INSERT INTO model_versions (name, version, algorithm, is_active)
VALUES ('persistence', 'v1', 'last-value', true)
ON CONFLICT (name, version) DO NOTHING;

-- migrate:down
DELETE FROM predictions
 WHERE model_version_id IN (SELECT id FROM model_versions WHERE name = 'persistence');
DELETE FROM model_versions WHERE name = 'persistence';
