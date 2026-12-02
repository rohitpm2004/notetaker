# Google Meet Join Root-Cause Report (Phase 1 Audit)

**Date:** 2026-12-02  
**Audit Scope:** `bot-engine/src/lib/chromium.ts`, `bot-engine/src/bots/GoogleMeetBot.ts`, `bot-engine/src/config.ts`, `bot-engine/scripts/start-chrome-cdp.sh`, `bot-engine/docker-compose.yml`, `server/src/services/scheduler.ts`, live `test call 4` logs & screenshots.  
**Rule Compliance:** Strictly distinguishes **Verified Facts**, **Hypotheses**, **Confirmed Defects**, and **Untested Assumptions**.

---

## 1. Runtime & Version Inventory (Verified)

| Component | Observed Value / Version | Source |
| :--- | :--- | :--- |
| **Playwright** | `1.45.3` (`playwright-extra 4.3.6`, `puppeteer-extra-plugin-stealth 0.0.1`) | `bot-engine/package.json`, `npx playwright --version` in `bot-engine-meeting-bot-1` |
| **Sidecar Browser (`chrome-cdp`)** | `Google Chrome 158.0.8127.88` (Linux `x86_64` Debian Bookworm, headed under `Xvfb :99`, `1280x800`) | `docker exec bot-engine-chrome-cdp-1 google-chrome-stable --version`, `/json/version` |
| **CDP Proxy** | Private internal network only (`nginx` on `:9223 -> 127.0.0.1:9222`, not published to host) | `bot-engine/docker-compose.yml`, `bot-engine/scripts/start-chrome-cdp.sh` |
| **Worker `/dev/shm`** | `1.0G` allocated (`0%` used idle) | `docker exec bot-engine-chrome-cdp-1 df -h /dev/shm` |
| **PulseAudio** | Worker: `Server String: /run/user/0/pulse/native` (`virtual_output` sink + monitor); Sidecar: `UID 1001`, `/run/user/1001` | `pactl info` in `bot-engine-meeting-bot-1`, `start-chrome-cdp.sh` |

---

## 2. Controlled Probe & Incident Findings

### Finding 1 — Hardcoded Windows User-Agent & Stealth Plugin Spoofing Mismatch
* **Classification:** **Confirmed Defect** (Browser Configuration)
* **File & Function:** `bot-engine/src/lib/chromium.ts` (`top-level` lines 2–10; `createBrowserContext` lines 238–249)
* **Evidence:**
  * Live probe on `bot-engine-chrome-cdp-1` (`connectOverCDP`) with current code returned:
    ```json
    {
      "ua": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
      "platform": "Win32",
      "webdriver": false
    }
    ```
  * Native clean Playwright (`chromium.connectOverCDP` with **no** `playwright-extra-plugin-stealth`, **no** `userAgent` override, **no** `addInitScript`) returned:
    ```json
    {
      "ua": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
      "platform": "Linux x86_64",
      "webdriver": false
    }
    ```
* **Observed Behavior:** `chromium.ts:241` injects Windows Chrome `131` on top of Linux Chrome `158`, and `puppeteer-extra-plugin-stealth` partially mutates version/platform (`Win32` on Linux). Moreover, `chrome-cdp` already launches without `--enable-automation`, so `navigator.webdriver` is **already `false` natively** without stealth overrides.
* **Correction:** Remove `playwright-extra` / `puppeteer-extra-plugin-stealth`, remove the `userAgent` Windows override and manual `navigator.webdriver` `addInitScript` on the CDP path, and let real Linux Chrome emit its authentic UA and Client Hints.
* **Hypothesis Status:** Whether removing this mismatch alone eliminates `"You can't join this video call"` on open meetings is **Unconfirmed** until tested cleanly in Phase 2 A/B comparison (Test 8).

### Finding 2 — Guest Form Submission Pattern (`fill()` + `Enter`) & Pre-Join Transition
* **Classification:** **Verified Observation / Unconfirmed Causation Hypothesis**
* **File & Function:** `bot-engine/src/bots/GoogleMeetBot.ts` (`joinMeeting`, lines 360–367 and 425–441)
* **Evidence (`test call 4` — `meet_1796194231330_zdgl5` on 2026-12-02):**
  1. `07:00:18.953Z`: Pre-join screen loaded cleanly with `Continue as guest` (`diagnostic_page.png` saved; footer: *"System info will be sent to confirm you're not a bot"*).
  2. `07:00:21.801Z`: Bot clicked `Continue as guest`, ran `guestNameEl.fill("ROHITH's Assistant")` + `guestNameEl.press('Enter')`.
  3. `07:00:23.981Z`: `[DEBUG-VISIBLE-BUTTONS] []` — zero pre-join buttons visible.
  4. `07:00:39.073Z`: `ask-to-join-button-click-2026-12-02T07-00-39-171Z.png` captured `"You can't join this video call / Your meeting is safe / No one can join a meeting unless invited or admitted by the host"`.
* **Actual Cause:** **Partially Unconfirmed** — `"You can't join this video call"` can result either from Google Meet room access policy blocking guest knocking **or** from Google's client/system check rejecting the automated anonymous guest request. Controlled A/B testing (manual desktop Chrome guest vs native clean CDP vs authenticated bot on the same Meet link) is required to isolate causation cleanly.

### Finding 3 — Pre-Join Camera Message (`Camera not found`)
* **Classification:** **Confirmed Separate Media Condition (Not Proven Admission Cause)**
* **Evidence:** Chrome `diagnostic_page.png` renders `"Camera not found / Make sure your camera is plugged in"` while `Continue as guest` is still active and enabled (`start-chrome-cdp.sh` runs `fake devices: false` for Google Meet because Meet supports camera-off / microphone-off joining).
* **Correction:** Ensure mic and camera stay explicitly disabled before joining, verify PulseAudio output/FFmpeg audio capture independently, and do **not** add fake camera hardware as an attempted access workaround.

### Finding 4 — Fallback Escalation Stall Between Workers (Fixed in Earlier Intervention)
* **Classification:** **Confirmed Defect — Fixed (`server`)**
* **Files:** `server/src/services/scheduler.ts`, `server/src/services/workerManager.ts`, `server/src/routes/webhooks.ts`, `server/src/services/stateMachine.ts`
* **Evidence:** In `test call 4` (`meeting_events` ids `55–58`), `GUEST_BLOCKED_ESCALATED_TO_BOT` queued `Barabaris assistant`, immediately hit `worker-1` while Chrome cleanup took 39s (`07:00:39Z`–`07:01:18Z`), returned `409`, and stranded the session in `JOINING`. Fixed by transitioning `PREPARING -> JOINING` only after worker `202`, excluding `previousWorkerId`, and reverting `PREPARING -> QUEUED` on retryable errors (`31/31` Vitest tests verified).

### Finding 5 — `GOOGLE_CHROME_CDP_URL` Shadows `GOOGLE_CHROME_USER_DATA_DIR` & Single-Profile Concurrency Risk
* **Classification:** **Confirmed Architectural Gap**
* **File & Function:** `bot-engine/src/lib/chromium.ts` lines 222 vs 289; `bot-engine/docker-compose.yml` line 42
* **Evidence:** `chromium.ts` enters `if (botType === 'google' && config.googleChromeCdpUrl)` first, ignoring `config.googleChromeUserDataDir` whenever `GOOGLE_CHROME_CDP_URL` is set, and `chrome-cdp` uses an ephemeral `/tmp/chrome-profile` with no persistent volume or single-writer lock across identities.
* **Correction:** Support dedicated persistent `userDataDir` profiles (or mounted named profiles per worker/identity) with strict single-writer leasing in `WorkerManager` / `BotIdentityManager`.

---

## 3. Verification Procedure for Phase 2–6
1. Remove Windows UA override and `playwright-extra-plugin-stealth` from `chromium.ts`.
2. Execute the 12-case controlled test matrix (`docs/MEETING_JOIN_TEST_REPORT.md`) across `OPEN`, `TRUSTED`, `RESTRICTED`, guest, native clean CDP, and authenticated service bot accounts.
