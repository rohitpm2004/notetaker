-- 008_user_backup_bot_email.sql
-- Adds per-user ownership for personal backup bot accounts (strictly separate from employee OAuth)

ALTER TABLE bot_identities
    ADD COLUMN IF NOT EXISTS owner_user_id VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_bot_identities_owner ON bot_identities (owner_user_id);
