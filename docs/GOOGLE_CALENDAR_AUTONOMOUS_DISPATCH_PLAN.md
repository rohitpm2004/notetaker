# MASTER IMPLEMENTATION PLAN
# SAMPARK SAATHI — GOOGLE CALENDAR INTEGRATION & AUTONOMOUS MEETING DISPATCH

## 1. Executive Summary & Architectural Overview

The objective of this module is to elevate Sampark Saathi from a manual URL-triggered meeting recorder into a **fully autonomous organizational meeting assistant**. 

Employees authenticate via Google OAuth once. Sampark Saathi continuously synchronizes upcoming events from their authorized primary Google Calendar, extracts and validates meeting links (Google Meet, Zoom, MS Teams), deduplicates overlapping organizational invites, schedules exact-time dispatch jobs in PostgreSQL, pre-reserves an available worker, and automatically joins the meeting on the employee's behalf—delivering audio, video, transcripts, and DeepSeek executive summaries directly to their dashboard.

```mermaid
flowchart TD
    subgraph Google Ecosystem
        GC[Google Calendar API]
        GW[Google Watch Webhook / Push]
    end

    subgraph Sampark Saathi Control Plane
        OAUTH[OAuth 2.0 Controller & Token Vault]
        SYNC[CalendarSyncService & Reconciliation Loop]
        CLASS[CalendarEventClassifier & Link Extractor]
        DEDUP[Multi-Employee Deduplication Engine]
        DB[(PostgreSQL / Outbox)]
        SCHED[Meeting Scheduler & Exact-Time Dispatcher]
        WM[WorkerManager & Fencing Guard]
    end

    subgraph Bot Execution Layer
        W1[Worker 1: Port 3001<br/>Chrome CDP 1 + PulseAudio 1]
        W2[Worker 2: Port 3002<br/>Chrome CDP 2 + PulseAudio 2]
        WN[Worker N: Port 300N<br/>Chrome CDP N + PulseAudio N]
    end

    GC -->|Sync Events| SYNC
    GW -->|Change Signal| SYNC
    OAUTH -->|Encrypted Refresh Token| DB
    SYNC --> CLASS
    CLASS --> DEDUP
    DEDUP --> DB
    DB --> SCHED
    SCHED -->|T - 120s: Pre-warm & Reserve| WM
    WM -->|Dispatch| W1
    WM -->|Dispatch| W2
    WM -->|Dispatch| WN
```

---

## 2. Core Architecture Rules & Invariants

1. **Calendar Access $\neq$ Meeting Access:**
   - Google Calendar OAuth grants read-only metadata access (`calendar.events.readonly`).
   - It **does not bypass** Google Meet / Zoom / Teams admission or domain boundaries.
   - The bot enters meetings under its designated identity (`Sampark Saathi AI Assistant (on behalf of Rohith)`), enters the lobby if external, and respects the organizer's admission decision.
2. **Zero Modification to Media/AI Pipeline:**
   - The existing dual-stream PulseAudio loopback, WebM remuxing, MP3 extraction, Whisper transcription, and DeepSeek summarization pipelines are preserved with zero breaking changes.
3. **Decoupled Control Plane:**
   - Calendar synchronization runs exclusively in `server/`. It never talks directly to browser containers. It creates durable scheduled jobs in PostgreSQL that flow through `WorkerManager`.
4. **Offline Resilience:**
   - The employee's laptop does not need to stay on or connected. The server-side scheduler handles dispatch independently.

---

## 3. Database Schema Extensions (Migration 002)

File: `server/migrations/002_google_calendar_integration.sql`

```sql
-- 1. Calendar Connections (1 per employee)
CREATE TABLE IF NOT EXISTS calendar_connections (
  id VARCHAR(64) PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
  user_id VARCHAR(128) NOT NULL,
  google_subject VARCHAR(128) NOT NULL,
  google_email VARCHAR(255) NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  granted_scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  connection_status VARCHAR(32) NOT NULL DEFAULT 'CONNECTED' 
    CHECK (connection_status IN ('CONNECTED', 'SYNCING', 'HEALTHY', 'REAUTH_REQUIRED', 'DISCONNECTED')),
  auto_join_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_join_preferences JSONB NOT NULL DEFAULT '{
    "allowedProviders": ["GOOGLE_MEET", "ZOOM", "MS_TEAMS"],
    "excludePersonalKeywords": ["doctor", "dentist", "lunch", "personal", "1:1 with spouse"],
    "excludePrivateEvents": true,
    "requireManualApproval": false,
    "botDisplayName": "Sampark Saathi AI Assistant"
  }'::JSONB,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  disconnected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_calendar UNIQUE (org_id, user_id, google_email)
);

-- 2. Calendar Sync States (Incremental sync tokens)
CREATE TABLE IF NOT EXISTS calendar_sync_states (
  id VARCHAR(64) PRIMARY KEY,
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  calendar_id VARCHAR(255) NOT NULL DEFAULT 'primary',
  sync_token TEXT,
  last_full_sync_at TIMESTAMPTZ,
  last_incremental_sync_at TIMESTAMPTZ,
  sync_status VARCHAR(32) NOT NULL DEFAULT 'IDLE',
  last_sync_error TEXT,
  CONSTRAINT uq_connection_calendar UNIQUE (calendar_connection_id, calendar_id)
);

-- 3. Calendar Webhook Watch Channels
CREATE TABLE IF NOT EXISTS calendar_watch_channels (
  id VARCHAR(64) PRIMARY KEY,
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  calendar_id VARCHAR(255) NOT NULL DEFAULT 'primary',
  channel_id VARCHAR(128) NOT NULL UNIQUE,
  resource_id VARCHAR(128) NOT NULL,
  channel_token TEXT NOT NULL,
  expiration_at TIMESTAMPTZ NOT NULL,
  channel_status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Synchronized Calendar Events
CREATE TABLE IF NOT EXISTS calendar_events (
  id VARCHAR(64) PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
  calendar_connection_id VARCHAR(64) NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  google_calendar_id VARCHAR(255) NOT NULL,
  google_event_id VARCHAR(255) NOT NULL,
  google_ical_uid VARCHAR(255),
  recurring_event_id VARCHAR(255),
  event_title VARCHAR(500) NOT NULL,
  event_description TEXT,
  event_location TEXT,
  organizer JSONB NOT NULL DEFAULT '{}'::JSONB,
  attendees JSONB NOT NULL DEFAULT '[]'::JSONB,
  provider VARCHAR(32) CHECK (provider IN ('GOOGLE_MEET', 'ZOOM', 'MS_TEAMS')),
  meeting_url VARCHAR(1000),
  scheduled_start_at TIMESTAMPTZ NOT NULL,
  scheduled_end_at TIMESTAMPTZ NOT NULL,
  event_timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  event_status VARCHAR(32) NOT NULL DEFAULT 'CONFIRMED', -- confirmed, tentative, cancelled
  visibility VARCHAR(32) NOT NULL DEFAULT 'default',     -- default, public, private, confidential
  is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  auto_join_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  meeting_session_id VARCHAR(64) REFERENCES meeting_sessions(id) ON DELETE SET NULL,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_connection_google_event UNIQUE (calendar_connection_id, google_event_id)
);

CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events (scheduled_start_at, auto_join_eligible);
CREATE INDEX IF NOT EXISTS idx_calendar_events_url_time ON calendar_events (meeting_url, scheduled_start_at);

-- 5. Linkage in meeting_sessions
ALTER TABLE meeting_sessions 
  ADD COLUMN IF NOT EXISTS calendar_event_id VARCHAR(64) REFERENCES calendar_events(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_dispatched BOOLEAN NOT NULL DEFAULT FALSE;
```

---

## 4. Phased Implementation Roadmap

### Phase 1: OAuth 2.0 Token Vault & Connection Management
1. **Google API Client Setup:** Install `googleapis` in `server/`.
2. **AES-256-GCM Token Encryption:**
   - Master encryption key via `OAUTH_TOKEN_ENCRYPTION_KEY` in `server/.env`.
   - Never log tokens or store raw secrets in plaintext.
3. **Endpoints:**
   - `GET /api/calendar/google/connect`: Generates cryptographically secure `state` + PKCE, signs into session, redirects with `access_type=offline`, `prompt=consent`.
   - `GET /api/calendar/google/callback`: Validates state, exchanges code for tokens, retrieves user profile, encrypts refresh token, records `calendar_connections`.
   - `GET /api/calendar/connections`: Returns connected Google account info and sync health.
   - `DELETE /api/calendar/connections/:id`: Stops watch channels, deletes tokens, cancels unstarted future jobs, marks disconnected.

### Phase 2: Calendar Synchronization Engine
1. **Initial Full Sync:**
   - Queries `calendar.events.list` for the authorized primary calendar.
   - Lookahead window: configured via `GOOGLE_CALENDAR_LOOKAHEAD_DAYS=90`.
   - Page expansion with `pageToken`, expanding recurrences (`singleEvents=true`).
   - Persists final `nextSyncToken` in `calendar_sync_states`.
2. **Incremental Sync:**
   - Reuses `syncToken` to fetch delta changes only.
   - Handles HTTP 410 (invalid/expired syncToken) gracefully by wiping local sync state and performing a fresh full sync.
3. **Push Webhooks (`/api/webhooks/google-calendar`):**
   - Validates `X-Goog-Channel-Token` against database secret.
   - Enqueues a debounced incremental sync job in Redis (avoids multiple bursts).
4. **Safety Fallback Poll:**
   - Runs every 15 minutes (`GOOGLE_CALENDAR_RECONCILE_SECONDS=900`) to guarantee zero missed meetings even if webhooks fail or local dev lacks public tunnel.

### Phase 3: Event Classification & Link Extraction Engine
File: `server/src/services/calendarEventClassifier.ts`
1. **Provider Regex & Sanitization:**
   - **Google Meet:** `hangoutLink` or `conferenceData.entryPoints[type=video].uri` or `meet.google.com/([a-z]{3}-[a-z]{4}-[a-z]{3})`.
   - **Zoom:** `https://([a-z0-9-]+\.)?zoom\.us/(j|my)/([0-9]+)\S*`.
   - **MS Teams:** `https://teams\.microsoft\.com/l/meetup-join/\S*`.
2. **Eligibility Filtering:**
   - Ignore all-day events (`is_all_day === true`).
   - Ignore cancelled/declined events (`attendee.responseStatus === 'declined'`).
   - Exclude private events if `excludePrivateEvents === true`.
   - Exclude events matching blacklisted keywords (`lunch`, `dentist`, `personal`).
3. **Multi-Employee Deduplication:**
   - If 3 employees from the same organization have the same meeting URL at the same start time:
   - Create **one** `meeting_sessions` record.
   - Link all 3 `calendar_events` to that single session.
   - Avoid spawning 3 duplicate bots into the same call.

### Phase 4: Exact-Time Scheduler & Worker Capacity Allocation
1. **Timing Model:**
   - `T_start`: Meeting start time in UTC.
   - `T_prewarm = T_start - 120s`: Pre-warm worker, verify PulseAudio and browser container health, reserve slot in `WorkerManager`.
   - `T_join = T_start + MEETING_JOIN_LEAD_SECONDS` (default: 0s): Trigger join call into meeting room.
2. **PostgreSQL Durable Outbox:**
   - Scheduled jobs are stored in `meeting_jobs` with exact `run_at` timestamps.
   - Survives server restarts. A startup recovery scanner checks for due jobs.
3. **Capacity Forecasting & Warning:**
   - When meetings overlap and active workers equal `maxCapacity` (e.g. 2/2 or 5/5):
   - Jobs are queued with a clear warning: `CAPACITY_QUEUED`.
   - Next available idle worker immediately picks up the job within the grace window (`MEETING_MISSED_START_GRACE_SECONDS=120`).

### Phase 5: Modernized Frontend Dashboard Integration
File: `client/src/views/CalendarTab.tsx` + `App.tsx` navigation
1. **Connected Accounts Card:**
   - Google Avatar, email, connection status badge (`HEALTHY`, `SYNCING`, `REAUTH_REQUIRED`).
   - "Connect Google Calendar" / "Disconnect" buttons.
2. **Auto-Join Preferences:**
   - Master toggle: `Automatically join my eligible meetings` [ON/OFF].
   - Platform selectors: [x] Google Meet, [x] Zoom, [x] MS Teams.
   - Excluded keywords tag input.
   - Bot Display Name customizer.
3. **Upcoming Meetings Timeline:**
   - Cards showing upcoming calls, meeting platform icon, start time in local timezone (`Asia/Kolkata`).
   - "Auto-Join Active" badge or manual toggle override for individual meetings.
   - Worker reservation indicator (`Worker 1 Reserved` or `Capacity Warning`).

---

## 5. Verification & Testing Matrix

| Test Suite | Scenario | Acceptance Criteria |
|---|---|---|
| **OAuth Security** | CSRF / Invalid State | Backend rejects callback with HTTP 403; state consumed once |
| **Token Vault** | AES-256-GCM | Refresh token encrypted at rest in DB; decrypted only during API calls |
| **Initial Sync** | 90-day lookahead | All events parsed, recurrences expanded, nextSyncToken saved |
| **Incremental Sync** | Event Rescheduled | Sync detects new `start.dateTime`, updates scheduled job timestamp |
| **Event Deletion** | Event Cancelled | Sync marks event `CANCELLED`, cancels scheduled outbox job |
| **Link Extraction** | Safe HTML parsing | Extracts valid Meet/Zoom/Teams link; rejects SSRF or malicious links |
| **Deduplication** | 3 employees, same call | 1 bot session created; 3 calendar event references linked |
| **Worker Isolation** | 2 simultaneous calls | Worker 1 & Worker 2 record independently on port 3001 & 3002 |
| **Server Restart** | Recovery scanner | Server reboot while job is pending picks up job at exact scheduled time |

---

## 6. Required Documentation Deliverables

1. `docs/GOOGLE_CALENDAR_INTEGRATION_ARCHITECTURE.md`: Complete architectural guide.
2. `docs/GOOGLE_OAUTH_SETUP_GUIDE.md`: Step-by-step Google Cloud Console setup (Internal vs External).
3. `docs/CALENDAR_SYNC_AND_WEBHOOKS.md`: Push webhook and incremental sync documentation.
4. `docs/AUTO_JOIN_POLICY.md`: Consent, privacy, keyword filtering, and deduplication rules.
5. `docs/CALENDAR_PRODUCTION_RUNBOOK.md`: Troubleshooting, token rotation, and operations guide.
