# Google Meet Join Operations Runbook

## 1. Join Strategy Configuration (`Admin & Bots -> Organization Policy`)
- **`GUEST_FIRST` (Default / Recommended):** Joins uninvited links first as guest (`<FirstName>'s Assistant`). If Google Meet blocks anonymous guest entry (`GUEST_ACCESS_REJECTED` / `"You can't join this video call"`), escalates **once** to an idle `VALID` service bot (`Barabaris assistant`, etc.). Never escalates on `HOST_DENIED` (`ACCESS_DENIED`) or `GOOGLE_SECURITY_CHALLENGE`.
- **`AUTHENTICATED_FIRST`:** Uses dedicated `VALID` service bot accounts first; falls back to guest only when `allowGuestFallback` is enabled.
- **`GUEST_ONLY`:** Uses guest mode strictly; never falls back to admin bot identities.
- **`AUTHENTICATED_ONLY`:** Requires an authenticated dedicated bot; never uses anonymous guest mode.

---

## 2. Provisioning & Rotating a Persistent Google Workspace Bot Identity
1. Create a dedicated Google Workspace account for the assistant (e.g., `assistant-pool-1@yourcompany.com`) — **never** an employee personal account or Read.ai-linked Gmail.
2. In **Admin & Bots → Dedicated Organization Bot Identities**, set:
   - **Platform:** `GOOGLE_MEET`
   - **Profile Dir (`GOOGLE_CHROME_USER_DATA_DIR` mount path inside container):** optional isolated path per identity (e.g., `/usr/src/app/.chrome-profiles/assistant-1`). Identities with `profileDir` are strictly locked to `maxConcurrentSessions = 1`.
3. Authorize interactively via an administrator session (completing any MFA legitimately), verify status turns `VALID`, and confirm Read.ai / external third-party note-takers are **disconnected** from that email.

---

## 3. Diagnostic Triage & Failure Codes
Inspect separated counters via `GET /api/admin/join-metrics` or the **Operations / Admin & Bots** tabs:
- **`GUEST_ACCESS_REJECTED` / `AUTHENTICATION_REQUIRED`:** Google Meet refused unauthenticated guest access or host disabled knocking. Solution: use `GUEST_FIRST` or `AUTHENTICATED_FIRST` with an invited `VALID` service bot.
- **`HOST_DENIED`:** Live human host clicked **Deny** in Meet (`ACCESS_DENIED`). Do not retry automatically.
- **`GUEST_ADMISSION_TIMEOUT`:** Host did not admit within `GUEST_ADMISSION_TIMEOUT_SECONDS` (default `600s` = 10 min).
- **`GOOGLE_SECURITY_CHALLENGE`:** Google challenged the session. Requires legitimate administrator review/re-verification on the dedicated profile; never automate bypasses.
- **`CHROME_START_FAILURE` / `CDP_CONNECTION_FAILURE` / `AUDIO_INITIALIZATION_FAILURE`:** Infrastructure error — inspect `docker logs bot-engine-chrome-cdp-1` & `docker logs bot-engine-meeting-bot-1` (`df -h /dev/shm`, `pactl info`), **not** a Google Meet access-policy error.

---

## 4. Safe AWS Production Guidance
- **Profile Persistence:** Mount encrypted EFS/EBS volumes onto `/usr/src/app/.chrome-profiles/<bot-id>` (never commit cookies/profiles to Git).
- **Private CDP Security Group:** Expose `:9223` (`chrome-cdp`) only to the co-located/private VPC worker task; never open `:9222`/`:9223` to `0.0.0.0/0`.
- **Single-Writer Rule:** Assign at most one active `meeting-bot` worker task per mutable Chrome `profileDir`.
