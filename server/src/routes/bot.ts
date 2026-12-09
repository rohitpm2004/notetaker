import { Router, Request, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { requireUserAuth, requireAdminRole } from '../services/security.js';
import { BotIdentityManager } from '../services/botIdentityManager.js';
import { WorkerOrchestrator } from '../services/workerOrchestrator.js';
import { deriveCanonicalBotStatus } from '../types.js';

const getRootDir = () => (process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd());

export function createBotRouter(
  botIdentityManager?: BotIdentityManager,
  workerOrchestrator?: WorkerOrchestrator
): Router {
  const router = Router();
  const activeLoginSpawns = new Set<string>();
  const remoteLoginSessions = new Map<
    string,
    {
      loginId: string;
      workerId: string;
      endpointUrl: string;
      authMeetingId: string;
      botIdentityId: string;
      email: string;
      userId: string;
      cleanupTimer: NodeJS.Timeout;
    }
  >();

  const botServiceHeaders = () => ({
    'Content-Type': 'application/json',
    ...(process.env.BOT_SERVICE_KEY ? { 'x-sa-api-key': process.env.BOT_SERVICE_KEY } : {}),
  });

  const releaseRemoteLoginSession = async (loginId: string, notifyWorker = true): Promise<void> => {
    const sess = remoteLoginSessions.get(loginId);
    if (!sess) return;
    remoteLoginSessions.delete(loginId);
    clearTimeout(sess.cleanupTimer);
    if (notifyWorker) {
      await fetch(`${sess.endpointUrl}/auth-session/${encodeURIComponent(loginId)}/stop`, {
        method: 'POST',
        headers: botServiceHeaders(),
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
    if (workerOrchestrator) {
      await workerOrchestrator.releaseWorkerSlot(sess.workerId, sess.authMeetingId, 'COMPLETED').catch(() => {});
    }
  };

  const ensureManager = (res: Response): BotIdentityManager | null => {
    if (!botIdentityManager) {
      res.status(503).json({ error: 'BotIdentityManager not initialized' });
      return null;
    }
    return botIdentityManager;
  };

  const sendTypedError = (res: Response, err: any, fallbackStatus = 400): void => {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : fallbackStatus;
    res.status(status).json({ error: err?.message || 'Request failed' });
  };

  const handleBotSessionConnect = async (
    mgr: BotIdentityManager,
    identityId: string,
    targetEmail: string,
    storageState: any,
    actorUserId: string,
    res: Response
  ): Promise<void> => {
    if (!targetEmail || !targetEmail.includes('@')) {
      res.status(400).json({ error: 'Valid Google email is required' });
      return;
    }

    // Direct JSON storageState import (works in any environment including headless cloud/AWS)
    if (storageState && Array.isArray(storageState?.cookies)) {
      try {
        const updated = await mgr.saveAuthenticatedSession(identityId, targetEmail, storageState, actorUserId);
        res.json({ success: true, message: `Authenticated bot ${targetEmail}`, identity: updated });
      } catch (err: any) {
        sendTypedError(res, err, 400);
      }
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      res.status(400).json({
        error: 'Headless cloud containers cannot open GUI login in production. Import storageState JSON instead.',
      });
      return;
    }

    if (activeLoginSpawns.has(identityId)) {
      res.status(409).json({ error: 'Google login window is already open for this bot identity.' });
      return;
    }

    activeLoginSpawns.add(identityId);
    const tempAuthPath = path.join(os.tmpdir(), `ss_bot_auth_${identityId}_${Date.now()}.json`);
    const rootDir = getRootDir();
    let stderrOutput = '';
    let settled = false;
    const child = spawn('node', ['save_google_session.js', targetEmail, tempAuthPath], {
      cwd: rootDir,
      stdio: 'pipe',
    });

    const cleanup = () => {
      activeLoginSpawns.delete(identityId);
      if (fs.existsSync(tempAuthPath)) {
        try {
          fs.unlinkSync(tempAuthPath);
        } catch {}
      }
    };

    child.stderr?.on('data', (chunk) => {
      stderrOutput += chunk.toString();
    });

    child.on('exit', async (code) => {
      if (settled) return;
      settled = true;
      try {
        if (code === 0 && fs.existsSync(tempAuthPath)) {
          const parsedState = JSON.parse(fs.readFileSync(tempAuthPath, 'utf8'));
          const updated = await mgr.saveAuthenticatedSession(identityId, targetEmail, parsedState, actorUserId);
          res.json({ success: true, message: `Authenticated bot ${targetEmail}`, identity: updated });
        } else {
          res.status(500).json({
            error: stderrOutput.includes('Timed out')
              ? 'Google sign-in timed out.'
              : 'Google sign-in was cancelled or closed before completing login.',
          });
        }
      } catch (err: any) {
        sendTypedError(res, err, 500);
      } finally {
        cleanup();
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      res.status(500).json({ error: err.message });
    });
  };

  /**
   * GET /api/bot/my-bots
   * Multi-account personal bot pool for the signed-in user (strictly isolated to req.auth.userId + orgId).
   */
  router.get('/my-bots', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    try {
      const [identities, capacity, allLogs] = await Promise.all([
        mgr.listUserIdentities(userId, orgId),
        mgr.computePoolCapacitySummary(userId, orgId),
        mgr.getAuditLogs(100),
      ]);
      const ownedIds = new Set(identities.map((b) => b.id));
      const auditLogs = allLogs.filter((l) => ownedIds.has(l.botIdentityId) || l.actorUserId === userId).slice(0, 30);
      res.json({ identities, capacity, auditLogs });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/bot/my-bots
   * Registers or updates a user-owned bot identity (enforces duplicate email check & MAX_BOTS_PER_USER).
   */
  router.post('/my-bots', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }

    const { id, displayName, email, platform, priority, isEnabled, avatarUrl } = req.body || {};
    if (!displayName || typeof displayName !== 'string' || !displayName.trim()) {
      res.status(400).json({ error: 'displayName is required' });
      return;
    }

    try {
      const identity = await mgr.registerUserBotAccount({
        id: typeof id === 'string' ? id : undefined,
        ownerUserId: userId,
        organizationId: orgId,
        displayName,
        email: typeof email === 'string' ? email : undefined,
        platform,
        priority: typeof priority === 'number' ? priority : undefined,
        isEnabled: typeof isEnabled === 'boolean' ? isEnabled : undefined,
        avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : undefined,
      });
      res.status(id ? 200 : 201).json({ success: true, identity });
    } catch (err: any) {
      sendTypedError(res, err, 400);
    }
  });

  /**
   * POST /api/bot/my-bots/:id/connect
   */
  router.post('/my-bots/:id/connect', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    const botId = String(req.params.id);
    try {
      const owned = await mgr.assertOwnedByUser(botId, userId, orgId);
      const targetEmail = String(req.body?.email || owned.email || '').trim().toLowerCase();
      await handleBotSessionConnect(mgr, owned.id, targetEmail, req.body?.storageState, userId, res);
    } catch (err: any) {
      sendTypedError(res, err, 403);
    }
  });

  /**
   * POST /api/bot/my-bots/:id/verify
   */
  router.post('/my-bots/:id/verify', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    const botId = String(req.params.id);
    try {
      await mgr.assertOwnedByUser(botId, userId, orgId);
      const result = await mgr.verifySession(botId, userId);
      res.status(result.valid ? 200 : 400).json({
        success: result.valid,
        verified: result.valid,
        status: result.status,
        canonicalStatus: deriveCanonicalBotStatus(result.identity),
        identity: result.identity,
        message: result.valid
          ? `Bot session active for ${result.identity.email}`
          : 'Bot Google session expired or unconfigured. Reauthenticate this account.',
      });
    } catch (err: any) {
      sendTypedError(res, err, 403);
    }
  });

  /**
   * PATCH /api/bot/my-bots/:id
   */
  router.patch('/my-bots/:id', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    const botId = String(req.params.id);
    try {
      await mgr.assertOwnedByUser(botId, userId, orgId);
      const updated = await mgr.updateUserBotAccount(botId, userId, {
        displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : undefined,
        isEnabled: typeof req.body?.isEnabled === 'boolean' ? req.body.isEnabled : undefined,
        priority: typeof req.body?.priority === 'number' ? req.body.priority : undefined,
      });
      res.json({ success: true, identity: updated });
    } catch (err: any) {
      sendTypedError(res, err, 403);
    }
  });

  /**
   * DELETE /api/bot/my-bots/:id
   * Removes user-owned bot safely (blocks with 409 if BUSY in an active call).
   */
  router.delete('/my-bots/:id', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    try {
      await mgr.removeBotIdentity(String(req.params.id), userId, false, orgId);
      res.json({ success: true, message: 'Bot identity removed.' });
    } catch (err: any) {
      sendTypedError(res, err, 403);
    }
  });

  /**
   * GET /api/bot/identities (Admin fleet view — scoped by req.auth.orgId, never exposes secrets or paths)
   */
  router.get('/identities', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const orgId = req.auth?.orgId || 'default-org';
    try {
      const [identities, auditLogs] = await Promise.all([
        mgr.listOrgIdentities(orgId),
        mgr.getAuditLogs(50),
      ]);
      const orgIds = new Set(identities.map((i) => i.id));
      res.json({
        identities,
        auditLogs: auditLogs.filter((l) => orgIds.has(l.botIdentityId) || l.actorUserId === 'system'),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/bot/identities
   * Register or update a dedicated org pool bot identity (Admin only).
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
          organizationId: req.auth?.orgId || 'default-org',
          authType,
          providerLoginId,
          providerLoginGroupId,
          profileDir: typeof profileDir === 'string' && process.env.ALLOW_LEGACY_PROFILE_DIR === 'true' ? profileDir : undefined,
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
   * Legacy single backup endpoints (kept backwards compatible with existing callers/tests)
   */
  router.get('/my-backup', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    try {
      const identity = await mgr.getUserBackupIdentity(userId);
      res.json({ identity });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/my-backup/connect', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    const targetEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!targetEmail || !targetEmail.includes('@')) {
      res.status(400).json({ error: 'Valid secondary Google email is required' });
      return;
    }
    try {
      const backupIdentity = await mgr.ensureUserBackupIdentity(userId, targetEmail);
      await handleBotSessionConnect(mgr, backupIdentity.id, targetEmail, req.body?.storageState, userId, res);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/my-backup/revoke', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const userId = req.auth?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }
    try {
      const existing = await mgr.getUserBackupIdentity(userId);
      if (!existing) {
        res.status(404).json({ error: 'No personal backup bot configured.' });
        return;
      }
      const identity = await mgr.revokeIdentity(existing.id, userId);
      res.json({ success: true, message: 'Personal backup bot credentials revoked.', identity });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/identities/:id/connect', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const identityId = String(req.params.id);
    const list = await mgr.listOrgIdentities(req.auth?.orgId || 'default-org');
    if (!list.some((b) => b.id === identityId)) {
      res.status(404).json({ error: 'Bot identity not found in organization' });
      return;
    }
    const targetEmail = String(req.body?.email || '').trim().toLowerCase();
    const actorUserId = req.auth?.userId || 'admin';
    await handleBotSessionConnect(mgr, identityId, targetEmail, req.body?.storageState, actorUserId, res);
  });

  router.post('/identities/:id/verify', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const identityId = String(req.params.id);
    const list = await mgr.listOrgIdentities(req.auth?.orgId || 'default-org');
    if (!list.some((b) => b.id === identityId)) {
      res.status(404).json({ error: 'Bot identity not found in organization' });
      return;
    }
    try {
      const result = await mgr.verifySession(identityId, req.auth?.userId || 'user');
      res.status(result.valid ? 200 : 400).json({
        success: result.valid,
        verified: result.valid,
        status: result.status,
        canonicalStatus: deriveCanonicalBotStatus(result.identity),
        identity: result.identity,
        message: result.valid
          ? `Bot session active for ${result.identity.email}`
          : 'Bot Google session expired or unconfigured. Authenticate a dedicated bot account.',
      });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  router.post('/identities/:id/revoke', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const identityId = String(req.params.id);
    const list = await mgr.listOrgIdentities(req.auth?.orgId || 'default-org');
    if (!list.some((b) => b.id === identityId)) {
      res.status(404).json({ error: 'Bot identity not found in organization' });
      return;
    }
    try {
      const identity = await mgr.revokeIdentity(identityId, req.auth?.userId || 'admin');
      res.json({ success: true, message: 'Bot credentials revoked.', identity });
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  router.delete('/identities/:id', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    try {
      await mgr.removeBotIdentity(
        String(req.params.id),
        req.auth?.userId || 'admin',
        true,
        req.auth?.orgId || 'default-org'
      );
      res.json({ success: true, message: 'Org bot identity removed.' });
    } catch (err: any) {
      sendTypedError(res, err, 404);
    }
  });

  /**
   * Legacy compatibility endpoints — routed strictly to org BotIdentity record (NEVER employee OAuth).
   */
  router.get('/google-account', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const list = botIdentityManager
      ? await botIdentityManager.listOrgIdentities(req.auth?.orgId || 'default-org')
      : [];
    const primary = list.find((b) => !b.ownerUserId) || list[0];
    res.json({
      email: primary?.email || '',
      verified: primary?.authStatus === 'VALID',
      lastVerified: primary?.lastVerifiedAt || null,
      identityId: primary?.id || null,
    });
  });

  router.post('/google-account/login', requireUserAuth, requireAdminRole, async (_req: Request, res: Response) => {
    res.status(400).json({
      error: 'Legacy /google-account/login is deprecated. Use POST /api/bot/my-bots/:id/connect or /api/bot/identities/:id/connect.',
    });
  });

  router.post('/google-account/verify', requireUserAuth, requireAdminRole, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const list = await mgr.listOrgIdentities(req.auth?.orgId || 'default-org');
    const target =
      list.find((b) => req.body?.email && b.email?.toLowerCase() === String(req.body.email).trim().toLowerCase()) ||
      list.find((b) => !b.ownerUserId) ||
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

  router.post('/remote-login/start', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    if (!workerOrchestrator) {
      res.status(503).json({ error: 'WorkerOrchestrator not initialized' });
      return;
    }
    const userId = req.auth?.userId;
    const orgId = req.auth?.orgId || 'default-org';
    const isAdmin = req.auth?.role === 'ADMIN';
    if (!userId) {
      res.status(401).json({ error: 'Authenticated user required' });
      return;
    }

    const botIdentityId = typeof req.body?.botIdentityId === 'string' ? req.body.botIdentityId.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!botIdentityId || !email || !email.includes('@')) {
      res.status(400).json({ error: 'botIdentityId and a valid Google email are required' });
      return;
    }

    const userBots = await mgr.listUserIdentities(userId, orgId);
    const orgBots = isAdmin ? await mgr.listOrgIdentities(orgId) : [];
    const allowed = userBots.some((b) => b.id === botIdentityId) || orgBots.some((b) => b.id === botIdentityId);
    if (!allowed) {
      res.status(403).json({ error: 'You do not have permission to authenticate this bot identity.' });
      return;
    }

    const authMeetingId = `auth_${botIdentityId}_${Date.now()}`;
    const reservation = await workerOrchestrator.reserveWorkerSlot({
      meetingId: authMeetingId,
      botIdentityId,
    });
    if (!reservation || !reservation.endpointUrl) {
      res.status(503).json({ error: 'No worker container is available right now. Please try again in a few seconds.' });
      return;
    }

    try {
      const workerRes = await fetch(`${reservation.endpointUrl}/auth-session/start`, {
        method: 'POST',
        headers: botServiceHeaders(),
        body: JSON.stringify({ email }),
        signal: AbortSignal.timeout(30000),
      });
      const workerData = (await workerRes.json().catch(() => ({}))) as any;
      if (!workerRes.ok || !workerData?.loginId) {
        throw new Error(workerData?.error || `Worker returned HTTP ${workerRes.status}`);
      }

      const loginId = String(workerData.loginId);
      const cleanupTimer = setTimeout(() => {
        void releaseRemoteLoginSession(loginId, true);
      }, 5 * 60 * 1000);

      remoteLoginSessions.set(loginId, {
        loginId,
        workerId: reservation.workerId,
        endpointUrl: reservation.endpointUrl,
        authMeetingId,
        botIdentityId,
        email,
        userId,
        cleanupTimer,
      });

      res.json({ loginId, width: workerData.width || 1024, height: workerData.height || 700 });
    } catch (err: any) {
      await workerOrchestrator.releaseWorkerSlot(reservation.workerId, authMeetingId, 'FAILED', err?.message).catch(() => {});
      res.status(502).json({ error: err?.message || 'Failed to start remote Google sign-in browser' });
    }
  });

  router.get('/remote-login/:loginId/state', requireUserAuth, async (req: Request, res: Response) => {
    const mgr = ensureManager(res);
    if (!mgr) return;
    const sess = remoteLoginSessions.get(req.params.loginId);
    if (!sess || sess.userId !== req.auth?.userId) {
      res.status(404).json({ error: 'Remote login session expired or not found' });
      return;
    }

    try {
      const workerRes = await fetch(
        `${sess.endpointUrl}/auth-session/${encodeURIComponent(sess.loginId)}/state`,
        { headers: botServiceHeaders(), signal: AbortSignal.timeout(10000) }
      );
      const data = (await workerRes.json().catch(() => ({}))) as any;
      if (!workerRes.ok) {
        if (workerRes.status === 404) {
          await releaseRemoteLoginSession(sess.loginId, false);
        }
        res.status(workerRes.status).json({ error: data?.error || 'Failed to poll remote sign-in' });
        return;
      }

      if (data.status === 'AUTHENTICATED' && data.storageState) {
        const identity = await mgr.saveAuthenticatedSession(
          sess.botIdentityId,
          sess.email,
          data.storageState,
          sess.userId
        );
        await releaseRemoteLoginSession(sess.loginId, false);
        res.json({
          status: 'AUTHENTICATED',
          message: `Authenticated bot ${sess.email}`,
          identity,
        });
        return;
      }

      res.json({
        status: data.status || 'PENDING',
        currentUrl: data.currentUrl,
        screenshotBase64: data.screenshotBase64 || null,
        width: data.width || 1024,
        height: data.height || 700,
      });
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Lost connection to remote sign-in browser' });
    }
  });

  router.post('/remote-login/:loginId/input', requireUserAuth, async (req: Request, res: Response) => {
    const sess = remoteLoginSessions.get(req.params.loginId);
    if (!sess || sess.userId !== req.auth?.userId) {
      res.status(404).json({ error: 'Remote login session expired or not found' });
      return;
    }
    try {
      const workerRes = await fetch(
        `${sess.endpointUrl}/auth-session/${encodeURIComponent(sess.loginId)}/input`,
        {
          method: 'POST',
          headers: botServiceHeaders(),
          body: JSON.stringify(req.body || {}),
          signal: AbortSignal.timeout(8000),
        }
      );
      const data = await workerRes.json().catch(() => ({}));
      res.status(workerRes.status).json(data);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Failed forwarding input' });
    }
  });

  router.post('/remote-login/:loginId/stop', requireUserAuth, async (req: Request, res: Response) => {
    const sess = remoteLoginSessions.get(req.params.loginId);
    if (sess && sess.userId !== req.auth?.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    await releaseRemoteLoginSession(req.params.loginId, true);
    res.json({ ok: true });
  });

  return router;
}
