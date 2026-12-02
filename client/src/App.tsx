import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  MeetingSummary,
  WorkerInfo,
  RecordingManifest,
  TranscriptSegment,
  TabType,
} from './types/meeting';

import { Header } from './components/Header';
import { NavigationTabs } from './components/NavigationTabs';
import { AlertBanner } from './components/AlertBanner';

import { OverviewTab } from './views/OverviewTab';
import { LiveMonitorTab } from './views/LiveMonitorTab';
import { MeetingsTab } from './views/MeetingsTab';
import { CalendarTab } from './views/CalendarTab';
import { IntelligenceTab } from './views/IntelligenceTab';
import { ActionItemsTab } from './views/ActionItemsTab';
import { OperationsTab } from './views/OperationsTab';
import { SettingsTab } from './views/SettingsTab';
import { AuthProvider, useAuth } from './context/AuthContext';
import { GoogleLoginScreen } from './views/GoogleLoginScreen';

function DashboardApp() {
  const { user, loading: authLoading, isAuthenticated } = useAuth();

  // Navigation State
  const [activeTab, setActiveTab] = useState<TabType>('overview');
  const [detailSubtab, setDetailSubtab] = useState<'summary' | 'transcript' | 'recording'>('summary');

  // Core Data State
  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [_manifest, setManifest] = useState<RecordingManifest | null>(null);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);

  // Dispatch Form State
  const [meetingUrl, setMeetingUrl] = useState('');
  const [meetingTitle, setMeetingTitle] = useState('');
  const [scheduleMode, setScheduleMode] = useState<'NOW' | 'LATER'>('NOW');
  const [scheduledDate, setScheduledDate] = useState('');
  const [scheduledTime, setScheduledTime] = useState('');
  const [timezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [botDisplayName, setBotDisplayName] = useState('Sampark Saathi AI Meeting Assistant');

  // Bot Identity & Settings State (strictly separate from employee Google Calendar identity)
  const [botEmail, setBotEmail] = useState('');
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
  const [isEmailVerified, setIsEmailVerified] = useState(false);
  const [lastVerified, setLastVerified] = useState<string | null>(null);
  const [verifyingEmail, setVerifyingEmail] = useState(false);
  const [connectingAccount, setConnectingAccount] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [groqKey, setGroqKey] = useState('');

  // UI State
  const [loading, setLoading] = useState(false);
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
  const [savingSegment, setSavingSegment] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Derived selected meeting object
  const selectedMeeting = useMemo(() => {
    return meetings.find((m) => m.id === selectedMeetingId) || meetings[0] || null;
  }, [meetings, selectedMeetingId]);

  // Derived active meeting object (first live session)
  const activeMeeting = useMemo(() => {
    return meetings.find((m) =>
      ['PREPARING', 'JOINING', 'WAITING_FOR_ADMISSION', 'IN_MEETING', 'RECORDING', 'EMPTY_GRACE_PERIOD', 'FINALIZING', 'PROCESSING', 'QUEUED'].includes(
        m.lifecycleState || m.status
      )
    ) || null;
  }, [meetings]);

  const isAdmin = user?.role === 'ADMIN';

  // Data Fetching Functions
  const fetchGoogleAccount = async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch('/api/bot/google-account');
      if (res.ok) {
        const data = await res.json();
        if (data.email) setBotEmail(data.email);
        setIsEmailVerified(Boolean(data.verified));
        setLastVerified(data.lastVerified || null);
      }
    } catch {}
  };

  const fetchMeetings = async () => {
    try {
      const res = await fetch('/api/meetings');
      if (res.ok) {
        const data: MeetingSummary[] = await res.json();
        setMeetings(data);
        if (data.length > 0 && !selectedMeetingId) {
          setSelectedMeetingId(data[0].id);
        }
      }
    } catch {}
  };

  const fetchWorkers = async () => {
    try {
      const res = await fetch('/api/workers/health');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.workers)) {
          setWorkers(data.workers);
        }
      }
    } catch {}
  };

  // Fetch Manifest and Segments when selected meeting changes
  useEffect(() => {
    if (!selectedMeeting?.id) return;

    fetch(`/api/meetings/${selectedMeeting.id}/manifest`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.manifest) setManifest(data.manifest);
      })
      .catch(() => {});

    fetch(`/api/meetings/${selectedMeeting.id}/transcript`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.segments) setSegments(data.segments);
        else if (selectedMeeting.transcriptSegments) setSegments(selectedMeeting.transcriptSegments);
      })
      .catch(() => {});
  }, [selectedMeeting?.id]);

  // Initial load and SSE streaming connection
  useEffect(() => {
    fetchGoogleAccount();
    fetchMeetings();
    fetchWorkers();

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
              text: payload.message ? `${payload.type}: ${payload.message}` : `${payload.type}: ${payload.meetingId || ''}`,
              time: new Date().toLocaleTimeString(),
            },
            ...prev.slice(0, 19),
          ]);
          fetchMeetings();
          fetchWorkers();
        }
      } catch {}
    };

    return () => {
      evtSource.close();
    };
  }, []);

  // Action Handlers
  const handleVerifyEmail = async () => {
    setVerifyingEmail(true);
    try {
      const res = await fetch('/api/bot/google-account/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: botEmail }),
      });
      const data = await res.json();
      if (res.ok && data.verified) {
        setIsEmailVerified(true);
        setLastVerified(data.lastVerified);
        setStatusMsg({ type: 'success', text: `Google session active for ${botEmail}` });
      } else {
        setIsEmailVerified(false);
        setStatusMsg({ type: 'error', text: data.message || 'Google session expired. Click "Connect" to sign in.' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Failed to verify Google session' });
    } finally {
      setVerifyingEmail(false);
    }
  };

  const handleConnectAccount = async () => {
    if (!botEmail || !botEmail.includes('@')) {
      setStatusMsg({ type: 'error', text: 'Enter a dedicated bot Workspace email in Settings before connecting.' });
      setActiveTab('settings');
      return;
    }
    setConnectingAccount(true);
    setStatusMsg({ type: 'success', text: 'Opening isolated browser for dedicated bot sign-in...' });
    try {
      const res = await fetch('/api/bot/identities/bot_assistant_1/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: botEmail }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setIsEmailVerified(true);
        setStatusMsg({ type: 'success', text: `Authenticated dedicated bot account: ${botEmail}` });
        fetchGoogleAccount();
      } else {
        setStatusMsg({ type: 'error', text: data.error || 'Failed to complete dedicated bot sign-in.' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Error launching bot sign-in window.' });
    } finally {
      setConnectingAccount(false);
    }
  };

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!meetingUrl) return;
    setLoading(true);
    setStatusMsg(null);

    try {
      const res = await fetch('/api/meetings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meetingUrl: meetingUrl.trim(),
          meetingTitle: meetingTitle.trim() || undefined,
          botDisplayName: botDisplayName.trim() || undefined,
          botEmail: botEmail.trim() || undefined,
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
      // 1. Create meeting session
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

      // 2. Upload audio file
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

  const handleRetryMeeting = async (meetingId: string) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/retry`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setStatusMsg({ type: 'success', text: data.message || 'Meeting re-queued' });
        fetchMeetings();
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const handleSaveSegment = async (meetingId: string, segmentIndex: number) => {
    setSavingSegment(true);
    try {
      const res = await fetch(`/api/meetings/${meetingId}/segments/${segmentIndex}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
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
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSavingSegment(false);
    }
  };

  const handleCopyTranscript = () => {
    if (!selectedMeeting?.rawTranscript) return;
    navigator.clipboard.writeText(selectedMeeting.rawTranscript);
    setCopiedTranscript(true);
    setTimeout(() => setCopiedTranscript(false), 2000);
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
            isAdmin={isAdmin}
            meetings={meetings}
            workers={workers}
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
            botEmail={botEmail}
            isEmailVerified={isEmailVerified}
            verifyingEmail={verifyingEmail}
            connectingAccount={connectingAccount}
            loading={loading}
            onVerifyEmail={handleVerifyEmail}
            onConnectAccount={handleConnectAccount}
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
            loading={loading}
          />
        )}

        {activeTab === 'calendar' && (
          <CalendarTab
            workers={workers}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
          />
        )}

        {activeTab === 'intelligence' && (
          <IntelligenceTab
            selectedMeeting={selectedMeeting}
            segments={segments}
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
            copiedTranscript={copiedTranscript}
            onCopyTranscript={handleCopyTranscript}
            onRetryFinalization={handleRetryMeeting}
            loading={loading}
          />
        )}

        {activeTab === 'actions' && (
          <ActionItemsTab
            meetings={meetings}
            onSelectMeeting={setSelectedMeetingId}
            onSwitchTab={setActiveTab}
          />
        )}

        {activeTab === 'operations' && isAdmin && (
          <OperationsTab workers={workers} onRefreshWorkers={fetchWorkers} />
        )}

        {activeTab === 'settings' && isAdmin && (
          <SettingsTab
            apiKey={apiKey}
            setApiKey={setApiKey}
            groqKey={groqKey}
            setGroqKey={setGroqKey}
            botEmail={botEmail}
            setBotEmail={setBotEmail}
            isEmailVerified={isEmailVerified}
            lastVerified={lastVerified}
            verifyingEmail={verifyingEmail}
            connectingAccount={connectingAccount}
            onSaveDeepSeekKey={handleSaveDeepSeekKey}
            onSaveGroqKey={handleSaveGroqKey}
            onVerifyEmail={handleVerifyEmail}
            onConnectAccount={handleConnectAccount}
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
