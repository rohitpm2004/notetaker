import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  History,
  KeyRound,
  Layers,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BotAccountStatus,
  PoolCapacitySummary,
  PublicBotIdentityItem,
  TabType,
} from '../types/meeting';
import { RemoteBotLoginPanel } from '../components/RemoteBotLoginPanel';

export interface BotAuditEntry {
  id?: number;
  botIdentityId: string;
  actorUserId: string;
  action: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface BotStatusMeta {
  label: string;
  description: string;
  badgeClass: string;
  dotClass: string;
}

export const BOT_STATUS_META: Record<BotAccountStatus, BotStatusMeta> = {
  READY: {
    label: 'Ready',
    description: 'Ready for meetings',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  CONNECTED: {
    label: 'Connected',
    description: 'Ready for meetings',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  BUSY: {
    label: 'Busy',
    description: 'Active in a meeting',
    badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    dotClass: 'bg-indigo-500 animate-pulse',
  },
  REAUTH_REQUIRED: {
    label: 'Reauth Required',
    description: 'Reauthentication required',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
  },
  AUTH_FAILED: {
    label: 'Auth Failed',
    description: 'Action needed / Disabled',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    dotClass: 'bg-rose-500',
  },
  DISABLED: {
    label: 'Disabled',
    description: 'Action needed / Disabled',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    dotClass: 'bg-rose-500',
  },
  PENDING_CONNECTION: {
    label: 'Pending Setup',
    description: 'Awaiting Google sign-in',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    dotClass: 'bg-slate-400',
  },
  AUTHENTICATING: {
    label: 'Authenticating',
    description: 'Signing into Google',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    dotClass: 'bg-slate-500 animate-pulse',
  },
  VERIFYING: {
    label: 'Verifying',
    description: 'Checking session status',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    dotClass: 'bg-slate-500 animate-pulse',
  },
  DISCONNECTING: {
    label: 'Disconnecting',
    description: 'Removing session',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    dotClass: 'bg-slate-400',
  },
};

export function resolveBotStatus(bot: {
  canonicalStatus?: BotAccountStatus;
  identityStatus?: BotAccountStatus;
  authStatus?: 'UNCONFIGURED' | 'VALID' | 'EXPIRED' | 'REVOKED';
  isEnabled?: boolean;
  activeSessionId?: string;
}): BotAccountStatus {
  if (bot.canonicalStatus && BOT_STATUS_META[bot.canonicalStatus]) {
    return bot.canonicalStatus;
  }
  if (bot.identityStatus && BOT_STATUS_META[bot.identityStatus]) {
    return bot.identityStatus;
  }
  if (bot.isEnabled === false) return 'DISABLED';
  if (bot.activeSessionId) return 'BUSY';
  switch (bot.authStatus) {
    case 'VALID':
      return 'READY';
    case 'EXPIRED':
      return 'REAUTH_REQUIRED';
    case 'REVOKED':
      return 'AUTH_FAILED';
    case 'UNCONFIGURED':
    default:
      return 'PENDING_CONNECTION';
  }
}

export const BotStatusBadge: React.FC<{
  status: BotAccountStatus;
  showDescription?: boolean;
}> = ({ status, showDescription = false }) => {
  const meta = BOT_STATUS_META[status] || BOT_STATUS_META.PENDING_CONNECTION;
  return (
    <span
      title={meta.description}
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-semibold ${meta.badgeClass}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotClass}`} aria-hidden="true" />
      <span>{meta.label}</span>
      {showDescription && (
        <span className="hidden sm:inline font-normal opacity-80">· {meta.description}</span>
      )}
    </span>
  );
};

function formatPlatformLabel(platform?: string): string {
  switch (platform) {
    case 'GOOGLE_MEET':
      return 'Google Meet';
    case 'ZOOM':
      return 'Zoom';
    case 'MS_TEAMS':
      return 'MS Teams';
    default:
      return platform || 'Google Meet';
  }
}

function formatShortTimestamp(iso?: string): string {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Never';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const UNSAFE_ERROR_RE = /cookie|token|password|secret|bearer|authorization|eyJ|sid=|\/data\/|C:\\|\/var\/|\/tmp\//i;

function sanitizeErrorMessage(msg?: string): string | null {
  if (!msg) return null;
  if (UNSAFE_ERROR_RE.test(msg)) {
    return 'Session requires reauthentication. Click Authenticate to refresh.';
  }
  return msg;
}

interface ConnectModalState {
  mode: 'create' | 'reconnect';
  botId?: string;
  displayName: string;
  email: string;
  method: 'interactive' | 'storageState';
  storageStateText: string;
}

interface MyBotsTabProps {
  bots: PublicBotIdentityItem[];
  capacity: PoolCapacitySummary | null;
  auditLogs?: BotAuditEntry[];
  loadingBots?: boolean;
  onRefresh: () => Promise<void>;
  onSwitchTab: (tab: TabType) => void;
  onSelectMeeting?: (meetingId: string) => void;
}

export const MyBotsTab: React.FC<MyBotsTabProps> = ({
  bots,
  capacity,
  auditLogs = [],
  loadingBots = false,
  onRefresh,
  onSwitchTab,
  onSelectMeeting,
}) => {
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Add / Reconnect Modal State
  const [modal, setModal] = useState<ConnectModalState | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [modalStepLabel, setModalStepLabel] = useState<string | null>(null);
  const [remoteLogin, setRemoteLogin] = useState<{ botIdentityId: string; email: string; displayName: string } | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    onRefresh();
  }, [onRefresh]);

  const botPool = useMemo(() => {
    if (capacity?.botPool) return capacity.botPool;
    let available = 0;
    let busy = 0;
    let needsAttention = 0;
    let disabled = 0;
    for (const b of bots) {
      const s = resolveBotStatus(b);
      if (s === 'READY' || s === 'CONNECTED') available++;
      else if (s === 'BUSY') busy++;
      else if (s === 'REAUTH_REQUIRED' || s === 'AUTH_FAILED') needsAttention++;
      else if (s === 'DISABLED') disabled++;
    }
    return {
      total: bots.length,
      available,
      busy,
      needsAttention,
      disabled,
    };
  }, [capacity, bots]);

  const workerPool = capacity?.workerPool ?? {
    totalSlots: 0,
    occupiedSlots: 0,
    freeSlots: 0,
    unhealthyWorkers: 0,
    queuedMeetings: 0,
    maxGlobalActiveMeetings: 0,
    orchestratorMode: 'local',
  };

  const quota = capacity?.quota ?? {
    maxBotsPerUser: 5,
    usedBots: bots.length,
    maxActiveMeetingsPerUser: 3,
    activeMeetingsForUser: botPool.busy,
  };

  const attentionBots = useMemo(
    () =>
      bots.filter((b) => {
        const s = resolveBotStatus(b);
        return s === 'REAUTH_REQUIRED' || s === 'AUTH_FAILED';
      }),
    [bots]
  );

  const openCreateModal = () => {
    setModalError(null);
    setModalStepLabel(null);
    setModal({
      mode: 'create',
      displayName: `Assistant ${bots.length + 1}`,
      email: '',
      method: 'interactive',
      storageStateText: '',
    });
  };

  const openReconnectModal = (bot: PublicBotIdentityItem) => {
    setModalError(null);
    setModalStepLabel(null);
    setModal({
      mode: 'reconnect',
      botId: bot.id,
      displayName: bot.displayName,
      email: bot.email || '',
      method: 'interactive',
      storageStateText: '',
    });
  };

  const closeModal = () => {
    if (modalBusy) return;
    setRemoteLogin(null);
    setModal(null);
    setModalError(null);
    setModalStepLabel(null);
  };

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modal) return;

    const cleanName = modal.displayName.trim();
    const cleanEmail = modal.email.trim().toLowerCase();

    if (!cleanName) {
      setModalError('Enter an account label (e.g., "Assistant 2").');
      return;
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setModalError('Enter a valid dedicated Google email address.');
      return;
    }

    let parsedStorageState: Record<string, unknown> | undefined;
    if (modal.method === 'storageState') {
      const raw = modal.storageStateText.trim();
      if (!raw) {
        setModalError('Paste your exported Playwright storageState JSON.');
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.cookies) || parsed.cookies.length === 0) {
          setModalError('storageState JSON must include a non-empty "cookies" array.');
          return;
        }
        parsedStorageState = parsed;
      } catch {
        setModalError('Invalid JSON format. Check your storageState export and try again.');
        return;
      }
    }

    setModalBusy(true);
    setModalError(null);

    try {
      let targetBotId = modal.botId;

      if (modal.mode === 'create' && !targetBotId) {
        setModalStepLabel('Registering dedicated bot account...');
        const createRes = await fetch('/api/bot/my-bots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            displayName: cleanName,
            email: cleanEmail,
            platform: 'GOOGLE_MEET',
          }),
        });
        const createData = await createRes.json().catch(() => ({}));
        if (!createRes.ok) {
          throw new Error(
            createData.error ||
              (createRes.status >= 500
                ? `Backend server error (HTTP ${createRes.status}). Make sure the backend server on port 5000 is running.`
                : `Could not create bot account (HTTP ${createRes.status}).`)
          );
        }
        const createdBot = createData.bot || createData.identity || createData;
        targetBotId = createdBot?.id;
        if (!targetBotId) {
          throw new Error('Bot account created but response did not include an ID.');
        }
        // Save created ID onto modal state so retrying connect will not create duplicates
        setModal((prev) => (prev ? { ...prev, mode: 'reconnect', botId: targetBotId } : prev));
        await onRefresh();
      }

      if (modal.method === 'interactive') {
        setModalBusy(false);
        setModalStepLabel(null);
        setRemoteLogin({ botIdentityId: targetBotId!, email: cleanEmail, displayName: cleanName });
        return;
      }

      setModalStepLabel('Verifying and encrypting session cookies...');

      const connectRes = await fetch(`/api/bot/my-bots/${encodeURIComponent(targetBotId!)}/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          email: cleanEmail,
          ...(parsedStorageState ? { storageState: parsedStorageState } : {}),
        }),
      });
      const connectData = await connectRes.json().catch(() => ({}));
      if (!connectRes.ok) {
        throw new Error(
          connectData.error ||
            (connectRes.status >= 500
              ? `Backend server error (HTTP ${connectRes.status}) while authenticating bot session.`
              : `Failed to authenticate Google bot session (HTTP ${connectRes.status}).`)
        );
      }

      await onRefresh();
      setFeedback({
        type: 'success',
        text: connectData.message || `Connected ${cleanName} (${cleanEmail}) for meeting attendance.`,
      });
      setModal(null);
      setModalStepLabel(null);
    } catch (err: any) {
      setModalError(err?.message || 'Unable to connect Google bot account.');
    } finally {
      setModalBusy(false);
      setModalStepLabel(null);
    }
  };

  const handleVerify = async (bot: PublicBotIdentityItem) => {
    setBusyBotId(bot.id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/bot/my-bots/${encodeURIComponent(bot.id)}/verify`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      await onRefresh();
      setFeedback({
        type: res.ok && data.verified ? 'success' : 'error',
        text:
          data.message ||
          (res.ok && data.verified
            ? `${bot.displayName} verified and ready for meetings.`
            : `${bot.displayName} needs reauthentication.`),
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Verification failed.' });
    } finally {
      setBusyBotId(null);
    }
  };

  const handleToggleEnabled = async (bot: PublicBotIdentityItem) => {
    setBusyBotId(bot.id);
    setFeedback(null);
    try {
      const nextEnabled = !bot.isEnabled;
      const res = await fetch(`/api/bot/my-bots/${encodeURIComponent(bot.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ isEnabled: nextEnabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update bot state.');
      await onRefresh();
      setFeedback({
        type: 'success',
        text: `${bot.displayName} ${nextEnabled ? 'enabled' : 'disabled'}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to update bot state.' });
    } finally {
      setBusyBotId(null);
    }
  };

  const handlePriorityChange = async (bot: PublicBotIdentityItem, priority: number) => {
    setBusyBotId(bot.id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/bot/my-bots/${encodeURIComponent(bot.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ priority }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to update priority.');
      await onRefresh();
      setFeedback({
        type: 'success',
        text: `Updated dispatch priority for ${bot.displayName}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to update priority.' });
    } finally {
      setBusyBotId(null);
    }
  };

  const handleDelete = async (bot: PublicBotIdentityItem) => {
    setBusyBotId(bot.id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/bot/my-bots/${encodeURIComponent(bot.id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to remove bot account.');
      setConfirmDeleteId(null);
      await onRefresh();
      setFeedback({
        type: 'success',
        text: `Removed ${bot.displayName} from your bot pool.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to remove bot account.' });
    } finally {
      setBusyBotId(null);
    }
  };

  const quotaPct =
    quota.maxBotsPerUser > 0
      ? Math.min(100, Math.round((quota.usedBots / quota.maxBotsPerUser) * 100))
      : 0;

  return (
    <div className="space-y-6">
      {/* Top Overview Strip */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900 flex items-center gap-2">
              <Bot className="w-5 h-5 text-indigo-600" />
              My Bots
            </h1>
            <p className="text-xs text-slate-600 mt-1 max-w-2xl">
              Connect dedicated Google accounts for automatic or concurrent meeting attendance. Your personal Google Calendar login stays isolated.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onRefresh()}
              disabled={loadingBots}
              className="px-3 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingBots ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1"
            >
              <Plus className="w-4 h-4" />
              Add Google Account
            </button>
          </div>
        </div>

        {/* KPI Summary Pills + Quota Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Total Connected</p>
            <p className="text-2xl font-bold text-slate-900 mt-0.5">{botPool.total}</p>
          </div>
          <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">Available</p>
            <p className="text-2xl font-bold text-emerald-900 mt-0.5">{botPool.available}</p>
          </div>
          <div className="p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700">Busy</p>
            <p className="text-2xl font-bold text-indigo-900 mt-0.5">{botPool.busy}</p>
          </div>
          <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-700">Needs Attention</p>
            <p className="text-2xl font-bold text-amber-900 mt-0.5">{botPool.needsAttention}</p>
          </div>
        </div>

        <div className="pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 mb-1.5">
            <span className="font-medium">
              Usage Quota: <strong className="text-slate-900">{quota.usedBots} / {quota.maxBotsPerUser}</strong> accounts · up to{' '}
              <strong className="text-slate-900">{quota.maxActiveMeetingsPerUser}</strong> simultaneous calls
            </span>
            {quota.activeMeetingsForUser > 0 && (
              <span className="text-[11px] font-semibold text-indigo-700">
                {quota.activeMeetingsForUser} active call{quota.activeMeetingsForUser === 1 ? '' : 's'} right now
              </span>
            )}
          </div>
          <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                quotaPct >= 100 ? 'bg-amber-500' : 'bg-indigo-600'
              }`}
              style={{ width: `${quotaPct}%` }}
            />
          </div>
        </div>
      </div>

      {/* Separated Capacity Indicator Panel */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-600" />
              Your Bot Pool
            </h2>
            <span className="text-[11px] font-semibold text-slate-500">Account Identities</span>
          </div>
          <div className="grid grid-cols-4 gap-2 text-center">
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Connected</div>
              <div className="text-lg font-bold text-slate-900">{botPool.total}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="text-[10px] font-semibold uppercase text-emerald-700">Ready</div>
              <div className="text-lg font-bold text-emerald-900">{botPool.available}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-indigo-50 border border-indigo-200">
              <div className="text-[10px] font-semibold uppercase text-indigo-700">Busy</div>
              <div className="text-lg font-bold text-indigo-900">{botPool.busy}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
              <div className="text-[10px] font-semibold uppercase text-amber-700">Attention</div>
              <div className="text-lg font-bold text-amber-900">{botPool.needsAttention}</div>
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Each ready Google account can represent an assistant in one meeting at a time (or rotate fairly across scheduled calls).
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Server className="w-4 h-4 text-indigo-600" />
              Infrastructure Worker Pool
            </h2>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
              {workerPool.orchestratorMode || 'local'}
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2 text-center">
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[10px] font-semibold uppercase text-slate-500">Active Slots</div>
              <div className="text-lg font-bold text-slate-900">{workerPool.totalSlots}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-indigo-50 border border-indigo-200">
              <div className="text-[10px] font-semibold uppercase text-indigo-700">Occupied</div>
              <div className="text-lg font-bold text-indigo-900">{workerPool.occupiedSlots}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="text-[10px] font-semibold uppercase text-emerald-700">Free</div>
              <div className="text-lg font-bold text-emerald-900">{workerPool.freeSlots}</div>
            </div>
            <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
              <div className="text-[10px] font-semibold uppercase text-amber-700">Queued</div>
              <div className="text-lg font-bold text-amber-900">{workerPool.queuedMeetings}</div>
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Simultaneous calls depend on <strong>both</strong> available bot accounts in your pool and free worker execution slots.
          </p>
        </div>
      </div>

      {/* Expiration / Reauthentication Alert Banner */}
      {attentionBots.length > 0 && (
        <div
          role="alert"
          className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-xs text-amber-900 space-y-1">
              <p className="font-bold">
                {attentionBots.length === 1
                  ? 'One bot account requires reauthentication'
                  : `${attentionBots.length} bot accounts require reauthentication`}
              </p>
              <p className="text-amber-800">
                Affected: <span className="font-mono font-semibold">{attentionBots.map((b) => b.email || b.displayName).join(', ')}</span>.{' '}
                {botPool.available > 0
                  ? `Your ${botPool.available} other ready bot${botPool.available === 1 ? '' : 's'} continue working normally.`
                  : 'Reconnect an account below to resume authenticated meeting attendance.'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 shrink-0">
            {attentionBots.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => openReconnectModal(b)}
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-1"
              >
                Reconnect {b.email ? b.email.split('@')[0] : b.displayName}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Action Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-medium flex items-center justify-between gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notification"
            className="p-1 rounded hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Bot Account Cards Grid */}
      {bots.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center mx-auto">
            <Bot className="w-6 h-6" />
          </div>
          <h3 className="text-base font-bold text-slate-900">No dedicated bot accounts connected yet</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Add one or more secondary Google accounts so Sampark Saathi can join restricted Google Meet calls or attend overlapping meetings concurrently.
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <Plus className="w-4 h-4" />
              Add Google Account
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {bots.map((bot) => {
            const status = resolveBotStatus(bot);
            const isBusyInCall = status === 'BUSY' || Boolean(bot.activeSessionId);
            const isMutating = busyBotId === bot.id;
            const safeError = sanitizeErrorMessage(bot.lastErrorMessage);
            const priorityVal = bot.priority ?? 100;
            const isStandardPriority = [10, 100, 200].includes(priorityVal);
            const botLogs = auditLogs.filter((l) => l.botIdentityId === bot.id);
            const isActivityOpen = expandedActivityId === bot.id;
            const isConfirmingDelete = confirmDeleteId === bot.id;

            return (
              <div
                key={bot.id}
                className="bg-white rounded-2xl border border-slate-200 shadow-sm p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-3">
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      {bot.avatarUrl ? (
                        <img
                          src={bot.avatarUrl}
                          alt={bot.displayName}
                          className="w-10 h-10 rounded-xl object-cover border border-slate-200 shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-10 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 font-bold text-sm flex items-center justify-center shrink-0">
                          {(bot.displayName || 'B').charAt(0).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-sm font-bold text-slate-900 truncate">{bot.displayName}</h3>
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                            {formatPlatformLabel(bot.platform)}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-slate-500 truncate mt-0.5">
                          {bot.email || 'Email not linked yet'}
                        </p>
                      </div>
                    </div>

                    <BotStatusBadge status={status} />
                  </div>

                  {/* Active Session Indicator */}
                  {bot.activeSessionId && (
                    <div className="p-2.5 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-between gap-2 text-xs">
                      <span className="text-indigo-900 font-medium truncate">
                        Active meeting: <span className="font-mono font-semibold">{bot.activeSessionId}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectMeeting?.(bot.activeSessionId!);
                          onSwitchTab('live');
                        }}
                        className="text-indigo-700 hover:text-indigo-900 font-semibold inline-flex items-center gap-1 shrink-0 focus-visible:outline-none focus-visible:underline"
                      >
                        Live Monitor <ExternalLink className="w-3 h-3" />
                      </button>
                    </div>
                  )}

                  {/* Sanitized Error Notice */}
                  {safeError && (status === 'REAUTH_REQUIRED' || status === 'AUTH_FAILED') && (
                    <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                      {safeError}
                    </div>
                  )}

                  {/* Metadata & Priority */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-[11px] text-slate-600">
                    <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold block">
                        Last Verified
                      </span>
                      <span className="font-medium text-slate-800 flex items-center gap-1 mt-0.5">
                        <ShieldCheck className="w-3 h-3 text-slate-400 shrink-0" />
                        {formatShortTimestamp(bot.lastVerifiedAt)}
                      </span>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                      <span className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold block">
                        Last Used
                      </span>
                      <span className="font-medium text-slate-800 flex items-center gap-1 mt-0.5">
                        <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                        {formatShortTimestamp(bot.lastUsedAt)}
                      </span>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                      <label
                        htmlFor={`priority-${bot.id}`}
                        className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold block"
                      >
                        Priority
                      </label>
                      <select
                        id={`priority-${bot.id}`}
                        disabled={isMutating}
                        value={priorityVal}
                        onChange={(e) => handlePriorityChange(bot, Number(e.target.value))}
                        className="mt-0.5 w-full bg-white border border-slate-200 rounded px-1.5 py-0.5 text-[11px] font-semibold text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                      >
                        <option value={10}>High (10)</option>
                        <option value={100}>Normal (100)</option>
                        <option value={200}>Low (200)</option>
                        {!isStandardPriority && <option value={priorityVal}>Custom ({priorityVal})</option>}
                      </select>
                    </div>
                  </div>
                </div>

                {/* Actions Row */}
                <div className="space-y-2.5 pt-2 border-t border-slate-100">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => handleVerify(bot)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      Verify
                    </button>

                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => openReconnectModal(bot)}
                      className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      {bot.hasCredentials ? 'Reauthenticate' : 'Authenticate'}
                    </button>

                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => handleToggleEnabled(bot)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                    >
                      <Power className="w-3.5 h-3.5" />
                      {bot.isEnabled ? 'Disable' : 'Enable'}
                    </button>

                    <button
                      type="button"
                      onClick={() => setExpandedActivityId(isActivityOpen ? null : bot.id)}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                    >
                      <History className="w-3.5 h-3.5" />
                      Activity
                      {isActivityOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    </button>

                    <button
                      type="button"
                      disabled={isMutating || isBusyInCall}
                      title={
                        isBusyInCall
                          ? 'Cannot remove while this bot is active in a meeting'
                          : 'Remove this bot account'
                      }
                      onClick={() => setConfirmDeleteId(isConfirmingDelete ? null : bot.id)}
                      className="ml-auto px-2.5 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold inline-flex items-center gap-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Remove
                    </button>
                  </div>

                  {/* Inline Remove Confirmation */}
                  {isConfirmingDelete && (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-between gap-2 text-xs">
                      <span className="text-rose-900 font-medium">
                        Remove <strong>{bot.displayName}</strong> and clear its encrypted session?
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => handleDelete(bot)}
                          className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold"
                        >
                          {isMutating ? 'Removing...' : 'Confirm Remove'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Inline Expandable Audit Activity Drawer */}
                  {isActivityOpen && (
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        Recent Account Activity
                      </div>
                      {botLogs.length === 0 ? (
                        <p className="text-xs text-slate-500">No recent audit events recorded for this account.</p>
                      ) : (
                        <div className="max-h-32 overflow-y-auto space-y-1">
                          {botLogs.slice(0, 10).map((entry, idx) => (
                            <div
                              key={entry.id ?? idx}
                              className="flex items-center justify-between gap-2 text-[11px] text-slate-700 py-0.5 border-b border-slate-200/60 last:border-0"
                            >
                              <span className="font-semibold text-slate-800">{entry.action}</span>
                              <span className="text-slate-400 font-mono">
                                {formatShortTimestamp(entry.createdAt)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Authenticate Google Bot Account Modal */}
      {modal && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-bot-modal-title"
        >
          <div className={`bg-white rounded-2xl border border-slate-200 shadow-xl w-full ${remoteLogin ? 'max-w-3xl' : 'max-w-lg'} overflow-hidden`}>
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h2 id="add-bot-modal-title" className="text-base font-bold text-slate-900">
                  {modal.mode === 'create' ? 'Add Dedicated Google Bot Account' : `Authenticate ${modal.displayName}`}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Separate assistant identity — your personal Google Calendar account is never used.
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={modalBusy}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {remoteLogin ? (
              <div className="p-6">
                {modalError && (
                  <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                    <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{modalError}</span>
                  </div>
                )}
                <RemoteBotLoginPanel
                  botIdentityId={remoteLogin.botIdentityId}
                  email={remoteLogin.email}
                  onAuthenticated={async (msg) => {
                    await onRefresh();
                    setFeedback({ type: 'success', text: msg });
                    setRemoteLogin(null);
                    setModal(null);
                  }}
                  onCancel={() => {
                    setRemoteLogin(null);
                  }}
                  onError={(errMsg) => {
                    setModalError(errMsg);
                    setRemoteLogin(null);
                  }}
                />
              </div>
            ) : (
            <form onSubmit={handleModalSubmit} className="p-6 space-y-4">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 space-y-1">
                <p className="font-semibold text-slate-800">Why a dedicated Google account?</p>
                <p>
                  Connecting dedicated assistant accounts lets bots enter restricted Google Meet rooms and attend concurrent calls. Google passwords are <strong>never</strong> asked for or stored — only encrypted browser cookies.
                </p>
              </div>

              {modalError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                  <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{modalError}</span>
                </div>
              )}

              {modalStepLabel && (
                <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-800 flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                  <span>{modalStepLabel}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="bot-display-name" className="block text-xs font-semibold text-slate-700 mb-1">
                    Account Label
                  </label>
                  <input
                    id="bot-display-name"
                    type="text"
                    required
                    disabled={modalBusy || modal.mode === 'reconnect'}
                    placeholder="Assistant 2"
                    value={modal.displayName}
                    onChange={(e) => setModal({ ...modal, displayName: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600 disabled:bg-slate-50"
                  />
                </div>
                <div>
                  <label htmlFor="bot-email-input" className="block text-xs font-semibold text-slate-700 mb-1">
                    Dedicated Google Email
                  </label>
                  <input
                    id="bot-email-input"
                    type="email"
                    required
                    disabled={modalBusy}
                    placeholder="assistant2@gmail.com"
                    value={modal.email}
                    onChange={(e) => setModal({ ...modal, email: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600 disabled:bg-slate-50"
                  />
                </div>
              </div>

              <div>
                <span className="block text-xs font-semibold text-slate-700 mb-1.5">Connection Method</span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={modalBusy}
                    onClick={() => setModal({ ...modal, method: 'interactive' })}
                    className={`p-3 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                      modal.method === 'interactive'
                        ? 'border-indigo-600 bg-indigo-50/70 text-indigo-950'
                        : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <div className="text-xs font-bold">In-App Google Sign-In</div>
                    <div className="text-[11px] opacity-80 mt-0.5">Direct browser sign-in · No JSON needed</div>
                  </button>
                  <button
                    type="button"
                    disabled={modalBusy}
                    onClick={() => setModal({ ...modal, method: 'storageState' })}
                    className={`p-3 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                      modal.method === 'storageState'
                        ? 'border-indigo-600 bg-indigo-50/70 text-indigo-950'
                        : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <div className="text-xs font-bold">Cloud Session Import</div>
                    <div className="text-[11px] opacity-80 mt-0.5">Headless / Cloud · storageState JSON</div>
                  </button>
                </div>
              </div>

              {modal.method === 'storageState' && (
                <div>
                  <label htmlFor="bot-storage-json" className="block text-xs font-semibold text-slate-700 mb-1">
                    Playwright storageState JSON
                  </label>
                  <textarea
                    id="bot-storage-json"
                    rows={5}
                    disabled={modalBusy}
                    value={modal.storageStateText}
                    onChange={(e) => setModal({ ...modal, storageStateText: e.target.value })}
                    placeholder='{"cookies": [...], "origins": []}'
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-600"
                  />
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={modalBusy}
                  className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalBusy}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
                >
                  {modalBusy ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      Connecting...
                    </>
                  ) : modal.method === 'storageState' ? (
                    'Import & Verify Session'
                  ) : (
                    'Open Google Sign-In'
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
