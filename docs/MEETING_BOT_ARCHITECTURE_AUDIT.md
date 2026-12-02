# Sampark Saathi — Meeting Bot Architecture Audit (Phase 0)

**Audit Date:** 2026-11-27  
**Baseline Verified:**
- `bot-engine` upstream commit: `screenappai/meeting-bot` `v1.2.35` (`1447ed3a38ce052a694872141a9b7085189e8513`) with 10 locally modified files (`+433 / -64` lines) and 6 untracked local files.
- `server`: `npm run server:build` (`tsc`) passes; `npm run server:test` (`vitest run`) passes `2/2` tests (`src/deepseek.test.ts` only).
- `client`: `npm run client:build` (`tsc && vite build`) passes.
- `bot-engine`: `npm run --prefix bot-engine build` (`tsc`) fails in local checkout (`'tsc' is not recognized` — `typescript` is missing from `bot-engine/package.json` `devDependencies`).

---

## 1. Existing Architecture
- **Frontend (`client/`):** React 18 + TypeScript + Vite 6 + Tailwind CSS (`:3000`, proxies `/api` → `:5000`). Single-page `App.tsx` (684 lines) polling `GET /api/meetings` every 4s.
- **Control Plane (`server/`):** Express 4 + TypeScript (`:5000`). Owns HTTP APIs, PostgreSQL (`pg`) + `local_meetings_db.json` dual persistence (`database.ts`), FFmpeg + Groq Whisper (`transcription.ts`), DeepSeek summarization (`deepseek.ts`), Google session auth (`save_google_session.js`), and an in-process Playwright fallback (`NativeMeetingBotService` in `bot.ts`).
- **Execution Plane (`bot-engine/`):** Dockerized `screenappai/meeting-bot` (`:3001` → `:3000`), paired with `chrome-cdp` (real Chrome + Xvfb + nginx on `:9223`) and `redis:7-alpine` (`:6379`).

---

## 2. Verified Capability Matrix

| Capability | Google Meet | Zoom | Microsoft Teams |
| :--- | :--- | :--- | :--- |
| **URL validation** | **Partial** — No pre-launch validation in `server/src/index.ts` or `bot-engine/src/app/google.ts`; post-navigation domain check only (`GoogleMeetBot.ts:238-246`). | **Implemented upstream (not integrated)** — No pre-launch validation in `app/zoom.ts`; `ZoomBot.ts:160-173` only rewrites `/j/` → `/wc/join/`. Not callable from `server` or `client`. | **Implemented upstream (not integrated)** — No URL validation in `app/microsoft.ts` or `MicrosoftTeamsBot.ts`. Not callable from `server` or `client`. |
| **Scheduled dispatch** | **Missing** — Immediate dispatch only (`POST /api/meetings/dispatch`). No scheduler, timezone, or durable queue. | **Missing** — Not integrated into `server` or `client`. | **Missing** — Not integrated into `server` or `client`. |
| **Bot joining** | **Working (code-verified)** — `GoogleMeetBot.ts` via CDP/local Chrome + `google_auth.json` cookie injection; fallback `NativeMeetingBotService` in `server/src/bot.ts`. | **Implemented upstream (not integrated)** — `ZoomBot.ts` web client (`#webclient` / `/wc/join/`). Not wired to `server`. | **Implemented upstream (not integrated)** — `MicrosoftTeamsBot.ts` browser prejoin flow. Not wired to `server`. |
| **Waiting room** | **Working (code-verified)** — Polls up to `JOIN_WAIT_TIME_MINUTES` (default 10m in `config.ts`, 2m in `.env.example`), distinguishes denial vs timeout (`GoogleMeetBot.ts:518-761`). | **Implemented upstream (not integrated)** — Polls `#wc-footer` for `<n>participants` (`ZoomBot.ts:304-379`). | **Implemented upstream (not integrated)** — Waits for `Leave` button (`MicrosoftTeamsBot.ts:297-314`). |
| **Participant tracking** | **Partial** — Polls UI `[data-avatar-count]` / `People` badge count only (`GoogleMeetBot.ts:1104-1238`). No participant names, roster, join/leave events, or speaker attribution. | **Implemented upstream (not integrated, count-only)** — `RecordingTask.ts:175-242` reads first button matching `/^\d+/`. No roster/names. | **Implemented upstream (not integrated, count-only)** — `MicrosoftTeamsBot.ts:657-729` parses roster badge count & page text. No roster/names. |
| **Audio capture** | **Working (code-verified)** — Browser `getDisplayMedia` (`preferCurrentTab: true`) + `MediaRecorder` 2s base64 chunks (`GoogleMeetBot.ts:969-1019`) → `DiskUploader` → `_audio.mp3`. Fallback `bot.ts` captures **0 audio** (captions only). | **Implemented upstream (not integrated)** — `RecordingTask.ts:69-112` (`getDisplayMedia` + `MediaRecorder`). | **Implemented upstream (not integrated)** — `FFmpegRecorder` captures PulseAudio `virtual_output.monitor` (`MicrosoftTeamsBot.ts:367-439`, `ffmpegRecorder.ts:75-78`). |
| **Video capture** | **Working (code-verified)** — Composite tab video via `getDisplayMedia` + `MediaRecorder` (`.webm` VP9/Opus). | **Implemented upstream (not integrated)** — Composite tab video via `RecordingTask.ts`. | **Implemented upstream (not integrated)** — `FFmpegRecorder` `x11grab` (`1280x720@25`, `+0,80` kiosk offset). |
| **Screen sharing** | **Composite only** — Captured as part of rendered Meet tab; no separate slide/frame extraction. | **Implemented upstream (not integrated, composite only)** — Captured in tab video. | **Implemented upstream (not integrated, composite only)** — Captured in `x11grab` viewport. |
| **Long meetings (>5h)** | **Missing / Broken** — `MAX_RECORDING_DURATION_MINUTES` defaults to `180` min (`config.ts:68`); `server/src/index.ts` & `MediaRecorder` buffer/chunking not validated for >5h; no segment manifest. | **Missing** — Hardcapped at `180` min (`config.ts:68`). | **Missing** — Hardcapped at `180` min (`config.ts:68`); `MicrosoftTeamsBot.ts:823` reads entire `outputPath` into RAM via `fs.readFileSync()`. |
| **Reconnection** | **Missing** — `isOnValidGoogleMeetPage()` immediately stops recording if Meet page/buttons disappear (`GoogleMeetBot.ts:1441-1488`). | **Missing** — No in-meeting reconnect. | **Missing** — No in-meeting reconnect. |
| **Concurrent sessions** | **Missing / Broken** — `JobStore.ts:9,19-23` enforces single `isRunning` mutex (`409 Conflict`). `NativeMeetingBotService` shares single `server/bot_profile` directory. | **Missing** — Same `globalJobStore` bottleneck. | **Missing** — Same `globalJobStore` bottleneck & shared PulseAudio `virtual_output.monitor` / X11 `:99`. |

---

## 3. Existing Working Functionality
- End-to-end Google Meet dispatch (`POST /api/meetings/dispatch` → `bot-engine` `/google/join` → `DiskUploader.uploadRecordingToLocalBackend()` → `/api/meetings/:id/audio` → Groq Whisper → DeepSeek → dashboard).
- FFmpeg audio extraction (`16kHz` mono `48kbps` MP3) and 10-minute chunking for files `> 18 MB` in `server/src/transcription.ts`.
- Interactive Google account sign-in (`save_google_session.js`) and session verification (`GET /api/bot/google-account`).
- Simulation endpoint (`POST /api/meetings/simulate`) and manual audio upload (`POST /api/meetings/:id/audio`).

---

## 4. Partially Implemented Functionality
- **Zoom & Microsoft Teams:** Full browser bots exist upstream in `bot-engine`, but `server/src/index.ts` hardcodes `platform: 'GOOGLE_MEET'` (`:317, 557, 593`) and `/google/join` (`:331`), and `client/src/App.tsx` only accepts Google Meet links.
- **Redis Queue:** `RedisConsumerService` & `RedisMessageBroker` exist in `bot-engine`, but `REDIS_CONSUMER_ENABLED=false` by default, and `BLMOVE` lacks leases, heartbeats, or crash recovery.
- **Live Captions in `GoogleMeetBot.ts`:** `screenAppSendCaption` is exposed (`:908-922`), but no browser-side `MutationObserver` invokes it.

---

## 5. Missing Requirements
1. Persistent scheduling (UTC storage, IANA timezone, durable queue surviving restarts, pre-warming).
2. True concurrent multi-meeting execution (isolated workers, profiles, CDP contexts, and leases).
3. Centralized lifecycle state machine with persisted transition audit log (`meeting_events`).
4. 5-minute empty-room grace period (currently `LONE_PARTICIPANT_EXIT_DELAY_SECONDS` is `10s`, and `detectIncrediblySilentMeeting` terminates on 1–2 min audio silence!).
5. >5-hour (480 min) segmented recording with segment manifest, FFprobe validation, and non-blocking memory usage.
6. Speaker diarization & participant roster/join-leave tracking.
7. Two-stage long-transcript summarization with Zod schema validation and no fake mock summaries in production.
8. Real-time frontend updates (SSE/WebSockets) and synchronized audio/video + transcript playback.
9. Authentication, RBAC, org isolation, HMAC-signed webhooks, and SSRF URL validation.

---

## 6. Critical Architectural Problems
- **Race Condition on Completion:** Clicking "End Call & Summarize" (`POST /api/meetings/:id/end`) and `DiskUploader` posting to `POST /api/meetings/:id/audio` can run Whisper + DeepSeek concurrently on the same meeting and overwrite each other.
- **In-Process Browser Fallback (`server/src/bot.ts`):** Launches headed Chromium inside the Express API process using a shared `server/bot_profile` directory, risking API OOM/hangs and profile lock collisions.
- **External CDP Context Leak (`GoogleMeetBot.ts:102-104`):** Closes `page` but never `context.close()` when `isExternalBrowserContext(context)` is true, leaking a `BrowserContext` per job inside `chrome-cdp`.
- **Silent Upload Failure (`disk-uploader.ts:803-806`):** `uploadRecordingToLocalBackend()` catches `axios.post` errors and returns `true`, causing temp files to be deleted even when upload fails.

---

## 7. Security Vulnerabilities
- **Unauthenticated Control Plane:** All `/api/*` endpoints (including `/api/config/deepseek`, `/api/config/groq`, `/api/meetings/dispatch`) have zero authentication/RBAC.
- **Committed/Unignored Secrets & Session Files:** `bot-engine/.gitignore` and `bot-engine/.dockerignore` do not exclude `google_auth.json`, `google_account.json`, or `.env` (in `.dockerignore`), risking baking live Google cookies and API keys into Docker images (`COPY . .`).
- **Hardcoded Credentials:** `docker-compose.yml` and `server/src/database.ts:18` default to `postgres:password123`.
- **Unauthenticated CDP & Local Webhooks:** `chrome-cdp` nginx proxy (`:9223`) has `--remote-allow-origins='*'` with no auth; `/v2/meeting/app/bot/status` and `/api/meetings/:id/audio` accept unauthenticated requests.
- **Credential Leakage in Logs/Queues:** `AxiosError` logging (`app/google.ts:107-115`) logs `error.response.config` containing `Authorization` and `x-sa-api-key` headers; `AzureBlobStorageProvider.getSignedUrl()` appends raw `sasToken` to notification payloads.

---

## 8. Concurrency, Recording & Platform Limitations
- **Concurrency:** `JobStore` (`isRunning = true`) allows 1 job per `bot-engine` container.
- **Recording:** `MicrosoftTeamsBot` loads the entire recording into RAM (`fs.readFileSync`) before upload; `getDisplayMedia` in `GoogleMeetBot`/`ZoomBot` sends 2s base64 strings over Playwright's `exposeFunction` bridge; `FFmpegRecorder` in Teams hardcodes `:99` + `virtual_output.monitor`, preventing >1 Teams bot per container.
- **Platform:** `ZoomBot` intercepts `**/*.exe` without `route.abort()`/`continue()`, potentially stalling requests; `RecordingTask` for Zoom reads participant count from the first `<button>` starting with digits (`/^\d+/`) without verifying it's the roster button.

---

## 9. Database Consistency Problems
- Dual-write (`local_meetings_db.json` + PostgreSQL) drifts when Postgres is temporarily unreachable.
- `DatabaseService.saveMeeting()` `ON CONFLICT (id) DO UPDATE` (`database.ts:90-95`) omits `company_name` and `meeting_title`.
- Schema is created via unversioned `CREATE TABLE IF NOT EXISTS` at startup with no migrations, no foreign keys, and no event/artifact/participant/transcript tables.
- `@types/express: ^5.0.0` is paired with `express: ^4.21.2` in `server/package.json`.

---

## 10. Recommended Changes & Migration Risks
- **Changes:** Separate Control Plane (`server`) from Execution Plane (`bot-engine` workers); introduce PostgreSQL migrations + centralized state machine + single finalization pipeline; add durable scheduler + Redis/BullMQ-style worker lease pool; refactor `bot-engine` into `providers/` (`google-meet`, `zoom`, `microsoft-teams`); implement 5-min empty-room grace, 8-hour segmented recording, diarization, Zod-validated DeepSeek intelligence, SSE events, and auth/HMAC security.
- **Migration Risks:** Backfilling existing `meeting_summaries` rows into the new `meeting_sessions` + `meeting_summaries` relational schema without data loss; preserving legacy `/api/meetings/*` response shapes for existing UI callers during transition.
