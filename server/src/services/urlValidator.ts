import { MeetingProvider } from '../types.js';

export interface UrlValidationResult {
  valid: boolean;
  provider?: MeetingProvider;
  normalizedUrl?: string;
  reason?: string;
}

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^fc00:/i,
  /^fe80:/i,
  /\.local$/i,
  /\.internal$/i,
];

export function detectProviderFromUrl(rawUrl: string): MeetingProvider | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === 'meet.google.com') return 'GOOGLE_MEET';
    if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'ZOOM';
    if (
      host === 'teams.microsoft.com' ||
      host === 'teams.live.com' ||
      host.endsWith('.teams.microsoft.com')
    ) {
      return 'MS_TEAMS';
    }
    return null;
  } catch {
    return null;
  }
}

export function validateMeetingUrl(rawUrl: string, expectedProvider?: MeetingProvider): UrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'Meeting URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Meeting URL must use HTTPS.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    return { valid: false, reason: 'Private or internal network URLs are not permitted.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Embedded credentials in URL are not permitted.' };
  }

  const detected = detectProviderFromUrl(parsed.toString());
  if (!detected) {
    return {
      valid: false,
      reason: 'Unsupported meeting host. Supported platforms: Google Meet, Zoom, Microsoft Teams.',
    };
  }

  if (expectedProvider && detected !== expectedProvider) {
    return {
      valid: false,
      reason: `URL host belongs to ${detected}, which does not match requested provider ${expectedProvider}.`,
    };
  }

  if (detected === 'GOOGLE_MEET') {
    const pathMatch = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[a-zA-Z0-9_-]+)\/?$/i.test(parsed.pathname);
    if (!pathMatch) {
      return {
        valid: false,
        reason: 'Google Meet URL must match https://meet.google.com/xxx-yyyy-zzz.',
      };
    }
  }

  if (detected === 'ZOOM') {
    const zoomMatch = /^\/(j|wc\/join)\/\d{9,12}/i.test(parsed.pathname);
    if (!zoomMatch) {
      return {
        valid: false,
        reason: 'Zoom URL must match https://zoom.us/j/<meetingId> or /wc/join/<meetingId>.',
      };
    }
  }

  if (detected === 'MS_TEAMS') {
    const teamsMatch =
      parsed.pathname.includes('/l/meetup-join/') || parsed.pathname.includes('/meet/');
    if (!teamsMatch) {
      return {
        valid: false,
        reason: 'Microsoft Teams URL must be a valid Teams meeting join link.',
      };
    }
  }

  return {
    valid: true,
    provider: detected,
    normalizedUrl: parsed.toString(),
  };
}

/**
 * Strips volatile query/fragment noise while preserving meeting room IDs for org deduplication.
 */
export function canonicalizeMeetingUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (host === 'meet.google.com') {
      return `https://meet.google.com${cleanPath}`;
    }
    if (host === 'zoom.us' || host.endsWith('.zoom.us')) {
      return `https://zoom.us${cleanPath}`;
    }
    return `https://${host}${cleanPath}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}
