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
  role?: string;
  task: string;
  owner: string;
  deadline?: string;
  completed?: boolean;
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
  workerId?: string;
  errorCode?: string;
  errorMessage?: string;
  diagnostics?: Record<string, unknown>;
  rawTranscript: string;
  transcriptSegments?: TranscriptSegment[];
  participants?: MeetingParticipant[];
  audioUrl?: string;
  videoUrl?: string;
  botEmail?: string;
  botDisplayName?: string;
  audioQualityState?: 'AUDIO_VALID' | 'AUDIO_DEGRADED' | 'AUDIO_SILENT' | 'AUDIO_MISSING';
  audioQualityReason?: string;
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
    keyDecisions: Array<string | { decision: string; evidenceTimestamp?: number }>;
    actionItems: ActionItem[];
    risksAndChallenges: string[];
    commitments?: string[];
    unresolvedIssues?: string[];
    discussionTopics?: string[];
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

export type TabType = 'overview' | 'live' | 'meetings' | 'intelligence' | 'actions' | 'operations' | 'settings' | 'calendar';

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
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
