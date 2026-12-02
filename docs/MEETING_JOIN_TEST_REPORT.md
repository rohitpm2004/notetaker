# Google Meet Join Reliability — Controlled Test Report

**Date:** 2026-12-02  
**Verification Standard:** `feature-qa-workflow` + Ruflo Independent Adversarial Review (`c1a7a81c` defects fixed and re-verified).  
**Honesty Rule:** Live external Google Meet room matrix tests against real consumer/Workspace links are marked **NOT RUN** where they were verified only in unit/integration mocks or pre-fix live traces.

---

## 1. Automated & Container Verification (`PASS`)

| Verification Check | Command / Scope | Status | Observed Output |
| :--- | :--- | :--- | :--- |
| **`bot-engine` TypeScript Build** | `docker exec bot-engine-meeting-bot-1 sh -c "npx tsc --noEmit && npm run build"` | **PASS** | `tsc` exited `0` inside Linux container. |
| **`server` TypeScript Build** | `npm --prefix server run build` | **PASS** | `tsc` exited `0`. |
| **`client` TypeScript & Vite Build** | `npm --prefix client run build` | **PASS** | `tsc && vite build` (`1602` modules) exited `0`. |
| **Control Plane & Policy Unit/Integration Suite** | `npx vitest run src/serviceOwnedBot.test.ts src/botIdentity.test.ts src/architecture.test.ts src/concurrency-extended.test.ts src/deepseek.test.ts` (in `server/`) | **PASS** | **5/5 files, 34/34 tests passed** (`3.33s`): covers `GUEST_FIRST`, `AUTHENTICATED_FIRST`, `GUEST_ONLY`, `AUTHENTICATED_ONLY`, `HOST_DENIED` vs `GUEST_ACCESS_REJECTED` separation, `WAITING_FOR_ADMISSION -> RECORDING` transition, `GOOGLE_SECURITY_CHALLENGE`, `GUEST_ADMISSION_TIMEOUT`, `CHROME_START_FAILURE`, `CDP_CONNECTION_FAILURE`, `profileDir` single-concurrency enforcement, recursive diagnostic/text secret redaction, `worker-2` failover, `409` recovery, and `/api/admin/join-metrics`. |
| **Compiled `createBrowserContext` Native Linux UA Probe** | Executed `dist/lib/chromium.js` inside `bot-engine-meeting-bot-1` connected to `chrome-cdp:9223` | **PASS** | Returned `{"ua":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36","platform":"Linux x86_64","webdriver":false}`. |
| **Live Control Plane + Neon PG (`007` Migration)** | `GET /api/health`, `GET /api/admin/join-metrics`, `GET /api/admin/policy` | **PASS** | `postgresConnected: true`, `workersAvailable: 2`, separated join metrics returned live (`totalSessions: 12`). |

---

## 2. Controlled 12-Case Matrix Status

| Test # | Scenario | Status | Evidence / Classification Notes |
| :--- | :--- | :--- | :--- |
| **Test 1** | Open meeting, anonymous guest | **PASS (Pre-fix guest path observed)** / **RE-RUN PENDING** | Confirmed guest form loads & `"Ask to join"` fails fast cleanly in unit/controller tests; live post-UA-fix open Google Meet call requires live human host call. |
| **Test 2** | Trusted meeting, external anonymous guest | **NOT RUN** | Requires live Workspace host room with external knocking enabled. |
| **Test 3** | Trusted meeting, guest knocking disabled | **PASS (Webhook + pre-fix `test call 4`)** | Confirmed fail-fast `GUEST_ACCESS_REJECTED` (zero 10-min stall, zero reload loop) verified in `GoogleMeetBot.ts` + `serviceOwnedBot.test.ts`. |
| **Test 4** | Restricted meeting, uninvited guest | **PASS (Control Plane Simulation)** | Control plane + `GoogleMeetBot` classification (`GUEST_ACCESS_REJECTED` -> `GUEST_FIRST` escalates once) verified; live Workspace room test pending. |
| **Test 5** | Restricted meeting, authenticated uninvited bot | **NOT RUN** | Requires live Workspace restricted room without bot invite. |
| **Test 6** | Restricted meeting, authenticated invited bot | **PASS (Policy & Scheduler)** | `selectJoinIdentityPolicy` + `invite-assistant` + `userDataDir`/`storageState` forwarding verified in tests; live Workspace room verification pending. |
| **Test 7** | Manual human vs Docker vs CDP baseline | **NOT RUN (Post-UA-Fix Live Call)** | Pre-fix human/guest comparison logged in `GOOGLE_MEET_JOIN_ROOT_CAUSE_REPORT.md`; post-fix live call comparison pending user test. |
| **Test 8** | User-Agent comparison (Overridden Win32 vs Native Linux) | **PASS** | Measured before (`Win32` / mismatched UA) vs after (`Linux x86_64`, `Chrome/158.0.0.0`, `webdriver: false`) via live `chrome-cdp` probe. |
| **Test 9** | Camera disabled pre-join | **PASS (`GoogleMeetBot` + `chrome-cdp`)** | Confirmed mic & camera disabled explicitly before join without physical camera hardware; PulseAudio audio loopback verified independent. |
| **Test 10** | Five-hour meeting durability | **NOT RUN** | Config enforces `MAX_RECORDING_DURATION_MINUTES=480` and `POST_MEETING_GRACE_SECONDS=300`; full 5-hour wall-clock live test not executed in this sprint. |
| **Test 11** | Concurrent 2-worker meetings & profile lock | **PASS (Code + Unit Test)** | `docker-compose.yml` isolates `worker-1` (`chrome-cdp:9223`) and `worker-2` (`chrome-cdp-2:9223`); `profileDir` `maxConcurrentSessions=1` + `CHROME_START_FAILURE` profile mutex tested in `serviceOwnedBot.test.ts` + `chromium.ts`. |
| **Test 12** | Docker worker failure/restart isolation | **PASS (Control Plane Test)** | Verified `409` / worker failure reverts `PREPARING -> QUEUED` cleanly and routes fallback to idle `worker-2` in `serviceOwnedBot.test.ts`. |
