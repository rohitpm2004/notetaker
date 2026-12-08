# Sampark Saathi Intelligence — System Architecture & Technology Decisions Guide

**Audience:** Engineering, Product, and Leadership Demo Reference  
**Scope:** End-to-end architecture, live execution flow, and *"Why this tool vs. alternatives?"* rationale grounded in the current codebase.

---

## 1. Executive Overview

Sampark Saathi Intelligence is a **multi-tenant autonomous meeting assistant** that connects to users' calendars, dispatches isolated browser bots to Google Meet, Microsoft Teams, and Zoom calls, captures clean per-call audio/video and live DOM speaker captions, transcribes speech with Whisper, and extracts structured, timestamped meeting intelligence with DeepSeek.

Instead of running a fragile monolith or paying high per-minute third-party bot SaaS fees, the system separates concerns into **three independently scalable planes**:

1. **Client UI (`client/`)** — React + Vite dashboard connected to real-time Server-Sent Events (SSE).
2. **Control Plane (`server/`)** — Express + TypeScript scheduler, multi-user bot identity pool, elastic container orchestrator, PostgreSQL persistence, and AI post-processing pipeline.
3. **Bot Capture Fleet (`bot-engine/`)** — Isolated Docker/ECS worker pairs (`sampark-meeting-bot` + `sampark-chrome-cdp` sidecar) with PulseAudio virtual audio routing, Xvfb display capture, and Playwright browser automation.

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
    User["User Browser (React 18 + Vite 6 + Tailwind 3)"]

    subgraph ControlPlane["Control Plane (server/ - Node.js + TypeScript + Express 4.21)"]
        API["REST API Routes (auth, meetings, calendar, bot, admin, webhooks)"]
        SSE["SSE Event Bus (eventBus.ts - 500-event ring buffer)"]
        CalSync["CalendarSyncService + AutoDispatcher (30s scan)"]
        Sched["MeetingScheduler (5s dispatch & pre-warm loop)"]
        Orch["WorkerOrchestrator (pool / docker / ecs modes)"]
        AIPipe["Finalization Pipeline (FFmpeg + Groq Whisper + DeepSeek + Zod)"]
    end

    DB[("PostgreSQL (pg + 001..010 SQL migrations)\nSessions, Leases, Workers, Policies, Intelligence")]

    subgraph BotFleet["Elastic Bot Fleet (bot-engine/ - Local Docker or AWS ECS Fargate)"]
        Worker["sampark-meeting-bot container\n(Playwright + Xvfb + FFmpeg + Node 20)"]
        CDP["sampark-chrome-cdp sidecar container\n(Real Chrome + Xvfb + PulseAudio :9223)"]
    end

    ExtCal["Google Calendar API (googleapis)"]
    ExtAI["Groq Whisper API & DeepSeek API (openai SDK)"]
    MediaStore["Object / Disk Storage (S3 / Azure / GCP / local recordings)"]

    User <-->|"HTTPS REST + Cookies"| API
    SSE -->|"SSE Stream (/api/events)"| User
    API <--> DB
    CalSync <-->|"OAuth 2.0"| ExtCal
    CalSync --> Sched
    Sched --> Orch
    Orch -->|"Local Docker CLI or AWS ECS RunTask/StopTask"| Worker
    Worker <-->|"DevTools CDP (:9223)"| CDP
    Worker -->|"Recordings"| MediaStore
    Worker -->|"Signed Webhook (x-sa-api-key / HMAC-SHA256)"| API
    API --> AIPipe
    AIPipe <--> ExtAI
    AIPipe --> DB
```

---

## 3. End-to-End Call Lifecycle (Demo Flow)

```mermaid
sequenceDiagram
    participant U as User / Calendar
    participant S as Scheduler & Control Plane
    participant DB as PostgreSQL
    participant O as WorkerOrchestrator
    participant W as Bot Worker + Chrome CDP
    participant AI as FFmpeg + Groq + DeepSeek

    U->>S: Trigger meeting ("Join Now" or Google Calendar auto-sync)
    S->>DB: Create meeting session & reserve Bot Identity (user pool -> org shared -> guest)
    Note over S,O: 90s before start (WORKER_PREWARM_LEAD_SECONDS) or on immediate dispatch
    O->>DB: Check idle workers
    alt All active workers BUSY
        O->>W: Spawn new Chrome CDP + Meeting Bot pair (Docker or ECS Fargate)
        W-->>O: /health HTTP 200 (cdp=true, disk=true)
    end
    O->>DB: Lease worker slot & record worker_executions (PROVISIONING)
    S->>W: POST /google/join (with AES-256-GCM decrypted cookies, if authenticated)
    W->>W: Launch Playwright over CDP -> turn off mic/cam -> enter room -> route PulseAudio
    W-->>S: Webhook: WAITING_FOR_ADMISSION -> BOT_ADMITTED -> RECORDING_STARTED
    S-->>U: Live status via SSE Event Bus
    Note over W: Captures WebM/MP4 + live DOM speaker captions until empty grace exit or Stop
    W-->>S: Webhook: RECORDING_COMPLETED (audio/video path + caption log)
    S->>O: Release worker slot & bot identity lease
    S->>AI: Normalize & chunk MP3 (ffmpeg) -> Groq whisper-large-v3-turbo -> match speakers -> DeepSeek JSON
    AI->>DB: Validate via Zod & store transcript + intelligence
    S-->>U: SSE: INTELLIGENCE_READY
    Note over O,W: After WORKER_IDLE_TIMEOUT (120s) with zero active calls
    O->>W: Graceful stop & remove container / ECS StopTask
```

---

## 4. Complete Toolset & Stack Inventory

| Layer | Technology / Library | Version / Spec in Repo | Exact Responsibility |
|---|---|---|---|
| **Frontend UI** | React, TypeScript, Vite, Tailwind CSS, Lucide Icons | `react ^18.3.1`, `vite ^6.1.0`, `tailwindcss ^3.4.17` | Single-page workspace (`Overview`, `Live Monitor`, `Meetings`, `Calendar Sync`, `Intelligence`, `Action Items`, `Operations`, `My Bots`, `Admin & Bots`) |
| **Control Plane** | Node.js, TypeScript, Express, Zod | `typescript ^5.7.3`, `express ^4.21.2`, `zod ^3.25.76` | REST APIs, SSE stream, state machine, multi-user bot pool, scheduler, orchestrator, AI pipeline |
| **Primary Database** | PostgreSQL (`pg` driver) + SQL Migrations (`001`–`010`) | `pg ^8.13.3` | ACID storage for users, OAuth connections, encrypted bot accounts, worker leases, concurrency policies, transcripts, and intelligence (`local_meetings_db.json` dev fallback) |
| **Bot Engine** | Node.js 20, Express, Playwright + Chrome CDP, Xvfb, PulseAudio, FFmpeg, Redis client | `playwright ^1.45.3`, `puppeteer ^22.15.0`, `redis ^5.8.1` | Per-call isolated browser container pair driving Google Meet, MS Teams, and Zoom |
| **Elastic Scaling** | Docker CLI (`docker` mode) & Native AWS ECS API (`ecs` mode) | AWS SigV4 in `workerOrchestrator.ts` + Fargate `2048 CPU / 4096 MB` | Zero-idle-waste scaling: spawns `ss-cdp-*` + `ss-bot-*` on demand and tears them down after `WORKER_IDLE_TIMEOUT` |
| **Speech-to-Text** | Groq Whisper via OpenAI SDK + `ffmpeg-static` | `whisper-large-v3-turbo`, `openai ^4.85.4` | Normalizes media to 16 kHz mono MP3 (`64k`), splits calls over `18 MB` into `600s` segments, transcribes & filters Whisper silence hallucinations |
| **LLM Intelligence** | DeepSeek via OpenAI-compatible SDK + `Zod` | `deepseek-chat`, `MeetingIntelligenceSchema` | Anti-hallucination structured JSON extraction (summary, topics, speaker breakdown, decisions, action items, commitments) with two-stage condensation for `>24k` chars |
| **Google Integration** | `googleapis` + OAuth 2.0 + Incremental SyncToken | `googleapis ^190.0.0` | Sign-in, Calendar event sync, meeting URL classification, auto-dispatch |
| **Security** | Node `crypto` (`AES-256-GCM`), `HMAC-SHA256`, `x-sa-api-key` | Timing-safe comparisons | Encrypts stored Google OAuth & bot `storageState` cookies; authenticates control-plane-to-worker & webhook traffic |

---

## 5. Architecture Deep-Dive: *"Why We Use X Instead of Y"*

These are the exact architectural trade-offs to explain when your team asks *"why didn't we just use...?"*

### 5.1 Backend Language: Why **Node.js + TypeScript** instead of **Python (FastAPI)**, **Go**, or **Java (Spring Boot)**?
- **First-class Playwright ecosystem:** Our core product differentiator is browser automation inside Google Meet, Zoom, and Teams (`bot-engine/`). Playwright's primary, fastest-updated API and stealth/CDP tooling live in Node.js/TypeScript. Using Python or Go for the backend would force maintaining two completely separate language stacks, type schemas, and serialization contracts across control plane and bots.
- **Shared end-to-end TypeScript contracts:** Models like `MeetingSession`, `MeetingWorker`, `BotIdentityRecord`, and `StructuredMeetingDetails` live cleanly across `server/`, `client/`, and `bot-engine/`, catching API/UI contract mismatches at `tsc` compile time.
- **High-I/O concurrency with tiny overhead:** The control plane spends 95% of its time orchestrating async webhooks, PostgreSQL queries, SSE streams, and external HTTP calls (Groq, DeepSeek, AWS ECS, Google Calendar). Node's event loop handles concurrent SSE clients and worker heartbeats without the memory footprint of JVM threads.
- *Why not Go?* Go has weaker native Playwright support and would duplicate all domain schemas cleanly shared between React/Node/Playwright today.
- *Why not Python?* Useful if we hosted local PyTorch GPU models, which we intentionally avoided by calling Groq/DeepSeek APIs over HTTP—making Node.js + TypeScript simpler to maintain as one unified TypeScript codebase.

---

### 5.2 Database: Why **PostgreSQL** instead of **MySQL** or **MongoDB**?
- **Strict concurrency leases & relational invariants (vs. MongoDB):** Scheduling multi-user bots requires atomic uniqueness and lock-safe leases across multiple entities: `users` -> `org_policies` -> `bot_identities` -> `bot_identity_leases` -> `meeting_sessions` -> `meeting_workers` -> `worker_executions`. Foreign keys (`meeting_workers_active_meeting_id_fkey`), fencing tokens, and transaction rollbacks prevent two meetings from stealing the same Google bot account or worker slot. Replicating those guarantees cleanly in document-oriented MongoDB is error-prone.
- **Native `JSONB` + relational SQL together (vs. MySQL):** Meeting intelligence payloads (`structured_summary`, `discussionTopics`, `actionItems`, `diagnostics`, worker `metadata`) are richly nested structures that sit cleanly inside `JSONB` columns while still letting us run fast relational queries (`COUNT(*) WHERE state IN (...)`, `org_policies` quota joins). PostgreSQL also provides cleaner MVCC behavior, `TIMESTAMPTZ`, array types (`TEXT[]`), and full transactional DDL migrations (`001`–`010`) than MySQL.
- **Cloud-ready managed Postgres (Neon / RDS):** Same PostgreSQL driver (`pg`) works locally in dev containers, on Neon serverless Postgres, or on AWS RDS PostgreSQL with SSL without code changes.

---

### 5.3 Frontend: Why **React 18 + Vite 6 + Tailwind CSS** instead of **Next.js** or **Angular**?
- **Dedicated Control Plane architecture:** Our backend is stateful (`MeetingScheduler` timers, live SSE `MeetingEventBus` ring buffer, local Docker/ECS task manager). Running Next.js SSR serverless functions is unnecessary overhead and fights long-lived timers and SSE streams. A fast Vite SPA talking to an always-on Express control plane keeps deployment crystal-clear.
- **Build speed & small footprint:** Vite builds all `1,608` modules in ~`6s` with instant HMR during dev, and Tailwind utility classes eliminate CSS stylesheet bloat across dashboards.
- *Why not Angular?* Much heavier boilerplate and framework coupling for a focused real-time SaaS dashboard.

---

### 5.4 Real-Time Updates: Why **Server-Sent Events (SSE)** instead of **WebSockets** or **Polling**?
- **Match to traffic pattern:** Live updates are strictly server-to-client push (`BOT_STARTING`, `WAITING_FOR_ADMISSION`, `RECORDING_STARTED`, `INTELLIGENCE_READY`). The browser never needs low-latency binary duplex frames back over the same socket; user commands go cleanly over standard REST endpoints.
- **Simpler infrastructure:** SSE runs over plain HTTP/1.1 or HTTP/2 through AWS ALB/CloudFront with built-in browser `EventSource` auto-reconnect and our in-memory `500`-event ring buffer (`server/src/services/eventBus.ts`), avoiding sticky WebSocket state sync or periodic polling hammering PostgreSQL.

---

### 5.5 Bot Engine Browser: Why **Playwright + Isolated `chrome-cdp` Sidecar** instead of **Single-Container Headless Chromium** or **Chrome Extension Only**?
- **Anti-bot resilience & authenticated Google accounts:** Google Meet frequently blocks generic `--headless` Chromium User-Agents and WebRTC setups. Pairing `sampark-meeting-bot` with a dedicated `sampark-chrome-cdp` container (`start-chrome-cdp` exposing DevTools over proxy port `9223` + real Google Chrome + Xvfb) runs an authentic browser environment capable of loading per-call `storageState` cookies safely.
- **Zero cross-meeting audio bleed (`1 call = 1 Chrome + 1 PulseAudio virtual sink`):** Each worker container owns its own PulseAudio `virtual_output.monitor` and Xvfb display (`:99`). Recording 10 calls concurrently never mixes Call A's audio into Call B's WebM file.
- **Works when users aren't in the call (vs. Extension-only):** A Chrome extension dies if the employee doesn't attend or closes their laptop. Server-side bots join autonomously from calendar events even when the user skips the meeting.

---

### 5.6 Self-Hosted Bot Engine vs. **Paid Managed APIs (e.g., Recall.ai)**
- **Full data ownership & zero per-minute bot markup:** Audio recordings, decrypted assistant cookies, live DOM captions, and raw transcripts stay entirely inside your infrastructure (S3 / PostgreSQL / VPC) instead of routing through a third-party SaaS vendor charging per meeting-hour.
- **Swappable via `ProviderRegistry`:** The codebase abstracts providers behind `ProviderRegistry` (`SELF_HOSTED`, plus calendar/meeting provider abstractions), so adding a managed fallback later does not break scheduling, quotas, or AI summarization.

---

### 5.7 Scaling & Orchestration: Why **Elastic `pool` / `docker` / AWS ECS Fargate (`ecs`)** instead of **Fixed Static VMs** or **Kubernetes (EKS)**?
- **Elastic concurrency without idle server bills (vs. Fixed Static Servers):** Keeping 20 Chrome+FFmpeg servers running 24/7 just for occasional peak meeting hours wastes ~90% of compute cost. With `WorkerOrchestrator`:
  - `pool` mode runs zero-overhead static workers (`3001`, `3002`) during basic local dev.
  - `docker` mode spawns dynamic container pairs on demand when concurrent demand exceeds warm slots (verified up to 3 concurrent workers within local laptop RAM, guarded by `ELASTIC_MIN_FREE_RAM_MB` to prevent Windows OOM).
  - `ecs` mode calls AWS ECS `RunTask` / `DescribeTasks` / `StopTask` natively over AWS SigV4 (using ECS Task IAM Role / IMDSv2 / keys) to launch a dedicated `2 vCPU / 4 GB` Fargate task (`deploy/aws-ecs-worker-task.json`) per meeting—scaling cleanly to **10, 50, or 100+ simultaneous calls** and stopping idle tasks (`StopTask`) so cost drops back near zero after meetings end.
- **Lookahead Pre-Warming:** `scheduler.ts` (`prewarmUpcomingMeetings()`) checks meetings starting within `WORKER_PREWARM_LEAD_SECONDS` (`90s`) and calls `workerOrchestrator.ensureCapacityForDemand()` so cold-start container boot time finishes *before* the meeting minute arrives.
- **Why AWS SigV4 directly instead of Kubernetes (EKS) on Day 1?** EKS carries fixed cluster fees, node-group autoscaler tuning, and pod/CRD operational overhead. ECS Fargate requires zero cluster servers to patch and lets Node call `RunTask` directly with ~150 lines of dependency-free SigV4 code.

---

### 5.8 Transcription & Summarization AI: Why **Groq Whisper (`whisper-large-v3-turbo`) + DeepSeek (`deepseek-chat`)** instead of **Self-Hosted GPU Whisper / GPT-4o**?
- **Groq `whisper-large-v3-turbo` (vs. Self-Hosted GPU Whisper or OpenAI Whisper):**
  - Self-hosting `whisper-large` requires expensive GPU instances sitting idle between calls. Calling Groq over the standard `openai` SDK gives near-instant Whisper transcription without managing CUDA GPUs.
  - Before upload, `WhisperTranscriptionService` uses `ffmpeg-static` to convert audio to lightweight `16 kHz` mono MP3 (`64 kbps`) and chunks recordings above `18 MB` into `600s` parts so even multi-hour calls never hit API payload limits.
  - Combines acoustic turn-taking (`AcousticTurnTakingDiarizer`) with real-time DOM captions captured by the bot (`speakerIdentityService`) so attributed speaker names come from real meeting evidence rather than LLM guessing.
- **DeepSeek `deepseek-chat` + Zod Validation (vs. GPT-4o or Unstructured Prompts):**
  - High accuracy on strict JSON schema extraction (`executiveSummary`, `discussionTopics`, `speakerDiscussions`, `keyDecisions`, `actionItems`, `commitments`) at much lower token cost.
  - Transcripts over `24,000` characters trigger a two-stage hierarchical condensation pass so long meetings don't lose late-call decisions to context truncation.
  - Every response is validated through `MeetingIntelligenceSchema` (`Zod`) with explicit anti-hallucination constraints (`owner: "Unassigned"` if unnamed; timestamp grounding).

---

### 5.9 Security Architecture: Why **AES-256-GCM + Per-Worker `BOT_SERVICE_KEY` + Isolated Bot Accounts**?
- **Employee identity never joins calls:** Personal Google accounts are strictly for app login & read-only Calendar sync (`googleapis`). Meetings are joined by dedicated `bot_identities` (`BOT_SESSION_ENCRYPTION_KEY` -> `AES-256-GCM` encrypted `storageState` in DB), preventing employee Gmail/Drive cookies from ever touching a meeting bot container.
- **Least-privilege container launch:** Dynamic Docker workers receive ephemeral `--env-file` (`0o600` permissions, unlinked immediately in `finally`) or ECS Secrets Manager ARNs—no host workspace volumes or unrelated credentials mounted.
- **Fail-closed production endpoints:** Control plane webhook & worker registration routes verify `x-sa-api-key` (`BOT_SERVICE_KEY`) / `HMAC-SHA256` signatures (`x-webhook-signature`), and worker `/google`, `/microsoft`, `/zoom` routes fail closed (`503`) if deployed in `NODE_ENV=production` without a service key.

---

## 6. Concurrency & Capacity Controls Summary

How the system avoids race conditions, quota bypasses, and OOM crashes:

1. **Bot Identity Leasing (`botIdentityManager.ts`):** Acquires exclusive per-meeting leases in PostgreSQL (`USER_DEDICATED` -> `ORG_SHARED` -> optional `GUEST_BEST_EFFORT`), preventing two simultaneous calls from using the same Google account.
2. **Worker Slot Leasing (`workerManager.ts`):** Single-flight reservation queue with monotonic `fencingToken` + stale lease reclamation (`reclaimExpiredReservations`) after worker crash.
3. **Policy Quotas (`org_policies`):** Enforces `max_bots_per_user`, `max_active_meetings_per_user`, and `max_active_meetings_per_tenant` counting only active live states (`PREPARING` through `RECONNECTING`)—never deadlocking `QUEUED` calls.
4. **Hardware & Cloud Guards (`workerOrchestrator.ts`):**
   - Local `docker` mode checks `os.freemem() >= ELASTIC_MIN_FREE_RAM_MB` (`512` MB minimum on 16 GB dev laptops; `1800` MB default).
   - AWS `ecs` mode removes the single-host RAM ceiling so concurrent bursts scale independently across Fargate tasks.
