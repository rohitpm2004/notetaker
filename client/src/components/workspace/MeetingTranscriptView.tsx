import React, { useMemo, useRef, useState, useEffect } from 'react';
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  GitMerge,
  Loader2,
  Pause,
  Play,
  Save,
  Search,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import {
  formatDurationLabel,
  formatTime,
  MeetingBookmarkRecord,
  MeetingParticipant,
  MeetingSummary,
  SpeakerIdentityState,
  SpeakerMappingRecord,
  TranscriptSegment,
} from '../../types/meeting';
import {
  getSpeakerColor,
  getSpeakerInitials,
  resolveCanonicalSpeaker,
} from './MeetingOverviewView';

interface MeetingTranscriptViewProps {
  selectedMeeting: MeetingSummary;
  segments: TranscriptSegment[];
  participants: MeetingParticipant[];
  speakerMappings: SpeakerMappingRecord[];
  bookmarks: MeetingBookmarkRecord[];
  transcriptSearch: string;
  setTranscriptSearch: (val: string) => void;
  speakerFilter: string;
  setSpeakerFilter: (val: string) => void;
  editingSegmentIndex: number | null;
  setEditingSegmentIndex: (index: number | null) => void;
  editedSpeakerName: string;
  setEditedSpeakerName: (val: string) => void;
  editedSegmentText: string;
  setEditedSegmentText: (val: string) => void;
  savingSegment: boolean;
  onSaveSegment: (meetingId: string, segmentIndex: number) => Promise<void>;
  onUpdateSpeaker: (
    meetingId: string,
    speakerId: string,
    payload: { canonicalName: string; participantId?: string }
  ) => Promise<boolean>;
  onMergeSpeakers: (
    meetingId: string,
    sourceSpeakerId: string,
    targetSpeakerId: string
  ) => Promise<boolean>;
  onAddBookmark: (
    meetingId: string,
    timestampSec: number,
    label: string,
    segmentIndex?: number
  ) => Promise<boolean>;
  onSeekToTimestamp: (seconds: number) => void;
  loadingTranscript?: boolean;
  transcriptError?: string | null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim();
  if (!trimmed) return <>{text}</>;
  const regex = new RegExp(`(${escapeRegExp(trimmed)})`, 'gi');
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === trimmed.toLowerCase() ? (
          <mark key={i} className="bg-amber-200/80 text-slate-900 rounded px-0.5">
            {part}
          </mark>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        )
      )}
    </>
  );
}

function getIdentityBadgeStyle(state: SpeakerIdentityState): string {
  switch (state) {
    case 'IDENTIFIED':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'SUGGESTED':
      return 'bg-sky-50 text-sky-700 border-sky-200';
    case 'UNVERIFIED':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    default:
      return 'bg-slate-100 text-slate-600 border-slate-200';
  }
}

interface CanonicalSpeakerSummary {
  speakerId: string;
  canonicalName: string;
  identityState: SpeakerIdentityState;
  participantId?: string;
  utterances: number;
  durationSec: number;
}

export const MeetingTranscriptView: React.FC<MeetingTranscriptViewProps> = ({
  selectedMeeting,
  segments,
  participants,
  speakerMappings,
  bookmarks,
  transcriptSearch,
  setTranscriptSearch,
  speakerFilter,
  setSpeakerFilter,
  editingSegmentIndex,
  setEditingSegmentIndex,
  editedSpeakerName,
  setEditedSpeakerName,
  editedSegmentText,
  setEditedSegmentText,
  savingSegment,
  onSaveSegment,
  onUpdateSpeaker,
  onMergeSpeakers,
  onAddBookmark,
  onSeekToTimestamp,
  loadingTranscript = false,
  transcriptError = null,
}) => {
  const [showSpeakerPanel, setShowSpeakerPanel] = useState(false);
  const [copiedTxt, setCopiedTxt] = useState(false);

  // Speaker edit & merge UI state
  const [speakerDrafts, setSpeakerDrafts] = useState<Record<string, { name: string; participantId: string }>>({});
  const [savingSpeakerId, setSavingSpeakerId] = useState<string | null>(null);
  const [mergeSourceId, setMergeSourceId] = useState<string | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState<string>('');
  const [mergingSpeakers, setMergingSpeakers] = useState(false);

  // Bookmark inline draft state
  const [bookmarkingSegIdx, setBookmarkingSegIdx] = useState<number | null>(null);
  const [bookmarkLabel, setBookmarkLabel] = useState('');
  const [savingBookmark, setSavingBookmark] = useState(false);

  // Compact synced audio strip state
  const stripAudioRef = useRef<HTMLAudioElement | null>(null);
  const [stripPlaying, setStripPlaying] = useState(false);
  const [stripCurrentTime, setStripCurrentTime] = useState(0);
  const [stripDuration, setStripDuration] = useState(0);

  const mediaSrc = selectedMeeting.audioUrl || selectedMeeting.videoUrl || '';

  useEffect(() => {
    setStripPlaying(false);
    setStripCurrentTime(0);
    setStripDuration(0);
    setSpeakerDrafts({});
    setMergeSourceId(null);
    setMergeTargetId('');
    setBookmarkingSegIdx(null);
    setBookmarkLabel('');
  }, [selectedMeeting.id]);

  // Build canonical speaker list from segments + speakerMappings
  const speakerSummaries = useMemo<CanonicalSpeakerSummary[]>(() => {
    const map = new Map<string, CanonicalSpeakerSummary>();

    for (const m of speakerMappings) {
      map.set(m.speakerId, {
        speakerId: m.speakerId,
        canonicalName: m.canonicalName || m.speakerId,
        identityState: m.identityState || 'UNVERIFIED',
        participantId: m.participantId,
        utterances: 0,
        durationSec: 0,
      });
    }

    for (const seg of segments) {
      const key = seg.speakerId || seg.speakerName || 'speaker';
      const resolved = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
      const start = seg.startTimeSec ?? seg.start ?? 0;
      const end = seg.endTimeSec ?? seg.end ?? start;
      const dur = Math.max(0, end - start);

      const existing = map.get(key);
      if (existing) {
        existing.utterances += 1;
        existing.durationSec += dur;
      } else {
        const isGeneric = /^(speaker\s*\d+|unknown|participant)$/i.test(resolved.trim());
        map.set(key, {
          speakerId: key,
          canonicalName: resolved,
          identityState: isGeneric ? 'UNKNOWN' : 'UNVERIFIED',
          utterances: 1,
          durationSec: dur,
        });
      }
    }

    return Array.from(map.values());
  }, [segments, speakerMappings]);

  const filteredSegments = useMemo(() => {
    const q = transcriptSearch.trim().toLowerCase();
    const spkFilter = speakerFilter.trim().toLowerCase();

    return segments.filter((seg) => {
      const canonical = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
      if (spkFilter && spkFilter !== 'all') {
        const matchId = (seg.speakerId || '').toLowerCase() === spkFilter;
        const matchName = canonical.toLowerCase() === spkFilter;
        if (!matchId && !matchName) return false;
      }
      if (!q) return true;
      return (
        seg.text.toLowerCase().includes(q) ||
        canonical.toLowerCase().includes(q) ||
        (seg.speakerId && seg.speakerId.toLowerCase().includes(q))
      );
    });
  }, [segments, speakerMappings, transcriptSearch, speakerFilter]);

  const humanParticipants = useMemo(
    () => participants.filter((p) => !p.isBot),
    [participants]
  );

  const bookmarkedSegSet = useMemo(() => {
    const set = new Set<number>();
    for (const b of bookmarks) {
      if (typeof b.segmentIndex === 'number') set.add(b.segmentIndex);
    }
    return set;
  }, [bookmarks]);

  const handleCopyTranscript = async () => {
    const text =
      segments.length > 0
        ? segments
            .map((seg) => {
              const ts = formatTime(seg.startTimeSec ?? seg.start ?? 0);
              const speaker = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
              return `[${ts}] ${speaker}: ${seg.text}`;
            })
            .join('\n')
        : selectedMeeting.rawTranscript || '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    setCopiedTxt(true);
    setTimeout(() => setCopiedTxt(false), 2000);
  };

  const handleDownloadTxt = () => {
    const text =
      segments.length > 0
        ? segments
            .map((seg) => {
              const ts = formatTime(seg.startTimeSec ?? seg.start ?? 0);
              const speaker = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
              return `[${ts}] ${speaker}: ${seg.text}`;
            })
            .join('\n')
        : selectedMeeting.rawTranscript || '';
    if (!text) return;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (selectedMeeting.meetingTitle || selectedMeeting.id)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    a.href = url;
    a.download = `${slug || 'transcript'}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const toggleStripPlayback = () => {
    const el = stripAudioRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const seekStrip = (seconds: number) => {
    const el = stripAudioRef.current;
    if (el) {
      el.currentTime = seconds;
      el.play().catch(() => {});
      setStripCurrentTime(seconds);
    } else {
      onSeekToTimestamp(seconds);
    }
  };

  const handleSaveSpeakerDraft = async (speaker: CanonicalSpeakerSummary) => {
    const draft = speakerDrafts[speaker.speakerId];
    const nextName = (draft?.name ?? speaker.canonicalName).trim();
    if (!nextName) return;
    setSavingSpeakerId(speaker.speakerId);
    await onUpdateSpeaker(selectedMeeting.id, speaker.speakerId, {
      canonicalName: nextName,
      participantId: draft?.participantId || speaker.participantId || undefined,
    });
    setSavingSpeakerId(null);
  };

  const handleConfirmMerge = async (sourceId: string) => {
    if (!mergeTargetId || mergeTargetId === sourceId) return;
    setMergingSpeakers(true);
    const ok = await onMergeSpeakers(selectedMeeting.id, sourceId, mergeTargetId);
    setMergingSpeakers(false);
    if (ok) {
      setMergeSourceId(null);
      setMergeTargetId('');
    }
  };

  const handleSaveBookmark = async (seg: TranscriptSegment) => {
    const ts = seg.startTimeSec ?? seg.start ?? 0;
    const label = bookmarkLabel.trim() || `Moment at ${formatTime(ts)}`;
    setSavingBookmark(true);
    const ok = await onAddBookmark(selectedMeeting.id, ts, label, seg.segmentIndex);
    setSavingBookmark(false);
    if (ok) {
      setBookmarkingSegIdx(null);
      setBookmarkLabel('');
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Search Input */}
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Search transcript text or speakers..."
              value={transcriptSearch}
              onChange={(e) => setTranscriptSearch(e.target.value)}
              aria-label="Search transcript"
              className="w-full pl-9 pr-8 py-2 rounded-xl border border-slate-300 text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
            />
            {transcriptSearch && (
              <button
                type="button"
                onClick={() => setTranscriptSearch('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Right Toolbar Actions */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowSpeakerPanel((v) => !v)}
              aria-expanded={showSpeakerPanel}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold transition-colors ${
                showSpeakerPanel
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Speaker Management ({speakerSummaries.length})</span>
              {showSpeakerPanel ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              onClick={handleCopyTranscript}
              disabled={segments.length === 0 && !selectedMeeting.rawTranscript}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-40"
            >
              {copiedTxt ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedTxt ? 'Copied' : 'Copy'}</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadTxt}
              disabled={segments.length === 0 && !selectedMeeting.rawTranscript}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .txt</span>
            </button>
          </div>
        </div>

        {/* Speaker Filter Pills */}
        {speakerSummaries.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => setSpeakerFilter('all')}
              className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors ${
                speakerFilter === 'all' || !speakerFilter
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              All Speakers ({segments.length})
            </button>
            {speakerSummaries.map((sp) => {
              const color = getSpeakerColor(sp.speakerId);
              const isSelected =
                speakerFilter.toLowerCase() === sp.speakerId.toLowerCase() ||
                speakerFilter.toLowerCase() === sp.canonicalName.toLowerCase();
              return (
                <button
                  key={sp.speakerId}
                  type="button"
                  onClick={() => setSpeakerFilter(isSelected ? 'all' : sp.speakerId)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors ${
                    isSelected
                      ? `${color.badgeBg} ${color.badgeText} ${color.border}`
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <span className={`w-2 h-2 rounded-full ${color.avatarBg} border ${color.border}`} />
                  <span>{sp.canonicalName}</span>
                  <span className="text-[10px] opacity-70">({sp.utterances})</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Expandable Speaker Management Panel */}
        {showSpeakerPanel && (
          <div className="pt-4 border-t border-slate-100 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                  Speaker Identity & Diarization Mapping
                </h4>
                <p className="text-[11px] text-slate-500">
                  Assign unidentified speakers to participants, rename labels, or merge duplicate speaker clusters.
                </p>
              </div>
            </div>

            {speakerSummaries.length === 0 ? (
              <p className="text-xs text-slate-400 py-3">No speakers detected in this transcript yet.</p>
            ) : (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                {speakerSummaries.map((sp) => {
                  const color = getSpeakerColor(sp.speakerId);
                  const draft = speakerDrafts[sp.speakerId] ?? {
                    name: sp.canonicalName,
                    participantId: sp.participantId || '',
                  };
                  const isSaving = savingSpeakerId === sp.speakerId;
                  const isMergingThis = mergeSourceId === sp.speakerId;
                  const mergeCandidates = speakerSummaries.filter((other) => other.speakerId !== sp.speakerId);

                  return (
                    <div key={sp.speakerId} className="p-3.5 bg-slate-50/40 space-y-2.5">
                      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className={`w-8 h-8 rounded-full ${color.avatarBg} ${color.avatarText} text-xs font-bold flex items-center justify-center flex-shrink-0`}
                          >
                            {getSpeakerInitials(sp.canonicalName)}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-bold text-slate-900">{sp.canonicalName}</span>
                              <span
                                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${getIdentityBadgeStyle(
                                  sp.identityState
                                )}`}
                              >
                                {sp.identityState}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500">
                              <span className="font-mono">{sp.speakerId}</span> • {sp.utterances} utterances
                              {sp.durationSec > 0 ? ` • ${formatDurationLabel(sp.durationSec)}` : ''}
                            </div>
                          </div>
                        </div>

                        {/* Controls */}
                        <div className="flex flex-wrap items-center gap-2">
                          {humanParticipants.length > 0 && (
                            <select
                              value={draft.participantId}
                              onChange={(e) => {
                                const pid = e.target.value;
                                const p = humanParticipants.find((hp) => hp.id === pid);
                                setSpeakerDrafts((prev) => ({
                                  ...prev,
                                  [sp.speakerId]: {
                                    participantId: pid,
                                    name: p ? p.displayName : draft.name,
                                  },
                                }));
                              }}
                              aria-label={`Assign participant for ${sp.canonicalName}`}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-700"
                            >
                              <option value="">Assign participant...</option>
                              {humanParticipants.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.displayName}
                                </option>
                              ))}
                            </select>
                          )}

                          <input
                            type="text"
                            value={draft.name}
                            onChange={(e) =>
                              setSpeakerDrafts((prev) => ({
                                ...prev,
                                [sp.speakerId]: { ...draft, name: e.target.value },
                              }))
                            }
                            placeholder="Canonical speaker name"
                            aria-label={`Rename ${sp.canonicalName}`}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800 w-44 focus:outline-none focus:border-indigo-600"
                          />

                          <button
                            type="button"
                            disabled={isSaving || !draft.name.trim()}
                            onClick={() => handleSaveSpeakerDraft(sp)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50"
                          >
                            {isSaving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                            <span>Apply</span>
                          </button>

                          {mergeCandidates.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                if (isMergingThis) {
                                  setMergeSourceId(null);
                                  setMergeTargetId('');
                                } else {
                                  setMergeSourceId(sp.speakerId);
                                  setMergeTargetId(mergeCandidates[0].speakerId);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
                            >
                              <GitMerge className="w-3 h-3" />
                              <span>Merge</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Inline Merge Confirmation */}
                      {isMergingThis && (
                        <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2 text-amber-900">
                            <span>
                              Merge <strong>{sp.canonicalName}</strong> ({sp.utterances} segments) into:
                            </span>
                            <select
                              value={mergeTargetId}
                              onChange={(e) => setMergeTargetId(e.target.value)}
                              className="px-2 py-1 rounded border border-amber-300 bg-white text-slate-800 font-semibold"
                            >
                              {mergeCandidates.map((c) => (
                                <option key={c.speakerId} value={c.speakerId}>
                                  {c.canonicalName} ({c.speakerId})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setMergeSourceId(null)}
                              disabled={mergingSpeakers}
                              className="px-2.5 py-1 rounded border border-amber-300 bg-white text-slate-700 font-medium"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={mergingSpeakers || !mergeTargetId}
                              onClick={() => handleConfirmMerge(sp.speakerId)}
                              className="px-3 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold disabled:opacity-50"
                            >
                              {mergingSpeakers ? 'Merging...' : 'Confirm Merge'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Compact Synced Audio / Jump Strip */}
      {mediaSrc && (
        <div className="bg-slate-900 text-white rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3 shadow-sm">
          <audio
            ref={stripAudioRef}
            src={mediaSrc}
            preload="metadata"
            onPlay={() => setStripPlaying(true)}
            onPause={() => setStripPlaying(false)}
            onEnded={() => setStripPlaying(false)}
            onTimeUpdate={(e) => setStripCurrentTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => setStripDuration(e.currentTarget.duration || 0)}
          />
          <button
            type="button"
            onClick={toggleStripPlayback}
            aria-label={stripPlaying ? 'Pause audio' : 'Play audio'}
            className="w-8 h-8 rounded-full bg-indigo-600 hover:bg-indigo-500 flex items-center justify-center flex-shrink-0 transition-colors"
          >
            {stripPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
          </button>

          <div className="flex items-center gap-2 text-xs text-slate-300 flex-shrink-0">
            <Volume2 className="w-3.5 h-3.5 text-indigo-400" />
            <span className="font-mono">{formatTime(stripCurrentTime)}</span>
          </div>

          <input
            type="range"
            min={0}
            max={stripDuration || 100}
            step={0.5}
            value={Math.min(stripCurrentTime, stripDuration || 100)}
            onChange={(e) => {
              const t = Number(e.target.value);
              if (stripAudioRef.current) stripAudioRef.current.currentTime = t;
              setStripCurrentTime(t);
            }}
            aria-label="Transcript audio scrubber"
            className="flex-1 min-w-[120px] accent-indigo-500 cursor-pointer"
          />

          <span className="text-xs font-mono text-slate-400 flex-shrink-0">
            {stripDuration > 0 ? formatTime(stripDuration) : '--:--'}
          </span>

          <button
            type="button"
            onClick={() => {
              if (stripAudioRef.current) stripAudioRef.current.pause();
              onSeekToTimestamp(stripCurrentTime);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200 transition-colors"
          >
            <ExternalLink className="w-3 h-3" />
            <span>Open in Recording</span>
          </button>
        </div>
      )}

      {/* Transcript Stream */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-6">
        {loadingTranscript ? (
          <div className="py-12 flex flex-col items-center gap-2 text-slate-500 text-xs">
            <Loader2 className="w-6 h-6 animate-spin text-indigo-600" />
            <span>Loading diarized transcript...</span>
          </div>
        ) : transcriptError ? (
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">
            Failed to load transcript: {transcriptError}
          </div>
        ) : filteredSegments.length === 0 ? (
          segments.length === 0 && selectedMeeting.rawTranscript ? (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">
              {selectedMeeting.rawTranscript}
            </div>
          ) : (
            <div className="py-12 text-center text-slate-400 text-sm">
              {transcriptSearch || speakerFilter !== 'all'
                ? 'No transcript segments match your search or speaker filter.'
                : 'No transcript segments recorded for this meeting.'}
            </div>
          )
        ) : (
          <div className="space-y-3">
            {filteredSegments.map((seg) => {
              const isEditing = editingSegmentIndex === seg.segmentIndex;
              const startSec = seg.startTimeSec ?? seg.start ?? 0;
              const endSec = seg.endTimeSec ?? seg.end ?? startSec + 5;
              const timeStr = formatTime(startSec);
              const canonicalSpeaker = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
              const color = getSpeakerColor(seg.speakerId || canonicalSpeaker);
              const isActive =
                (stripPlaying || stripCurrentTime > 0) &&
                stripCurrentTime >= startSec &&
                stripCurrentTime < Math.max(endSec, startSec + 0.5);
              const isBookmarked = bookmarkedSegSet.has(seg.segmentIndex);

              return (
                <div
                  key={seg.segmentIndex}
                  className={`p-3.5 sm:p-4 rounded-xl border transition-colors space-y-2 ${
                    isActive
                      ? 'bg-indigo-50/70 border-indigo-300 ring-1 ring-indigo-200'
                      : 'bg-slate-50/40 border-slate-200/80 hover:border-slate-300'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-7 h-7 rounded-full ${color.avatarBg} ${color.avatarText} text-[11px] font-bold flex items-center justify-center flex-shrink-0`}
                      >
                        {getSpeakerInitials(canonicalSpeaker)}
                      </span>
                      <span className="font-bold text-xs text-slate-900 truncate">{canonicalSpeaker}</span>
                      <button
                        type="button"
                        onClick={() => seekStrip(startSec)}
                        title={mediaSrc ? `Play from ${timeStr}` : `Jump to ${timeStr}`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 text-[11px] font-mono text-slate-600 hover:text-indigo-700 hover:border-indigo-200 transition-colors"
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>{timeStr}</span>
                      </button>
                      {mediaSrc && (
                        <button
                          type="button"
                          onClick={() => {
                            if (stripAudioRef.current) stripAudioRef.current.pause();
                            onSeekToTimestamp(startSec);
                          }}
                          title="Open this moment in Recording workspace"
                          aria-label={`Open ${timeStr} in recording`}
                          className="text-[11px] text-slate-400 hover:text-indigo-600 p-1 rounded"
                        >
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          if (bookmarkingSegIdx === seg.segmentIndex) {
                            setBookmarkingSegIdx(null);
                          } else {
                            setBookmarkingSegIdx(seg.segmentIndex);
                            setBookmarkLabel(`Key moment (${timeStr})`);
                          }
                        }}
                        title="Bookmark this moment"
                        aria-label="Bookmark segment"
                        className={`p-1.5 rounded-lg transition-colors ${
                          isBookmarked
                            ? 'text-amber-600 bg-amber-50'
                            : 'text-slate-400 hover:text-amber-600 hover:bg-amber-50'
                        }`}
                      >
                        <Bookmark className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          if (isEditing) {
                            setEditingSegmentIndex(null);
                          } else {
                            setEditingSegmentIndex(seg.segmentIndex);
                            setEditedSpeakerName(canonicalSpeaker);
                            setEditedSegmentText(seg.text);
                          }
                        }}
                        title="Edit segment"
                        aria-label="Edit transcript segment"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 transition-colors"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Inline Bookmark Form */}
                  {bookmarkingSegIdx === seg.segmentIndex && (
                    <div className="flex flex-wrap items-center gap-2 p-2.5 rounded-lg bg-amber-50/70 border border-amber-200">
                      <input
                        type="text"
                        value={bookmarkLabel}
                        onChange={(e) => setBookmarkLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleSaveBookmark(seg);
                          if (e.key === 'Escape') setBookmarkingSegIdx(null);
                        }}
                        placeholder="Bookmark label..."
                        className="flex-1 min-w-[160px] px-2.5 py-1 rounded border border-amber-300 bg-white text-xs text-slate-800 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={savingBookmark}
                        onClick={() => handleSaveBookmark(seg)}
                        className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold disabled:opacity-50"
                      >
                        {savingBookmark ? 'Saving...' : 'Save Bookmark'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setBookmarkingSegIdx(null)}
                        className="px-2 py-1 rounded text-xs text-slate-600 hover:bg-white"
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  {/* Segment Body or Inline Editor */}
                  {isEditing ? (
                    <div className="space-y-2 pt-1">
                      <input
                        type="text"
                        value={editedSpeakerName}
                        onChange={(e) => setEditedSpeakerName(e.target.value)}
                        placeholder="Speaker name"
                        className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-300 font-semibold text-slate-800 bg-white focus:outline-none focus:border-indigo-600"
                      />
                      <textarea
                        rows={2}
                        value={editedSegmentText}
                        onChange={(e) => setEditedSegmentText(e.target.value)}
                        className="w-full text-xs sm:text-sm p-2.5 rounded-lg border border-slate-300 text-slate-800 bg-white focus:outline-none focus:border-indigo-600"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingSegmentIndex(null)}
                          className="text-xs px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-slate-600 font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => onSaveSegment(selectedMeeting.id, seg.segmentIndex)}
                          disabled={savingSegment}
                          className="text-xs px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          {savingSegment ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                          <span>Save</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-sm text-slate-800 leading-relaxed pl-9">
                      <HighlightedText text={seg.text} query={transcriptSearch} />
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
