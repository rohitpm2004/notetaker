# Sampark Saathi — Meeting Workspace Architecture & Engineering Guide

## 1. Meeting Detail Page Architecture
- **Workspace Entry (`client/src/views/IntelligenceTab.tsx`)**: Coordinates modular workspace views under `client/src/components/workspace/` while maintaining cross-tab playback seek continuity, speaker filtering, and legacy transcript fallback parsing (`parseFallbackTranscriptTurns`).
- **Tabs**:
  1. **Overview (`MeetingOverviewView.tsx`)**: Executive Summary, Key Discussion Topics (timestamps), Key Decisions, Interactive Action Items, Clickable Speaker Contributions, Placement Fields, Risks/Open Questions, Next Steps/Commitments.
  2. **Transcript (`MeetingTranscriptView.tsx`)**: Search highlighting, speaker filter pills, canonical Speaker Management panel (Assign/Rename/Merge), synced audio preview strip, bookmark capture, and inline segment editing.
  3. **Recording (`MeetingRecordingWorkspace.tsx`)**: Two-panel studio (16:9 video or dedicated audio player + transport + bookmarks + collapsible diagnostics on left; live synced searchable transcript on right).

## 2. Backend & Migration Contracts
- **Speaker Identity (`server/src/services/speakerIdentityService.ts`)**: Aligns Whisper segments against Google Meet live captions (`_captions.txt`) and propagates canonical identities across segments, `rawTranscript`, `speakerDiscussions`, generic action-item owners, and PDF exports.
- **PDF Export (`server/src/services/pdfExportService.ts`)**: Renders HTML-escaped A4 meeting minutes in memory via Playwright Chromium (`GET /api/meetings/:id/export/pdf`).
- **Migration**: `server/migrations/009_workspace_speaker_and_action_items.sql` + rollback `server/migrations/rollback/009_rollback.sql`.
- **Media Auth (`server/src/services/security.ts`)**: Fail-closed `createMediaOrgGuard()` on `/api/media/recordings` and `/api/media/uploads`.
