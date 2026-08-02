CREATE TABLE gds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organizer_user_id UUID NOT NULL,
  topic TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  duration_mins INTEGER NOT NULL CHECK (duration_mins > 0),
  entry_fee_cents INTEGER NOT NULL CHECK (entry_fee_cents >= 0),
  organizer_payment_id TEXT,
  join_url TEXT,
  provider_room_id TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'completed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX gds_organizer_user_id_idx ON gds (organizer_user_id);
CREATE INDEX gds_scheduled_at_idx ON gds (scheduled_at);

CREATE TABLE gd_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gd_id UUID NOT NULL REFERENCES gds (id),
  user_id UUID NOT NULL,
  payment_id TEXT,
  spoken_seconds INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'removed', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (gd_id, user_id)
);

CREATE TABLE gd_votes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gd_id UUID NOT NULL REFERENCES gds (id),
  voter_user_id UUID NOT NULL,
  rank INTEGER NOT NULL CHECK (rank IN (1, 2, 3)),
  voted_user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (gd_id, voter_user_id, rank)
);

CREATE TABLE gd_speaker_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gd_id UUID NOT NULL REFERENCES gds (id),
  user_id UUID NOT NULL,
  points NUMERIC NOT NULL,
  rank_in_gd INTEGER NOT NULL CHECK (rank_in_gd IN (1, 2, 3)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (gd_id, user_id, rank_in_gd)
);
