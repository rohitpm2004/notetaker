# Chrome Media Device & PulseAudio Diagnostics

**Scope:** `bot-engine` Google Meet browser launch, pre-join camera/microphone disabling, PulseAudio virtual sink/monitor validation, and audio capture verification.  
**Related Files:**
- `bot-engine/src/lib/chromium.ts`
- `bot-engine/src/bots/GoogleMeetBot.ts`
- `bot-engine/scripts/start-chrome-cdp.sh`
- `bot-engine/start.sh`
- `bot-engine/docker-compose.yml`

---

## 1. Camera-Disabled & Microphone-Disabled Pre-Join Checks

Google Meet runs in `bot-engine` without any physical camera or microphone hardware and without Chromium fake-device flags (`--use-fake-device-for-media-stream` is reserved for Microsoft Teams in `bot-engine/src/lib/chromium.ts`).

### Expected Pre-Join Behavior
1. **Native Playwright Context:** `createBrowserContext` uses native `playwright` (`chromium.launchPersistentContext`, `chromium.connectOverCDP`, or `chromium.launch`) with no stealth plugins and no spoofed `User-Agent` or `navigator.webdriver` overrides.
   - Per-identity `userDataDir` (or `GOOGLE_CHROME_USER_DATA_DIR` when `GOOGLE_CHROME_CDP_URL` is unset) uses `launchPersistentContext` with an in-process single-writer lock (`activeProfileLocks`).
   - Otherwise, when `GOOGLE_CHROME_CDP_URL` is set, the worker connects over CDP to `chrome-cdp` (`http://chrome-cdp:9223`) and emits the Linux container's authentic `User-Agent` (`X11; Linux x86_64`).
2. **Pre-Join Device Prompts:** `GoogleMeetBot` handles both `"Continue as guest"` and `"Continue without microphone and camera"` prompts automatically, and dismisses `"Microphone not found"` / `"Camera not found"` alert dialogs.
3. **Explicit Mute Enforcement:** `GoogleMeetBot.ensureMediaDevicesDisabled()` explicitly clicks any visible `Turn off camera` and `Turn off microphone` controls both during initial pre-join and immediately before clicking `Ask to join` / `Join now`, ensuring zero physical camera dependency and muted local tracks.
4. **No Enter-Key Auto-Submit:** Guest display name entry fills the input cleanly without pressing `Enter`, allowing Google Meet to enable `Ask to join` / `Join now` normally before clicking the button once.

### Safe Diagnostics Snapshot
On join failures, `GoogleMeetBot.collectSafeDiagnostics()` attaches a sanitized `diagnostics` object to `patchBotStatus`:
- `browserVersion`: Chromium/Chrome version string.
- `chromeMode`: `'persistent' | 'cdp' | 'ephemeral'`.
- `userAgent`: Browser `navigator.userAgent`.
- `osPlatform`: Browser `navigator.platform` (or Node `process.platform` fallback).
- `cameraCount`, `audioInputCount`, `audioOutputCount`: Counts from `navigator.mediaDevices.enumerateDevices()` (`cameraCount: 0` is expected in headless/Xvfb Google Meet containers).
- `pulseAudioReady`: Result of `pactl info` against the active PulseAudio daemon (`PULSE_SERVER` TCP `4713` for CDP mode, or local socket).
- `consoleErrors`: Up to 10 sanitized page `console.error` / `pageerror` entries with Bearer tokens, JWTs, auth/cookie query parameters, and email addresses redacted.
- `timestamp`: ISO-8601 timestamp.

---

## 2. PulseAudio Sink & Monitor Validation

### Container Audio Topology
- **CDP Sidecar (`bot-engine/scripts/start-chrome-cdp.sh`):**
  - Starts `pulseaudio -D --exit-idle-time=-1 --disallow-exit` with `XDG_RUNTIME_DIR=/run/user/1001` and `PULSE_SERVER=unix:/run/user/1001/pulse/native`.
  - Loads `module-null-sink sink_name=virtual_output sink_properties=device.description="Virtual_Output"`.
  - Loads `module-virtual-source source_name=virtual_source master=virtual_output.monitor`.
  - Loads `module-native-protocol-tcp auth-anonymous=1 port=4713` so the `meeting-bot` worker container can record from `chrome-cdp`'s PulseAudio monitor over `tcp:<cdp-host>:4713`.
  - Sets `virtual_output` as default sink and `virtual_source` as default source.
  - Launches `google-chrome-stable` with `--alsa-output-device=pulse --audio-output-channels=2 --enable-features=PulseaudioLoopbackForScreenShare,MediaRecorder`.
- **In-Container Worker (`bot-engine/start.sh`):**
  - Starts local `pulseaudio -D --exit-idle-time=-1`, creates `virtual_output` null sink, sets it as default sink, and verifies `virtual_output.monitor` exists.

### Validation Commands
Run inside `chrome-cdp` (or the `meeting-bot` container when running without CDP):

```bash
# 1. Confirm PulseAudio daemon is reachable
pactl info | grep -E "Server Name|Default Sink|Default Source"

# 2. Verify virtual_output sink exists (RUNNING when meeting audio plays, IDLE when silent)
pactl list sinks short

# 3. Verify virtual_output.monitor source exists for FFmpeg capture
pactl list sources short | grep virtual_output.monitor
```

From the `meeting-bot` container targeting `chrome-cdp` over TCP:

```bash
PULSE_SERVER=tcp:chrome-cdp:4713 pactl info
PULSE_SERVER=tcp:chrome-cdp:4713 pactl list sources short | grep virtual_output.monitor
```

Expected checks:
- `Default Sink: virtual_output`
- `virtual_output.monitor` appears in `pactl list sources short`
- `pulseAudioReady: true` in `GoogleMeetBot` failure/status diagnostics.

---

## 3. Audio Capture Verification

`GoogleMeetBot.recordMeetingPage()` runs two complementary capture paths concurrently once admitted (`status: ['joined', 'recording']`):

1. **In-Browser WebRTC + Tab Capture (`MediaRecorder`):**
   - `installWebRtcAudioIntercept` in `bot-engine/src/lib/chromium.ts` hooks `window.RTCPeerConnection` `track` events (`event.track.kind === 'audio'`) and stores remote peer `MediaStream`s in `window.__remoteAudioStreams`.
   - `recordMeetingPage` opens `navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: true, preferCurrentTab: true, ... })`, mixes `__remoteAudioStreams` and `<audio>` DOM elements via `AudioContext.createMediaStreamDestination()`, replaces the silent tab track with the mixed WebRTC audio tracks, and streams 2-second `MediaRecorder` chunks via `screenAppSendData`.
2. **PulseAudio Monitor Capture (`ffmpeg`):**
   - Spawns `/usr/bin/ffmpeg -nostdin -y -loglevel warning -f pulse -i virtual_output.monitor -c:a libopus -b:a 128k -ar 48000 -ac 2 <pulseAudioPath>`.
   - Sets `PULSE_SERVER=tcp:<cdpHost>:4713` automatically when `GOOGLE_CHROME_CDP_URL` is configured.
3. **Closed Captions Ground-Truth Observer:**
   - Enables Google Meet captions (`c` shortcut / captions toggle) and captures live caption lines via `MutationObserver` into `assets/recordings/<botId>_captions.txt`.

### Live Verification Checklist
During an active recorded call:
1. Check `meeting-bot` logs for `[WEBRTC-INTERCEPT] Captured remote audio track from peer connection` and `Successfully replaced silent tab track with mixed WebRTC peer audio.`
2. Check `meeting-bot` logs for `[PULSE-AUDIO] Starting background PulseAudio recorder...` with no immediate non-zero exit code.
3. Confirm active sink input in `chrome-cdp` during speech:
   ```bash
   pactl list sink-inputs short
   ```
4. Verify the recorded `.opus` / `.webm` file has non-zero audio streams with `ffprobe`:
   ```bash
   ffprobe -v error -show_entries stream=codec_type,codec_name,channels,sample_rate -of default=noprint_wrappers=1 <recording-file>
   ```
