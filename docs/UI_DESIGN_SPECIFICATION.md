# UI DESIGN SPECIFICATION & WORKSPACE ARCHITECTURE
**Product:** Sampark Saathi Intelligence (Enterprise v2.0)  
**Frontend Framework:** React 18, TypeScript 5.7, Tailwind CSS 3.4, Vite 6  
**Date:** November 28, 2026  
**Status:** IMPLEMENTED & VERIFIED  

---

## 1. Overview & Core Philosophy

The modernized Sampark Saathi frontend transitions the meeting recorder from a single-card dispatch utility into an enterprise SaaS workspace.

### Design Principles:
1. **Zero AI Slop:** Crisp typography, purposeful visual hierarchy, semantic slate/indigo palettes, no gratuitous bright neon gradients.
2. **Four Distinct UI States:**
   - **Ideal / Loaded:** High-density data grid, synchronized media player, interactive diarization.
   - **Empty / Zero Data:** Helpful guidance cards with quick dispatch CTA.
   - **Loading / Skeleton:** Subtle pulse loaders and disabled form states.
   - **Error / Retry:** High-visibility dismissible banner with actionable retry buttons.
3. **WCAG AA Compliance:** Contrast ratio >= 4.5:1 on dark slate surfaces (`bg-slate-900` / `bg-slate-950`).

---

## 2. Global Navigation & Workspace Layout

The application consists of a sticky top header, a top global navigation bar, and seven dedicated workspace views:

```
┌─────────────────────────────────────────────────────────────────────────────────────────┐
│ [Bot Logo] Sampark Saathi Intelligence  [Worker Status Pill] [SSE Live Pill]             │
├─────────────────────────────────────────────────────────────────────────────────────────┤
│ [Overview] [Live Monitor] [Meetings (N)] [Intelligence] [Action Items (N)] [Operations] [Settings] │
├─────────────────────────────────────────────────────────────────────────────────────────┤
│                                                                                         │
│                                 ACTIVE VIEWPORT CONTENT                                 │
│                                                                                         │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Dedicated Workspace Tabs

### Tab 1: Overview & Dashboard
- **KPI Metric Strip:** Total Meetings, Active Sessions, Extracted Action Items, Active Worker Nodes.
- **Quick Dispatch Widget:**
  - Join Now vs. Schedule for Later switch.
  - Meeting URL input with instant platform badge detection (`GOOGLE_MEET`, `ZOOM`, `MS_TEAMS`).
  - Bot Google Account verification status pill with 1-click **Verify** and **Connect** controls.
  - Quick action buttons: **Dispatch Bot**, **Simulate Placement Drive Call**, **Upload Audio**.
- **Recent Meetings Feed:** Quick access list with state badges and one-click jump to intelligence.

### Tab 2: Live Observation Monitor
- Dedicated deck for in-progress meetings.
- Dynamic telemetry cards showing:
  - **Lifecycle state:** `WAITING_FOR_ADMISSION` (Waiting room guidance), `RECORDING` / `IN_MEETING` (Active recording indicators), `EMPTY_GRACE_PERIOD` (5-minute countdown alert).
  - **Capture health badges:** Browser Tab Audio (PulseAudio null-sink loopback), Tab Display Capture (MediaRecorder VP9/Opus), Active participant count.
  - **Operator controls:** "End Call & Summarize" (red primary action), "Cancel Meeting" (secondary action).

### Tab 3: Meetings & History
- Comprehensive searchable and filterable database.
- Search by meeting title, URL, company name, or transcript query.
- Filter by provider (Google Meet, Zoom, MS Teams) and state (Completed, Active, Failed).
- Interactive table with quick retry and detail navigation.

### Tab 4: Meeting Intelligence Deep-Dive
- 3-Subtab Architecture:
  1. **Structured MoM & Summary:**
     - Executive summary.
     - Key decisions with timestamp evidence badges.
     - Action items table (Task, Owner, Role, Deadline).
     - Campus recruitment specifics (Roles, CTC, Eligibility, Service Bond).
  2. **Interactive Transcript & Diarization:**
     - In-transcript search filter.
     - Timestamp seeking: clicking timestamp seeks media player to exact second.
     - **Inline Speaker Correction:** Click edit icon on speaker tag, enter true speaker name, and save to persist directly to `PATCH /api/meetings/:id/segments/:segmentIndex`.
     - 1-click "Copy Transcript" to clipboard.
  3. **Synchronized Media & Manifest:**
     - HTML5 Video / Audio player with variable playback speed (0.75x, 1x, 1.25x, 1.5x, 2x).
     - Direct media download.
     - Cryptographic recording manifest card displaying SHA-256 checksums, channels captured, and storage provider.

### Tab 5: Action Items Workspace
- Aggregated global tracker across all meetings.
- Displays task, assignee owner, role, deadline, and source meeting jump link.

### Tab 6: Operations & Cluster Health
- Real-time status of each worker node (`worker-1` on port 3001, `worker-2` on port 3002).
- CDP health, Xvfb status, PulseAudio loopback status, active capacity slots.
- Subsystem health checks for PostgreSQL 16 and Redis 7.

### Tab 7: Settings
- Bot Google account credentials and session validator.
- Dynamic DeepSeek API key configuration with instant persistence.
- Dynamic Groq Whisper API key configuration with instant persistence.
- Runtime policy reference (8h max duration, 300s empty room auto-exit delay).
