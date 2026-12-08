# Google Meet Guest Failure — Controlled A/B Investigation Report

**Date:** 2026-12-03  
**Target Test Meeting:** `https://meet.google.com/gkt-bykp-ipd` (Live meeting with host/guest `"rohit"` present)  
**Scope:** Investigation only — **zero production code modified**. All probes ran from isolated scratch scripts and an ephemeral clean CDP container (`ab-clean-chrome-cdp`) without stealth plugins, fingerprint spoofing, CAPTCHA bypass, or repeated access-denied retries.

---

## Executive Summary

Controlled A/B testing on the same live open meeting (`https://meet.google.com/gkt-bykp-ipd`) confirms:

1. **The meeting permits unauthenticated guests:** A manual human guest (`"rohit"`) joined `gkt-bykp-ipd` in normal Firefox without signing in (**Test A: PASS**).
2. **Guest name entry is not the broken step:** `diagnostic_page.png` previously showed an empty `"What's your name?"` box only because `GoogleMeetBot.ts` captures that screenshot at line 467 *before* typing the guest name at line 612. In controlled Probe C2 (and production log `test 5`), the bot typed the name cleanly, enabled `Join now` (`disabled: false`), and clicked it.
3. **Fake media devices are active via `start-chrome-cdp.sh`, but removing them does not fix the 403:** `bot-engine/scripts/start-chrome-cdp.sh` (lines 104–105) launches `chrome-cdp` with `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream`, overriding `chromium.ts`’s omission of those flags. Removing them in `ab-clean-chrome-cdp` eliminated `fake_device_0` and preserved clean PulseAudio audio capture (`48 kHz` stereo Opus), yet guest joining **still failed with `HTTP 403`**.
4. **Two distinct `HTTP 403` gates (`The caller does not have permission`) reject anonymous automated guests:**
   * Using `browser.newContext()` in CDP mode (current production behavior) creates a cookie-less incognito-like context (`0` cookies) that fails early at **`MeetingSpaceService/ResolveMeetingSpace` (`HTTP 403`)** (Probes B & C1).
   * Using the default persistent CDP context (`browser.contexts()[0]`) without fake media flags (Probe C2) passes `ResolveMeetingSpace` (`HTTP 200`), renders the guest name screen, submits `"AB Probe Bot"`, clicks `Join now`, and then fails at **`MeetingDeviceService/CreateMeetingDevice` (`HTTP 403`)**, carrying `x-goog-meeting-botguardid` and no Google auth header.
5. **Authenticated service account succeeds even with `browser.newContext()` and fake devices (Test D: PASS):** Providing valid `storageState` (`SAPISIDHASH` authorization) on the exact same `chrome-cdp` container bypassed the guest RPC rejection (`26/26` RPCs returned `HTTP 200`, `JOINED_IN_CALL`).

---

## 1. Guest Name Submission Verification

### Why `diagnostic_page.png` Showed an Empty Name Input & Disabled `Join now`
* **Confirmed Code Timing Bug:** In `bot-engine/src/bots/GoogleMeetBot.ts`, `verifyItIsOnGoogleMeetPage()` captures `/usr/src/app/assets/screenshots/diagnostic_page.png` at **line 467**—immediately after page load and **145 lines before** `fillGuestNameInput()` executes at **line 612**.
* **Live Production Log Proof (`test 5`, `meet_1796304630056_697sa`, `bot-engine-meeting-bot-1`):**
  * `13:30:42.433Z` — `[PAGE-DIAGNOSTIC]` & `diagnostic_page.png` captured while `"What's your name?"` was still `0/60`.
  * `13:30:44.055Z` — `Guest name typed interactively: {"success":true,"value":"ROHITH's Assistant"}`.
  * `13:30:45.047Z` — `[DEBUG-VISIBLE-BUTTONS]` logged `{"tag":"BUTTON","text":"Join now","disabled":false,"visible":true}`.
  * `13:30:45.300Z` — `Success clicked using Playwright getByRole "Join now" action...`.
  * `13:30:46.661Z` — `[MEET-HTTP-ERROR] HTTP 403 https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingDeviceService/CreateMeetingDevice body=   #The caller does not have permission`.

### Sequential 4-Stage Capture on Live Meeting (`Probe C2` — Clean Default CDP Context)
In Probe B (`newContext`), Meet rejected `ResolveMeetingSpace` (`HTTP 403`) on initial page load before the name form ever rendered. In Probe C2 (`default_context`, where `ResolveMeetingSpace` returned `HTTP 200`), all four sequential stages were captured:

| Stage | UTC Timestamp | `inputValue` | `Join now` `disabled` | Observed Screen & State |
| :--- | :--- | :--- | :--- | :--- |
| **1. Pre-join loaded** | `2026-12-03T16:31:21.613Z` | `null` (behind `Continue as guest`) | `null` | `Camera not found`, `Default` mic/speaker, `Continue as guest` & `Sign in with Google` visible (`probe_C2_1_loaded.png`). |
| **2. After filling guest name** | `2026-12-03T16:31:25.410Z` | `"AB Probe Bot"` | `false` | `"This call is open to anyone"`, `"Enter your name to join"`, `12/60`, mic/cam off, blue `Join now` button enabled (`probe_C2_2_filled.png`). |
| **3. Before clicking `Join now`** | `2026-12-03T16:31:25.775Z` | `"AB Probe Bot"` | `false` | Identical enabled pre-join state immediately prior to `click()` at `16:31:25.852Z` (`probe_C2_3_before_click.png`). |
| **4. Immediately after click** | `2026-12-03T16:31:26.264Z` | `null` | `null` | Pre-join form cleared while `CreateMeetingDevice` (`16:31:25.999Z`) was in flight (`probe_C2_4_after_click.png`). |
| **5. Settled outcome** | `2026-12-03T16:31:26.865Z` | `null` | `null` | `CreateMeetingDevice` returned `HTTP 403` at `16:31:26.550Z`; screen rendered `"You can't join this video call"` (`probe_C2_5_outcome.png`). |

---

## 2. Fake Media Devices & Clean Audio Verification

### Exact Origin of Fake Media Devices
* **Dockerfile:** `bot-engine/Dockerfile.chrome-cdp` (lines 52–60) sets `CMD ["start-chrome-cdp"]` (`scripts/start-chrome-cdp.sh`).
* **Shell Script & Flags:** `bot-engine/scripts/start-chrome-cdp.sh` (lines 91–116) launches `google-chrome-stable` with:
  * `--use-fake-ui-for-media-stream` (line 104)
  * `--use-fake-device-for-media-stream` (line 105)
* **Verified live in running containers (`pgrep -af google-chrome`):** Both `bot-engine-chrome-cdp-1` and `bot-engine-chrome-cdp-2-1` have both `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream` active on PID 31.
* **Why `chromium.ts` excludes them while `start-chrome-cdp.sh` enables them:**
  * `bot-engine/src/lib/chromium.ts` (lines 228–239) excludes `fakeDeviceArgs` for `botType === 'google'` (notes *"Google Meet ... clicks 'Continue without microphone and camera'"*), **but those `browserArgs` are only passed when Playwright launches Chrome locally (`launchPersistentContext` or `chromium.launch`)**.
  * When `GOOGLE_CHROME_CDP_URL=http://chrome-cdp:9223` is set (`docker-compose.yml` line 42), `chromium.ts:354` calls `chromium.connectOverCDP()` against the already-running Chrome process inside `chrome-cdp`. Playwright cannot remove CLI flags from an already-launched browser process.

### Controlled Comparison Without Fake Media Flags (`ab-clean-chrome-cdp`)
An ephemeral container (`ab-clean-chrome-cdp`) was started from the `bot-engine-chrome-cdp` image with the exact same Xvfb + PulseAudio (`virtual_output`, `virtual_source`, TCP `4713`) setup, **omitting** `--use-fake-ui-for-media-stream` and `--use-fake-device-for-media-stream`:
* **Device Enumeration (`enumerateDevices()`):** Confirmed zero fake devices: `audioinput` = `Default` & `Virtual Source virtual_source on Monitor of Virtual_Output`; `audiooutput` = `Default` & `Virtual_Output`; `videoinput` = none (`Camera not found` on Meet, `Camera is off` after `Turn off camera` / `Turn off microphone` / `Continue as guest`).
* **Effect on Guest Join:** Removing fake media flags **did not resolve** Google Meet's rejection:
  * With `browser.newContext()` (**Probe C1**): `ResolveMeetingSpace` returned `HTTP 403`.
  * With `browser.contexts()[0]` (**Probe C2**): `ResolveMeetingSpace` returned `HTTP 200`, but `CreateMeetingDevice` returned `HTTP 403`.
* **Separate Audio Recording Verification (`ab-clean-chrome-cdp`):**
  * PulseAudio check inside `ab-clean-chrome-cdp`: `virtual_output.monitor` (`s16le 2ch 44100Hz`, `RUNNING`), `virtual_source` (`float32le 2ch 44100Hz`, `IDLE`).
  * Joined `gkt-bykp-ipd` on `ab-clean-chrome-cdp` (without fake media flags, cam/mic disabled, authenticated so it could enter the room) and recorded 5 seconds directly from `tcp:ab-clean-chrome-cdp:4713` (`virtual_output.monitor`) via `/usr/bin/ffmpeg`:
    * File size: `54,328` bytes
    * `ffprobe`: `codec_name=opus`, `codec_type=audio`, `sample_rate=48000`, `channels=2`, `duration=5.006458`.
  * **Conclusion:** Fake media flags are unnecessary for PulseAudio meeting audio capture and should not be assumed to fix Meet's guest block.

---

## 3. Google Meet HTTP 403 Diagnostics

All sensitive headers (`cookie`, `authorization`, `x-goog-api-key`, `x-goog-meeting-token`, `x-goog-authuser`) and emails were redacted in capture logs.

### A. `ResolveMeetingSpace` Comparison
Endpoint: `POST https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/ResolveMeetingSpace`

| Probe | Context / Mode | Status | Key Request Headers | Sanitized Response Body / Details |
| :--- | :--- | :--- | :--- | :--- |
| **Probe B** (`chrome-cdp:9223`) | `newContext()` + fake devices + 0 cookies | **`403`** | `hasCookieHeader: false`, `hasAuthorizationHeader: false`, `x-goog-meeting-botguardid: !CgmlCW3N...`, `UA: Chrome/158.0.0.0 (X11; Linux x86_64)` | `\b\u0007\u0012#The caller does not have permission` (`39` bytes) |
| **Probe C1** (`ab-clean-chrome-cdp:9223`) | `newContext()` + NO fake devices + 0 cookies | **`403`** | `hasCookieHeader: false`, `hasAuthorizationHeader: false`, `x-goog-meeting-botguardid: !np2lnfnN...`, `UA: Chrome/158.0.0.0 (X11; Linux x86_64)` | `\b\u0007\u0012#The caller does not have permission` (`39` bytes) |
| **Probe C2** (`ab-clean-chrome-cdp:9223`) | `browser.contexts()[0]` (default persistent context) + NO fake devices | **`200`** | `hasCookieHeader: false`, `hasAuthorizationHeader: false`, `x-goog-meeting-botguardid: !AgGlAWXN...`, `UA: Chrome/158.0.0.0 (X11; Linux x86_64)` | Returned `x-goog-meeting-token`, `x-goog-meeting-identifier: CAMSDDZrREk2UlNJVS1JQg==`, space `spaces/6kDI6RSIU-IB` (`ROHITH KSHETRASAGAR`) |
| **Probe E** (Windows Host Chrome) | Playwright `channel: 'chrome'`, `newContext()`, `webdriver: true` | **`403`** | `hasCookieHeader: false`, `hasAuthorizationHeader: false`, `x-goog-meeting-botguardid: !-fql-p7N...`, `UA: Chrome/158.0.0.0 (Windows NT 10.0)` | `\b\u0007\u0012#The caller does not have permission` (`39` bytes) |

### B. `CreateMeetingDevice` Comparison
Endpoint: `POST https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingDeviceService/CreateMeetingDevice`

| Probe / Run | Context / Mode | Status | Key Request Headers | Sanitized Response / Details |
| :--- | :--- | :--- | :--- | :--- |
| **Probe C2** (`ab-clean-chrome-cdp:9223`) | `browser.contexts()[0]` + NO fake devices + guest `"AB Probe Bot"` | **`403`** | `x-goog-meeting-token: [REDACTED len=282]`, `x-goog-meeting-botguardid: !6eql6o7N...`, `hasCookieHeader: false`, `hasAuthorizationHeader: false`, `hasSapisidHash: false`, `postDataLength: 112` | `\b\u0007\u0012#The caller does not have permission` (`39` bytes, `server: ESF`, `x-l2-request-path: l2-managed-9`) |
| **Prod `test 5`** (`meet_1796304630056_697sa`, `bot-engine-meeting-bot-1`) | `newContext()` + fake devices + guest `"ROHITH's Assistant"` | **`403`** | Same unauthenticated guest flow (`GUEST_BEST_EFFORT`) | Logged `[MEET-HTTP-ERROR] HTTP 403 .../CreateMeetingDevice body=   #The caller does not have permission` + `requestStorageAccess: Permission denied.` |
| **Probe D** (`chrome-cdp:9223`) | `newContext(storageState)` + fake devices (`kirsagarmenaka@gmail.com`) | **`200`** *(used `UpdateMeetingDevice`)* | `authorization: SAPISIDHASH ...` (`hasAuthorizationHeader: true`, `hasSapisidHash: true`), `x-goog-meeting-token: [REDACTED len=261]` | `200 OK` (`2404` bytes), entered call immediately (`JOINED_IN_CALL`). |

### What the 403 Diagnostics Prove About Cause
* **Not Meeting Authorization:** `ResolveMeetingSpace` returned `200` in Probe C2 with `"This call is open to anyone"`, and manual guest `"rohit"` joined the exact same call.
* **Not Device Initialization:** Probe C2 used clean `Default` audio and `Camera not found` (disabled) and still failed `CreateMeetingDevice` (`403`); Probe D used `fake_device_0` and succeeded (`200`).
* **Browser Context & Storage Access (Contributing Factor):** `browser.newContext()` on CDP creates a cookie-less incognito-like context where `requestStorageAccess: Permission denied.` occurs and `ResolveMeetingSpace` fails immediately with `403` (Probes B & C1). Switching to `browser.contexts()[0]` (Probe C2) resolved `ResolveMeetingSpace` (`200`).
* **Google Anonymous BotGuard / Client-Integrity Rejection (Confirmed Primary Gate):** Even when `ResolveMeetingSpace` succeeds (Probe C2 & `test 5`), Google's `CreateMeetingDevice` RPC evaluates the unauthenticated client's `x-goog-meeting-botguardid` token and rejects with `HTTP 403: The caller does not have permission` whenever `authorization: SAPISIDHASH` is absent and the browser runs inside automated/Xvfb/CDP Chrome.

---

## 4. Verification of Actual Browser Context in Production Code

Inspection of `bot-engine/src/lib/chromium.ts` confirms:
1. **Guest path uses `browser.newContext()`, NOT `browser.contexts()[0]`:**
   * At lines 347–367, whenever `GOOGLE_CHROME_CDP_URL` is configured (default `http://chrome-cdp:9223` in `bot-engine/docker-compose.yml:42`), `createBrowserContext()` executes `chromium.connectOverCDP()` and calls **`browser.newContext(...)`** (`chromium.ts:363`).
   * For `GUEST_BEST_EFFORT`, `resolvedStorageState` is `undefined`, creating a **brand-new, cookie-less, incognito-like isolated context** (`contextCookiesCountBefore: 0`, `googleComCookiesCountBefore: 0` verified in Probes B & C1) while leaving `browser.contexts()[0]` unused (`existingContextsCount: 1`).
2. **CDP URL prevents persistent profile usage:**
   * At lines 265–270, `fallbackUserDataDir` is explicitly disabled whenever `config.googleChromeCdpUrl` is truthy (`botType === 'google' && !config.googleChromeCdpUrl ? config.googleChromeUserDataDir?.trim() : undefined`).
   * Even though `start-chrome-cdp.sh` launches Chrome with `--user-data-dir=/tmp/chrome-profile`, `browser.newContext()` ignores `/tmp/chrome-profile`'s cookie/storage jar and runs as an ephemeral isolated session.

---

## 5. Controlled A/B Test Matrix (`https://meet.google.com/gkt-bykp-ipd`)

| Test | Configuration | Outcome | `ResolveMeetingSpace` | `CreateMeetingDevice` / Join RPC | Key Evidence |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A** | **Manual human guest in normal Firefox** (`rohit`, Windows host) | **PASS (`JOINED`)** | `200` (implicit) | `200` (implicit) | User screenshot `media_1796314691420_ea87b72c.jpg` (`9:48 PM` IST, inside `gkt-bykp-ipd` as `"rohit"`). |
| **B** | **Anonymous bot — current CDP `browser.newContext()` + fake devices** (`chrome-cdp:9223`) | **FAIL (`REJECTED_CANT_JOIN`)** | **`403`** (`#The caller does not have permission`) | Never reached | `probe_B_result.json` (`16:29:02Z`), `0` cookies, `fake_device_0`, immediate `"You can't join this video call"`. |
| **C1** | **Anonymous bot — clean CDP `browser.newContext()`, NO fake devices** (`ab-clean-chrome-cdp:9223`) | **FAIL (`REJECTED_CANT_JOIN`)** | **`403`** (`#The caller does not have permission`) | Never reached | `probe_C1_result.json` (`16:31:00Z`), `0` cookies, `Default` audio, immediate rejection. |
| **C2** | **Anonymous bot — clean CDP `browser.contexts()[0]` (default persistent context), NO fake devices** (`ab-clean-chrome-cdp:9223`) | **FAIL (`REJECTED_CANT_JOIN`)** | **`200`** (`x-goog-meeting-token` issued) | **`403`** on `CreateMeetingDevice` (`#The caller does not have permission`) | `probe_C2_result.json` (`16:31:19Z`–`26Z`), `probe_C2_1..5`, typed `"AB Probe Bot"`, clicked `Join now` (`disabled: false`), rejected after `CreateMeetingDevice` `403`. |
| **D** | **Authenticated org-owned/backup service account** (`kirsagarmenaka@gmail.com` via `storageState` in `browser.newContext()` on `chrome-cdp:9223` + fake devices) | **PASS (`JOINED_IN_CALL`)** | N/A (`SyncMeetingSpaceCollections`: `200`) | `UpdateMeetingDevice`: **`200`** | `probe_D_result.json` (`16:31:31Z`–`36Z`), `probe_D_5_outcome.png`, `26/26` RPCs `200`, `authorization: SAPISIDHASH` present. |
| **E** *(Ref)* | **Anonymous Playwright Windows host `channel: 'chrome'`, `newContext()`** | **FAIL (`REJECTED_CANT_JOIN`)** | **`403`** (`#The caller does not have permission`) | Never reached | `probe_E_win_chrome_result.json`, `webdriver: true` (`channel: 'chrome'` in Playwright `1.45.3`), `Win32` UA. |

---

## Classification of Findings

### Confirmed Causes
1. **Google's unauthenticated BotGuard / RPC gate (`CreateMeetingDevice` `HTTP 403: The caller does not have permission`) blocks automated anonymous guest joins even on open meetings (`"This call is open to anyone"`):** Proven by Probe C2 (clean default context, real Linux `Chrome/158.0.0.0`, `webdriver: false`, no fake devices, valid guest name & click -> rejected at `CreateMeetingDevice` with `403`) vs Test A (human guest `"rohit"` joined) vs Probe D (signed-in `SAPISIDHASH` session joined cleanly on the exact same container).
2. **`browser.newContext()` on CDP (`chromium.ts:363`) causes early `ResolveMeetingSpace` `HTTP 403`:** Proven by Probe B & C1 (`newContext()` -> `ResolveMeetingSpace` `403`) vs Probe C2 (`browser.contexts()[0]` -> `ResolveMeetingSpace` `200`).
3. **`diagnostic_page.png` timing bug (`GoogleMeetBot.ts:467` vs `612`):** Proven by code order and live `test 5` logs showing name submission occurred after `diagnostic_page.png` was saved.
4. **Fake media device flag conflict (`start-chrome-cdp.sh:104-105` vs `chromium.ts:228-239`):** Proven by live `pgrep -af google-chrome` and `probe_B` vs `probe_C1/C2` `enumerateDevices()`.

### Contributing Factors
1. **Docker Xvfb / Software GPU (`WebGL1/WebGL2 blocklisted` in `chrome-cdp-1` logs) + ephemeral `/tmp/chrome-profile` with zero browser history/trust:** Likely degrades `x-goog-meeting-botguardid` attestation in Probe C2 even when `webdriver === false`.
2. **Playwright `1.45.3` vs Chrome `158` skew and `navigator.webdriver = true` on non-CDP Playwright `channel: 'chrome'` launches (Probe E).**

### Unproven Hypotheses
1. **Whether a non-Xvfb / GPU-enabled / pre-warmed persistent Linux Chrome profile (still unauthenticated) would pass `CreateMeetingDevice` BotGuard:** Not tested, because Probe C2 still used `Xvfb` (`WebGL blocklisted`) with a fresh `/tmp/chrome-profile-clean`, and Probe E (Windows host) had `webdriver: true`.
2. **Whether `fake_device_0` specifically triggers `CreateMeetingDevice` `403` when `ResolveMeetingSpace` passes:** Unproven/unlikely to be the main cause, because Probe C2 had **no** fake devices and still received `CreateMeetingDevice` `403`, while Probe D **had** fake devices and joined cleanly.
