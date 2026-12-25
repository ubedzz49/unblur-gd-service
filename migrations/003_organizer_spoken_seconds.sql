-- The organiser takes part in the discussion but has no gd_participants row (they don't pay an
-- entry fee or get listener minutes), so their speaking time had nowhere to go and votes for
-- them were worth nothing. It is kept on the GD itself.
ALTER TABLE gds ADD COLUMN IF NOT EXISTS organizer_spoken_seconds INTEGER NOT NULL DEFAULT 0;
