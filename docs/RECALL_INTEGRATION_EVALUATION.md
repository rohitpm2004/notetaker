# Recall.ai & Reference Product Architecture Evaluation

**Last Updated:** 2026-12-01  
**Decision:** Sampark Saathi operates as a **self-owned alternative** using `ExistingSelfHostedBotProvider` by default (`$0` Recall dependency), while retaining a clean optional `RecallMeetingProvider` adapter behind `MeetingCaptureProvider`.

---

## 1. Reference Product Findings

- **Fireflies.ai (`Fred`):** Separates employee calendar OAuth from service-owned `fred@fireflies.ai` identity; supports organizer-only, teammate-only, invited-only, and keyword skip controls; queues as `Waiting Room` when host is absent and never skips locked lobbies.
- **Read.ai:** Combines calendar sync, dynamic assistant display naming, and bot participation. Note on **Google Meet Native Recording:** Google officially **retired the Meet Media API Developer Preview** (new signups closed; endpoints shut down Jan 15, 2027). The GA **Google Meet REST API v2** exposes post-meeting Drive artifacts only when paid Workspace hosts explicitly record in Google Meet.
- **Recall.ai Architecture Mapping:**
  - `POST /api/v1/bot` with `join_at` **> 10 minutes ahead** avoids ad-hoc `507` capacity pressure.
  - Signed-in Google bots rely on a separate paid Workspace, Legacy SAML SSO, **Google Login Groups** (`/api/v2/google-login-groups/`, `/api/v2/google-logins/`), and a **~30 concurrent session buffer** per Google login.
  - Recall webhooks (`bot.in_waiting_room`, `bot.in_call_recording`, `bot.recording_permission_denied`, `video_mixed.done`, `audio_mixed.done`) sign payloads using Standard Webhooks / Svix HMAC headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`).

---

## 2. Architecture Implemented in Sampark Saathi

1. **Retained Calendar Sync:** Keeps our existing `GoogleAuthService` + `CalendarSyncService` (no duplicate Recall Calendar V2 integration).
2. **`MeetingCaptureProvider` Interface (`server/src/providers/`):**
   - `ExistingSelfHostedBotProvider`: **Active primary provider** wrapping `bot-engine` workers.
   - `RecallMeetingProvider`: Ready REST + Svix HMAC + artifact download adapter (`server/src/providers/RecallMeetingProvider.ts`) active only when `RECALL_API_KEY` is provided.
   - `NativeGoogleMeetArtifactProvider`: Gated optional GA REST v2 adapter (`ENABLE_GOOGLE_MEET_NATIVE_PROVIDER=true`), returning clear `UNSUPPORTED_BY_PLATFORM` outside eligible Workspace calls.

---

## 3. Capability Status

| Capability | Status |
| :--- | :--- |
| Self-Hosted `bot-engine` Capture Provider | **Implemented (Primary)** |
| `RecallMeetingProvider` REST, HMAC & Artifact Adapter | **Implemented & Mock-Verified (Unconfigured without `RECALL_API_KEY`)** |
| Real-Time Google Meet Media API | **Not Available (Deprecated / Shutting down Jan 15, 2027)** |
| Optional Google Meet REST v2 Post-Call Artifacts | **Platform-restricted (Gated Workspace host recording only)** |
