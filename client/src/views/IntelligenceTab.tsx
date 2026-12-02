import React from 'react';
import {
  Volume2,
  AlertCircle,
  Copy,
  Edit3,
  Save,
  Check,
  Search,
  Play,
  RotateCw,
} from 'lucide-react';
import { MeetingSummary, TranscriptSegment, formatTime } from '../types/meeting';

interface IntelligenceTabProps {
  selectedMeeting: MeetingSummary | null;
  segments: TranscriptSegment[];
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
  onSaveSegment: (meetingId: string, segmentIndex: number) => void;
  copiedTranscript: boolean;
  onCopyTranscript: () => void;
  onRetryFinalization: (meetingId: string) => void;
  loading: boolean;
}

export const IntelligenceTab: React.FC<IntelligenceTabProps> = ({
  selectedMeeting,
  segments,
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
  copiedTranscript,
  onCopyTranscript,
  onRetryFinalization,
  loading,
}) => {
  if (!selectedMeeting) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center shadow-sm">
        <p className="text-sm text-slate-500">No meeting selected. Select a meeting from the Meetings tab.</p>
      </div>
    );
  }

  const summary = selectedMeeting.structuredSummary;
  const isAudioSilent = selectedMeeting.audioQualityState === 'AUDIO_SILENT';

  const filteredSegments = segments.filter((s) => {
    if (!transcriptSearch) return true;
    const q = transcriptSearch.toLowerCase();
    return s.text.toLowerCase().includes(q) || (s.speakerName && s.speakerName.toLowerCase().includes(q));
  });

  return (
    <div className="space-y-6">
      {/* Meeting Header Card */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs px-2 py-0.5 rounded font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                {selectedMeeting.platform}
              </span>
              <span className="text-xs px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800">
                {selectedMeeting.lifecycleState || selectedMeeting.status}
              </span>
              <span className="text-xs text-slate-400 font-mono">{selectedMeeting.id}</span>
            </div>
            <h2 className="text-xl font-bold text-slate-900">{selectedMeeting.meetingTitle}</h2>
            <p className="text-xs text-slate-500 font-mono mt-0.5">{selectedMeeting.meetingUrl}</p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onCopyTranscript}
              className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1.5 transition-colors"
            >
              {copiedTranscript ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedTranscript ? 'Copied' : 'Copy Transcript'}
            </button>

            {selectedMeeting.rawTranscript && (
              <button
                onClick={() => onRetryFinalization(selectedMeeting.id)}
                disabled={loading}
                className="px-3 py-1.5 rounded-lg bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-xs font-semibold text-indigo-700 flex items-center gap-1.5 transition-colors"
                title="Re-run DeepSeek grounded intelligence on transcript"
              >
                <RotateCw className="w-3.5 h-3.5" />
                Re-Summarize
              </button>
            )}
          </div>
        </div>

        {/* Subtabs Navigation */}
        <div className="flex space-x-2 pt-4">
          <button
            onClick={() => setDetailSubtab('summary')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all ${
              detailSubtab === 'summary'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-100'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Executive Summary & MoM
          </button>
          <button
            onClick={() => setDetailSubtab('transcript')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all ${
              detailSubtab === 'transcript'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-100'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Diarized Transcript ({segments.length || 0})
          </button>
          <button
            onClick={() => setDetailSubtab('recording')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all ${
              detailSubtab === 'recording'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-100'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Media Recording & Diagnostics
          </button>
        </div>
      </div>

      {/* Audio Quality Alert if silence was detected */}
      {isAudioSilent && (
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
          <div>
            <h4 className="font-bold">Audio Track Silence Warning</h4>
            <p className="mt-0.5">
              {selectedMeeting.audioQualityReason ||
                'The audio captured from this meeting was pure digital silence (RMS <= -65 dBFS). This occurs when remote audio in headless Chrome fails to output to the PulseAudio sink or when the meeting had no spoken audio.'}
            </p>
          </div>
        </div>
      )}

      {/* Subtab 1: Executive Summary */}
      {detailSubtab === 'summary' && (
        <div className="space-y-6">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider mb-2">Executive Summary</h3>
            <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-line">
              {summary?.executiveSummary || 'No summary generated yet.'}
            </p>
          </div>

          {/* Key Decisions */}
          {summary?.keyDecisions && summary.keyDecisions.length > 0 && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
              <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider mb-3">Key Decisions</h3>
              <ul className="space-y-2">
                {summary.keyDecisions.map((dec, idx) => {
                  const text = typeof dec === 'string' ? dec : dec.decision;
                  return (
                    <li key={idx} className="flex items-start gap-2 text-sm text-slate-800">
                      <span className="w-1.5 h-1.5 rounded-full bg-indigo-600 mt-2 flex-shrink-0"></span>
                      <span>{text}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Action Items */}
          {summary?.actionItems && summary.actionItems.length > 0 && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
              <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider mb-3">Action Items</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs text-slate-400 uppercase">
                      <th className="py-2 px-3">Task</th>
                      <th className="py-2 px-3">Owner</th>
                      <th className="py-2 px-3">Deadline</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {summary.actionItems.map((item, idx) => (
                      <tr key={idx}>
                        <td className="py-2.5 px-3 font-medium text-slate-900">{item.task}</td>
                        <td className="py-2.5 px-3 text-slate-600 font-semibold">{item.owner}</td>
                        <td className="py-2.5 px-3 text-slate-500 font-mono text-xs">{item.deadline || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Subtab 2: Diarized Transcript */}
      {detailSubtab === 'transcript' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">
              Diarized Segments ({filteredSegments.length})
            </h3>
            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search transcript..."
                value={transcriptSearch}
                onChange={(e) => setTranscriptSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-indigo-600"
              />
            </div>
          </div>

          <div className="space-y-3 max-h-[500px] overflow-y-auto pr-2">
            {filteredSegments.length === 0 ? (
              <p className="text-sm text-slate-400 text-center py-8">
                {selectedMeeting.rawTranscript
                  ? selectedMeeting.rawTranscript
                  : 'No transcript segments recorded.'}
              </p>
            ) : (
              filteredSegments.map((seg) => {
                const isEditing = editingSegmentIndex === seg.segmentIndex;
                const timeStr = formatTime(seg.startTimeSec ?? seg.start ?? 0);

                return (
                  <div
                    key={seg.segmentIndex}
                    className="p-3.5 rounded-xl border border-slate-100 hover:border-slate-200 bg-slate-50/50 space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-xs text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded">
                          {seg.speakerName || seg.speakerId || 'Speaker'}
                        </span>
                        <button
                          onClick={() => {
                            if (mediaRef.current) {
                              mediaRef.current.currentTime = seg.startTimeSec ?? seg.start ?? 0;
                              mediaRef.current.play();
                            }
                          }}
                          className="text-[11px] font-mono text-slate-400 hover:text-indigo-600 flex items-center gap-1"
                        >
                          <Play className="w-2.5 h-2.5" /> {timeStr}
                        </button>
                      </div>

                      <button
                        onClick={() => {
                          if (isEditing) {
                            setEditingSegmentIndex(null);
                          } else {
                            setEditingSegmentIndex(seg.segmentIndex);
                            setEditedSpeakerName(seg.speakerName || seg.speakerId);
                            setEditedSegmentText(seg.text);
                          }
                        }}
                        className="text-xs text-slate-400 hover:text-indigo-600 p-1 rounded"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {isEditing ? (
                      <div className="space-y-2 pt-1">
                        <input
                          type="text"
                          value={editedSpeakerName}
                          onChange={(e) => setEditedSpeakerName(e.target.value)}
                          placeholder="Speaker name"
                          className="w-full text-xs px-2.5 py-1.5 rounded border border-slate-300 font-semibold text-slate-800"
                        />
                        <textarea
                          rows={2}
                          value={editedSegmentText}
                          onChange={(e) => setEditedSegmentText(e.target.value)}
                          className="w-full text-xs p-2.5 rounded border border-slate-300 text-slate-800 focus:outline-none"
                        />
                        <div className="flex justify-end gap-2">
                          <button
                            onClick={() => setEditingSegmentIndex(null)}
                            className="text-xs px-2.5 py-1 rounded bg-slate-100 text-slate-600"
                          >
                            Cancel
                          </button>
                          <button
                            onClick={() => onSaveSegment(selectedMeeting.id, seg.segmentIndex)}
                            disabled={savingSegment}
                            className="text-xs px-3 py-1 rounded bg-indigo-600 text-white font-semibold flex items-center gap-1"
                          >
                            <Save className="w-3 h-3" /> Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm text-slate-800 leading-relaxed">{seg.text}</p>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Subtab 3: Media Recording & Diagnostics */}
      {detailSubtab === 'recording' && (
        <div className="space-y-6">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider mb-4">
              Synchronized Playback Player
            </h3>

            {selectedMeeting.videoUrl ? (
              <div className="space-y-4 max-w-3xl mx-auto">
                <div className="rounded-xl overflow-hidden bg-black aspect-video shadow-inner">
                  <video
                    ref={mediaRef as any}
                    controls
                    src={selectedMeeting.videoUrl}
                    className="w-full h-full"
                  />
                </div>
                {selectedMeeting.audioUrl && (
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                      <Volume2 className="w-4 h-4 text-indigo-600" />
                      <span>Dedicated Audio Track (MP3)</span>
                    </div>
                    <audio controls src={selectedMeeting.audioUrl} className="h-8 max-w-xs" />
                  </div>
                )}
              </div>
            ) : selectedMeeting.audioUrl ? (
              <div className="p-6 rounded-xl bg-slate-50 border border-slate-200 max-w-xl mx-auto text-center space-y-4">
                <Volume2 className="w-12 h-12 text-indigo-600 mx-auto" />
                <p className="text-sm font-semibold text-slate-800">Direct Audio Track Playback</p>
                <audio
                  ref={mediaRef as any}
                  controls
                  src={selectedMeeting.audioUrl}
                  className="w-full"
                />
              </div>
            ) : (
              <p className="text-sm text-slate-400 text-center py-8">
                No video or audio media file available for this meeting session.
              </p>
            )}

            {/* Speed Controls */}
            {(selectedMeeting.videoUrl || selectedMeeting.audioUrl) && (
              <div className="flex items-center justify-center gap-2 mt-4 text-xs font-semibold text-slate-600">
                <span>Speed:</span>
                {[0.75, 1, 1.25, 1.5, 2].map((speed) => (
                  <button
                    key={speed}
                    onClick={() => {
                      setPlaybackSpeed(speed);
                      if (mediaRef.current) mediaRef.current.playbackRate = speed;
                    }}
                    className={`px-2 py-1 rounded ${
                      playbackSpeed === speed ? 'bg-indigo-600 text-white' : 'bg-slate-100 hover:bg-slate-200'
                    }`}
                  >
                    {speed}x
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
