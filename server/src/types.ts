import { z } from 'zod';

export type MeetingProvider = 'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS';
export type CaptureProviderType = 'SELF_HOSTED' | 'RECALL' | 'GOOGLE_MEET_NATIVE';
export type MeetingAccessClassification = 'OPEN' | 'TRUSTED' | 'RESTRICTED' | 'ORGANIZATION_ONLY' | 'UNKNOWN';
export type BotAuthType =
  | 'LEGACY_COOKIE_SESSION'
  | 'SAML_SSO_PROFILE'
  | 'ZOOM_SERVICE_ACCOUNT'
  | 'TEAMS_M365_SERVICE'
  | 'RECALL_LOGIN_GROUP';

export type MeetingState =
  | 'SCHEDULED'
  | 'QUEUED'
  | 'PREPARING'
  | 'JOINING'
  | 'WAITING_FOR_ADMISSION'
  | 'AUTHENTICATION_REQUIRED'
  | 'ADMITTED'
  | 'ACCESS_DENIED'
  | 'ORGANIZATION_POLICY_BLOCKED'
  | 'ADMISSION_TIMEOUT'
  | 'JOIN_FAILED'
  | 'IN_MEETING'
  | 'RECORDING'
  | 'PARTICIPANTS_LEFT'
  | 'EMPTY_GRACE_PERIOD'
  | 'PARTICIPANT_RETURNED'
  | 'RECONNECTING'
  | 'FINALIZING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type ArtifactType =
  | 'AUDIO'
  | 'VIDEO'
  | 'SCREENSHOT'
  | 'SLIDE'
  | 'TRANSCRIPT'
  | 'RECORDING_MANIFEST';

export interface MeetingSession {
  id: string;
  orgId: string;
  createdBy: string;
  meetingTitle: string;
  provider: MeetingProvider;
  meetingUrl: string;
  scheduledAt: string; // UTC ISO
  originalTimezone: string; // IANA timezone
  actualDispatchAt?: string;
  actualJoinAt?: string;
  actualCompletedAt?: string;
  dispatchDelayMs?: number;
  admissionDurationMs?: number;
  state: MeetingState;
  workerId?: string;
  fencingToken: number;
  maxDurationMinutes: number;
  emptyGraceSeconds: number;
  botDisplayName: string;
  botEmail?: string;
  botIdentityId?: string;
  identityMode?: BotIdentityMode;
  joinEligibilityNote?: string;
  eligibilityStatus?: MeetingEligibilityStatus;
  preferredBotIdentityId?: string;
  guestEscalationUsed?: boolean;
  captureSource: 'EXTENSION' | 'BOT';
  captureProvider?: CaptureProviderType;
  externalBotId?: string;
  admissionStatus?: string;
  accessClassification?: MeetingAccessClassification;
  dedupKey?: string;
  recordingPreferences: {
    recordVideo?: boolean;
    recordAudio?: boolean;
    captureSlides?: boolean;
  };
  errorCode?: string;
  errorMessage?: string;
  diagnostics?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingEventRecord {
  id?: number;
  meetingId: string;
  oldState: MeetingState | null;
  newState: MeetingState;
  eventType: string;
  sourceComponent: string;
  errorDetails?: Record<string, unknown>;
  occurredAt: string;
}

export interface MeetingParticipant {
  id: string;
  meetingId: string;
  displayName: string;
  platformParticipantId?: string;
  speakerId?: string;
  isBot: boolean;
  firstJoinedAt: string;
  lastLeftAt?: string;
}

export interface MeetingParticipantEvent {
  id?: number;
  meetingId: string;
  participantId?: string;
  displayName: string;
  eventType: 'JOINED' | 'LEFT';
  occurredAt: string;
  source: string;
}

export interface MeetingArtifact {
  id: string;
  meetingId: string;
  type: ArtifactType;
  storageProvider: 'LOCAL' | 'S3' | 'AZURE';
  objectKey: string;
  mimeType: string;
  fileSizeBytes: number;
  durationSeconds?: number;
  checksumSha256?: string;
  uploadStatus: 'PENDING' | 'COMPLETED' | 'FAILED';
  retentionUntil?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type SpeakerIdentityState = 'IDENTIFIED' | 'SUGGESTED' | 'UNVERIFIED' | 'UNKNOWN';

export type SummaryTemplateType =
  | 'GENERAL'
  | 'PROJECT_REVIEW'
  | 'CLIENT_MEETING'
  | 'PLANNING'
  | 'INTERVIEW'
  | 'WEEKLY_STATUS';

export interface SpeakerMappingRecord {
  id: string;
  meetingId: string;
  speakerId: string;
  canonicalName: string;
  participantId?: string;
  identityState: SpeakerIdentityState;
  confidence: number;
  evidenceSource?: string;
  verifiedBy?: string;
  updatedAt: string;
}

export interface MeetingBookmarkRecord {
  id: string;
  meetingId: string;
  segmentIndex?: number;
  timestampSec: number;
  label: string;
  createdBy?: string;
  createdAt: string;
}

export interface TranscriptSegment {
  segmentIndex: number;
  start: number;
  end: number;
  speakerId: string;
  speakerName?: string;
  text: string;
  confidence?: number;
  language?: string;
  isPartial?: boolean;
}

export interface MeetingWorker {
  workerId: string;
  status: 'IDLE' | 'BUSY' | 'DRAINING' | 'OFFLINE';
  activeMeetingId?: string;
  lastHeartbeat: string;
  capacity: number;
  maxCapacity: number;
  endpointUrl?: string;
  metadata?: Record<string, unknown>;
  updatedAt: string;
}

export interface MeetingJob {
  id: string;
  meetingId: string;
  jobType: 'DISPATCH' | 'TRANSCRIBE' | 'DIARIZE' | 'SUMMARIZE';
  idempotencyKey: string;
  status: 'PENDING' | 'LEASED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  runAt: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  fencingToken: number;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const MeetingIntelligenceSchema = z.object({
  meetingId: z.string().optional(),
  title: z.string().optional(),
  platform: z.string().optional(),
  meetingDate: z.string().optional(),
  companyName: z.string().default('Unknown'),
  meetingType: z
    .enum(['CAMPUS_PLACEMENT_DRIVE', 'CLIENT_DISCOVERY', 'SPRINT_MILESTONE', 'INTERNAL_SYNC'])
    .default('INTERNAL_SYNC'),
  executiveSummary: z.string().min(1),
  participants: z
    .array(
      z.object({
        participantName: z.string(),
        firstJoinedAt: z.string().optional(),
        lastLeftAt: z.string().optional(),
        speakerId: z.string().optional(),
      })
    )
    .default([]),
  discussionTopics: z
    .array(
      z.object({
        topic: z.string(),
        details: z.array(z.string()).default([]),
        context: z.string().optional(),
        timestampSec: z.number().optional(),
      })
    )
    .default([]),
  speakerDiscussions: z
    .array(
      z.object({
        speakerId: z.string(),
        speakerName: z.string().optional(),
        discussion: z.string(),
        startTimestamp: z.number(),
        endTimestamp: z.number(),
      })
    )
    .default([]),
  rolesOffered: z
    .array(
      z.object({
        roleTitle: z.string(),
        stipendOrCTC: z.string(),
        location: z.string(),
        serviceBond: z.string(),
      })
    )
    .optional(),
  eligibilityCriteria: z
    .object({
      targetBranches: z.array(z.string()),
      minimumCGPA: z.string(),
      backlogPolicy: z.string(),
      graduationYear: z.string(),
    })
    .optional(),
  keyDecisions: z
    .array(
      z.union([
        z.string(),
        z.object({
          decision: z.string(),
          context: z.string().optional(),
          evidenceTimestamp: z.number().optional(),
        }),
      ])
    )
    .default([]),
  actionItems: z
    .array(
      z.object({
        id: z.string().optional(),
        role: z.string().default('GENERAL'),
        task: z.string(),
        owner: z.string().default('Unassigned'),
        deadline: z.string().optional(),
        priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
        status: z.string().default('OPEN'),
        completed: z.boolean().optional(),
        evidenceTimestamp: z.number().optional(),
        updatedAt: z.string().optional(),
      })
    )
    .default([]),
  commitments: z
    .array(
      z.object({
        description: z.string(),
        value: z.string().optional(),
        source: z.string(),
        evidenceTimestamp: z.number().optional(),
        confidence: z.number().min(0).max(1),
      })
    )
    .default([]),
  risksAndChallenges: z.array(z.string()).default([]),
  importantQuestions: z.array(z.string()).default([]),
  unresolvedIssues: z.array(z.string()).default([]),
  slideReferences: z
    .array(
      z.object({
        timestamp: z.number(),
        imageUrl: z.string(),
        extractedText: z.string(),
      })
    )
    .default([]),
});

export type StructuredMeetingDetails = z.infer<typeof MeetingIntelligenceSchema>;

export interface MeetingSummary {
  id: string;
  meetingTitle: string;
  meetingUrl: string;
  platform: MeetingProvider;
  companyName?: string;
  status: 'PENDING' | 'IN_CALL' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  lifecycleState?: MeetingState;
  scheduledAt?: string;
  originalTimezone?: string;
  actualJoinAt?: string;
  actualCompletedAt?: string;
  durationSeconds?: number;
  dispatchDelayMs?: number;
  admissionDurationMs?: number;
  workerId?: string;
  rawTranscript: string;
  transcriptSegments?: TranscriptSegment[];
  participants?: MeetingParticipant[];
  speakerMappings?: SpeakerMappingRecord[];
  bookmarks?: MeetingBookmarkRecord[];
  artifacts?: MeetingArtifact[];
  audioUrl?: string;
  videoUrl?: string;
  botEmail?: string;
  botDisplayName?: string;
  audioQualityState?: string;
  audioQualityReason?: string;
  structuredSummary?: StructuredMeetingDetails;
  summaryTemplate?: SummaryTemplateType;
  captureSource: 'EXTENSION' | 'BOT';
  errorCode?: string;
  errorMessage?: string;
  diagnostics?: Record<string, unknown>;
  createdAt: string;
}

export const CreateScheduledMeetingSchema = z.object({
  meetingTitle: z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.string().min(1).max(255).default('Instant Meeting')
  ),
  meetingUrl: z.string().trim().url().max(1000),
  platform: z.enum(['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS']).optional(),
  scheduledDate: z.string().optional(), // YYYY-MM-DD
  scheduledTime: z.string().optional(), // HH:mm
  scheduledAt: z.string().optional(), // ISO UTC fallback
  timezone: z.string().default('UTC'),
  botDisplayName: z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.string().min(1).max(128).default('Sampark Saathi AI Meeting Assistant')
  ),
  botEmail: z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.string().email().optional()
  ),
  preferredBotIdentityId: z.preprocess(
    (v) => (typeof v === 'string' && !v.trim() ? undefined : v),
    z.string().max(128).optional()
  ),
  maxDurationMinutes: z.number().int().min(5).max(720).default(480),
  emptyGraceSeconds: z.number().int().min(30).max(1800).default(300),
  recordingPreferences: z
    .object({
      recordVideo: z.boolean().default(true),
      recordAudio: z.boolean().default(true),
      captureSlides: z.boolean().default(true),
    })
    .default({ recordVideo: true, recordAudio: true, captureSlides: true }),
});

export type CalendarJoinScope = 'ALL' | 'ORGANIZED_BY_ME' | 'INVITED_ONLY';
export type CalendarAudienceScope = 'ALL' | 'INTERNAL_ONLY' | 'EXTERNAL_ONLY';
export type CalendarRecurringPolicy = 'ALL_INSTANCES' | 'ASK_PER_SERIES' | 'SKIP_RECURRING';
export type CalendarEventOverride = 'AUTO' | 'FORCE_JOIN' | 'SKIP';

export interface CalendarAutoJoinPreferences {
  allowedProviders: MeetingProvider[];
  excludePersonalKeywords: string[];
  excludePrivateEvents: boolean;
  requireManualApproval: boolean;
  botDisplayName: string;
  joinScope?: CalendarJoinScope;
  audienceScope?: CalendarAudienceScope;
  recurringPolicy?: CalendarRecurringPolicy;
}

export type CalendarConnectionStatus =
  | 'CONNECTED'
  | 'SYNCING'
  | 'HEALTHY'
  | 'REAUTH_REQUIRED'
  | 'DISCONNECTED';

export interface CalendarConnection {
  id: string;
  orgId: string;
  userId: string;
  googleSubject: string;
  googleEmail: string;
  encryptedRefreshToken: string;
  grantedScopes: string[];
  connectionStatus: CalendarConnectionStatus;
  autoJoinEnabled: boolean;
  autoJoinPreferences: CalendarAutoJoinPreferences;
  connectedAt: string;
  lastSyncAt?: string;
  lastError?: string;
  disconnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarSyncState {
  id: string;
  calendarConnectionId: string;
  calendarId: string;
  syncToken?: string;
  lastFullSyncAt?: string;
  lastIncrementalSyncAt?: string;
  syncStatus: string;
  lastSyncError?: string;
}

export interface CalendarWatchChannel {
  id: string;
  calendarConnectionId: string;
  calendarId: string;
  channelId: string;
  resourceId: string;
  channelToken: string;
  expirationAt: string;
  channelStatus: string;
  createdAt: string;
}

export interface CalendarEvent {
  id: string;
  orgId: string;
  calendarConnectionId: string;
  googleCalendarId: string;
  googleEventId: string;
  googleIcalUid?: string;
  recurringEventId?: string;
  eventTitle: string;
  eventDescription?: string;
  eventLocation?: string;
  organizer: Record<string, any>;
  attendees: Array<Record<string, any>>;
  provider?: MeetingProvider;
  meetingUrl?: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  eventTimezone: string;
  eventStatus: string;
  visibility: string;
  isAllDay: boolean;
  autoJoinEligible: boolean;
  meetingSessionId?: string;
  assistantInviteStatus?: 'NOT_INVITED' | 'INVITED' | 'EXTERNAL_REQUEST_REQUIRED';
  invitedBotEmail?: string;
  eventOverride?: CalendarEventOverride;
  recurringSeriesOverride?: CalendarEventOverride;
  lastSyncedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserProfile {
  id: string;
  googleId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  orgId: string;
  role: 'ADMIN' | 'MEMBER';
  createdAt: string;
  lastLoginAt: string;
}

export type BotAccountStatus =
  | 'PENDING_CONNECTION'
  | 'AUTHENTICATING'
  | 'CONNECTED'
  | 'VERIFYING'
  | 'READY'
  | 'BUSY'
  | 'REAUTH_REQUIRED'
  | 'AUTH_FAILED'
  | 'DISABLED'
  | 'DISCONNECTING';

export type ReservationStatus =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'PROVISIONING'
  | 'JOINING'
  | 'WAITING_FOR_HOST'
  | 'RECORDING'
  | 'FINALIZING'
  | 'RELEASED';

export type MeetingEligibilityStatus =
  | 'ELIGIBLE'
  | 'INVITATION_REQUIRED'
  | 'ACCESS_UNVERIFIED'
  | 'HOST_ADMISSION_REQUIRED'
  | 'INELIGIBLE';

export type BotIdentityAuthStatus = 'UNCONFIGURED' | 'VALID' | 'EXPIRED' | 'REVOKED';
export type BotIdentityMode = 'DEDICATED_ACCOUNT' | 'GUEST_BEST_EFFORT' | 'BLOCKED_AUTH_REQUIRED';
export type CanonicalOrgJoinStrategy =
  | 'GUEST_FIRST'
  | 'AUTHENTICATED_FIRST'
  | 'GUEST_ONLY'
  | 'AUTHENTICATED_ONLY';
export type OrgJoinStrategy =
  | CanonicalOrgJoinStrategy
  | 'DEDICATED_FIRST'
  | 'GUEST_FIRST_HYBRID';

export function normalizeJoinStrategy(s?: OrgJoinStrategy): CanonicalOrgJoinStrategy {
  switch (s) {
    case 'GUEST_FIRST':
    case 'GUEST_FIRST_HYBRID':
      return 'GUEST_FIRST';
    case 'GUEST_ONLY':
      return 'GUEST_ONLY';
    case 'AUTHENTICATED_ONLY':
      return 'AUTHENTICATED_ONLY';
    case 'AUTHENTICATED_FIRST':
    case 'DEDICATED_FIRST':
    default:
      return 'AUTHENTICATED_FIRST';
  }
}

export function deriveCanonicalBotStatus(bot: {
  authStatus: BotIdentityAuthStatus;
  identityStatus?: BotAccountStatus;
  isEnabled: boolean;
  activeSessionId?: string;
  activeSessionCount?: number;
}): BotAccountStatus {
  if (!bot.isEnabled) return 'DISABLED';
  if (bot.identityStatus === 'DISCONNECTING' || bot.identityStatus === 'AUTHENTICATING' || bot.identityStatus === 'VERIFYING') {
    return bot.identityStatus;
  }
  if ((bot.activeSessionCount ?? (bot.activeSessionId ? 1 : 0)) > 0) {
    return 'BUSY';
  }
  if (bot.authStatus === 'VALID') return 'READY';
  if (bot.authStatus === 'EXPIRED') return 'REAUTH_REQUIRED';
  if (bot.authStatus === 'REVOKED') return bot.identityStatus === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'DISABLED';
  return bot.identityStatus === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'PENDING_CONNECTION';
}

export interface BotIdentityRecord {
  id: string;
  displayName: string;
  email?: string;
  workspaceDomain?: string;
  platform: MeetingProvider;
  ownerUserId?: string;
  organizationId?: string;
  providerAccountId?: string;
  avatarUrl?: string;
  authType?: BotAuthType;
  providerLoginId?: string;
  providerLoginGroupId?: string;
  profileDir?: string;
  profileStorageReference?: string;
  maxConcurrentSessions?: number;
  activeSessionCount?: number;
  assignedWorkerId?: string;
  encryptedStorageState?: string;
  authStatus: BotIdentityAuthStatus;
  identityStatus?: BotAccountStatus;
  verificationStatus?: string;
  activeSessionId?: string;
  isEnabled: boolean;
  priority?: number;
  lastAuthenticatedAt?: string;
  lastVerifiedAt?: string;
  lastUsedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  credentialKeyVersion?: string;
  credentialRevokedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotReservationRecord {
  id: string;
  botIdentityId: string;
  meetingId: string;
  workerId?: string;
  reservationStatus: ReservationStatus;
  reservedAt: string;
  leaseExpiresAt?: string;
  lastHeartbeatAt: string;
  releasedAt?: string;
  failureReason?: string;
  idempotencyKey?: string;
}

export interface WorkerExecutionRecord {
  id: string;
  workerId: string;
  containerId?: string;
  meetingId: string;
  botIdentityId?: string;
  executionStatus: string;
  startedAt: string;
  completedAt?: string;
  heartbeatAt: string;
  resourceUsageMetadata?: Record<string, unknown>;
  lastError?: string;
}

export interface PoolCapacitySummary {
  botPool: {
    total: number;
    available: number;
    busy: number;
    needsAttention: number;
    disabled: number;
  };
  workerPool: {
    totalSlots: number;
    occupiedSlots: number;
    freeSlots: number;
    unhealthyWorkers: number;
    queuedMeetings: number;
    maxGlobalActiveMeetings: number;
    orchestratorMode: string;
  };
  quota: {
    maxBotsPerUser: number;
    usedBots: number;
    maxActiveMeetingsPerUser: number;
    activeMeetingsForUser: number;
  };
}

export interface OrgPolicyRecord {
  orgId: string;
  defaultCaptureProvider: CaptureProviderType;
  joinStrategy?: OrgJoinStrategy;
  allowGuestFallback: boolean;
  allowedPlatforms: MeetingProvider[];
  requireAdminBotApproval: boolean;
  assistantGroupEmail?: string;
  defaultBotDisplayName: string;
  maxBotsPerUser?: number;
  maxActiveMeetingsPerUser?: number;
  maxActiveMeetingsPerTenant?: number;
  updatedAt: string;
}

export interface CalendarEventSubscriber {
  id?: number;
  orgId: string;
  sessionId: string;
  calendarEventId: string;
  userId: string;
  attendeeEmail?: string;
  createdAt: string;
}

export interface WebhookEventRecord {
  id?: number;
  eventId: string;
  source: string;
  eventType: string;
  payload: Record<string, unknown>;
  status: 'PROCESSING' | 'PROCESSED' | 'FAILED' | 'DEAD_LETTER';
  attemptCount: number;
  lastError?: string;
  nextRetryAt?: string;
  receivedAt: string;
}

export type PublicBotIdentity = Omit<BotIdentityRecord, 'encryptedStorageState' | 'profileDir'> & {
  hasCredentials: boolean;
  canonicalStatus: BotAccountStatus;
};

export interface BotIdentityAuditLog {
  id?: number;
  botIdentityId: string;
  actorUserId: string;
  action: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}
