import React, { useEffect, useState } from 'react';
import { Key, Shield, Save, Bot, RefreshCw, Unlink, CheckCircle2, AlertCircle, Activity } from 'lucide-react';
import type { JoinMetrics, OrgJoinStrategy } from '../types/meeting';

interface BotIdentityItem {
  id: string;
  displayName: string;
  email?: string;
  workspaceDomain?: string;
  platform?: 'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS';
  authType?: string;
  profileDir?: string;
  maxConcurrentSessions?: number;
  activeSessionCount?: number;
  assignedWorkerId?: string;
  authStatus: 'UNCONFIGURED' | 'VALID' | 'EXPIRED' | 'REVOKED';
  activeSessionId?: string;
  isEnabled: boolean;
  hasCredentials: boolean;
  lastVerifiedAt?: string;
}

type CanonicalJoinStrategy = 'GUEST_FIRST' | 'AUTHENTICATED_FIRST' | 'GUEST_ONLY' | 'AUTHENTICATED_ONLY';

function normalizeUiJoinStrategy(s?: OrgJoinStrategy): CanonicalJoinStrategy {
  switch (s) {
    case 'GUEST_FIRST':
    case 'GUEST_FIRST_HYBRID':
      return 'GUEST_FIRST';
    case 'GUEST_ONLY':
      return 'GUEST_ONLY';
    case 'AUTHENTICATED_ONLY':
      return 'AUTHENTICATED_ONLY';
    case 'AUTHENTICATED_FIRST':
    case 'DEDICATED_FIRST':
    default:
      return 'AUTHENTICATED_FIRST';
  }
}

interface OrgPolicyState {
  defaultCaptureProvider: 'SELF_HOSTED' | 'RECALL' | 'GOOGLE_MEET_NATIVE';
  joinStrategy: CanonicalJoinStrategy;
  allowGuestFallback: boolean;
  assistantGroupEmail?: string;
}

interface DeadLetterEventItem {
  eventId: string;
  source: string;
  eventType: string;
  status: string;
  attemptCount: number;
  lastError?: string;
  receivedAt: string;
}

interface BotAuditEntry {
  id?: number;
  botIdentityId: string;
  actorUserId: string;
  action: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

interface SettingsTabProps {
  apiKey: string;
  setApiKey: (val: string) => void;
  groqKey: string;
  setGroqKey: (val: string) => void;
  botEmail: string;
  setBotEmail: (val: string) => void;
  isEmailVerified: boolean;
  lastVerified: string | null;
  verifyingEmail: boolean;
  connectingAccount: boolean;
  onSaveDeepSeekKey: (e: React.FormEvent) => void;
  onSaveGroqKey: (e: React.FormEvent) => void;
  onVerifyEmail: () => void;
  onConnectAccount: () => void;
}

export const SettingsTab: React.FC<SettingsTabProps> = ({
  apiKey,
  setApiKey,
  groqKey,
  setGroqKey,
  onSaveDeepSeekKey,
  onSaveGroqKey,
}) => {
  const [identities, setIdentities] = useState<BotIdentityItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<BotAuditEntry[]>([]);
  const [emailInputs, setEmailInputs] = useState<Record<string, string>>({});
  const [profileDirInputs, setProfileDirInputs] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [orgPolicy, setOrgPolicy] = useState<OrgPolicyState>({
    defaultCaptureProvider: 'SELF_HOSTED',
    joinStrategy: 'AUTHENTICATED_FIRST',
    allowGuestFallback: false,
    assistantGroupEmail: '',
  });
  const [joinMetrics, setJoinMetrics] = useState<JoinMetrics | null>(null);
  const [providerStatus, setProviderStatus] = useState<Array<{ name: string; configured: boolean }>>([]);
  const [deadLetters, setDeadLetters] = useState<DeadLetterEventItem[]>([]);
  const [newPlatform, setNewPlatform] = useState<'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS'>('ZOOM');
  const [newBotName, setNewBotName] = useState('');
  const [newBotEmail, setNewBotEmail] = useState('');

  const loadIdentities = async () => {
    try {
      const [idRes, polRes, dlRes, metricsRes] = await Promise.all([
        fetch('/api/bot/identities'),
        fetch('/api/admin/policy'),
        fetch('/api/admin/webhooks/dead-letter'),
        fetch('/api/admin/join-metrics'),
      ]);
      if (idRes.ok) {
        const data = await idRes.json();
        const list: BotIdentityItem[] = data.identities || [];
        setIdentities(list);
        setAuditLogs(data.auditLogs || []);
        const nextEmails: Record<string, string> = {};
        const nextProfiles: Record<string, string> = {};
        list.forEach((b) => {
          nextEmails[b.id] = b.email || '';
          nextProfiles[b.id] = b.profileDir || '';
        });
        setEmailInputs((prev) => ({ ...nextEmails, ...prev }));
        setProfileDirInputs((prev) => ({ ...nextProfiles, ...prev }));
      }
      if (polRes.ok) {
        const pData = await polRes.json();
        if (pData.policy) {
          setOrgPolicy({
            defaultCaptureProvider: pData.policy.defaultCaptureProvider || 'SELF_HOSTED',
            joinStrategy: normalizeUiJoinStrategy(pData.policy.joinStrategy),
            allowGuestFallback: Boolean(pData.policy.allowGuestFallback),
            assistantGroupEmail: pData.policy.assistantGroupEmail || '',
          });
        }
        setProviderStatus(pData.providers || []);
      }
      if (dlRes.ok) {
        const dData = await dlRes.json();
        setDeadLetters(dData.events || []);
      }
      if (metricsRes.ok) {
        const mData = await metricsRes.json();
        setJoinMetrics(mData);
      }
    } catch {}
  };

  const handleSaveOrgPolicy = async () => {
    setMsg(null);
    try {
      const res = await fetch('/api/admin/policy', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(orgPolicy),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save org policy');
      setMsg({ type: 'success', text: 'Organization capture & guest policy updated.' });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  const handleAddPlatformBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBotName.trim()) return;
    try {
      const res = await fetch('/api/bot/identities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: newBotName.trim(),
          email: newBotEmail.trim() || undefined,
          platform: newPlatform,
          maxConcurrentSessions: 1,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to register bot');
      setNewBotName('');
      setNewBotEmail('');
      setMsg({ type: 'success', text: `Registered ${newPlatform} bot identity.` });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  const handleReplayWebhook = async (eventId: string) => {
    try {
      const res = await fetch(`/api/admin/webhooks/${encodeURIComponent(eventId)}/replay`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Replay failed');
      setMsg({ type: 'success', text: `Replayed webhook ${eventId}.` });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  useEffect(() => {
    loadIdentities();
  }, []);

  const handleSaveIdentityMeta = async (bot: BotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const res = await fetch('/api/bot/identities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: bot.id,
          displayName: bot.displayName,
          email: emailInputs[bot.id] || '',
          profileDir: profileDirInputs[bot.id] ?? bot.profileDir ?? '',
          assignedWorkerId: bot.assignedWorkerId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save identity');
      setMsg({ type: 'success', text: `Saved ${bot.displayName} configuration.` });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleAuthenticateBot = async (bot: BotIdentityItem) => {
    const email = (emailInputs[bot.id] || bot.email || '').trim();
    if (!email || !email.includes('@')) {
      setMsg({ type: 'error', text: `Enter a dedicated Workspace email for ${bot.displayName} first.` });
      return;
    }
    setBusyId(bot.id);
    setMsg({ type: 'success', text: `Opening isolated Chrome window to sign in dedicated bot ${email}...` });
    try {
      const res = await fetch(`/api/bot/identities/${bot.id}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Bot authentication failed');
      setMsg({ type: 'success', text: data.message || `Authenticated ${email}` });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleVerifyBot = async (bot: BotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const res = await fetch(`/api/bot/identities/${bot.id}/verify`, { method: 'POST' });
      const data = await res.json();
      setMsg({ type: res.ok && data.verified ? 'success' : 'error', text: data.message || 'Verification checked.' });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeBot = async (bot: BotIdentityItem) => {
    if (!window.confirm(`Revoke stored credentials for ${bot.displayName}? Employee calendars remain untouched.`)) return;
    setBusyId(bot.id);
    try {
      const res = await fetch(`/api/bot/identities/${bot.id}/revoke`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to revoke');
      setMsg({ type: 'success', text: `Revoked credentials for ${bot.displayName}.` });
      await loadIdentities();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* API Keys Configuration */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-6">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Key className="w-5 h-5 text-indigo-600" />
            AI Intelligence &amp; Transcription API Keys
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Configure runtime API keys for DeepSeek summarization and Groq Whisper transcription
          </p>
        </div>

        <form onSubmit={onSaveDeepSeekKey} className="space-y-2">
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">DeepSeek API Key</label>
          <div className="flex gap-2">
            <input
              type="password"
              placeholder="sk-..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className="flex-1 px-3.5 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:border-indigo-600"
            />
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs flex items-center gap-1.5 transition-colors"
            >
              <Save className="w-4 h-4" /> Save
            </button>
          </div>
        </form>

        <form onSubmit={onSaveGroqKey} className="space-y-2 pt-2 border-t border-slate-100">
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">Groq Whisper API Key</label>
          <div className="flex gap-2">
            <input
              type="password"
              placeholder="gsk_..."
              value={groqKey}
              onChange={(e) => setGroqKey(e.target.value)}
              className="flex-1 px-3.5 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:border-indigo-600"
            />
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs flex items-center gap-1.5 transition-colors"
            >
              <Save className="w-4 h-4" /> Save
            </button>
          </div>
        </form>
      </div>

      {/* Organization Capture Provider & Identity Policy */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Shield className="w-5 h-5 text-indigo-600" />
            Organization Capture Provider &amp; Admission Policy
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Self-hosted bot engine is primary (no external keys required). Recall &amp; Google Native GA are optional adapters.
          </p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
              Default Capture Provider
            </label>
            <select
              value={orgPolicy.defaultCaptureProvider}
              onChange={(e) =>
                setOrgPolicy({ ...orgPolicy, defaultCaptureProvider: e.target.value as OrgPolicyState['defaultCaptureProvider'] })
              }
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-semibold bg-white"
            >
              <option value="SELF_HOSTED">Self-Hosted Bot Engine (Primary)</option>
              <option value="RECALL">Recall.ai Managed Bots (Requires RECALL_API_KEY)</option>
              <option value="GOOGLE_MEET_NATIVE">Google Meet REST API v2 (GA Workspace)</option>
            </select>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mt-3 mb-1">
              Meeting Join Strategy
            </label>
            <select
              value={orgPolicy.joinStrategy}
              onChange={(e) => {
                const nextStrategy = e.target.value as CanonicalJoinStrategy;
                setOrgPolicy({
                  ...orgPolicy,
                  joinStrategy: nextStrategy,
                  allowGuestFallback:
                    nextStrategy === 'GUEST_FIRST' || nextStrategy === 'GUEST_ONLY'
                      ? true
                      : nextStrategy === 'AUTHENTICATED_ONLY'
                      ? false
                      : orgPolicy.allowGuestFallback,
                });
              }}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-semibold bg-white"
            >
              <option value="AUTHENTICATED_FIRST">Authenticated Bot First (Dedicated Pool → Optional Guest Fallback)</option>
              <option value="GUEST_FIRST">Guest First (User&apos;s Assistant → Dedicated Bot Escalation)</option>
              <option value="GUEST_ONLY">Guest Only (User&apos;s Assistant, Never Escalates)</option>
              <option value="AUTHENTICATED_ONLY">Authenticated Only (Strict Dedicated Bot Pool)</option>
            </select>
            <p className="text-[11px] text-slate-500 mt-1">
              {orgPolicy.joinStrategy === 'GUEST_FIRST'
                ? "Enters free as \"<FirstName>'s Assistant\" and escalates once to a dedicated bot if guest entry is rejected."
                : orgPolicy.joinStrategy === 'GUEST_ONLY'
                ? "Always joins as \"<FirstName>'s Assistant\" without escalating to dedicated bot accounts."
                : orgPolicy.joinStrategy === 'AUTHENTICATED_ONLY'
                ? 'Strictly requires an authenticated dedicated bot; never falls back to guest entry.'
                : 'Uses an authenticated dedicated bot first, with optional guest fallback when none are available.'}
            </p>
            {providerStatus.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {providerStatus.map((p) => (
                  <span
                    key={p.name}
                    className={`text-[10px] px-2 py-0.5 rounded font-semibold ${
                      p.configured ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {p.name}: {p.configured ? 'Configured' : 'Disabled'}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
              Shared Assistant Group Email (Optional Invite Target)
            </label>
            <input
              type="email"
              placeholder="assistants@yourbotdomain.com"
              value={orgPolicy.assistantGroupEmail || ''}
              onChange={(e) => setOrgPolicy({ ...orgPolicy, assistantGroupEmail: e.target.value })}
              className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono"
            />
            <label className="flex items-center gap-2 text-xs text-slate-700 mt-3 cursor-pointer">
              <input
                type="checkbox"
                disabled={orgPolicy.joinStrategy === 'AUTHENTICATED_ONLY' || orgPolicy.joinStrategy === 'GUEST_ONLY'}
                checked={orgPolicy.allowGuestFallback}
                onChange={(e) => setOrgPolicy({ ...orgPolicy, allowGuestFallback: e.target.checked })}
                className="w-4 h-4 accent-indigo-600 rounded disabled:opacity-50"
              />
              <span>Allow anonymous guest fallback when no authenticated bot is available</span>
            </label>
          </div>
        </div>
        <button
          type="button"
          onClick={handleSaveOrgPolicy}
          className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
        >
          Save Organization Policy
        </button>
      </div>

      {/* Separated Join Reliability Metrics */}
      {joinMetrics && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Activity className="w-5 h-5 text-indigo-600" />
                Join Reliability &amp; Failure Telemetry
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Separated outcome counts across {joinMetrics.totalSessions} session(s) — distinguishing Meet policy outcomes from worker/browser failures.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="text-[11px] font-semibold text-emerald-700">Guest Direct / Admitted</div>
              <div className="text-xl font-bold text-emerald-900 mt-0.5">{joinMetrics.guestDirectOrAdmitted}</div>
            </div>
            <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200">
              <div className="text-[11px] font-semibold text-indigo-700">Authenticated Joined</div>
              <div className="text-xl font-bold text-indigo-900 mt-0.5">{joinMetrics.authenticatedJoined}</div>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
              <div className="text-[11px] font-semibold text-amber-700">Guest Waiting Timed Out</div>
              <div className="text-xl font-bold text-amber-900 mt-0.5">{joinMetrics.guestWaitingTimedOut}</div>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
              <div className="text-[11px] font-semibold text-amber-700">Guest Access Rejected</div>
              <div className="text-xl font-bold text-amber-900 mt-0.5">{joinMetrics.guestAccessRejected}</div>
            </div>
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200">
              <div className="text-[11px] font-semibold text-rose-700">Host Denied</div>
              <div className="text-xl font-bold text-rose-900 mt-0.5">{joinMetrics.hostDenied}</div>
            </div>
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200">
              <div className="text-[11px] font-semibold text-rose-700">Security Challenges</div>
              <div className="text-xl font-bold text-rose-900 mt-0.5">{joinMetrics.securityChallenges}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-600">Browser / CDP Failures</div>
              <div className="text-xl font-bold text-slate-900 mt-0.5">{joinMetrics.browserOrCdpFailures}</div>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[11px] font-semibold text-slate-600">Docker / Audio Failures</div>
              <div className="text-xl font-bold text-slate-900 mt-0.5">{joinMetrics.dockerOrAudioFailures}</div>
            </div>
          </div>
        </div>
      )}

      {/* Dedicated Organization Bot Identities Pool */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Shield className="w-5 h-5 text-indigo-600" />
              Dedicated Bot Identity Pool (Isolated from Employee Logins)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Assign separate Google Workspace assistant accounts 1:1 to workers. Employee OAuth tokens and cookies are never used by meeting bots.
            </p>
          </div>
          <button
            type="button"
            onClick={loadIdentities}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-600 hover:bg-slate-50 flex items-center gap-1"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {msg && (
          <div
            className={`p-3 rounded-xl text-xs font-medium flex items-center gap-2 border ${
              msg.type === 'success'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-rose-50 text-rose-800 border-rose-200'
            }`}
          >
            {msg.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
            <span>{msg.text}</span>
          </div>
        )}

        <div className="space-y-3">
          {identities.map((bot) => {
            const isValid = bot.authStatus === 'VALID';
            const isBusy = busyId === bot.id;

            return (
              <div key={bot.id} className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Bot className="w-4 h-4 text-indigo-600" />
                    <span className="text-sm font-bold text-slate-900">{bot.displayName}</span>
                    {bot.platform && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-200 text-slate-700">
                        {bot.platform}
                      </span>
                    )}
                    {bot.assignedWorkerId && (
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                        {bot.assignedWorkerId}
                      </span>
                    )}
                    {bot.profileDir && (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200">
                        Profile Dir (1 session max)
                      </span>
                    )}
                    {bot.activeSessionId && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-purple-100 text-purple-800">
                        In Call: {bot.activeSessionId}
                      </span>
                    )}
                  </div>
                  <span
                    className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                      isValid
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                        : bot.authStatus === 'REVOKED' || bot.authStatus === 'EXPIRED'
                        ? 'bg-rose-100 text-rose-800 border-rose-200'
                        : 'bg-amber-100 text-amber-800 border-amber-200'
                    }`}
                  >
                    {bot.authStatus}
                  </span>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="email"
                    placeholder="assistant-1@yourcompany.com"
                    value={emailInputs[bot.id] ?? bot.email ?? ''}
                    onChange={(e) => setEmailInputs({ ...emailInputs, [bot.id]: e.target.value })}
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-mono"
                  />
                  <input
                    type="text"
                    placeholder="Optional Chrome Profile Dir (e.g. /data/profiles/bot-1)"
                    value={profileDirInputs[bot.id] ?? bot.profileDir ?? ''}
                    onChange={(e) => setProfileDirInputs({ ...profileDirInputs, [bot.id]: e.target.value })}
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-mono"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleSaveIdentityMeta(bot)}
                      className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-semibold text-slate-700"
                    >
                      Save Config
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleVerifyBot(bot)}
                      className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-semibold text-slate-700"
                    >
                      Verify
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleAuthenticateBot(bot)}
                      className="px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
                    >
                      {isBusy ? 'Working...' : 'Authenticate'}
                    </button>
                    {bot.hasCredentials && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleRevokeBot(bot)}
                        className="px-2.5 py-2 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center gap-1"
                        title="Revoke credentials"
                      >
                        <Unlink className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {bot.lastVerifiedAt && (
                  <p className="text-[11px] text-slate-400">
                    Last verified: {new Date(bot.lastVerifiedAt).toLocaleString()}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {/* Register Multi-Platform Service Account */}
        <form onSubmit={handleAddPlatformBot} className="pt-3 border-t border-slate-100 flex flex-wrap gap-2">
          <select
            value={newPlatform}
            onChange={(e) => setNewPlatform(e.target.value as any)}
            className="px-2.5 py-2 rounded-lg border border-slate-300 text-xs bg-white"
          >
            <option value="GOOGLE_MEET">Google Meet</option>
            <option value="ZOOM">Zoom</option>
            <option value="MS_TEAMS">MS Teams</option>
          </select>
          <input
            type="text"
            placeholder="Bot Display Name"
            value={newBotName}
            onChange={(e) => setNewBotName(e.target.value)}
            className="px-3 py-2 rounded-lg border border-slate-300 text-xs flex-1 min-w-[160px]"
          />
          <input
            type="email"
            placeholder="service-bot@domain.com"
            value={newBotEmail}
            onChange={(e) => setNewBotEmail(e.target.value)}
            className="px-3 py-2 rounded-lg border border-slate-300 text-xs font-mono flex-1 min-w-[180px]"
          />
          <button
            type="submit"
            className="px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold"
          >
            Add Platform Bot
          </button>
        </form>

        {/* Webhook Dead-Letter Queue */}
        {deadLetters.length > 0 && (
          <div className="pt-3 border-t border-slate-100">
            <h3 className="text-xs font-bold uppercase tracking-wider text-rose-600 mb-2">
              Webhook Dead-Letter / Retry Queue
            </h3>
            <div className="space-y-1.5 text-xs">
              {deadLetters.map((dl) => (
                <div key={dl.eventId} className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-rose-50 border border-rose-200">
                  <div>
                    <span className="font-mono font-bold text-rose-800">{dl.eventId}</span> · {dl.source}/{dl.eventType} ({dl.status})
                    {dl.lastError && <p className="text-[11px] text-rose-700">{dl.lastError}</p>}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleReplayWebhook(dl.eventId)}
                    className="px-2.5 py-1 rounded bg-white border border-rose-300 text-rose-700 font-semibold hover:bg-rose-100"
                  >
                    Replay
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Audit Trail */}
        {auditLogs.length > 0 && (
          <div className="pt-3 border-t border-slate-100">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">
              Identity Security Audit Log
            </h3>
            <div className="max-h-36 overflow-y-auto space-y-1 text-[11px] font-mono text-slate-600 bg-slate-50 p-3 rounded-xl border border-slate-200">
              {auditLogs.slice(0, 12).map((log, i) => (
                <div key={log.id || i} className="flex justify-between gap-2">
                  <span>
                    <strong>{log.action}</strong> · {log.botIdentityId} (by {log.actorUserId})
                  </span>
                  <span className="text-slate-400">{new Date(log.createdAt).toLocaleTimeString()}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
