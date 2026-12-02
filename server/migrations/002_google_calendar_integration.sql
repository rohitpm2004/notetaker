-- Sampark Saathi PostgreSQL Schema & Migration 002
-- Google Calendar Integration, Synchronization States, Watch Channels, and Event Classification.

CREATE TABLE IF NOT EXISTS calendar_connections (
  id VARCHAR(64) PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
  user_id VARCHAR(128) NOT NULL,
  google_subject VARCHAR(128) NOT NULL,
  google_email VARCHAR(255) NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  granted_scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  connection_status VARCHAR(32) NOT NULL DEFAULT 'CONNECTED' 
    CHECK (connection_status IN ('CONNECTED', 'SYNCING', 'HEALTHY', 'REAUTH_REQUIRED', 'DISCONNECTED')),
  auto_join_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_join_preferences JSONB NOT NULL DEFAULT '{
    "allowedProviders": ["GOOGLE_MEET", "ZOOM", "MS_TEAMS"],
    "excludePersonalKeywords": ["doctor", "dentist", "lunch", "personal", "1:1 with spouse"],
    "excludePrivateEvents": true,
    "requireManualApproval": false,
    "botDisplayName": "Sampark Saathi AI Assistant"
  }'::JSONB,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  disconnected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_calendar UNIQUE (org_id, user_id, google_email)
);

CREATE INDEX IF NOT EXISTS idx_calendar_connections_user ON calendar_connections (org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_calendar_connections_status ON calendar_connections (connection_status);

CREATE TABLE IF NOT EXISTS calendar_sync_states (
  id VARCHAR(64) PRIMARY KEY,
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  calendar_id VARCHAR(255) NOT NULL DEFAULT 'primary',
  sync_token TEXT,
  last_full_sync_at TIMESTAMPTZ,
  last_incremental_sync_at TIMESTAMPTZ,
  sync_status VARCHAR(32) NOT NULL DEFAULT 'IDLE',
  last_sync_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_connection_calendar UNIQUE (calendar_connection_id, calendar_id)
);

CREATE TABLE IF NOT EXISTS calendar_watch_channels (
  id VARCHAR(64) PRIMARY KEY,
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  calendar_id VARCHAR(255) NOT NULL DEFAULT 'primary',
  channel_id VARCHAR(128) NOT NULL UNIQUE,
  resource_id VARCHAR(128) NOT NULL,
  channel_token TEXT NOT NULL,
  expiration_at TIMESTAMPTZ NOT NULL,
  channel_status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id VARCHAR(64) PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  google_calendar_id VARCHAR(255) NOT NULL DEFAULT 'primary',
  google_event_id VARCHAR(255) NOT NULL,
  google_ical_uid VARCHAR(255),
  recurring_event_id VARCHAR(255),
  event_title VARCHAR(500) NOT NULL,
  event_description TEXT,
  event_location TEXT,
  organizer JSONB NOT NULL DEFAULT '{}'::JSONB,
  attendees JSONB NOT NULL DEFAULT '[]'::JSONB,
  provider VARCHAR(32) CHECK (provider IN ('GOOGLE_MEET', 'ZOOM', 'MS_TEAMS')),
  meeting_url VARCHAR(1000),
  scheduled_start_at TIMESTAMPTZ NOT NULL,
  scheduled_end_at TIMESTAMPTZ NOT NULL,
  event_timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  event_status VARCHAR(32) NOT NULL DEFAULT 'CONFIRMED',
  visibility VARCHAR(32) NOT NULL DEFAULT 'default',
  is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  auto_join_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  meeting_session_id VARCHAR(64) REFERENCES meeting_sessions(id) ON DELETE SET NULL,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_connection_google_event UNIQUE (calendar_connection_id, google_event_id)
);

CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events (scheduled_start_at, auto_join_eligible);
CREATE INDEX IF NOT EXISTS idx_calendar_events_url_time ON calendar_events (meeting_url, scheduled_start_at);

ALTER TABLE meeting_sessions 
  ADD COLUMN IF NOT EXISTS calendar_event_id VARCHAR(64) REFERENCES calendar_events(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_dispatched BOOLEAN NOT NULL DEFAULT FALSE;
