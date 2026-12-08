-- Migration 010: Multi-user, multi-account bot pool, durable reservations, and dynamic worker orchestration

ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS organization_id VARCHAR(128) NOT NULL DEFAULT 'default-org';
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS provider_account_id VARCHAR(255);
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS identity_status VARCHAR(32) NOT NULL DEFAULT 'PENDING_CONNECTION';
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS verification_status VARCHAR(32) NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS profile_storage_reference VARCHAR(255);
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS last_authenticated_at TIMESTAMPTZ;
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS last_error_code VARCHAR(128);
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS last_error_message TEXT;
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 100;
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS credential_key_version VARCHAR(32) NOT NULL DEFAULT 'v1';
ALTER TABLE bot_identities
  ADD COLUMN IF NOT EXISTS credential_revoked_at TIMESTAMPTZ;

ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS id VARCHAR(128);
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS worker_id VARCHAR(64);
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS reservation_status VARCHAR(32) NOT NULL DEFAULT 'RESERVED';
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ;
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;
ALTER TABLE bot_identity_leases
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);

CREATE TABLE IF NOT EXISTS worker_executions (
  id VARCHAR(128) PRIMARY KEY,
  worker_id VARCHAR(64) NOT NULL,
  container_id VARCHAR(128),
  meeting_id VARCHAR(128) NOT NULL,
  bot_identity_id VARCHAR(128),
  execution_status VARCHAR(32) NOT NULL DEFAULT 'PROVISIONING',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resource_usage_metadata JSONB,
  last_error TEXT
);

ALTER TABLE org_policies
  ADD COLUMN IF NOT EXISTS max_bots_per_user INT NOT NULL DEFAULT 5;
ALTER TABLE org_policies
  ADD COLUMN IF NOT EXISTS max_active_meetings_per_user INT NOT NULL DEFAULT 2;
ALTER TABLE org_policies
  ADD COLUMN IF NOT EXISTS max_active_meetings_per_tenant INT NOT NULL DEFAULT 10;

ALTER TABLE meeting_sessions
  ADD COLUMN IF NOT EXISTS eligibility_status VARCHAR(40);
ALTER TABLE meeting_sessions
  ADD COLUMN IF NOT EXISTS preferred_bot_identity_id VARCHAR(128);

-- Backfill identity_status & profile_storage_reference safely for existing rows
UPDATE bot_identities
SET
  identity_status = CASE
    WHEN is_enabled = FALSE THEN 'DISABLED'
    WHEN active_session_id IS NOT NULL OR active_session_count > 0 THEN 'BUSY'
    WHEN auth_status = 'VALID' THEN 'READY'
    WHEN auth_status = 'EXPIRED' THEN 'REAUTH_REQUIRED'
    WHEN auth_status = 'REVOKED' THEN 'DISABLED'
    ELSE 'PENDING_CONNECTION'
  END,
  profile_storage_reference = COALESCE(profile_storage_reference, 'prof_' || id)
WHERE profile_storage_reference IS NULL OR identity_status = 'PENDING_CONNECTION';

CREATE INDEX IF NOT EXISTS idx_bot_identities_owner ON bot_identities(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_bot_identities_org ON bot_identities(organization_id);
CREATE INDEX IF NOT EXISTS idx_bot_identities_status ON bot_identities(identity_status);
CREATE INDEX IF NOT EXISTS idx_bot_leases_identity ON bot_identity_leases(bot_identity_id);
CREATE INDEX IF NOT EXISTS idx_bot_leases_expiry ON bot_identity_leases(lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_worker_exec_meeting ON worker_executions(meeting_id);
CREATE INDEX IF NOT EXISTS idx_worker_exec_status ON worker_executions(execution_status);
