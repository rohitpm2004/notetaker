# SAMPARK SAATHI — PRODUCTION DEPLOYMENT & INCIDENT RUNBOOK
**Classification:** DevOps / SRE Standard Operating Procedure  
**Version:** 2.0.0  
**Date:** November 28, 2026  
**Status:** ACTIVE  

---

## 1. System Requirements & Port Allocation

| Component | Port | Network Boundary | Restart Policy | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Control Plane** | `5000` | Private / Internal | Systemd / PM2 | Express Node.js control server |
| **Frontend UI** | `3000` | Public / Reverse Proxy | Vite / Nginx | Enterprise React Dashboard |
| **PostgreSQL 16** | `5434` | Internal (`localhost`) | `unless-stopped` | Container `test_meeting_postgres` |
| **Redis 7** | `6381` | Internal (`localhost`) | `unless-stopped` | Container `bot-engine-redis-1` |
| **Worker 1 (Bot)** | `3001` | Internal Cluster | `unless-stopped` | `meeting-bot-1` (Chrome CDP 9223) |
| **Worker 2 (Bot)** | `3002` | Internal Cluster | `unless-stopped` | `meeting-bot-2-1` (Chrome CDP 9223) |

---

## 2. Cold Boot & Auto-Restart Sequence

When starting from a cold machine boot:

1. **Verify Docker Daemon:**
   ```bash
   docker ps
   ```
2. **Start Infrastructure & Bot Engine Cluster:**
   ```bash
   cd "c:\Users\kirsa\OneDrive\Desktop\note take app\bot-engine"
   docker compose up -d
   ```
   *Note: Containers are tagged `restart: unless-stopped` and will automatically boot on host restart.*

3. **Verify PostgreSQL & Redis:**
   ```bash
   docker ps --filter "name=postgres" --filter "name=redis"
   ```

4. **Verify Worker Health:**
   ```bash
   curl -s http://127.0.0.1:3001/isbusy
   curl -s http://127.0.0.1:3002/isbusy
   # Both must return: {"success": true, "data": 0}
   ```

5. **Start Control Plane & Frontend:**
   ```bash
   # In server/
   npm run dev
   # In client/
   npm run dev
   ```

6. **Verify Cluster Health Probe:**
   ```bash
   curl -s http://127.0.0.1:5000/api/health
   # Expected response:
   # {"status":"ok","service":"Meeting Intelligence Control Plane","postgresConnected":true,"workersAvailable":2}
   ```

---

## 3. Incident Triage Runbooks

### Incident A: Bot stuck in "WAITING_FOR_ADMISSION"
- **Cause:** The meeting has Google Meet Host Controls active ("Host must join before anyone else" or external guests blocked).
- **Resolution:**
  1. The meeting host must open Host Controls (blue shield icon) and approve the guest or toggle meeting access to "Open".
  2. If the bot is not admitted within 10 minutes, the admission timeout worker automatically aborts the session, transitioning state to `ADMISSION_TIMEOUT` and releasing the worker slot.

### Incident B: Bot reports "Google session expired"
- **Cause:** The saved Google session cookies expired or require re-authentication.
- **Resolution:**
  1. Navigate to the **Settings** or **Overview** tab.
  2. Click **Connect** next to the Bot Google Account.
  3. A visible Chrome window will launch. Complete Google login once.
  4. Click **Verify** to validate that `SID`/`SSID` cookies are active.

### Incident C: Worker shows "UNHEALTHY" or "BUSY" after unexpected exit
- **Resolution:**
  1. The Control Plane runs a periodic 30-second health monitor that detects stale worker leases older than 90 seconds.
  2. To immediately reset a worker manually:
     ```bash
     docker restart bot-engine-meeting-bot-1 bot-engine-chrome-cdp-1
     ```
  3. The worker manager will detect the fresh heartbeat and return the worker to `IDLE` capacity.

### Incident D: Webhook replay or duplicate event
- **Mitigation:**
  - The Control Plane implements HMAC signature verification (`verifyWebhookSignature`) and idempotency deduplication via PostgreSQL `processed_webhook_events`. Duplicate payloads receive HTTP 200 `{ deduplicated: true }` without triggering redundant transcription.

---

## 4. Horizontal Scaling Guide

To add a 3rd worker node (`worker-3`):
1. In `bot-engine/docker-compose.yml`, define `meeting-bot-3` on port `3003:3000` with dependent `chrome-cdp-3`.
2. In `server/.env`, update:
   ```env
   MEETING_BOT_URLS=http://localhost:3001,http://localhost:3002,http://localhost:3003
   ```
3. Restart `server`: `workerManager.seedConfiguredWorkers()` automatically registers `worker-3` into PostgreSQL.
