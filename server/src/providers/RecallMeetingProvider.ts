import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { MeetingState } from '../types.js';
import {
  MeetingCaptureProvider,
  NormalizedArtifacts,
  NormalizedProviderEvent,
  ProviderScheduleRequest,
  ProviderScheduleResult,
  ProviderStatusSnapshot,
} from './MeetingCaptureProvider.js';

function mapRecallStatusToState(code: string, subCode?: string | null): MeetingState | undefined {
  const sc = (subCode || '').toLowerCase();
  switch (code) {
    case 'ready':
      return 'PREPARING';
    case 'joining_call':
      return 'JOINING';
    case 'in_waiting_room':
      return 'WAITING_FOR_ADMISSION';
    case 'in_call_not_recording':
      return 'ADMITTED';
    case 'recording_permission_allowed':
    case 'in_call_recording':
      return 'RECORDING';
    case 'recording_permission_denied':
      return sc.includes('disabled') ? 'ORGANIZATION_POLICY_BLOCKED' : 'ACCESS_DENIED';
    case 'recording_done':
    case 'call_ended':
      return 'PROCESSING';
    case 'done':
      return 'PROCESSING';
    case 'fatal':
      if (sc.includes('sign_in') || sc.includes('login') || sc.includes('auth')) return 'AUTHENTICATION_REQUIRED';
      if (sc.includes('waiting_room') || sc.includes('timeout')) return 'ADMISSION_TIMEOUT';
      if (sc.includes('blocked') || sc.includes('org') || sc.includes('policy')) return 'ORGANIZATION_POLICY_BLOCKED';
      return 'FAILED';
    default:
      return undefined;
  }
}

export class RecallMeetingProvider implements MeetingCaptureProvider {
  public readonly name = 'RECALL' as const;

  private getApiKey(): string {
    return (process.env.RECALL_API_KEY || '').trim();
  }

  private getBaseUrl(): string {
    const region = (process.env.RECALL_REGION || 'us-east-1').trim();
    return (process.env.RECALL_API_BASE_URL || `https://${region}.recall.ai`).replace(/\/+$/, '');
  }

  public isConfigured(): boolean {
    return this.getApiKey().length > 0;
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new Error('PROVIDER_NOT_CONFIGURED: RECALL_API_KEY is not configured');
    }
  }

  public async scheduleBot(request: ProviderScheduleRequest): Promise<ProviderScheduleResult> {
    this.assertConfigured();
    const body: Record<string, unknown> = {
      meeting_url: request.session.meetingUrl,
      bot_name: request.botDisplayName,
      join_at: request.joinAt || request.session.scheduledAt,
      metadata: {
        sessionId: request.session.id,
        orgId: request.session.orgId,
      },
      automatic_leave: {
        waiting_room_timeout: 1200,
        noone_joined_timeout: 600,
        everyone_left_timeout: request.session.emptyGraceSeconds || 300,
      },
    };

    const loginGroupId = request.loginGroupId || request.botIdentity?.providerLoginGroupId;
    if (request.session.provider === 'GOOGLE_MEET' && loginGroupId) {
      body.google_meet = { login_group_id: loginGroupId };
    }

    const res = await fetch(`${this.getBaseUrl()}/api/v1/bot/`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.getApiKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Recall create bot failed (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as { id: string };
    return {
      externalBotId: data.id,
      accepted: true,
      provider: this.name,
    };
  }

  public async updateScheduledBot(externalBotId: string, request: Partial<ProviderScheduleRequest>): Promise<void> {
    this.assertConfigured();
    const patch: Record<string, unknown> = {};
    if (request.joinAt) patch.join_at = request.joinAt;
    if (request.botDisplayName) patch.bot_name = request.botDisplayName;

    const res = await fetch(`${this.getBaseUrl()}/api/v1/bot/${encodeURIComponent(externalBotId)}/`, {
      method: 'PATCH',
      headers: {
        Authorization: `Token ${this.getApiKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`Recall update bot ${externalBotId} failed (${res.status})`);
    }
  }

  public async cancelBot(externalBotId: string): Promise<void> {
    this.assertConfigured();
    const res = await fetch(`${this.getBaseUrl()}/api/v1/bot/${encodeURIComponent(externalBotId)}/`, {
      method: 'DELETE',
      headers: { Authorization: `Token ${this.getApiKey()}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Recall cancel bot ${externalBotId} failed (${res.status})`);
    }
  }

  public async getBotStatus(externalBotId: string): Promise<ProviderStatusSnapshot | null> {
    this.assertConfigured();
    const res = await fetch(`${this.getBaseUrl()}/api/v1/bot/${encodeURIComponent(externalBotId)}/`, {
      headers: { Authorization: `Token ${this.getApiKey()}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const latest = Array.isArray(data.status_changes) ? data.status_changes[data.status_changes.length - 1] : null;
    const state = latest ? mapRecallStatusToState(latest.code, latest.sub_code) : undefined;
    if (!state) return null;
    return {
      externalBotId,
      state,
      admissionStatus: latest.code,
      subCode: latest.sub_code || undefined,
    };
  }

  public async removeBot(externalBotId: string): Promise<void> {
    this.assertConfigured();
    await fetch(`${this.getBaseUrl()}/api/v1/bot/${encodeURIComponent(externalBotId)}/leave_call/`, {
      method: 'POST',
      headers: { Authorization: `Token ${this.getApiKey()}` },
      signal: AbortSignal.timeout(10000),
    });
  }

  /** Verifies Standard Webhooks / Svix signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`). */
  public verifyWebhook(req: Request): boolean {
    const secret = (process.env.RECALL_WEBHOOK_SECRET || '').trim();
    if (!secret) return false;

    const msgId = String(req.headers['webhook-id'] || req.headers['svix-id'] || '');
    const timestamp = String(req.headers['webhook-timestamp'] || req.headers['svix-timestamp'] || '');
    const sigHeader = String(req.headers['webhook-signature'] || req.headers['svix-signature'] || '');
    if (!msgId || !timestamp || !sigHeader) return false;

    const tsNum = Number(timestamp);
    if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > 300) {
      return false;
    }

    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    const secretBytes = secret.startsWith('whsec_')
      ? Buffer.from(secret.slice('whsec_'.length), 'base64')
      : Buffer.from(secret, 'utf8');

    const expectedSig = crypto
      .createHmac('sha256', secretBytes)
      .update(`${msgId}.${timestamp}.${rawBody}`)
      .digest('base64');

    const candidates = sigHeader.split(' ').map((s) => s.replace(/^v\d+,/, ''));
    return candidates.some((cand) => {
      const a = Buffer.from(cand);
      const b = Buffer.from(expectedSig);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
  }

  public normalizeWebhookEvent(payload: Record<string, unknown>): NormalizedProviderEvent | null {
    const event = String(payload.event || '');
    const data = (payload.data || {}) as Record<string, any>;
    const bot = (data.bot || {}) as Record<string, any>;
    const inner = (data.data || {}) as Record<string, any>;
    const externalBotId = bot.id ? String(bot.id) : undefined;
    const sessionId = bot.metadata?.sessionId ? String(bot.metadata.sessionId) : undefined;
    if (!event || !externalBotId) return null;

    const eventId = `recall_${externalBotId}_${event}_${inner.updated_at || inner.code || 'evt'}`;
    const subCode = inner.sub_code ? String(inner.sub_code) : undefined;
    const rawCode = inner.code ? String(inner.code) : event.replace(/^bot\./, '');
    const nextState = event.startsWith('bot.') ? mapRecallStatusToState(rawCode, subCode) : undefined;
    const artifactsAvailable =
      event === 'recording.done' || event === 'audio_mixed.done' || event === 'video_mixed.done' || event === 'bot.done';

    const participant =
      event === 'participant_events.join' || event === 'participant_events.leave'
        ? {
            displayName: String(inner.participant?.name || 'Participant'),
            eventType: event.endsWith('join') ? ('JOINED' as const) : ('LEFT' as const),
          }
        : undefined;

    return {
      eventId,
      source: this.name,
      eventType: event,
      externalBotId,
      sessionId,
      nextState,
      admissionStatus: rawCode,
      subCode,
      errorCode: nextState === 'FAILED' || nextState === 'ACCESS_DENIED' || nextState === 'AUTHENTICATION_REQUIRED' || nextState === 'ORGANIZATION_POLICY_BLOCKED' ? (subCode || rawCode) : undefined,
      errorMessage: subCode ? `Recall bot event ${rawCode}: ${subCode}` : undefined,
      participant,
      artifactsAvailable,
      rawPayload: payload,
    };
  }

  public async fetchArtifacts(externalBotId: string, sessionId: string, recordingsDir: string): Promise<NormalizedArtifacts> {
    this.assertConfigured();
    const res = await fetch(`${this.getBaseUrl()}/api/v1/bot/${encodeURIComponent(externalBotId)}/`, {
      headers: { Authorization: `Token ${this.getApiKey()}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Recall retrieve bot ${externalBotId} failed (${res.status})`);
    }
    const botData = (await res.json()) as any;
    const recording = Array.isArray(botData.recordings) ? botData.recordings[0] : null;
    const shortcuts = recording?.media_shortcuts || {};
    const audioDownloadUrl = shortcuts.audio_mixed?.data?.download_url;
    const videoDownloadUrl = shortcuts.video_mixed?.data?.download_url;

    fs.mkdirSync(recordingsDir, { recursive: true });
    let audioFilePath: string | undefined;
    if (audioDownloadUrl) {
      const dl = await fetch(audioDownloadUrl, { signal: AbortSignal.timeout(60000) });
      if (dl.ok) {
        const dest = path.join(recordingsDir, `${sessionId}_recall_audio.mp3`);
        const buf = Buffer.from(await dl.arrayBuffer());
        fs.writeFileSync(dest, buf);
        audioFilePath = dest;
      }
    }

    return {
      audioFilePath,
      audioUrl: audioDownloadUrl,
      videoUrl: videoDownloadUrl,
    };
  }
}
