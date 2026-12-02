import { Router, Request, Response } from 'express';
import { AuthService } from '../services/authService.js';
import { DatabaseService } from '../database.js';
import { CalendarSyncService } from '../services/calendarSyncService.js';

export function createAuthRouter(db: DatabaseService, calendarSyncService?: CalendarSyncService): Router {
  const router = Router();

  /**
   * Initiate Google Sign-In & Unified Calendar Authorization
   */
  router.get('/google/login', (_req: Request, res: Response) => {
    try {
      const { url } = AuthService.generateLoginUrl();
      if (_req.query.format === 'json' || _req.headers.accept?.includes('application/json')) {
        res.json({ url });
        return;
      }
      res.redirect(url);
    } catch (err: any) {
      console.error('[AUTH] Login URL error:', err);
      res.status(500).json({ error: err.message || 'Failed to generate Google login URL' });
    }
  });

  /**
   * Handle Google OAuth Callback
   */
  router.get('/google/callback', async (req: Request, res: Response) => {
    const code = req.query.code as string;
    const state = req.query.state as string;
    const error = req.query.error as string;
    const clientBaseUrl = (process.env.CLIENT_URL || '').replace(/\/+$/, '');

    if (error) {
      console.warn('[AUTH] Google OAuth error from provider:', error);
      res.redirect(`${clientBaseUrl}/?auth_error=${encodeURIComponent(error)}`);
      return;
    }

    if (!code || !state) {
      res.status(400).send('Missing code or state parameter');
      return;
    }

    try {
      const { user, sessionToken } = await AuthService.handleOAuthCallback(code, state, db, calendarSyncService);

      const isProduction = process.env.NODE_ENV === 'production';
      res.cookie(AuthService.getSessionCookieName(), sessionToken, {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
        path: '/',
      });

      console.log(`[AUTH] Successfully authenticated user: ${user.email} (${user.id})`);
      res.redirect(`${clientBaseUrl}/`);
    } catch (err: any) {
      console.error('[AUTH] Callback processing failed:', err);
      res.redirect(`${clientBaseUrl}/?auth_error=${encodeURIComponent(err.message || 'Authentication failed')}`);
    }
  });

  /**
   * Get Current Authenticated User Session
   */
  router.get('/me', async (req: Request, res: Response) => {
    const session = AuthService.parseSessionFromCookie(req.headers.cookie);
    if (!session) {
      res.status(401).json({ authenticated: false, message: 'Not logged in' });
      return;
    }

    const user = await db.getUserById(session.userId);
    if (!user) {
      res.status(401).json({ authenticated: false, message: 'User not found' });
      return;
    }

    const calConn = await db.getCalendarConnection(user.orgId, user.id);

    res.json({
      authenticated: true,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        role: user.role,
        orgId: user.orgId,
      },
      calendarConnected: !!calConn && calConn.connectionStatus !== 'DISCONNECTED',
    });
  });

  /**
   * Role Selection (Employee vs Org Admin during onboarding when permitted)
   */
  router.post('/role', async (req: Request, res: Response) => {
    const session = AuthService.parseSessionFromCookie(req.headers.cookie);
    if (!session) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const requested = req.body?.role === 'ADMIN' ? 'ADMIN' : req.body?.role === 'MEMBER' ? 'MEMBER' : null;
    if (!requested) {
      res.status(400).json({ error: 'role must be ADMIN or MEMBER' });
      return;
    }
    const user = await db.getUserById(session.userId);
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const orgCount = await db.countUsersByOrg(user.orgId);
    const allowSelfPromote = process.env.ALLOW_SELF_ROLE_SWITCH === 'true' || orgCount <= 1 || user.role === 'ADMIN';
    if (requested === 'ADMIN' && !allowSelfPromote) {
      res.status(403).json({ error: 'Only an organization admin can grant ADMIN role.' });
      return;
    }
    const updated = await db.updateUserRole(user.id, requested);
    if (!updated) {
      res.status(500).json({ error: 'Failed to update role' });
      return;
    }
    const newToken = AuthService.createSessionToken({
      userId: updated.id,
      email: updated.email,
      orgId: updated.orgId,
      role: updated.role,
    });
    res.cookie(AuthService.getSessionCookieName(), newToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });
    res.json({ success: true, user: updated });
  });

  /**
   * Log Out
   */
  router.post('/logout', (_req: Request, res: Response) => {
    res.clearCookie(AuthService.getSessionCookieName(), { path: '/' });
    res.json({ success: true, message: 'Logged out successfully' });
  });

  return router;
}
