import crypto from 'node:crypto';
import { DatabaseService } from '../database.js';
import { decryptBotCredentials, encryptBotCredentials } from './cryptoService.js';
import {
  BotAuthType,
  BotIdentityAuditLog,
  BotIdentityAuthStatus,
  BotIdentityRecord,
  deriveCanonicalBotStatus,
  MeetingProvider,
  PoolCapacitySummary,
  PublicBotIdentity,
} from '../types.js';

const getDefaultBotMaxConcurrentSessions = (): number => {
  const parsed = Number(process.env.BOT_DEFAULT_MAX_CONCURRENT_SESSIONS);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
};

const GOOGLE_AUTH_COOKIE_NAMES = new Set([
  'SID',
  '__Secure-3PSID',
  'SSID',
  'SAPISID',
  '__Secure-1PSID',
  'HSID',
]);

function isGoogleDomain(domain?: string): boolean {
  if (!domain) return true;
  return domain.trim().toLowerCase().endsWith('google.com');
}

export function validateGoogleStorageState(
  rawState: unknown,
  platform: MeetingProvider = 'GOOGLE_MEET'
): { valid: boolean; reason?: string; cookies: Array<Record<string, any>> } {
  const state = rawState as { cookies?: unknown } | null | undefined;
  if (!state || !Array.isArray(state.cookies) || state.cookies.length === 0) {
    return { valid: false, reason: 'Captured browser storageState has no cookies.', cookies: [] };
  }

  for (const cookie of state.cookies) {
    if (
      !cookie ||
      typeof cookie !== 'object' ||
      typeof (cookie as any).name !== 'string' ||
      !(cookie as any).name.trim() ||
      typeof (cookie as any).value !== 'string' ||
      (cookie as any).value.length === 0
    ) {
      return { valid: false, reason: 'Every cookie in storageState must have a non-empty string name and value.', cookies: [] };
    }
  }

  const cookies = state.cookies as Array<Record<string, any>>;
  if (platform === 'GOOGLE_MEET') {
    const hasGoogleAuthCookie = cookies.some(
      (c) => GOOGLE_AUTH_COOKIE_NAMES.has(String(c.name)) && isGoogleDomain(c.domain)
    );
    if (!hasGoogleAuthCookie) {
      return {
        valid: false,
        reason:
          'Google Meet storageState requires at least one Google auth cookie (SID, __Secure-3PSID, SSID, SAPISID, __Secure-1PSID, or HSID) for google.com.',
        cookies: [],
      };
    }
  }

  return { valid: true, cookies };
}

function createHttpError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

export class BotIdentityManager {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Seed initial two dedicated assistant slots mapped 1:1 to worker-1 and worker-2
   * without touching employee OAuth records or copying employee cookies.
   */
  public async seedDefaultBotIdentities(): Promise<void> {
    const existing = await this.db.getBotIdentities();
    if (existing.filter((b) => !b.ownerUserId).length > 0) return;

    const rawUrls = process.env.MEETING_BOT_URLS || process.env.MEETING_BOT_URL || 'http://localhost:3001';
    const workerCount = Math.max(2, rawUrls.split(',').filter((u) => u.trim()).length);
    const now = new Date().toISOString();

    for (let i = 1; i <= workerCount; i++) {
      const workerId = `worker-${i}`;
      const id = `bot_assistant_${i}`;
      const record: BotIdentityRecord = {
        id,
        displayName: `Sampark Saathi Assistant ${i}`,
        platform: 'GOOGLE_MEET',
        organizationId: 'default-org',
        assignedWorkerId: workerId,
        profileStorageReference: `prof_${id}`,
        authStatus: 'UNCONFIGURED',
        identityStatus: 'PENDING_CONNECTION',
        verificationStatus: 'UNVERIFIED',
        priority: 100 + i,
        isEnabled: true,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.upsertBotIdentity(record);
      await this.db.recordBotIdentityAudit({
        botIdentityId: record.id,
        actorUserId: 'system',
        action: 'REGISTERED',
        metadata: { assignedWorkerId: workerId, displayName: record.displayName },
      });
    }
  }

  public toPublicDto(record: BotIdentityRecord): PublicBotIdentity {
    const { encryptedStorageState, profileDir: _profileDir, ...safe } = record;
    return {
      ...safe,
      organizationId: record.organizationId || 'default-org',
      profileStorageReference: record.profileStorageReference || `prof_${record.id}`,
      hasCredentials: Boolean(encryptedStorageState && encryptedStorageState.length > 0),
      canonicalStatus: deriveCanonicalBotStatus(record),
    };
  }

  public validateGoogleStorageState(
    rawState: unknown,
    platform: MeetingProvider = 'GOOGLE_MEET'
  ): { valid: boolean; reason?: string; cookies: Array<Record<string, any>> } {
    return validateGoogleStorageState(rawState, platform);
  }

  public async listPublicIdentities(): Promise<PublicBotIdentity[]> {
    const list = await this.db.getBotIdentities();
    return list.map((b) => this.toPublicDto(b));
  }

  public async listUserIdentities(userId: string, organizationId?: string): Promise<PublicBotIdentity[]> {
    const list = await this.db.getBotIdentitiesByOwner(userId, organizationId);
    return list.map((b) => this.toPublicDto(b));
  }

  public async listOrgIdentities(organizationId: string): Promise<PublicBotIdentity[]> {
    const list = await this.db.getBotIdentitiesByOrg(organizationId);
    return list.map((b) => this.toPublicDto(b));
  }

  public async assertOwnedByUser(
    botIdentityId: string,
    userId: string,
    organizationId?: string
  ): Promise<BotIdentityRecord> {
    const record = await this.db.getBotIdentityById(botIdentityId);
    if (!record) {
      throw createHttpError(`Bot identity ${botIdentityId} not found.`, 404);
    }
    if (record.ownerUserId !== userId) {
      throw createHttpError(`Forbidden: bot identity ${botIdentityId} is not owned by this user.`, 403);
    }
    if (organizationId && record.organizationId && record.organizationId !== organizationId) {
      throw createHttpError(`Forbidden: bot identity ${botIdentityId} belongs to a different organization.`, 403);
    }
    return record;
  }

  public async registerUserBotAccount(input: {
    id?: string;
    ownerUserId: string;
    organizationId: string;
    displayName: string;
    email?: string;
    platform?: MeetingProvider;
    priority?: number;
    isEnabled?: boolean;
    avatarUrl?: string;
    maxBotsPerUser?: number;
  }): Promise<PublicBotIdentity> {
    const cleanDisplayName = input.displayName?.trim();
    if (!cleanDisplayName) {
      throw createHttpError('displayName is required.', 400);
    }

    const cleanEmail = input.email?.trim().toLowerCase() || undefined;
    const workspaceDomain = cleanEmail && cleanEmail.includes('@') ? cleanEmail.split('@')[1] : undefined;
    const userBots = await this.db.getBotIdentitiesByOwner(input.ownerUserId, input.organizationId);

    const requestedId = input.id?.trim();
    let existing: BotIdentityRecord | null = null;
    if (requestedId) {
      existing = await this.assertOwnedByUser(requestedId, input.ownerUserId, input.organizationId);
    }

    if (cleanEmail) {
      const duplicate = userBots.find(
        (b) => b.email?.trim().toLowerCase() === cleanEmail && b.id !== requestedId
      );
      if (duplicate) {
        throw createHttpError(
          `Bot account with email ${cleanEmail} is already registered in your bot pool.`,
          409
        );
      }
    }

    if (!existing) {
      const orgPolicy = await this.db.getOrgPolicy(input.organizationId);
      const quotaLimit =
        input.maxBotsPerUser ?? orgPolicy.maxBotsPerUser ?? Number(process.env.MAX_BOTS_PER_USER || 5);
      if (userBots.length >= quotaLimit) {
        throw createHttpError(
          `Bot account limit reached (${quotaLimit} max bots per user). Remove an unused bot before adding another.`,
          403
        );
      }
    }

    const id = requestedId || `bot_usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const platform = input.platform ?? existing?.platform ?? 'GOOGLE_MEET';
    const authType: BotAuthType =
      existing?.authType ||
      (platform === 'ZOOM'
        ? 'ZOOM_SERVICE_ACCOUNT'
        : platform === 'MS_TEAMS'
        ? 'TEAMS_M365_SERVICE'
        : 'LEGACY_COOKIE_SESSION');

    const record: BotIdentityRecord = {
      id,
      displayName: cleanDisplayName,
      email: cleanEmail ?? existing?.email,
      workspaceDomain: workspaceDomain ?? existing?.workspaceDomain,
      platform,
      ownerUserId: input.ownerUserId,
      organizationId: input.organizationId,
      avatarUrl: input.avatarUrl ?? existing?.avatarUrl,
      authType,
      profileStorageReference: existing?.profileStorageReference || `prof_${id}`,
      maxConcurrentSessions: existing?.maxConcurrentSessions ?? getDefaultBotMaxConcurrentSessions(),
      activeSessionCount: existing?.activeSessionCount ?? 0,
      assignedWorkerId: undefined,
      encryptedStorageState: existing?.encryptedStorageState,
      authStatus: existing?.authStatus || 'UNCONFIGURED',
      identityStatus: existing?.identityStatus || 'PENDING_CONNECTION',
      verificationStatus: existing?.verificationStatus || 'UNVERIFIED',
      activeSessionId: existing?.activeSessionId,
      isEnabled: input.isEnabled ?? existing?.isEnabled ?? true,
      priority: input.priority ?? existing?.priority ?? 100,
      lastAuthenticatedAt: existing?.lastAuthenticatedAt,
      lastVerifiedAt: existing?.lastVerifiedAt,
      lastUsedAt: existing?.lastUsedAt,
      lastErrorCode: existing?.lastErrorCode,
      lastErrorMessage: existing?.lastErrorMessage,
      credentialKeyVersion: existing?.credentialKeyVersion || 'v1',
      credentialRevokedAt: existing?.credentialRevokedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const saved = await this.db.upsertBotIdentity(record);
    await this.db.recordBotIdentityAudit({
      botIdentityId: saved.id,
      actorUserId: input.ownerUserId,
      action: existing ? 'UPDATED' : 'REGISTERED',
      metadata: {
        email: saved.email,
        platform: saved.platform,
        organizationId: saved.organizationId,
        displayName: saved.displayName,
      },
    });
    return this.toPublicDto(saved);
  }

  public async updateUserBotAccount(
    botIdentityId: string,
    userId: string,
    patch: { displayName?: string; isEnabled?: boolean; priority?: number }
  ): Promise<PublicBotIdentity> {
    const existing = await this.assertOwnedByUser(botIdentityId, userId);
    const now = new Date().toISOString();
    const updatedRecord: BotIdentityRecord = {
      ...existing,
      displayName: patch.displayName !== undefined ? patch.displayName.trim() || existing.displayName : existing.displayName,
      isEnabled: patch.isEnabled !== undefined ? patch.isEnabled : existing.isEnabled,
      priority: patch.priority !== undefined ? patch.priority : existing.priority,
      updatedAt: now,
    };
    updatedRecord.identityStatus = deriveCanonicalBotStatus(updatedRecord);

    const saved = await this.db.upsertBotIdentity(updatedRecord);
    await this.db.recordBotIdentityAudit({
      botIdentityId: saved.id,
      actorUserId: userId,
      action: 'UPDATED',
      metadata: {
        displayName: saved.displayName,
        isEnabled: saved.isEnabled,
        priority: saved.priority,
      },
    });
    return this.toPublicDto(saved);
  }

  public async removeBotIdentity(
    botIdentityId: string,
    actorUserId: string,
    isAdmin: boolean,
    organizationId?: string
  ): Promise<void> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) {
      throw createHttpError(`Bot identity ${botIdentityId} not found.`, 404);
    }
    if (!isAdmin && existing.ownerUserId !== actorUserId) {
      throw createHttpError(`Forbidden: bot identity ${botIdentityId} is not owned by this user.`, 403);
    }
    if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
      throw createHttpError(`Forbidden: bot identity ${botIdentityId} belongs to a different organization.`, 403);
    }

    const activeCount = existing.activeSessionCount ?? (existing.activeSessionId ? 1 : 0);
    if (activeCount > 0) {
      throw createHttpError(
        `Cannot remove bot identity ${botIdentityId} while it is BUSY in an active meeting.`,
        409
      );
    }

    await this.db.recordBotIdentityAudit({
      botIdentityId: existing.id,
      actorUserId,
      action: 'REMOVED',
      metadata: { email: existing.email, ownerUserId: existing.ownerUserId },
    });
    await this.db.deleteBotIdentity(botIdentityId);
  }

  public async computePoolCapacitySummary(userId: string, orgId: string): Promise<PoolCapacitySummary> {
    const [userBots, orgBots, workers, orgPolicy, activeMeetingsForUser, orgSessions] = await Promise.all([
      this.db.getBotIdentitiesByOwner(userId, orgId),
      this.db.getBotIdentitiesByOrg(orgId),
      this.db.getWorkers(),
      this.db.getOrgPolicy(orgId),
      this.db.countActiveSessionsByUser(userId, orgId),
      this.db.getAllSessions(orgId),
    ]);

    const visibleBots = orgBots.filter((b) => !b.ownerUserId || b.ownerUserId === userId);
    let available = 0;
    let busy = 0;
    let needsAttention = 0;
    let disabled = 0;

    for (const bot of visibleBots) {
      const status = deriveCanonicalBotStatus(bot);
      if (status === 'READY') available++;
      else if (status === 'BUSY') busy++;
      else if (status === 'DISABLED') disabled++;
      else if (status === 'PENDING_CONNECTION' || status === 'REAUTH_REQUIRED' || status === 'AUTH_FAILED') {
        needsAttention++;
      }
    }

    const healthyWorkers = workers.filter((w) => w.status !== 'OFFLINE' && w.status !== 'DRAINING');
    const totalSlots = healthyWorkers.reduce((sum, w) => sum + Math.max(0, w.maxCapacity || 1), 0);
    const freeSlots = healthyWorkers.reduce(
      (sum, w) => sum + (w.status === 'IDLE' ? Math.max(0, w.capacity) : 0),
      0
    );
    const occupiedSlots = Math.max(0, totalSlots - freeSlots);
    const unhealthyWorkers = workers.filter((w) => w.status === 'OFFLINE' || w.status === 'DRAINING').length;
    const queuedMeetings = orgSessions.filter((s) => s.state === 'QUEUED').length;

    return {
      botPool: {
        total: visibleBots.length,
        available,
        busy,
        needsAttention,
        disabled,
      },
      workerPool: {
        totalSlots,
        occupiedSlots,
        freeSlots,
        unhealthyWorkers,
        queuedMeetings,
        maxGlobalActiveMeetings:
          orgPolicy.maxActiveMeetingsPerTenant ?? Number(process.env.MAX_GLOBAL_ACTIVE_MEETINGS || 10),
        orchestratorMode: process.env.WORKER_ORCHESTRATOR_MODE || 'POOL',
      },
      quota: {
        maxBotsPerUser: orgPolicy.maxBotsPerUser ?? Number(process.env.MAX_BOTS_PER_USER || 5),
        usedBots: userBots.length,
        maxActiveMeetingsPerUser:
          orgPolicy.maxActiveMeetingsPerUser ?? Number(process.env.MAX_ACTIVE_MEETINGS_PER_USER || 3),
        activeMeetingsForUser,
      },
    };
  }

  public getPersonalBackupIdentityId(userId: string): string {
    const safeSuffix = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return safeSuffix.length <= 54
      ? `bot_user_${safeSuffix}`
      : `bot_u_${crypto.createHash('sha1').update(userId).digest('hex')}`;
  }

  public async getUserBackupIdentity(userId: string): Promise<PublicBotIdentity | null> {
    const all = await this.db.getBotIdentities();
    const expectedId = this.getPersonalBackupIdentityId(userId);
    const found = all.find((b) => b.ownerUserId === userId || b.id === expectedId);
    return found ? this.toPublicDto(found) : null;
  }

  public async ensureUserBackupIdentity(userId: string, email: string): Promise<PublicBotIdentity> {
    const cleanEmail = email.trim().toLowerCase();
    const existing = await this.getUserBackupIdentity(userId);
    return this.registerOrUpdateIdentity(
      {
        id: existing?.id || this.getPersonalBackupIdentityId(userId),
        displayName: existing?.displayName || 'Personal Backup Bot',
        email: cleanEmail,
        platform: 'GOOGLE_MEET',
        ownerUserId: userId,
        maxConcurrentSessions: 2,
        isEnabled: true,
      },
      userId
    );
  }

  public async registerOrUpdateIdentity(
    input: {
      id?: string;
      displayName: string;
      email?: string;
      platform?: MeetingProvider;
      ownerUserId?: string;
      organizationId?: string;
      authType?: BotAuthType;
      providerLoginId?: string;
      providerLoginGroupId?: string;
      profileDir?: string;
      maxConcurrentSessions?: number;
      assignedWorkerId?: string;
      isEnabled?: boolean;
    },
    actorUserId: string
  ): Promise<PublicBotIdentity> {
    const cleanEmail = input.email?.trim().toLowerCase() || undefined;
    const workspaceDomain = cleanEmail && cleanEmail.includes('@') ? cleanEmail.split('@')[1] : undefined;
    const id = input.id?.trim() || `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existing = await this.db.getBotIdentityById(id);
    const now = new Date().toISOString();
    const resolvedProfileDir =
      input.profileDir !== undefined ? input.profileDir.trim() || undefined : existing?.profileDir;

    const authType: BotAuthType =
      input.authType ||
      existing?.authType ||
      (input.platform === 'ZOOM'
        ? 'ZOOM_SERVICE_ACCOUNT'
        : input.platform === 'MS_TEAMS'
        ? 'TEAMS_M365_SERVICE'
        : 'LEGACY_COOKIE_SESSION');

    const updated: BotIdentityRecord = {
      id,
      displayName: input.displayName.trim(),
      email: cleanEmail ?? existing?.email,
      workspaceDomain: workspaceDomain ?? existing?.workspaceDomain,
      platform: input.platform ?? existing?.platform ?? 'GOOGLE_MEET',
      ownerUserId: input.ownerUserId !== undefined ? input.ownerUserId : existing?.ownerUserId,
      organizationId: input.organizationId ?? existing?.organizationId ?? 'default-org',
      profileStorageReference: existing?.profileStorageReference || `prof_${id}`,
      authType,
      providerLoginId: input.providerLoginId ?? existing?.providerLoginId,
      providerLoginGroupId: input.providerLoginGroupId ?? existing?.providerLoginGroupId,
      profileDir: resolvedProfileDir,
      maxConcurrentSessions: resolvedProfileDir
        ? 1
        : (input.maxConcurrentSessions ?? existing?.maxConcurrentSessions ?? getDefaultBotMaxConcurrentSessions()),
      activeSessionCount: existing?.activeSessionCount ?? 0,
      assignedWorkerId: input.assignedWorkerId ?? existing?.assignedWorkerId,
      encryptedStorageState: existing?.encryptedStorageState,
      authStatus:
        authType === 'RECALL_LOGIN_GROUP' && (input.providerLoginGroupId || existing?.providerLoginGroupId)
          ? 'VALID'
          : existing?.authStatus || 'UNCONFIGURED',
      activeSessionId: existing?.activeSessionId,
      isEnabled: input.isEnabled ?? existing?.isEnabled ?? true,
      lastVerifiedAt: existing?.lastVerifiedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const saved = await this.db.upsertBotIdentity(updated);
    await this.db.recordBotIdentityAudit({
      botIdentityId: saved.id,
      actorUserId,
      action: existing ? 'UPDATED' : 'REGISTERED',
      metadata: {
        email: saved.email,
        platform: saved.platform,
        authType: saved.authType,
        assignedWorkerId: saved.assignedWorkerId,
        displayName: saved.displayName,
      },
    });
    return this.toPublicDto(saved);
  }

  /**
   * Stores an encrypted Playwright storageState specifically for a dedicated bot account.
   * Never accepts or stores employee passwords or employee OAuth tokens.
   */
  public async saveAuthenticatedSession(
    botIdentityId: string,
    email: string,
    storageState: { cookies?: any[]; origins?: any[] },
    actorUserId: string
  ): Promise<PublicBotIdentity> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) {
      throw new Error(`Bot identity ${botIdentityId} not found.`);
    }
    const validation = validateGoogleStorageState(storageState, existing.platform);
    if (!validation.valid) {
      throw createHttpError(validation.reason || 'Invalid storageState.', 400);
    }

    const cleanEmail = email.trim().toLowerCase();
    const workspaceDomain = cleanEmail.includes('@') ? cleanEmail.split('@')[1] : undefined;
    const encryptedStorageState = encryptBotCredentials(JSON.stringify(storageState));
    const now = new Date().toISOString();

    const updated = await this.db.upsertBotIdentity({
      ...existing,
      email: cleanEmail,
      workspaceDomain,
      profileStorageReference: existing.profileStorageReference || `prof_${existing.id}`,
      maxConcurrentSessions: existing.profileDir
        ? 1
        : Math.max(existing.maxConcurrentSessions ?? 1, getDefaultBotMaxConcurrentSessions()),
      encryptedStorageState,
      authStatus: 'VALID',
      identityStatus: 'READY',
      verificationStatus: 'VERIFIED',
      lastAuthenticatedAt: now,
      lastVerifiedAt: now,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
      credentialKeyVersion: 'v1',
      credentialRevokedAt: undefined,
      updatedAt: now,
    });

    await this.db.recordBotIdentityAudit({
      botIdentityId,
      actorUserId,
      action: 'AUTHENTICATED',
      metadata: { email: cleanEmail, cookieCount: validation.cookies.length },
    });

    return this.toPublicDto(updated);
  }

  /**
   * Verifies that a bot identity's encrypted Google cookies are still active.
   */
  public async verifySession(
    botIdentityId: string,
    actorUserId: string
  ): Promise<{ valid: boolean; status: BotIdentityAuthStatus; identity: PublicBotIdentity }> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) {
      throw new Error(`Bot identity ${botIdentityId} not found.`);
    }

    if (existing.authStatus === 'REVOKED') {
      return {
        valid: false,
        status: existing.authStatus,
        identity: this.toPublicDto(existing),
      };
    }

    if (existing.authType === 'RECALL_LOGIN_GROUP' && existing.providerLoginGroupId) {
      return { valid: true, status: existing.authStatus, identity: this.toPublicDto(existing) };
    }

    if (!existing.encryptedStorageState) {
      return {
        valid: false,
        status: existing.authStatus,
        identity: this.toPublicDto(existing),
      };
    }

    let valid = false;
    try {
      const storageState = JSON.parse(decryptBotCredentials(existing.encryptedStorageState));
      const cookies: any[] = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
      if (existing.platform === 'ZOOM' || existing.platform === 'MS_TEAMS') {
        valid = cookies.length > 0 || Boolean(storageState?.serviceToken);
      } else {
        const googleCookies = cookies.filter((c) => isGoogleDomain(c?.domain));
        const hasSid = googleCookies.some((c) => GOOGLE_AUTH_COOKIE_NAMES.has(String(c?.name)));

        if (hasSid) {
          const cookieStr = googleCookies.map((c) => `${c.name}=${c.value}`).join('; ');
          const res = await fetch('https://accounts.google.com/ManageAccount', {
            headers: {
              Cookie: cookieStr,
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
          });
          if (res.status === 200) {
            valid = true;
          } else if (res.status === 302 || res.status === 303) {
            const loc = res.headers.get('location') || '';
            valid =
              !loc.includes('CookieMismatch') &&
              !loc.includes('ServiceLogin') &&
              !loc.includes('signin') &&
              !loc.includes('accountchooser') &&
              !loc.includes('accounts.google.com');
          }
        }
      }
    } catch {
      valid = false;
    }

    const now = new Date().toISOString();
    const nextStatus: BotIdentityAuthStatus = valid ? 'VALID' : 'EXPIRED';
    const updated = await this.db.upsertBotIdentity({
      ...existing,
      authStatus: nextStatus,
      identityStatus: valid
        ? deriveCanonicalBotStatus({ ...existing, authStatus: 'VALID' })
        : 'REAUTH_REQUIRED',
      verificationStatus: valid ? 'VERIFIED' : 'EXPIRED',
      lastVerifiedAt: valid ? now : existing.lastVerifiedAt,
      lastErrorCode: valid ? undefined : 'SESSION_EXPIRED',
      lastErrorMessage: valid ? undefined : 'Bot session cookies expired or invalidated. Re-authentication required.',
      updatedAt: now,
    });

    await this.db.recordBotIdentityAudit({
      botIdentityId,
      actorUserId,
      action: valid ? 'VERIFIED' : 'EXPIRED',
      metadata: { authStatus: nextStatus },
    });

    return { valid, status: nextStatus, identity: this.toPublicDto(updated) };
  }

  public async markReauthRequired(
    botIdentityId: string,
    code: string,
    message: string,
    actorUserId = 'system'
  ): Promise<PublicBotIdentity | null> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated = await this.db.upsertBotIdentity({
      ...existing,
      authStatus: 'EXPIRED',
      identityStatus: 'REAUTH_REQUIRED',
      verificationStatus: 'EXPIRED',
      lastErrorCode: code,
      lastErrorMessage: message,
      updatedAt: now,
    });
    await this.db.recordBotIdentityAudit({
      botIdentityId,
      actorUserId,
      action: 'REAUTH_REQUIRED',
      metadata: { code, message },
    });
    return this.toPublicDto(updated);
  }

  public async claimLease(
    botIdentityId: string,
    sessionId: string,
    actorUserId = 'scheduler',
    options?: { workerId?: string; ttlSeconds?: number; idempotencyKey?: string }
  ): Promise<boolean> {
    const ok = await this.db.claimBotIdentityLease(botIdentityId, sessionId, options);
    if (ok) {
      await this.db.recordBotIdentityAudit({
        botIdentityId,
        actorUserId,
        action: 'LEASED',
        metadata: { sessionId, workerId: options?.workerId },
      });
    }
    return ok;
  }

  public async releaseLeaseBySession(sessionId: string): Promise<void> {
    const releasedId = await this.db.releaseBotIdentityLeaseBySession(sessionId);
    if (releasedId) {
      await this.db.recordBotIdentityAudit({
        botIdentityId: releasedId,
        actorUserId: 'scheduler',
        action: 'RELEASED',
        metadata: { sessionId },
      });
    }
  }

  /**
   * Decrypts storageState ONLY for a worker holding an active session lease.
   */
  public async getDecryptedStorageStateForDispatch(
    botIdentityId: string,
    sessionId: string
  ): Promise<Record<string, unknown> | null> {
    const record = await this.db.getBotIdentityById(botIdentityId);
    if (!record || record.authStatus !== 'VALID' || !record.encryptedStorageState) {
      return null;
    }
    const effectiveMax = record.profileDir ? 1 : (record.maxConcurrentSessions ?? 1);
    if (effectiveMax <= 1 && record.activeSessionId && record.activeSessionId !== sessionId) {
      throw new Error(`Security violation: bot identity ${botIdentityId} is leased to another session.`);
    }
    return JSON.parse(decryptBotCredentials(record.encryptedStorageState));
  }

  /**
   * Disconnects and clears bot credentials without affecting any employee Calendar OAuth.
   */
  public async revokeIdentity(botIdentityId: string, actorUserId: string): Promise<PublicBotIdentity> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) {
      throw new Error(`Bot identity ${botIdentityId} not found.`);
    }

    const now = new Date().toISOString();
    const updated = await this.db.upsertBotIdentity({
      ...existing,
      encryptedStorageState: undefined,
      authStatus: 'REVOKED',
      identityStatus: 'DISABLED',
      verificationStatus: 'REVOKED',
      activeSessionId: undefined,
      activeSessionCount: 0,
      credentialRevokedAt: now,
      updatedAt: now,
    });

    await this.db.recordBotIdentityAudit({
      botIdentityId,
      actorUserId,
      action: 'REVOKED',
      metadata: { email: existing.email },
    });

    return this.toPublicDto(updated);
  }

  public async getAuditLogs(limit = 50): Promise<BotIdentityAuditLog[]> {
    return this.db.getBotIdentityAuditLogs(limit);
  }
}
