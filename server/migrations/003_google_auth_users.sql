-- 003_google_auth_users.sql
-- Unified Google User Authentication for Sampark Saathi

CREATE TABLE IF NOT EXISTS meeting_users (
    id VARCHAR(64) PRIMARY KEY,
    google_id VARCHAR(128) UNIQUE NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    display_name VARCHAR(255) NOT NULL,
    avatar_url TEXT,
    org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
    role VARCHAR(32) NOT NULL DEFAULT 'MEMBER',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Link calendar_connections to the authenticated user ID
DO $$ 
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'calendar_connections' AND column_name = 'user_id'
    ) THEN
        ALTER TABLE calendar_connections ADD COLUMN user_id VARCHAR(64);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_meeting_users_google_id ON meeting_users(google_id);
CREATE INDEX IF NOT EXISTS idx_meeting_users_email ON meeting_users(email);
CREATE INDEX IF NOT EXISTS idx_calendar_connections_user_id ON calendar_connections(user_id);
