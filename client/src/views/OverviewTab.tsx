import React from 'react';
import {
  Video,
  Sparkles,
  Bot,
  CheckCircle2,
  RefreshCw,
  Clock,
  ArrowRight,
  Upload,
} from 'lucide-react';
import {
  MeetingSummary,
  PoolCapacitySummary,
  PublicBotIdentityItem,
  TabType,
  WorkerInfo,
  detectPlatformBadge,
} from '../types/meeting';
import { resolveBotStatus } from './MyBotsTab';

interface OverviewTabProps {
  meetings: MeetingSummary[];
  workers: WorkerInfo[];
  myBots: PublicBotIdentityItem[];
  poolCapacity: PoolCapacitySummary | null;
  preferredBotIdentityId: string;
  setPreferredBotIdentityId: (val: string) => void;
  meetingUrl: string;
  setMeetingUrl: (val: string) => void;
  meetingTitle: string;
  setMeetingTitle: (val: string) => void;
  botDisplayName: string;
  setBotDisplayName: (val: string) => void;
  scheduleMode: 'NOW' | 'LATER';
  setScheduleMode: (mode: 'NOW' | 'LATER') => void;
  scheduledDate: string;
  setScheduledDate: (val: string) => void;
  scheduledTime: string;
  setScheduledTime: (val: string) => void;
  timezone: string;
  loading: boolean;
  onDispatch: (e: React.FormEvent) => void;
  onSimulate: () => void;
  onUploadAudioClick: () => void;
  onSelectMeeting: (id: string) => void;
  onSwitchTab: (tab: TabType) => void;
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  meetings,
  workers,
  myBots,
  poolCapacity,
  preferredBotIdentityId,
  setPreferredBotIdentityId,
  meetingUrl,
  setMeetingUrl,
  meetingTitle,
  setMeetingTitle,
  botDisplayName,
  setBotDisplayName,
  scheduleMode,
  setScheduleMode,
  scheduledDate,
  setScheduledDate,
  scheduledTime,
  setScheduledTime,
  timezone,
  loading,
  onDispatch,
  onSimulate,
  onUploadAudioClick,
  onSelectMeeting,
  onSwitchTab,
}) => {
  const totalMeetings = meetings.length;
  const activeSessions = meetings.filter((m) =>
    ['PREPARING', 'JOINING', 'WAITING_FOR_ADMISSION', 'IN_MEETING', 'RECORDING', 'EMPTY_GRACE_PERIOD', 'FINALIZING', 'PROCESSING', 'QUEUED'].includes(
      m.lifecycleState || m.status
    )
  ).length;
  const completedSessions = meetings.filter((m) => (m.lifecycleState || m.status) === 'COMPLETED').length;
  const intelligenceCount = meetings.filter((m) => m.structuredSummary && m.structuredSummary.executiveSummary).length;

  const detectedPlatform = detectPlatformBadge(meetingUrl);

  const readyBots = myBots.filter((b) => {
    const status = resolveBotStatus(b);
    return status === 'READY' || status === 'CONNECTED';
  });
  const availableReadyBots = poolCapacity?.botPool?.available ?? readyBots.length;
  const freeWorkerSlots =
    poolCapacity?.workerPool?.freeSlots ??
    workers.reduce((sum, w) => (w.status !== 'UNHEALTHY' ? sum + Math.max(0, w.maxCapacity - w.capacity) : sum), 0);

  return (
    <div className="space-y-6">
      {/* KPI Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Total Meetings</p>
            <p className="text-2xl font-bold text-slate-900 mt-1">{totalMeetings}</p>
          </div>
          <div className="w-12 h-12 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600">
            <Video className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Active Live</p>
            <p className="text-2xl font-bold text-amber-600 mt-1">{activeSessions}</p>
          </div>
          <div className="w-12 h-12 rounded-xl bg-amber-50 border border-amber-100 flex items-center justify-center text-amber-600">
            <Clock className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">Completed Sessions</p>
            <p className="text-2xl font-bold text-emerald-600 mt-1">{completedSessions}</p>
          </div>
          <div className="w-12 h-12 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center text-emerald-600">
            <CheckCircle2 className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">AI Intelligence Rate</p>
            <p className="text-2xl font-bold text-purple-600 mt-1">
              {totalMeetings > 0 ? `${Math.round((intelligenceCount / totalMeetings) * 100)}%` : '100%'}
            </p>
          </div>
          <div className="w-12 h-12 rounded-xl bg-purple-50 border border-purple-100 flex items-center justify-center text-purple-600">
            <Sparkles className="w-6 h-6" />
          </div>
        </div>
      </div>

      {/* Main Grid: Quick Dispatch & Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Quick Dispatch Card */}
        <div className="lg:col-span-7 bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
          <div className="flex items-center justify-between border-b border-slate-100 pb-4 mb-5">
            <div>
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Video className="w-5 h-5 text-indigo-600" />
                Schedule / Dispatch Meeting Bot
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Dispatches an autonomous Playwright bot to Google Meet, Zoom, or Teams
              </p>
            </div>
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5">
              <button
                type="button"
                onClick={() => setScheduleMode('NOW')}
                className={`px-3 py-1 rounded-md text-xs font-semibold transition-all ${
                  scheduleMode === 'NOW' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Join Now
              </button>
              <button
                type="button"
                onClick={() => setScheduleMode('LATER')}
                className={`px-3 py-1 rounded-md text-xs font-semibold transition-all ${
                  scheduleMode === 'LATER' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Schedule
              </button>
            </div>
          </div>

          {/* My Bot Pool & Worker Capacity Summary */}
          <div className="mb-5 p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                  <Bot className="w-4 h-4 text-indigo-600" />
                  Bot &amp; Worker Capacity
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full font-semibold text-[11px] border ${
                    availableReadyBots > 0
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  Available Ready Bots: {availableReadyBots}
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full font-semibold text-[11px] border ${
                    freeWorkerSlots > 0
                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                      : 'bg-slate-100 text-slate-700 border-slate-200'
                  }`}
                >
                  Worker Slots Free: {freeWorkerSlots}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onSwitchTab('my-bots')}
                className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-indigo-700 hover:bg-indigo-50 font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                My Bots <ArrowRight className="w-3 h-3" />
              </button>
            </div>
            <p className="text-[11px] text-slate-500 mt-2">
              Your personal Google Calendar login stays isolated and is never used as a meeting bot participant.
            </p>
          </div>

          <form onSubmit={onDispatch} className="space-y-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1.5">
                Meeting URL (Meet / Zoom / Teams)
              </label>
              <div className="relative">
                <input
                  type="url"
                  required
                  placeholder="https://meet.google.com/abc-defg-hij"
                  value={meetingUrl}
                  onChange={(e) => setMeetingUrl(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600 text-sm font-mono text-slate-800"
                />
                {detectedPlatform && (
                  <span className="absolute right-3 top-2.5 px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                    {detectedPlatform}
                  </span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Meeting Title</label>
                <input
                  type="text"
                  placeholder="Engineering Sync / Product Review"
                  value={meetingTitle}
                  onChange={(e) => setMeetingTitle(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:border-indigo-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Bot Display Name</label>
                <input
                  type="text"
                  value={botDisplayName}
                  onChange={(e) => setBotDisplayName(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:border-indigo-600"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label htmlFor="preferred-bot-select" className="block text-xs font-semibold text-slate-700">
                  Preferred Bot Account
                </label>
                {readyBots.length === 0 && (
                  <button
                    type="button"
                    onClick={() => onSwitchTab('my-bots')}
                    className="text-[11px] font-semibold text-indigo-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded"
                  >
                    Connect a bot in My Bots
                  </button>
                )}
              </div>
              <select
                id="preferred-bot-select"
                value={preferredBotIdentityId}
                onChange={(e) => setPreferredBotIdentityId(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
              >
                <option value="">Automatic Selection (Fair Rotation)</option>
                {readyBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.displayName}
                    {bot.email ? ` (${bot.email})` : ''}
                  </option>
                ))}
              </select>
            </div>

            {scheduleMode === 'LATER' && (
              <div className="p-3.5 rounded-xl bg-indigo-50/50 border border-indigo-100 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block font-semibold text-indigo-900 mb-1">Scheduled Date</label>
                  <input
                    type="date"
                    required
                    value={scheduledDate}
                    onChange={(e) => setScheduledDate(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-white text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-indigo-900 mb-1">Scheduled Time ({timezone})</label>
                  <input
                    type="time"
                    required
                    value={scheduledTime}
                    onChange={(e) => setScheduledTime(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-white text-xs"
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-2">
              <button
                type="submit"
                disabled={loading}
                className="flex-1 min-w-[140px] px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm transition-all shadow-md shadow-indigo-100 disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {loading ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Video className="w-4 h-4" />}
                {scheduleMode === 'NOW' ? 'Dispatch Bot' : 'Schedule Bot'}
              </button>

              <button
                type="button"
                onClick={onSimulate}
                disabled={loading}
                className="px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                title="Run end-to-end simulation with mock placement transcript"
              >
                <Sparkles className="w-3.5 h-3.5 text-purple-600" />
                Simulate
              </button>

              <button
                type="button"
                onClick={onUploadAudioClick}
                disabled={loading}
                className="px-3.5 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                title="Upload recorded audio file for transcription & summary"
              >
                <Upload className="w-3.5 h-3.5 text-slate-600" />
                Upload Audio
              </button>
            </div>
          </form>
        </div>

        {/* Recent Meetings Panel */}
        <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
              <h2 className="text-base font-bold text-slate-900">Recent Sessions</h2>
              <button
                onClick={() => onSwitchTab('meetings')}
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
              >
                View all ({meetings.length}) <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="space-y-2.5 max-h-[380px] overflow-y-auto">
              {meetings.length === 0 ? (
                <div className="py-12 text-center text-slate-400 text-sm">
                  <p>No meetings recorded yet.</p>
                  <p className="text-xs mt-1 text-slate-400">Dispatch a bot or upload an audio file above.</p>
                </div>
              ) : (
                meetings.slice(0, 6).map((m) => {
                  const state = m.lifecycleState || m.status;
                  const isCompleted = state === 'COMPLETED';
                  const isFailed = state === 'FAILED';
                  return (
                    <div
                      key={m.id}
                      onClick={() => {
                        onSelectMeeting(m.id);
                        onSwitchTab('intelligence');
                      }}
                      className="p-3 rounded-xl border border-slate-100 hover:border-indigo-200 hover:bg-indigo-50/30 transition-all cursor-pointer flex items-center justify-between"
                    >
                      <div className="min-w-0 pr-2">
                        <p className="text-sm font-bold text-slate-900 truncate">{m.meetingTitle}</p>
                        <p className="text-xs text-slate-500 font-mono truncate">{m.meetingUrl}</p>
                        <p className="text-[10px] text-slate-400 mt-0.5">
                          {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} •{' '}
                          {m.platform}
                        </p>
                      </div>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full flex-shrink-0 ${
                          isCompleted
                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                            : isFailed
                            ? 'bg-rose-100 text-rose-800 border border-rose-200'
                            : 'bg-amber-100 text-amber-800 border border-amber-200 animate-pulse'
                        }`}
                      >
                        {state}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="pt-4 border-t border-slate-100 text-xs text-slate-500 flex items-center justify-between">
            <span>Cluster Status: Operational</span>
            <span>Workers: {workers.length} nodes</span>
          </div>
        </div>
      </div>
    </div>
  );
};
