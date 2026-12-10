import { DatabaseService } from '../database.js';
import { AuthContext } from './security.js';
import { validateMeetingUrl } from './urlValidator.js';
import { WorkerManager } from './workerManager.js';
import { WorkerOrchestrator, getOrchestratorConfig } from './workerOrchestrator.js';
import { BotIdentityManager } from './botIdentityManager.js';
import {
  extractAssistantFirstName,
  formatUserAssistantName,
  GENERIC_DEFAULT_BOT_NAME,
  isGuestModeAllowedForPolicy,
  selectJoinIdentityPolicy,
} from './botIdentityPolicy.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { eventBus } from './eventBus.js';
import {
  BotIdentityMode,
  CaptureProviderType,
  MeetingEligibilityStatus,
  MeetingJob,
  MeetingProvider,
  MeetingSession,
} from '../types.js';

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
  preferredBotIdentityId?: string;
  identityMode?: BotIdentityMode;
  eligibilityStatus?: MeetingEligibilityStatus;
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
    private readonly providerRegistry: ProviderRegistry = new ProviderRegistry(),
    private readonly workerOrchestrator?: WorkerOrchestrator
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
      preferredBotIdentityId: input.preferredBotIdentityId,
      identityMode: input.identityMode,
      eligibilityStatus: input.eligibilityStatus,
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
      const ttlSec = Math.max(30, Number(process.env.IDENTITY_RESERVATION_TTL || 180));
      if (this.workerOrchestrator) {
        await this.workerOrchestrator.reclaimStaleResources(ttlSec * 1000).catch(() => {});
      } else {
        await this.db.reclaimExpiredReservations(ttlSec * 1000).catch(() => {});
      }

      const dueJobs = await this.db.getDueJobs(now.toISOString());
      const activeGlobalSessions = await this.db.getAllSessions();
      const LIVE_STATES = new Set(['PREPARING', 'JOINING', 'WAITING_FOR_ADMISSION', 'ADMITTED', 'IN_MEETING', 'RECORDING', 'PARTICIPANTS_LEFT', 'EMPTY_GRACE_PERIOD', 'PARTICIPANT_RETURNED', 'RECONNECTING']);
      let globalActiveCount = activeGlobalSessions.filter((s) => LIVE_STATES.has(s.state)).length;
      const rawMaxGlobal = process.env.MAX_GLOBAL_ACTIVE_MEETINGS;
      const maxGlobalActive =
        rawMaxGlobal === '0' || rawMaxGlobal?.trim().toLowerCase() === 'unlimited'
          ? Number.POSITIVE_INFINITY
          : Math.max(1, Number(rawMaxGlobal || 25));

      const orchestratorMode = getOrchestratorConfig().mode;
      const ignoreWorkerAffinity = orchestratorMode === 'ecs';
      const userActiveCounts = new Map<string, number>();
      const tenantActiveCounts = new Map<string, number>();
      const reservedBotCounts = new Map<string, number>();
      const dispatchTasks: Array<() => Promise<void>> = [];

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

        // Enforce configurable global, tenant, and user concurrency limits without silently dropping queued meetings
        if (globalActiveCount >= maxGlobalActive) {
          await this.db.updateSessionIdentityAllocation(session.id, {
            joinEligibilityNote: 'Queued: waiting for global active meeting capacity.',
          });
          continue;
        }
        const rawUserMax = orgPolicy.maxActiveMeetingsPerUser ?? Number(process.env.MAX_ACTIVE_MEETINGS_PER_USER ?? 3);
        const maxUserActive = rawUserMax === 0 ? Number.POSITIVE_INFINITY : rawUserMax;
        const rawTenantMax = orgPolicy.maxActiveMeetingsPerTenant ?? Number(process.env.MAX_ACTIVE_MEETINGS_PER_TENANT ?? 10);
        const maxTenantActive = rawTenantMax === 0 ? Number.POSITIVE_INFINITY : rawTenantMax;
        const userKey = `${session.orgId}:${session.createdBy}`;
        if (!userActiveCounts.has(userKey)) {
          userActiveCounts.set(userKey, await this.db.countActiveSessionsByUser(session.createdBy, session.orgId));
        }
        const userActiveCount = userActiveCounts.get(userKey)!;
        if (userActiveCount >= maxUserActive) {
          await this.db.updateSessionIdentityAllocation(session.id, {
            joinEligibilityNote: `Queued: user active limit reached (${userActiveCount}/${maxUserActive}).`,
          });
          continue;
        }
        if (!tenantActiveCounts.has(session.orgId)) {
          tenantActiveCounts.set(
            session.orgId,
            activeGlobalSessions.filter((s) => s.orgId === session.orgId && LIVE_STATES.has(s.state)).length
          );
        }
        const tenantActiveCount = tenantActiveCounts.get(session.orgId)!;
        if (tenantActiveCount >= maxTenantActive) {
          await this.db.updateSessionIdentityAllocation(session.id, {
            joinEligibilityNote: `Queued: tenant capacity limit reached (${tenantActiveCount}/${maxTenantActive}).`,
          });
          continue;
        }

        let preferredWorkerId: string | undefined;
        let selectedBotIdentityId: string | undefined = session.botIdentityId;
        let selectedBotRecord = selectedBotIdentityId ? await this.db.getBotIdentityById(selectedBotIdentityId) : null;
        let selectedIdentityMode: BotIdentityMode = session.identityMode || 'BLOCKED_AUTH_REQUIRED';
        let selectedEligibility: MeetingEligibilityStatus = session.eligibilityStatus || 'ACCESS_UNVERIFIED';
        let effectiveDisplayName = session.botDisplayName;
        let eligibilityNote = session.joinEligibilityNote;

        if (this.botIdentityManager) {
          const allIdentities = (await this.db.getBotIdentities()).map((b) => ({
            ...b,
            activeSessionCount: (b.activeSessionCount ?? (b.activeSessionId ? 1 : 0)) + (reservedBotCounts.get(b.id) ?? 0),
          }));
          const allWorkers = await this.db.getWorkers();
          if (selectedBotIdentityId && selectedIdentityMode === 'DEDICATED_ACCOUNT') {
            const pinned = allIdentities.find(
              (b) =>
                b.id === selectedBotIdentityId &&
                b.platform === session.provider &&
                b.authStatus === 'VALID' &&
                b.isEnabled &&
                (!b.organizationId || b.organizationId === session.orgId) &&
                (!b.ownerUserId || b.ownerUserId === session.createdBy) &&
                (b.activeSessionCount ?? (b.activeSessionId ? 1 : 0)) <
                  (b.profileDir && !ignoreWorkerAffinity ? 1 : (b.maxConcurrentSessions ?? 1))
            );
            if (pinned) {
              selectedBotRecord = pinned;
              preferredWorkerId = ignoreWorkerAffinity ? undefined : pinned.assignedWorkerId;
              selectedEligibility = 'ELIGIBLE';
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
              ownerUserId: session.createdBy,
              organizationId: session.orgId,
              preferredBotIdentityId: session.preferredBotIdentityId,
              botIdentities: allIdentities,
              workers: allWorkers,
              guestModeAllowed: isGuestModeAllowedForPolicy(orgPolicy),
              requireDedicatedAuth: Boolean(session.guestEscalationUsed),
              assistantGroupEmail: orgPolicy.assistantGroupEmail,
              strategy: orgPolicy.joinStrategy,
              ignoreWorkerAffinity,
            });
            selectedIdentityMode = decision.mode;
            selectedEligibility = decision.eligibilityStatus;
            selectedBotIdentityId = decision.botIdentity?.id;
            selectedBotRecord = decision.botIdentity || null;
            preferredWorkerId = decision.preferredWorkerId;
            if (decision.mode === 'DEDICATED_ACCOUNT' && decision.botIdentity) {
              effectiveDisplayName = decision.botDisplayName;
            } else if (!hasCustomName) {
              effectiveDisplayName = decision.botDisplayName;
            }
            eligibilityNote = decision.reason;

            // Wait cleanly in queue when all of this user's eligible bot identities are temporarily BUSY
            if (selectedIdentityMode === 'BLOCKED_AUTH_REQUIRED') {
              const userEligibleTotal = allIdentities.filter(
                (b) =>
                  b.platform === session.provider &&
                  b.isEnabled &&
                  b.authStatus === 'VALID' &&
                  (!b.organizationId || b.organizationId === session.orgId) &&
                  (!b.ownerUserId || b.ownerUserId === session.createdBy)
              ).length;
              if (userEligibleTotal > 0) {
                await this.db.updateSessionIdentityAllocation(session.id, {
                  joinEligibilityNote: 'Queued: waiting for one of your connected bot identities to become free.',
                  eligibilityStatus: 'ACCESS_UNVERIFIED',
                });
                continue;
              }
            }
          }
        } else if (!this.botIdentityManager) {
          selectedIdentityMode = 'GUEST_BEST_EFFORT';
          selectedEligibility = 'HOST_ADMISSION_REQUIRED';
        } else if (!orgPolicy.allowGuestFallback) {
          selectedIdentityMode = 'BLOCKED_AUTH_REQUIRED';
          selectedEligibility = 'INELIGIBLE';
        } else {
          selectedIdentityMode = 'GUEST_BEST_EFFORT';
          selectedEligibility = 'HOST_ADMISSION_REQUIRED';
        }

        if (selectedIdentityMode === 'BLOCKED_AUTH_REQUIRED') {
          await this.db.upsertJob({ ...job, status: 'FAILED', lastError: eligibilityNote, updatedAt: new Date().toISOString() });
          await this.db.transitionMeetingState(session.id, 'AUTHENTICATION_REQUIRED', 'IDENTITY_POLICY_BLOCKED', 'scheduler', {
            errorCode: 'AUTHENTICATION_REQUIRED',
            errorMessage: eligibilityNote || 'Dedicated service bot authentication required; guest fallback is disabled.',
          });
          continue;
        }

        globalActiveCount++;
        userActiveCounts.set(userKey, userActiveCount + 1);
        tenantActiveCounts.set(session.orgId, tenantActiveCount + 1);
        if (selectedBotIdentityId && selectedIdentityMode === 'DEDICATED_ACCOUNT') {
          reservedBotCounts.set(selectedBotIdentityId, (reservedBotCounts.get(selectedBotIdentityId) ?? 0) + 1);
        }

        const needsLocalWorker = provider.name === 'SELF_HOSTED';
        const excludeWorkerId =
          !preferredWorkerId && typeof job.payload?.previousWorkerId === 'string'
            ? String(job.payload.previousWorkerId)
            : undefined;
        const strictPin = !ignoreWorkerAffinity && Boolean(selectedBotRecord?.profileDir && selectedBotRecord?.assignedWorkerId);

        dispatchTasks.push(async () => {
        const reservation = needsLocalWorker
          ? this.workerOrchestrator
            ? await this.workerOrchestrator.reserveWorkerSlot({
                meetingId: session.id,
                botIdentityId: selectedBotIdentityId,
                preferredWorkerId,
                excludeWorkerId,
                strictWorkerPinning: strictPin,
              })
            : await this.workerManager.reserveWorker(session.id, preferredWorkerId, excludeWorkerId, strictPin)
          : { workerId: `${provider.name.toLowerCase()}-cloud`, fencingToken: Date.now(), endpointUrl: '' };
        if (!reservation) {
          await this.db.updateSessionIdentityAllocation(session.id, {
            joinEligibilityNote: 'Queued: waiting for an available Docker bot worker slot.',
          });
          eventBus.publish({
            type: 'WORKER_CAPACITY_QUEUED',
            meetingId: session.id,
            orgId: session.orgId,
            state: 'QUEUED',
            message: 'All worker slots are currently occupied; meeting remains queued.',
            timestamp: new Date().toISOString(),
          });
          return;
        }

        let dispatchStorageState: Record<string, unknown> | undefined;
        if (this.botIdentityManager && selectedIdentityMode === 'DEDICATED_ACCOUNT' && selectedBotIdentityId) {
          const leased = await this.db.claimBotIdentityLease(selectedBotIdentityId, session.id, {
            workerId: reservation.workerId,
            ttlSeconds: ttlSec,
            idempotencyKey: job.idempotencyKey,
          });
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
            if (needsLocalWorker) {
              if (this.workerOrchestrator) {
                await this.workerOrchestrator.releaseWorkerSlot(reservation.workerId, session.id, 'FAILED', 'BOT_CREDENTIALS_UNAVAILABLE');
              } else {
                await this.workerManager.releaseWorker(reservation.workerId, session.id);
              }
            }
            const reason = 'Dedicated bot identity lease or credentials unavailable; refusing silent guest downgrade.';
            await this.db.upsertJob({ ...job, status: 'FAILED', lastError: reason, updatedAt: new Date().toISOString() });
            await this.db.transitionMeetingState(session.id, 'AUTHENTICATION_REQUIRED', 'BOT_CREDENTIALS_UNAVAILABLE', 'scheduler', {
              errorCode: 'AUTHENTICATION_REQUIRED',
              errorMessage: reason,
            });
            return;
          }
          await this.db.updateReservationState(session.id, 'PROVISIONING').catch(() => {});
        }

        await this.db.updateSessionIdentityAllocation(session.id, {
          botIdentityId: selectedBotIdentityId,
          identityMode: selectedIdentityMode,
          eligibilityStatus: selectedEligibility,
          joinEligibilityNote: eligibilityNote,
          botDisplayName: effectiveDisplayName,
          botEmail: selectedBotRecord?.email || (selectedIdentityMode === 'GUEST_BEST_EFFORT' ? 'Guest Mode' : undefined),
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

          if (this.botIdentityManager && selectedBotIdentityId) {
            await this.db.updateReservationState(session.id, 'JOINING').catch(() => {});
          }
          if (this.workerOrchestrator) {
            await this.workerOrchestrator.markExecutionRunning(session.id).catch(() => {});
          }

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
          if (needsLocalWorker) {
            if (this.workerOrchestrator) {
              await this.workerOrchestrator.releaseWorkerSlot(reservation.workerId, session.id, 'FAILED', err.message);
            } else {
              await this.workerManager.releaseWorker(reservation.workerId, session.id);
            }
          }
          await this.botIdentityManager?.releaseLeaseBySession(session.id);

          if (session.provider === 'GOOGLE_MEET' && this.onFallbackDispatch) {
            await this.db.transitionMeetingState(session.id, 'JOINING', 'BOT_FALLBACK_DISPATCHED', 'scheduler', {
              actualDispatchAt: dispatchTs.toISOString(),
              dispatchDelayMs,
            });
            try {
              await this.onFallbackDispatch(session);
              await this.db.upsertJob({ ...job, status: 'COMPLETED', updatedAt: new Date().toISOString() });
              dispatchedCount++;
            } catch (fbErr: any) {
              await this.db.upsertJob({
                ...job,
                status: 'FAILED',
                lastError: fbErr?.message || err.message,
                updatedAt: new Date().toISOString(),
              });
              await this.db.transitionMeetingState(session.id, 'JOIN_FAILED', 'BOT_FALLBACK_FAILED', 'scheduler', {
                errorCode: 'JOIN_FAILED',
                errorMessage: fbErr?.message || err.message,
              });
            }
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
        });
      }
      if (dispatchTasks.length > 0) {
        await Promise.allSettled(dispatchTasks.map((fn) => fn()));
      }
      await this.prewarmUpcomingMeetings(now).catch(() => {});
    } finally {
      this.isTicking = false;
    }

    return dispatchedCount;
  }

  /**
   * Lookahead pre-warming: ensures enough dynamic workers are warmed ahead of upcoming
   * scheduled meetings so Chrome + PulseAudio containers are ready before start time.
   */
  public async prewarmUpcomingMeetings(now: Date = new Date()): Promise<number> {
    if (!this.workerOrchestrator) return 0;
    const cfg = getOrchestratorConfig();
    if (cfg.mode === 'pool') return 0;

    const horizonIso = new Date(now.getTime() + cfg.prewarmLeadSeconds * 1000).toISOString();
    const upcomingJobs = await this.db.getDueJobs(horizonIso);
    const activeAhead = [];
    for (const j of upcomingJobs) {
      if (j.jobType !== 'DISPATCH') continue;
      const s = await this.db.getSessionById(j.meetingId);
      if (s && (s.state === 'SCHEDULED' || s.state === 'QUEUED')) {
        activeAhead.push(s.id);
      }
    }
    return this.workerOrchestrator.ensureCapacityForDemand(activeAhead.length);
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
