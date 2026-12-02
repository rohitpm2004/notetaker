# Platform Identity Capability Matrix

**Last Updated:** 2026-12-01

| Platform | Identity Mode | Auth Storage / Mechanism | Concurrency Model | Implementation Status |
| :--- | :--- | :--- | :--- | :--- |
| **Google Meet** | Service-owned Google Workspace account / Login Group | Encrypted Playwright session (`bot_identities`) or `RECALL_LOGIN_GROUP` | Pool slots (`max_concurrent_sessions` via `bot_identity_leases`) | **Implemented (Verified live on self-hosted guest/dev; SAML Workspace domain not provisioned)** |
| **Google Meet** | Anonymous Guest (`${FirstName}'s Assistant`) | None (explicit opt-in via `org_policies.allow_guest_fallback`) | 1 worker container per concurrent call | **Implemented & Validated (`OPEN` / personal calls when not blocked by Workspace/IP filter)** |
| **Google Meet** | Native Google Meet REST v2 (`GOOGLE_MEET_NATIVE`) | Workspace conference record artifacts (post-call only) | N/A | **Platform-restricted / Optional (Disabled by default)** |
| **Zoom** | Service-owned Zoom account | Isolated `ZOOM_SERVICE_ACCOUNT` entry in `bot_identities` | Pool slots per Zoom account / worker | **Implemented in Control Plane (`ZoomBot` web client in `bot-engine`; live Zoom call untested in session)** |
| **Microsoft Teams** | Service-owned M365 Business bot account or Guest | Isolated `TEAMS_M365_SERVICE` entry in `bot_identities` | Pool slots per worker; personal Teams auth-only not supported | **Implemented in Control Plane (`MicrosoftTeamsBot` in `bot-engine`; live Teams call untested in session)** |
