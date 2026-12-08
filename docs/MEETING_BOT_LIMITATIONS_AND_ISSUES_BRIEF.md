# Sampark Saathi Meeting Bot — Root-Cause Issues & Scaling Brief

**Prepared:** 2026-12-03  
**Purpose:** Single summary document for engineering & management review covering why Google Meet guest joining fails, why one bot/email cannot join multiple simultaneous meetings, and the active bugs blocking production reliability.

---

## Executive Summary (1-Minute Read)

1. **Guest joining fails in Docker because Google blocks unauthenticated automated Chrome sessions:** Even on wide-open meetings (`"This call is open to anyone"`), Google Meet rejects our headless/Xvfb Docker Chrome at `CreateMeetingDevice` with `HTTP 403: The caller does not have permission`. A signed-in Google session on the **exact same Docker container** passes `26/26` RPCs (`HTTP 200`) and joins/records normally.
2. **One bot/account cannot capture 5 simultaneous meetings:** Each `meeting-bot` + `chrome-cdp` container pair captures audio from a single PulseAudio sink (`virtual_output.monitor`), so **1 worker = 1 live call at a time**. Right now, our `docker-compose.yml` only defines **2 workers**, and our database only has **1 valid test Gmail account** (`max_concurrent_sessions = 1`).
3. **Production is currently blocked by 5 codebase/ops bugs:** Most critically, a stuck `PROCESSING` session (`test 5`) has permanently locked the only valid bot identity, and the org policy (`GUEST_FIRST_HYBRID`) still tries broken guest mode before signing in.

---

## Issue 1: Why the Bot Cannot Join Google Meet as an Anonymous Guest

Controlled A/B tests on the exact same live open meeting (`https://meet.google.com/gkt-bykp-ipd`) proved that guest failure is **not** caused by wrong URLs, empty guest names, or fake media flags:

| Test | Setup | `ResolveMeetingSpace` | `CreateMeetingDevice` | Result |
| :--- | :--- | :--- | :--- | :--- |
| **A** | Normal human guest in Firefox (`"rohit"`) | `200` | `200` | **JOINED** |
| **B** | Production Docker CDP (`browser.newContext()` + fake media devices) | **`403`** | Not reached | **REJECTED** |
| **C1** | Clean Docker CDP (`browser.newContext()`, **no** fake media devices) | **`403`** | Not reached | **REJECTED** |
| **C2** | Clean Docker CDP (`browser.contexts()[0]` persistent context, **no** fake devices) | **`200`** (typed name & clicked `Join now`) | **`403`** (`The caller does not have permission`) | **REJECTED** |
| **D** | **Authenticated session (`storageState` with `SAPISIDHASH`)** on the same Docker `chrome-cdp` | `200` (Sync RPC) | **`200`** (`26/26` RPCs `200`) | **JOINED & RECORDED** |
| **E** | Playwright Windows Chrome (`webdriver: true`) | **`403`** | Not reached | **REJECTED** |

### Why Guest Mode Fails
1. **Primary Cause — Google BotGuard / Client-Integrity Check (`HTTP 403`):** Even when `ResolveMeetingSpace` succeeds (**Test C2**), Google checks the `x-goog-meeting-botguardid` token on `CreateMeetingDevice` and rejects unauthenticated automated/Xvfb sessions (`webdriver: false` + clean devices still got `403`). Bypassing BotGuard or spoofing fingerprints violates platform controls and is unreliable.
2. **Secondary Code Bug — `browser.newContext()` Creates Cookie-less Sessions (`chromium.ts:363`):** Over CDP, `chromium.ts` creates a brand-new incognito-like context (`0` cookies), causing Meet to fail even earlier at `ResolveMeetingSpace` (`403`).
3. **Host Policy Reality:** Even if BotGuard did not block, any Google Workspace meeting configured as **Trusted** or **Restricted** rejects unauthenticated external guests by design.

**Conclusion:** Anonymous guest mode cannot be the primary production strategy in Docker. **Authenticated joining (`AUTHENTICATED_FIRST`) using dedicated Google Workspace bot accounts is the only proven reliable path.**

---

## Issue 2: Why One Secondary Email / Bot Cannot Join Multiple Simultaneous Meetings

If meetings run **sequentially** (one finishes before the next starts), **1 worker + 1 signed-in account** handles all of them cleanly.  
If meetings **overlap** (e.g., 5 meetings running simultaneously, or a 30–60 min meeting starting every 15 minutes), **1 bot cannot join multiple calls at once** due to two hard bottlenecks:

### Bottleneck A — Worker & Audio Capture Architecture (`1 Container = 1 Live Call`)
* In `GoogleMeetBot.ts` (lines 130–140, 1464–1484), each `meeting-bot` records system audio from its paired `chrome-cdp` container's single PulseAudio sink (`tcp:<cdpHost>:4713`).
* In `server/src/services/workerManager.ts` (lines 35–36), each worker enforces `maxCapacity: 1`.
* If one Chrome/PulseAudio container joined two meetings simultaneously, **audio from both calls would mix into one corrupt file**.
* **Current state:** `bot-engine/docker-compose.yml` only defines **2 worker pairs** (`meeting-bot`+`chrome-cdp` on `:3001`, and `meeting-bot-2`+`chrome-cdp-2` on `:3002`), so Docker itself caps concurrency at **2 meetings max** right now. Supporting `N = 5` simultaneous meetings requires **5 isolated `meeting-bot` + `chrome-cdp` pairs** (`~1 GB` `/dev/shm` + Chrome + Xvfb + FFmpeg RAM/CPU per pair).

### Bottleneck B — Google Account Pool & Concurrency (`bot_identities`)
* **Current live DB state:** Only **1** `VALID` identity exists (`kirsagarmenaka@gmail.com`, a personal test Gmail, locked at `max_concurrent_sessions = 1`). The other two seeded slots (`rohith.barabari@gmail.com` = `REVOKED`, `Sampark Saathi Assistant 2` = `UNCONFIGURED`) cannot be used.
* **Risk of reusing 1 Google account across 5 parallel containers:** Even if each worker loads `storageState` in an isolated container, logging the **exact same Gmail/Workspace user** into 5 live Google Meet calls simultaneously risks Google session invalidation, rate-limiting/anti-abuse locks, and participant confusion.
* **Production requirement:** To run **5 simultaneous meetings** reliably, we need **5 dedicated Google Workspace bot accounts** (e.g., `assistant-1@company.com` … `assistant-5@company.com`) paired with **5 workers**, or queued scheduling when all slots are busy.

---

## Issue 3: All Active Bugs & Operational Gaps in the Current Codebase

1. **CRITICAL — Stale Identity Lock (`test 5` stuck in `PROCESSING`):**
   * `kirsagarmenaka@gmail.com` (`bot_1796122288273_4ez5`) currently shows `active_session_count = 1` / `max_concurrent_sessions = 1` bound to `meet_1796304630056_697sa` (`test 5`), whose worker exited (`Exited (137)`) while the session stayed `PROCESSING`.
   * `server/src/database.ts` (lines 2045–2070) cleans leases **only** for terminal states (`COMPLETED`, `FAILED`, `CANCELLED`, etc.)—`bot_identity_leases` has no TTL, heartbeat expiration, or worker-reconciliation logic for crashed non-terminal sessions.
   * **Impact:** No new authenticated meeting (or guest escalation) can allocate this account until the lock is safely reconciled.
2. **Wrong Default Org Strategy (`GUEST_FIRST_HYBRID` instead of `AUTHENTICATED_FIRST`):**
   * `org_policies` (`default-org`) is set to `join_strategy = GUEST_FIRST_HYBRID` (`allow_guest_fallback = true`).
   * Every Meet link wastes time attempting anonymous guest join first, hits `HTTP 403`, and only then relies on `webhooks.ts` to escalate once to the signed-in account. If `kirsagarmenaka@gmail.com` is busy/locked, or if Meet triggers `GOOGLE_SECURITY_CHALLENGE`/`HOST_DENIED`, escalation fails completely.
3. **Using a Personal Gmail Instead of Organization Workspace Bot Accounts:**
   * `kirsagarmenaka@gmail.com` is a proof-of-concept test account. Consumer `@gmail.com` sessions have no centralized Workspace admin control, expire unpredictably, and lack org-internal Trusted meeting privileges.
4. **Session Expiry Is Not Auto-Detected During Joins:**
   * When a stored Google session expires mid-flight and redirects to Sign-In, the bot identity isn't automatically marked `EXPIRED`, allowing repeat dispatch failures until an admin manually verifies or reconnects it.
5. **Conflicting Docker Media Flags (`start-chrome-cdp.sh` vs `chromium.ts`):**
   * `bot-engine/scripts/start-chrome-cdp.sh` (lines 104–105) still launches Chrome with `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream` (causing `fake_device_0` / green preview), overriding `chromium.ts`'s omission of fake flags over CDP. Verified clean test (`ab-clean-chrome-cdp`) confirmed PulseAudio captures `48 kHz` stereo Opus without fake devices.
6. **Playwright vs Chrome Version Skew:**
   * `bot-engine/package.json` runs **Playwright `1.45.3`**, while `chrome-cdp` runs **Chrome `158.0.8127.88`**, creating unnecessary CDP protocol drift.
7. **Misleading Diagnostic Screenshot Timing (`GoogleMeetBot.ts:467` vs `:612`):**
   * `diagnostic_page.png` is captured before `fillGuestNameInput()`, making logs look like the bot failed to type its name even when it did.
8. **Trusted / Restricted Meeting Invitation Dependency:**
   * Even with a valid signed-in bot account, **Restricted** or external **Trusted** Google Meet rooms can reject or hold uninvited bots unless the meeting organizer invites the bot account (or our employee uses incremental `calendar.events` write scope to add the bot on owned events).
9. **Dashboard Visibility & Error Classification:**
   * Webhook escalation needs an atomic idempotency guard (`WHERE guest_escalation_used = FALSE`) and cleaner UI state telemetry distinguishing `AUTHENTICATION_EXPIRED`, `NO_AVAILABLE_BOT_IDENTITY`, `INVITATION_REQUIRED`, `HOST_DENIED`, `GOOGLE_SECURITY_CHALLENGE`, and `DOCKER_FAILURE`.

---

## Decisions & Resources Needed From Senior / Leadership

| Decision | Options / Recommendation | Why Needed |
| :--- | :--- | :--- |
| **1. Default Join Policy** | Switch default to **`AUTHENTICATED_FIRST`** (keep guest mode optional/manual). | Eliminates guaranteed guest `403` failures and wasted dispatch latency. |
| **2. Dedicated Bot Accounts** | Provision **`N` Google Workspace bot accounts** (e.g., `assistant-1@domain.com` … `assistant-5@domain.com`) matching target concurrency. | Replaces personal test Gmail; enables parallel meetings without single-account throttling and grants internal org trust for company calls. |
| **3. Server / Docker Capacity** | Size host RAM/CPU for **1 `meeting-bot` + 1 `chrome-cdp` pair per concurrent meeting** (currently 2 pairs; need 5 pairs for 5 simultaneous calls). | Prevents PulseAudio cross-meeting audio mixing and `worker-1/2` saturation. |
| **4. Approve Fix Rollout** | Execute [implementation_plan.md](file:///C:/Users/kirsa/.gemini/antigravity/brain/9497661b-1836-4b68-9ee8-4263a9f8f7f8/implementation_plan.md) (Phase 1 lease recovery → Phase 8 full A/B & concurrency verification). | Fixes stale `test 5` lock, Docker media/Playwright skew, idempotent escalation, and UI telemetry without rewriting existing AI/recording pipelines. |
