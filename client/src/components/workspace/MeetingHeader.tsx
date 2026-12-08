import React, { useState, useRef, useEffect } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Info,
  Link2,
  Loader2,
  Mic,
  Pencil,
  RotateCw,
  Settings2,
  Sparkles,
  Users,
  Video,
  X,
} from 'lucide-react';
import {
  detectPlatformBadge,
  formatDurationLabel,
  formatTime,
  getPlainEnglishStateMessage,
  getSafeDiagnosticCode,
  MeetingParticipant,
  MeetingSummary,
  RecordingManifest,
  SummaryTemplateType,
  TranscriptSegment,
} from '../../types/meeting';

export interface PdfExportOptions {
  mode: 'complete' | 'summary';
  includeSpeakers: boolean;
  includeActions: boolean;
  includeTranscript: boolean;
}

interface MeetingHeaderProps {
  selectedMeeting: MeetingSummary;
  segments: TranscriptSegment[];
  participants: MeetingParticipant[];
  manifest: RecordingManifest | null;
  detailSubtab: 'summary' | 'transcript' | 'recording';
  setDetailSubtab: (subtab: 'summary' | 'transcript' | 'recording') => void;
  onUpdateTitle: (meetingId: string, newTitle: string) => Promise<boolean>;
  onDownloadPdf: (meetingId: string, options: PdfExportOptions) => Promise<void>;
  exportingPdf: boolean;
  exportError: string | null;
  onClearExportError: () => void;
  onRetryFinalization: (meetingId: string, template: SummaryTemplateType) => Promise<void>;
  retrying: boolean;
}

const TEMPLATE_OPTIONS: Array<{ value: SummaryTemplateType; label: string; hint: string }> = [
  { value: 'GENERAL', label: 'General', hint: 'Balanced executive minutes & decisions' },
  { value: 'PROJECT_REVIEW', label: 'Project Review', hint: 'Milestones, blockers, owners & risks' },
  { value: 'CLIENT_MEETING', label: 'Client Meeting', hint: 'Requirements, commitments & follow-ups' },
  { value: 'PLANNING', label: 'Planning', hint: 'Scope, priorities, timeline & action items' },
  { value: 'INTERVIEW', label: 'Interview', hint: 'Candidate assessment, Q&A & next steps' },
  { value: 'WEEKLY_STATUS', label: 'Weekly Status', hint: 'Updates, wins, blockers & next week' },
];

function formatPlatformLabel(platform: string, url: string): string {
  const normalized = (platform || detectPlatformBadge(url) || '').toUpperCase();
  if (normalized === 'GOOGLE_MEET') return 'Google Meet';
  if (normalized === 'ZOOM') return 'Zoom';
  if (normalized === 'MS_TEAMS') return 'MS Teams';
  return platform || 'Meeting';
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatReadableSummary(meeting: MeetingSummary): string {
  const s = meeting.structuredSummary;
  const lines: string[] = [];
  lines.push(`# ${meeting.meetingTitle}`);
  lines.push(`Date: ${new Date(meeting.actualJoinAt || meeting.scheduledAt || meeting.createdAt).toLocaleString()}`);
  if (meeting.companyName && meeting.companyName !== 'Unknown') {
    lines.push(`Organization: ${meeting.companyName}`);
  }
  lines.push('');

  if (s?.executiveSummary) {
    lines.push('## Executive Summary');
    lines.push(s.executiveSummary);
    lines.push('');
  }

  if (s?.discussionTopics && s.discussionTopics.length > 0) {
    lines.push('## Key Discussion Topics');
    s.discussionTopics.forEach((item, idx) => {
      if (typeof item === 'string') {
        lines.push(`${idx + 1}. ${item}`);
      } else {
        const ts = typeof item.timestampSec === 'number' ? ` [${formatTime(item.timestampSec)}]` : '';
        lines.push(`${idx + 1}. ${item.topic}${ts}`);
        (item.details || []).forEach((d) => lines.push(`   - ${d}`));
      }
    });
    lines.push('');
  }

  if (s?.keyDecisions && s.keyDecisions.length > 0) {
    lines.push('## Key Decisions');
    s.keyDecisions.forEach((d) => {
      const text = typeof d === 'string' ? d : d.decision;
      const ts = typeof d === 'object' && typeof d.evidenceTimestamp === 'number' ? ` [${formatTime(d.evidenceTimestamp)}]` : '';
      lines.push(`- ${text}${ts}`);
    });
    lines.push('');
  }

  if (s?.actionItems && s.actionItems.length > 0) {
    lines.push('## Action Items');
    s.actionItems.forEach((a) => {
      const owner = a.owner || 'Unassigned';
      const due = a.deadline ? ` (Due: ${a.deadline})` : '';
      const status = a.status || (a.completed ? 'COMPLETED' : 'OPEN');
      lines.push(`- [${status}] ${a.task} — ${owner}${due}`);
    });
    lines.push('');
  }

  if (s?.risksAndChallenges && s.risksAndChallenges.length > 0) {
    lines.push('## Risks & Challenges');
    s.risksAndChallenges.forEach((r) => lines.push(`- ${r}`));
    lines.push('');
  }

  return lines.join('\n').trim();
}

function formatChronologicalTranscript(meeting: MeetingSummary, segments: TranscriptSegment[]): string {
  if (segments.length > 0) {
    return segments
      .map((seg) => {
        const ts = formatTime(seg.startTimeSec ?? seg.start ?? 0);
        const speaker = seg.speakerName || seg.speakerId || 'Speaker';
        return `[${ts}] ${speaker}: ${seg.text}`;
      })
      .join('\n');
  }
  return meeting.rawTranscript || '';
}

export const MeetingHeader: React.FC<MeetingHeaderProps> = ({
  selectedMeeting,
  segments,
  participants,
  manifest,
  detailSubtab,
  setDetailSubtab,
  onUpdateTitle,
  onDownloadPdf,
  exportingPdf,
  exportError,
  onClearExportError,
  onRetryFinalization,
  retrying,
}) => {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(selectedMeeting.meetingTitle);
  const [savingTitle, setSavingTitle] = useState(false);

  const [copiedSummary, setCopiedSummary] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [showInfoPopover, setShowInfoPopover] = useState(false);
  const [showPdfMenu, setShowPdfMenu] = useState(false);
  const [showResummarizeMenu, setShowResummarizeMenu] = useState(false);

  const [pdfOptions, setPdfOptions] = useState<PdfExportOptions>({
    mode: 'complete',
    includeSpeakers: true,
    includeActions: true,
    includeTranscript: true,
  });

  const [selectedTemplate, setSelectedTemplate] = useState<SummaryTemplateType>(
    selectedMeeting.summaryTemplate || 'GENERAL'
  );

  const infoRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<HTMLDivElement>(null);
  const resummarizeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTitleDraft(selectedMeeting.meetingTitle);
    setEditingTitle(false);
    setSelectedTemplate(selectedMeeting.summaryTemplate || 'GENERAL');
  }, [selectedMeeting.id, selectedMeeting.meetingTitle, selectedMeeting.summaryTemplate]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (infoRef.current && !infoRef.current.contains(target)) setShowInfoPopover(false);
      if (pdfRef.current && !pdfRef.current.contains(target)) setShowPdfMenu(false);
      if (resummarizeRef.current && !resummarizeRef.current.contains(target)) setShowResummarizeMenu(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowInfoPopover(false);
        setShowPdfMenu(false);
        setShowResummarizeMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const state = selectedMeeting.lifecycleState || selectedMeeting.status;
  const isCompleted = state === 'COMPLETED';
  const isFailed = [
    'FAILED',
    'JOIN_FAILED',
    'ACCESS_DENIED',
    'AUTHENTICATION_REQUIRED',
    'ORGANIZATION_POLICY_BLOCKED',
    'ADMISSION_TIMEOUT',
    'CANCELLED',
  ].includes(state);

  const diagnosticCode = getSafeDiagnosticCode(selectedMeeting);
  const plainStateMsg = getPlainEnglishStateMessage(state, diagnosticCode || undefined);
  const failureBannerMsg = isFailed
    ? plainStateMsg || selectedMeeting.errorMessage || 'This meeting session did not complete cleanly.'
    : state === 'WAITING_FOR_ADMISSION'
    ? plainStateMsg
    : null;

  const platformLabel = formatPlatformLabel(selectedMeeting.platform, selectedMeeting.meetingUrl);

  // Compute time & duration
  const startIso = selectedMeeting.actualJoinAt || selectedMeeting.scheduledAt || selectedMeeting.createdAt;
  const endIso = selectedMeeting.actualCompletedAt;
  const startDate = new Date(startIso);
  const endDate = endIso ? new Date(endIso) : null;
  const tz = selectedMeeting.originalTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const formattedDate = Number.isNaN(startDate.getTime())
    ? '—'
    : startDate.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  const formattedStartTime = Number.isNaN(startDate.getTime())
    ? ''
    : startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const formattedEndTime =
    endDate && !Number.isNaN(endDate.getTime())
      ? endDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : null;

  let computedDurationSec = selectedMeeting.durationSeconds || manifest?.durationSeconds;
  if ((!computedDurationSec || computedDurationSec <= 0) && endDate && !Number.isNaN(endDate.getTime()) && !Number.isNaN(startDate.getTime())) {
    const diff = (endDate.getTime() - startDate.getTime()) / 1000;
    if (diff > 0 && diff < 86400) computedDurationSec = diff;
  }
  if ((!computedDurationSec || computedDurationSec <= 0) && segments.length > 0) {
    const lastSeg = segments[segments.length - 1];
    const lastEnd = lastSeg.endTimeSec ?? lastSeg.end ?? 0;
    if (lastEnd > 0) computedDurationSec = lastEnd;
  }

  // Participants display list (human participants first, fallback to speaker names)
  const humanParticipants = participants.filter((p) => !p.isBot);
  const speakerNamesFallback = React.useMemo(() => {
    if (humanParticipants.length > 0) return humanParticipants.map((p) => p.displayName);
    const seen = new Set<string>();
    const names: string[] = [];
    for (const seg of segments) {
      const label = (seg.speakerName || seg.speakerId || '').trim();
      if (label && !seen.has(label.toLowerCase())) {
        seen.add(label.toLowerCase());
        names.push(label);
      }
    }
    return names;
  }, [humanParticipants, segments]);

  const hasRecording = Boolean(selectedMeeting.videoUrl || selectedMeeting.audioUrl);
  const hasTranscript = segments.length > 0 || Boolean(selectedMeeting.rawTranscript?.trim());
  const isSafeHttpUrl = /^https?:\/\//i.test(selectedMeeting.meetingUrl || '');

  const handleSaveTitle = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === selectedMeeting.meetingTitle) {
      setTitleDraft(selectedMeeting.meetingTitle);
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    const ok = await onUpdateTitle(selectedMeeting.id, trimmed);
    setSavingTitle(false);
    if (ok) {
      setEditingTitle(false);
    }
  };

  const handleCopySummary = async () => {
    const text = formatReadableSummary(selectedMeeting);
    if (!text) return;
    await navigator.clipboard.writeText(text);
    setCopiedSummary(true);
    setTimeout(() => setCopiedSummary(false), 2000);
  };

  const handleCopyTranscript = async () => {
    const text = formatChronologicalTranscript(selectedMeeting, segments);
    if (!text) return;
    await navigator.clipboard.writeText(text);
    setCopiedTranscript(true);
    setTimeout(() => setCopiedTranscript(false), 2000);
  };

  const handleCopyWorkspaceLink = async () => {
    const url = `${window.location.origin}${window.location.pathname}?meetingId=${encodeURIComponent(selectedMeeting.id)}`;
    await navigator.clipboard.writeText(url);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const handleCopyMeetingUrl = async () => {
    if (!selectedMeeting.meetingUrl) return;
    await navigator.clipboard.writeText(selectedMeeting.meetingUrl);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  const audioQuality = selectedMeeting.audioQualityState;
  const showAudioAlert =
    audioQuality === 'AUDIO_SILENT' || audioQuality === 'AUDIO_DEGRADED' || audioQuality === 'AUDIO_MISSING';

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm">
        <div className="p-5 sm:p-6 space-y-5">
          {/* Top Row: Badges + Utility Info */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                <Video className="w-3.5 h-3.5" />
                {platformLabel}
              </span>

              <span
                className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-semibold ${
                  isCompleted
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : isFailed
                    ? 'bg-rose-50 text-rose-700 border border-rose-200'
                    : 'bg-amber-50 text-amber-800 border border-amber-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isCompleted ? 'bg-emerald-500' : isFailed ? 'bg-rose-500' : 'bg-amber-500 animate-pulse'
                  }`}
                />
                {state}
              </span>

              <span
                className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-md font-medium border ${
                  hasRecording
                    ? 'bg-slate-50 text-slate-700 border-slate-200'
                    : 'bg-slate-50 text-slate-400 border-slate-200/70'
                }`}
              >
                <Mic className="w-3 h-3" />
                {hasRecording ? 'Recording Ready' : 'No Recording'}
              </span>

              <span
                className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-md font-medium border ${
                  hasTranscript
                    ? 'bg-slate-50 text-slate-700 border-slate-200'
                    : 'bg-slate-50 text-slate-400 border-slate-200/70'
                }`}
              >
                <FileText className="w-3 h-3" />
                {hasTranscript ? 'Transcript Ready' : 'No Transcript'}
              </span>
            </div>

            {/* De-emphasized Meeting Info Popover */}
            <div className="relative" ref={infoRef}>
              <button
                type="button"
                onClick={() => setShowInfoPopover((v) => !v)}
                aria-expanded={showInfoPopover}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
              >
                <Info className="w-3.5 h-3.5" />
                <span>Meeting Info</span>
              </button>

              {showInfoPopover && (
                <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl border border-slate-200 shadow-lg p-4 z-30 text-xs space-y-2.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="font-semibold text-slate-800">Session Diagnostics</span>
                    <button
                      type="button"
                      onClick={() => setShowInfoPopover(false)}
                      className="text-slate-400 hover:text-slate-600 p-0.5"
                      aria-label="Close meeting info"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="space-y-1.5 text-slate-600">
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Meeting ID</span>
                      <span className="font-mono text-slate-800 truncate">{selectedMeeting.id}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Capture Source</span>
                      <span className="font-medium text-slate-700">{selectedMeeting.captureSource || 'BOT'}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Worker</span>
                      <span className="font-mono text-slate-700">{selectedMeeting.workerId || '—'}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Timezone</span>
                      <span className="text-slate-700">{tz}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Audio State</span>
                      <span className="font-mono text-slate-700">{audioQuality || 'UNKNOWN'}</span>
                    </div>
                    {diagnosticCode && (
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Diagnostic Code</span>
                        <span className="font-mono text-rose-700">{diagnosticCode}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Title + Metadata + Action Bar */}
          <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-5">
            <div className="space-y-3 min-w-0 flex-1">
              {/* Inline Editable Title */}
              {editingTitle ? (
                <div className="flex items-center gap-2 max-w-2xl">
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSaveTitle();
                      if (e.key === 'Escape') {
                        setTitleDraft(selectedMeeting.meetingTitle);
                        setEditingTitle(false);
                      }
                    }}
                    autoFocus
                    disabled={savingTitle}
                    aria-label="Meeting title"
                    className="flex-1 text-lg sm:text-xl font-bold text-slate-900 px-3 py-1.5 rounded-lg border border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                  />
                  <button
                    type="button"
                    onClick={handleSaveTitle}
                    disabled={savingTitle}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50 inline-flex items-center gap-1"
                  >
                    {savingTitle ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(selectedMeeting.meetingTitle);
                      setEditingTitle(false);
                    }}
                    disabled={savingTitle}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-slate-600 text-xs font-semibold hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="flex items-start gap-2 group">
                  <h2 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight break-words">
                    {selectedMeeting.meetingTitle}
                  </h2>
                  <button
                    type="button"
                    onClick={() => {
                      setTitleDraft(selectedMeeting.meetingTitle);
                      setEditingTitle(true);
                    }}
                    aria-label="Edit meeting title"
                    title="Rename meeting"
                    className="mt-1 p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                  >
                    <Pencil className="w-4 h-4" />
                  </button>
                </div>
              )}

              {/* Metadata Row */}
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-slate-400" />
                  <span>{formattedDate}</span>
                  {formattedStartTime && (
                    <span className="text-slate-500">
                      • {formattedStartTime}
                      {formattedEndTime ? ` – ${formattedEndTime}` : ''} ({tz})
                    </span>
                  )}
                </span>

                <span className="inline-flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-slate-400" />
                  <span>Duration: {formatDurationLabel(computedDurationSec)}</span>
                </span>

                {/* Participant Avatars + Count */}
                <span className="inline-flex items-center gap-2">
                  <Users className="w-3.5 h-3.5 text-slate-400" />
                  {speakerNamesFallback.length > 0 ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="inline-flex -space-x-1.5">
                        {speakerNamesFallback.slice(0, 4).map((name, i) => (
                          <span
                            key={`${name}-${i}`}
                            title={name}
                            className="w-5 h-5 rounded-full bg-indigo-100 text-indigo-700 border border-white text-[10px] font-bold flex items-center justify-center"
                          >
                            {getInitials(name)}
                          </span>
                        ))}
                      </span>
                      <span>
                        {speakerNamesFallback.length} {speakerNamesFallback.length === 1 ? 'participant' : 'participants'}
                      </span>
                    </span>
                  ) : (
                    <span>Participants pending</span>
                  )}
                </span>

                {/* Meeting URL Copy + Open */}
                {selectedMeeting.meetingUrl && (
                  <span className="inline-flex items-center gap-1.5 max-w-xs sm:max-w-sm">
                    <span className="font-mono text-[11px] text-slate-500 truncate">
                      {selectedMeeting.meetingUrl}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyMeetingUrl}
                      title="Copy meeting URL"
                      aria-label="Copy meeting URL"
                      className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700 transition-colors"
                    >
                      {copiedUrl ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                    </button>
                    {isSafeHttpUrl && (
                      <a
                        href={selectedMeeting.meetingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open meeting URL"
                        aria-label="Open meeting URL in new tab"
                        className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-indigo-600 transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </span>
                )}
              </div>
            </div>

            {/* Action Bar */}
            <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
              {/* Prominent Download PDF Split Button */}
              <div className="relative inline-flex" ref={pdfRef}>
                <button
                  type="button"
                  onClick={() => onDownloadPdf(selectedMeeting.id, pdfOptions)}
                  disabled={exportingPdf}
                  className="inline-flex items-center gap-1.5 pl-3.5 pr-3 py-2 rounded-l-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                >
                  {exportingPdf ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>{exportingPdf ? 'Exporting PDF...' : 'Download PDF'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowPdfMenu((v) => !v)}
                  disabled={exportingPdf}
                  aria-label="PDF export options"
                  aria-expanded={showPdfMenu}
                  className="px-2 py-2 rounded-r-xl bg-indigo-700 hover:bg-indigo-800 text-white border-l border-indigo-500/50 transition-colors disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                >
                  <Settings2 className="w-3.5 h-3.5" />
                </button>

                {showPdfMenu && (
                  <div className="absolute right-0 top-full mt-2 w-72 bg-white rounded-xl border border-slate-200 shadow-lg p-4 z-30 space-y-3 text-xs">
                    <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                      <span className="font-semibold text-slate-800">PDF Export Options</span>
                      <button
                        type="button"
                        onClick={() => setShowPdfMenu(false)}
                        className="text-slate-400 hover:text-slate-600"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="space-y-1.5">
                      <label className="flex items-center gap-2 cursor-pointer text-slate-700 font-medium">
                        <input
                          type="radio"
                          name="pdfMode"
                          checked={pdfOptions.mode === 'complete'}
                          onChange={() =>
                            setPdfOptions({
                              mode: 'complete',
                              includeSpeakers: true,
                              includeActions: true,
                              includeTranscript: true,
                            })
                          }
                          className="text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Complete Minutes (Default)</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer text-slate-700 font-medium">
                        <input
                          type="radio"
                          name="pdfMode"
                          checked={pdfOptions.mode === 'summary'}
                          onChange={() =>
                            setPdfOptions((prev) => ({
                              ...prev,
                              mode: 'summary',
                              includeTranscript: false,
                            }))
                          }
                          className="text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Summary Only</span>
                      </label>
                    </div>

                    <div className="border-t border-slate-100 pt-2.5 space-y-1.5">
                      <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Sections</p>
                      <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                        <input
                          type="checkbox"
                          checked={pdfOptions.includeSpeakers}
                          onChange={(e) =>
                            setPdfOptions((p) => ({ ...p, includeSpeakers: e.target.checked }))
                          }
                          className="rounded text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Include Speaker Contributions</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                        <input
                          type="checkbox"
                          checked={pdfOptions.includeActions}
                          onChange={(e) =>
                            setPdfOptions((p) => ({ ...p, includeActions: e.target.checked }))
                          }
                          className="rounded text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Include Action Items</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer text-slate-700">
                        <input
                          type="checkbox"
                          checked={pdfOptions.includeTranscript}
                          onChange={(e) =>
                            setPdfOptions((p) => ({ ...p, includeTranscript: e.target.checked }))
                          }
                          className="rounded text-indigo-600 focus:ring-indigo-500"
                        />
                        <span>Include Full Transcript</span>
                      </label>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setShowPdfMenu(false);
                        onDownloadPdf(selectedMeeting.id, pdfOptions);
                      }}
                      disabled={exportingPdf}
                      className="w-full py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold transition-colors"
                    >
                      Download PDF Now
                    </button>
                  </div>
                )}
              </div>

              {/* Copy Summary */}
              <button
                type="button"
                onClick={handleCopySummary}
                disabled={!selectedMeeting.structuredSummary}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition-colors disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              >
                {copiedSummary ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedSummary ? 'Copied Summary' : 'Copy Summary'}</span>
              </button>

              {/* Copy Transcript */}
              <button
                type="button"
                onClick={handleCopyTranscript}
                disabled={!hasTranscript}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition-colors disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
              >
                {copiedTranscript ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedTranscript ? 'Copied Transcript' : 'Copy Transcript'}</span>
              </button>

              {/* Copy Workspace Link */}
              <button
                type="button"
                onClick={handleCopyWorkspaceLink}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                title="Copy authenticated workspace link"
              >
                {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Link2 className="w-3.5 h-3.5" />}
                <span>{copiedLink ? 'Link Copied' : 'Copy Meeting Link'}</span>
              </button>

              {/* Re-Summarize Template Selector */}
              {(hasTranscript || isFailed) && (
                <div className="relative" ref={resummarizeRef}>
                  <button
                    type="button"
                    onClick={() => setShowResummarizeMenu((v) => !v)}
                    disabled={retrying}
                    aria-expanded={showResummarizeMenu}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-xs font-semibold text-indigo-700 transition-colors disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
                  >
                    {retrying ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RotateCw className="w-3.5 h-3.5" />
                    )}
                    <span>{retrying ? 'Re-Summarizing...' : 'Re-Summarize'}</span>
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>

                  {showResummarizeMenu && (
                    <div className="absolute right-0 top-full mt-2 w-72 bg-white rounded-xl border border-slate-200 shadow-lg p-4 z-30 space-y-3 text-xs">
                      <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                        <span className="font-semibold text-slate-800 inline-flex items-center gap-1.5">
                          <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                          Summary Template
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowResummarizeMenu(false)}
                          className="text-slate-400 hover:text-slate-600"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="space-y-1">
                        {TEMPLATE_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setSelectedTemplate(opt.value)}
                            className={`w-full text-left px-2.5 py-2 rounded-lg border transition-colors ${
                              selectedTemplate === opt.value
                                ? 'bg-indigo-50 border-indigo-200 text-indigo-900'
                                : 'border-transparent hover:bg-slate-50 text-slate-700'
                            }`}
                          >
                            <div className="font-semibold">{opt.label}</div>
                            <div className="text-[11px] text-slate-500">{opt.hint}</div>
                          </button>
                        ))}
                      </div>

                      <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setShowResummarizeMenu(false)}
                          className="px-2.5 py-1.5 rounded-lg text-slate-600 hover:bg-slate-100 font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={retrying}
                          onClick={() => {
                            setShowResummarizeMenu(false);
                            onRetryFinalization(selectedMeeting.id, selectedTemplate);
                          }}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold disabled:opacity-50"
                        >
                          Confirm & Run
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Export Error Feedback */}
          {exportError && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
                <span>PDF export failed: {exportError}</span>
              </div>
              <button
                type="button"
                onClick={onClearExportError}
                className="text-rose-600 hover:text-rose-800 p-1 rounded"
                aria-label="Dismiss PDF error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Subtabs Navigation */}
        <div
          role="tablist"
          aria-label="Meeting workspace sections"
          className="flex items-center gap-1 px-5 sm:px-6 border-t border-slate-100 overflow-x-auto"
        >
          {[
            { id: 'summary' as const, label: 'Overview' },
            { id: 'transcript' as const, label: `Transcript (${segments.length})` },
            { id: 'recording' as const, label: 'Recording' },
          ].map((tab) => {
            const active = detailSubtab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={active}
                onClick={() => setDetailSubtab(tab.id)}
                className={`relative px-4 py-3 text-xs sm:text-sm font-semibold whitespace-nowrap transition-colors focus:outline-none focus:ring-2 focus:ring-inset focus:ring-indigo-500/30 ${
                  active
                    ? 'text-indigo-700'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {tab.label}
                {active && (
                  <span className="absolute inset-x-2 bottom-0 h-0.5 bg-indigo-600 rounded-full" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Audio Quality Alerts */}
      {showAudioAlert && (
        <div
          className={`p-4 rounded-2xl border text-xs flex items-start gap-3 ${
            audioQuality === 'AUDIO_MISSING'
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <AlertTriangle
            className={`w-5 h-5 flex-shrink-0 mt-0.5 ${
              audioQuality === 'AUDIO_MISSING' ? 'text-rose-600' : 'text-amber-600'
            }`}
          />
          <div>
            <h4 className="font-bold">
              {audioQuality === 'AUDIO_SILENT'
                ? 'Audio Track Silence Warning'
                : audioQuality === 'AUDIO_DEGRADED'
                ? 'Audio Quality Degraded'
                : 'Audio Track Missing'}
            </h4>
            <p className="mt-0.5 leading-relaxed">
              {selectedMeeting.audioQualityReason ||
                (audioQuality === 'AUDIO_SILENT'
                  ? 'The audio captured from this meeting was digital silence (RMS <= -65 dBFS). Remote audio may not have routed to the capture sink or no speech occurred.'
                  : audioQuality === 'AUDIO_DEGRADED'
                  ? 'Captured audio had low signal-to-noise ratio or intermittent dropouts, which can reduce transcript accuracy.'
                  : 'No usable audio stream was attached to this meeting session.')}
            </p>
          </div>
        </div>
      )}

      {/* Failure / Lobby State Banner */}
      {failureBannerMsg && (
        <div
          className={`p-4 rounded-2xl border text-xs flex items-start justify-between gap-3 ${
            isFailed
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <div className="flex items-start gap-3">
            <AlertCircle
              className={`w-5 h-5 flex-shrink-0 mt-0.5 ${isFailed ? 'text-rose-600' : 'text-amber-600'}`}
            />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="font-bold">{isFailed ? 'Session Error' : 'Session Notice'}</h4>
                {diagnosticCode && (
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/80 border border-current/20">
                    {diagnosticCode}
                  </span>
                )}
              </div>
              <p className="mt-0.5 leading-relaxed">{failureBannerMsg}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
