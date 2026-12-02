import type { Request } from 'express';
import {
  BotIdentityMode,
  BotIdentityRecord,
  CaptureProviderType,
  MeetingSession,
  MeetingState,
} from '../types.js';

export interface ProviderScheduleRequest {
  session: MeetingSession;
  identityMode: BotIdentityMode;
  botDisplayName: string;
  botIdentity?: BotIdentityRecord;
  storageState?: Record<string, unknown>;
  loginGroupId?: string;
  workerId?: string;
  endpointUrl?: string;
  webhookUrl: string;
  joinAt?: string;
}

export interface ProviderScheduleResult {
  externalBotId: string;
  accepted: boolean;
  provider: CaptureProviderType;
}

export interface ProviderStatusSnapshot {
  externalBotId: string;
  state: MeetingState;
  admissionStatus?: string;
  subCode?: string;
}

export interface NormalizedProviderEvent {
  eventId: string;
  source: CaptureProviderType;
  eventType: string;
  externalBotId?: string;
  sessionId?: string;
  nextState?: MeetingState;
  admissionStatus?: string;
  subCode?: string;
  errorCode?: string;
  errorMessage?: string;
  participant?: {
    displayName: string;
    eventType: 'JOINED' | 'LEFT';
  };
  artifactsAvailable?: boolean;
  diagnostics?: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
}

export interface NormalizedArtifacts {
  audioFilePath?: string;
  audioUrl?: string;
  videoUrl?: string;
  transcriptText?: string;
}

export interface MeetingCaptureProvider {
  readonly name: CaptureProviderType;
  isConfigured(): boolean;
  scheduleBot(request: ProviderScheduleRequest): Promise<ProviderScheduleResult>;
  updateScheduledBot(externalBotId: string, request: Partial<ProviderScheduleRequest>): Promise<void>;
  cancelBot(externalBotId: string, sessionId: string): Promise<void>;
  getBotStatus(externalBotId: string, sessionId: string): Promise<ProviderStatusSnapshot | null>;
  removeBot(externalBotId: string, sessionId: string): Promise<void>;
  verifyWebhook(req: Request): boolean;
  normalizeWebhookEvent(payload: Record<string, unknown>): NormalizedProviderEvent | null;
  fetchArtifacts(externalBotId: string, sessionId: string, recordingsDir: string): Promise<NormalizedArtifacts>;
}
