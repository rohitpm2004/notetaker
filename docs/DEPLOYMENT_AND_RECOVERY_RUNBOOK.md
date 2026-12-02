# Sampark Saathi — Production Deployment & Recovery Runbook

## 1. Environment Configuration
1. Copy `server/.env.example` → `server/.env` and `bot-engine/.env.example` → `bot-engine/.env`.
2. Set strong secrets (never commit `.env`, `google_auth.json`, or `google_account.json`):
   - `DATABASE_URL`: PostgreSQL 16 connection string.
   - `GROQ_API_KEY` & `DEEPSEEK_API_KEY`: AI provider keys (`ALLOW_MOCK_AI=false` in production).
   - `API_AUTH_TOKEN`: Bearer token for user-facing `/api/*` endpoints.
   - `BOT_WEBHOOK_SECRET` & `BOT_SERVICE_KEY`: HMAC-SHA256 webhook verification and worker-to-control-plane auth.
   - `MAX_RECORDING_DURATION_MINUTES=480` (8 hours) and `MEETING_EMPTY_GRACE_PERIOD_SECONDS=300` (5 minutes).
   - `MEETING_BOT_URLS`: Comma-separated list of isolated worker endpoints (e.g. `http://worker-1:3000,http://worker-2:3000,http://worker-3:3000`) for concurrent meetings.

## 2. Startup Sequence
1. Start PostgreSQL (`docker compose up -d postgres`).
2. Start Control Plane (`npm run --prefix server build && npm run --prefix server start`). Startup automatically runs `server/migrations/001_initial_schema.sql`.
3. Start Worker Pool (`docker compose -f bot-engine/docker-compose.yml up -d --build`).
4. Start Frontend (`npm run --prefix client build` served behind Nginx/CDN, or `npm run client:dev` locally).

## 3. Recovery Procedures
- **Worker Crash During Active Meeting:** `WorkerManager.pollWorkerHealth()` marks stale workers `OFFLINE` after 90s; if partial media was saved to `bot-engine/assets/recordings/<meetingId>*`, `POST /api/meetings/:id/end` or `POST /api/meetings/:id/retry` finalizes the preserved recording without re-joining.
- **Failed Summarization After Successful Transcription:** `finalizeMeeting()` persists `raw_transcript` and `transcript_segments` before calling DeepSeek. Calling `POST /api/meetings/:id/retry` re-runs DeepSeek without re-running Whisper or re-recording.
- **Duplicate Webhooks / End Requests:** `webhook_events.event_id` unique constraint + `DatabaseService.claimProcessingLock()` guarantee at-most-once processing.
