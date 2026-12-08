import crypto from 'node:crypto';
import { GoogleAuthService } from './googleAuthService.js';
import { DatabaseService } from '../database.js';
import { generateSecureToken } from './cryptoService.js';
import { CalendarSyncService } from './calendarSyncService.js';
import { UserProfile } from '../types.js';

export interface SessionTokenPayload {
  userId: string;
  email: string;
  orgId: string;
  role: 'ADMIN' | 'MEMBER';
  exp: number; // Unix timestamp in seconds
}

export class AuthService {
  private static readonly SESSION_COOKIE_NAME = 'ss_session';
  private static readonly SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

  // Cache state tokens for CSRF protection
  private static pendingAuthStates = new Map<string, { createdAt: number }>();

  private static getSessionSecret(): Buffer {
    const rawSecret =
      process.env.SESSION_SECRET ||
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY ||
      process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
    if (!rawSecret) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('SESSION_SECRET or OAUTH_TOKEN_ENCRYPTION_KEY must be set in production.');
      }
      return crypto
        .createHash('sha256')
        .update('sampark-saathi-default-secret-change-in-production-32b')
        .digest();
    }
    return crypto.createHash('sha256').update(rawSecret).digest();
  }

  /**
   * Cryptographically signed, stateless anti-CSRF OAuth state
   * Format: timestamp:nonce:signature (immune to server restarts)
   */
  public static generateSignedState(extraData = ''): string {
    const timestamp = Date.now().toString();
    const nonce = crypto.randomBytes(16).toString('hex');
    const data = extraData ? `${timestamp}:${nonce}:${extraData}` : `${timestamp}:${nonce}`;
    const sig = crypto.createHmac('sha256', this.getSessionSecret()).update(data).digest('hex');
    return `${data}.${sig}`;
  }

  public static verifySignedState(state: string): boolean {
    if (!state || !state.includes('.')) return false;
    const [data, sig] = state.split('.');
    if (!data || !sig) return false;

    const parts = data.split(':');
    const timestamp = parseInt(parts[0], 10);
    // Allow up to 30 minutes for user to complete Google OAuth consent
    if (isNaN(timestamp) || Date.now() - timestamp > 30 * 60 * 1000) {
      return false;
    }

    const expectedSig = crypto.createHmac('sha256', this.getSessionSecret()).update(data).digest('hex');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expectedBuf);
  }

  /**
   * Create an HMAC-SHA256 signed session token
   */
  public static createSessionToken(payload: Omit<SessionTokenPayload, 'exp'>): string {
    const exp = Math.floor(Date.now() / 1000) + this.SESSION_TTL_SECONDS;
    const fullPayload: SessionTokenPayload = { ...payload, exp };
    const encodedPayload = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
    const signature = crypto
      .createHmac('sha256', this.getSessionSecret())
      .update(encodedPayload)
      .digest('base64url');
    return `${encodedPayload}.${signature}`;
  }

  /**
   * Verify and decode session token
   */
  public static verifySessionToken(token: string): SessionTokenPayload | null {
    if (!token || !token.includes('.')) return null;
    const [encodedPayload, signature] = token.split('.');
    if (!encodedPayload || !signature) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.getSessionSecret())
      .update(encodedPayload)
      .digest('base64url');

    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
      return null;
    }

    try {
      const payload: SessionTokenPayload = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8')
      );
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
        return null; // Expired
      }
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * Generate unified Google OAuth URL (Authentication + Calendar Access)
   */
  public static generateLoginUrl(): { url: string; state: string } {
    const state = this.generateSignedState();
    const url = GoogleAuthService.generateAuthUrl(state);
    return { url, state };
  }

  /**
   * Handle Google OAuth Callback, provision user, and link calendar
   */
  public static async handleOAuthCallback(
    code: string,
    state: string,
    db: DatabaseService,
    calendarSyncService?: CalendarSyncService
  ): Promise<{ user: UserProfile; sessionToken: string }> {
    if (!this.verifySignedState(state)) {
      throw new Error('Invalid or expired OAuth state parameter (potential CSRF). Please try signing in again.');
    }

    const { tokens, profile, encryptedRefreshToken } = await GoogleAuthService.exchangeCodeForTokens(code);

    if (!profile.subject || !profile.email) {
      throw new Error('Incomplete user profile returned from Google.');
    }

    const adminEmails = (process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const existingByGoogle = await db.getUserByGoogleId(profile.subject);
    const orgUsersCount = await db.countUsersByOrg('default-org');
    const resolvedRole: 'ADMIN' | 'MEMBER' =
      existingByGoogle?.role ||
      (adminEmails.includes(profile.email.toLowerCase()) || orgUsersCount === 0 ? 'ADMIN' : 'MEMBER');

    // Provision or update user account
    const user = await db.upsertUser({
      id: `usr_${profile.subject}`,
      googleId: profile.subject,
      email: profile.email,
      displayName: profile.name || profile.email.split('@')[0],
      avatarUrl: profile.picture,
      orgId: 'default-org',
      role: resolvedRole,
    });

    // If refresh token provided, securely link/update calendar connection
    if (encryptedRefreshToken) {
      const connectionId = `cal_${profile.subject}`;
      const existingConn = await db.getCalendarConnectionById(connectionId);
      const firstName = (user.displayName || 'Team').trim().split(/\s+/)[0] || 'Team';
      const defaultBotName = `${firstName}'s Assistant`;
      const now = new Date().toISOString();
      const scopeList = typeof tokens.scope === 'string'
        ? tokens.scope.split(' ')
        : existingConn?.grantedScopes || ['openid', 'email', 'profile', 'calendar.events.readonly'];

      await db.upsertCalendarConnection({
        id: connectionId,
        orgId: user.orgId,
        userId: user.id,
        googleSubject: profile.subject,
        googleEmail: profile.email,
        encryptedRefreshToken,
        grantedScopes: scopeList,
        connectionStatus: 'CONNECTED',
        // Explicit consent: default Auto-Join OFF until the employee opts in
        autoJoinEnabled: existingConn ? existingConn.autoJoinEnabled : false,
        autoJoinPreferences: existingConn?.autoJoinPreferences || {
          allowedProviders: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
          excludePersonalKeywords: ['dentist', 'doctor', 'lunch', 'gym', 'private'],
          excludePrivateEvents: true,
          requireManualApproval: false,
          botDisplayName: defaultBotName,
          joinScope: 'ALL',
          audienceScope: 'ALL',
          recurringPolicy: 'ALL_INSTANCES',
        },
        connectedAt: existingConn?.connectedAt || now,
        updatedAt: now,
        createdAt: existingConn?.createdAt || now,
      });

      // Trigger initial background calendar synchronization
      if (calendarSyncService) {
        calendarSyncService.syncConnection(connectionId).catch((err: any) => {
          console.error('[CALENDAR-SYNC] Initial sync error after login:', err?.message);
        });
      }
    }

    const sessionToken = this.createSessionToken({
      userId: user.id,
      email: user.email,
      orgId: user.orgId,
      role: user.role,
    });

    return { user, sessionToken };
  }

  public static getSessionCookieName(): string {
    return this.SESSION_COOKIE_NAME;
  }

  public static parseSessionFromCookie(cookieHeader?: string): SessionTokenPayload | null {
    if (!cookieHeader) return null;
    const match = cookieHeader.match(new RegExp(`(?:^|; )${this.SESSION_COOKIE_NAME}=([^;]*)`));
    if (!match) return null;
    return this.verifySessionToken(decodeURIComponent(match[1]));
  }
}
