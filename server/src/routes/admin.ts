import { Router, Request, Response } from 'express';
import { DatabaseService } from '../database.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { BotIdentityManager } from '../services/botIdentityManager.js';
import { WorkerOrchestrator } from '../services/workerOrchestrator.js';
import { requireAdminRole, requireUserAuth } from '../services/security.js';
import {
  CaptureProviderType,
  deriveCanonicalBotStatus,
  MeetingProvider,
  normalizeJoinStrategy,
  OrgJoinStrategy,
} from '../types.js';

function maskEmail(email?: string): string {
  if (!email) return '—';
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}

const VALID_JOIN_STRATEGIES = new Set<OrgJoinStrategy>([
  'GUEST_FIRST',
  'AUTHENTICATED_FIRST',
  'GUEST_ONLY',
  'AUTHENTICATED_ONLY',
  'DEDICATED_FIRST',
  'GUEST_FIRST_HYBRID',
]);

const JOINED_OR_POST_JOIN_STATES = new Set([
  'ADMITTED',
  'IN_MEETING',
  'RECORDING',
  'PARTICIPANTS_LEFT',
  'EMPTY_GRACE_PERIOD',
  'PARTICIPANT_RETURNED',
  'RECONNECTING',
  'FINALIZING',
  'PROCESSING',
  'COMPLETED',
]);

export function createAdminRouter(
  db: DatabaseService,
  providerRegistry: ProviderRegistry,
  replayWebhookEvent: (eventId: string) => Promise<{ replayed: boolean; error?: string }>,
  botIdentityManager?: BotIdentityManager,
  workerOrchestrator?: WorkerOrchestrator
): Router {
  const router = Router();

  router.get('/policy', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const [policy, providers] = await Promise.all([
        db.getOrgPolicy(orgId),
        Promise.resolve(providerRegistry.listStatus()),
      ]);
      res.json({ policy, providers });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/policy', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const current = await db.getOrgPolicy(orgId);
      const {
        defaultCaptureProvider,
        joinStrategy,
        allowGuestFallback,
        allowedPlatforms,
        requireAdminBotApproval,
        assistantGroupEmail,
        defaultBotDisplayName,
        maxBotsPerUser,
        maxActiveMeetingsPerUser,
        maxActiveMeetingsPerTenant,
      } = req.body || {};

      if (joinStrategy !== undefined && !VALID_JOIN_STRATEGIES.has(joinStrategy)) {
        res.status(400).json({ error: `Invalid joinStrategy: ${String(joinStrategy)}` });
        return;
      }

      const resolvedJoinStrategy: OrgJoinStrategy =
        joinStrategy !== undefined && VALID_JOIN_STRATEGIES.has(joinStrategy)
          ? (joinStrategy as OrgJoinStrategy)
          : current.joinStrategy || 'AUTHENTICATED_FIRST';
      const normalizedStrategy = normalizeJoinStrategy(resolvedJoinStrategy);

      const resolvedAllowGuestFallback =
        normalizedStrategy === 'AUTHENTICATED_ONLY'
          ? false
          : normalizedStrategy === 'GUEST_ONLY'
            ? true
            : typeof allowGuestFallback === 'boolean'
              ? allowGuestFallback
              : normalizedStrategy === 'GUEST_FIRST'
                ? true
                : current.allowGuestFallback;

      const updated = await db.upsertOrgPolicy({
        orgId,
        defaultCaptureProvider: (defaultCaptureProvider as CaptureProviderType) || current.defaultCaptureProvider,
        joinStrategy: resolvedJoinStrategy,
        allowGuestFallback: resolvedAllowGuestFallback,
        allowedPlatforms: Array.isArray(allowedPlatforms)
          ? (allowedPlatforms as MeetingProvider[])
          : current.allowedPlatforms,
        requireAdminBotApproval:
          typeof requireAdminBotApproval === 'boolean' ? requireAdminBotApproval : current.requireAdminBotApproval,
        assistantGroupEmail:
          assistantGroupEmail !== undefined ? String(assistantGroupEmail).trim() || undefined : current.assistantGroupEmail,
        defaultBotDisplayName:
          typeof defaultBotDisplayName === 'string' && defaultBotDisplayName.trim()
            ? defaultBotDisplayName.trim()
            : current.defaultBotDisplayName,
        maxBotsPerUser:
          typeof maxBotsPerUser === 'number' && maxBotsPerUser >= 1 && maxBotsPerUser <= 100
            ? Math.floor(maxBotsPerUser)
            : current.maxBotsPerUser,
        maxActiveMeetingsPerUser:
          typeof maxActiveMeetingsPerUser === 'number' && maxActiveMeetingsPerUser >= 1 && maxActiveMeetingsPerUser <= 50
            ? Math.floor(maxActiveMeetingsPerUser)
            : current.maxActiveMeetingsPerUser,
        maxActiveMeetingsPerTenant:
          typeof maxActiveMeetingsPerTenant === 'number' && maxActiveMeetingsPerTenant >= 1 && maxActiveMeetingsPerTenant <= 500
            ? Math.floor(maxActiveMeetingsPerTenant)
            : current.maxActiveMeetingsPerTenant,
        updatedAt: new Date().toISOString(),
      });
      res.json({ success: true, policy: updated });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/join-metrics', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const sessions = await db.getAllSessions(orgId);

      let guestDirectOrAdmitted = 0;
      let guestWaitingTimedOut = 0;
      let guestAccessRejected = 0;
      let authenticatedJoined = 0;
      let securityChallenges = 0;
      let browserOrCdpFailures = 0;
      let dockerOrAudioFailures = 0;
      let hostDenied = 0;

      for (const s of sessions) {
        const joined = Boolean(s.actualJoinAt) || JOINED_OR_POST_JOIN_STATES.has(s.state);

        if (s.identityMode === 'GUEST_BEST_EFFORT' && !s.guestEscalationUsed && joined) {
          guestDirectOrAdmitted++;
        }
        if (s.state === 'ADMISSION_TIMEOUT' || s.errorCode === 'GUEST_ADMISSION_TIMEOUT') {
          guestWaitingTimedOut++;
        }
        if (
          s.errorCode === 'GUEST_ACCESS_REJECTED' ||
          s.guestEscalationUsed ||
          (s.state === 'AUTHENTICATION_REQUIRED' && s.identityMode === 'GUEST_BEST_EFFORT')
        ) {
          guestAccessRejected++;
        }
        if (s.identityMode === 'DEDICATED_ACCOUNT' && joined) {
          authenticatedJoined++;
        }
        if (s.errorCode === 'GOOGLE_SECURITY_CHALLENGE' || s.state === 'ORGANIZATION_POLICY_BLOCKED') {
          securityChallenges++;
        }
        if (s.errorCode === 'CHROME_START_FAILURE' || s.errorCode === 'CDP_CONNECTION_FAILURE') {
          browserOrCdpFailures++;
        }
        if (
          s.errorCode === 'DOCKER_WORKER_UNHEALTHY' ||
          s.errorCode === 'AUDIO_INITIALIZATION_FAILURE' ||
          s.errorCode === 'RECORDING_INITIALIZATION_FAILURE'
        ) {
          dockerOrAudioFailures++;
        }
        if (s.state === 'ACCESS_DENIED' || s.errorCode === 'ACCESS_DENIED' || s.errorCode === 'HOST_DENIED') {
          hostDenied++;
        }
      }

      res.json({
        totalSessions: sessions.length,
        guestDirectOrAdmitted,
        guestWaitingTimedOut,
        guestAccessRejected,
        authenticatedJoined,
        securityChallenges,
        browserOrCdpFailures,
        dockerOrAudioFailures,
        hostDenied,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * GET /api/admin/fleet
   * Privacy-safe admin view separating org worker pool capacity, active executions, and masked user bot summaries.
   */
  router.get('/fleet', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const userId = req.auth?.userId || 'admin';
      const [orgBots, workers, executions, sessions, policy] = await Promise.all([
        db.getBotIdentitiesByOrg(orgId),
        db.getWorkers(),
        db.getWorkerExecutions(),
        db.getAllSessions(orgId),
        db.getOrgPolicy(orgId),
      ]);

      const capacity = botIdentityManager
        ? await botIdentityManager.computePoolCapacitySummary(userId, orgId)
        : undefined;

      const userBots = orgBots
        .filter((b) => Boolean(b.ownerUserId))
        .map((b) => ({
          id: b.id,
          displayName: b.displayName,
          maskedEmail: maskEmail(b.email),
          ownerUserId: b.ownerUserId,
          platform: b.platform,
          canonicalStatus: deriveCanonicalBotStatus(b),
          authStatus: b.authStatus,
          isEnabled: b.isEnabled,
          activeSessionId: b.activeSessionId,
          lastErrorCode: b.lastErrorCode,
          lastVerifiedAt: b.lastVerifiedAt,
        }));

      const healthyWorkers = workers.filter((w) => w.status !== 'OFFLINE' && w.status !== 'DRAINING');
      const totalSlots = healthyWorkers.reduce((s, w) => s + Math.max(0, w.maxCapacity || 1), 0);
      const freeSlots = healthyWorkers.reduce((s, w) => s + (w.status === 'IDLE' ? Math.max(0, w.capacity) : 0), 0);
      const workerPool = capacity?.workerPool ?? {
        totalSlots,
        occupiedSlots: Math.max(0, totalSlots - freeSlots),
        freeSlots,
        unhealthyWorkers: workers.length - healthyWorkers.length,
        queuedMeetings: sessions.filter((s) => s.state === 'QUEUED').length,
        maxGlobalActiveMeetings: policy.maxActiveMeetingsPerTenant ?? Number(process.env.MAX_GLOBAL_ACTIVE_MEETINGS || 10),
        orchestratorMode: process.env.WORKER_ORCHESTRATOR_MODE || 'POOL',
      };

      res.json({
        userBots,
        workerPool,
        elasticScaling: workerOrchestrator?.getElasticStatus(),
        executions: executions.slice(0, 30),
        workers,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/webhooks/dead-letter', requireUserAuth, requireAdminRole, async (_req: Request, res: Response) => {
    try {
      const events = await db.getFailedOrDeadLetterWebhooks(50);
      res.json({ events });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/webhooks/:eventId/replay', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    try {
      const eventId = String(req.params.eventId);
      const result = await replayWebhookEvent(eventId);
      res.status(result.replayed ? 200 : 400).json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
