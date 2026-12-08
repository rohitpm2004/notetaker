import React, { useState, useEffect, useMemo } from 'react';
import {
  Calendar,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Clock,
  Video,
  ExternalLink,
  Sliders,
  Unlink,
  Check,
  FileText,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { MeetingSummary, WorkerInfo } from '../types/meeting';
import {
  CalendarCallTab,
  CalendarTimeWindow,
  filterAndPaginateCalendarEvents,
  findLinkedMeetingForEvent,
} from '../lib/calendarEvents';

interface CalendarConnectionData {
  id: string;
  googleEmail: string;
  connectionStatus: string;
  autoJoinEnabled: boolean;
  autoJoinPreferences: {
    allowedProviders: string[];
    excludePersonalKeywords: string[];
    excludePrivateEvents: boolean;
    requireManualApproval: boolean;
    botDisplayName: string;
    joinScope?: 'ALL' | 'ORGANIZED_BY_ME' | 'INVITED_ONLY';
    audienceScope?: 'ALL' | 'INTERNAL_ONLY' | 'EXTERNAL_ONLY';
    recurringPolicy?: 'ALL_INSTANCES' | 'ASK_PER_SERIES' | 'SKIP_RECURRING';
  };
  connectedAt: string;
  lastSyncAt?: string;
  lastError?: string;
}

interface CalendarEventData {
  id: string;
  eventTitle: string;
  eventLocation?: string;
  provider?: string;
  meetingUrl?: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  eventTimezone: string;
  autoJoinEligible: boolean;
  meetingSessionId?: string;
  isAllDay: boolean;
  recurringEventId?: string;
  eventOverride?: 'AUTO' | 'FORCE_JOIN' | 'SKIP';
  assistantInviteStatus?: 'NOT_INVITED' | 'INVITED' | 'EXTERNAL_REQUEST_REQUIRED';
  invitedBotEmail?: string;
  canEmployeeEdit?: boolean;
  recommendedAssistantEmail?: string;
  identityPreview?: {
    mode: string;
    botDisplayName: string;
    botEmail?: string;
    reason: string;
  };
}

interface CalendarTabProps {
  workers: WorkerInfo[];
  meetings?: MeetingSummary[];
  onSelectMeeting?: (id: string) => void;
  onSwitchTab?: (tab: any) => void;
}

const CALENDAR_PAGE_SIZE = 10;

export const CalendarTab: React.FC<CalendarTabProps> = ({
  workers,
  meetings = [],
  onSelectMeeting,
  onSwitchTab,
}) => {
  const [loading, setLoading] = useState(true);
  const [connection, setConnection] = useState<CalendarConnectionData | null>(null);
  const [events, setEvents] = useState<CalendarEventData[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [callTab, setCallTab] = useState<CalendarCallTab>('future');
  const [futureWindow, setFutureWindow] = useState<CalendarTimeWindow>('all');
  const [pastWindow, setPastWindow] = useState<CalendarTimeWindow>('all');
  const [page, setPage] = useState(1);

  // Auto-join local settings state (OFF by default until employee opts in)
  const [autoJoinEnabled, setAutoJoinEnabled] = useState(false);
  const [allowedProviders, setAllowedProviders] = useState<string[]>(['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS']);
  const [excludePrivate, setExcludePrivate] = useState(true);
  const [botDisplayName, setBotDisplayName] = useState('Sampark Saathi AI Meeting Assistant');
  const [joinScope, setJoinScope] = useState<'ALL' | 'ORGANIZED_BY_ME' | 'INVITED_ONLY'>('ALL');
  const [audienceScope, setAudienceScope] = useState<'ALL' | 'INTERNAL_ONLY' | 'EXTERNAL_ONLY'>('ALL');
  const [recurringPolicy, setRecurringPolicy] = useState<'ALL_INSTANCES' | 'ASK_PER_SERIES' | 'SKIP_RECURRING'>('ALL_INSTANCES');
  const [keywordInput, setKeywordInput] = useState('');
  const [excludedKeywords, setExcludedKeywords] = useState<string[]>(['lunch', 'doctor', 'personal', 'dentist']);
  const [savingSettings, setSavingSettings] = useState(false);

  // Load calendar connection & events
  const loadData = async () => {
    try {
      setLoading(true);
      const connRes = await fetch('/api/calendar/connections');
      const connJson = await connRes.json();
      if (connJson.connected && connJson.connection) {
        setConnection(connJson.connection);
        setAutoJoinEnabled(Boolean(connJson.connection.autoJoinEnabled));
        if (connJson.connection.autoJoinPreferences) {
          setAllowedProviders(connJson.connection.autoJoinPreferences.allowedProviders || ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS']);
          setExcludePrivate(connJson.connection.autoJoinPreferences.excludePrivateEvents ?? true);
          setBotDisplayName(connJson.connection.autoJoinPreferences.botDisplayName || 'Sampark Saathi AI Meeting Assistant');
          setExcludedKeywords(connJson.connection.autoJoinPreferences.excludePersonalKeywords || ['lunch', 'doctor', 'personal']);
          setJoinScope(connJson.connection.autoJoinPreferences.joinScope || 'ALL');
          setAudienceScope(connJson.connection.autoJoinPreferences.audienceScope || 'ALL');
          setRecurringPolicy(connJson.connection.autoJoinPreferences.recurringPolicy || 'ALL_INSTANCES');
        }
        // Fetch synchronized events
        const evtRes = await fetch('/api/calendar/events');
        const evtJson = await evtRes.json();
        setEvents(evtJson.events || []);
      } else {
        setConnection(null);
        setEvents([]);
      }
    } catch (err: any) {
      console.warn('Failed to load calendar info:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    // Check URL query for post-auth success redirect
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('calendar_connected') === 'true') {
      setStatusMsg({ type: 'success', text: 'Google Calendar successfully connected and initialized!' });
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);

  const activeWindow = callTab === 'future' ? futureWindow : pastWindow;
  const paginatedView = useMemo(
    () =>
      filterAndPaginateCalendarEvents(events, {
        tab: callTab,
        windowFilter: activeWindow,
        page,
        pageSize: CALENDAR_PAGE_SIZE,
      }),
    [events, callTab, activeWindow, page]
  );

  useEffect(() => {
    if (page !== paginatedView.currentPage) {
      setPage(paginatedView.currentPage);
    }
  }, [page, paginatedView.currentPage]);

  const handleConnect = async () => {
    try {
      const res = await fetch('/api/calendar/google/connect');
      const json = await res.json();
      if (json.url) {
        window.location.href = json.url;
      } else {
        setStatusMsg({ type: 'error', text: json.error || 'Failed to initialize Google OAuth' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message || 'Error connecting to Google Calendar' });
    }
  };

  const handleDisconnect = async () => {
    if (!connection) return;
    if (!window.confirm('Disconnect your Google Calendar OAuth? Dedicated organization bot identities will remain unaffected.')) return;
    try {
      const res = await fetch(`/api/calendar/connections/${connection.id}`, { method: 'DELETE' });
      if (res.ok) {
        setConnection(null);
        setEvents([]);
        setStatusMsg({ type: 'success', text: 'Google Calendar disconnected. Bot pool identities were preserved.' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    }
  };

  const handleInviteAssistant = async (evt: CalendarEventData) => {
    try {
      const res = await fetch(`/api/calendar/events/${evt.id}/invite-assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantEmail: evt.recommendedAssistantEmail }),
      });
      const json = await res.json();
      if (res.status === 403 && json.requiresWriteScope && json.upgradeUrl) {
        setStatusMsg({ type: 'error', text: 'Granting calendar write permission to send invite...' });
        window.location.href = json.upgradeUrl;
        return;
      }
      if (json.invited) {
        setStatusMsg({ type: 'success', text: json.message });
        await loadData();
      } else {
        setStatusMsg({ type: 'error', text: json.message || json.error || 'Could not invite assistant.' });
        await loadData();
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    }
  };

  const handleSyncNow = async () => {
    if (!connection) return;
    try {
      setSyncing(true);
      const res = await fetch(`/api/calendar/sync/${connection.id}`, { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        setStatusMsg({ type: 'success', text: `Sync complete! Synced ${json.syncedCount} events.` });
        await loadData();
      } else {
        setStatusMsg({ type: 'error', text: json.error || 'Sync failed.' });
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSyncing(false);
    }
  };

  const handleSaveSettings = async () => {
    if (!connection) return;
    try {
      setSavingSettings(true);
      const res = await fetch('/api/calendar/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connectionId: connection.id,
          autoJoinEnabled,
          preferences: {
            allowedProviders,
            excludePersonalKeywords: excludedKeywords,
            excludePrivateEvents: excludePrivate,
            requireManualApproval: false,
            botDisplayName,
            joinScope,
            audienceScope,
            recurringPolicy,
          },
        }),
      });
      if (res.ok) {
        setStatusMsg({ type: 'success', text: 'Auto-join preferences saved successfully!' });
        await loadData();
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setSavingSettings(false);
    }
  };

  const handleEventOverride = async (
    evt: CalendarEventData,
    override: 'AUTO' | 'FORCE_JOIN' | 'SKIP',
    applyToSeries = false
  ) => {
    try {
      const res = await fetch(`/api/calendar/events/${evt.id}/override`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ override, applyToSeries }),
      });
      if (res.ok) {
        setStatusMsg({
          type: 'success',
          text: applyToSeries ? `Applied "${override}" to recurring series.` : `Updated "${evt.eventTitle}" -> ${override}.`,
        });
        await loadData();
      }
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    }
  };

  const addKeyword = () => {
    const trimmed = keywordInput.trim().toLowerCase();
    if (trimmed && !excludedKeywords.includes(trimmed)) {
      setExcludedKeywords([...excludedKeywords, trimmed]);
      setKeywordInput('');
    }
  };

  const removeKeyword = (kw: string) => {
    setExcludedKeywords(excludedKeywords.filter((k) => k !== kw));
  };

  const totalWorkers = workers.length || 2;
  const busyWorkers = workers.filter((w) => w.status === 'BUSY').length;
  const idleWorkers = totalWorkers - busyWorkers;

  return (
    <div className="space-y-6">
      {/* Status feedback */}
      {statusMsg && (
        <div
          className={`p-4 rounded-xl flex items-center justify-between shadow-sm border ${
            statusMsg.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMsg.type === 'success' ? <CheckCircle2 className="w-5 h-5 text-emerald-600" /> : <AlertCircle className="w-5 h-5 text-rose-600" />}
            <span className="text-sm font-medium">{statusMsg.text}</span>
          </div>
          <button onClick={() => setStatusMsg(null)} className="text-xs font-semibold uppercase hover:underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Top Banner: Worker Capacity Preview */}
      <div className="bg-slate-900 text-white rounded-2xl p-6 shadow-md flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"></span>
            <span className="text-xs font-bold uppercase tracking-wider text-emerald-400">Autonomous Meeting Dispatch Engine</span>
          </div>
          <h2 className="text-xl font-bold">Google Calendar Intelligent Assistant</h2>
          <p className="text-sm text-slate-300 mt-1">
            Sampark Saathi monitors your calendar, pre-warms dedicated browser environments, and automatically joins eligible meetings.
          </p>
        </div>
        <div className="flex items-center gap-4 bg-slate-800/80 px-4 py-3 rounded-xl border border-slate-700">
          <div className="text-center">
            <div className="text-2xl font-bold text-white">{idleWorkers} / {totalWorkers}</div>
            <div className="text-xs text-slate-400 font-medium">Workers Idle</div>
          </div>
          <div className="w-px h-8 bg-slate-700" />
          <div className="text-center">
            <div className="text-2xl font-bold text-emerald-400">{events.filter((e) => e.autoJoinEligible).length}</div>
            <div className="text-xs text-slate-400 font-medium">Auto-Join Calls</div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Connection Status & Auto-Join Settings */}
        <div className="space-y-6 lg:col-span-1">
          {/* Connection Card */}
          <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm">
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2 mb-4">
              <Calendar className="w-5 h-5 text-indigo-600" />
              Connected Google Account
            </h3>

            {loading ? (
              <div className="py-8 text-center text-slate-400 text-sm">Checking connection status...</div>
            ) : connection ? (
              <div className="space-y-4">
                <div className="p-3 bg-indigo-50/70 border border-indigo-100 rounded-xl">
                  <div className="text-xs text-indigo-600 font-semibold uppercase tracking-wider">Active Connection</div>
                  <div className="text-sm font-bold text-slate-900 mt-0.5 truncate">{connection.googleEmail}</div>
                  <div className="flex items-center gap-2 mt-2 text-xs text-slate-500">
                    <span className="inline-flex items-center gap-1 text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-full font-medium">
                      <Check className="w-3 h-3" /> Healthy
                    </span>
                    <span>Last sync: {connection.lastSyncAt ? new Date(connection.lastSyncAt).toLocaleTimeString() : 'Just now'}</span>
                  </div>
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={handleSyncNow}
                    disabled={syncing}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-semibold transition-colors disabled:opacity-50"
                  >
                    <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
                    {syncing ? 'Syncing...' : 'Sync Now'}
                  </button>
                  <button
                    onClick={handleDisconnect}
                    className="inline-flex items-center justify-center px-3 py-2 border border-rose-200 text-rose-600 hover:bg-rose-50 rounded-lg text-sm font-semibold transition-colors"
                  >
                    <Unlink className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="text-center py-6 space-y-3">
                <p className="text-sm text-slate-500">
                  Connect your Google Calendar once to allow Sampark Saathi to discover and join your meetings autonomously.
                </p>
                <button
                  onClick={handleConnect}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-sm font-semibold shadow-sm transition-all"
                >
                  <Calendar className="w-4 h-4" />
                  Connect Google Calendar
                </button>
              </div>
            )}
          </div>

          {/* Preferences Card */}
          {connection && (
            <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm space-y-4">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Sliders className="w-5 h-5 text-indigo-600" />
                Auto-Join Preferences
              </h3>

              {/* Master Switch */}
              <div className="flex items-center justify-between p-3 bg-slate-50 rounded-xl border border-slate-100">
                <div>
                  <div className="text-sm font-bold text-slate-900">Auto-Join Work Calls</div>
                  <div className="text-xs text-slate-500">Bot joins automatically at scheduled time</div>
                </div>
                <input
                  type="checkbox"
                  checked={autoJoinEnabled}
                  onChange={(e) => setAutoJoinEnabled(e.target.checked)}
                  className="w-5 h-5 accent-indigo-600 cursor-pointer rounded"
                />
              </div>

              {/* Allowed Providers */}
              <div>
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-2">Supported Platforms</label>
                <div className="space-y-1.5 text-sm">
                  {['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'].map((p) => (
                    <label key={p} className="flex items-center gap-2 text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowedProviders.includes(p)}
                        onChange={(e) => {
                          if (e.target.checked) setAllowedProviders([...allowedProviders, p]);
                          else setAllowedProviders(allowedProviders.filter((x) => x !== p));
                        }}
                        className="w-4 h-4 accent-indigo-600 rounded"
                      />
                      <span>{p === 'GOOGLE_MEET' ? 'Google Meet' : p === 'ZOOM' ? 'Zoom Meetings' : 'Microsoft Teams'}</span>
                    </label>
                  ))}
                </div>
              </div>

              {/* Scope & Audience Filters */}
              <div className="space-y-2.5">
                <div>
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-1">Which Meetings</label>
                  <select
                    value={joinScope}
                    onChange={(e) => setJoinScope(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg text-xs bg-white"
                  >
                    <option value="ALL">All eligible meetings</option>
                    <option value="ORGANIZED_BY_ME">Only meetings I organize</option>
                    <option value="INVITED_ONLY">Only meetings where I am invited</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-1">Audience Filter</label>
                  <select
                    value={audienceScope}
                    onChange={(e) => setAudienceScope(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg text-xs bg-white"
                  >
                    <option value="ALL">Internal &amp; External calls</option>
                    <option value="INTERNAL_ONLY">Internal company domain only</option>
                    <option value="EXTERNAL_ONLY">External participant calls only</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-1">Recurring Events</label>
                  <select
                    value={recurringPolicy}
                    onChange={(e) => setRecurringPolicy(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg text-xs bg-white"
                  >
                    <option value="ALL_INSTANCES">Join recurring occurrences</option>
                    <option value="SKIP_RECURRING">Skip recurring meetings by default</option>
                  </select>
                </div>
              </div>

              {/* Bot Display Name */}
              <div>
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-1">Bot In-Meeting Display Name</label>
                <input
                  type="text"
                  value={botDisplayName}
                  onChange={(e) => setBotDisplayName(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Exclude Private Events */}
              <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={excludePrivate}
                  onChange={(e) => setExcludePrivate(e.target.checked)}
                  className="w-4 h-4 accent-indigo-600 rounded"
                />
                <span>Exclude private & confidential meetings</span>
              </label>

              {/* Excluded Keywords */}
              <div>
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block mb-1">Blacklisted Keywords (Skip)</label>
                <div className="flex gap-2 mb-2">
                  <input
                    type="text"
                    value={keywordInput}
                    onChange={(e) => setKeywordInput(e.target.value)}
                    placeholder="e.g. dentist, interview"
                    className="flex-1 px-3 py-1.5 border border-slate-200 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addKeyword();
                      }
                    }}
                  />
                  <button
                    onClick={addKeyword}
                    type="button"
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold rounded-lg"
                  >
                    Add
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {excludedKeywords.map((kw) => (
                    <span key={kw} className="inline-flex items-center gap-1 bg-slate-100 px-2 py-0.5 rounded text-xs text-slate-700">
                      {kw}
                      <button onClick={() => removeKeyword(kw)} className="text-slate-400 hover:text-slate-600 font-bold">×</button>
                    </span>
                  ))}
                </div>
              </div>

              <button
                onClick={handleSaveSettings}
                disabled={savingSettings}
                className="w-full mt-4 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold rounded-lg transition-colors disabled:opacity-50"
              >
                {savingSettings ? 'Saving...' : 'Save Preferences'}
              </button>
            </div>
          )}
        </div>

        {/* Right Column: Synchronized Calendar Calls */}
        <div className="lg:col-span-2 space-y-4">
          <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Clock className="w-5 h-5 text-indigo-600" />
                  {callTab === 'future' ? 'Future Synchronized Calls' : 'Past Synchronized Calls'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {callTab === 'future'
                    ? 'Showing upcoming and live meetings sorted soonest first (up to 100 days). Times displayed in your local timezone.'
                    : 'Showing completed meetings sorted newest first. Open any recorded call directly in Intelligence.'}
                </p>
              </div>
              <span className="text-xs font-semibold bg-slate-100 text-slate-600 px-2.5 py-1 rounded-full self-start sm:self-center">
                {paginatedView.filteredCount} {callTab === 'future' ? 'Future' : 'Past'} Calls
              </span>
            </div>

            {/* Two Tabs (Future vs Past) + Time Slot Filter */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 mb-2 border-b border-slate-100">
              <div role="tablist" aria-label="Calendar call timeframe" className="inline-flex rounded-xl bg-slate-100 p-1 self-start">
                <button
                  type="button"
                  role="tab"
                  aria-selected={callTab === 'future'}
                  onClick={() => {
                    setCallTab('future');
                    setPage(1);
                  }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    callTab === 'future'
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Future Calls
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                      callTab === 'future' ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {paginatedView.futureCount}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={callTab === 'past'}
                  onClick={() => {
                    setCallTab('past');
                    setPage(1);
                  }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                    callTab === 'past'
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Past Calls
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                      callTab === 'past' ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {paginatedView.pastCount}
                  </span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Time Slot:</span>
                {callTab === 'future' ? (
                  <select
                    aria-label="Future time slot filter"
                    value={futureWindow}
                    onChange={(e) => {
                      setFutureWindow(e.target.value as CalendarTimeWindow);
                      setPage(1);
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700"
                  >
                    <option value="all">All Future (Next 100 Days)</option>
                    <option value="10d">Next 10 Days</option>
                    <option value="30d">Next 30 Days</option>
                  </select>
                ) : (
                  <select
                    aria-label="Past time slot filter"
                    value={pastWindow}
                    onChange={(e) => {
                      setPastWindow(e.target.value as CalendarTimeWindow);
                      setPage(1);
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700"
                  >
                    <option value="all">All Past Calls</option>
                    <option value="10d">Last 10 Days</option>
                    <option value="30d">Last 30 Days</option>
                  </select>
                )}
              </div>
            </div>

            {loading ? (
              <div className="py-12 text-center text-slate-400 text-sm">Loading synchronized calendar events...</div>
            ) : paginatedView.pageItems.length === 0 ? (
              <div className="py-12 text-center space-y-2.5">
                <Calendar className="w-10 h-10 text-slate-300 mx-auto" />
                <div className="text-sm font-semibold text-slate-700">
                  {callTab === 'future' ? 'No Upcoming Calls Found' : 'No Past Calls Found'}
                </div>
                <p className="text-xs text-slate-400 max-w-sm mx-auto">
                  {!connection
                    ? 'Connect your Google Calendar above to populate your meeting schedule.'
                    : callTab === 'future'
                    ? 'No upcoming meetings match this time window.'
                    : 'No past meetings match this time window.'}
                </p>
                {connection && callTab === 'future' && paginatedView.pastCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setCallTab('past');
                      setPage(1);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors cursor-pointer"
                  >
                    View Past Calls ({paginatedView.pastCount})
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="divide-y divide-slate-100">
                  {paginatedView.pageItems.map((evt) => {
                    const startDate = new Date(evt.scheduledStartAt);
                    const endDate = new Date(evt.scheduledEndAt || evt.scheduledStartAt);
                    const nowMs = paginatedView.evaluatedAtMs;
                    const isFuture = endDate.getTime() >= nowMs;
                    const isLive = startDate.getTime() <= nowMs && endDate.getTime() >= nowMs;
                    const linkedMeeting = findLinkedMeetingForEvent(evt, meetings);
                    const targetMeetingId = evt.meetingSessionId || linkedMeeting?.id;
                    const timeStr = startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    const dateStr = startDate.toLocaleDateString([], { month: 'short', day: 'numeric', weekday: 'short' });

                    return (
                      <div key={evt.id} className="py-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-slate-900">{evt.eventTitle}</span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                isLive
                                  ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                  : isFuture
                                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                  : 'bg-slate-100 text-slate-500'
                              }`}
                            >
                              {isLive ? 'Live Now' : isFuture ? 'Upcoming' : 'Past'}
                            </span>
                          {evt.provider && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-100">
                              <Video className="w-3 h-3" />
                              {evt.provider === 'GOOGLE_MEET' ? 'Google Meet' : evt.provider === 'ZOOM' ? 'Zoom' : 'Teams'}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                          <span className="font-medium text-slate-700">{dateStr} at {timeStr}</span>
                          {evt.meetingUrl && (
                            <a
                              href={evt.meetingUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-indigo-600 hover:underline inline-flex items-center gap-0.5 truncate max-w-xs"
                            >
                              {evt.meetingUrl.replace(/^https?:\/\//, '')}
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                        </div>
                        {evt.identityPreview && evt.meetingUrl && (
                          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                            <span
                              className={`px-2 py-0.5 rounded font-semibold ${
                                evt.identityPreview.mode === 'DEDICATED_ACCOUNT'
                                  ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                  : evt.identityPreview.mode === 'BLOCKED_AUTH_REQUIRED'
                                  ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                  : 'bg-amber-50 text-amber-700 border border-amber-200'
                              }`}
                              title={evt.identityPreview.reason}
                            >
                              {evt.identityPreview.mode === 'DEDICATED_ACCOUNT'
                                ? `Dedicated: ${evt.identityPreview.botDisplayName}`
                                : evt.identityPreview.mode === 'BLOCKED_AUTH_REQUIRED'
                                ? 'Auth Required: Dedicated Bot Needed'
                                : `Guest Best-Effort: ${evt.identityPreview.botDisplayName}`}
                            </span>
                            {evt.assistantInviteStatus === 'INVITED' && evt.invitedBotEmail && (
                              <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                                Invited ({evt.invitedBotEmail})
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 self-end sm:self-center">
                        {evt.meetingUrl && isFuture && (
                          <select
                            aria-label={`Override for ${evt.eventTitle}`}
                            value={evt.eventOverride || 'AUTO'}
                            onChange={(e) => handleEventOverride(evt, e.target.value as any, false)}
                            className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-semibold text-slate-700"
                          >
                            <option value="AUTO">Rule: Auto</option>
                            <option value="FORCE_JOIN">Force Join</option>
                            <option value="SKIP">Skip Meeting</option>
                          </select>
                        )}
                        {evt.meetingUrl && evt.recurringEventId && isFuture && (
                          <button
                            type="button"
                            onClick={() => handleEventOverride(evt, 'SKIP', true)}
                            className="px-2 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] font-medium text-slate-600"
                            title="Skip all occurrences in this recurring series"
                          >
                            Skip Series
                          </button>
                        )}
                        {evt.meetingUrl && evt.assistantInviteStatus !== 'INVITED' && evt.recommendedAssistantEmail && isFuture && (
                          evt.canEmployeeEdit ? (
                            <button
                              type="button"
                              onClick={() => handleInviteAssistant(evt)}
                              className="px-2.5 py-1 rounded-full text-xs font-semibold bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 transition-colors cursor-pointer"
                            >
                              Invite Assistant
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard?.writeText(evt.recommendedAssistantEmail || '');
                                setStatusMsg({
                                  type: 'success',
                                  text: `External meeting: copied ${evt.recommendedAssistantEmail}. Ask the organizer to add this assistant.`,
                                });
                              }}
                              className="px-2.5 py-1 rounded-full text-xs font-medium bg-slate-50 hover:bg-slate-100 text-slate-600 border border-slate-200 transition-colors cursor-pointer"
                              title={`External event: request organizer to invite ${evt.recommendedAssistantEmail}`}
                            >
                              Copy Assistant Email
                            </button>
                          )
                        )}
                        {targetMeetingId ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (onSelectMeeting && onSwitchTab) {
                                onSelectMeeting(targetMeetingId);
                                onSwitchTab('intelligence');
                              }
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold bg-purple-100 hover:bg-purple-200 text-purple-800 border border-purple-200 transition-colors cursor-pointer"
                            title="Open summary, transcript & video/audio in Intelligence"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            {isFuture ? 'Bot Scheduled · View Notes' : 'Summary, Transcript & Media'}
                          </button>
                        ) : evt.autoJoinEligible ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3" /> {isFuture ? 'Auto-Join Active' : 'No Session Recorded'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-500 border border-slate-200">
                            {evt.meetingUrl ? 'Auto-Join Paused' : 'No Meeting Link'}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
                </div>

                {/* Pagination Bar */}
                {paginatedView.totalPages > 1 && (
                  <div className="mt-4 pt-4 border-t border-slate-100 flex items-center justify-between gap-3">
                    <span className="text-xs text-slate-500">
                      Page <span className="font-bold text-slate-800">{paginatedView.currentPage}</span> of{' '}
                      <span className="font-bold text-slate-800">{paginatedView.totalPages}</span> ({paginatedView.filteredCount} calls)
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={paginatedView.currentPage <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-slate-700 cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" /> Previous
                      </button>
                      <button
                        type="button"
                        disabled={paginatedView.currentPage >= paginatedView.totalPages}
                        onClick={() => setPage((p) => Math.min(paginatedView.totalPages, p + 1))}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-semibold text-slate-700 cursor-pointer"
                      >
                        Next <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
