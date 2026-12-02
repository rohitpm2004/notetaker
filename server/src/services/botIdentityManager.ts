import { DatabaseService } from '../database.js';
import { decryptToken, encryptToken } from './cryptoService.js';
import {
  BotAuthType,
  BotIdentityAuditLog,
  BotIdentityAuthStatus,
  BotIdentityRecord,
  MeetingProvider,
  PublicBotIdentity,
} from '../types.js';

export class BotIdentityManager {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Seed initial two dedicated assistant slots mapped 1:1 to worker-1 and worker-2
   * without touching employee OAuth records or copying employee cookies.
   */
  public async seedDefaultBotIdentities(): Promise<void> {
    const existing = await this.db.getBotIdentities();
    if (existing.length > 0) return;

    const rawUrls = process.env.MEETING_BOT_URLS || process.env.MEETING_BOT_URL || 'http://localhost:3001';
    const workerCount = Math.max(2, rawUrls.split(',').filter((u) => u.trim()).length);
    const now = new Date().toISOString();

    for (let i = 1; i <= workerCount; i++) {
      const workerId = `worker-${i}`;
      const record: BotIdentityRecord = {
        id: `bot_assistant_${i}`,
        displayName: `Sampark Saathi Assistant ${i}`,
        platform: 'GOOGLE_MEET',
        assignedWorkerId: workerId,
        authStatus: 'UNCONFIGURED',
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
    const { encryptedStorageState, ...safe } = record;
    return {
      ...safe,
      hasCredentials: Boolean(encryptedStorageState && encryptedStorageState.length > 0),
    };
  }

  public async listPublicIdentities(): Promise<PublicBotIdentity[]> {
    const list = await this.db.getBotIdentities();
    return list.map((b) => this.toPublicDto(b));
  }

  public async registerOrUpdateIdentity(
    input: {
      id?: string;
      displayName: string;
      email?: string;
      platform?: MeetingProvider;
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
      authType,
      providerLoginId: input.providerLoginId ?? existing?.providerLoginId,
      providerLoginGroupId: input.providerLoginGroupId ?? existing?.providerLoginGroupId,
      profileDir: resolvedProfileDir,
      maxConcurrentSessions: resolvedProfileDir
        ? 1
        : (input.maxConcurrentSessions ?? existing?.maxConcurrentSessions ?? 1),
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
    if (!Array.isArray(storageState?.cookies) || storageState.cookies.length === 0) {
      throw new Error('Captured browser storageState has no cookies.');
    }

    const cleanEmail = email.trim().toLowerCase();
    const workspaceDomain = cleanEmail.includes('@') ? cleanEmail.split('@')[1] : undefined;
    const encryptedStorageState = encryptToken(JSON.stringify(storageState));
    const now = new Date().toISOString();

    const updated = await this.db.upsertBotIdentity({
      ...existing,
      email: cleanEmail,
      workspaceDomain,
      encryptedStorageState,
      authStatus: 'VALID',
      lastVerifiedAt: now,
      updatedAt: now,
    });

    await this.db.recordBotIdentityAudit({
      botIdentityId,
      actorUserId,
      action: 'AUTHENTICATED',
      metadata: { email: cleanEmail, cookieCount: storageState.cookies.length },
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
      const storageState = JSON.parse(decryptToken(existing.encryptedStorageState));
      const cookies: any[] = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
      if (existing.platform === 'ZOOM' || existing.platform === 'MS_TEAMS') {
        valid = cookies.length > 0 || Boolean(storageState?.serviceToken);
      } else {
        const hasSid = cookies.some((c) => c.name === 'SID' || c.name === 'SSID' || c.name === '__Secure-3PSID');

        if (hasSid) {
          const cookieStr = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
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
      lastVerifiedAt: valid ? now : existing.lastVerifiedAt,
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

  public async claimLease(botIdentityId: string, sessionId: string, actorUserId = 'scheduler'): Promise<boolean> {
    const ok = await this.db.claimBotIdentityLease(botIdentityId, sessionId);
    if (ok) {
      await this.db.recordBotIdentityAudit({
        botIdentityId,
        actorUserId,
        action: 'LEASED',
        metadata: { sessionId },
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
    return JSON.parse(decryptToken(record.encryptedStorageState));
  }

  /**
   * Disconnects and clears bot credentials without affecting any employee Calendar OAuth.
   */
  public async revokeIdentity(botIdentityId: string, actorUserId: string): Promise<PublicBotIdentity> {
    const existing = await this.db.getBotIdentityById(botIdentityId);
    if (!existing) {
      throw new Error(`Bot identity ${botIdentityId} not found.`);
    }

    const updated = await this.db.upsertBotIdentity({
      ...existing,
      encryptedStorageState: undefined,
      authStatus: 'REVOKED',
      activeSessionId: undefined,
      updatedAt: new Date().toISOString(),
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
