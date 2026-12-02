import { describe, it, expect, beforeEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import { DatabaseService } from './database.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { selectJoinIdentityPolicy } from './services/botIdentityPolicy.js';
import { WorkerManager } from './services/workerManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { createBotRouter } from './routes/bot.js';

describe('Employee Calendar Identity vs AI Bot Identity Separation', () => {
  let db: DatabaseService;
  let botMgr: BotIdentityManager;
  let workerMgr: WorkerManager;

  beforeEach(async () => {
    db = new DatabaseService({ disablePostgres: true, localDbPath: 'NUL' });
    await db.initPromise;
    botMgr = new BotIdentityManager(db);
    await botMgr.seedDefaultBotIdentities();
    workerMgr = new WorkerManager(db);

    // Seed two idle workers matching worker-1 and worker-2
    const now = new Date().toISOString();
    await db.upsertWorkerHeartbeat({
      workerId: 'worker-1',
      status: 'IDLE',
      lastHeartbeat: now,
      capacity: 1,
      maxCapacity: 1,
      endpointUrl: 'http://worker-1:3001',
      updatedAt: now,
    });
    await db.upsertWorkerHeartbeat({
      workerId: 'worker-2',
      status: 'IDLE',
      lastHeartbeat: now,
      capacity: 1,
      maxCapacity: 1,
      endpointUrl: 'http://worker-2:3002',
      updatedAt: now,
    });
  });

  it('never uses employee Calendar OAuth to authenticate bots and uses independent assistant identity', async () => {
    await db.upsertUser({
      id: 'usr_rohit',
      googleId: 'gid_rohit',
      email: 'rohith.barabari@gmail.com',
      displayName: 'ROHITH KSHETRASAGAR',
      orgId: 'default-org',
      role: 'ADMIN',
    });

    await db.upsertCalendarConnection({
      id: 'cal_rohit',
      orgId: 'default-org',
      userId: 'usr_rohit',
      googleSubject: 'gid_rohit',
      googleEmail: 'rohith.barabari@gmail.com',
      encryptedRefreshToken: 'encrypted-rohit-cal-refresh',
      grantedScopes: ['openid', 'email', 'calendar.events.readonly'],
      connectionStatus: 'HEALTHY',
      autoJoinEnabled: true,
      autoJoinPreferences: {
        allowedProviders: ['GOOGLE_MEET'],
        excludePersonalKeywords: [],
        excludePrivateEvents: true,
        requireManualApproval: false,
        botDisplayName: "ROHITH's Assistant",
      },
      connectedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Without bot accounts authenticated, bots remain UNCONFIGURED (never auto-filled with rohith.barabari@gmail.com)
    const initialBots = await botMgr.listPublicIdentities();
    expect(initialBots).toHaveLength(2);
    expect(initialBots.every((b) => b.authStatus === 'UNCONFIGURED')).toBe(true);
    expect(initialBots.some((b) => b.email === 'rohith.barabari@gmail.com')).toBe(false);

    // Authenticate bot 1 with its own separate assistant account
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'assistant-1@samparksaathi.ai',
      { cookies: [{ name: 'SID', value: 'secret-bot-cookie-1' }] },
      'usr_rohit'
    );

    const identities = await db.getBotIdentities();
    const workers = await db.getWorkers();
    const policy = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      organizerEmail: 'rohith.barabari@gmail.com',
      employeeFirstName: 'Rohith',
      botIdentities: identities,
      workers,
    });

    expect(policy.mode).toBe('DEDICATED_ACCOUNT');
    expect(policy.botIdentity?.email).toBe('assistant-1@samparksaathi.ai');
    expect(policy.botDisplayName).toBe('Sampark Saathi Assistant 1');
    expect(policy.preferredWorkerId).toBe('worker-1');
  });

  it('allocates distinct bot identities across two overlapping meetings and prevents double-leasing', async () => {
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'assistant-1@acme.com',
      { cookies: [{ name: 'SID', value: 'cookie-1' }] },
      'admin'
    );
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_2',
      'assistant-2@acme.com',
      { cookies: [{ name: 'SID', value: 'cookie-2' }] },
      'admin'
    );

    // Lease bot 1 for meeting A
    const leased1 = await botMgr.claimLease('bot_assistant_1', 'meet_A');
    expect(leased1).toBe(true);

    // Prevent double-leasing bot 1 for meeting B
    const doubleLease = await botMgr.claimLease('bot_assistant_1', 'meet_B');
    expect(doubleLease).toBe(false);

    // Mark worker-1 BUSY
    await workerMgr.reserveWorker('meet_A', 'worker-1');

    // Policy picks bot_assistant_2 + worker-2 for overlapping meeting B
    const decisionB = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      organizerEmail: 'founder@acme.com',
      employeeFirstName: 'Rohith',
      botIdentities: await db.getBotIdentities(),
      workers: await db.getWorkers(),
    });

    expect(decisionB.mode).toBe('DEDICATED_ACCOUNT');
    expect(decisionB.botIdentity?.id).toBe('bot_assistant_2');
    expect(decisionB.preferredWorkerId).toBe('worker-2');

    // Releasing meet_A frees bot_assistant_1
    await botMgr.releaseLeaseBySession('meet_A');
    const botsAfterRelease = await db.getBotIdentities();
    expect(botsAfterRelease.find((b) => b.id === 'bot_assistant_1')?.activeSessionId).toBeUndefined();
  });

  it('prefers Workspace domain match and invited assistant, and uses best-effort guest fallback accurately', async () => {
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'assistant-1@partner.io',
      { cookies: [{ name: 'SID', value: 'cookie-p' }] },
      'admin'
    );
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_2',
      'assistant-2@barabari.org',
      { cookies: [{ name: 'SID', value: 'cookie-b' }] },
      'admin'
    );

    const internalDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      organizerEmail: 'lead@barabari.org',
      employeeFirstName: 'Rohith',
      botIdentities: await db.getBotIdentities(),
      workers: await db.getWorkers(),
    });

    expect(internalDecision.mode).toBe('DEDICATED_ACCOUNT');
    expect(internalDecision.botIdentity?.id).toBe('bot_assistant_2');
    expect(internalDecision.sameWorkspaceDomain).toBe(true);

    // When all dedicated bots are revoked/unavailable:
    await botMgr.revokeIdentity('bot_assistant_1', 'admin');
    await botMgr.revokeIdentity('bot_assistant_2', 'admin');

    const guestDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      organizerEmail: 'friend@gmail.com',
      employeeFirstName: 'Rohith',
      botIdentities: await db.getBotIdentities(),
      workers: await db.getWorkers(),
      guestModeAllowed: true,
    });
    expect(guestDecision.mode).toBe('GUEST_BEST_EFFORT');
    expect(guestDecision.botDisplayName).toBe("Rohith's Assistant");

    const blockedDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      organizerEmail: 'restricted@enterprise.com',
      employeeFirstName: 'Rohith',
      botIdentities: await db.getBotIdentities(),
      workers: await db.getWorkers(),
      guestModeAllowed: false,
    });
    expect(blockedDecision.mode).toBe('BLOCKED_AUTH_REQUIRED');
  });

  it('keeps revocation independent between Employee Calendar OAuth and Bot Identities', async () => {
    await db.upsertCalendarConnection({
      id: 'cal_emp',
      orgId: 'default-org',
      userId: 'usr_emp',
      googleSubject: 'sub_emp',
      googleEmail: 'rohith.barabari@gmail.com',
      encryptedRefreshToken: 'emp-refresh-enc',
      grantedScopes: ['calendar.events.readonly'],
      connectionStatus: 'HEALTHY',
      autoJoinEnabled: true,
      autoJoinPreferences: {
        allowedProviders: ['GOOGLE_MEET'],
        excludePersonalKeywords: [],
        excludePrivateEvents: true,
        requireManualApproval: false,
        botDisplayName: "Rohith's Assistant",
      },
      connectedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'assistant-1@org.com',
      { cookies: [{ name: 'SID', value: 'bot-sid-123' }] },
      'admin'
    );

    // 1. Revoke employee calendar -> Bot stays VALID
    await db.deleteCalendarConnection('cal_emp');
    expect((await db.getBotIdentityById('bot_assistant_1'))?.authStatus).toBe('VALID');

    // 2. Restore employee calendar and revoke bot -> Calendar stays HEALTHY
    await db.upsertCalendarConnection({
      id: 'cal_emp2',
      orgId: 'default-org',
      userId: 'usr_emp',
      googleSubject: 'sub_emp',
      googleEmail: 'rohith.barabari@gmail.com',
      encryptedRefreshToken: 'emp-refresh-enc-2',
      grantedScopes: ['calendar.events.readonly'],
      connectionStatus: 'HEALTHY',
      autoJoinEnabled: true,
      autoJoinPreferences: {
        allowedProviders: ['GOOGLE_MEET'],
        excludePersonalKeywords: [],
        excludePrivateEvents: true,
        requireManualApproval: false,
        botDisplayName: "Rohith's Assistant",
      },
      connectedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await botMgr.revokeIdentity('bot_assistant_1', 'admin');

    expect((await db.getCalendarConnectionById('cal_emp2'))?.connectionStatus).toBe('HEALTHY');
    expect((await db.getBotIdentityById('bot_assistant_1'))?.encryptedStorageState).toBeUndefined();
    expect((await db.getBotIdentityById('bot_assistant_1'))?.authStatus).toBe('REVOKED');
  });

  it('never leaks encryptedStorageState or raw cookies via /api/bot/identities HTTP API and logs audit trail', async () => {
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'assistant-1@org.com',
      { cookies: [{ name: 'SID', value: 'ULTRA_SECRET_COOKIE_VALUE' }] },
      'admin'
    );

    const app = express();
    app.use(express.json());
    app.use('/api/bot', createBotRouter(botMgr));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as any;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/bot/identities`);
      const body = await res.json();
      expect(res.status).toBe(200);
      const bodyText = JSON.stringify(body);
      expect(bodyText).not.toContain('ULTRA_SECRET_COOKIE_VALUE');
      expect(bodyText).not.toContain('encryptedStorageState');
      expect(body.identities[0].hasCredentials).toBe(true);
      expect(body.auditLogs.some((l: any) => l.action === 'AUTHENTICATED')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('dispatches Meetings with Guest Best-Effort when no dedicated bot is authenticated (zero employee cookies sent)', async () => {
    let dispatchedBody: any = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      dispatchedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ success: true }), { status: 202 });
    }) as any;

    try {
      await db.upsertOrgPolicy({
        orgId: 'default-org',
        defaultCaptureProvider: 'SELF_HOSTED',
        allowGuestFallback: true,
        allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
        requireAdminBotApproval: false,
        defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
        updatedAt: new Date().toISOString(),
      });
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr);
      const session = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'External Client Call',
          meetingUrl: 'https://meet.google.com/abc-defg-hij',
          timezone: 'Asia/Kolkata',
          botDisplayName: "Rohith's Assistant",
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_rohit', role: 'ADMIN' },
        false
      );

      await scheduler.tick(new Date(Date.now() + 1000));
      expect(dispatchedBody).not.toBeNull();
      expect(dispatchedBody.identityMode).toBe('GUEST_BEST_EFFORT');
      expect(dispatchedBody.storageState).toBeUndefined();
      expect(dispatchedBody.name).toBe("Rohith's Assistant");

      const updatedSession = await db.getSessionById(session.id);
      expect(updatedSession?.identityMode).toBe('GUEST_BEST_EFFORT');

      // Now authenticate bot_assistant_1 and retry/tick again: policy should upgrade to DEDICATED_ACCOUNT
      await botMgr.saveAuthenticatedSession(
        'bot_assistant_1',
        'assistant-1@org.com',
        { cookies: [{ name: 'SID', value: 'fresh-bot-sid' }] },
        'admin'
      );
      await workerMgr.releaseWorker('worker-1', session.id);
      await db.transitionMeetingState(session.id, 'FAILED', 'GUEST_BLOCKED', 'test');
      await db.transitionMeetingState(session.id, 'QUEUED', 'USER_RETRY', 'test');
      await db.upsertJob({
        id: `job_${session.id}_retry`,
        meetingId: session.id,
        jobType: 'DISPATCH',
        idempotencyKey: `retry:${session.id}`,
        status: 'PENDING',
        runAt: new Date().toISOString(),
        fencingToken: 0,
        attempts: 0,
        maxAttempts: 3,
        payload: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await scheduler.tick(new Date(Date.now() + 1000));
      expect(dispatchedBody.identityMode).toBe('DEDICATED_ACCOUNT');
      expect(dispatchedBody.botIdentityId).toBe('bot_assistant_1');
      expect(dispatchedBody.storageState?.cookies?.[0]?.value).toBe('fresh-bot-sid');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
