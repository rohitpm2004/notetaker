-- Migration 006: Hybrid Guest-First + Dedicated Admin-Bot Escalation Policy
-- Supports free guest-first entry with dynamic user assistant naming and 1-time fallback
-- to an org-owned VALID dedicated bot when the meeting blocks unsigned guests.

ALTER TABLE org_policies
  ADD COLUMN IF NOT EXISTS join_strategy VARCHAR(32) NOT NULL DEFAULT 'DEDICATED_FIRST';

ALTER TABLE meeting_sessions
  ADD COLUMN IF NOT EXISTS guest_escalation_used BOOLEAN NOT NULL DEFAULT FALSE;
