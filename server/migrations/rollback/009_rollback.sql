-- Rollback for Migration 009
-- Safely removes speaker_mappings, meeting_bookmarks, and added action item columns
-- without touching meeting_sessions, meeting_summaries, or transcript_segments history.

DROP INDEX IF EXISTS idx_meeting_bookmarks_meeting;
DROP INDEX IF EXISTS idx_meeting_action_items_meeting;
DROP INDEX IF EXISTS idx_speaker_mappings_meeting;

DROP TABLE IF EXISTS meeting_bookmarks;
DROP TABLE IF EXISTS speaker_mappings;

ALTER TABLE meeting_action_items DROP COLUMN IF EXISTS updated_at;
ALTER TABLE meeting_action_items DROP COLUMN IF EXISTS priority;
