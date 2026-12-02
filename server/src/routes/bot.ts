import { Router, Request, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { requireUserAuth, requireAdminRole } from '../services/security.js';
import { BotIdentityManager } from '../services/botIdentityManager.js';

const getRootDir = () => (process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd());

export function createBotRouter(botIdentityManager?: BotIdentityManager): Router {
  const router = Router();

  const ensureManager = (res: Response): BotIdentityManager | null => {
    if (!botIdentityManager) {
      res.status(503).json({ error: 'BotIdentityManager not initialized' });
      return null;
    }
    return botIdentityManager;
  };

  /**
   * GET /api/bot/identities
   * Lists sanitized bot identities (never returns raw encrypted/decrypted cookies) and audit logs.
   */
  router.get('/identities', requireUserAuth, requireAdminRole, async (_req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    try {
      const [identities, auditLogs] = await Promise.all([
        mgr.listPublicIdentities(),
        mgr.getAuditLogs(30),
      ]);
      res.json({ identities, auditLogs });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/bot/identities
   * Register or update a dedicated bot identity (Admin only).
   */
  router.post('/identities', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const {
      id,
      displayName,
      email,
      platform,
      authType,
      providerLoginId,
      providerLoginGroupId,
      profileDir,
      maxConcurrentSessions,
      assignedWorkerId,
      isEnabled,
    } = req.body || {};
    if (!displayName || typeof displayName !== 'string') {
      res.status(400).json({ error: 'displayName is required' });
      return;
    }
    try {
      const saved = await mgr.registerOrUpdateIdentity(
        {
          id,
          displayName,
          email,
          platform,
          authType,
          providerLoginId,
          providerLoginGroupId,
          profileDir,
          maxConcurrentSessions,
          assignedWorkerId,
          isEnabled,
        },
        req.auth?.userId || 'admin'
      );
      res.json({ success: true, identity: saved });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  /**
   * POST /api/bot/identities/:id/connect
   * Captures a dedicated bot Google session via isolated Playwright sign-in (or provided storageState JSON)
   * and encrypts it into PostgreSQL without storing passwords or touching employee cookies.
   */
  router.post('/identities/:id/connect', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const identityId = String(req.params.id);
    const targetEmail = String(req.body?.email || '').trim().toLowerCase();
    const actorUserId = req.auth?.userId || 'admin';

    if (!targetEmail || !targetEmail.includes('@')) {
      res.status(400).json({ error: 'Valid dedicated bot Google email is required' });
      return;
    }

    // Direct JSON storageState import (for programmatic/headless setup)
    if (req.body?.storageState && Array.isArray(req.body.storageState?.cookies)) {
      try {
        const updated = await mgr.saveAuthenticatedSession(identityId, targetEmail, req.body.storageState, actorUserId);
        res.json({ success: true, message: `Authenticated bot ${targetEmail}`, identity: updated });
      } catch (err: any) {
        res.status(400).json({ error: err.message });
      }
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      res.status(400).json({
        error: 'Headless cloud containers cannot open GUI login in production. Import storageState JSON or configure profileDir instead.',
      });
      return;
    }

    const tempAuthPath = path.join(os.tmpdir(), `ss_bot_auth_${identityId}_${Date.now()}.json`);
    const rootDir = getRootDir();
    let stderrOutput = '';
    const child = spawn('node', ['save_google_session.js', targetEmail, tempAuthPath], {
      cwd: rootDir,
      stdio: 'pipe',
    });

    child.stderr?.on('data', (chunk) => {
      stderrOutput += chunk.toString();
    });

    child.on('exit', async (code) => {
      try {
        if (code === 0 && fs.existsSync(tempAuthPath)) {
          const storageState = JSON.parse(fs.readFileSync(tempAuthPath, 'utf8'));
          const updated = await mgr.saveAuthenticatedSession(identityId, targetEmail, storageState, actorUserId);
          res.json({ success: true, message: `Authenticated dedicated bot ${targetEmail}`, identity: updated });
        } else {
          res.status(500).json({
            error: stderrOutput.includes('Timed out')
              ? 'Google sign-in timed out.'
              : 'Google sign-in was cancelled or closed before completing login.',
          });
        }
      } catch (err: any) {
        res.status(500).json({ error: err.message || 'Failed to save encrypted bot session' });
      } finally {
        if (fs.existsSync(tempAuthPath)) {
          fs.unlinkSync(tempAuthPath);
        }
      }
    });

    child.on('error', (err) => res.status(500).json({ error: err.message }));
  });

  /**
   * POST /api/bot/identities/:id/verify
   */
  router.post('/identities/:id/verify', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    try {
      const result = await mgr.verifySession(String(req.params.id), req.auth?.userId || 'user');
      res.status(result.valid ? 200 : 400).json({
        success: result.valid,
        verified: result.valid,
        status: result.status,
        identity: result.identity,
        message: result.valid
          ? `Bot session active for ${result.identity.email}`
          : 'Bot Google session expired or unconfigured. Authenticate a dedicated bot account.',
      });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  /**
   * POST /api/bot/identities/:id/revoke
   */
  router.post('/identities/:id/revoke', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    try {
      const identity = await mgr.revokeIdentity(String(req.params.id), req.auth?.userId || 'admin');
      res.json({ success: true, message: 'Bot credentials revoked.', identity });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  /**
   * Legacy compatibility endpoints — routed strictly to the primary BotIdentity record (NEVER employee OAuth).
   */
  router.get('/google-account', requireUserAuth, requireAdminRole, async (_req: Request, res: Response) => {
    const list = botIdentityManager ? await botIdentityManager.listPublicIdentities() : [];
    const primary = list[0];
    res.json({
      email: primary?.email || '',
      verified: primary?.authStatus === 'VALID',
      lastVerified: primary?.lastVerifiedAt || null,
      identityId: primary?.id || null,
    });
  });

  router.post('/google-account/login', requireUserAuth, requireAdminRole, async (_req: Request, res: Response) => {
    if (process.env.NODE_ENV === 'production') {
      res.status(400).json({
        error: 'Headless cloud containers cannot open GUI login in production. Import storageState JSON or configure profileDir via /api/bot/identities/:id/connect.',
      });
      return;
    }
    res.status(400).json({
      error: 'Legacy /google-account/login is deprecated. Use POST /api/bot/identities/:id/connect.',
    });
  });

  router.post('/google-account/verify', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const list = await mgr.listPublicIdentities();
    const target =
      list.find((b) => req.body?.email && b.email?.toLowerCase() === String(req.body.email).trim().toLowerCase()) ||
      list[0];
    if (!target) {
      res.status(404).json({ verified: false, message: 'No bot identity configured.' });
      return;
    }
    const result = await mgr.verifySession(target.id, req.auth?.userId || 'user');
    res.status(result.valid ? 200 : 400).json({
      success: result.valid,
      verified: result.valid,
      email: result.identity.email,
      lastVerified: result.identity.lastVerifiedAt,
      message: result.valid ? `Bot session active for ${result.identity.email}` : 'Bot session expired or unconfigured.',
    });
  });

  return router;
}
