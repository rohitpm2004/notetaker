import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  ActionItem,
  MeetingBookmarkRecord,
  MeetingParticipant,
  MeetingSummary,
  PoolCapacitySummary,
  PublicBotIdentityItem,
  SpeakerMappingRecord,
  SummaryTemplateType,
  WorkerInfo,
  RecordingManifest,
  TranscriptSegment,
  TabType,
} from './types/meeting';

import { Header } from './components/Header';
import { NavigationTabs } from './components/NavigationTabs';
import { AlertBanner } from './components/AlertBanner';
import { PdfExportOptions } from './components/workspace/MeetingHeader';

import { OverviewTab } from './views/OverviewTab';
import { LiveMonitorTab } from './views/LiveMonitorTab';
import { MeetingsTab } from './views/MeetingsTab';
import { CalendarTab } from './views/CalendarTab';
import { IntelligenceTab } from './views/IntelligenceTab';
import { ActionItemsTab } from './views/ActionItemsTab';
import { OperationsTab } from './views/OperationsTab';
import { MyBotsTab, BotAuditEntry, resolveBotStatus } from './views/MyBotsTab';
import { SettingsTab } from './views/SettingsTab';
import { AuthProvider, useAuth } from './context/AuthContext';
import { GoogleLoginScreen } from './views/GoogleLoginScreen';

function getInitialMeetingIdFromUrl(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('meetingId')?.trim() || null;
  } catch {
    return null;
  }
}

function DashboardApp() {
  const { user, loading: authLoading, isAuthenticated } = useAuth();
  const initialUrlMeetingId = useMemo(() => getInitialMeetingIdFromUrl(), []);

  // Navigation State
  const [activeTab, setActiveTab] = useState<TabType>(
    initialUrlMeetingId ? 'intelligence' : 'overview'
  );
  const [detailSubtab, setDetailSubtab] = useState<'summary' | 'transcript' | 'recording'>('summary');

  // Core Data State
  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(initialUrlMeetingId);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [manifest, setManifest] = useState<RecordingManifest | null>(null);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [participants, setParticipants] = useState<MeetingParticipant[]>([]);
  const [speakerMappings, setSpeakerMappings] = useState<SpeakerMappingRecord[]>([]);
  const [bookmarks, setBookmarks] = useState<MeetingBookmarkRecord[]>([]);

  // Dispatch Form State
  const [meetingUrl, setMeetingUrl] = useState('');
  const [meetingTitle, setMeetingTitle] = useState('');
  const [scheduleMode, setScheduleMode] = useState<'NOW' | 'LATER'>('NOW');
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [timezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [botDisplayName, setBotDisplayName] = useState('Sampark Saathi AI Meeting Assistant');

  // Multi-Account Bot Pool & Capacity State (strictly separate from employee Google Calendar identity)
  const [myBots, setMyBots] = useState<PublicBotIdentityItem[]>([]);
  const [poolCapacity, setPoolCapacity] = useState<PoolCapacitySummary | null>(null);
  const [myBotsAuditLogs, setMyBotsAuditLogs] = useState<BotAuditEntry[]>([]);
  const [loadingMyBots, setLoadingMyBots] = useState(false);
  const [preferredBotIdentityId, setPreferredBotIdentityId] = useState('');
  const lastAutoBotNameRef = useRef('Sampark Saathi AI Meeting Assistant');

  useEffect(() => {
    const raw = (user?.displayName || user?.email?.split('@')[0] || '').trim();
    if (!raw) {
      setBotDisplayName((prev) =>
        prev === lastAutoBotNameRef.current ? 'Sampark Saathi AI Meeting Assistant' : prev
      );
      lastAutoBotNameRef.current = 'Sampark Saathi AI Meeting Assistant';
      return;
    }
    const token = raw.split(/[\s._+-]+/)[0] || 'Team';
    const firstName = token.includes('@') ? token.split('@')[0] : token;
    const nextAuto = `${firstName}'s Assistant`;
    setBotDisplayName((prev) =>
      prev === 'Sampark Saathi AI Meeting Assistant' || prev === lastAutoBotNameRef.current ? nextAuto : prev
    );
    lastAutoBotNameRef.current = nextAuto;
  }, [user]);

  const [apiKey, setApiKey] = useState('');
  const [groqKey, setGroqKey] = useState('');

  // Decoupled Busy & UI State
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [savingSegment, setSavingSegment] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [updatingActionKey, setUpdatingActionKey] = useState<string | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);

  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [notifications, setNotifications] = useState<Array<{ id: string; text: string; time: string }>>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [platformFilter, setPlatformFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [transcriptSearch, setTranscriptSearch] = useState('');

  // Media Player & Diarization Editing State
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [editingSegmentIndex, setEditingSegmentIndex] = useState<number | null>(null);
  const [editedSpeakerName, setEditedSpeakerName] = useState('');
  const [editedSegmentText, setEditedSegmentText] = useState('');
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Derived selected meeting object
  const selectedMeeting = useMemo(() => {
    if (selectedMeetingId) {
      return meetings.find((m) => m.id === selectedMeetingId) || null;
    }
    return meetings[0] || null;
  }, [meetings, selectedMeetingId]);
  const targetMeetingId = selectedMeetingId || meetings[0]?.id || null;
  const targetMeetingIdRef = useRef<string | null>(targetMeetingId);
  targetMeetingIdRef.current = targetMeetingId;

  // Derived active meeting object (first live session)
  const activeMeeting = useMemo(() => {
    return (
      meetings.find((m) =>
        [
          'PREPARING',
          'JOINING',
          'WAITING_FOR_ADMISSION',
          'IN_MEETING',
          'RECORDING',
          'EMPTY_GRACE_PERIOD',
          'FINALIZING',
          'PROCESSING',
          'QUEUED',
        ].includes(m.lifecycleState || m.status)
      ) || null
    );
  }, [meetings]);

  const isAdmin = user?.role === 'ADMIN';

  // Data Fetching Functions
  const fetchMyBots = useCallback(async () => {
    setLoadingMyBots(true);
    try {
      const res = await fetch('/api/bot/my-bots', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        const botsList: PublicBotIdentityItem[] = Array.isArray(data.bots)
          ? data.bots
          : Array.isArray(data.identities)
          ? data.identities
          : [];
        setMyBots(botsList);
        if (data.capacity) {
          setPoolCapacity(data.capacity);
        }
        if (Array.isArray(data.auditLogs)) {
          setMyBotsAuditLogs(data.auditLogs);
        }
        setPreferredBotIdentityId((prev) => {
          if (!prev) return prev;
          const stillReady = botsList.some((b) => {
            if (b.id !== prev) return false;
            const s = resolveBotStatus(b);
            return s === 'READY' || s === 'CONNECTED';
          });
          return stillReady ? prev : '';
        });
      }
    } catch {
    } finally {
      setLoadingMyBots(false);
    }
  }, []);

  const fetchMeetings = useCallback(async () => {
    try {
      const res = await fetch('/api/meetings', { credentials: 'include' });
      if (res.ok) {
        const data: MeetingSummary[] = await res.json();
        setMeetings(data);
        if (data.length > 0) {
          setSelectedMeetingId((prev) => prev || data[0].id);
        }
      }
    } catch {}
  }, []);

  const fetchWorkers = useCallback(async () => {
    try {
      const res = await fetch('/api/workers/health', { credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.workers)) {
          setWorkers(data.workers);
        }
      }
    } catch {}
  }, []);

  const fetchMeetingWorkspaceData = useCallback(
    async (meetingId: string, signal?: AbortSignal) => {
      setLoadingTranscript(true);
      setTranscriptError(null);

      try {
        const opts: RequestInit = { credentials: 'include', signal };
        const [meetingRes, manifestRes, transcriptRes, speakersRes, bookmarksRes, participantsRes] =
          await Promise.allSettled([
            fetch(`/api/meetings/${meetingId}`, opts),
            fetch(`/api/meetings/${meetingId}/manifest`, opts),
            fetch(`/api/meetings/${meetingId}/transcript`, opts),
            fetch(`/api/meetings/${meetingId}/speakers`, opts),
            fetch(`/api/meetings/${meetingId}/bookmarks`, opts),
            fetch(`/api/meetings/${meetingId}/participants`, opts),
          ]);

        if (signal?.aborted) return;

        const isCurrentTarget = () => targetMeetingIdRef.current === meetingId;

        let freshMeeting: MeetingSummary | null = null;
        if (meetingRes.status === 'fulfilled' && meetingRes.value.ok) {
          freshMeeting = (await meetingRes.value.json().catch(() => null)) as MeetingSummary | null;
          if (signal?.aborted) return;
          if (freshMeeting?.id) {
            setMeetings((prev) =>
              prev.some((m) => m.id === freshMeeting!.id)
                ? prev.map((m) => (m.id === freshMeeting!.id ? freshMeeting! : m))
                : [freshMeeting!, ...prev]
            );
          }
        }

        if (!isCurrentTarget()) return;

        if (manifestRes.status === 'fulfilled' && manifestRes.value.ok) {
          const data = await manifestRes.value.json().catch(() => null);
          if (signal?.aborted || !isCurrentTarget()) return;
          if (data?.manifest) setManifest(data.manifest);
        }

        if (transcriptRes.status === 'fulfilled') {
          if (transcriptRes.value.ok) {
            const data = await transcriptRes.value.json().catch(() => null);
            if (signal?.aborted || !isCurrentTarget()) return;
            if (Array.isArray(data?.segments)) {
              setSegments(data.segments);
            } else if (freshMeeting?.transcriptSegments) {
              setSegments(freshMeeting.transcriptSegments);
            }
          } else if (transcriptRes.value.status !== 404 && isCurrentTarget()) {
            setTranscriptError(`HTTP ${transcriptRes.value.status}`);
          }
        }

        if (speakersRes.status === 'fulfilled' && speakersRes.value.ok) {
          const data = await speakersRes.value.json().catch(() => null);
          if (signal?.aborted || !isCurrentTarget()) return;
          const list = Array.isArray(data) ? data : data?.speakers || data?.speakerMappings;
          if (Array.isArray(list)) setSpeakerMappings(list);
        } else if (freshMeeting?.speakerMappings && isCurrentTarget()) {
          setSpeakerMappings(freshMeeting.speakerMappings);
        }

        if (bookmarksRes.status === 'fulfilled' && bookmarksRes.value.ok) {
          const data = await bookmarksRes.value.json().catch(() => null);
          if (signal?.aborted || !isCurrentTarget()) return;
          const list = Array.isArray(data) ? data : data?.bookmarks;
          if (Array.isArray(list)) setBookmarks(list);
        } else if (freshMeeting?.bookmarks && isCurrentTarget()) {
          setBookmarks(freshMeeting.bookmarks);
        }

        if (participantsRes.status === 'fulfilled' && participantsRes.value.ok) {
          const data = await participantsRes.value.json().catch(() => null);
          if (signal?.aborted || !isCurrentTarget()) return;
          const list = Array.isArray(data) ? data : data?.participants;
          if (Array.isArray(list)) setParticipants(list);
        } else if (freshMeeting?.participants && isCurrentTarget()) {
          setParticipants(freshMeeting.participants);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted || targetMeetingIdRef.current !== meetingId) return;
        setTranscriptError(err?.message || 'Failed to load workspace data');
      } finally {
        if (!signal?.aborted && targetMeetingIdRef.current === meetingId) {
          setLoadingTranscript(false);
        }
      }
    },
    []
  );

  // Fetch Workspace Data with AbortController + full state reset when targetMeetingId changes
  useEffect(() => {
    setSegments([]);
    setManifest(null);
    setSpeakerMappings([]);
    setBookmarks([]);
    setParticipants([]);
    setEditingSegmentIndex(null);
    setTranscriptError(null);
    setExportError(null);

    if (!targetMeetingId || !isAuthenticated) return;

    const controller = new AbortController();
    fetchMeetingWorkspaceData(targetMeetingId, controller.signal);

    return () => {
      controller.abort();
    };
  }, [targetMeetingId, isAuthenticated, fetchMeetingWorkspaceData]);

  // Initial load and SSE streaming connection after auth resolves
  useEffect(() => {
    if (authLoading || !isAuthenticated) return;

    fetchMeetings();
    fetchWorkers();
    fetchMyBots();

    const evtSource = new EventSource('/api/events');
    evtSource.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload.type && payload.type !== 'CONNECTED') {
          if (payload.type === 'WAITING_FOR_ADMISSION') {
            setStatusMsg({
              type: 'error',
              text: payload.message || 'Sampark Saathi Assistant is waiting for the meeting host to admit it.',
            });
          }
          setNotifications((prev) => [
            {
              id: `${Date.now()}_${Math.random()}`,
              text: payload.message
                ? `${payload.type}: ${payload.message}`
                : `${payload.type}: ${payload.meetingId || ''}`,
              time: new Date().toLocaleTimeString(),
            },
            ...prev.slice(0, 19),
          ]);
          fetchMeetings();
          fetchWorkers();
          fetchMyBots();

          const activeTarget = targetMeetingIdRef.current;
          const isTargetCompletion =
            Boolean(activeTarget && payload.meetingId === activeTarget) &&
            (payload.type === 'COMPLETED' ||
              payload.state === 'COMPLETED' ||
              payload.lifecycleState === 'COMPLETED' ||
              /complete|finaliz|summariz|transcrib/i.test(String(payload.type)));

          if (isTargetCompletion && activeTarget) {
            fetchMeetingWorkspaceData(activeTarget);
          }
        }
      } catch {}
    };

    return () => {
      evtSource.close();
    };
  }, [authLoading, isAuthenticated, fetchMeetings, fetchWorkers, fetchMyBots, fetchMeetingWorkspaceData]);

  // Action Handlers
  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!meetingUrl) return;
    setLoading(true);
    setStatusMsg(null);

    try {
      const res = await fetch('/api/meetings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          meetingUrl: meetingUrl.trim(),
          meetingTitle: meetingTitle.trim() || undefined,
          botDisplayName: botDisplayName.trim() || undefined,
          preferredBotIdentityId: preferredBotIdentityId || undefined,
          scheduledDate: scheduleMode === 'LATER' ? scheduledDate : undefined,
          scheduledTime: scheduleMode === 'LATER' ? scheduledTime : undefined,
          timezone,
        }),
      });

      const data = await res.json();
      if (res.ok) {
        setStatusMsg({ type: 'success', text: data.message || 'Meeting bot dispatched successfully' });
        setMeetingUrl('');
        setMeetingTitle('');
        fetchMeetings();
        fetchWorkers();
        fetchMyBots();
        if (scheduleMode === 'NOW') {
          setActiveTab('live');
        }
      } else {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to schedule meeting' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Network error dispatching bot' });
    } finally {
      setLoading(false);
    }
  };

  const handleSimulate = async () => {
    setLoading(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/meetings/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meetingTitle: 'Campus Placement & Recruitment Drive' }),
      });
      const data = await res.json();
      if (res.ok) {
        setStatusMsg({ type: 'success', text: 'Simulated meeting created & summarized with DeepSeek' });
        await fetchMeetings();
        setSelectedMeetingId(data.meeting.id);
        setActiveTab('intelligence');
      } else {
        setStatusMsg({ type: 'error', text: data.error || 'Simulation failed' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleUploadAudio = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setLoading(true);
    setStatusMsg({ type: 'success', text: `Uploading and transcribing ${file.name}...` });

    try {
      const createRes = await fetch('/api/meetings/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meetingUrl: 'Local Audio File',
          meetingTitle: file.name.replace(/\.[^/.]+$/, ''),
        }),
      });
      const createData = await createRes.json();
      const newMeetingId = createData.meeting?.id;

      if (!newMeetingId) throw new Error('Failed to create meeting for audio upload');

      const formData = new FormData();
      formData.append('audio', file);

      const uploadRes = await fetch(`/api/meetings/${newMeetingId}/audio`, {
        method: 'POST',
        body: formData,
      });
      const uploadData = await uploadRes.json();

      if (uploadRes.ok) {
        setStatusMsg({ type: 'success', text: 'Audio uploaded, transcribed and summarized successfully!' });
        await fetchMeetings();
        setSelectedMeetingId(newMeetingId);
        setActiveTab('intelligence');
      } else {
        setStatusMsg({ type: 'error', text: uploadData.error || 'Failed to process audio' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Audio upload failed' });
    } finally {
      setLoading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleEndCall = async (meetingId: string) => {
    setLoading(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (res.ok) {
        setStatusMsg({ type: 'success', text: data.message || 'Meeting ended and summarized' });
        await fetchMeetings();
        setSelectedMeetingId(meetingId);
        setActiveTab('intelligence');
      } else {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to end meeting' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleCancelMeeting = async (meetingId: string) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/cancel`, { method: 'POST' });
      if (res.ok) {
        setStatusMsg({ type: 'success', text: 'Meeting cancelled' });
        fetchMeetings();
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleRetryMeeting = async (meetingId: string, template?: SummaryTemplateType) => {
    if (retrying) return;
    setRetrying(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(template ? { template } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.meeting?.id) {
          setMeetings((prev) => prev.map((m) => (m.id === data.meeting.id ? data.meeting : m)));
        }
        setStatusMsg({ type: 'success', text: data.message || 'Meeting re-summarized' });
        await fetchMeetings();
        if (targetMeetingIdRef.current === meetingId) {
          await fetchMeetingWorkspaceData(meetingId);
        }
      } else {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to re-summarize meeting' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to re-summarize meeting' });
    } finally {
      setRetrying(false);
    }
  };

  const handleUpdateTitle = async (meetingId: string, newTitle: string): Promise<boolean> => {
    try {
      const res = await fetch(`/api/meetings/${meetingId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ meetingTitle: newTitle }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to rename meeting' });
        return false;
      }
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === meetingId
            ? data.meeting?.id
              ? data.meeting
              : { ...m, meetingTitle: newTitle }
            : m
        )
      );
      setStatusMsg({ type: 'success', text: 'Meeting title updated' });
      return true;
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to rename meeting' });
      return false;
    }
  };

  const handleDownloadPdf = async (meetingId: string, options: PdfExportOptions): Promise<void> => {
    if (exportingPdf) return;
    setExportingPdf(true);
    setExportError(null);
    try {
      const params = new URLSearchParams({
        mode: options.mode,
        includeSpeakers: String(options.includeSpeakers),
        includeActions: String(options.includeActions),
        includeTranscript: String(options.includeTranscript),
      });
      const res = await fetch(`/api/meetings/${meetingId}/export/pdf?${params.toString()}`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `PDF export returned HTTP ${res.status}`);
      }
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('pdf') && !contentType.includes('octet-stream')) {
        const maybeJson = await res.json().catch(() => null);
        throw new Error(maybeJson?.error || 'Unexpected response format from PDF exporter');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const meetingObj = meetings.find((m) => m.id === meetingId);
      const slug = (meetingObj?.meetingTitle || meetingId)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      a.href = url;
      a.download = `${slug || meetingId}-minutes.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setExportError(err?.message || 'Unable to download PDF');
    } finally {
      setExportingPdf(false);
    }
  };

  const handleSaveSegment = async (meetingId: string, segmentIndex: number) => {
    setSavingSegment(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/segments/${segmentIndex}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          speakerName: editedSpeakerName,
          text: editedSegmentText,
        }),
      });
      if (res.ok) {
        setSegments((prev) =>
          prev.map((s) =>
            s.segmentIndex === segmentIndex
              ? { ...s, speakerName: editedSpeakerName, text: editedSegmentText }
              : s
          )
        );
        setEditingSegmentIndex(null);
        setStatusMsg({ type: 'success', text: 'Segment updated' });
      } else {
        const data = await res.json().catch(() => ({}));
        setStatusMsg({ type: 'error', text: data.error || 'Failed to save transcript segment' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSavingSegment(false);
    }
  };

  const handleUpdateActionItem = async (
    meetingId: string,
    itemIndex: number,
    item: ActionItem,
    updates: Partial<ActionItem>
  ) => {
    const key = `${meetingId}:${item.id || itemIndex}`;
    setUpdatingActionKey(key);
    try {
      const targetId = encodeURIComponent(item.id || String(itemIndex));
      const res = await fetch(`/api/meetings/${meetingId}/action-items/${targetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(updates),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to update action item' });
        return;
      }

      setMeetings((prev) =>
        prev.map((m) => {
          if (m.id !== meetingId || !m.structuredSummary) return m;
          if (data.meeting?.id) return data.meeting;
          const nextItems = (m.structuredSummary.actionItems || []).map((existing, idx) =>
            (item.id && existing.id === item.id) || idx === itemIndex
              ? { ...existing, ...updates, ...(data.item || {}) }
              : existing
          );
          return {
            ...m,
            structuredSummary: {
              ...m.structuredSummary,
              actionItems: nextItems,
            },
          };
        })
      );
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to update action item' });
    } finally {
      setUpdatingActionKey(null);
    }
  };

  const handleAddActionItem = async (
    meetingId: string,
    newItem: { task: string; owner: string; deadline?: string; priority?: 'LOW' | 'MEDIUM' | 'HIGH' }
  ): Promise<boolean> => {
    try {
      const res = await fetch(`/api/meetings/${meetingId}/action-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(newItem),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to add action item' });
        return false;
      }

      const created: ActionItem = data.item || {
        ...newItem,
        status: 'OPEN',
        completed: false,
      };

      setMeetings((prev) =>
        prev.map((m) => {
          if (m.id !== meetingId || !m.structuredSummary) return m;
          if (data.meeting?.id) return data.meeting;
          return {
            ...m,
            structuredSummary: {
              ...m.structuredSummary,
              actionItems: [...(m.structuredSummary.actionItems || []), created],
            },
          };
        })
      );
      setStatusMsg({ type: 'success', text: 'Action item added' });
      return true;
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to add action item' });
      return false;
    }
  };

  const handleUpdateSpeaker = async (
    meetingId: string,
    speakerId: string,
    payload: { canonicalName: string; participantId?: string }
  ): Promise<boolean> => {
    try {
      const res = await fetch(
        `/api/meetings/${meetingId}/speakers/${encodeURIComponent(speakerId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(payload),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to update speaker mapping' });
        return false;
      }

      if (data.meeting?.id) {
        setMeetings((prev) => prev.map((m) => (m.id === data.meeting.id ? data.meeting : m)));
      }

      if (targetMeetingIdRef.current === meetingId) {
        if (Array.isArray(data.speakers)) {
          setSpeakerMappings(data.speakers);
        } else if (data.mapping) {
          setSpeakerMappings((prev) => {
            const exists = prev.some((s) => s.speakerId === speakerId);
            return exists
              ? prev.map((s) => (s.speakerId === speakerId ? data.mapping : s))
              : [...prev, data.mapping];
          });
        } else {
          setSpeakerMappings((prev) => {
            const exists = prev.some((s) => s.speakerId === speakerId);
            const updated: SpeakerMappingRecord = {
              id: `${meetingId}_${speakerId}`,
              meetingId,
              speakerId,
              canonicalName: payload.canonicalName,
              participantId: payload.participantId,
              identityState: 'IDENTIFIED',
              confidence: 1,
              updatedAt: new Date().toISOString(),
            };
            return exists
              ? prev.map((s) => (s.speakerId === speakerId ? { ...s, ...updated } : s))
              : [...prev, updated];
          });
        }

        if (Array.isArray(data.segments)) {
          setSegments(data.segments);
        } else {
          setSegments((prev) =>
            prev.map((seg) =>
              seg.speakerId === speakerId ? { ...seg, speakerName: payload.canonicalName } : seg
            )
          );
        }
      }
      setStatusMsg({ type: 'success', text: `Speaker updated to ${payload.canonicalName}` });
      return true;
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to update speaker' });
      return false;
    }
  };

  const handleMergeSpeakers = async (
    meetingId: string,
    sourceSpeakerId: string,
    targetSpeakerId: string
  ): Promise<boolean> => {
    try {
      const res = await fetch(`/api/meetings/${meetingId}/speakers/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ sourceSpeakerId, targetSpeakerId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to merge speakers' });
        return false;
      }

      if (data.meeting?.id) {
        setMeetings((prev) => prev.map((m) => (m.id === data.meeting.id ? data.meeting : m)));
      }
      if (targetMeetingIdRef.current === meetingId) {
        if (Array.isArray(data.speakers)) setSpeakerMappings(data.speakers);
        if (Array.isArray(data.segments)) setSegments(data.segments);
        else await fetchMeetingWorkspaceData(meetingId);
      }
      setStatusMsg({ type: 'success', text: 'Speakers merged successfully' });
      return true;
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to merge speakers' });
      return false;
    }
  };

  const handleAddBookmark = async (
    meetingId: string,
    timestampSec: number,
    label: string,
    segmentIndex?: number
  ): Promise<boolean> => {
    try {
      const res = await fetch(`/api/meetings/${meetingId}/bookmarks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ timestampSec, label, segmentIndex }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to save bookmark' });
        return false;
      }
      const created: MeetingBookmarkRecord = data.bookmark || data;
      if (created?.id) {
        setBookmarks((prev) => [...prev, created].sort((a, b) => a.timestampSec - b.timestampSec));
      } else {
        await fetchMeetingWorkspaceData(meetingId);
      }
      setStatusMsg({ type: 'success', text: 'Bookmark saved' });
      return true;
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to save bookmark' });
      return false;
    }
  };

  const handleDeleteBookmark = async (meetingId: string, bookmarkId: string): Promise<void> => {
    try {
      const res = await fetch(
        `/api/meetings/${meetingId}/bookmarks/${encodeURIComponent(bookmarkId)}`,
        {
          method: 'DELETE',
          credentials: 'include',
        }
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setStatusMsg({ type: 'error', text: data.error || 'Failed to delete bookmark' });
        return;
      }
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to delete bookmark' });
    }
  };

  const handleSaveDeepSeekKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey) return;
    try {
      const res = await fetch('/api/config/deepseek', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      });
      if (res.ok) {
        setStatusMsg({ type: 'success', text: 'DeepSeek API Key updated successfully.' });
        setApiKey('');
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    }
  };

  const handleSaveGroqKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groqKey) return;
    try {
      const res = await fetch('/api/config/groq', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: groqKey }),
      });
      if (res.ok) {
        setStatusMsg({ type: 'success', text: 'Groq API Key updated successfully.' });
        setGroqKey('');
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    }
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin"></div>
          <p className="text-sm font-medium text-slate-400">Loading Sampark Saathi...</p>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <GoogleLoginScreen />;
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col font-sans">
      {/* Hidden File Input for Audio Upload */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleUploadAudio}
        accept="audio/*,video/*,.mp3,.wav,.m4a,.webm,.mp4,.ogg"
        className="hidden"
      />

      {/* Global Header */}
      <Header
        workers={workers}
        notifications={notifications}
        onClearNotifications={() => setNotifications([])}
      />

      {/* Navigation Tabs Bar */}
      <NavigationTabs
        activeTab={activeTab}
        onTabChange={setActiveTab}
        activeMeetingCount={activeMeeting ? 1 : 0}
        isAdmin={isAdmin}
      />

      {/* Global Alert Notification Banner */}
      <AlertBanner statusMsg={statusMsg} onDismiss={() => setStatusMsg(null)} />

      {/* Tab Views Coordinator */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {activeTab === 'overview' && (
          <OverviewTab
            meetings={meetings}
            workers={workers}
            myBots={myBots}
            poolCapacity={poolCapacity}
            preferredBotIdentityId={preferredBotIdentityId}
            setPreferredBotIdentityId={setPreferredBotIdentityId}
            meetingUrl={meetingUrl}
            setMeetingUrl={setMeetingUrl}
            meetingTitle={meetingTitle}
            setMeetingTitle={setMeetingTitle}
            botDisplayName={botDisplayName}
            setBotDisplayName={setBotDisplayName}
            scheduleMode={scheduleMode}
            setScheduleMode={setScheduleMode}
            scheduledDate={scheduledDate}
            setScheduledDate={setScheduledDate}
            scheduledTime={scheduledTime}
            setScheduledTime={setScheduledTime}
            timezone={timezone}
            loading={loading}
            onDispatch={handleDispatch}
            onSimulate={handleSimulate}
            onUploadAudioClick={() => fileInputRef.current?.click()}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
          />
        )}

        {activeTab === 'live' && (
          <LiveMonitorTab
            activeMeeting={activeMeeting}
            workers={workers}
            loading={loading}
            onEndCall={handleEndCall}
            onCancelMeeting={handleCancelMeeting}
            onSwitchTab={setActiveTab}
          />
        )}

        {activeTab === 'meetings' && (
          <MeetingsTab
            meetings={meetings}
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            platformFilter={platformFilter}
            setPlatformFilter={setPlatformFilter}
            statusFilter={statusFilter}
            setStatusFilter={setStatusFilter}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
            onRetryMeeting={handleRetryMeeting}
            onCancelMeeting={handleCancelMeeting}
            loading={loading || retrying}
          />
        )}

        {activeTab === 'calendar' && (
          <CalendarTab
            workers={workers}
            meetings={meetings}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
          />
        )}

        {activeTab === 'intelligence' && (
          <IntelligenceTab
            selectedMeeting={selectedMeeting}
            segments={segments}
            participants={participants}
            speakerMappings={speakerMappings}
            bookmarks={bookmarks}
            manifest={manifest}
            detailSubtab={detailSubtab}
            setDetailSubtab={setDetailSubtab}
            transcriptSearch={transcriptSearch}
            setTranscriptSearch={setTranscriptSearch}
            mediaRef={mediaRef}
            playbackSpeed={playbackSpeed}
            setPlaybackSpeed={setPlaybackSpeed}
            editingSegmentIndex={editingSegmentIndex}
            setEditingSegmentIndex={setEditingSegmentIndex}
            editedSpeakerName={editedSpeakerName}
            setEditedSpeakerName={setEditedSpeakerName}
            editedSegmentText={editedSegmentText}
            setEditedSegmentText={setEditedSegmentText}
            savingSegment={savingSegment}
            onSaveSegment={handleSaveSegment}
            onUpdateTitle={handleUpdateTitle}
            onDownloadPdf={handleDownloadPdf}
            exportingPdf={exportingPdf}
            exportError={exportError}
            onClearExportError={() => setExportError(null)}
            onRetryFinalization={handleRetryMeeting}
            retrying={retrying}
            onUpdateActionItem={handleUpdateActionItem}
            onAddActionItem={handleAddActionItem}
            updatingActionKey={updatingActionKey}
            onUpdateSpeaker={handleUpdateSpeaker}
            onMergeSpeakers={handleMergeSpeakers}
            onAddBookmark={handleAddBookmark}
            onDeleteBookmark={handleDeleteBookmark}
            loading={loading}
            loadingTranscript={loadingTranscript}
            transcriptError={transcriptError}
          />
        )}

        {activeTab === 'actions' && (
          <ActionItemsTab
            meetings={meetings}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
            onUpdateActionItem={handleUpdateActionItem}
            updatingActionKey={updatingActionKey}
          />
        )}

        {activeTab === 'operations' && isAdmin && (
          <OperationsTab workers={workers} onRefreshWorkers={fetchWorkers} />
        )}

        {activeTab === 'my-bots' && (
          <MyBotsTab
            bots={myBots}
            capacity={poolCapacity}
            auditLogs={myBotsAuditLogs}
            loadingBots={loadingMyBots}
            onRefresh={fetchMyBots}
            onSwitchTab={setActiveTab}
            onSelectMeeting={setSelectedMeetingId}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsTab
            isAdmin={isAdmin}
            workers={workers}
            onSwitchTab={setActiveTab}
            apiKey={apiKey}
            setApiKey={setApiKey}
            groqKey={groqKey}
            setGroqKey={setGroqKey}
            onSaveDeepSeekKey={handleSaveDeepSeekKey}
            onSaveGroqKey={handleSaveGroqKey}
          />
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <DashboardApp />
    </AuthProvider>
  );
}
