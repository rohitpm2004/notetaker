import { Router, Request, Response } from 'express';
import { DatabaseService } from '../database.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { requireAdminRole, requireUserAuth } from '../services/security.js';
import { CaptureProviderType, MeetingProvider, normalizeJoinStrategy, OrgJoinStrategy } from '../types.js';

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
  replayWebhookEvent: (eventId: string) => Promise<{ replayed: boolean; error?: string }>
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
