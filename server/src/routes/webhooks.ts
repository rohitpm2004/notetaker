import { Router, Request, Response } from 'express';
import path from 'node:path';
import { DatabaseService, sanitizeTextValue } from '../database.js';
import { WhisperTranscriptionService } from '../transcription.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { WorkerManager } from '../services/workerManager.js';
import { WorkerOrchestrator } from '../services/workerOrchestrator.js';
import { BotIdentityManager } from '../services/botIdentityManager.js';
import { verifyWebhookSignature } from '../services/security.js';
import { finalizeMeeting } from '../services/finalization.js';
import { mapLegacyStatusToState } from '../services/stateMachine.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { NormalizedProviderEvent } from '../providers/MeetingCaptureProvider.js';
import { eventBus } from '../services/eventBus.js';
import { selectJoinIdentityPolicy } from '../services/botIdentityPolicy.js';
import { MeetingScheduler } from '../services/scheduler.js';
import { normalizeJoinStrategy } from '../types.js';

export function createWebhooksRouter(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  workerManager: WorkerManager,
  botIdentityManager?: BotIdentityManager,
  providerRegistry: ProviderRegistry = new ProviderRegistry(),
  recordingsDir: string = path.resolve(process.cwd(), 'recordings'),
  scheduler?: Pick<MeetingScheduler, 'tick'>,
  workerOrchestrator?: WorkerOrchestrator
): Router & { applyNormalizedEvent: (evt: NormalizedProviderEvent) => Promise<void> } {
  const router = Router() as Router & { applyNormalizedEvent: (evt: NormalizedProviderEvent) => Promise<void> };

  async function releaseResources(sessionId: string, execStatus: 'COMPLETED' | 'FAILED' = 'COMPLETED', reason?: string) {
    const session = await db.getSessionById(sessionId);
    if (session?.workerId) {
      if (workerOrchestrator) {
        await workerOrchestrator.releaseWorkerSlot(session.workerId, sessionId, execStatus, reason);
      } else {
        await workerManager.releaseWorker(session.workerId, sessionId);
        await db.completeWorkerExecutionByMeeting(sessionId, execStatus, reason).catch(() => {});
      }
    } else {
      await db.completeWorkerExecutionByMeeting(sessionId, execStatus, reason).catch(() => {});
    }
    await botIdentityManager?.releaseLeaseBySession(sessionId);
  }

  async function applyNormalizedEvent(evt: NormalizedProviderEvent): Promise<void> {
    if (!evt.sessionId) return;
    const session = await db.getSessionById(evt.sessionId);
    if (!session) return;

    if (evt.diagnostics) {
      await db.updateSessionDiagnostics(evt.sessionId, evt.diagnostics);
    }

    if (evt.participant?.displayName && evt.participant?.eventType) {
      await db.recordParticipantEvent({
        meetingId: evt.sessionId,
        displayName: evt.participant.displayName,
        eventType: evt.participant.eventType,
        occurredAt: new Date().toISOString(),
        source: evt.source,
      });
    }

    if (evt.nextState) {
      const updates: any = {};
      if (
        (evt.nextState === 'ADMITTED' || evt.nextState === 'IN_MEETING' || evt.nextState === 'RECORDING') &&
        !session.actualJoinAt
      ) {
        const now = new Date();
        updates.actualJoinAt = now.toISOString();
        if (session.actualDispatchAt) {
          updates.admissionDurationMs = Math.max(0, now.getTime() - new Date(session.actualDispatchAt).getTime());
        }
      }
      if (evt.errorMessage) updates.errorMessage = sanitizeTextValue(evt.errorMessage);
      if (evt.errorCode) updates.errorCode = sanitizeTextValue(evt.errorCode);

      await db.transitionMeetingState(evt.sessionId, evt.nextState, `PROVIDER_${evt.eventType.toUpperCase()}`, evt.source, updates);
      await db.updateSessionProviderInfo(evt.sessionId, {
        admissionStatus: evt.admissionStatus || evt.nextState,
        externalBotId: evt.externalBotId,
      });

      if (evt.nextState === 'WAITING_FOR_ADMISSION') {
        await db.updateReservationState(evt.sessionId, 'WAITING_FOR_HOST').catch(() => {});
        eventBus.publish({
          type: 'WAITING_FOR_ADMISSION',
          meetingId: evt.sessionId,
          orgId: session.orgId,
          state: 'WAITING_FOR_ADMISSION',
          message: 'Sampark Saathi Assistant is waiting for the meeting host to admit it.',
          timestamp: new Date().toISOString(),
        });
      } else if (evt.nextState === 'IN_MEETING' || evt.nextState === 'RECORDING') {
        await db.updateReservationState(evt.sessionId, 'RECORDING').catch(() => {});
        await db.heartbeatReservation(evt.sessionId).catch(() => {});
      } else if (evt.nextState === 'FINALIZING' || evt.nextState === 'PROCESSING') {
        await db.updateReservationState(evt.sessionId, 'FINALIZING').catch(() => {});
      }

      const failedWorkerId = session.workerId;
      // Separate Google identity auth expiration from infrastructure/host failures
      const isBotGoogleAuthFailure =
        Boolean(session.botIdentityId) &&
        session.identityMode === 'DEDICATED_ACCOUNT' &&
        (evt.errorCode === 'SIGN_IN_PAGE' ||
          evt.errorCode === 'BOT_GOOGLE_SESSION_EXPIRED' ||
          evt.errorCode === 'SESSION_EXPIRED' ||
          evt.errorCode === 'GOOGLE_AUTH_REVOKED');

      if (isBotGoogleAuthFailure && session.botIdentityId && botIdentityManager) {
        const affectedBot = await botIdentityManager.markReauthRequired(
          session.botIdentityId,
          evt.errorCode || 'SESSION_EXPIRED',
          evt.errorMessage || 'Google session expired during meeting join.',
          'webhook'
        ).catch(() => null);
        if (affectedBot) {
          eventBus.publish({
            type: 'BOT_REAUTH_REQUIRED',
            meetingId: evt.sessionId,
            orgId: session.orgId,
            state: 'REAUTH_REQUIRED',
            message: `Bot account ${affectedBot.email || affectedBot.displayName} requires reauthentication (${evt.errorCode || 'SESSION_EXPIRED'}).`,
            metadata: {
              botIdentityId: affectedBot.id,
              email: affectedBot.email,
              ownerUserId: affectedBot.ownerUserId,
            },
            timestamp: new Date().toISOString(),
          });
        }
      }

      if (evt.nextState === 'COMPLETED') {
        await releaseResources(evt.sessionId, 'COMPLETED');
      } else if (
        evt.nextState === 'FAILED' ||
        evt.nextState === 'CANCELLED' ||
        evt.nextState === 'JOIN_FAILED' ||
        evt.nextState === 'ACCESS_DENIED' ||
        evt.nextState === 'AUTHENTICATION_REQUIRED' ||
        evt.nextState === 'ORGANIZATION_POLICY_BLOCKED' ||
        evt.nextState === 'ADMISSION_TIMEOUT'
      ) {
        await releaseResources(evt.sessionId, 'FAILED', evt.errorCode || evt.errorMessage);
      }

      const GUEST_ESCALATABLE_STATES = new Set([
        'AUTHENTICATION_REQUIRED',
        'ORGANIZATION_POLICY_BLOCKED',
        'JOIN_FAILED',
        'FAILED',
      ]);

      if (
        GUEST_ESCALATABLE_STATES.has(evt.nextState) &&
        evt.errorCode !== 'GOOGLE_SECURITY_CHALLENGE' &&
        evt.errorCode !== 'HOST_DENIED' &&
        !session.actualJoinAt &&
        session.identityMode === 'GUEST_BEST_EFFORT' &&
        !session.guestEscalationUsed
      ) {
        const orgPolicy = await db.getOrgPolicy(session.orgId);
        if (normalizeJoinStrategy(orgPolicy.joinStrategy) === 'GUEST_FIRST') {
          const decision = selectJoinIdentityPolicy({
            provider: session.provider,
            ownerUserId: session.createdBy,
            organizationId: session.orgId,
            botIdentities: await db.getBotIdentitiesByOrg(session.orgId),
            workers: await db.getWorkers(),
            guestModeAllowed: false,
            requireDedicatedAuth: true,
            assistantGroupEmail: orgPolicy.assistantGroupEmail,
            strategy: 'AUTHENTICATED_FIRST',
          });
          if (decision.mode === 'DEDICATED_ACCOUNT' && decision.botIdentity) {
            await db.markSessionGuestEscalation(
              session.id,
              decision.botIdentity.id,
              decision.botIdentity.email,
              decision.botDisplayName
            );
            await db.transitionMeetingState(session.id, 'QUEUED', 'GUEST_BLOCKED_ESCALATED_TO_BOT', 'hybrid-policy');
            const nowIso = new Date().toISOString();
            await db.upsertJob({
              id: `job_${session.id}_escalated_${Date.now()}`,
              meetingId: session.id,
              jobType: 'DISPATCH',
              idempotencyKey: `dispatch_${session.id}_escalated`,
              status: 'PENDING',
              runAt: nowIso,
              fencingToken: session.fencingToken,
              attempts: 0,
              maxAttempts: 6,
              payload: {
                meetingUrl: session.meetingUrl,
                provider: session.provider,
                escalatedFromGuest: true,
                previousWorkerId: failedWorkerId,
              },
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            eventBus.publish({
              type: 'BOT_STARTING',
              meetingId: session.id,
              orgId: session.orgId,
              state: 'QUEUED',
              message: `Guest entry blocked — retrying with dedicated assistant bot (${decision.botDisplayName}).`,
              metadata: { escalatedFromGuest: true, escalatedBotId: decision.botIdentity.id },
              timestamp: nowIso,
            });
            if (scheduler) {
              try {
                await scheduler.tick();
              } catch (err) {
                console.error(`[HYBRID-ESCALATION] Immediate tick failed for ${session.id}:`, err);
              }
            }
          }
        }
      }
    }

    if (evt.artifactsAvailable && evt.externalBotId) {
      const provider = providerRegistry.get(evt.source);
      const artifacts = await provider.fetchArtifacts(evt.externalBotId, evt.sessionId, recordingsDir);
      if (artifacts.audioFilePath || artifacts.audioUrl || artifacts.videoUrl) {
        await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: evt.sessionId,
          sourceComponent: `${evt.source.toLowerCase()}-webhook`,
          audioFilePath: artifacts.audioFilePath,
          audioUrl: artifacts.audioUrl,
          videoUrl: artifacts.videoUrl,
          providedTranscript: artifacts.transcriptText,
        });
        await releaseResources(evt.sessionId);
      }
    }
  }

  router.applyNormalizedEvent = applyNormalizedEvent;

  router.post('/bot/status', verifyWebhookSignature, async (req: Request, res: Response) => {
    const selfHosted = providerRegistry.get('SELF_HOSTED');
    const normalized = selfHosted.normalizeWebhookEvent(req.body || {});
    const eventId = req.body?.eventId || normalized?.eventId;

    if (eventId) {
      const isNew = await db.recordWebhookEventOnce(String(eventId), 'bot-engine', 'status', req.body || {});
      if (!isNew) {
        res.json({ deduplicated: true });
        return;
      }
    }

    try {
      if (normalized) {
        await applyNormalizedEvent(normalized);
      } else if (req.body?.botId && req.body?.state) {
        await db.transitionMeetingState(String(req.body.botId), req.body.state, 'BOT_STATUS_WEBHOOK', 'bot-engine');
      }
      if (eventId) await db.markWebhookEventProcessed(String(eventId));
      res.json({ received: true });
    } catch (err: any) {
      if (eventId) await db.markWebhookEventFailed(String(eventId), err.message || String(err));
      res.status(202).json({ received: true, deferredToRetry: true, error: err.message });
    }
  });

  router.post('/recall', async (req: Request, res: Response) => {
    const recallProvider = providerRegistry.get('RECALL');
    if (process.env.RECALL_WEBHOOK_SECRET && !recallProvider.verifyWebhook(req)) {
      res.status(401).json({ error: 'Invalid Recall webhook signature.' });
      return;
    }

    const normalized = recallProvider.normalizeWebhookEvent(req.body || {});
    if (!normalized) {
      res.status(200).json({ ignored: true });
      return;
    }

    const isNew = await db.recordWebhookEventOnce(normalized.eventId, 'RECALL', normalized.eventType, req.body || {});
    if (!isNew) {
      res.json({ deduplicated: true });
      return;
    }

    try {
      await applyNormalizedEvent(normalized);
      await db.markWebhookEventProcessed(normalized.eventId);
      res.json({ received: true });
    } catch (err: any) {
      await db.markWebhookEventFailed(normalized.eventId, err.message || String(err));
      res.status(202).json({ received: true, deferredToRetry: true, error: err.message });
    }
  });

  router.post('/bot/recording', verifyWebhookSignature, async (req: Request, res: Response) => {
    const { eventId, botId, localFilePath, filePath, recordingUrl } = req.body || {};
    if (eventId) {
      const isNew = await db.recordWebhookEventOnce(String(eventId), 'bot-engine', 'recording', req.body || {});
      if (!isNew) {
        res.json({ deduplicated: true });
        return;
      }
    }

    if (botId) {
      try {
        const result = await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: String(botId),
          sourceComponent: 'bot-recording-webhook',
          audioFilePath: localFilePath || filePath,
          videoUrl: recordingUrl || req.body?.blobUrl,
        });
        await releaseResources(String(botId));
        if (eventId) await db.markWebhookEventProcessed(String(eventId));
        res.json({ received: true, ...result });
        return;
      } catch (err: any) {
        if (eventId) await db.markWebhookEventFailed(String(eventId), err.message || String(err));
        await releaseResources(String(botId));
        res.status(500).json({ received: true, error: err.message });
        return;
      }
    }

    res.json({ received: true });
  });

  router.post('/bot/failure', verifyWebhookSignature, async (req: Request, res: Response) => {
    const selfHosted = providerRegistry.get('SELF_HOSTED');
    const normalized = selfHosted.normalizeWebhookEvent({
      ...(req.body || {}),
      error: req.body?.errorMessage || req.body?.errorCode || 'Bot execution failed',
    });
    const eventId = req.body?.eventId || normalized?.eventId;
    if (eventId) {
      await db.recordWebhookEventOnce(String(eventId), 'bot-engine', 'failure', req.body || {});
    }
    try {
      if (normalized) {
        await applyNormalizedEvent(normalized);
      } else if (req.body?.botId) {
        await db.transitionMeetingState(String(req.body.botId), 'FAILED', 'BOT_FAILURE_WEBHOOK', 'bot-engine', {
          errorCode: sanitizeTextValue(String(req.body?.errorCode || 'BOT_ERROR')),
          errorMessage: sanitizeTextValue(String(req.body?.errorMessage || 'Bot execution failed')),
        });
        await releaseResources(String(req.body.botId));
      }
      if (eventId) await db.markWebhookEventProcessed(String(eventId));
    } catch (err: any) {
      if (eventId) await db.markWebhookEventFailed(String(eventId), err.message || String(err));
    }
    res.json({ received: true });
  });

  // Legacy ScreenApp status endpoints
  router.patch('/v2/meeting/app/bot/status', verifyWebhookSignature, async (req: Request, res: Response) => {
    const { botId, status, error, message, errorCode, diagnostics } = req.body || {};
    console.log(`[BOT-STATUS] botId=${botId}, status=${JSON.stringify(status)}${error || message ? `, error=${error || message}` : ''}`);
    if (botId && Array.isArray(status)) {
      const hasTerminalOrActiveJoin =
        status.includes('in_call_recording') ||
        status.includes('recording') ||
        status.includes('in_meeting') ||
        status.includes('joined') ||
        status.includes('finished') ||
        status.includes('done');
      const mappedState = status.includes('failed')
        ? undefined
        : status.includes('waiting_for_admission') && !hasTerminalOrActiveJoin
        ? 'WAITING_FOR_ADMISSION'
        : mapLegacyStatusToState(status[status.length - 1]);
      const normalized = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId,
        state: mappedState,
        error: status.includes('failed') ? String(error || message || errorCode || 'Bot failed') : undefined,
        errorCode,
        diagnostics,
      });
      if (normalized) {
        await applyNormalizedEvent(normalized).catch((err) => {
          console.error(`[BOT-STATUS] applyNormalizedEvent error for ${botId}:`, err?.message || err);
        });
      }
    }
    res.json({ success: true });
  });

  router.post('/v2/meeting/app/bot/log', verifyWebhookSignature, (_req: Request, res: Response) => {
    res.json({ success: true });
  });

  router.post('/bot-engine/webhook', verifyWebhookSignature, async (req: Request, res: Response) => {
    const { botId, recordingUrl, localFilePath, filePath } = req.body || {};
    if (botId) {
      try {
        await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: String(botId),
          sourceComponent: 'legacy-bot-webhook',
          audioFilePath: localFilePath || filePath,
          videoUrl: recordingUrl,
        });
        await releaseResources(String(botId));
      } catch (err: any) {
        console.error('[LEGACY-WEBHOOK] Finalize error:', err?.message);
      }
    }
    res.json({ received: true });
  });

  return router;
}
