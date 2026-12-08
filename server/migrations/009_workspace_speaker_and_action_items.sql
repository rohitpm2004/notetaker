-- Migration 009: Speaker identity mappings, action item priorities/updates, and transcript bookmarks

CREATE TABLE IF NOT EXISTS speaker_mappings (
  id VARCHAR(128) PRIMARY KEY,
  meeting_id VARCHAR(128) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  speaker_id VARCHAR(64) NOT NULL,
  canonical_name VARCHAR(255) NOT NULL,
  participant_id VARCHAR(128),
  identity_state VARCHAR(32) NOT NULL DEFAULT 'UNVERIFIED',
  confidence NUMERIC(4, 3) NOT NULL DEFAULT 0.500,
  evidence_source VARCHAR(128),
  verified_by VARCHAR(128),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (meeting_id, speaker_id)
);

ALTER TABLE meeting_action_items
  ADD COLUMN IF NOT EXISTS priority VARCHAR(20) NOT NULL DEFAULT 'MEDIUM';

ALTER TABLE meeting_action_items
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS meeting_bookmarks (
  id VARCHAR(128) PRIMARY KEY,
  meeting_id VARCHAR(128) NOT NULL REFERENCES meeting_sessions(id) ON DELETE CASCADE,
  segment_index INT,
  timestamp_sec NUMERIC(10, 3) NOT NULL DEFAULT 0,
  label VARCHAR(255) NOT NULL,
  created_by VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_speaker_mappings_meeting ON speaker_mappings(meeting_id);
CREATE INDEX IF NOT EXISTS idx_meeting_action_items_meeting ON meeting_action_items(meeting_id);
CREATE INDEX IF NOT EXISTS idx_meeting_bookmarks_meeting ON meeting_bookmarks(meeting_id);
