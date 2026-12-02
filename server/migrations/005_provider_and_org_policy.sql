-- 005_provider_and_org_policy.sql
-- Multi-platform bot identities, capture provider tracking, org policies, cross-employee dedup, and webhook dead-lettering

ALTER TABLE bot_identities DROP CONSTRAINT IF EXISTS bot_identities_assigned_worker_id_key;

ALTER TABLE bot_identities
    ADD COLUMN IF NOT EXISTS auth_type VARCHAR(32) NOT NULL DEFAULT 'LEGACY_COOKIE_SESSION',
    ADD COLUMN IF NOT EXISTS provider_login_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS provider_login_group_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS max_concurrent_sessions INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS active_session_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS bot_identity_leases (
    bot_identity_id VARCHAR(64) NOT NULL REFERENCES bot_identities(id) ON DELETE CASCADE,
    session_id VARCHAR(64) NOT NULL,
    leased_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (bot_identity_id, session_id)
);

CREATE TABLE IF NOT EXISTS org_policies (
    org_id VARCHAR(64) PRIMARY KEY,
    default_capture_provider VARCHAR(32) NOT NULL DEFAULT 'SELF_HOSTED',
    allow_guest_fallback BOOLEAN NOT NULL DEFAULT FALSE,
    allowed_platforms JSONB NOT NULL DEFAULT '["GOOGLE_MEET","ZOOM","MS_TEAMS"]'::JSONB,
    require_admin_bot_approval BOOLEAN NOT NULL DEFAULT FALSE,
    assistant_group_email VARCHAR(255),
    default_bot_display_name VARCHAR(120) NOT NULL DEFAULT 'Sampark Saathi AI Meeting Assistant',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE meeting_sessions
    ADD COLUMN IF NOT EXISTS capture_provider VARCHAR(32) NOT NULL DEFAULT 'SELF_HOSTED',
    ADD COLUMN IF NOT EXISTS external_bot_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS admission_status VARCHAR(64),
    ADD COLUMN IF NOT EXISTS access_classification VARCHAR(32),
    ADD COLUMN IF NOT EXISTS dedup_key VARCHAR(255);

CREATE INDEX IF NOT EXISTS idx_meeting_sessions_dedup_key
    ON meeting_sessions (dedup_key)
    WHERE state NOT IN ('FAILED', 'CANCELLED', 'ACCESS_DENIED', 'ORGANIZATION_POLICY_BLOCKED', 'AUTHENTICATION_REQUIRED');

CREATE TABLE IF NOT EXISTS calendar_event_subscribers (
    id SERIAL PRIMARY KEY,
    org_id VARCHAR(64) NOT NULL,
    session_id VARCHAR(64) NOT NULL,
    calendar_event_id VARCHAR(128) NOT NULL,
    user_id VARCHAR(128) NOT NULL,
    attendee_email VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (org_id, calendar_event_id)
);

ALTER TABLE calendar_events
    ADD COLUMN IF NOT EXISTS event_override VARCHAR(24) NOT NULL DEFAULT 'AUTO',
    ADD COLUMN IF NOT EXISTS recurring_series_override VARCHAR(24);

ALTER TABLE webhook_events
    ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'PROCESSED',
    ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_error TEXT,
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ;
