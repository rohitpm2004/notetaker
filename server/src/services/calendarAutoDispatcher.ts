import { DatabaseService } from '../database.js';
import { MeetingScheduler } from './scheduler.js';
import {
  extractAssistantFirstName,
  isGuestModeAllowedForPolicy,
  selectJoinIdentityPolicy,
} from './botIdentityPolicy.js';
import { canonicalizeMeetingUrl } from './urlValidator.js';
import { CaptureProviderType } from '../types.js';

export function buildOrgMeetingDedupKey(
  orgId: string,
  meetingUrl: string,
  scheduledStartAt: string,
  googleIcalUid?: string
): string {
  if (googleIcalUid) {
    return `ical:${orgId}:${googleIcalUid.trim()}`;
  }
  const canonicalUrl = canonicalizeMeetingUrl(meetingUrl);
  const bucket10m = Math.floor(new Date(scheduledStartAt).getTime() / (10 * 60 * 1000));
  return `url:${orgId}:${canonicalUrl}:${bucket10m}`;
}

export class CalendarAutoDispatcher {
  private dispatchTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly scheduler: MeetingScheduler
  ) {}

  public start(intervalSeconds = 30) {
    if (this.dispatchTimer) clearInterval(this.dispatchTimer);
    this.dispatchTimer = setInterval(() => {
      this.processUpcomingCalendarEvents().catch((err) => {
        console.error('[CALENDAR-AUTO-DISPATCH] Processing error:', err);
      });
    }, intervalSeconds * 1000);
    this.dispatchTimer.unref();
    console.log(`[CALENDAR-AUTO-DISPATCH] Auto-dispatcher active (scanning every ${intervalSeconds}s).`);
  }

  public stop() {
    if (this.dispatchTimer) {
      clearInterval(this.dispatchTimer);
      this.dispatchTimer = null;
    }
  }

  /**
   * Scan for upcoming auto-join eligible events and schedule durable meeting jobs.
   * For Recall, looks up to 24h ahead so bots reserve infrastructure >10m before start time.
   */
  public async processUpcomingCalendarEvents(lookaheadMinutes?: number): Promise<number> {
    if (this.isProcessing) return 0;
    this.isProcessing = true;
    let scheduledCount = 0;

    try {
      const defaultOrgPolicy = await this.db.getOrgPolicy('default-org');
      const effectiveLookahead =
        lookaheadMinutes ?? (defaultOrgPolicy.defaultCaptureProvider === 'RECALL' ? 24 * 60 : 30);

      const eligibleEvents = await this.db.getUpcomingAutoJoinEvents(effectiveLookahead);
      for (const evt of eligibleEvents) {
        if (evt.meetingSessionId || !evt.meetingUrl || evt.eventOverride === 'SKIP') continue;

        const conn = await this.db.getCalendarConnectionById(evt.calendarConnectionId);
        if (!conn) continue;
        if (!conn.autoJoinEnabled && evt.eventOverride !== 'FORCE_JOIN') continue;

        const orgPolicy = evt.orgId === 'default-org' ? defaultOrgPolicy : await this.db.getOrgPolicy(evt.orgId);
        const dedupKey = buildOrgMeetingDedupKey(evt.orgId, evt.meetingUrl, evt.scheduledStartAt, evt.googleIcalUid);

        // Multi-Employee Deduplication: DB-indexed dedupKey + canonical URL fallback
        let match = await this.db.findActiveSessionByDedupKey(dedupKey);
        if (!match) {
          const canonical = canonicalizeMeetingUrl(evt.meetingUrl);
          const existingMeetings = await this.db.getAllMeetings(evt.orgId);
          const summaryMatch = existingMeetings.find((s) => {
            if (canonicalizeMeetingUrl(s.meetingUrl) !== canonical) return false;
            const schedTime = s.scheduledAt || s.createdAt;
            const diffMs = Math.abs(new Date(schedTime).getTime() - new Date(evt.scheduledStartAt).getTime());
            return diffMs < 10 * 60 * 1000;
          });
          if (summaryMatch) {
            match = await this.db.getSessionById(summaryMatch.id);
          }
        }

        if (match) {
          await this.db.linkCalendarEventToSession(evt.id, match.id);
          await this.db.addCalendarEventSubscriber({
            orgId: evt.orgId,
            sessionId: match.id,
            calendarEventId: evt.id,
            userId: conn.userId,
            attendeeEmail: conn.googleEmail,
          });
          console.log(`[CALENDAR-AUTO-DISPATCH] Deduplicated: linked event "${evt.eventTitle}" (${conn.googleEmail}) to session ${match.id}`);
          scheduledCount++;
          continue;
        }

        try {
          const allIdentities = await this.db.getBotIdentities();
          const allWorkers = await this.db.getWorkers();
          const ownerProfile = await this.db.getUserById(conn.userId);
          const employeeFirstName = extractAssistantFirstName(ownerProfile?.displayName || conn.googleEmail);

          const policyDecision = selectJoinIdentityPolicy({
            provider: evt.provider || 'GOOGLE_MEET',
            organizerEmail: evt.organizer?.email,
            organizerSelf: Boolean(evt.organizer?.self),
            attendees: evt.attendees,
            employeeFirstName,
            ownerUserId: conn.userId,
            organizationId: evt.orgId,
            botIdentities: allIdentities,
            workers: allWorkers,
            guestModeAllowed: isGuestModeAllowedForPolicy(orgPolicy),
            assistantGroupEmail: orgPolicy.assistantGroupEmail,
            strategy: orgPolicy.joinStrategy,
          });

          if (policyDecision.mode === 'BLOCKED_AUTH_REQUIRED') {
            console.warn(`[CALENDAR-AUTO-DISPATCH] Auth required for "${evt.eventTitle}": ${policyDecision.reason}`);
            continue;
          }

          const captureProvider: CaptureProviderType = orgPolicy.defaultCaptureProvider;
          const session = await this.scheduler.scheduleMeeting(
            {
              meetingTitle: evt.eventTitle || 'Calendar Scheduled Meeting',
              meetingUrl: evt.meetingUrl,
              platform: evt.provider,
              scheduledAt: evt.scheduledStartAt,
              timezone: evt.eventTimezone || 'Asia/Kolkata',
              botDisplayName: policyDecision.botDisplayName,
              botIdentityId: policyDecision.botIdentity?.id,
              identityMode: policyDecision.mode,
              joinEligibilityNote: policyDecision.reason,
              captureProvider,
              dedupKey,
              maxDurationMinutes: Number(process.env.MAX_RECORDING_DURATION_MINUTES || 480),
              emptyGraceSeconds: Number(process.env.MEETING_EMPTY_GRACE_PERIOD_SECONDS || 300),
              recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
            },
            {
              orgId: evt.orgId,
              userId: conn.userId,
              role: ownerProfile?.role || 'MEMBER',
            },
            false
          );

          await this.db.linkCalendarEventToSession(evt.id, session.id);
          await this.db.addCalendarEventSubscriber({
            orgId: evt.orgId,
            sessionId: session.id,
            calendarEventId: evt.id,
            userId: conn.userId,
            attendeeEmail: conn.googleEmail,
          });
          console.log(`[CALENDAR-AUTO-DISPATCH] Scheduled bot session ${session.id} (${captureProvider}) for "${evt.eventTitle}" at ${evt.scheduledStartAt}`);
          scheduledCount++;
        } catch (schedErr: any) {
          console.warn(`[CALENDAR-AUTO-DISPATCH] Failed to schedule bot for event ${evt.id}:`, schedErr?.message);
        }
      }
    } finally {
      this.isProcessing = false;
    }

    return scheduledCount;
  }
}
