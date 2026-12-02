# MEETING PROVIDER CAPABILITY MATRIX
**Document Status:** Production Engineering Reference  
**Last Updated:** 2026-11-28  
**Scope:** Google Meet, Zoom Web Client, Microsoft Teams Web Client  

---

## 1. Multi-Platform Support Matrix

| Capability | Google Meet | Zoom (Web Client) | Microsoft Teams (Web) |
| :--- | :--- | :--- | :--- |
| **Join Method** | Real Chrome via CDP (`chrome-cdp`) | Playwright Chromium (In-Container) | Playwright Chromium (In-Container) |
| **Audio/Video Capture Mechanism** | Browser Tab `MediaRecorder` (VP9/Opus WebM) | Browser Tab `MediaRecorder` (`RecordingTask`) | System Display & PulseAudio Sink (`FFmpegRecorder`) |
| **Public / Open Meetings** | **Supported** (One-click "Join now") | **Supported** (Passcode / direct URL) | **Supported** (Anonymous join without account) |
| **Waiting Room / Lobby** | **Supported** (Polls admission up to 10m) | **Supported** (Waits for host approval) | **Supported** (Waits in lobby up to timeout) |
| **Host Restricted Access ("Trusted only")** | **Requires Verified Account** (Via UI Connect) | **Requires Account Login** (SSO/Workplace) | **Requires Tenant Guest Permission** |
| **Passcode-Protected Meetings** | Not applicable (URL code only) | **Supported** (Auto-enters pwd from query param) | Not applicable |
| **Screen Share Composite Recording** | **Supported** (Tab capture includes shared presentations) | **Supported** (Included in tab canvas) | **Supported** (Xvfb full display captures layout) |
| **Live Participant Count Detection** | **Supported** (`[data-avatar-count]` badge / People button) | **Supported** (Participant count badge query) | **Supported** (Roster header count / title regex) |
| **Real-time Closed Captions** | **Supported** (CC MutationObserver $\to$ raw transcript) | **Unsupported** (Host must enable Zoom CC) | **Partially Supported** (Requires Teams CC on) |
| **Max Recording Duration** | **480 Minutes** (8 Hours configurable) | **480 Minutes** (8 Hours configurable) | **480 Minutes** (8 Hours configurable) |
| **Empty Grace Period** | **300 Seconds** (5 Minutes lone-exit delay) | **300 Seconds** (5 Minutes lone-exit delay) | **300 Seconds** (5 Minutes lone-exit delay) |

---

## 2. Unsupported & Platform-Gated Scenarios (Do Not Circumvent)

1. **Enterprise SSO & Okta/Duo 2FA Gates:**
   - Any meeting that mandates real-time corporate SSO with push-based MFA or hardware FIDO keys cannot be autonomously accessed by an unattended guest bot.
   - **Resolution:** The user or organization must invite the bot's service email as an external invited attendee, or host the meeting with "External guests may join with approval" enabled.
2. **Cloudflare / hCaptcha / reCAPTCHA Challenges:**
   - The bot does not solve, compute, or bypass interactive CAPTCHAs.
   - If Google or Zoom serves an interactive CAPTCHA, the bot terminates with `UnsupportedMeetingError` and prompts the user to verify the account in the control panel.
3. **End-to-End Encrypted (E2EE) Zoom Calls:**
   - Zoom meetings configured with strict hardware E2EE cannot be joined via the Zoom Web Client. Only Zoom Desktop clients with private key sharing can join E2EE rooms.
4. **Teams Tenant-Locked Meetings:**
   - Teams meetings where the tenant admin enforces "Only people in my organization can join" will reject the bot with "You do not have access to this meeting".
