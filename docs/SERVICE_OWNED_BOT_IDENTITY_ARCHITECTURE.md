# Service-Owned Bot Identity Architecture

**Last Updated:** 2026-12-01  
**Primary Capture Engine:** `ExistingSelfHostedBotProvider` (`bot-engine` Playwright/Chromium + PulseAudio + FFmpeg)  
**Optional Managed Provider:** `RecallMeetingProvider` (off unless `RECALL_API_KEY` is configured)

---

## 1. Core Architectural Separation

| Plane | Identity Type | Used For | Isolated Storage |
| :--- | :--- | :--- | :--- |
| **Employee Identity** | Google OAuth (`UserProfile`, `MEMBER` / `ADMIN`) | App login, calendar sync, auto-join preferences, transcript/summary access | `meeting_users`, `calendar_connections.encrypted_refresh_token` |
| **Bot Identity** | Platform-owned service pool (`BotIdentityRecord`) | Joining Meet, Zoom, Teams; waiting room & recording | `bot_identities.encrypted_storage_state`, `provider_login_group_id`, `bot_identity_leases` |

Employee OAuth refresh tokens and browser cookies are **never** copied into `bot-engine` browser contexts.

---

## 2. Database & Domain Extensions (`005_provider_and_org_policy.sql`)

- **`bot_identities`:** Multi-platform (`GOOGLE_MEET`, `ZOOM`, `MS_TEAMS`), `auth_type` (`LEGACY_COOKIE_SESSION`, `SAML_SSO_PROFILE`, `ZOOM_SERVICE_ACCOUNT`, `TEAMS_M365_SERVICE`, `RECALL_LOGIN_GROUP`), `provider_login_group_id`, `max_concurrent_sessions`, `active_session_count`, `bot_identity_leases` M:N join table.
- **`org_policies`:** Organization-level `default_capture_provider` (`SELF_HOSTED` default), strict `allow_guest_fallback` (**`false` by default**), `assistant_group_email`, and `allowed_platforms`.
- **`meeting_sessions`:** Normalized `capture_provider`, `external_bot_id`, `admission_status`, `access_classification`, and `dedup_key`.
- **`calendar_event_subscribers`:** Links multiple employee calendar events within the same organization to **one** shared `MeetingSession`.

---

## 3. Capability Status

| Capability | Classification | Evidence / Implementation |
| :--- | :--- | :--- |
| Separate Employee OAuth & Bot Credential Vault | **Implemented & Verified** | `server/src/services/botIdentityManager.ts`, `server/src/botIdentity.test.ts` |
| Platform-Scoped Identity Selection (Meet, Zoom, Teams) | **Implemented & Verified** | `server/src/services/botIdentityPolicy.ts`, `server/src/serviceOwnedBot.test.ts` |
| Concurrent Bot Capacity Pooling & Group Invites | **Implemented & Verified** | `server/migrations/005_provider_and_org_policy.sql`, `database.ts` (`bot_identity_leases`) |
| Role-Based Separation (`ADMIN` vs `MEMBER` UI) | **Implemented & Verified** | `server/src/routes/bot.ts`, `server/src/routes/admin.ts`, `client/src/components/NavigationTabs.tsx` |
| Live Google Workspace SAML SSO Bot Domain | **Platform-restricted / Not provisioned** | Requires dedicated paid Google Workspace + SAML SSO profile separate from Barabari Workspace |
