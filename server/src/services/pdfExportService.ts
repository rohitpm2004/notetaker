import { Browser, chromium } from 'playwright';
import {
  MeetingBookmarkRecord,
  MeetingParticipant,
  MeetingSummary,
  SpeakerMappingRecord,
  TranscriptSegment,
} from '../types.js';
import {
  applySpeakerMappingsToMeeting,
  deriveSpeakerSummaries,
  isBotSpeakerName,
  isGenericSpeakerLabel,
  SpeakerSummaryItem,
} from './speakerIdentityService.js';

export interface PdfExportOptions {
  mode?: 'full' | 'summary';
  includeSpeakers?: boolean;
  includeActions?: boolean;
  includeTranscript?: boolean;
  confidentialityLabel?: string;
}

export interface PdfExportInput {
  meeting: MeetingSummary;
  segments?: TranscriptSegment[];
  participants?: MeetingParticipant[];
  speakerMappings?: SpeakerMappingRecord[];
  bookmarks?: MeetingBookmarkRecord[];
}

let browserPromise: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (browserPromise) {
    try {
      const existing = await browserPromise;
      if (existing.isConnected()) {
        return existing;
      }
    } catch {
      // Fall through to relaunch
    }
    browserPromise = null;
  }

  browserPromise = chromium
    .launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
    .then((browser) => {
      browser.on('disconnected', () => {
        browserPromise = null;
      });
      return browser;
    })
    .catch((err) => {
      browserPromise = null;
      throw err;
    });

  return browserPromise;
}

export async function closePdfBrowser(): Promise<void> {
  if (!browserPromise) return;
  const current = browserPromise;
  browserPromise = null;
  try {
    const browser = await current;
    await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {
    // Ignore errors during shutdown
  }
}

export function escapeHtml(value: unknown): string {
  const str = value == null ? '' : String(value);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildPdfFilename(meetingTitle: string, createdAt?: string): string {
  const parsedDate = createdAt ? new Date(createdAt) : new Date();
  const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  const datePart = validDate.toISOString().slice(0, 10);

  const asciiTitle = (meetingTitle || '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);

  const safeTitle = asciiTitle || 'Meeting_Minutes';
  return `SamparkSaathi_${safeTitle}_${datePart}.pdf`;
}

function formatPlatformLabel(platform?: string): string {
  switch (platform) {
    case 'GOOGLE_MEET':
      return 'Google Meet';
    case 'ZOOM':
      return 'Zoom';
    case 'MS_TEAMS':
      return 'Microsoft Teams';
    default:
      return platform ? platform.replace(/_/g, ' ') : 'Meeting';
  }
}

function resolveValidTimeZone(tz?: string): string {
  if (!tz || !tz.trim()) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return tz.trim();
  } catch {
    return 'UTC';
  }
}

function formatMeetingDateTime(meeting: MeetingSummary): { dateLabel: string; timeLabel: string; timezone: string } {
  const timezone = resolveValidTimeZone(meeting.originalTimezone);
  const anchorIso = meeting.actualJoinAt || meeting.scheduledAt || meeting.createdAt;
  const anchorDate = anchorIso ? new Date(anchorIso) : new Date();
  const safeAnchor = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;

  const dateLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(safeAnchor);

  const timeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const startStr = timeFormatter.format(safeAnchor);
  if (meeting.actualCompletedAt) {
    const endDate = new Date(meeting.actualCompletedAt);
    if (!Number.isNaN(endDate.getTime())) {
      return {
        dateLabel,
        timeLabel: `${startStr} – ${timeFormatter.format(endDate)} (${timezone})`,
        timezone,
      };
    }
  }

  return {
    dateLabel,
    timeLabel: `${startStr} (${timezone})`,
    timezone,
  };
}

function computeDurationLabel(meeting: MeetingSummary, segments: TranscriptSegment[]): string {
  let seconds = meeting.durationSeconds;
  if (!seconds && meeting.actualJoinAt && meeting.actualCompletedAt) {
    const diff = (new Date(meeting.actualCompletedAt).getTime() - new Date(meeting.actualJoinAt).getTime()) / 1000;
    if (Number.isFinite(diff) && diff > 0) seconds = Math.round(diff);
  }
  if (!seconds && segments.length > 0) {
    const maxEnd = Math.max(...segments.map((s) => Number(s.end) || 0));
    if (maxEnd > 0) seconds = Math.round(maxEnd);
  }
  if (!seconds || seconds <= 0) return '—';

  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

function formatTimestampMmSs(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatSpeakerDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function looksLikeInternalId(value: string): boolean {
  return /^(?:meet_|cap_|map_|seg_|usr_|org_|bot_|bm_)/i.test(value.trim());
}

function resolveParticipantDisplayList(
  meeting: MeetingSummary,
  participants: MeetingParticipant[],
  speakerMappings: SpeakerMappingRecord[],
  speakerSummaries: SpeakerSummaryItem[]
): string[] {
  const mappingBySpeakerId = new Map<string, SpeakerMappingRecord>();
  for (const m of speakerMappings) {
    mappingBySpeakerId.set(m.speakerId, m);
  }

  const seen = new Set<string>();
  const resolved: string[] = [];

  const pushName = (raw?: string) => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return;
    if (isBotSpeakerName(trimmed) || looksLikeInternalId(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push(trimmed);
  };

  for (const p of participants) {
    if (p.isBot || isBotSpeakerName(p.displayName)) continue;
    const mapped = p.speakerId ? mappingBySpeakerId.get(p.speakerId) : undefined;
    if (mapped && !isGenericSpeakerLabel(mapped.canonicalName)) {
      pushName(mapped.canonicalName);
    } else if (!isGenericSpeakerLabel(p.displayName)) {
      pushName(p.displayName);
    }
  }

  for (const m of speakerMappings) {
    if (!isGenericSpeakerLabel(m.canonicalName)) {
      pushName(m.canonicalName);
    }
  }

  for (const p of meeting.structuredSummary?.participants || []) {
    const mapped = p.speakerId ? mappingBySpeakerId.get(p.speakerId) : undefined;
    const candidate = mapped?.canonicalName || p.participantName;
    if (candidate && !isGenericSpeakerLabel(candidate)) {
      pushName(candidate);
    }
  }

  if (resolved.length === 0) {
    for (const s of speakerSummaries) {
      pushName(s.canonicalName);
    }
  }

  return resolved;
}

function renderStatusBadge(status?: string): string {
  const normalized = (status || 'OPEN').toUpperCase();
  let cls = 'badge-neutral';
  if (normalized === 'COMPLETED' || normalized === 'DONE') cls = 'badge-success';
  else if (normalized === 'IN_PROGRESS') cls = 'badge-info';
  else if (normalized === 'OPEN') cls = 'badge-warn';
  return `<span class="badge ${cls}">${escapeHtml(normalized.replace(/_/g, ' '))}</span>`;
}

function renderPriorityBadge(priority?: string): string {
  const normalized = (priority || 'MEDIUM').toUpperCase();
  let cls = 'badge-neutral';
  if (normalized === 'HIGH') cls = 'badge-danger';
  else if (normalized === 'MEDIUM') cls = 'badge-warn';
  else if (normalized === 'LOW') cls = 'badge-info';
  return `<span class="badge ${cls}">${escapeHtml(normalized)}</span>`;
}

function renderMeetingHtml(
  input: PdfExportInput,
  options: Required<PdfExportOptions>
): { html: string; generatedAtLabel: string; confidentialityLabel: string; safeTitle: string } {
  const rawMeeting = input.meeting;
  const rawSegments = input.segments ?? rawMeeting.transcriptSegments ?? [];
  const rawParticipants = input.participants ?? rawMeeting.participants ?? [];
  const rawMappings = input.speakerMappings ?? rawMeeting.speakerMappings ?? [];

  const consistent =
    rawMappings.length > 0
      ? applySpeakerMappingsToMeeting(rawMeeting, rawSegments, rawMappings)
      : { meeting: rawMeeting, segments: rawSegments };

  const meeting = consistent.meeting;
  const segments = consistent.segments;
  const summary = meeting.structuredSummary;
  const speakerSummaries = deriveSpeakerSummaries(meeting, segments, rawMappings);
  const participantNames = resolveParticipantDisplayList(meeting, rawParticipants, rawMappings, speakerSummaries);

  const { dateLabel, timeLabel, timezone } = formatMeetingDateTime(meeting);
  const durationLabel = computeDurationLabel(meeting, segments);
  const platformLabel = formatPlatformLabel(meeting.platform);
  const safeTitle = meeting.meetingTitle?.trim() || 'Untitled Meeting';

  const generatedAtLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date());

  const participantsHtml =
    participantNames.length > 0
      ? participantNames.map((name) => `<span class="chip">${escapeHtml(name)}</span>`).join('')
      : '<span class="muted">Not specified</span>';

  const sections: string[] = [];

  // Executive Summary
  if (!summary) {
    sections.push(`
      <section class="section">
        <h2>Executive Summary</h2>
        <div class="notice-card">
          <strong>Summary has not been generated yet.</strong>
          <p class="muted" style="margin: 4px 0 0;">Current status: ${escapeHtml(meeting.status || meeting.lifecycleState || 'PENDING')}. Generate or retry summarization to populate structured minutes.</p>
        </div>
      </section>
    `);
  } else {
    if (summary.executiveSummary) {
      sections.push(`
        <section class="section">
          <h2>Executive Summary</h2>
          <div class="summary-card">
            <p>${escapeHtml(summary.executiveSummary)}</p>
          </div>
        </section>
      `);
    }

    // Key Discussion Topics
    if (Array.isArray(summary.discussionTopics) && summary.discussionTopics.length > 0) {
      const topicCards = summary.discussionTopics
        .map((topic) => {
          const ts = formatTimestampMmSs(topic.timestampSec);
          const tsBadge = ts ? `<span class="ts-pill">${escapeHtml(ts)}</span>` : '';
          const contextHtml =
            options.mode === 'full' && topic.context
              ? `<p class="topic-context">${escapeHtml(topic.context)}</p>`
              : '';
          const detailsHtml =
            options.mode === 'full' && Array.isArray(topic.details) && topic.details.length > 0
              ? `<ul class="bullet-list">${topic.details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>`
              : '';
          return `
            <div class="topic-item card">
              <div class="item-header">
                <h3>${escapeHtml(topic.topic)}</h3>
                ${tsBadge}
              </div>
              ${contextHtml}
              ${detailsHtml}
            </div>
          `;
        })
        .join('');

      sections.push(`
        <section class="section">
          <h2>Key Discussion Topics</h2>
          <div class="stack">${topicCards}</div>
        </section>
      `);
    }

    // Key Decisions
    if (Array.isArray(summary.keyDecisions) && summary.keyDecisions.length > 0) {
      const decisionItems = summary.keyDecisions
        .map((entry) => {
          if (typeof entry === 'string') {
            return `<li class="decision-item"><span class="decision-text">${escapeHtml(entry)}</span></li>`;
          }
          const ts = formatTimestampMmSs(entry.evidenceTimestamp);
          const tsBadge = ts ? `<span class="ts-pill">${escapeHtml(ts)}</span>` : '';
          const ctx = entry.context ? `<div class="decision-context">${escapeHtml(entry.context)}</div>` : '';
          return `
            <li class="decision-item">
              <div class="item-header">
                <span class="decision-text">${escapeHtml(entry.decision)}</span>
                ${tsBadge}
              </div>
              ${ctx}
            </li>
          `;
        })
        .join('');

      sections.push(`
        <section class="section">
          <h2>Key Decisions</h2>
          <ul class="decision-list">${decisionItems}</ul>
        </section>
      `);
    }

    // Action Items Table
    if (options.includeActions && Array.isArray(summary.actionItems) && summary.actionItems.length > 0) {
      const rows = summary.actionItems
        .map((item) => {
          const ts = formatTimestampMmSs(item.evidenceTimestamp);
          const taskHtml = ts
            ? `${escapeHtml(item.task)} <span class="ts-inline">[${escapeHtml(ts)}]</span>`
            : escapeHtml(item.task);
          return `
            <tr>
              <td class="col-task">${taskHtml}</td>
              <td>${escapeHtml(item.owner || 'Unassigned')}</td>
              <td>${escapeHtml(item.deadline || '—')}</td>
              <td>${renderPriorityBadge(item.priority)}</td>
              <td>${renderStatusBadge(item.status)}</td>
            </tr>
          `;
        })
        .join('');

      sections.push(`
        <section class="section">
          <h2>Action Items</h2>
          <table class="data-table">
            <thead>
              <tr>
                <th>Task</th>
                <th>Owner</th>
                <th>Due Date</th>
                <th>Priority</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </section>
      `);
    }

    // Speaker Contributions
    if (options.includeSpeakers) {
      const discussionBySpeakerId = new Map<
        string,
        { discussion: string; startTimestamp: number; endTimestamp: number }
      >();
      const mappingById = new Map<string, SpeakerMappingRecord>();
      for (const m of rawMappings) mappingById.set(m.speakerId, m);

      for (const d of summary.speakerDiscussions || []) {
        discussionBySpeakerId.set(d.speakerId, {
          discussion: d.discussion,
          startTimestamp: d.startTimestamp,
          endTimestamp: d.endTimestamp,
        });
      }

      const renderedSpeakers = new Set<string>();
      const speakerCards: string[] = [];

      for (const spk of speakerSummaries) {
        if (isBotSpeakerName(spk.canonicalName)) continue;
        renderedSpeakers.add(spk.speakerId);
        const disc = discussionBySpeakerId.get(spk.speakerId);
        const range =
          disc && Number.isFinite(disc.startTimestamp) && Number.isFinite(disc.endTimestamp)
            ? `${formatTimestampMmSs(disc.startTimestamp)} – ${formatTimestampMmSs(disc.endTimestamp)}`
            : '';
        const duration = formatSpeakerDuration(spk.totalDurationSec);
        const metaParts = [
          duration !== '—' ? `Speaking time: ${duration}` : '',
          spk.segmentCount > 0 ? `${spk.segmentCount} turn${spk.segmentCount === 1 ? '' : 's'}` : '',
          range ? `Window: ${range}` : '',
        ].filter(Boolean);

        speakerCards.push(`
          <div class="card speaker-card">
            <div class="item-header">
              <h3>${escapeHtml(spk.canonicalName)}</h3>
              ${metaParts.length > 0 ? `<span class="meta-inline">${escapeHtml(metaParts.join(' • '))}</span>` : ''}
            </div>
            ${disc?.discussion ? `<p class="speaker-notes">${escapeHtml(disc.discussion)}</p>` : ''}
          </div>
        `);
      }

      for (const d of summary.speakerDiscussions || []) {
        if (renderedSpeakers.has(d.speakerId)) continue;
        const mappedName = mappingById.get(d.speakerId)?.canonicalName || d.speakerName;
        if (!mappedName || isBotSpeakerName(mappedName) || looksLikeInternalId(mappedName)) continue;
        const range = `${formatTimestampMmSs(d.startTimestamp)} – ${formatTimestampMmSs(d.endTimestamp)}`;
        speakerCards.push(`
          <div class="card speaker-card">
            <div class="item-header">
              <h3>${escapeHtml(mappedName)}</h3>
              <span class="meta-inline">${escapeHtml(`Window: ${range}`)}</span>
            </div>
            <p class="speaker-notes">${escapeHtml(d.discussion)}</p>
          </div>
        `);
      }

      if (speakerCards.length > 0) {
        sections.push(`
          <section class="section">
            <h2>Speaker Contributions</h2>
            <div class="stack">${speakerCards.join('')}</div>
          </section>
        `);
      }
    }

    // Risks & Open Questions
    const risks = summary.risksAndChallenges || [];
    const questions = summary.importantQuestions || [];
    const unresolved = summary.unresolvedIssues || [];
    if (risks.length > 0 || questions.length > 0 || unresolved.length > 0) {
      const subBlocks: string[] = [];
      if (risks.length > 0) {
        subBlocks.push(`
          <div class="card">
            <h3>Risks &amp; Challenges</h3>
            <ul class="bullet-list">${risks.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>
          </div>
        `);
      }
      if (questions.length > 0) {
        subBlocks.push(`
          <div class="card">
            <h3>Open Questions</h3>
            <ul class="bullet-list">${questions.map((q) => `<li>${escapeHtml(q)}</li>`).join('')}</ul>
          </div>
        `);
      }
      if (unresolved.length > 0) {
        subBlocks.push(`
          <div class="card">
            <h3>Unresolved Issues</h3>
            <ul class="bullet-list">${unresolved.map((u) => `<li>${escapeHtml(u)}</li>`).join('')}</ul>
          </div>
        `);
      }
      sections.push(`
        <section class="section">
          <h2>Risks &amp; Open Questions</h2>
          <div class="stack">${subBlocks.join('')}</div>
        </section>
      `);
    }

    // Next Steps / Commitments
    if (Array.isArray(summary.commitments) && summary.commitments.length > 0) {
      const commitmentItems = summary.commitments
        .map((c) => {
          const ts = formatTimestampMmSs(c.evidenceTimestamp);
          const meta = [
            c.source ? `Source: ${c.source}` : '',
            c.value ? `Target: ${c.value}` : '',
            ts ? `@ ${ts}` : '',
          ]
            .filter(Boolean)
            .join(' • ');
          return `
            <li class="decision-item">
              <div class="decision-text">${escapeHtml(c.description)}</div>
              ${meta ? `<div class="decision-context">${escapeHtml(meta)}</div>` : ''}
            </li>
          `;
        })
        .join('');

      sections.push(`
        <section class="section">
          <h2>Next Steps &amp; Commitments</h2>
          <ul class="decision-list">${commitmentItems}</ul>
        </section>
      `);
    }
  }

  // Optional Transcript Appendix (ONLY when explicitly requested)
  if (options.includeTranscript) {
    const mappingById = new Map<string, SpeakerMappingRecord>();
    for (const m of rawMappings) mappingById.set(m.speakerId, m);

    let transcriptBody = '';
    if (segments.length > 0) {
      transcriptBody = segments
        .slice()
        .sort((a, b) => a.segmentIndex - b.segmentIndex)
        .map((seg) => {
          const resolvedSpeaker =
            mappingById.get(seg.speakerId)?.canonicalName ||
            seg.speakerName ||
            (seg.speakerId.match(/^speaker_0*(\d+)$/i)
              ? `Speaker ${seg.speakerId.match(/^speaker_0*(\d+)$/i)![1]}`
              : 'Speaker');
          const ts = formatTimestampMmSs(seg.start);
          return `
            <div class="transcript-line">
              <span class="ts-pill">${escapeHtml(ts || '00:00')}</span>
              <span class="transcript-speaker">${escapeHtml(resolvedSpeaker)}:</span>
              <span class="transcript-text">${escapeHtml(seg.text)}</span>
            </div>
          `;
        })
        .join('');
    } else if (meeting.rawTranscript && meeting.rawTranscript.trim()) {
      transcriptBody = meeting.rawTranscript
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => `<div class="transcript-line"><span class="transcript-text">${escapeHtml(line)}</span></div>`)
        .join('');
    } else {
      transcriptBody = '<p class="muted">No transcript available for this meeting.</p>';
    }

    sections.push(`
      <section class="section page-break-before">
        <h2>Transcript Appendix</h2>
        <div class="transcript-container">${transcriptBody}</div>
      </section>
    `);
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(safeTitle)} — Sampark Saathi</title>
  <style>
    @page {
      size: A4;
      margin: 18mm 14mm 20mm 14mm;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 0;
      font-family: 'Nirmala UI', 'Noto Sans Devanagari', 'Noto Sans', 'Segoe UI', Arial, sans-serif;
      font-size: 10pt;
      line-height: 1.5;
      color: #0f172a;
      background: #ffffff;
    }
    .doc-header {
      border: 1px solid #e2e8f0;
      border-top: 4px solid #2563eb;
      border-radius: 8px;
      padding: 16px 18px;
      background: #f8fafc;
      margin-bottom: 18px;
      break-inside: avoid;
    }
    .brand-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
    }
    .brand-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1d4ed8;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 8.5pt;
      font-weight: 700;
      letter-spacing: 0.02em;
    }
    .platform-badge {
      display: inline-block;
      background: #e2e8f0;
      color: #334155;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 8pt;
      font-weight: 600;
    }
    h1.meeting-title {
      margin: 0 0 10px;
      font-size: 18pt;
      line-height: 1.25;
      color: #0f172a;
      font-weight: 700;
      word-break: break-word;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      padding-top: 10px;
      border-top: 1px solid #e2e8f0;
      font-size: 8.8pt;
    }
    .meta-label {
      display: block;
      font-size: 7.5pt;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #64748b;
      font-weight: 600;
      margin-bottom: 2px;
    }
    .meta-value {
      color: #1e293b;
      font-weight: 600;
    }
    .participants-row {
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid #e2e8f0;
    }
    .chip-wrap {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 4px;
    }
    .chip {
      display: inline-block;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #1e293b;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 8.3pt;
      font-weight: 500;
    }
    .section {
      margin-bottom: 16px;
    }
    .page-break-before {
      break-before: page;
    }
    h2 {
      margin: 0 0 8px;
      font-size: 12pt;
      font-weight: 700;
      color: #1e3a8a;
      border-bottom: 1.5px solid #dbeafe;
      padding-bottom: 4px;
      break-after: avoid;
    }
    h3 {
      margin: 0;
      font-size: 10pt;
      font-weight: 700;
      color: #0f172a;
    }
    .summary-card {
      background: #f8fafc;
      border-left: 3.5px solid #2563eb;
      border-radius: 4px;
      padding: 10px 14px;
      break-inside: avoid;
    }
    .summary-card p {
      margin: 0;
      white-space: pre-wrap;
    }
    .notice-card {
      background: #fffbeb;
      border: 1px solid #fde68a;
      border-radius: 6px;
      padding: 12px 14px;
      color: #92400e;
      break-inside: avoid;
    }
    .stack {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card {
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 10px 12px;
      background: #ffffff;
      break-inside: avoid;
    }
    .item-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
    }
    .topic-context {
      margin: 4px 0 0;
      font-size: 8.8pt;
      color: #475569;
      font-style: italic;
    }
    .bullet-list {
      margin: 6px 0 0;
      padding-left: 18px;
    }
    .bullet-list li {
      margin-bottom: 3px;
    }
    .decision-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .decision-item {
      border: 1px solid #e2e8f0;
      border-left: 3px solid #059669;
      border-radius: 5px;
      padding: 8px 11px;
      background: #ffffff;
      break-inside: avoid;
    }
    .decision-text {
      font-weight: 600;
      color: #0f172a;
    }
    .decision-context {
      margin-top: 3px;
      font-size: 8.8pt;
      color: #475569;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 9pt;
    }
    .data-table thead {
      display: table-header-group;
    }
    .data-table tr {
      break-inside: avoid;
    }
    .data-table th {
      background: #f1f5f9;
      color: #334155;
      text-align: left;
      font-weight: 700;
      font-size: 8.2pt;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      padding: 7px 8px;
      border: 1px solid #cbd5e1;
    }
    .data-table td {
      padding: 7px 8px;
      border: 1px solid #e2e8f0;
      vertical-align: top;
    }
    .col-task {
      width: 44%;
    }
    .badge {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 7.5pt;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge-danger { background: #fee2e2; color: #b91c1c; }
    .badge-warn { background: #fef3c7; color: #92400e; }
    .badge-info { background: #dbeafe; color: #1d4ed8; }
    .badge-success { background: #dcfce7; color: #166534; }
    .badge-neutral { background: #f1f5f9; color: #475569; }
    .ts-pill {
      display: inline-block;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 7.8pt;
      color: #1d4ed8;
      background: #eff6ff;
      border: 1px solid #dbeafe;
      padding: 1px 6px;
      border-radius: 4px;
      white-space: nowrap;
    }
    .ts-inline {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 8pt;
      color: #64748b;
    }
    .meta-inline {
      font-size: 8.2pt;
      color: #64748b;
      white-space: nowrap;
    }
    .speaker-notes {
      margin: 5px 0 0;
      white-space: pre-wrap;
      color: #1e293b;
    }
    .transcript-container {
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 10px 12px;
      background: #f8fafc;
    }
    .transcript-line {
      margin-bottom: 6px;
      font-size: 9pt;
      break-inside: avoid;
    }
    .transcript-speaker {
      font-weight: 700;
      color: #0f172a;
      margin-left: 4px;
    }
    .transcript-text {
      color: #1e293b;
    }
    .muted {
      color: #64748b;
      font-size: 8.8pt;
    }
  </style>
</head>
<body>
  <header class="doc-header">
    <div class="brand-row">
      <div class="brand-pill">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="6" fill="#2563eb"/>
          <path d="M8 10.5C8 8.843 9.343 7.5 11 7.5H13C14.657 7.5 16 8.843 16 10.5V13.5C16 15.157 14.657 16.5 13 16.5H11L8 18.5V10.5Z" fill="#ffffff"/>
        </svg>
        <span>Sampark Saathi &bull; Meeting Minutes</span>
      </div>
      <span class="platform-badge">${escapeHtml(platformLabel)}</span>
    </div>
    <h1 class="meeting-title">${escapeHtml(safeTitle)}</h1>
    <div class="meta-grid">
      <div>
        <span class="meta-label">Date</span>
        <span class="meta-value">${escapeHtml(dateLabel)}</span>
      </div>
      <div>
        <span class="meta-label">Time</span>
        <span class="meta-value">${escapeHtml(timeLabel)}</span>
      </div>
      <div>
        <span class="meta-label">Duration</span>
        <span class="meta-value">${escapeHtml(durationLabel)}</span>
      </div>
    </div>
    <div class="participants-row">
      <span class="meta-label">Participants</span>
      <div class="chip-wrap">${participantsHtml}</div>
    </div>
  </header>

  <main>
    ${sections.join('\n')}
  </main>
</body>
</html>`;

  return {
    html,
    generatedAtLabel,
    confidentialityLabel: options.confidentialityLabel,
    safeTitle,
  };
}

export async function generateMeetingMinutesPdf(
  input: PdfExportInput,
  options: PdfExportOptions = {}
): Promise<Buffer> {
  const resolvedOptions: Required<PdfExportOptions> = {
    mode: options.mode ?? 'full',
    includeSpeakers: options.includeSpeakers ?? true,
    includeActions: options.includeActions ?? true,
    includeTranscript: options.includeTranscript ?? false,
    confidentialityLabel:
      options.confidentialityLabel ||
      process.env.PDF_CONFIDENTIALITY_LABEL ||
      'Confidential — Internal Meeting Minutes',
  };

  const { html, generatedAtLabel, confidentialityLabel, safeTitle } = renderMeetingHtml(
    input,
    resolvedOptions
  );

  const browser = await getBrowser();
  const page = await browser.newPage({ javaScriptEnabled: false });

  try {
    // Block all external network requests so untrusted meeting content cannot fetch external URLs.
    await page.route('**/*', (route) => route.abort());
    await page.setContent(html, { waitUntil: 'load' });

    const headerTemplate = `
      <div style="width:100%;font-size:7.5pt;color:#64748b;padding:0 14mm;display:flex;justify-content:space-between;font-family:'Segoe UI',Arial,sans-serif;">
        <span>Sampark Saathi</span>
        <span>${escapeHtml(safeTitle.slice(0, 70))}</span>
      </div>
    `;

    const footerTemplate = `
      <div style="width:100%;font-size:7.5pt;color:#64748b;padding:0 14mm;display:flex;justify-content:space-between;font-family:'Segoe UI',Arial,sans-serif;">
        <span>${escapeHtml(confidentialityLabel)}</span>
        <span>Generated ${escapeHtml(generatedAtLabel)}</span>
        <span>Page <span class="pageNumber"></span> / <span class="totalPages"></span></span>
      </div>
    `;

    const pdfBytes = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate,
      footerTemplate,
      margin: {
        top: '18mm',
        right: '14mm',
        bottom: '20mm',
        left: '14mm',
      },
    });

    return Buffer.from(pdfBytes);
  } finally {
    await page.close().catch(() => {});
  }
}
