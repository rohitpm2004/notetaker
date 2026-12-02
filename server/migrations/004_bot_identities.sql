-- 004_bot_identities.sql
-- Decouples Employee Calendar Identity from AI Meeting Bot Identities

CREATE TABLE IF NOT EXISTS bot_identities (
    id VARCHAR(64) PRIMARY KEY,
    display_name VARCHAR(120) NOT NULL,
    email VARCHAR(255),
    workspace_domain VARCHAR(255),
    platform VARCHAR(32) NOT NULL DEFAULT 'GOOGLE_MEET',
    assigned_worker_id VARCHAR(64) UNIQUE,
    encrypted_storage_state TEXT,
    auth_status VARCHAR(32) NOT NULL DEFAULT 'UNCONFIGURED'
        CHECK (auth_status IN ('UNCONFIGURED', 'VALID', 'EXPIRED', 'REVOKED')),
    active_session_id VARCHAR(64),
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bot_identity_audit_logs (
    id SERIAL PRIMARY KEY,
    bot_identity_id VARCHAR(64) NOT NULL,
    actor_user_id VARCHAR(128) NOT NULL,
    action VARCHAR(32) NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_identities_worker ON bot_identities (assigned_worker_id);
CREATE INDEX IF NOT EXISTS idx_bot_identities_status ON bot_identities (auth_status, is_enabled);
CREATE INDEX IF NOT EXISTS idx_bot_identity_audit_bot ON bot_identity_audit_logs (bot_identity_id, created_at DESC);

ALTER TABLE meeting_sessions
    ADD COLUMN IF NOT EXISTS bot_identity_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS identity_mode VARCHAR(32),
    ADD COLUMN IF NOT EXISTS join_eligibility_note TEXT;

ALTER TABLE calendar_events
    ADD COLUMN IF NOT EXISTS assistant_invite_status VARCHAR(32) NOT NULL DEFAULT 'NOT_INVITED',
    ADD COLUMN IF NOT EXISTS invited_bot_email VARCHAR(255);
