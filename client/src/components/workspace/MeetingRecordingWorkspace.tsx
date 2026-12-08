import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Search,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  formatTime,
  MeetingBookmarkRecord,
  MeetingSummary,
  RecordingManifest,
  SpeakerMappingRecord,
  TranscriptSegment,
} from '../../types/meeting';
import {
  getSpeakerColor,
  getSpeakerInitials,
  resolveCanonicalSpeaker,
} from './MeetingOverviewView';

interface MeetingRecordingWorkspaceProps {
  selectedMeeting: MeetingSummary;
  segments: TranscriptSegment[];
  speakerMappings: SpeakerMappingRecord[];
  manifest: RecordingManifest | null;
  bookmarks: MeetingBookmarkRecord[];
  mediaRef: React.RefObject<HTMLVideoElement | HTMLAudioElement | null>;
  playbackSpeed: number;
  setPlaybackSpeed: (speed: number) => void;
  pendingSeekSec: number | null;
  onConsumePendingSeek: () => void;
  onAddBookmark: (
    meetingId: string,
    timestampSec: number,
    label: string,
    segmentIndex?: number
  ) => Promise<boolean>;
  onDeleteBookmark: (meetingId: string, bookmarkId: string) => Promise<void>;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

export const MeetingRecordingWorkspace: React.FC<MeetingRecordingWorkspaceProps> = ({
  selectedMeeting,
  segments,
  speakerMappings,
  manifest,
  bookmarks,
  mediaRef,
  playbackSpeed,
  setPlaybackSpeed,
  pendingSeekSec,
  onConsumePendingSeek,
  onAddBookmark,
  onDeleteBookmark,
}) => {
  const hasVideo = Boolean(selectedMeeting.videoUrl);
  const hasAudio = Boolean(selectedMeeting.audioUrl);

  const [trackMode, setTrackMode] = useState<'video' | 'audio'>(hasVideo ? 'video' : 'audio');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(selectedMeeting.durationSeconds || manifest?.durationSeconds || 0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);

  const [followPlayback, setFollowPlayback] = useState(true);
  const [panelSearch, setPanelSearch] = useState('');
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  // Bookmark creation inline state
  const [addingBookmark, setAddingBookmark] = useState(false);
  const [bookmarkLabel, setBookmarkLabel] = useState('');
  const [savingBookmark, setSavingBookmark] = useState(false);

  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const activeSegNodeRef = useRef<HTMLButtonElement | null>(null);

  // Keep trackMode aligned if meeting changes
  useEffect(() => {
    setTrackMode(selectedMeeting.videoUrl ? 'video' : 'audio');
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(selectedMeeting.durationSeconds || manifest?.durationSeconds || 0);
  }, [selectedMeeting.id, selectedMeeting.videoUrl, selectedMeeting.durationSeconds, manifest?.durationSeconds]);

  // Apply playback speed & volume whenever element mounts or changes
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.playbackRate = playbackSpeed;
    el.muted = muted;
    el.volume = volume;
  }, [mediaRef, playbackSpeed, muted, volume, trackMode, selectedMeeting.id]);

  // Handle pending seek when user jumped from Overview / Transcript
  useEffect(() => {
    if (pendingSeekSec === null) return;
    const el = mediaRef.current;
    if (!el) return;

    const applySeek = () => {
      el.currentTime = Math.max(0, pendingSeekSec);
      el.playbackRate = playbackSpeed;
      setCurrentTime(Math.max(0, pendingSeekSec));
      el.play().catch(() => {});
      onConsumePendingSeek();
    };

    if (el.readyState >= 1) {
      applySeek();
    } else {
      const onLoaded = () => {
        el.removeEventListener('loadedmetadata', onLoaded);
        applySeek();
      };
      el.addEventListener('loadedmetadata', onLoaded);
      return () => el.removeEventListener('loadedmetadata', onLoaded);
    }
  }, [pendingSeekSec, mediaRef, playbackSpeed, onConsumePendingSeek]);

  const activeSegmentIndex = useMemo(() => {
    if (segments.length === 0) return -1;
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const start = s.startTimeSec ?? s.start ?? 0;
      const nextStart = segments[i + 1] ? segments[i + 1].startTimeSec ?? segments[i + 1].start ?? start + 5 : Infinity;
      const end = s.endTimeSec ?? s.end ?? nextStart;
      if (currentTime >= start && currentTime < Math.max(end, start + 0.5)) {
        return s.segmentIndex;
      }
    }
    return -1;
  }, [segments, currentTime]);

  // Smoothly scroll active transcript item into view if Follow Playback is enabled
  useEffect(() => {
    if (!followPlayback || activeSegmentIndex < 0) return;
    const container = transcriptContainerRef.current;
    const node = activeSegNodeRef.current;
    if (!container || !node) return;
    const nodeTop = node.offsetTop - container.offsetTop;
    const nodeBottom = nodeTop + node.offsetHeight;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    if (nodeTop < viewTop + 16 || nodeBottom > viewBottom - 16) {
      container.scrollTo({ top: Math.max(0, nodeTop - 32), behavior: 'smooth' });
    }
  }, [activeSegmentIndex, followPlayback]);

  const seekTo = (sec: number, autoPlay = true) => {
    const el = mediaRef.current;
    const target = Math.max(0, duration > 0 ? Math.min(sec, duration) : sec);
    if (el) {
      el.currentTime = target;
      el.playbackRate = playbackSpeed;
      setCurrentTime(target);
      if (autoPlay && el.paused) {
        el.play().catch(() => {});
      }
    }
  };

  const togglePlay = () => {
    const el = mediaRef.current;
    if (!el) return;
    if (el.paused) {
      el.playbackRate = playbackSpeed;
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const toggleFullscreen = () => {
    const frame = playerFrameRef.current;
    if (!frame) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      frame.requestFullscreen?.().catch(() => {});
    }
  };

  const handleSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
    if (mediaRef.current) {
      mediaRef.current.playbackRate = speed;
    }
  };

  const handleSwitchTrackMode = (mode: 'video' | 'audio') => {
    if (mode === trackMode) return;
    const resumeAt = mediaRef.current?.currentTime ?? currentTime;
    const wasPlaying = mediaRef.current ? !mediaRef.current.paused : false;
    if (mediaRef.current) {
      mediaRef.current.pause();
    }
    setTrackMode(mode);
    requestAnimationFrame(() => {
      const nextEl = mediaRef.current;
      if (!nextEl) return;
      const restore = () => {
        nextEl.currentTime = resumeAt;
        nextEl.playbackRate = playbackSpeed;
        if (wasPlaying) nextEl.play().catch(() => {});
      };
      if (nextEl.readyState >= 1) restore();
      else {
        const handler = () => {
          nextEl.removeEventListener('loadedmetadata', handler);
          restore();
        };
        nextEl.addEventListener('loadedmetadata', handler);
      }
    });
  };

  const handleCreateBookmark = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = bookmarkLabel.trim() || `Moment at ${formatTime(currentTime)}`;
    setSavingBookmark(true);
    const ok = await onAddBookmark(
      selectedMeeting.id,
      Math.round(currentTime * 10) / 10,
      label,
      activeSegmentIndex >= 0 ? activeSegmentIndex : undefined
    );
    setSavingBookmark(false);
    if (ok) {
      setBookmarkLabel('');
      setAddingBookmark(false);
    }
  };

  const activeMediaSrc =
    trackMode === 'video' && selectedMeeting.videoUrl
      ? selectedMeeting.videoUrl
      : selectedMeeting.audioUrl || selectedMeeting.videoUrl || '';

  const filteredSegments = useMemo(() => {
    const q = panelSearch.trim().toLowerCase();
    if (!q) return segments;
    return segments.filter((seg) => {
      const speaker = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
      return seg.text.toLowerCase().includes(q) || speaker.toLowerCase().includes(q);
    });
  }, [segments, speakerMappings, panelSearch]);

  const showVideoPlayer = trackMode === 'video' && hasVideo;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left / Main Media & Bookmarks Panel */}
        <div className="lg:col-span-7 space-y-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
            {/* Top Track Switch + Download Link */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4 text-indigo-600" />
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                  Meeting Recording
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {hasVideo && hasAudio && (
                  <div className="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-50 text-xs">
                    <button
                      type="button"
                      onClick={() => handleSwitchTrackMode('video')}
                      className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                        trackMode === 'video'
                          ? 'bg-white text-indigo-700 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Use Video Track
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSwitchTrackMode('audio')}
                      className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                        trackMode === 'audio'
                          ? 'bg-white text-indigo-700 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Play Audio-Only MP3
                    </button>
                  </div>
                )}

                {activeMediaSrc && (
                  <a
                    href={activeMediaSrc}
                    download
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download</span>
                  </a>
                )}
              </div>
            </div>

            {/* Media Surface */}
            {!hasVideo && !hasAudio ? (
              <div className="py-16 text-center rounded-xl bg-slate-50 border border-dashed border-slate-200 space-y-2">
                <Film className="w-10 h-10 text-slate-300 mx-auto" />
                <p className="text-sm font-semibold text-slate-700">No recording available</p>
                <p className="text-xs text-slate-500 max-w-sm mx-auto">
                  No video or audio media file is attached to this meeting session.
                </p>
              </div>
            ) : (
              <>
                {showVideoPlayer ? (
                  <div
                    ref={playerFrameRef}
                    className="rounded-xl overflow-hidden bg-slate-950 aspect-video shadow-inner relative"
                  >
                    <video
                      ref={mediaRef as React.RefObject<HTMLVideoElement>}
                      src={selectedMeeting.videoUrl}
                      preload="metadata"
                      onClick={togglePlay}
                      onPlay={() => setIsPlaying(true)}
                      onPause={() => setIsPlaying(false)}
                      onEnded={() => setIsPlaying(false)}
                      onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                      onLoadedMetadata={(e) => {
                        if (e.currentTarget.duration && Number.isFinite(e.currentTarget.duration)) {
                          setDuration(e.currentTarget.duration);
                        }
                        e.currentTarget.playbackRate = playbackSpeed;
                      }}
                      className="w-full h-full cursor-pointer"
                    />
                  </div>
                ) : (
                  <div className="p-6 rounded-xl bg-slate-900 text-white space-y-4">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="w-11 h-11 rounded-xl bg-indigo-600/20 border border-indigo-400/30 flex items-center justify-center">
                          <Volume2 className="w-6 h-6 text-indigo-300" />
                        </div>
                        <div>
                          <div className="text-sm font-semibold text-white">Audio Track Playback</div>
                          <div className="text-xs text-slate-400">
                            {selectedMeeting.meetingTitle}
                          </div>
                        </div>
                      </div>
                      <span className="text-xs font-mono text-indigo-300">{playbackSpeed}x</span>
                    </div>

                    <audio
                      ref={mediaRef as React.RefObject<HTMLAudioElement>}
                      src={selectedMeeting.audioUrl}
                      preload="metadata"
                      onPlay={() => setIsPlaying(true)}
                      onPause={() => setIsPlaying(false)}
                      onEnded={() => setIsPlaying(false)}
                      onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                      onLoadedMetadata={(e) => {
                        if (e.currentTarget.duration && Number.isFinite(e.currentTarget.duration)) {
                          setDuration(e.currentTarget.duration);
                        }
                        e.currentTarget.playbackRate = playbackSpeed;
                      }}
                      className="hidden"
                    />
                  </div>
                )}

                {/* Unified Custom Transport Bar */}
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  {/* Scrubber Timeline */}
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-mono text-slate-600 w-12 text-right">
                      {formatTime(currentTime)}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={duration || 100}
                      step={0.25}
                      value={Math.min(currentTime, duration || 100)}
                      onChange={(e) => seekTo(Number(e.target.value), false)}
                      aria-label="Seek recording timeline"
                      className="flex-1 accent-indigo-600 cursor-pointer"
                    />
                    <span className="text-xs font-mono text-slate-500 w-12">
                      {duration > 0 ? formatTime(duration) : '--:--'}
                    </span>
                  </div>

                  {/* Transport Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => seekTo(currentTime - 10, false)}
                        aria-label="Rewind 10 seconds"
                        title="Back 10s"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>-10s</span>
                      </button>

                      <button
                        type="button"
                        onClick={togglePlay}
                        aria-label={isPlaying ? 'Pause' : 'Play'}
                        className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm"
                      >
                        {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                        <span>{isPlaying ? 'Pause' : 'Play'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => seekTo(currentTime + 10, false)}
                        aria-label="Forward 10 seconds"
                        title="Forward 10s"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700"
                      >
                        <span>+10s</span>
                        <RotateCw className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Volume, Speed, Fullscreen */}
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setMuted((m) => !m)}
                          aria-label={muted ? 'Unmute' : 'Mute'}
                          className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200/70"
                        >
                          {muted || volume === 0 ? (
                            <VolumeX className="w-4 h-4 text-rose-600" />
                          ) : (
                            <Volume2 className="w-4 h-4" />
                          )}
                        </button>
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.05}
                          value={muted ? 0 : volume}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            setVolume(v);
                            if (v > 0 && muted) setMuted(false);
                          }}
                          aria-label="Volume"
                          className="w-16 accent-indigo-600 cursor-pointer"
                        />
                      </div>

                      <div className="inline-flex items-center gap-1 bg-white border border-slate-200 rounded-lg p-0.5">
                        {SPEEDS.map((spd) => (
                          <button
                            key={spd}
                            type="button"
                            onClick={() => handleSpeedChange(spd)}
                            className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                              playbackSpeed === spd
                                ? 'bg-indigo-600 text-white'
                                : 'text-slate-600 hover:bg-slate-100'
                            }`}
                          >
                            {spd}x
                          </button>
                        ))}
                      </div>

                      {showVideoPlayer && (
                        <button
                          type="button"
                          onClick={toggleFullscreen}
                          aria-label="Toggle fullscreen"
                          title="Fullscreen"
                          className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600"
                        >
                          <Maximize2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Bookmarks Bar */}
            <div className="pt-2 border-t border-slate-100 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-700 inline-flex items-center gap-1.5">
                  <Bookmark className="w-3.5 h-3.5 text-amber-600" />
                  Bookmarks ({bookmarks.length})
                </span>
                {(hasVideo || hasAudio) && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddingBookmark((v) => !v);
                      setBookmarkLabel(`Moment at ${formatTime(currentTime)}`);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 text-xs font-semibold transition-colors"
                  >
                    <Bookmark className="w-3 h-3" />
                    <span>+ Bookmark Moment ({formatTime(currentTime)})</span>
                  </button>
                )}
              </div>

              {addingBookmark && (
                <form
                  onSubmit={handleCreateBookmark}
                  className="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-amber-50/60 border border-amber-200"
                >
                  <input
                    type="text"
                    value={bookmarkLabel}
                    onChange={(e) => setBookmarkLabel(e.target.value)}
                    placeholder="Label this moment..."
                    className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-lg border border-amber-300 bg-white text-xs text-slate-800 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={savingBookmark}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    {savingBookmark ? 'Saving...' : 'Save'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddingBookmark(false)}
                    className="p-1.5 text-slate-500 hover:text-slate-700"
                    aria-label="Cancel bookmark"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </form>
              )}

              {bookmarks.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {bookmarks.map((bm) => (
                    <div
                      key={bm.id}
                      className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => seekTo(bm.timestampSec, true)}
                        className="inline-flex items-center gap-1.5 text-slate-800 hover:text-indigo-700 font-medium"
                      >
                        <span className="font-mono text-[11px] text-indigo-600 font-semibold">
                          {formatTime(bm.timestampSec)}
                        </span>
                        <span>{bm.label}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteBookmark(selectedMeeting.id, bm.id)}
                        aria-label={`Delete bookmark ${bm.label}`}
                        className="p-0.5 rounded-full text-slate-400 hover:text-rose-600 hover:bg-rose-50"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-400">No bookmarks saved yet.</p>
              )}
            </div>
          </div>

          {/* Collapsible Recording Diagnostics Drawer (Collapsed by default) */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => setShowDiagnostics((v) => !v)}
              aria-expanded={showDiagnostics}
              className="w-full px-5 py-3.5 flex items-center justify-between text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <span className="inline-flex items-center gap-2">
                <Activity className="w-4 h-4 text-slate-400" />
                <span>Recording Diagnostics & Manifest</span>
              </span>
              {showDiagnostics ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
            </button>

            {showDiagnostics && (
              <div className="px-5 pb-5 pt-2 border-t border-slate-100 text-xs space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div>
                    <div className="text-slate-400">Meeting ID</div>
                    <div className="font-mono text-slate-800 break-all">{selectedMeeting.id}</div>
                  </div>
                  <div>
                    <div className="text-slate-400">Recording State</div>
                    <div className="font-semibold text-slate-800">{manifest?.recordingState || 'UNKNOWN'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400">Storage Provider</div>
                    <div className="font-semibold text-slate-800">{manifest?.storageProvider || 'LOCAL'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400">Audio Quality</div>
                    <div className="font-mono text-slate-800">{selectedMeeting.audioQualityState || 'UNKNOWN'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400">Manifest Duration</div>
                    <div className="font-mono text-slate-800">
                      {manifest?.durationSeconds ? formatTime(manifest.durationSeconds) : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">Tracks</div>
                    <div className="text-slate-800">
                      {manifest?.hasVideo || hasVideo ? 'Video' : 'No Video'} •{' '}
                      {manifest?.hasAudio || hasAudio ? 'Audio' : 'No Audio'}
                    </div>
                  </div>
                </div>

                {manifest?.checksumSha256 && (
                  <div>
                    <div className="text-slate-400">SHA-256 Checksum</div>
                    <div className="font-mono text-[11px] text-slate-700 break-all bg-slate-50 p-2 rounded-lg border border-slate-200 mt-1">
                      {manifest.checksumSha256}
                    </div>
                  </div>
                )}

                {selectedMeeting.audioQualityReason && (
                  <div>
                    <div className="text-slate-400">Audio Diagnostic Note</div>
                    <div className="text-slate-700 mt-0.5">{selectedMeeting.audioQualityReason}</div>
                  </div>
                )}

                {manifest?.segments && manifest.segments.length > 0 && (
                  <div>
                    <div className="text-slate-400 mb-1">Media Chunks ({manifest.segments.length})</div>
                    <div className="max-h-36 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                      {manifest.segments.map((seg) => (
                        <div key={seg.segmentIndex} className="px-3 py-1.5 flex items-center justify-between text-[11px] font-mono">
                          <span className="truncate text-slate-700">{seg.filename}</span>
                          <span className="text-slate-500 flex-shrink-0">
                            {(seg.byteSize / 1024).toFixed(1)} KB
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Panel: Live Synchronized Transcript */}
        <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col lg:max-h-[680px]">
          <div className="p-4 border-b border-slate-100 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                Synced Transcript ({filteredSegments.length})
              </h3>
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={followPlayback}
                  onChange={(e) => setFollowPlayback(e.target.checked)}
                  className="rounded text-indigo-600 focus:ring-indigo-500"
                />
                <span>Follow Playback</span>
              </label>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Filter synced transcript..."
                value={panelSearch}
                onChange={(e) => setPanelSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 text-xs focus:outline-none focus:border-indigo-600"
              />
            </div>
          </div>

          <div
            ref={transcriptContainerRef}
            className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-2 max-h-[460px] lg:max-h-none"
          >
            {filteredSegments.length === 0 ? (
              <p className="text-xs text-slate-400 text-center py-10">
                {segments.length === 0 ? 'No transcript segments available.' : 'No matching segments.'}
              </p>
            ) : (
              filteredSegments.map((seg) => {
                const startSec = seg.startTimeSec ?? seg.start ?? 0;
                const isActive = seg.segmentIndex === activeSegmentIndex;
                const speaker = resolveCanonicalSpeaker(seg.speakerId, seg.speakerName, speakerMappings);
                const color = getSpeakerColor(seg.speakerId || speaker);

                return (
                  <button
                    key={seg.segmentIndex}
                    ref={isActive ? activeSegNodeRef : undefined}
                    type="button"
                    onClick={() => seekTo(startSec, true)}
                    className={`w-full text-left p-3 rounded-xl border transition-colors space-y-1 ${
                      isActive
                        ? 'bg-indigo-50 border-indigo-300 ring-1 ring-indigo-200'
                        : 'bg-slate-50/50 border-slate-200/70 hover:bg-slate-100/70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-5 h-5 rounded-full ${color.avatarBg} ${color.avatarText} text-[10px] font-bold flex items-center justify-center flex-shrink-0`}
                        >
                          {getSpeakerInitials(speaker)}
                        </span>
                        <span className="text-xs font-bold text-slate-900 truncate">{speaker}</span>
                      </div>
                      <span
                        className={`text-[11px] font-mono flex-shrink-0 ${
                          isActive ? 'text-indigo-700 font-bold' : 'text-slate-400'
                        }`}
                      >
                        {formatTime(startSec)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-700 leading-relaxed pl-7">{seg.text}</p>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
