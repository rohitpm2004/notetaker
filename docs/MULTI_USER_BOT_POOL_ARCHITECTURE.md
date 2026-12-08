# Sampark Saathi — Multi-User Bot Pool & Dynamic Worker Architecture

## 1. Architecture Overview & Flow Diagram

Sampark Saathi separates **authenticated Google Bot Identities** (owned by users or an organization's shared pool) from **Docker Worker Containers** (isolated Chrome + PulseAudio + FFmpeg execution slots).

```mermaid
flowchart LR
    User["User"] --> MyBots["My Bots UI"]
    MyBots -->|"Add / Verify / Manage"| BotPool["Multi-Tenant Bot Identity Pool (PG + Encrypted Creds)"]
    User -->|"Schedule Meeting"| Queue["Durable Fair Queue (PG meeting_jobs)"]
    Queue --> Scheduler["Dynamic Scheduler (Tenant/User Quotas + Eligibility)"]
    BotPool -->|"LRU + Priority Select"| Reservation["Atomic Identity Reservation (PG Transaction + TTL)"]
    Scheduler --> Reservation
    Reservation --> Orchestrator["WorkerOrchestrator (Pool or Dynamic Docker)"]
    Orchestrator -->|"Idle Slot or Spawn"| Worker["Docker Worker Container (meeting-bot + chrome-cdp)"]
    Worker -->|"Inject storageState into Isolated Context"| Meet["Google Meet"]
    Meet -->|"PulseAudio + MediaRecorder + Captions"| Pipeline["Finalization Pipeline (Whisper + DeepSeek)"]
    Pipeline -->|"Transcript, Summary, Media"| Storage["PostgreSQL & Media Storage"]
    Worker -->|"Heartbeat / Complete / Release"| Orchestrator
    Orchestrator -.->|"Stale TTL Reclaim & Health"| Redis["Optional Redis Worker Mode / Telemetry"]
```

- **PostgreSQL (`database.ts`)**: Durable source of truth for `bot_identities`, `bot_identity_leases`, `worker_executions`, `meeting_sessions`, `meeting_jobs` (with round-robin fair interleaving across users/tenants), `meeting_workers`, `org_policies`, and `bot_identity_audit_logs`.
- **Redis (`bot-engine/`)**: Optional queue consumer (`REDIS_CONSUMER_ENABLED=true`) in `bot-engine`; core control-plane coordination runs on PostgreSQL + HTTP worker heartbeats so capacity, leasing, and queue state remain strongly consistent without split-brain locks.

---

## 2. Multi-Tenant Bot Identity Model & Status Lifecycle

### Ownership & Isolation
- Every user-added bot stores `owner_user_id` and `organization_id` (backend-enforced across `/api/bot/my-bots*`). User A can never list, connect, verify, rename, disable, delete, or schedule User B's private bots.
- Organization-shared bots (`owner_user_id IS NULL`) live scoped to `organization_id` and are managed in **Admin & Bots**.
- Admin fleet view (`GET /api/admin/fleet`) exposes masked emails (`a1***@gmail.com`) and status summaries for user bots without exposing raw credentials or filesystem paths.

### Centralized Account States
Shared identically between `server/src/types.ts` and `client/src/types/meeting.ts`:
- `PENDING_CONNECTION` — Account registered, no verified session yet
- `AUTHENTICATING` — Interactive login in progress
- `CONNECTED` / `READY` — Verified session with Google auth cookies; eligible for scheduling
- `VERIFYING` — Active verification check running
- `BUSY` — Holding an active meeting reservation
- `REAUTH_REQUIRED` — Google session expired/revoked; owner alerted; excluded without disturbing other ready accounts
- `AUTH_FAILED` — Validation/login failure
- `DISABLED` — Manually disabled (`isEnabled = false`)
- `DISCONNECTING` — Removal in progress

---

## 3. Google Authentication & Browser Profile Persistence

- **No Google Passwords**: Passwords are never requested, logged, or stored.
- **Dual Connection Flow**:
  - **Local Dev**: Opens an isolated Playwright Chrome window (`save_google_session.js`) guarded by a per-identity single-flight lock and temp-file cleanup.
  - **Headless Cloud / Production**: Accepts validated Playwright `storageState` JSON (`validateGoogleStorageState` verifies Google auth cookies and filters Cookie headers strictly to `.google.com` during session verification).
- **Encrypted Storage & Backend Profile References**:
  - `storageState` JSON is encrypted via AES-256-GCM using `encryptBotCredentials()` (`BOT_SESSION_ENCRYPTION_KEY` or `OAUTH_TOKEN_ENCRYPTION_KEY`; production disables legacy key fallback unless `ALLOW_LEGACY_DEV_KEY_MIGRATION=true`).
  - Backend generates opaque `profile_storage_reference` (`prof_<id>`). Raw `profileDir` paths are never returned in `PublicBotIdentity` responses and cannot be supplied by regular users.
  - Active `chrome-cdp` sidecars inject per-job `storageState` into fresh isolated `browser.newContext({ storageState })` instances, preventing Windows NTFS/OneDrive `SingletonLock` corruption and PulseAudio cross-talk.

---

## 4. Identity Scheduling & Atomic Reservations

1. **Identity Policy (`botIdentityPolicy.ts`)**: Filters by platform, enabled status, `VALID` auth, non-busy slot availability, `organizationId`, and `ownerUserId`. Ranks optional caller `preferredBotIdentityId` > personal pool > invited assistant > workspace domain match > worker affinity, breaking ties fairly by `priority ASC` and **Least-Recently-Used (`lastUsedAt ASC`)**.
2. **Pre-flight Eligibility**: Emits explicit `MeetingEligibilityStatus` (`ELIGIBLE`, `INVITATION_REQUIRED`, `ACCESS_UNVERIFIED`, `HOST_ADMISSION_REQUIRED`, `INELIGIBLE`) and respects host denials (`HOST_DENIED` / `GOOGLE_SECURITY_CHALLENGE` never auto-cycle accounts).
3. **Reservation Lifecycle (`bot_identity_leases`)**: `AVAILABLE -> RESERVED -> PROVISIONING -> JOINING -> WAITING_FOR_HOST -> RECORDING -> FINALIZING -> RELEASED`. Concurrent dispatch claims rows atomically via PostgreSQL `SELECT ... FOR UPDATE` inside a transaction with `lease_expires_at` (`IDENTITY_RESERVATION_TTL`, default `180s`).
4. **Failure Isolation & Stale Recovery**:
   - Expired Google cookies (`SIGN_IN_PAGE`, `SESSION_EXPIRED`) mark only that single account `REAUTH_REQUIRED` and emit `BOT_REAUTH_REQUIRED` SSE alerts to its owner.
   - Docker/network infrastructure errors fail/retry without invalidating healthy Google credentials.
   - Crashed/offline workers release stuck reservations via `pollWorkerHealth` + `reclaimExpiredReservations()`.

---

## 5. Dynamic Worker Orchestration & Capacity Controls

- **`WorkerOrchestrator` (`server/src/services/workerOrchestrator.ts`)**:
  - **`pool` mode (default)**: Uses warm configured workers (`MEETING_BOT_URLS`) plus dynamically self-registered workers (`POST /api/workers/register`, `POST /api/workers/heartbeat`) and records `worker_executions`.
  - **`docker` mode (`WORKER_ORCHESTRATOR_MODE=docker`)**: Dynamically spawns isolated `chrome-cdp` + `meeting-bot` container pairs via Docker CLI with `--cpus`, `--memory`, unique host port mapping, health polling, and automatic idle teardown (`WORKER_IDLE_TIMEOUT`).
- **Environment Controls**:
  - `MAX_BOTS_PER_USER` (default `5`)
  - `MAX_ACTIVE_MEETINGS_PER_USER` (default `3`)
  - `MAX_ACTIVE_MEETINGS_PER_TENANT` (default `10`)
  - `MAX_GLOBAL_ACTIVE_MEETINGS` (default `25`)
  - `MAX_WORKER_CONTAINERS` (default `10`)
  - `WORKER_ORCHESTRATOR_MODE` (`pool` | `docker`)
  - `WORKER_CPU_LIMIT` (`2.0`), `WORKER_MEMORY_LIMIT` (`2g`)
  - `WORKER_STARTUP_TIMEOUT` (`30000`), `WORKER_IDLE_TIMEOUT` (`120000`)
  - `IDENTITY_RESERVATION_TTL` (`180` seconds)
  - `BOT_SESSION_ENCRYPTION_KEY` (dedicated encryption key for bot cookie blobs)
  - `ALLOW_LEGACY_PROFILE_DIR` (`false` default; set `'true'` only for trusted admin host path mounts)

---

## 6. Database Migration & Rollback
- **Forward**: `server/migrations/010_multi_user_bot_pool_and_workers.sql`
- **Rollback**: `server/migrations/rollback/010_rollback.sql` removes added tables/columns cleanly without touching existing `meeting_sessions`, `bot_identities` credentials, or historical summaries.

---

## 7. Known Limitations & Measured Test Scope
- Connecting 100 Google accounts does not guarantee 100 simultaneous meetings; active concurrency is strictly bounded by available worker containers/slots (`workerPool.totalSlots`) and host/EC2 CPU/RAM (1 Chrome + PulseAudio + FFmpeg meeting worker requires ~1.5–2 vCPU & ~1.5–2 GB RAM).
- Automated multi-user, race-condition, queue overflow, expiry-isolation, and 20-meeting progressive load simulation tests run in `server/src/multiUserBotPool.test.ts` with mocked worker HTTP dispatch (`fetch`) against the in-memory/file fallback DB; live Docker container spawning (`WORKER_ORCHESTRATOR_MODE=docker`) requires host Docker socket/CLI access outside the sandbox.
