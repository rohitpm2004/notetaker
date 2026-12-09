import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Cpu,
  Key,
  KeyRound,
  Layers,
  Plus,
  Power,
  RefreshCw,
  Save,
  Search,
  Server,
  Shield,
  ShieldCheck,
  Unlink,
  Users,
  X,
} from 'lucide-react';
import type {
  BotAccountStatus,
  JoinMetrics,
  OrgJoinStrategy,
  PoolCapacitySummary,
  PublicBotIdentityItem,
  TabType,
  WorkerInfo,
} from '../types/meeting';
import { BotAuditEntry, BotStatusBadge, resolveBotStatus } from './MyBotsTab';
import { RemoteBotLoginPanel } from '../components/RemoteBotLoginPanel';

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
  maxBotsPerUser: number;
  maxActiveMeetingsPerUser: number;
  maxActiveMeetingsPerTenant: number;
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

interface WorkerExecutionItem {
  id: string;
  workerId: string;
  meetingId: string;
  botIdentityId?: string;
  executionStatus: string;
  startedAt: string;
  completedAt?: string;
  heartbeatAt: string;
  lastError?: string;
}

interface FleetUserBotSummary {
  id: string;
  displayName: string;
  maskedEmail?: string;
  email?: string;
  ownerUserId?: string;
  platform?: 'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS';
  canonicalStatus?: BotAccountStatus;
  authStatus?: 'UNCONFIGURED' | 'VALID' | 'EXPIRED' | 'REVOKED';
  isEnabled?: boolean;
  activeSessionId?: string;
  lastErrorCode?: string;
  lastVerifiedAt?: string;
}

interface AdminAuthModalState {
  bot: PublicBotIdentityItem;
  email: string;
  method: 'interactive' | 'storageState';
  storageStateText: string;
}

interface SettingsTabProps {
  isAdmin?: boolean;
  workers?: WorkerInfo[];
  onSwitchTab?: (tab: TabType) => void;
  apiKey: string;
  setApiKey: (val: string) => void;
  groqKey: string;
  setGroqKey: (val: string) => void;
  onSaveDeepSeekKey: (e: React.FormEvent) => void;
  onSaveGroqKey: (e: React.FormEvent) => void;
}

function maskEmailAddress(email?: string): string {
  if (!email) return '—';
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const head = local.slice(0, 2);
  return `${head}***@${domain}`;
}

export const SettingsTab: React.FC<SettingsTabProps> = ({
  isAdmin = false,
  workers = [],
  onSwitchTab,
  apiKey,
  setApiKey,
  groqKey,
  setGroqKey,
  onSaveDeepSeekKey,
  onSaveGroqKey,
}) => {
  const [identities, setIdentities] = useState<PublicBotIdentityItem[]>([]);
  const [fleetUserBots, setFleetUserBots] = useState<FleetUserBotSummary[] | null>(null);
  const [fleetWorkerPool, setFleetWorkerPool] = useState<PoolCapacitySummary['workerPool'] | null>(null);
  const [elasticScaling, setElasticScaling] = useState<{
    mode: string;
    minWarmWorkers: number;
    maxWorkerContainers: number;
    prewarmLeadSeconds: number;
    activeDynamicWorkers: number;
    hostFreeRamMb: number;
  } | null>(null);
  const [executions, setExecutions] = useState<WorkerExecutionItem[]>([]);
  const [auditLogs, setAuditLogs] = useState<BotAuditEntry[]>([]);

  const [emailInputs, setEmailInputs] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Filters
  const [orgSearch, setOrgSearch] = useState('');
  const [orgStatusFilter, setOrgStatusFilter] = useState<'ALL' | 'READY' | 'BUSY' | 'NEEDS_ATTENTION' | 'DISABLED'>('ALL');
  const [auditFilter, setAuditFilter] = useState('');

  // Add Org Bot
  const [newPlatform, setNewPlatform] = useState<'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS'>('GOOGLE_MEET');
  const [newBotName, setNewBotName] = useState('');
  const [newBotEmail, setNewBotEmail] = useState('');

  // Admin Org Bot Authenticate Modal (supports both local Chrome & Cloud storageState JSON)
  const [authModal, setAuthModal] = useState<AdminAuthModalState | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [adminRemoteLogin, setAdminRemoteLogin] = useState<{ botIdentityId: string; email: string } | null>(null);

  // Policy & Telemetry
  const [orgPolicy, setOrgPolicy] = useState<OrgPolicyState>({
    defaultCaptureProvider: 'SELF_HOSTED',
    joinStrategy: 'AUTHENTICATED_FIRST',
    allowGuestFallback: false,
    assistantGroupEmail: '',
    maxBotsPerUser: 5,
    maxActiveMeetingsPerUser: 3,
    maxActiveMeetingsPerTenant: 10,
  });
  const [joinMetrics, setJoinMetrics] = useState<JoinMetrics | null>(null);
  const [providerStatus, setProviderStatus] = useState<Array<{ name: string; configured: boolean }>>([]);
  const [deadLetters, setDeadLetters] = useState<DeadLetterEventItem[]>([]);

  const loadAdminData = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const [idRes, polRes, dlRes, metricsRes, fleetRes] = await Promise.allSettled([
        fetch('/api/bot/identities', { credentials: 'include' }),
        fetch('/api/admin/policy', { credentials: 'include' }),
        fetch('/api/admin/webhooks/dead-letter', { credentials: 'include' }),
        fetch('/api/admin/join-metrics', { credentials: 'include' }),
        fetch('/api/admin/fleet', { credentials: 'include' }),
      ]);

      if (idRes.status === 'fulfilled' && idRes.value.ok) {
        const data = await idRes.value.json();
        const list: PublicBotIdentityItem[] = data.identities || [];
        setIdentities(list);
        setAuditLogs(data.auditLogs || []);
        const nextEmails: Record<string, string> = {};
        list.forEach((b) => {
          nextEmails[b.id] = b.email || '';
        });
        setEmailInputs((prev) => ({ ...nextEmails, ...prev }));
      }

      if (polRes.status === 'fulfilled' && polRes.value.ok) {
        const pData = await polRes.value.json();
        if (pData.policy) {
          setOrgPolicy({
            defaultCaptureProvider: pData.policy.defaultCaptureProvider || 'SELF_HOSTED',
            joinStrategy: normalizeUiJoinStrategy(pData.policy.joinStrategy),
            allowGuestFallback: Boolean(pData.policy.allowGuestFallback),
            assistantGroupEmail: pData.policy.assistantGroupEmail || '',
            maxBotsPerUser: Number(pData.policy.maxBotsPerUser ?? 5),
            maxActiveMeetingsPerUser: Number(pData.policy.maxActiveMeetingsPerUser ?? 3),
            maxActiveMeetingsPerTenant: Number(pData.policy.maxActiveMeetingsPerTenant ?? 10),
          });
        }
        setProviderStatus(pData.providers || []);
      }

      if (dlRes.status === 'fulfilled' && dlRes.value.ok) {
        const dData = await dlRes.value.json();
        setDeadLetters(dData.events || []);
      }

      if (metricsRes.status === 'fulfilled' && metricsRes.value.ok) {
        const mData = await metricsRes.value.json();
        setJoinMetrics(mData);
      }

      if (fleetRes.status === 'fulfilled' && fleetRes.value.ok) {
        const fData = await fleetRes.value.json();
        if (Array.isArray(fData.userBots)) setFleetUserBots(fData.userBots);
        if (fData.workerPool) setFleetWorkerPool(fData.workerPool);
        if (fData.elasticScaling) setElasticScaling(fData.elasticScaling);
        if (Array.isArray(fData.executions || fData.workerExecutions)) {
          setExecutions(fData.executions || fData.workerExecutions);
        }
      }
    } catch {}
  }, [isAdmin]);

  useEffect(() => {
    loadAdminData();
  }, [loadAdminData]);

  // Derived Bot Partitions
  const orgBots = useMemo(() => identities.filter((b) => !b.ownerUserId), [identities]);

  const userBotsSummary: FleetUserBotSummary[] = useMemo(() => {
    if (fleetUserBots) return fleetUserBots;
    return identities
      .filter((b) => Boolean(b.ownerUserId))
      .map((b) => ({
        id: b.id,
        displayName: b.displayName,
        maskedEmail: maskEmailAddress(b.email),
        ownerUserId: b.ownerUserId,
        platform: b.platform,
        canonicalStatus: resolveBotStatus(b),
        authStatus: b.authStatus,
        isEnabled: b.isEnabled,
        activeSessionId: b.activeSessionId,
        lastErrorCode: b.lastErrorCode,
        lastVerifiedAt: b.lastVerifiedAt,
      }));
  }, [fleetUserBots, identities]);

  const filteredOrgBots = useMemo(() => {
    const q = orgSearch.trim().toLowerCase();
    return orgBots.filter((bot) => {
      const status = resolveBotStatus(bot);
      if (orgStatusFilter === 'READY' && status !== 'READY' && status !== 'CONNECTED') return false;
      if (orgStatusFilter === 'BUSY' && status !== 'BUSY') return false;
      if (orgStatusFilter === 'NEEDS_ATTENTION' && status !== 'REAUTH_REQUIRED' && status !== 'AUTH_FAILED') return false;
      if (orgStatusFilter === 'DISABLED' && status !== 'DISABLED') return false;

      if (!q) return true;
      return (
        bot.displayName.toLowerCase().includes(q) ||
        (bot.email || '').toLowerCase().includes(q) ||
        (bot.platform || '').toLowerCase().includes(q)
      );
    });
  }, [orgBots, orgSearch, orgStatusFilter]);

  const orgCounts = useMemo(() => {
    let ready = 0;
    let busy = 0;
    let attention = 0;
    for (const b of orgBots) {
      const s = resolveBotStatus(b);
      if (s === 'READY' || s === 'CONNECTED') ready++;
      else if (s === 'BUSY') busy++;
      else if (s === 'REAUTH_REQUIRED' || s === 'AUTH_FAILED') attention++;
    }
    return { total: orgBots.length, ready, busy, attention };
  }, [orgBots]);

  const userCounts = useMemo(() => {
    let ready = 0;
    let busy = 0;
    let attention = 0;
    for (const b of userBotsSummary) {
      const s = resolveBotStatus(b);
      if (s === 'READY' || s === 'CONNECTED') ready++;
      else if (s === 'BUSY') busy++;
      else if (s === 'REAUTH_REQUIRED' || s === 'AUTH_FAILED') attention++;
    }
    return { total: userBotsSummary.length, ready, busy, attention };
  }, [userBotsSummary]);

  const workerStats = useMemo(() => {
    if (fleetWorkerPool) return fleetWorkerPool;
    const totalSlots = workers.reduce((sum, w) => sum + (w.maxCapacity || 1), 0);
    const occupiedSlots = workers.reduce((sum, w) => sum + (w.capacity || (w.status === 'BUSY' ? 1 : 0)), 0);
    const unhealthyWorkers = workers.filter((w) => w.status === 'UNHEALTHY').length;
    return {
      totalSlots,
      occupiedSlots,
      freeSlots: Math.max(0, totalSlots - occupiedSlots),
      unhealthyWorkers,
      queuedMeetings: 0,
      maxGlobalActiveMeetings: totalSlots,
      orchestratorMode: 'local',
    };
  }, [fleetWorkerPool, workers]);

  const filteredAuditLogs = useMemo(() => {
    const q = auditFilter.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (log) =>
        log.action.toLowerCase().includes(q) ||
        log.botIdentityId.toLowerCase().includes(q) ||
        log.actorUserId.toLowerCase().includes(q)
    );
  }, [auditLogs, auditFilter]);

  // Handlers
  const handleSaveOrgPolicy = async () => {
    setMsg(null);
    try {
      const res = await fetch('/api/admin/policy', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(orgPolicy),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save org policy');
      setMsg({ type: 'success', text: 'Organization policy and tenant quotas updated.' });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  const handleAddOrgBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBotName.trim()) return;
    setMsg(null);
    try {
      const res = await fetch('/api/bot/identities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          displayName: newBotName.trim(),
          email: newBotEmail.trim() || undefined,
          platform: newPlatform,
          maxConcurrentSessions: 1,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to register org bot');
      setNewBotName('');
      setNewBotEmail('');
      setMsg({ type: 'success', text: `Registered ${newPlatform} bot in organization pool.` });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  const handleSaveIdentityEmail = async (bot: PublicBotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const res = await fetch('/api/bot/identities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          id: bot.id,
          displayName: bot.displayName,
          email: (emailInputs[bot.id] || '').trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save bot email');
      setMsg({ type: 'success', text: `Updated ${bot.displayName}.` });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleOrgBot = async (bot: PublicBotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const nextEnabled = !bot.isEnabled;
      const res = await fetch('/api/bot/identities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          id: bot.id,
          displayName: bot.displayName,
          isEnabled: nextEnabled,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update bot status');
      setMsg({ type: 'success', text: `${bot.displayName} ${nextEnabled ? 'enabled' : 'disabled'}.` });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleVerifyBot = async (bot: PublicBotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const res = await fetch(`/api/bot/identities/${encodeURIComponent(bot.id)}/verify`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      setMsg({ type: res.ok && data.verified ? 'success' : 'error', text: data.message || 'Verification checked.' });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeBot = async (bot: PublicBotIdentityItem) => {
    setBusyId(bot.id);
    setMsg(null);
    try {
      const res = await fetch(`/api/bot/identities/${encodeURIComponent(bot.id)}/revoke`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to revoke credentials');
      setConfirmRevokeId(null);
      setMsg({ type: 'success', text: `Revoked credentials for ${bot.displayName}.` });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    } finally {
      setBusyId(null);
    }
  };

  const openAuthModal = (bot: PublicBotIdentityItem) => {
    setAuthError(null);
    setAuthModal({
      bot,
      email: (emailInputs[bot.id] || bot.email || '').trim(),
      method: 'interactive',
      storageStateText: '',
    });
  };

  const handleAdminAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authModal) return;
    const cleanEmail = authModal.email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setAuthError('Enter a valid dedicated email address.');
      return;
    }

    let parsedState: Record<string, unknown> | undefined;
    if (authModal.method === 'storageState') {
      try {
        const parsed = JSON.parse(authModal.storageStateText.trim());
        if (!parsed || !Array.isArray(parsed.cookies) || parsed.cookies.length === 0) {
          setAuthError('storageState JSON must contain a non-empty "cookies" array.');
          return;
        }
        parsedState = parsed;
      } catch {
        setAuthError('Invalid storageState JSON.');
        return;
      }
    }

    if (authModal.method === 'interactive') {
      setAuthError(null);
      setAdminRemoteLogin({ botIdentityId: authModal.bot.id, email: cleanEmail });
      return;
    }

    setAuthBusy(true);
    setAuthError(null);
    try {
      const res = await fetch(`/api/bot/identities/${encodeURIComponent(authModal.bot.id)}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          email: cleanEmail,
          ...(parsedState ? { storageState: parsedState } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Authentication failed');
      setMsg({ type: 'success', text: data.message || `Authenticated ${cleanEmail}.` });
      setAuthModal(null);
      await loadAdminData();
    } catch (err: any) {
      setAuthError(err.message || 'Authentication failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleReplayWebhook = async (eventId: string) => {
    try {
      const res = await fetch(`/api/admin/webhooks/${encodeURIComponent(eventId)}/replay`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Replay failed');
      setMsg({ type: 'success', text: `Replayed webhook ${eventId}.` });
      await loadAdminData();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.message });
    }
  };

  // Non-admin member view: direct cleanly to My Bots
  if (!isAdmin) {
    return (
      <div className="max-w-3xl space-y-6">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center shrink-0">
                <Bot className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900">Manage Your Bot Accounts in My Bots</h2>
                <p className="text-xs text-slate-600 mt-1">
                  Personal and concurrent Google bot accounts are now managed directly in the <strong>My Bots</strong> tab, where you can connect multiple accounts, verify sessions, and set dispatch priority.
                </p>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            {onSwitchTab && (
              <button
                type="button"
                onClick={() => onSwitchTab('my-bots')}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                Open My Bots <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
            <span className="text-xs text-slate-500">
              Organization fleet policies, worker capacity, and AI API keys are managed by Workspace Admins.
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-6xl">
      {/* Global Feedback */}
      {msg && (
        <div
          className={`p-3.5 rounded-xl text-xs font-medium flex items-center justify-between gap-2 border ${
            msg.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {msg.type === 'success' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
            <span>{msg.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setMsg(null)}
            aria-label="Dismiss message"
            className="p-1 rounded hover:bg-black/5"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Fleet Capacity Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-1">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Org Bot Accounts</span>
            <Shield className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{orgCounts.total}</p>
          <p className="text-[11px] text-slate-500">
            {orgCounts.ready} ready · {orgCounts.busy} busy · {orgCounts.attention} attention
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-1">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>User Bots (Tenant)</span>
            <Users className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{userCounts.total}</p>
          <p className="text-[11px] text-slate-500">
            {userCounts.ready} ready · {userCounts.busy} busy · {userCounts.attention} attention
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-1">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Worker Pool Slots</span>
            <Server className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">
            {workerStats.freeSlots} <span className="text-sm font-medium text-slate-500">/ {workerStats.totalSlots} free</span>
          </p>
          <p className="text-[11px] text-slate-500">
            {workerStats.occupiedSlots} occupied · {workerStats.queuedMeetings} queued · {workerStats.orchestratorMode}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 space-y-1">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Worker Executions</span>
            <Cpu className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{executions.length}</p>
          <p className="text-[11px] text-slate-500">
            {executions.filter((e) => !e.completedAt).length} active · {workerStats.unhealthyWorkers} unhealthy workers
          </p>
        </div>
      </div>

      {/* Org Shared Bot Pool Management */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Layers className="w-5 h-5 text-indigo-600" />
              Organization Shared Bot Pool
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Service-owned bot accounts shared across the organization. Employee Google logins and credentials are never shared.
            </p>
          </div>
          <button
            type="button"
            onClick={loadAdminData}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold text-slate-600 hover:bg-slate-50 flex items-center gap-1 self-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh Fleet
          </button>
        </div>

        {/* Search & Filter */}
        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={orgSearch}
              onChange={(e) => setOrgSearch(e.target.value)}
              placeholder="Filter org bots by name, email, or platform..."
              className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-300 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
            />
          </div>
          <select
            value={orgStatusFilter}
            onChange={(e) => setOrgStatusFilter(e.target.value as any)}
            className="px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
          >
            <option value="ALL">All Statuses ({orgBots.length})</option>
            <option value="READY">Ready</option>
            <option value="BUSY">Busy</option>
            <option value="NEEDS_ATTENTION">Needs Attention</option>
            <option value="DISABLED">Disabled</option>
          </select>
        </div>

        {/* Org Bot List */}
        {filteredOrgBots.length === 0 ? (
          <div className="p-6 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-xs text-slate-500">
            {orgBots.length === 0
              ? 'No organization pool bots registered yet. Add one below.'
              : 'No org pool bots match the current filter.'}
          </div>
        ) : (
          <div className="space-y-3">
            {filteredOrgBots.map((bot) => {
              const status = resolveBotStatus(bot);
              const isBusy = busyId === bot.id;
              const isConfirmingRevoke = confirmRevokeId === bot.id;

              return (
                <div key={bot.id} className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Bot className="w-4 h-4 text-indigo-600" />
                      <span className="text-sm font-bold text-slate-900">{bot.displayName}</span>
                      {bot.platform && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-white text-slate-700 border border-slate-200">
                          {bot.platform}
                        </span>
                      )}
                      {bot.activeSessionId && (
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                          In Call: {bot.activeSessionId}
                        </span>
                      )}
                    </div>
                    <BotStatusBadge status={status} showDescription />
                  </div>

                  <div className="flex flex-col md:flex-row gap-2">
                    <input
                      type="email"
                      placeholder="assistant-pool@yourcompany.com"
                      value={emailInputs[bot.id] ?? bot.email ?? ''}
                      onChange={(e) => setEmailInputs({ ...emailInputs, [bot.id]: e.target.value })}
                      className="flex-1 px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-mono focus:outline-none focus:border-indigo-600"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSaveIdentityEmail(bot)}
                        className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-semibold text-slate-700 disabled:opacity-50"
                      >
                        Save Email
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleVerifyBot(bot)}
                        className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" /> Verify
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openAuthModal(bot)}
                        className="px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        {bot.hasCredentials ? 'Reauthenticate' : 'Authenticate'}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleToggleOrgBot(bot)}
                        className="px-3 py-2 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <Power className="w-3.5 h-3.5" />
                        {bot.isEnabled ? 'Disable' : 'Enable'}
                      </button>
                      {bot.hasCredentials && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmRevokeId(isConfirmingRevoke ? null : bot.id)}
                          className="px-2.5 py-2 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                          title="Revoke credentials"
                        >
                          <Unlink className="w-3.5 h-3.5" /> Revoke
                        </button>
                      )}
                    </div>
                  </div>

                  {isConfirmingRevoke && (
                    <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 flex items-center justify-between gap-2 text-xs">
                      <span className="text-rose-900">
                        Revoke stored session for <strong>{bot.displayName}</strong>?
                      </span>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setConfirmRevokeId(null)}
                          className="px-2.5 py-1 rounded bg-white border border-slate-300 text-slate-700 font-semibold"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRevokeBot(bot)}
                          className="px-2.5 py-1 rounded bg-rose-600 text-white font-semibold hover:bg-rose-700"
                        >
                          Confirm Revoke
                        </button>
                      </div>
                    </div>
                  )}

                  {bot.lastVerifiedAt && (
                    <p className="text-[11px] text-slate-400">
                      Last verified: {new Date(bot.lastVerifiedAt).toLocaleString()}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* + Add Org Pool Bot */}
        <form onSubmit={handleAddOrgBot} className="pt-4 border-t border-slate-100 flex flex-wrap gap-2">
          <select
            value={newPlatform}
            onChange={(e) => setNewPlatform(e.target.value as any)}
            className="px-2.5 py-2 rounded-lg border border-slate-300 text-xs bg-white font-semibold"
          >
            <option value="GOOGLE_MEET">Google Meet</option>
            <option value="ZOOM">Zoom</option>
            <option value="MS_TEAMS">MS Teams</option>
          </select>
          <input
            type="text"
            placeholder="Org Pool Bot Display Name"
            value={newBotName}
            onChange={(e) => setNewBotName(e.target.value)}
            className="px-3 py-2 rounded-lg border border-slate-300 text-xs flex-1 min-w-[160px]"
          />
          <input
            type="email"
            placeholder="pool-assistant@company.com"
            value={newBotEmail}
            onChange={(e) => setNewBotEmail(e.target.value)}
            className="px-3 py-2 rounded-lg border border-slate-300 text-xs font-mono flex-1 min-w-[180px]"
          />
          <button
            type="submit"
            className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Add Org Pool Bot
          </button>
        </form>
      </div>

      {/* User Bots Fleet Overview (Privacy-Safe) */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Users className="w-5 h-5 text-indigo-600" />
              User Bots Fleet Overview (Privacy-Safe)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Read-only status across tenant users&apos; personal bot pools. Credentials and session tokens are strictly isolated per user.
            </p>
          </div>
          <span className="text-xs font-semibold text-slate-500">{userBotsSummary.length} user bots</span>
        </div>

        {userBotsSummary.length === 0 ? (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500">
            No user-owned bots registered in this tenant yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="py-2 pr-3">Owner</th>
                  <th className="py-2 pr-3">Bot Label</th>
                  <th className="py-2 pr-3">Account</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">State / Failure</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {userBotsSummary.map((ub) => {
                  const status = resolveBotStatus(ub);
                  return (
                    <tr key={ub.id}>
                      <td className="py-2.5 pr-3 font-mono text-slate-700">{ub.ownerUserId || '—'}</td>
                      <td className="py-2.5 pr-3 font-semibold text-slate-900">{ub.displayName}</td>
                      <td className="py-2.5 pr-3 font-mono text-slate-500">
                        {ub.maskedEmail || maskEmailAddress(ub.email)}
                      </td>
                      <td className="py-2.5 pr-3">
                        <BotStatusBadge status={status} />
                      </td>
                      <td className="py-2.5 pr-3 text-slate-500 font-mono">
                        {ub.activeSessionId
                          ? 'Active Call'
                          : ub.lastErrorCode
                          ? ub.lastErrorCode
                          : ub.lastVerifiedAt
                          ? `Verified ${new Date(ub.lastVerifiedAt).toLocaleDateString()}`
                          : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Tenant Quotas & Join Policy */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Shield className="w-5 h-5 text-indigo-600" />
            Tenant Quotas &amp; Organization Join Policy
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Configure capture adapters, guest escalation rules, and per-user / tenant concurrency limits.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-3">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
                Default Capture Provider
              </label>
              <select
                value={orgPolicy.defaultCaptureProvider}
                onChange={(e) =>
                  setOrgPolicy({
                    ...orgPolicy,
                    defaultCaptureProvider: e.target.value as OrgPolicyState['defaultCaptureProvider'],
                  })
                }
                className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-semibold bg-white"
              >
                <option value="SELF_HOSTED">Self-Hosted Bot Engine (Primary)</option>
                <option value="RECALL">Recall.ai Managed Bots (Requires RECALL_API_KEY)</option>
                <option value="GOOGLE_MEET_NATIVE">Google Meet REST API v2 (GA Workspace)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 mb-1">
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
            </div>

            {providerStatus.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {providerStatus.map((p) => (
                  <span
                    key={p.name}
                    className={`text-[10px] px-2 py-0.5 rounded font-semibold ${
                      p.configured
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {p.name}: {p.configured ? 'Configured' : 'Disabled'}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-3">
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
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Max Bots / User
                </label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={orgPolicy.maxBotsPerUser}
                  onChange={(e) =>
                    setOrgPolicy({ ...orgPolicy, maxBotsPerUser: Math.max(1, Number(e.target.value) || 1) })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Max Active / User
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={orgPolicy.maxActiveMeetingsPerUser}
                  onChange={(e) =>
                    setOrgPolicy({
                      ...orgPolicy,
                      maxActiveMeetingsPerUser: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Max Active / Tenant
                </label>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={orgPolicy.maxActiveMeetingsPerTenant}
                  onChange={(e) =>
                    setOrgPolicy({
                      ...orgPolicy,
                      maxActiveMeetingsPerTenant: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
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
          className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
        >
          Save Organization Policy &amp; Quotas
        </button>
      </div>

      {/* Worker Fleet & Queued Executions */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Server className="w-5 h-5 text-indigo-600" />
              Worker Fleet &amp; Queued Executions
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Worker execution nodes and queued meeting reservations ({workerStats.queuedMeetings} queued ·{' '}
              {elasticScaling
                ? `${elasticScaling.mode.toUpperCase()} mode · warm floor ${elasticScaling.minWarmWorkers} · ceiling ${
                    elasticScaling.maxWorkerContainers === 0 ? 'Auto' : elasticScaling.maxWorkerContainers
                  } · pre-warm ${elasticScaling.prewarmLeadSeconds}s`
                : `global max ${workerStats.maxGlobalActiveMeetings || workerStats.totalSlots}`}
              ).
            </p>
          </div>
          {elasticScaling && (
            <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200">
              {elasticScaling.activeDynamicWorkers} dynamic · {elasticScaling.hostFreeRamMb} MB free RAM
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {workers.length === 0 ? (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500 md:col-span-2">
              No worker nodes reporting right now.
            </div>
          ) : (
            workers.map((w) => (
              <div key={w.workerId} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="font-bold text-slate-900">{w.workerId}</div>
                  <div className="text-[11px] font-mono text-slate-500 truncate">
                    {w.activeMeetingId ? `Meeting: ${w.activeMeetingId}` : 'Idle · Ready for dispatch'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] font-mono text-slate-600">
                    {w.capacity}/{w.maxCapacity}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      w.status === 'IDLE'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : w.status === 'BUSY'
                        ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                        : 'bg-rose-50 text-rose-800 border-rose-200'
                    }`}
                  >
                    {w.status}
                  </span>
                </div>
              </div>
            ))
          )}
        </div>

        {executions.length > 0 && (
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">Recent Worker Executions</h3>
            <div className="space-y-1.5 max-h-44 overflow-y-auto">
              {executions.slice(0, 15).map((ex) => (
                <div
                  key={ex.id}
                  className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 font-mono">
                    <span className="font-bold text-slate-800">{ex.workerId}</span>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-700">{ex.meetingId}</span>
                    {ex.botIdentityId && (
                      <>
                        <span className="text-slate-400">·</span>
                        <span className="text-indigo-700">{ex.botIdentityId}</span>
                      </>
                    )}
                  </div>
                  <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-[10px] font-semibold text-slate-700">
                    {ex.executionStatus}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Separated Join Reliability Metrics */}
      {joinMetrics && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Activity className="w-5 h-5 text-indigo-600" />
              Join Reliability &amp; Failure Telemetry
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Separated outcome counts across {joinMetrics.totalSessions} session(s) — distinguishing Meet policy outcomes from worker/browser failures.
            </p>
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

      {/* Webhook Dead-Letter Queue & Identity Security Audit Log */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5">
        {deadLetters.length > 0 && (
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-rose-600 mb-2">
              Webhook Dead-Letter / Retry Queue
            </h3>
            <div className="space-y-1.5 text-xs">
              {deadLetters.map((dl) => (
                <div
                  key={dl.eventId}
                  className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-rose-50 border border-rose-200"
                >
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

        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600">
              Identity Security Audit Log
            </h3>
            <input
              type="text"
              value={auditFilter}
              onChange={(e) => setAuditFilter(e.target.value)}
              placeholder="Filter by action or bot ID..."
              className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs w-full sm:w-64 focus:outline-none focus:border-indigo-600"
            />
          </div>
          {filteredAuditLogs.length === 0 ? (
            <p className="text-xs text-slate-500">No audit events match this filter.</p>
          ) : (
            <div className="max-h-44 overflow-y-auto space-y-1 text-[11px] font-mono text-slate-600 bg-slate-50 p-3 rounded-xl border border-slate-200">
              {filteredAuditLogs.slice(0, 20).map((log, i) => (
                <div key={log.id || i} className="flex justify-between gap-2 py-0.5 border-b border-slate-200/60 last:border-0">
                  <span>
                    <strong className="text-slate-900">{log.action}</strong> · {log.botIdentityId} (by {log.actorUserId})
                  </span>
                  <span className="text-slate-400 shrink-0">{new Date(log.createdAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* AI Intelligence & Transcription API Keys */}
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

      {/* Admin Org Bot Authentication Modal */}
      {authModal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-bot-auth-title"
        >
          <div className={`bg-white rounded-2xl border border-slate-200 shadow-xl w-full ${adminRemoteLogin ? 'max-w-3xl' : 'max-w-lg'} overflow-hidden`}>
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h2 id="admin-bot-auth-title" className="text-base font-bold text-slate-900">
                  Authenticate Org Pool Bot: {authModal.bot.displayName}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Choose local interactive sign-in or headless cloud storageState import.
                </p>
              </div>
              <button
                type="button"
                disabled={authBusy}
                onClick={() => {
                  setAdminRemoteLogin(null);
                  setAuthModal(null);
                }}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {adminRemoteLogin ? (
              <div className="p-6">
                {authError && (
                  <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                    {authError}
                  </div>
                )}
                <RemoteBotLoginPanel
                  botIdentityId={adminRemoteLogin.botIdentityId}
                  email={adminRemoteLogin.email}
                  onAuthenticated={async (msgText) => {
                    setMsg({ type: 'success', text: msgText });
                    setAdminRemoteLogin(null);
                    setAuthModal(null);
                    await loadAdminData();
                  }}
                  onCancel={() => {
                    setAdminRemoteLogin(null);
                  }}
                  onError={(errMsg) => {
                    setAuthError(errMsg);
                    setAdminRemoteLogin(null);
                  }}
                />
              </div>
            ) : (
            <form onSubmit={handleAdminAuthSubmit} className="p-6 space-y-4">
              {authError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800">
                  {authError}
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Dedicated Bot Email</label>
                <input
                  type="email"
                  required
                  disabled={authBusy}
                  value={authModal.email}
                  onChange={(e) => setAuthModal({ ...authModal, email: e.target.value })}
                  placeholder="assistant-pool@company.com"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:border-indigo-600"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={() => setAuthModal({ ...authModal, method: 'interactive' })}
                  className={`p-3 rounded-xl border text-left text-xs ${
                    authModal.method === 'interactive'
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-950'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  <div className="font-bold">In-App Google Sign-In</div>
                  <div className="text-[11px] opacity-80">Direct browser sign-in</div>
                </button>
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={() => setAuthModal({ ...authModal, method: 'storageState' })}
                  className={`p-3 rounded-xl border text-left text-xs ${
                    authModal.method === 'storageState'
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-950'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  <div className="font-bold">storageState JSON</div>
                  <div className="text-[11px] opacity-80">Headless / Cloud import</div>
                </button>
              </div>

              {authModal.method === 'storageState' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Playwright storageState JSON
                  </label>
                  <textarea
                    rows={5}
                    disabled={authBusy}
                    value={authModal.storageStateText}
                    onChange={(e) => setAuthModal({ ...authModal, storageStateText: e.target.value })}
                    placeholder='{"cookies": [...]}'
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono focus:outline-none focus:border-indigo-600"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={() => setAuthModal(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={authBusy}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {authBusy ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Authenticating...
                    </>
                  ) : authModal.method === 'storageState' ? (
                    'Import Session'
                  ) : (
                    'Open Sign-In Window'
                  )}
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
