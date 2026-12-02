import { CalendarAutoJoinPreferences, MeetingProvider } from '../types.js';

export interface ClassificationResult {
  provider?: MeetingProvider;
  meetingUrl?: string;
  isEligible: boolean;
  eligibilityReason: string;
}

export class CalendarEventClassifier {
  // Strict regex patterns for supported meeting platforms
  private static readonly GOOGLE_MEET_REGEX = /https?:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i;
  private static readonly ZOOM_REGEX = /https?:\/\/([a-z0-9-]+\.)?zoom\.us\/(j|my)\/([0-9a-zA-Z?=_&%-]+)/i;
  private static readonly TEAMS_REGEX = /https?:\/\/teams\.microsoft\.com\/l\/meetup-join\/([a-zA-Z0-9?=_&%./-]+)/i;

  /**
   * Extract meeting URL from event metadata (hangoutLink, conferenceData, description, location)
   */
  public static extractMeetingUrl(event: any): { provider?: MeetingProvider; meetingUrl?: string } {
    // 1. Direct Google Meet hangoutLink
    if (event.hangoutLink && this.GOOGLE_MEET_REGEX.test(event.hangoutLink)) {
      const match = event.hangoutLink.match(this.GOOGLE_MEET_REGEX);
      return { provider: 'GOOGLE_MEET', meetingUrl: match ? match[0] : event.hangoutLink };
    }

    // 2. Google Meet conferenceData video entry point
    if (event.conferenceData?.entryPoints) {
      for (const ep of event.conferenceData.entryPoints) {
        if (ep.entryPointType === 'video' && ep.uri) {
          if (this.GOOGLE_MEET_REGEX.test(ep.uri)) {
            const match = ep.uri.match(this.GOOGLE_MEET_REGEX);
            return { provider: 'GOOGLE_MEET', meetingUrl: match ? match[0] : ep.uri };
          }
        }
      }
    }

    // 3. Search location and description text
    const textPool = [event.location || '', event.description || ''].join('\n');

    // Google Meet in text
    if (this.GOOGLE_MEET_REGEX.test(textPool)) {
      const match = textPool.match(this.GOOGLE_MEET_REGEX);
      if (match) return { provider: 'GOOGLE_MEET', meetingUrl: match[0] };
    }

    // Zoom
    if (this.ZOOM_REGEX.test(textPool)) {
      const match = textPool.match(this.ZOOM_REGEX);
      if (match) return { provider: 'ZOOM', meetingUrl: match[0] };
    }

    // Microsoft Teams
    if (this.TEAMS_REGEX.test(textPool)) {
      const match = textPool.match(this.TEAMS_REGEX);
      if (match) return { provider: 'MS_TEAMS', meetingUrl: match[0] };
    }

    return {};
  }

  /**
   * Classify an event against auto-join policies and employee preferences
   */
  public static classifyEvent(
    event: any,
    preferences: CalendarAutoJoinPreferences,
    autoJoinGloballyEnabled: boolean,
    employeeEmail?: string
  ): ClassificationResult {
    // 1. Check if event is cancelled
    if (event.status === 'cancelled') {
      return { isEligible: false, eligibilityReason: 'Event is cancelled' };
    }

    // 2. Check if all-day event
    if (event.start?.date && !event.start?.dateTime) {
      return { isEligible: false, eligibilityReason: 'All-day event (no specific meeting time)' };
    }

    // 3. Check attendee declined status
    const selfAttendee = event.attendees?.find((a: any) => a.self);
    if (selfAttendee && selfAttendee.responseStatus === 'declined') {
      return { isEligible: false, eligibilityReason: 'User declined this meeting invitation' };
    }

    // 4. Extract meeting URL
    const { provider, meetingUrl } = this.extractMeetingUrl(event);
    if (!meetingUrl || !provider) {
      return {
        isEligible: false,
        eligibilityReason: 'No supported video meeting link found (Google Meet, Zoom, or Teams)',
      };
    }

    // 5. Check allowed providers
    if (preferences.allowedProviders && !preferences.allowedProviders.includes(provider)) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: `Provider ${provider} is disabled in auto-join preferences`,
      };
    }

    // 6. Check private / confidential visibility
    if (preferences.excludePrivateEvents && (event.visibility === 'private' || event.visibility === 'confidential')) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Private or confidential meeting excluded by preference',
      };
    }

    // 7. Check personal excluded keywords
    const titleAndDesc = [event.summary || '', event.description || ''].join(' ').toLowerCase();
    const keywords = preferences.excludePersonalKeywords || [];
    for (const kw of keywords) {
      const cleanKw = kw.trim().toLowerCase();
      if (cleanKw.length > 1 && titleAndDesc.includes(cleanKw)) {
        return {
          provider,
          meetingUrl,
          isEligible: false,
          eligibilityReason: `Excluded by keyword rule: "${kw}"`,
        };
      }
    }

    // 7b. Ownership / invitation scope check
    const joinScope = preferences.joinScope || 'ALL';
    const isOrganizer = Boolean(event.organizer?.self);
    if (joinScope === 'ORGANIZED_BY_ME' && !isOrganizer) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Skipped: preference set to meetings organized by you only',
      };
    }
    if (joinScope === 'INVITED_ONLY' && isOrganizer) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Skipped: preference set to meetings where you are invited only',
      };
    }

    // 7c. Internal vs external audience scope check
    const audienceScope = preferences.audienceScope || 'ALL';
    if (audienceScope !== 'ALL' && employeeEmail && employeeEmail.includes('@')) {
      const myDomain = employeeEmail.split('@')[1].trim().toLowerCase();
      const participantEmails: string[] = [
        event.organizer?.email,
        ...(Array.isArray(event.attendees) ? event.attendees.map((a: any) => a?.email) : []),
      ]
        .map((e) => String(e || '').trim().toLowerCase())
        .filter((e) => e.includes('@'));
      const hasExternal = participantEmails.some((e) => e.split('@')[1] !== myDomain);
      if (audienceScope === 'INTERNAL_ONLY' && hasExternal) {
        return {
          provider,
          meetingUrl,
          isEligible: false,
          eligibilityReason: 'Skipped: contains external attendees (Internal-only preference)',
        };
      }
      if (audienceScope === 'EXTERNAL_ONLY' && !hasExternal) {
        return {
          provider,
          meetingUrl,
          isEligible: false,
          eligibilityReason: 'Skipped: internal-only meeting (External-only preference)',
        };
      }
    }

    // 7d. Recurring instance policy check
    if (preferences.recurringPolicy === 'SKIP_RECURRING' && event.recurringEventId) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Skipped: recurring event excluded by preference',
      };
    }

    // 8. Auto-join global switch check
    if (!autoJoinGloballyEnabled) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Meeting link detected, but auto-join is currently turned OFF by employee',
      };
    }

    // 9. Manual approval mode
    if (preferences.requireManualApproval) {
      return {
        provider,
        meetingUrl,
        isEligible: false,
        eligibilityReason: 'Requires manual one-click approval as configured',
      };
    }

    return {
      provider,
      meetingUrl,
      isEligible: true,
      eligibilityReason: 'Eligible for autonomous bot dispatch',
    };
  }
}
