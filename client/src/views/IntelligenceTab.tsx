import React, { useEffect, useMemo, useState } from 'react';
import {
  ActionItem,
  MeetingBookmarkRecord,
  MeetingParticipant,
  MeetingSummary,
  RecordingManifest,
  SpeakerMappingRecord,
  SummaryTemplateType,
  TranscriptSegment,
} from '../types/meeting';
import { MeetingHeader, PdfExportOptions } from '../components/workspace/MeetingHeader';
import { MeetingOverviewView } from '../components/workspace/MeetingOverviewView';
import { MeetingTranscriptView } from '../components/workspace/MeetingTranscriptView';
import { MeetingRecordingWorkspace } from '../components/workspace/MeetingRecordingWorkspace';

interface IntelligenceTabProps {
  selectedMeeting: MeetingSummary | null;
  segments: TranscriptSegment[];
  participants: MeetingParticipant[];
  speakerMappings: SpeakerMappingRecord[];
  bookmarks: MeetingBookmarkRecord[];
  manifest: RecordingManifest | null;
  detailSubtab: 'summary' | 'transcript' | 'recording';
  setDetailSubtab: (subtab: 'summary' | 'transcript' | 'recording') => void;
  transcriptSearch: string;
  setTranscriptSearch: (val: string) => void;
  mediaRef: React.RefObject<HTMLVideoElement | HTMLAudioElement | null>;
  playbackSpeed: number;
  setPlaybackSpeed: (speed: number) => void;
  editingSegmentIndex: number | null;
  setEditingSegmentIndex: (index: number | null) => void;
  editedSpeakerName: string;
  setEditedSpeakerName: (val: string) => void;
  editedSegmentText: string;
  setEditedSegmentText: (val: string) => void;
  savingSegment: boolean;
  onSaveSegment: (meetingId: string, segmentIndex: number) => Promise<void>;
  onUpdateTitle: (meetingId: string, newTitle: string) => Promise<boolean>;
  onDownloadPdf: (meetingId: string, options: PdfExportOptions) => Promise<void>;
  exportingPdf: boolean;
  exportError: string | null;
  onClearExportError: () => void;
  onRetryFinalization: (meetingId: string, template: SummaryTemplateType) => Promise<void>;
  retrying: boolean;
  onUpdateActionItem: (
    meetingId: string,
    itemIndex: number,
    item: ActionItem,
    updates: Partial<ActionItem>
  ) => Promise<void>;
  onAddActionItem: (
    meetingId: string,
    newItem: { task: string; owner: string; deadline?: string; priority?: 'LOW' | 'MEDIUM' | 'HIGH' }
  ) => Promise<boolean>;
  updatingActionKey: string | null;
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
  onDeleteBookmark: (meetingId: string, bookmarkId: string) => Promise<void>;
  loading: boolean;
  loadingTranscript: boolean;
  transcriptError: string | null;
}

function normalizeWords(s: string): string[] {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
}

/**
 * Fallback parser so legacy meetings with flattened "[Speaker] ..." transcripts render cleanly
 * as speaker-badged cards even when transcriptSegments is empty.
 */
function parseFallbackTranscriptTurns(raw: string): TranscriptSegment[] {
  const split = (raw || '').trim().replace(/\s+(?=\[[^\]\n]{1,50}\]\s+)/g, '\n');
  const lines = split.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const turns: Array<{ speaker: string; text: string }> = [];

  for (const line of lines) {
    const match = line.match(/^\[([^\]]{1,50})\]\s*(.+)$/);
    if (!match) continue;
    const speaker = match[1].trim();
    const text = match[2].trim();
    const cw = normalizeWords(text);
    if (cw.length === 0) continue;

    let merged = false;
    for (let i = turns.length - 1; i >= Math.max(0, turns.length - 24); i--) {
      const prev = turns[i];
      if (prev.speaker.toLowerCase() !== speaker.toLowerCase()) continue;
      const pw = normalizeWords(prev.text);
      const isAdjacent = turns.length - i <= 6;
      if (pw.length >= cw.length && (cw.length >= 2 || isAdjacent) && cw.every((w, j) => pw[j] === w)) {
        merged = true;
        break;
      }
      let shared = 0;
      while (shared < Math.min(pw.length, cw.length) && pw[shared] === cw[shared]) shared++;
      const req = pw.length <= 2 ? 1 : Math.max(2, Math.floor(pw.length * 0.65));
      if (shared >= req && cw.length >= pw.length - 1) {
        prev.text = text;
        merged = true;
        break;
      }
    }
    if (!merged) {
      turns.push({ speaker, text });
    }
  }

  return turns.map((t, idx) => ({
    segmentIndex: idx,
    start: idx * 5,
    end: idx * 5 + 5,
    startTimeSec: idx * 5,
    endTimeSec: idx * 5 + 5,
    speakerId: t.speaker.toLowerCase().replace(/\s+/g, '_'),
    speakerName: t.speaker,
    text: t.text,
  }));
}

export const IntelligenceTab: React.FC<IntelligenceTabProps> = ({
  selectedMeeting,
  segments,
  participants,
  speakerMappings,
  bookmarks,
  manifest,
  detailSubtab,
  setDetailSubtab,
  transcriptSearch,
  setTranscriptSearch,
  mediaRef,
  playbackSpeed,
  setPlaybackSpeed,
  editingSegmentIndex,
  setEditingSegmentIndex,
  editedSpeakerName,
  setEditedSpeakerName,
  editedSegmentText,
  setEditedSegmentText,
  savingSegment,
  onSaveSegment,
  onUpdateTitle,
  onDownloadPdf,
  exportingPdf,
  exportError,
  onClearExportError,
  onRetryFinalization,
  retrying,
  onUpdateActionItem,
  onAddActionItem,
  updatingActionKey,
  onUpdateSpeaker,
  onMergeSpeakers,
  onAddBookmark,
  onDeleteBookmark,
  loading,
  loadingTranscript,
  transcriptError,
}) => {
  const [speakerFilter, setSpeakerFilter] = useState<string>('all');
  const [pendingSeekSec, setPendingSeekSec] = useState<number | null>(null);

  useEffect(() => {
    setSpeakerFilter('all');
    setPendingSeekSec(null);
  }, [selectedMeeting?.id]);

  const effectiveSegments = useMemo(() => {
    if (segments.length > 0) return segments;
    return selectedMeeting?.rawTranscript ? parseFallbackTranscriptTurns(selectedMeeting.rawTranscript) : [];
  }, [segments, selectedMeeting?.rawTranscript]);

  const effectiveParticipants = useMemo(() => {
    if (participants.length > 0) return participants;
    return selectedMeeting?.participants || [];
  }, [participants, selectedMeeting?.participants]);

  const effectiveMappings = useMemo(() => {
    if (speakerMappings.length > 0) return speakerMappings;
    return selectedMeeting?.speakerMappings || [];
  }, [speakerMappings, selectedMeeting?.speakerMappings]);

  const effectiveBookmarks = useMemo(() => {
    if (bookmarks.length > 0) return bookmarks;
    return selectedMeeting?.bookmarks || [];
  }, [bookmarks, selectedMeeting?.bookmarks]);

  if (!selectedMeeting) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center shadow-sm">
        <p className="text-sm text-slate-500">
          {loading
            ? 'Loading meeting intelligence...'
            : 'No meeting selected. Select a meeting from the Meetings tab.'}
        </p>
      </div>
    );
  }

  const handleSeekToTimestamp = (seconds: number) => {
    setPendingSeekSec(seconds);
    setDetailSubtab('recording');
  };

  const handleJumpToSpeaker = (speakerNameOrId: string) => {
    setSpeakerFilter(speakerNameOrId);
    setDetailSubtab('transcript');
  };

  return (
    <div className="space-y-6">
      <MeetingHeader
        selectedMeeting={selectedMeeting}
        segments={effectiveSegments}
        participants={effectiveParticipants}
        manifest={manifest}
        detailSubtab={detailSubtab}
        setDetailSubtab={setDetailSubtab}
        onUpdateTitle={onUpdateTitle}
        onDownloadPdf={onDownloadPdf}
        exportingPdf={exportingPdf}
        exportError={exportError}
        onClearExportError={onClearExportError}
        onRetryFinalization={onRetryFinalization}
        retrying={retrying}
      />

      {detailSubtab === 'summary' && (
        <MeetingOverviewView
          selectedMeeting={selectedMeeting}
          speakerMappings={effectiveMappings}
          onSeekToTimestamp={handleSeekToTimestamp}
          onJumpToSpeaker={handleJumpToSpeaker}
          onUpdateActionItem={onUpdateActionItem}
          onAddActionItem={onAddActionItem}
          updatingActionKey={updatingActionKey}
        />
      )}

      {detailSubtab === 'transcript' && (
        <MeetingTranscriptView
          selectedMeeting={selectedMeeting}
          segments={effectiveSegments}
          participants={effectiveParticipants}
          speakerMappings={effectiveMappings}
          bookmarks={effectiveBookmarks}
          transcriptSearch={transcriptSearch}
          setTranscriptSearch={setTranscriptSearch}
          speakerFilter={speakerFilter}
          setSpeakerFilter={setSpeakerFilter}
          editingSegmentIndex={editingSegmentIndex}
          setEditingSegmentIndex={setEditingSegmentIndex}
          editedSpeakerName={editedSpeakerName}
          setEditedSpeakerName={setEditedSpeakerName}
          editedSegmentText={editedSegmentText}
          setEditedSegmentText={setEditedSegmentText}
          savingSegment={savingSegment}
          onSaveSegment={onSaveSegment}
          onUpdateSpeaker={onUpdateSpeaker}
          onMergeSpeakers={onMergeSpeakers}
          onAddBookmark={onAddBookmark}
          onSeekToTimestamp={handleSeekToTimestamp}
          loadingTranscript={loadingTranscript}
          transcriptError={transcriptError}
        />
      )}

      {detailSubtab === 'recording' && (
        <MeetingRecordingWorkspace
          selectedMeeting={selectedMeeting}
          segments={effectiveSegments}
          speakerMappings={effectiveMappings}
          manifest={manifest}
          bookmarks={effectiveBookmarks}
          mediaRef={mediaRef}
          playbackSpeed={playbackSpeed}
          setPlaybackSpeed={setPlaybackSpeed}
          pendingSeekSec={pendingSeekSec}
          onConsumePendingSeek={() => setPendingSeekSec(null)}
          onAddBookmark={onAddBookmark}
          onDeleteBookmark={onDeleteBookmark}
        />
      )}
    </div>
  );
};
