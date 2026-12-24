-- GDs now move through their lifecycle on their own (scheduled -> live -> completed -> points
-- tallied when voting closes). points_tallied_at records the last step, so a GD nobody voted
-- in isn't revisited every minute.
ALTER TABLE gds ADD COLUMN points_tallied_at TIMESTAMPTZ;
CREATE INDEX gds_status_scheduled_at_idx ON gds (status, scheduled_at);
