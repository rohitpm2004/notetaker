-- Rollback for Migration 010
-- Preserves bot_identities base rows, encrypted credentials, and historical meeting_sessions.

DROP INDEX IF EXISTS idx_worker_exec_status;
DROP INDEX IF EXISTS idx_worker_exec_meeting;
DROP INDEX IF EXISTS idx_bot_leases_expiry;
DROP INDEX IF EXISTS idx_bot_leases_identity;
DROP INDEX IF EXISTS idx_bot_identities_status;
DROP INDEX IF EXISTS idx_bot_identities_org;

DROP TABLE IF EXISTS worker_executions;

ALTER TABLE meeting_sessions DROP COLUMN IF EXISTS preferred_bot_identity_id;
ALTER TABLE meeting_sessions DROP COLUMN IF EXISTS eligibility_status;

ALTER TABLE org_policies DROP COLUMN IF EXISTS max_active_meetings_per_tenant;
ALTER TABLE org_policies DROP COLUMN IF EXISTS max_active_meetings_per_user;
ALTER TABLE org_policies DROP COLUMN IF EXISTS max_bots_per_user;

ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS idempotency_key;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS failure_reason;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS released_at;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS last_heartbeat_at;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS lease_expires_at;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS reservation_status;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS worker_id;
ALTER TABLE bot_identity_leases DROP COLUMN IF EXISTS id;

ALTER TABLE bot_identities DROP COLUMN IF EXISTS credential_revoked_at;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS credential_key_version;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS priority;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS last_error_message;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS last_error_code;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS last_used_at;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS last_authenticated_at;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS profile_storage_reference;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS verification_status;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS identity_status;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS avatar_url;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS provider_account_id;
ALTER TABLE bot_identities DROP COLUMN IF EXISTS organization_id;
