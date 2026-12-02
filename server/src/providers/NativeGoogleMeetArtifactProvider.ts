import type { Request } from 'express';
import {
  MeetingCaptureProvider,
  NormalizedArtifacts,
  NormalizedProviderEvent,
  ProviderScheduleRequest,
  ProviderScheduleResult,
  ProviderStatusSnapshot,
} from './MeetingCaptureProvider.js';

/**
 * Optional Google Meet REST API v2 artifact reader (GA).
 * Note: Real-time Meet Media API Developer Preview is retired (turn-down Jan 2027) and never used here.
 * Works only for eligible Workspace-hosted calls where native Google recording/transcription was enabled.
 */
export class NativeGoogleMeetArtifactProvider implements MeetingCaptureProvider {
  public readonly name = 'GOOGLE_MEET_NATIVE' as const;

  public isConfigured(): boolean {
    return process.env.ENABLE_GOOGLE_MEET_NATIVE_PROVIDER === 'true';
  }

  public async scheduleBot(request: ProviderScheduleRequest): Promise<ProviderScheduleResult> {
    if (!this.isConfigured()) {
      throw new Error('UNSUPPORTED_BY_PLATFORM: Google Meet Native GA provider is disabled');
    }
    if (request.session.provider !== 'GOOGLE_MEET') {
      throw new Error('UNSUPPORTED_BY_PLATFORM: Google Meet Native provider only supports GOOGLE_MEET');
    }
    return {
      externalBotId: `native_${request.session.id}`,
      accepted: true,
      provider: this.name,
    };
  }

  public async updateScheduledBot(): Promise<void> {}
  public async cancelBot(): Promise<void> {}
  public async getBotStatus(): Promise<ProviderStatusSnapshot | null> {
    return null;
  }
  public async removeBot(): Promise<void> {}
  public verifyWebhook(): boolean {
    return false;
  }
  public normalizeWebhookEvent(): NormalizedProviderEvent | null {
    return null;
  }
  public async fetchArtifacts(): Promise<NormalizedArtifacts> {
    return {};
  }
}
