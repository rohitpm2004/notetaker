import crypto from 'node:crypto';
import path from 'node:path';
import { Request, Response, NextFunction } from 'express';
import { AuthService } from './authService.js';
import { DatabaseService } from '../database.js';

export interface AuthContext {
  userId: string;
  orgId: string;
  role: 'ADMIN' | 'MEMBER';
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

function tryAuthenticateUser(req: Request): { auth?: AuthContext; error?: string } {
  // 1. Session Cookie authentication (primary for browser users)
  const session = AuthService.parseSessionFromCookie(req.headers.cookie);
  if (session) {
    return {
      auth: {
        userId: session.userId,
        orgId: session.orgId,
        role: session.role,
      },
    };
  }

  // 2. Bearer Token / API Key authentication (for server-to-server or test runners)
  const configuredToken = process.env.API_AUTH_TOKEN;
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  const apiKey = (req.headers['x-api-key'] as string | undefined)?.trim();
  const presented = bearer || apiKey;

  if (process.env.NODE_ENV === 'production') {
    if (configuredToken && configuredToken.length > 0 && presented && timingSafeEqualString(presented, configuredToken)) {
      return {
        auth: {
          userId: 'service-api',
          orgId: 'default-org',
          role: 'ADMIN',
        },
      };
    }
    return { error: 'Unauthorized: valid session or API token required.' };
  }

  if (configuredToken && configuredToken.length > 0) {
    if (!presented || !timingSafeEqualString(presented, configuredToken)) {
      return { error: 'Unauthorized: valid API token required.' };
    }
  }

  const roleHeader = String(req.headers['x-user-role'] || 'ADMIN').toUpperCase();
  return {
    auth: {
      userId: String(req.headers['x-user-id'] || 'local-user'),
      orgId: String(req.headers['x-org-id'] || 'default-org'),
      role: roleHeader === 'MEMBER' ? 'MEMBER' : 'ADMIN',
    },
  };
}

/**
 * Authenticates user-facing API requests.
 * In production, requires either a valid `ss_session` cookie or valid `API_AUTH_TOKEN`.
 * In non-production without `API_AUTH_TOKEN`, attaches dev context honoring `x-org-id` / `x-user-id` / `x-user-role`.
 */
export function requireUserAuth(req: Request, res: Response, next: NextFunction): void {
  const result = tryAuthenticateUser(req);
  if (!result.auth) {
    res.status(401).json({ error: result.error || 'Unauthorized: valid API token required.' });
    return;
  }
  req.auth = result.auth;
  next();
}

export function requireAdminRole(req: Request, res: Response, next: NextFunction): void {
  if (!req.auth || req.auth.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: ADMIN role required for this operation.' });
    return;
  }
  next();
}

export function signWebhookPayload(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function verifyBotCredentials(req: Request): { valid: boolean; error?: string } {
  const secret = process.env.BOT_WEBHOOK_SECRET;
  const serviceKey = process.env.BOT_SERVICE_KEY;
  const hasConfiguredSecret = Boolean((secret && secret.length > 0) || (serviceKey && serviceKey.length > 0));

  if (!hasConfiguredSecret) {
    if (process.env.NODE_ENV === 'production') {
      return { valid: false, error: 'Unauthorized: bot webhook credentials are not configured.' };
    }
    return { valid: true };
  }

  const sig = String(req.headers['x-webhook-signature'] || '').trim();
  const presentedKey = String(req.headers['x-sa-api-key'] || '').trim();

  let sigValid = false;
  if (secret && sig) {
    const rawBody = typeof (req as any).rawBody === 'string'
      ? (req as any).rawBody
      : JSON.stringify(req.body ?? {});
    const expected = signWebhookPayload(rawBody, secret);
    sigValid = timingSafeEqualString(sig, expected);
    if (!sigValid) {
      return { valid: false, error: 'Invalid webhook HMAC signature.' };
    }
  }

  let keyValid = false;
  if (serviceKey && presentedKey) {
    keyValid = timingSafeEqualString(presentedKey, serviceKey);
    if (!keyValid) {
      return { valid: false, error: 'Unauthorized bot webhook request.' };
    }
  }

  if (sigValid || keyValid) {
    return { valid: true };
  }

  return {
    valid: false,
    error: secret && !serviceKey ? 'Invalid webhook HMAC signature.' : 'Unauthorized bot webhook request.',
  };
}

export function verifyWebhookSignature(req: Request, res: Response, next: NextFunction): void {
  const check = verifyBotCredentials(req);
  if (!check.valid) {
    res.status(401).json({ error: check.error || 'Unauthorized bot webhook request.' });
    return;
  }
  next();
}

/**
 * Allows either authenticated user requests (`ss_session` / `API_AUTH_TOKEN` / non-prod dev)
 * OR valid bot service credentials (`BOT_SERVICE_KEY` / `BOT_WEBHOOK_SECRET`).
 */
export function requireUserOrBotAuth(req: Request, res: Response, next: NextFunction): void {
  const hasBotHeader = Boolean(req.headers['x-sa-api-key'] || req.headers['x-webhook-signature']);
  if (hasBotHeader) {
    const botCheck = verifyBotCredentials(req);
    if (botCheck.valid) {
      req.auth = req.auth || { userId: 'bot-service', orgId: 'default-org', role: 'ADMIN' };
      next();
      return;
    }
    res.status(401).json({ error: botCheck.error || 'Unauthorized bot request.' });
    return;
  }

  const userResult = tryAuthenticateUser(req);
  if (userResult.auth) {
    req.auth = userResult.auth;
    next();
    return;
  }

  res.status(401).json({ error: userResult.error || 'Unauthorized: authentication required.' });
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function redactSensitiveHeaders(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  for (const key of Object.keys(copy)) {
    if (/authorization|cookie|token|secret|password|api[-_]?key/i.test(key)) {
      copy[key] = '[REDACTED]';
    }
  }
  return copy;
}

const RECORDING_MEDIA_ID_RE = /^([a-zA-Z0-9_-]+?)(?:_audio|_captions)?\.(?:webm|mp3|wav|m4a|ogg|mp4|txt)$/i;

/**
 * Fail-closed org ownership middleware guarding static media routes (`/api/media/recordings`, `/api/media/uploads`).
 */
export function createMediaOrgGuard(db: DatabaseService, kind: 'recordings' | 'uploads') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.auth) {
      res.status(401).json({ error: 'Unauthorized: valid API token required.' });
      return;
    }

    const filename = path.basename(req.path || '');
    if (!filename || filename === '.' || filename === '..') {
      res.status(404).json({ error: 'Media not found' });
      return;
    }

    let meetingId: string | undefined;
    if (kind === 'recordings') {
      const match = filename.match(RECORDING_MEDIA_ID_RE);
      if (!match) {
        res.status(404).json({ error: 'Media not found' });
        return;
      }
      meetingId = match[1];
    } else {
      const expectedUrl = `/api/media/uploads/${filename}`;
      meetingId = await db.findMeetingIdByMediaUrl(expectedUrl);
      if (!meetingId) {
        const prefixMatch = filename.match(/^((?:meet|sim)_[a-zA-Z0-9_-]+?)\.(?:webm|mp3|wav|m4a|ogg|mp4)$/i);
        meetingId = prefixMatch?.[1];
      }
      if (!meetingId) {
        res.status(404).json({ error: 'Media not found' });
        return;
      }
    }

    const session = await db.getSessionById(meetingId);
    if (session) {
      const ownedSession = await db.getSessionById(meetingId, req.auth.orgId);
      if (!ownedSession) {
        res.status(404).json({ error: 'Media not found' });
        return;
      }
      next();
      return;
    }

    const legacyMeeting = await db.getMeetingById(meetingId);
    if (legacyMeeting && req.auth.orgId === 'default-org') {
      next();
      return;
    }

    res.status(404).json({ error: 'Media not found' });
  };
}
