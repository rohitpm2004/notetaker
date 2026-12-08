import { MeetingState } from '../types.js';

export class InvalidStateTransitionError extends Error {
  constructor(
    public readonly meetingId: string,
    public readonly fromState: MeetingState,
    public readonly toState: MeetingState
  ) {
    super(`Illegal meeting state transition for ${meetingId}: ${fromState} -> ${toState}`);
    this.name = 'InvalidStateTransitionError';
  }
}

export const ALLOWED_TRANSITIONS: Record<MeetingState, readonly MeetingState[]> = {
  SCHEDULED: ['QUEUED', 'PREPARING', 'AUTHENTICATION_REQUIRED', 'ORGANIZATION_POLICY_BLOCKED', 'CANCELLED', 'FAILED'],
  QUEUED: ['PREPARING', 'JOINING', 'AUTHENTICATION_REQUIRED', 'ORGANIZATION_POLICY_BLOCKED', 'CANCELLED', 'FAILED'],
  PREPARING: ['QUEUED', 'JOINING', 'JOIN_FAILED', 'AUTHENTICATION_REQUIRED', 'ORGANIZATION_POLICY_BLOCKED', 'CANCELLED', 'FAILED'],
  JOINING: [
    'WAITING_FOR_ADMISSION',
    'ADMITTED',
    'IN_MEETING',
    'RECORDING',
    'AUTHENTICATION_REQUIRED',
    'ACCESS_DENIED',
    'ORGANIZATION_POLICY_BLOCKED',
    'JOIN_FAILED',
    'ADMISSION_TIMEOUT',
    'CANCELLED',
    'FAILED',
  ],
  WAITING_FOR_ADMISSION: [
    'ADMITTED',
    'IN_MEETING',
    'RECORDING',
    'COMPLETED',
    'AUTHENTICATION_REQUIRED',
    'ADMISSION_TIMEOUT',
    'ACCESS_DENIED',
    'ORGANIZATION_POLICY_BLOCKED',
    'JOIN_FAILED',
    'CANCELLED',
    'FAILED',
  ],
  ADMITTED: ['IN_MEETING', 'RECORDING', 'FINALIZING', 'FAILED', 'CANCELLED'],
  AUTHENTICATION_REQUIRED: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'FAILED'],
  ACCESS_DENIED: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'FAILED'],
  ORGANIZATION_POLICY_BLOCKED: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'FAILED'],
  ADMISSION_TIMEOUT: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'FAILED'],
  JOIN_FAILED: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'FAILED'],
  IN_MEETING: ['RECORDING', 'PARTICIPANTS_LEFT', 'EMPTY_GRACE_PERIOD', 'RECONNECTING', 'FINALIZING', 'CANCELLED', 'FAILED'],
  RECORDING: ['PARTICIPANTS_LEFT', 'EMPTY_GRACE_PERIOD', 'RECONNECTING', 'FINALIZING', 'PROCESSING', 'CANCELLED', 'FAILED'],
  PARTICIPANTS_LEFT: ['EMPTY_GRACE_PERIOD', 'PARTICIPANT_RETURNED', 'RECORDING', 'FINALIZING', 'FAILED'],
  EMPTY_GRACE_PERIOD: ['PARTICIPANT_RETURNED', 'RECORDING', 'FINALIZING', 'PROCESSING', 'FAILED'],
  PARTICIPANT_RETURNED: ['RECORDING', 'FINALIZING', 'FAILED'],
  RECONNECTING: ['IN_MEETING', 'RECORDING', 'FINALIZING', 'FAILED'],
  FINALIZING: ['PROCESSING', 'COMPLETED', 'FAILED'],
  PROCESSING: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['QUEUED', 'PROCESSING'], // Allows retry of failed dispatch or failed transcription/summarization
  CANCELLED: [],
};

export function canTransition(from: MeetingState, to: MeetingState): boolean {
  if (from === to) return true;
  const allowed = ALLOWED_TRANSITIONS[from];
  return Boolean(allowed && allowed.includes(to));
}

export function assertTransition(meetingId: string, from: MeetingState, to: MeetingState): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError(meetingId, from, to);
  }
}

export function mapLegacyStatusToState(status: string): MeetingState {
  if (Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, status)) {
    return status as MeetingState;
  }
  switch (status) {
    case 'PENDING':
      return 'QUEUED';
    case 'IN_CALL':
    case 'in_meeting':
    case 'joined':
      return 'IN_MEETING';
    case 'waiting_room':
    case 'in_waiting_room':
    case 'waiting_for_admission':
    case 'WAITING_FOR_ADMISSION':
      return 'WAITING_FOR_ADMISSION';
    case 'admitted':
    case 'ADMITTED':
      return 'ADMITTED';
    case 'in_call_recording':
    case 'recording':
      return 'RECORDING';
    case 'processing':
    case 'PROCESSING':
      return 'PROCESSING';
    case 'finished':
    case 'done':
    case 'COMPLETED':
      return 'COMPLETED';
    case 'AUTHENTICATION_REQUIRED':
      return 'AUTHENTICATION_REQUIRED';
    case 'ACCESS_DENIED':
      return 'ACCESS_DENIED';
    case 'ORGANIZATION_POLICY_BLOCKED':
      return 'ORGANIZATION_POLICY_BLOCKED';
    case 'failed':
    case 'FAILED':
      return 'FAILED';
    default:
      return 'QUEUED';
  }
}

export function mapStateToLegacyStatus(
  state: MeetingState
): 'PENDING' | 'IN_CALL' | 'PROCESSING' | 'COMPLETED' | 'FAILED' {
  switch (state) {
    case 'SCHEDULED':
    case 'QUEUED':
    case 'PREPARING':
    case 'JOINING':
    case 'WAITING_FOR_ADMISSION':
      return 'PENDING';
    case 'ADMITTED':
    case 'IN_MEETING':
    case 'RECORDING':
    case 'PARTICIPANTS_LEFT':
    case 'EMPTY_GRACE_PERIOD':
    case 'PARTICIPANT_RETURNED':
    case 'RECONNECTING':
      return 'IN_CALL';
    case 'FINALIZING':
    case 'PROCESSING':
      return 'PROCESSING';
    case 'COMPLETED':
      return 'COMPLETED';
    case 'FAILED':
    case 'JOIN_FAILED':
    case 'ADMISSION_TIMEOUT':
    case 'AUTHENTICATION_REQUIRED':
    case 'ACCESS_DENIED':
    case 'ORGANIZATION_POLICY_BLOCKED':
    case 'CANCELLED':
      return 'FAILED';
  }
}
