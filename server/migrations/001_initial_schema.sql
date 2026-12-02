-- Sampark Saathi PostgreSQL Schema & Migration 001
-- Idempotent migration establishing PostgreSQL as the authoritative source of truth.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meeting_sessions (
  id VARCHAR(64) PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
  created_by VARCHAR(128) NOT NULL DEFAULT 'system',
  meeting_title VARCHAR(255) NOT NULL,
  provider VARCHAR(32) NOT NULL CHECK (provider IN ('GOOGLE_MEET', 'ZOOM', 'MS_TEAMS')),
  meeting_url VARCHAR(1000) NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  original_timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  actual_dispatch_at TIMESTAMPTZ,
  actual_join_at TIMESTAMPTZ,
  actual_completed_at TIMESTAMPTZ,
  dispatch_delay_ms INTEGER,
  admission_duration_ms INTEGER,
  state VARCHAR(40) NOT NULL DEFAULT 'SCHEDULED',
  worker_id VARCHAR(128),
  fencing_token BIGINT NOT NULL DEFAULT 0,
  max_duration_minutes INTEGER NOT NULL DEFAULT 480,
  empty_grace_seconds INTEGER NOT NULL DEFAULT 300,
  bot_display_name VARCHAR(128) NOT NULL DEFAULT 'Sampark Saathi AI Meeting Assistant',
  bot_email VARCHAR(255),
  capture_source VARCHAR(32) NOT NULL DEFAULT 'BOT',
  recording_preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code VARCHAR(64),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meeting_sessions_state_sched ON meeting_sessions (state, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_meeting_sessions_org_created ON meeting_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS meeting_workers (
  worker_id VARCHAR(128) PRIMARY KEY,
  status VARCHAR(32) NOT NULL DEFAULT 'IDLE' CHECK (status IN ('IDLE', 'BUSY', 'DRAINING', 'OFFLINE')),
  active_meeting_id VARCHAR(64) REFERENCES meeting_sessions(id) ON DELETE SET NULL,
  last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  capacity INTEGER NOT NULL DEFAULT 1,
  max_capacity INTEGER NOT NULL DEFAULT 1,
  endpoint_url VARCHAR(500),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meeting_participants (
  id VARCHAR(96) PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  display_name VARCHAR(255) NOT NULL,
  platform_participant_id VARCHAR(255),
  speaker_id VARCHAR(64),
  is_bot BOOLEAN NOT NULL DEFAULT FALSE,
  first_joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_left_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_meeting_participants_meeting ON meeting_participants (meeting_id);

CREATE TABLE IF NOT EXISTS meeting_participant_events (
  id BIGSERIAL PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  participant_id VARCHAR(96) REFERENCES meeting_participants(id) ON DELETE CASCADE,
  display_name VARCHAR(255) NOT NULL,
  event_type VARCHAR(32) NOT NULL CHECK (event_type IN ('JOINED', 'LEFT')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source VARCHAR(64) NOT NULL DEFAULT 'PROVIDER_ROSTER'
);

CREATE INDEX IF NOT EXISTS idx_participant_events_meeting_time ON meeting_participant_events (meeting_id, occurred_at);

CREATE TABLE IF NOT EXISTS meeting_artifacts (
  id VARCHAR(96) PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  type VARCHAR(32) NOT NULL CHECK (type IN ('AUDIO', 'VIDEO', 'SCREENSHOT', 'SLIDE', 'TRANSCRIPT', 'RECORDING_MANIFEST')),
  storage_provider VARCHAR(32) NOT NULL DEFAULT 'LOCAL',
  object_key VARCHAR(1000) NOT NULL,
  mime_type VARCHAR(128) NOT NULL,
  file_size_bytes BIGINT NOT NULL DEFAULT 0,
  duration_seconds INTEGER,
  checksum_sha256 VARCHAR(128),
  upload_status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
  retention_until TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meeting_artifacts_meeting ON meeting_artifacts (meeting_id, type);

CREATE TABLE IF NOT EXISTS transcript_segments (
  id BIGSERIAL PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL,
  start_ts NUMERIC(10, 3) NOT NULL,
  end_ts NUMERIC(10, 3) NOT NULL,
  speaker_id VARCHAR(64) NOT NULL DEFAULT 'Unknown Speaker',
  speaker_name VARCHAR(255),
  text TEXT NOT NULL,
  confidence NUMERIC(4, 3),
  language VARCHAR(16),
  is_partial BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (meeting_id, segment_index)
);

CREATE INDEX IF NOT EXISTS idx_transcript_segments_meeting ON transcript_segments (meeting_id, start_ts);

-- Preserve legacy meeting_summaries table and extend cleanly
CREATE TABLE IF NOT EXISTS meeting_summaries (
  id VARCHAR(64) PRIMARY KEY,
  meeting_title VARCHAR(255) NOT NULL,
  meeting_url VARCHAR(500) NOT NULL,
  platform VARCHAR(50) DEFAULT 'GOOGLE_MEET',
  company_name VARCHAR(255),
  status VARCHAR(50) NOT NULL,
  raw_transcript TEXT NOT NULL,
  audio_url TEXT,
  video_url TEXT,
  structured_summary JSONB,
  capture_source VARCHAR(50) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS meeting_action_items (
  id VARCHAR(96) PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  role VARCHAR(64) NOT NULL DEFAULT 'GENERAL',
  task TEXT NOT NULL,
  owner VARCHAR(255),
  deadline VARCHAR(128),
  status VARCHAR(32) NOT NULL DEFAULT 'OPEN',
  evidence_ts NUMERIC(10, 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_action_items_meeting ON meeting_action_items (meeting_id);

CREATE TABLE IF NOT EXISTS meeting_jobs (
  id VARCHAR(96) PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  job_type VARCHAR(32) NOT NULL CHECK (job_type IN ('DISPATCH', 'TRANSCRIBE', 'DIARIZE', 'SUMMARIZE')),
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LEASED', 'COMPLETED', 'FAILED', 'CANCELLED')),
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner VARCHAR(128),
  lease_expires_at TIMESTAMPTZ,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meeting_jobs_poll ON meeting_jobs (status, run_at);

CREATE TABLE IF NOT EXISTS meeting_events (
  id BIGSERIAL PRIMARY KEY,
  meeting_id VARCHAR(64) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  old_state VARCHAR(40),
  new_state VARCHAR(40) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  source_component VARCHAR(64) NOT NULL,
  error_details JSONB,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meeting_events_meeting_time ON meeting_events (meeting_id, occurred_at);

CREATE TABLE IF NOT EXISTS webhook_events (
  id BIGSERIAL PRIMARY KEY,
  event_id VARCHAR(128) NOT NULL UNIQUE,
  source VARCHAR(64) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(32) NOT NULL DEFAULT 'PROCESSED',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe backfill of legacy meeting_summaries rows into meeting_sessions
INSERT INTO meeting_sessions (
  id, meeting_title, provider, meeting_url, scheduled_at, state, capture_source, created_at
)
SELECT
  ms.id,
  ms.meeting_title,
  CASE
    WHEN ms.platform IN ('GOOGLE_MEET', 'ZOOM', 'MS_TEAMS') THEN ms.platform
    ELSE 'GOOGLE_MEET'
  END,
  ms.meeting_url,
  ms.created_at,
  CASE
    WHEN ms.status = 'COMPLETED' THEN 'COMPLETED'
    WHEN ms.status = 'FAILED' THEN 'FAILED'
    WHEN ms.status = 'PROCESSING' THEN 'PROCESSING'
    WHEN ms.status = 'IN_CALL' THEN 'IN_MEETING'
    ELSE 'SCHEDULED'
  END,
  COALESCE(ms.capture_source, 'BOT'),
  ms.created_at
FROM meeting_summaries ms
ON CONFLICT (id) DO NOTHING;

INSERT INTO schema_migrations (version) VALUES ('001_initial_schema') ON CONFLICT (version) DO NOTHING;
