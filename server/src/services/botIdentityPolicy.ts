import {
  BotIdentityMode,
  BotIdentityRecord,
  MeetingProvider,
  MeetingWorker,
  normalizeJoinStrategy,
  OrgJoinStrategy,
} from '../types.js';

export const GENERIC_DEFAULT_BOT_NAME = 'Sampark Saathi AI Meeting Assistant';

/** Derives a clean first-name token for "<FirstName>'s Assistant" from a user name or email. */
export function extractAssistantFirstName(displayNameOrEmail?: string | null, fallback = 'Team'): string {
  const raw = (displayNameOrEmail || '').trim();
  if (!raw || raw.toLowerCase() === GENERIC_DEFAULT_BOT_NAME.toLowerCase()) {
    return fallback;
  }
  const withoutSuffix = raw.replace(/'s\s+assistant$/i, '').trim();
  if (withoutSuffix.includes('@')) {
    const local = withoutSuffix.split('@')[0]?.split(/[._+-]/)[0]?.trim();
    if (local) return local.charAt(0).toUpperCase() + local.slice(1);
  }
  const token = withoutSuffix.split(/\s+/)[0]?.trim();
  return token || fallback;
}

export function formatUserAssistantName(displayNameOrEmail?: string | null, fallback = 'Team'): string {
  return `${extractAssistantFirstName(displayNameOrEmail, fallback)}'s Assistant`;
}

export interface IdentitySelectionInput {
  provider: MeetingProvider;
  organizerEmail?: string;
  organizerSelf?: boolean;
  attendees?: Array<{ email?: string; responseStatus?: string }>;
  employeeFirstName?: string;
  botIdentities: BotIdentityRecord[];
  workers: MeetingWorker[];
  guestModeAllowed?: boolean;
  requireDedicatedAuth?: boolean;
  assistantGroupEmail?: string;
  strategy?: OrgJoinStrategy;
}

export interface IdentitySelectionDecision {
  mode: BotIdentityMode;
  botIdentity?: BotIdentityRecord;
  preferredWorkerId?: string;
  botDisplayName: string;
  reason: string;
  isInvitedAssistant: boolean;
  sameWorkspaceDomain: boolean;
}

const CONSUMER_GOOGLE_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function extractDomain(email?: string): string | undefined {
  if (!email || !email.includes('@')) return undefined;
  return email.split('@')[1].trim().toLowerCase();
}

export function isGuestModeAllowedForPolicy(policy: {
  joinStrategy?: OrgJoinStrategy;
  allowGuestFallback: boolean;
}): boolean {
  const normalized = normalizeJoinStrategy(policy.joinStrategy);
  if (normalized === 'AUTHENTICATED_ONLY') return false;
  return normalized === 'GUEST_ONLY' || normalized === 'GUEST_FIRST' || policy.allowGuestFallback;
}

/**
 * Pure identity policy resolver used before scheduling or dispatching any meeting bot.
 * Ensures employee Google accounts are NEVER reused as bot meeting participants and
 * does NOT silently fall back to anonymous guest mode unless explicitly allowed.
 */
export function selectJoinIdentityPolicy(input: IdentitySelectionInput): IdentitySelectionDecision {
  const firstName = extractAssistantFirstName(input.employeeFirstName);
  const guestDisplayName = `${firstName}'s Assistant`;
  const strategy = normalizeJoinStrategy(input.strategy);
  const guestAllowed =
    !input.requireDedicatedAuth &&
    strategy !== 'AUTHENTICATED_ONLY' &&
    (strategy === 'GUEST_ONLY' ||
      (strategy === 'GUEST_FIRST' && input.guestModeAllowed !== false) ||
      input.guestModeAllowed === true);

  if (strategy === 'GUEST_ONLY') {
    if (input.requireDedicatedAuth) {
      return {
        mode: 'BLOCKED_AUTH_REQUIRED',
        botDisplayName: guestDisplayName,
        reason: 'Guest-only policy does not permit dedicated bot escalation',
        isInvitedAssistant: false,
        sameWorkspaceDomain: false,
      };
    }
    return {
      mode: 'GUEST_BEST_EFFORT',
      botDisplayName: guestDisplayName,
      reason: `Guest-only policy for ${input.provider}; joins as ${guestDisplayName} without dedicated bot`,
      isInvitedAssistant: false,
      sameWorkspaceDomain: false,
    };
  }

  const idleWorkerIds = new Set(
    input.workers.filter((w) => w.status === 'IDLE' && w.capacity > 0 && w.endpointUrl).map((w) => w.workerId)
  );
  const attendeeEmails = new Set(
    (input.attendees || []).map((a) => (a.email || '').trim().toLowerCase()).filter(Boolean)
  );
  const groupEmail = input.assistantGroupEmail?.trim().toLowerCase();
  const groupInvited = Boolean(groupEmail && attendeeEmails.has(groupEmail));

  const organizerDomain = extractDomain(input.organizerEmail);
  const isWorkspaceOrganizer = Boolean(organizerDomain && !CONSUMER_GOOGLE_DOMAINS.has(organizerDomain));

  // Platform-scoped dedicated authenticated bot accounts with available concurrency slots
  const validDedicated = input.botIdentities.filter((b) => {
    const hasCredential = Boolean(
      b.encryptedStorageState || b.providerLoginGroupId || b.authType === 'RECALL_LOGIN_GROUP' || b.profileDir
    );
    const activeCount = b.activeSessionCount ?? (b.activeSessionId ? 1 : 0);
    const maxSlots = b.profileDir ? 1 : (b.maxConcurrentSessions ?? 1);
    if (b.platform !== input.provider || !b.isEnabled || b.authStatus !== 'VALID' || !hasCredential) {
      return false;
    }
    if (activeCount >= maxSlots) return false;
    if (input.workers.length > 0 && b.assignedWorkerId && maxSlots === 1) {
      return idleWorkerIds.has(b.assignedWorkerId);
    }
    return true;
  });

  const rankedDedicated = validDedicated
    .map((bot) => {
      const botEmail = bot.email?.trim().toLowerCase();
      const botDomain = bot.workspaceDomain?.toLowerCase() || extractDomain(botEmail);
      const isInvited = groupInvited || Boolean(botEmail && attendeeEmails.has(botEmail));
      const sameDomain = Boolean(
        isWorkspaceOrganizer && botDomain && organizerDomain && botDomain === organizerDomain
      );
      const score = (isInvited ? 10 : 0) + (sameDomain ? 5 : 0);
      return { bot, isInvited, sameDomain, score };
    })
    .sort((a, b) => b.score - a.score);

  const anyDedicatedInvited = rankedDedicated.some((r) => r.isInvited);

  // Guest-first mode: join as named user guest first unless dedicated bot is explicitly invited or required
  if (strategy === 'GUEST_FIRST' && guestAllowed && !anyDedicatedInvited && !groupInvited) {
    return {
      mode: 'GUEST_BEST_EFFORT',
      botDisplayName: guestDisplayName,
      reason: isWorkspaceOrganizer
        ? `Guest-first for ${organizerDomain}; escalates once to dedicated bot if guest entry is blocked`
        : `Guest-first for ${input.provider}; escalates once to dedicated bot if guest entry is blocked`,
      isInvitedAssistant: false,
      sameWorkspaceDomain: false,
    };
  }

  if (rankedDedicated.length > 0) {
    const chosen = rankedDedicated[0];
    const reasonParts: string[] = [];
    if (chosen.isInvited) {
      reasonParts.push(groupInvited ? 'Assistant group invited on calendar event' : 'Assistant invited on calendar event');
    }
    if (chosen.sameDomain) reasonParts.push(`Workspace domain match (${organizerDomain})`);
    if (reasonParts.length === 0) reasonParts.push(`Dedicated authenticated ${input.provider} bot pool`);

    return {
      mode: 'DEDICATED_ACCOUNT',
      botIdentity: chosen.bot,
      preferredWorkerId: chosen.bot.assignedWorkerId,
      botDisplayName: chosen.bot.displayName || GENERIC_DEFAULT_BOT_NAME,
      reason: reasonParts.join('; '),
      isInvitedAssistant: chosen.isInvited,
      sameWorkspaceDomain: chosen.sameDomain,
    };
  }

  // Fallback to best-effort anonymous guest mode ONLY if organization policy permits it
  if (guestAllowed) {
    return {
      mode: 'GUEST_BEST_EFFORT',
      botDisplayName: guestDisplayName,
      reason: isWorkspaceOrganizer
        ? `Org-permitted guest fallback for ${organizerDomain}; if host blocks guests, invite a dedicated assistant account`
        : `Org-permitted guest fallback for ${input.provider}`,
      isInvitedAssistant: false,
      sameWorkspaceDomain: false,
    };
  }

  return {
    mode: 'BLOCKED_AUTH_REQUIRED',
    botDisplayName: guestDisplayName,
    reason: `Authenticated ${input.provider} service bot identity required; guest fallback is disabled by organization policy`,
    isInvitedAssistant: false,
    sameWorkspaceDomain: false,
  };
}
