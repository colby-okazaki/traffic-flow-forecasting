-- Where a sensor sits along its road, in miles from the start of the route in the state (Caltrans
-- "absolute postmile"). Ordering a road's sensors by it lets the map draw the road as a line.

-- migrate:up
ALTER TABLE sensors ADD COLUMN postmile REAL;

-- migrate:down
ALTER TABLE sensors DROP COLUMN postmile;
