-- The public profile asks for one person's GD record; these keep each part of that an index
-- lookup instead of a scan of every row.
CREATE INDEX IF NOT EXISTS gd_participants_user_id_idx ON gd_participants (user_id);
CREATE INDEX IF NOT EXISTS gd_speaker_points_user_id_idx ON gd_speaker_points (user_id);
