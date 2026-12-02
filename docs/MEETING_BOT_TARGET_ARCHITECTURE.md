# Sampark Saathi — Target Architecture (Control Plane & Execution Plane)

## 1. Architectural Separation

1. **Control Plane (`server/`):**
   - Express API with Auth/RBAC (`x-api-key` / JWT / org scoping), Zod request validation, SSRF-safe URL validation, and HMAC-verified bot webhooks.
   - **Authoritative Store:** PostgreSQL 16 with versioned SQL migrations (`server/migrations/`).
   - **Centralized Lifecycle State Machine (`server/src/services/stateMachine.ts`):** Enforces valid transitions (`SCHEDULED` → `QUEUED` → `PREPARING` → `JOINING` → `WAITING_FOR_ADMISSION` → `IN_MEETING` → `RECORDING` → `EMPTY_GRACE_PERIOD` ↔ `RECORDING` → `FINALIZING` → `PROCESSING` → `COMPLETED` / `FAILED` / `CANCELLED` / `ADMISSION_TIMEOUT`) and records every transition in `meeting_events`.
   - **Durable Scheduler (`server/src/services/scheduler.ts`):** Persists UTC `scheduled_at` + IANA `timezone` in `meeting_sessions`, uses PostgreSQL transactional outbox (`meeting_jobs`) + polling/Redis queue so restarts never drop scheduled meetings, pre-warms workers before `scheduled_at`, and records `dispatch_delay_ms` separately from `admission_duration_ms`.
   - **Single Completion Pipeline (`server/src/services/finalization.ts`):** Atomic `UPDATE ... WHERE state IN (...)` lock into `PROCESSING` so `/end`, `/audio`, and webhooks are strictly idempotent and never run duplicate Whisper/DeepSeek jobs.
   - **Realtime Events (`GET /api/events`):** Server-Sent Events (SSE) stream pushing state, participant, and notification updates to `client/`.

2. **Execution Plane (`bot-engine/`):**
   - **Universal Provider Registry (`bot-engine/src/providers/`):** `MeetingProviderAdapter` interface implemented by `google-meet/`, `zoom/`, and `microsoft-teams/` adapters, selected via `registry/`.
   - **Worker Pool & Lease Manager:** Each worker registers in `meeting_workers`, sends periodic heartbeats, acquires a lease with a monotonic `fencing_token`, and runs **one isolated browser session per active job** (unique `userDataDir` / `BrowserContext` per `botId`, closed cleanly in `finally`). Stale leases are recovered automatically.
   - **Long-Meeting Segmented Media Pipeline:** Configurable `MAX_RECORDING_DURATION_MINUTES=480` (8 hours) and `MEETING_EMPTY_GRACE_PERIOD_SECONDS=300` (5 minutes). Segmented recording with manifest (`recording_manifest`), FFprobe verification, and preserved original video + separate extracted `16kHz` MP3 derivative.
   - **Diarization & Intelligence:** Chunked Groq Whisper with overlap + boundary deduplication + diarization (`speaker_01`, confidence, optional roster mapping, explicit `Unknown Speaker` when uncertain) → two-stage hierarchical DeepSeek extraction validated with Zod (never faking success on missing API key).
