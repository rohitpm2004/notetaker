import crypto from 'node:crypto';
import type { Request } from 'express';
import { MeetingProvider, MeetingState } from '../types.js';
import { mapLegacyStatusToState } from '../services/stateMachine.js';
import {
  MeetingCaptureProvider,
  NormalizedArtifacts,
  NormalizedProviderEvent,
  ProviderScheduleRequest,
  ProviderScheduleResult,
  ProviderStatusSnapshot,
} from './MeetingCaptureProvider.js';

function getProviderJoinPath(provider: MeetingProvider): string {
  switch (provider) {
    case 'GOOGLE_MEET':
      return '/google/join';
    case 'ZOOM':
      return '/zoom/join';
    case 'MS_TEAMS':
      return '/microsoft/join';
  }
}

const INFRASTRUCTURE_ERROR_CODES = [
  'CHROME_START_FAILURE',
  'CDP_CONNECTION_FAILURE',
  'DOCKER_WORKER_UNHEALTHY',
  'AUDIO_INITIALIZATION_FAILURE',
  'RECORDING_INITIALIZATION_FAILURE',
] as const;

export function mapFailureReasonToState(
  reasonOrCode: string,
  explicitErrorCode?: string
): { nextState: MeetingState; errorCode: string } {
  const combinedUpper = `${explicitErrorCode || ''} ${reasonOrCode}`.toUpperCase();
  const combinedLower = `${explicitErrorCode || ''} ${reasonOrCode}`.toLowerCase();

  for (const infraCode of INFRASTRUCTURE_ERROR_CODES) {
    if (combinedUpper.includes(infraCode)) {
      return { nextState: 'FAILED', errorCode: infraCode };
    }
  }

  if (
    combinedUpper.includes('HOST_DENIED') ||
    combinedLower.includes('someone in the call denied') ||
    combinedLower.includes('denied your request')
  ) {
    return { nextState: 'ACCESS_DENIED', errorCode: 'HOST_DENIED' };
  }

  if (combinedUpper.includes('GOOGLE_SECURITY_CHALLENGE')) {
    return { nextState: 'ORGANIZATION_POLICY_BLOCKED', errorCode: 'GOOGLE_SECURITY_CHALLENGE' };
  }

  if (
    combinedUpper.includes('GUEST_ACCESS_REJECTED') ||
    combinedLower.includes("you can't join this video call") ||
    combinedLower.includes("can't join") ||
    combinedLower.includes('cant join')
  ) {
    return { nextState: 'AUTHENTICATION_REQUIRED', errorCode: 'GUEST_ACCESS_REJECTED' };
  }

  if (
    combinedLower.includes('requires_sign_in') ||
    combinedLower.includes('requiressignin') ||
    combinedLower.includes('sign_in_page') ||
    combinedLower.includes('sign in')
  ) {
    return {
      nextState: 'AUTHENTICATION_REQUIRED',
      errorCode: explicitErrorCode || 'AUTHENTICATION_REQUIRED',
    };
  }

  if (
    combinedUpper.includes('GUEST_ADMISSION_TIMEOUT') ||
    combinedLower.includes('timeout') ||
    combinedLower.includes('lobby')
  ) {
    return { nextState: 'ADMISSION_TIMEOUT', errorCode: 'GUEST_ADMISSION_TIMEOUT' };
  }

  if (combinedLower.includes('denied') || combinedLower.includes('rejected')) {
    return { nextState: 'ACCESS_DENIED', errorCode: explicitErrorCode || 'ACCESS_DENIED' };
  }

  if (
    combinedLower.includes('restricted') ||
    combinedLower.includes('organization') ||
    combinedLower.includes('blocked')
  ) {
    return {
      nextState: 'ORGANIZATION_POLICY_BLOCKED',
      errorCode: explicitErrorCode || 'ORGANIZATION_POLICY_BLOCKED',
    };
  }

  return { nextState: 'FAILED', errorCode: explicitErrorCode || 'FAILED' };
}

export class ExistingSelfHostedBotProvider implements MeetingCaptureProvider {
  public readonly name = 'SELF_HOSTED' as const;

  public isConfigured(): boolean {
    return true;
  }

  public async scheduleBot(request: ProviderScheduleRequest): Promise<ProviderScheduleResult> {
    if (!request.endpointUrl) {
      throw new Error(`No worker endpointUrl available for session ${request.session.id}`);
    }
    const joinPath = getProviderJoinPath(request.session.provider);
    const res = await fetch(`${request.endpointUrl}${joinPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.BOT_SERVICE_KEY ? { 'x-sa-api-key': process.env.BOT_SERVICE_KEY } : {}),
      },
      body: JSON.stringify({
        ...(process.env.BOT_SERVICE_KEY ? { bearerToken: process.env.BOT_SERVICE_KEY } : {}),
        url: request.session.meetingUrl,
        name: request.botDisplayName,
        teamId: request.session.orgId,
        timezone: request.session.originalTimezone,
        userId: request.session.createdBy,
        botId: request.session.id,
        fencingToken: request.session.fencingToken,
        maxDurationMinutes: request.session.maxDurationMinutes,
        emptyGraceSeconds: request.session.emptyGraceSeconds,
        webhookUrl: request.webhookUrl,
        identityMode: request.identityMode,
        botIdentityId: request.botIdentity?.id,
        storageState: request.storageState,
        ...(request.botIdentity?.profileDir ? { userDataDir: request.botIdentity.profileDir } : {}),
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Worker ${request.workerId || 'unknown'} returned ${res.status}: ${errText}`);
    }

    return {
      externalBotId: request.session.id,
      accepted: true,
      provider: this.name,
    };
  }

  public async updateScheduledBot(): Promise<void> {
    // Self-hosted jobs reschedule directly via MeetingScheduler durable meeting_jobs.
  }

  public async cancelBot(): Promise<void> {
    // Cancellation marks DB pending jobs cancelled; running bots stop via removeBot when supported.
  }

  public async getBotStatus(): Promise<ProviderStatusSnapshot | null> {
    return null;
  }

  public async removeBot(): Promise<void> {
    // Future: signal active worker stop endpoint if running.
  }

  public verifyWebhook(req: Request): boolean {
    const secret = process.env.BOT_WEBHOOK_SECRET;
    if (!secret) return true;
    const signature = String(req.headers['x-webhook-signature'] || '');
    if (!signature) return false;
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  public normalizeWebhookEvent(payload: Record<string, unknown>): NormalizedProviderEvent | null {
    const sessionId = String(payload.botId || payload.sessionId || payload.meetingId || '');
    if (!sessionId) return null;

    const eventId = String(
      payload.eventId ||
        `self_${sessionId}_${payload.state || payload.error || 'evt'}_${crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 10)}`
    );

    const diagnostics =
      payload.diagnostics && typeof payload.diagnostics === 'object' && !Array.isArray(payload.diagnostics)
        ? (payload.diagnostics as Record<string, unknown>)
        : undefined;

    const errField = payload.error || payload.errorMessage;
    const explicitErrorCode = payload.errorCode ? String(payload.errorCode) : undefined;
    const isGenericFailState = !payload.state || String(payload.state).toLowerCase() === 'failed';
    if ((errField || explicitErrorCode) && isGenericFailState) {
      const errText = String(errField || explicitErrorCode || 'Bot execution failed');
      const classified = mapFailureReasonToState(errText, explicitErrorCode);
      return {
        eventId,
        source: this.name,
        eventType: 'bot.failure',
        externalBotId: sessionId,
        sessionId,
        nextState: classified.nextState,
        admissionStatus: classified.nextState,
        errorCode: classified.errorCode,
        errorMessage: errText,
        diagnostics,
        rawPayload: payload,
      };
    }

    const rawState = payload.state
      ? String(payload.state)
      : Array.isArray(payload.status) && payload.status.length > 0
      ? String(payload.status[payload.status.length - 1])
      : '';

    const nextState = rawState ? mapLegacyStatusToState(rawState) : undefined;
    const participantObj = payload.participant as Record<string, unknown> | undefined;
    const participant =
      participantObj?.displayName && participantObj?.eventType
        ? {
            displayName: String(participantObj.displayName),
            eventType: String(participantObj.eventType) as 'JOINED' | 'LEFT',
          }
        : undefined;

    return {
      eventId,
      source: this.name,
      eventType: String(payload.eventType || 'bot.status'),
      externalBotId: sessionId,
      sessionId,
      nextState,
      admissionStatus: nextState,
      errorCode: explicitErrorCode,
      errorMessage: payload.error ? String(payload.error) : undefined,
      participant,
      diagnostics,
      rawPayload: payload,
    };
  }

  public async fetchArtifacts(): Promise<NormalizedArtifacts> {
    // Self-hosted bots upload recordings directly to /api/webhooks/bot/recording.
    return {};
  }
}
