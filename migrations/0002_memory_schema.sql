CREATE TYPE memory_type AS ENUM (
    'prediction',
    'opinion_fragment',
    'calibration',
    'meta_memory',
    'provenance',
    'session_summary',
    'match_outcome'
);

CREATE TYPE memory_status AS ENUM (
    'active',
    'superseded',
    'expired',
    'deleted',
    'disputed'
);

CREATE TYPE visibility_scope AS ENUM (
    'private',
    'public_receipt',
    'aggregate_only'
);

CREATE TYPE prediction_status AS ENUM (
    'draft',
    'submitted',
    'frozen',
    'settled',
    'voided'
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_ref TEXT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memory_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at TIMESTAMPTZ,
    summary TEXT,
    consent_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE teams (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fifa_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE matches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fifa_match_id TEXT NOT NULL UNIQUE,
    stage TEXT NOT NULL,
    group_name TEXT,
    home_team_id UUID REFERENCES teams(id),
    away_team_id UUID REFERENCES teams(id),
    venue TEXT,
    kickoff_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memory_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id UUID REFERENCES memory_sessions(id) ON DELETE SET NULL,
    memory_type memory_type NOT NULL,
    status memory_status NOT NULL DEFAULT 'active',
    visibility visibility_scope NOT NULL DEFAULT 'private',
    claim TEXT NOT NULL,
    payload JSONB NOT NULL,
    confidence NUMERIC(5,4) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    importance NUMERIC(5,4) NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
    sensitivity TEXT NOT NULL DEFAULT 'low',
    source TEXT NOT NULL,
    source_ref TEXT,
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ,
    supersedes UUID REFERENCES memory_records(id),
    walrus_blob_id TEXT,
    walrus_proof TEXT,
    embedding vector(1536),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ
);

CREATE INDEX memory_records_user_type_idx ON memory_records(user_id, memory_type, status);
CREATE INDEX memory_records_visibility_idx ON memory_records(visibility, status);
CREATE INDEX memory_records_payload_gin_idx ON memory_records USING GIN (payload);
CREATE INDEX memory_records_embedding_idx ON memory_records USING hnsw (embedding vector_cosine_ops);

CREATE TABLE provenance_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    memory_id UUID NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id UUID REFERENCES memory_sessions(id) ON DELETE SET NULL,
    source_type TEXT NOT NULL,
    source_text TEXT,
    evidence_span TEXT,
    extraction_method TEXT NOT NULL,
    extraction_confidence NUMERIC(5,4) NOT NULL CHECK (extraction_confidence >= 0 AND extraction_confidence <= 1),
    temporal_validity NUMERIC(5,4) NOT NULL DEFAULT 1 CHECK (temporal_validity >= 0 AND temporal_validity <= 1),
    dispute_status TEXT NOT NULL DEFAULT 'none',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE memory_receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    memory_id UUID NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    receipt_text TEXT NOT NULL,
    visibility visibility_scope NOT NULL DEFAULT 'private',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE predictions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_id UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    status prediction_status NOT NULL DEFAULT 'submitted',
    canonical_revision_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, match_id)
);

CREATE TABLE prediction_revisions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    prediction_id UUID NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
    memory_id UUID NOT NULL REFERENCES memory_records(id) ON DELETE RESTRICT,
    predicted_home_score INT NOT NULL CHECK (predicted_home_score >= 0),
    predicted_away_score INT NOT NULL CHECK (predicted_away_score >= 0),
    predicted_winner_team_id UUID REFERENCES teams(id),
    confidence NUMERIC(5,4) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    reasoning TEXT,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ NOT NULL,
    supersedes_revision_id UUID REFERENCES prediction_revisions(id),
    is_canonical BOOLEAN NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX prediction_revisions_one_canonical_idx
    ON prediction_revisions(prediction_id)
    WHERE is_canonical;

ALTER TABLE predictions
    ADD CONSTRAINT predictions_canonical_revision_fk
    FOREIGN KEY (canonical_revision_id) REFERENCES prediction_revisions(id);

CREATE TABLE match_outcomes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id UUID NOT NULL UNIQUE REFERENCES matches(id) ON DELETE CASCADE,
    home_score INT NOT NULL CHECK (home_score >= 0),
    away_score INT NOT NULL CHECK (away_score >= 0),
    winner_team_id UUID REFERENCES teams(id),
    result_source TEXT NOT NULL,
    settled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    memory_id UUID REFERENCES memory_records(id) ON DELETE SET NULL
);

CREATE TABLE calibration_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    prediction_id UUID NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
    revision_id UUID NOT NULL REFERENCES prediction_revisions(id) ON DELETE CASCADE,
    match_id UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    outcome_id UUID NOT NULL REFERENCES match_outcomes(id) ON DELETE CASCADE,
    memory_id UUID NOT NULL REFERENCES memory_records(id) ON DELETE RESTRICT,
    outcome_correct BOOLEAN NOT NULL,
    exact_score_correct BOOLEAN NOT NULL,
    goal_error INT NOT NULL CHECK (goal_error >= 0),
    confidence NUMERIC(5,4) NOT NULL,
    brier_like_score NUMERIC(8,6) NOT NULL,
    segment_tags TEXT[] NOT NULL DEFAULT '{}',
    settled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (prediction_id, outcome_id)
);
