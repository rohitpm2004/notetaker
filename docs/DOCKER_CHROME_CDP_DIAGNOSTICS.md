# Docker Chrome & CDP Diagnostics

**Date:** 2026-12-02  
**Inspected Files:** `bot-engine/docker-compose.yml`, `bot-engine/Dockerfile.chrome-cdp`, `bot-engine/Dockerfile.development`, `bot-engine/Dockerfile.production`, `bot-engine/scripts/start-chrome-cdp.sh`, `bot-engine/src/lib/chromium.ts`.

---

## 1. Container Topology (Verified Live)

| Service | Container | Role | Browser / Runtime | Shared Memory & Networking |
| :--- | :--- | :--- | :--- | :--- |
| `meeting-bot` | `bot-engine-meeting-bot-1` | Worker 1 Playwright controller + FFmpeg/PulseAudio recorder (`:3001`) | Node `v20.20.2`, Playwright `1.45.3` -> `http://chrome-cdp:9223` | Compose internal bridge, `host.docker.internal` gateway |
| `chrome-cdp` | `bot-engine-chrome-cdp-1` | Headed Google Chrome `158.0.8127.88` + `Xvfb :99` (`1280x800x24`) + nginx CDP proxy (`:9223 -> 127.0.0.1:9222`) | Non-root user `chrome` (`UID 1001`) | `shm_size: "1gb"`, port `9223` `expose`d internally only (not published to host) |
| `meeting-bot-2` | `bot-engine-meeting-bot-2-1` | Worker 2 Playwright controller (`:3002`) | Connects to `http://chrome-cdp-2:9223` | Independent volumes `.chrome-worker-2`, `screenshots/worker-2`, `debug-videos/worker-2` |
| `chrome-cdp-2` | `bot-engine-chrome-cdp-2-1` | Isolated Worker 2 Chrome sidecar | `Google Chrome 158.0.8127.88` | `shm_size: "1gb"`, `expose: 9223` |
| `redis` | `bot-engine-redis-1` | Local queue cache | `redis:7-alpine` | Port `6379` |

---

## 2. Live Diagnostic Checks Executed

1. **CDP Metadata (`curl -fsS http://127.0.0.1:9223/json/version`):**
   * `Browser`: `Chrome/158.0.8127.88`
   * Native `User-Agent`: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36`
   * `Protocol-Version`: `1.3`
2. **Shared Memory (`df -h /dev/shm`):** `1.0G` mounted and healthy (`0%` idle usage). Chrome flags include `--disable-dev-shm-usage` alongside `shm_size: 1gb`.
3. **Production vs Development Parity Gap (Observed Defect to Address in Phase 2/8):**
   * `docker-compose.yml` uses `Dockerfile.development` + `chrome-cdp` sidecar (`Dockerfile.chrome-cdp`).
   * `Dockerfile.production` runs Node + in-container `google-chrome-stable` via `xvfb-run-wrapper` as user `nodejs` (`UID 1001`), without a `docker-compose.prod.yml` pairing `chrome-cdp` or persistent encrypted profile mounts (`GOOGLE_CHROME_USER_DATA_DIR`).
4. **Profile Persistence Gap (Observed):**
   * `start-chrome-cdp.sh` writes `CHROME_USER_DATA_DIR=/tmp/chrome-profile` inside ephemeral container storage rather than a host/EBS persistent volume, so any direct login inside `chrome-cdp` vanishes when containers recreate.
   * Currently, persistent auth works via `storageState` injected into ephemeral CDP contexts (`chromium.ts:243`), which leaves cookie/localStorage state intact without persisting IndexedDB/service-worker Chrome profiles across restarts.
