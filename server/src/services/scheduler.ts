import { DatabaseService } from '../database.js';
import { AuthContext } from './security.js';
import { validateMeetingUrl } from './urlValidator.js';
import { WorkerManager } from './workerManager.js';
import { BotIdentityManager } from './botIdentityManager.js';
import {
  extractAssistantFirstName,
  formatUserAssistantName,
  GENERIC_DEFAULT_BOT_NAME,
  isGuestModeAllowedForPolicy,
  selectJoinIdentityPolicy,
} from './botIdentityPolicy.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { BotIdentityMode, CaptureProviderType, MeetingJob, MeetingProvider, MeetingSession } from '../types.js';

/**
 * Converts a local date (`YYYY-MM-DD`) and time (`HH:mm`) in an IANA timezone
 * into a UTC ISO-8601 string without external timezone libraries.
 */
export function convertZonedDateTimeToUtc(
  dateStr: string,
  timeStr: string,
  ianaTimezone: string
): string {
  // Validate IANA timezone
  new Intl.DateTimeFormat('en-US', { timeZone: ianaTimezone });

  const [year, month, day] = dateStr.split('-').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  if (!year || !month || !day || Number.isNaN(hour) || Number.isNaN(minute)) {
    throw new Error('Invalid date or time format. Expected YYYY-MM-DD and HH:mm.');
  }

  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(new Date(naiveUtcMs));
  const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const zonedMs = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day'),
    getPart('hour') === 24 ? 0 : getPart('hour'),
    getPart('minute'),
    getPart('second')
  );

  const offsetMs = zonedMs - naiveUtcMs;
  return new Date(naiveUtcMs - offsetMs).toISOString();
}

export function getProviderJoinPath(provider: MeetingProvider): string {
  switch (provider) {
    case 'GOOGLE_MEET':
      return '/google/join';
    case 'ZOOM':
      return '/zoom/join';
    case 'MS_TEAMS':
      return '/microsoft/join';
  }
}

export interface ScheduleInput {
  meetingTitle: string;
  meetingUrl: string;
  platform?: MeetingProvider;
  scheduledDate?: string;
  scheduledTime?: string;
  scheduledAt?: string;
  timezone: string;
  botDisplayName: string;
  botEmail?: string;
  botIdentityId?: string;
  identityMode?: BotIdentityMode;
  joinEligibilityNote?: string;
  captureProvider?: CaptureProviderType;
  dedupKey?: string;
  maxDurationMinutes: number;
  emptyGraceSeconds: number;
  recordingPreferences: {
    recordVideo: boolean;
    recordAudio: boolean;
    captureSlides: boolean;
  };
}

export class MeetingScheduler {
  private pollTimer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly workerManager: WorkerManager,
    private readonly onFallbackDispatch?: (session: MeetingSession) => Promise<void>,
    private readonly botIdentityManager?: BotIdentityManager,
    private readonly providerRegistry: ProviderRegistry = new ProviderRegistry()
  ) {}

  public async scheduleMeeting(
    input: ScheduleInput,
    auth: AuthContext,
    immediate: boolean = false
  ): Promise<MeetingSession> {
    const validation = validateMeetingUrl(input.meetingUrl, input.platform);
    if (!validation.valid || !validation.provider || !validation.normalizedUrl) {
      throw new Error(validation.reason || 'Invalid meeting URL');
    }

    let scheduledUtc: string;
    if (immediate) {
      scheduledUtc = new Date().toISOString();
    } else if (input.scheduledDate && input.scheduledTime) {
      scheduledUtc = convertZonedDateTimeToUtc(input.scheduledDate, input.scheduledTime, input.timezone);
    } else if (input.scheduledAt) {
      const parsed = new Date(input.scheduledAt);
      if (Number.isNaN(parsed.getTime())) throw new Error('Invalid scheduledAt timestamp');
      scheduledUtc = parsed.toISOString();
    } else {
      scheduledUtc = new Date().toISOString();
    }

    const now = new Date().toISOString();
    const id = `meet_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    let resolvedBotDisplayName = input.botDisplayName;
    if (!resolvedBotDisplayName || resolvedBotDisplayName === GENERIC_DEFAULT_BOT_NAME) {
      const owner = await this.db.getUserById(auth.userId);
      if (owner) {
        resolvedBotDisplayName = formatUserAssistantName(owner.displayName || owner.email);
      }
    }

    const session: MeetingSession = {
      id,
      orgId: auth.orgId,
      createdBy: auth.userId,
      meetingTitle: input.meetingTitle,
      provider: validation.provider,
      meetingUrl: validation.normalizedUrl,
      scheduledAt: scheduledUtc,
      originalTimezone: input.timezone,
      state: immediate ? 'QUEUED' : 'SCHEDULED',
      fencingToken: 0,
      maxDurationMinutes: input.maxDurationMinutes,
      emptyGraceSeconds: input.emptyGraceSeconds,
      botDisplayName: resolvedBotDisplayName,
      botEmail: input.botEmail,
      botIdentityId: input.botIdentityId,
      identityMode: input.identityMode,
      joinEligibilityNote: input.joinEligibilityNote,
      guestEscalationUsed: false,
      captureSource: 'BOT',
      captureProvider: input.captureProvider || 'SELF_HOSTED',
      dedupKey: input.dedupKey,
      recordingPreferences: input.recordingPreferences,
      createdAt: now,
      updatedAt: now,
    };

    const job: MeetingJob = {
      id: `job_${id}_dispatch`,
      meetingId: id,
      jobType: 'DISPATCH',
      idempotencyKey: `dispatch:${id}:0`,
      status: 'PENDING',
      runAt: scheduledUtc,
      fencingToken: 0,
      attempts: 0,
      maxAttempts: 3,
      payload: { provider: validation.provider, url: validation.normalizedUrl },
      createdAt: now,
      updatedAt: now,
    };

    await this.db.createScheduledMeeting(session, job);

    if (immediate) {
      // Trigger tick asynchronously so HTTP response returns immediately
      setImmediate(() => {
        this.tick().catch((err) => console.error('[SCHEDULER] Immediate tick error:', err));
      });
    }

    return session;
  }

  public async tick(now: Date = new Date()): Promise<number> {
    if (this.isTicking) return 0;
    this.isTicking = true;
    let dispatchedCount = 0;

    try {
      const dueJobs = await this.db.getDueJobs(now.toISOString());
      for (const job of dueJobs) {
        if (job.jobType !== 'DISPATCH') continue;

        const session = await this.db.getSessionById(job.meetingId);
        const dispatchableStates = new Set([
          'SCHEDULED',
          'QUEUED',
          'ADMISSION_TIMEOUT',
          'JOIN_FAILED',
          'AUTHENTICATION_REQUIRED',
          'ACCESS_DENIED',
          'ORGANIZATION_POLICY_BLOCKED',
        ]);
        if (!session || !dispatchableStates.has(session.state)) {
          await this.db.upsertJob({ ...job, status: 'CANCELLED', updatedAt: new Date().toISOString() });
          continue;
        }

        const orgPolicy = await this.db.getOrgPolicy(session.orgId);
        const provider = this.providerRegistry.resolveForOrg(session.captureProvider || orgPolicy.defaultCaptureProvider);

        let preferredWorkerId: string | undefined;
        let selectedBotIdentityId: string | undefined = session.botIdentityId;
        let selectedBotRecord = selectedBotIdentityId ? await this.db.getBotIdentityById(selectedBotIdentityId) : null;
        let selectedIdentityMode: BotIdentityMode = session.identityMode || 'BLOCKED_AUTH_REQUIRED';
        let effectiveDisplayName = session.botDisplayName;
        let eligibilityNote = session.joinEligibilityNote;

        if (this.botIdentityManager) {
          const allIdentities = await this.db.getBotIdentities();
          const allWorkers = await this.db.getWorkers();
          if (selectedBotIdentityId && selectedIdentityMode === 'DEDICATED_ACCOUNT') {
            const pinned = allIdentities.find(
              (b) =>
                b.id === selectedBotIdentityId &&
                b.platform === session.provider &&
                b.authStatus === 'VALID' &&
                b.isEnabled &&
                (b.activeSessionCount ?? (b.activeSessionId ? 1 : 0)) <
                  (b.profileDir ? 1 : (b.maxConcurrentSessions ?? 1))
            );
            if (pinned) {
              selectedBotRecord = pinned;
              preferredWorkerId = pinned.assignedWorkerId;
              effectiveDisplayName = pinned.displayName;
            } else {
              selectedBotIdentityId = undefined;
              selectedBotRecord = null;
            }
          }

          if (!selectedBotIdentityId) {
            const ownerProfile = await this.db.getUserById(session.createdBy);
            const hasCustomName = Boolean(
              effectiveDisplayName &&
                effectiveDisplayName !== GENERIC_DEFAULT_BOT_NAME &&
                !/'s\s+assistant$/i.test(effectiveDisplayName)
            );
            const employeeFirstName = ownerProfile
              ? extractAssistantFirstName(ownerProfile.displayName || ownerProfile.email)
              : extractAssistantFirstName(effectiveDisplayName);
            const decision = selectJoinIdentityPolicy({
              provider: session.provider,
              employeeFirstName,
              botIdentities: allIdentities,
              workers: allWorkers,
              guestModeAllowed: isGuestModeAllowedForPolicy(orgPolicy),
              requireDedicatedAuth: Boolean(session.guestEscalationUsed),
              assistantGroupEmail: orgPolicy.assistantGroupEmail,
              strategy: orgPolicy.joinStrategy,
            });
            selectedIdentityMode = decision.mode;
            selectedBotIdentityId = decision.botIdentity?.id;
            selectedBotRecord = decision.botIdentity || null;
            preferredWorkerId = decision.preferredWorkerId;
            if (decision.mode === 'DEDICATED_ACCOUNT' && decision.botIdentity) {
              effectiveDisplayName = decision.botDisplayName;
            } else if (!hasCustomName) {
              effectiveDisplayName = decision.botDisplayName;
            }
            eligibilityNote = decision.reason;
          }
        } else if (!this.botIdentityManager) {
          // Legacy scheduler-only unit tests construct MeetingScheduler without BotIdentityManager
          selectedIdentityMode = 'GUEST_BEST_EFFORT';
        } else if (!orgPolicy.allowGuestFallback) {
          selectedIdentityMode = 'BLOCKED_AUTH_REQUIRED';
        } else {
          selectedIdentityMode = 'GUEST_BEST_EFFORT';
        }

        if (selectedIdentityMode === 'BLOCKED_AUTH_REQUIRED') {
          await this.db.upsertJob({ ...job, status: 'FAILED', lastError: eligibilityNote, updatedAt: new Date().toISOString() });
          await this.db.transitionMeetingState(session.id, 'AUTHENTICATION_REQUIRED', 'IDENTITY_POLICY_BLOCKED', 'scheduler', {
            errorCode: 'AUTHENTICATION_REQUIRED',
            errorMessage: eligibilityNote || 'Dedicated service bot authentication required; guest fallback is disabled.',
          });
          continue;
        }

        const needsLocalWorker = provider.name === 'SELF_HOSTED';
        const excludeWorkerId =
          !preferredWorkerId && typeof job.payload?.previousWorkerId === 'string'
            ? String(job.payload.previousWorkerId)
            : undefined;
        const reservation = needsLocalWorker
          ? await this.workerManager.reserveWorker(session.id, preferredWorkerId, excludeWorkerId)
          : { workerId: `${provider.name.toLowerCase()}-cloud`, fencingToken: Date.now(), endpointUrl: '' };
        if (!reservation) {
          continue;
        }

        let dispatchStorageState: Record<string, unknown> | undefined;
        if (this.botIdentityManager && selectedIdentityMode === 'DEDICATED_ACCOUNT' && selectedBotIdentityId) {
          const leased = await this.botIdentityManager.claimLease(selectedBotIdentityId, session.id);
          if (leased) {
            dispatchStorageState =
              (await this.botIdentityManager.getDecryptedStorageStateForDispatch(selectedBotIdentityId, session.id)) ||
              undefined;
          }
          const requiresCookieBlob =
            !selectedBotRecord?.providerLoginGroupId &&
            selectedBotRecord?.authType !== 'RECALL_LOGIN_GROUP' &&
            !selectedBotRecord?.profileDir;
          if (!leased || (needsLocalWorker && requiresCookieBlob && !dispatchStorageState)) {
            await this.botIdentityManager.releaseLeaseBySession(session.id);
            if (needsLocalWorker) await this.workerManager.releaseWorker(reservation.workerId, session.id);
            const reason = 'Dedicated bot identity lease or credentials unavailable; refusing silent guest downgrade.';
            await this.db.upsertJob({ ...job, status: 'FAILED', lastError: reason, updatedAt: new Date().toISOString() });
            await this.db.transitionMeetingState(session.id, 'AUTHENTICATION_REQUIRED', 'BOT_CREDENTIALS_UNAVAILABLE', 'scheduler', {
              errorCode: 'AUTHENTICATION_REQUIRED',
              errorMessage: reason,
            });
            continue;
          }
        }

        await this.db.updateSessionIdentityAllocation(session.id, {
          botIdentityId: selectedBotIdentityId,
          identityMode: selectedIdentityMode,
          joinEligibilityNote: eligibilityNote,
          botDisplayName: effectiveDisplayName,
        });

        const dispatchTs = new Date();
        const dispatchDelayMs = Math.max(0, dispatchTs.getTime() - new Date(session.scheduledAt).getTime());

        await this.db.upsertJob({
          ...job,
          status: 'LEASED',
          leaseOwner: reservation.workerId,
          fencingToken: reservation.fencingToken,
          attempts: job.attempts + 1,
          updatedAt: dispatchTs.toISOString(),
        });

        await this.db.transitionMeetingState(session.id, 'PREPARING', 'WORKER_RESERVED', 'scheduler', {
          workerId: reservation.workerId,
          fencingToken: reservation.fencingToken,
        });

        const webhookUrl =
          provider.name === 'RECALL'
            ? `${process.env.CONTROL_PLANE_PUBLIC_URL || 'http://localhost:5000'}/api/webhooks/recall`
            : `${process.env.CONTROL_PLANE_PUBLIC_URL || 'http://host.docker.internal:5000'}/api/webhooks/bot/recording`;

        console.log(
          `[SCHEDULER] Dispatching ${session.id} (${session.provider}, provider=${provider.name}, mode=${selectedIdentityMode}, bot=${selectedBotIdentityId || 'guest'}) via ${reservation.workerId}`
        );

        try {
          const scheduleRes = await provider.scheduleBot({
            session: { ...session, fencingToken: reservation.fencingToken },
            identityMode: selectedIdentityMode,
            botDisplayName: effectiveDisplayName,
            botIdentity: selectedBotRecord || undefined,
            storageState: dispatchStorageState,
            loginGroupId: selectedBotRecord?.providerLoginGroupId,
            workerId: reservation.workerId,
            endpointUrl: reservation.endpointUrl,
            webhookUrl,
            joinAt: session.scheduledAt,
          });

          await this.db.transitionMeetingState(session.id, 'JOINING', 'BOT_DISPATCHED', 'scheduler', {
            actualDispatchAt: dispatchTs.toISOString(),
            dispatchDelayMs,
          });

          await this.db.updateSessionProviderInfo(session.id, {
            captureProvider: scheduleRes.provider,
            externalBotId: scheduleRes.externalBotId,
          });

          await this.db.upsertJob({
            ...job,
            status: 'COMPLETED',
            leaseOwner: reservation.workerId,
            fencingToken: reservation.fencingToken,
            updatedAt: new Date().toISOString(),
          });
          dispatchedCount++;
        } catch (err: any) {
          if (needsLocalWorker) await this.workerManager.releaseWorker(reservation.workerId, session.id);
          await this.botIdentityManager?.releaseLeaseBySession(session.id);

          if (session.provider === 'GOOGLE_MEET' && this.onFallbackDispatch) {
            await this.db.transitionMeetingState(session.id, 'JOINING', 'BOT_FALLBACK_DISPATCHED', 'scheduler', {
              actualDispatchAt: dispatchTs.toISOString(),
              dispatchDelayMs,
            });
            await this.onFallbackDispatch(session);
            await this.db.upsertJob({ ...job, status: 'COMPLETED', updatedAt: new Date().toISOString() });
            dispatchedCount++;
          } else {
            const nextAttempts = job.attempts + 1;
            const exhausted = nextAttempts >= job.maxAttempts;
            await this.db.upsertJob({
              ...job,
              status: exhausted ? 'FAILED' : 'PENDING',
              attempts: nextAttempts,
              lastError: err.message,
              runAt: new Date(Date.now() + 10_000).toISOString(),
              updatedAt: new Date().toISOString(),
            });
            if (exhausted) {
              await this.db.transitionMeetingState(session.id, 'JOIN_FAILED', 'DISPATCH_EXHAUSTED', 'scheduler', {
                errorCode: 'WORKER_UNREACHABLE',
                errorMessage: err.message,
              });
            } else {
              await this.db.transitionMeetingState(session.id, 'QUEUED', 'DISPATCH_RETRY_QUEUED', 'scheduler', {
                errorMessage: err.message,
              });
            }
          }
        }
      }
    } finally {
      this.isTicking = false;
    }

    return dispatchedCount;
  }

  public start(intervalMs: number = 5000): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      this.tick().catch((err) => console.error('[SCHEDULER] Tick error:', err));
    }, intervalMs);
  }

  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
