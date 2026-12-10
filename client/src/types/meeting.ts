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
  start?: number;
  end?: number;
  startTimeSec?: number;
  endTimeSec?: number;
  speakerId: string;
  speakerName?: string;
  text: string;
  confidence?: number;
}

export interface MeetingParticipant {
  id: string;
  displayName: string;
  isBot: boolean;
  firstJoinedAt: string;
  lastLeftAt?: string;
}

export interface ActionItem {
  id?: string;
  role?: string;
  task: string;
  owner: string;
  deadline?: string;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  status?: 'OPEN' | 'IN_PROGRESS' | 'COMPLETED' | string;
  evidenceTimestamp?: number;
  completed?: boolean;
  updatedAt?: string;
}

export interface MeetingSummary {
  id: string;
  meetingTitle: string;
  meetingUrl: string;
  platform: string;
  companyName?: string;
  status: 'PENDING' | 'IN_CALL' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  lifecycleState?: string;
  scheduledAt?: string;
  originalTimezone?: string;
  actualJoinAt?: string;
  actualCompletedAt?: string;
  durationSeconds?: number;
  eligibilityStatus?: MeetingEligibilityStatus;
  preferredBotIdentityId?: string;
  workerId?: string;
  errorCode?: string;
  errorMessage?: string;
  diagnostics?: Record<string, unknown>;
  rawTranscript: string;
  transcriptSegments?: TranscriptSegment[];
  participants?: MeetingParticipant[];
  speakerMappings?: SpeakerMappingRecord[];
  bookmarks?: MeetingBookmarkRecord[];
  audioUrl?: string;
  videoUrl?: string;
  botEmail?: string;
  botDisplayName?: string;
  identityMode?: string;
  audioQualityState?: 'AUDIO_VALID' | 'AUDIO_DEGRADED' | 'AUDIO_SILENT' | 'AUDIO_MISSING';
  audioQualityReason?: string;
  summaryTemplate?: SummaryTemplateType;
  structuredSummary?: {
    companyName: string;
    meetingType: string;
    executiveSummary: string;
    rolesOffered?: Array<{
      roleTitle: string;
      stipendOrCTC: string;
      location: string;
      serviceBond: string;
    }>;
    eligibilityCriteria?: {
      targetBranches: string[];
      minimumCGPA: string;
      backlogPolicy: string;
      graduationYear: string;
    };
    keyDecisions: Array<string | { decision: string; context?: string; evidenceTimestamp?: number }>;
    actionItems: ActionItem[];
    risksAndChallenges: string[];
    commitments?: Array<string | { description: string; value?: string; source?: string; evidenceTimestamp?: number }>;
    importantQuestions?: string[];
    unresolvedIssues?: string[];
    discussionTopics?: Array<string | { topic: string; details: string[]; context?: string; timestampSec?: number }>;
    speakerDiscussions?: Array<{
      speakerId?: string;
      speakerName?: string;
      discussion: string;
      startTimestamp?: number;
      endTimestamp?: number;
    }>;
  };
  captureSource: string;
  createdAt: string;
}

export interface WorkerInfo {
  workerId: string;
  endpointUrl: string;
  status: 'IDLE' | 'BUSY' | 'UNHEALTHY';
  activeMeetingId?: string;
  capacity: number;
  maxCapacity: number;
  lastHeartbeat?: string;
  subsystemHealth?: {
    cdpHealthy?: boolean;
    browserHealthy?: boolean;
    ffmpegHealthy?: boolean;
    diskHealthy?: boolean;
    storageHealthy?: boolean;
  };
}

export interface RecordingManifest {
  meetingId: string;
  recordingState: string;
  hasAudio: boolean;
  hasVideo: boolean;
  checksumSha256?: string;
  durationSeconds?: number;
  storageProvider?: string;
  segments?: Array<{
    segmentIndex: number;
    filename: string;
    checksumSha256: string;
    byteSize: number;
  }>;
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

export interface PublicBotIdentityItem {
  id: string;
  displayName: string;
  email?: string;
  workspaceDomain?: string;
  platform: 'GOOGLE_MEET' | 'ZOOM' | 'MS_TEAMS';
  ownerUserId?: string;
  organizationId?: string;
  avatarUrl?: string;
  authType?: string;
  profileStorageReference?: string;
  maxConcurrentSessions?: number;
  activeSessionCount?: number;
  assignedWorkerId?: string;
  authStatus: 'UNCONFIGURED' | 'VALID' | 'EXPIRED' | 'REVOKED';
  identityStatus?: BotAccountStatus;
  canonicalStatus: BotAccountStatus;
  verificationStatus?: string;
  activeSessionId?: string;
  isEnabled: boolean;
  priority?: number;
  hasCredentials: boolean;
  lastAuthenticatedAt?: string;
  lastVerifiedAt?: string;
  lastUsedAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  createdAt?: string;
  updatedAt?: string;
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

export type TabType = 'overview' | 'live' | 'meetings' | 'intelligence' | 'actions' | 'operations' | 'my-bots' | 'settings' | 'calendar';

export function detectPlatformBadge(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'meet.google.com') return 'GOOGLE_MEET';
    if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'ZOOM';
    if (host === 'teams.microsoft.com' || host === 'teams.live.com' || host.endsWith('.teams.microsoft.com')) {
      return 'MS_TEAMS';
    }
    return null;
  } catch {
    return null;
  }
}

export type OrgJoinStrategy =
  | 'GUEST_FIRST'
  | 'AUTHENTICATED_FIRST'
  | 'GUEST_ONLY'
  | 'AUTHENTICATED_ONLY'
  | 'DEDICATED_FIRST'
  | 'GUEST_FIRST_HYBRID';

export interface JoinMetrics {
  totalSessions: number;
  guestDirectOrAdmitted: number;
  guestWaitingTimedOut: number;
  guestAccessRejected: number;
  authenticatedJoined: number;
  securityChallenges: number;
  browserOrCdpFailures: number;
  dockerOrAudioFailures: number;
  hostDenied: number;
}

export function getPlainEnglishStateMessage(state?: string, errorCode?: string): string | null {
  switch (state) {
    case 'WAITING_FOR_ADMISSION':
      return 'Waiting in the meeting lobby for the host to admit the assistant.';
    case 'AUTHENTICATION_REQUIRED':
      return errorCode === 'GUEST_ACCESS_REJECTED'
        ? 'Host organization rejected anonymous guest entry; an authenticated bot account is required.'
        : 'Meeting requires an authenticated bot account before joining.';
    case 'ADMISSION_TIMEOUT':
      return 'Lobby admission timed out before the host admitted the assistant.';
    case 'ORGANIZATION_POLICY_BLOCKED':
      return errorCode === 'GOOGLE_SECURITY_CHALLENGE'
        ? 'Blocked by a Google security verification challenge.'
        : 'Blocked by the host organization’s meeting policy.';
    default:
      return null;
  }
}

const UNSAFE_CODE_RE = /cookie|token|password|secret|bearer|authorization|eyJ|sid=/i;

export function getSafeDiagnosticCode(meeting: Pick<MeetingSummary, 'errorCode' | 'diagnostics'>): string | null {
  if (meeting.errorCode && typeof meeting.errorCode === 'string' && !UNSAFE_CODE_RE.test(meeting.errorCode)) {
    return meeting.errorCode;
  }
  const diagCode = meeting.diagnostics?.errorCode;
  if (typeof diagCode === 'string' && !UNSAFE_CODE_RE.test(diagCode)) {
    return diagCode;
  }
  return null;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatDurationLabel(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}
