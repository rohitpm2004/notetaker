-- Migration 007: Meet Reliability Diagnostics, Bot Profile Dirs & 4-Mode Join Policy
ALTER TABLE meeting_sessions
  ADD COLUMN IF NOT EXISTS diagnostics JSONB;

ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS profile_dir VARCHAR(512);
