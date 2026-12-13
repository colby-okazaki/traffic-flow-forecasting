-- Caltrans' estimates for detector stations that are not measuring. At any moment most PeMS stations
-- report an estimate rather than a measurement; these fill in the traffic map between measured
-- stations. They are kept apart from readings, so models are trained and scored on measurements only.
-- The free-flow speed of each station's estimates (85th percentile over 28 days) is refreshed hourly
-- by the ingester, so the map can give estimated stretches a congestion level without a heavy query.

-- migrate:up
CREATE TABLE estimates (
    sensor_id    TEXT NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    observed_at  TIMESTAMPTZ NOT NULL,
    flow_vph     INTEGER CHECK (flow_vph >= 0),
    speed_mph    REAL CHECK (speed_mph >= 0 AND speed_mph <= 120),
    PRIMARY KEY (sensor_id, observed_at)
);
CREATE INDEX estimates_observed_at_idx ON estimates (observed_at);
ALTER TABLE sensors ADD COLUMN estimate_free_flow_mph REAL;

-- migrate:down
ALTER TABLE sensors DROP COLUMN estimate_free_flow_mph;
DROP TABLE estimates;
