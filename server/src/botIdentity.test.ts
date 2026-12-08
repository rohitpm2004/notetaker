import { describe, it, expect, beforeEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import { DatabaseService } from './database.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { selectJoinIdentityPolicy } from './services/botIdentityPolicy.js';
import { WorkerManager } from './services/workerManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { createBotRouter } from './routes/bot.js';
import { createWebhooksRouter } from './routes/webhooks.js';

describe('Employee Calendar Identity vs AI Bot Identity Separation', () => {
  let db: DatabaseService;
  let botMgr: BotIdentityManager;
  let workerMgr: WorkerManager;

  beforeEach(async () => {
    db = new DatabaseService({ disablePostgres: true, localDbPath: ':memory:' });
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

  it('prefers caller personal backup bot over org pool while isolating across users', async () => {
    const aliceBackup = await botMgr.ensureUserBackupIdentity('usr_alice', 'alice.backup@gmail.com');
    await botMgr.saveAuthenticatedSession(
      aliceBackup.id,
      'alice.backup@gmail.com',
      { cookies: [{ name: 'SID', value: 'alice-sid' }] },
      'usr_alice'
    );
    const bobBackup = await botMgr.ensureUserBackupIdentity('usr_bob', 'bob.backup@gmail.com');
    await botMgr.saveAuthenticatedSession(
      bobBackup.id,
      'bob.backup@gmail.com',
      { cookies: [{ name: 'SID', value: 'bob-sid' }] },
      'usr_bob'
    );
    await botMgr.saveAuthenticatedSession(
      'bot_assistant_1',
      'org-pool@samparksaathi.ai',
      { cookies: [{ name: 'SID', value: 'pool-sid' }] },
      'admin'
    );

    const identities = await db.getBotIdentities();
    const workers = await db.getWorkers();

    // Even with personal backup configured, GUEST_FIRST always attempts guest first
    const aliceInitial = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      ownerUserId: 'usr_alice',
      employeeFirstName: 'Alice',
      botIdentities: identities,
      workers,
      guestModeAllowed: true,
      strategy: 'GUEST_FIRST',
    });
    expect(aliceInitial.mode).toBe('GUEST_BEST_EFFORT');

    // Explicit preferredBotIdentityId overrides GUEST_FIRST so caller's chosen assistant joins
    const alicePreferred = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      ownerUserId: 'usr_alice',
      employeeFirstName: 'Alice',
      preferredBotIdentityId: aliceBackup.id,
      botIdentities: identities,
      workers,
      guestModeAllowed: true,
      strategy: 'GUEST_FIRST',
    });
    expect(alicePreferred.mode).toBe('DEDICATED_ACCOUNT');
    expect(alicePreferred.botIdentity?.id).toBe(aliceBackup.id);

    // On escalation, Alice gets Alice's personal backup (never Bob's or org pool's)
    const aliceFallback = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      ownerUserId: 'usr_alice',
      employeeFirstName: 'Alice',
      botIdentities: identities,
      workers,
      guestModeAllowed: false,
      requireDedicatedAuth: true,
      strategy: 'AUTHENTICATED_FIRST',
    });
    expect(aliceFallback.mode).toBe('DEDICATED_ACCOUNT');
    expect(aliceFallback.botIdentity?.id).toBe(aliceBackup.id);
    expect(aliceFallback.botIdentity?.email).toBe('alice.backup@gmail.com');

    // Charlie (no personal backup) falls back to org pool, never Alice/Bob private accounts
    const charlieFallback = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      ownerUserId: 'usr_charlie',
      employeeFirstName: 'Charlie',
      botIdentities: identities,
      workers,
      guestModeAllowed: false,
      requireDedicatedAuth: true,
      strategy: 'AUTHENTICATED_FIRST',
    });
    expect(charlieFallback.mode).toBe('DEDICATED_ACCOUNT');
    expect(charlieFallback.botIdentity?.id).toBe('bot_assistant_1');
  });

  it('escalates guest join failures (GUEST_ACCESS_REJECTED / JOIN_FAILED) once to personal backup, but never on GOOGLE_SECURITY_CHALLENGE or HOST_DENIED', async () => {
    await db.upsertOrgPolicy({
      orgId: 'default-org',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'GUEST_FIRST',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
      updatedAt: new Date().toISOString(),
    });

    const aliceBackup = await botMgr.ensureUserBackupIdentity('usr_alice', 'alice.backup@gmail.com');
    await botMgr.saveAuthenticatedSession(
      aliceBackup.id,
      'alice.backup@gmail.com',
      { cookies: [{ name: 'SID', value: 'alice-sid' }] },
      'usr_alice'
    );

    const webhooks = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr);

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr);
    const guestSession = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Guest Block Test',
        meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc',
        timezone: 'Asia/Kolkata',
        botDisplayName: "Alice's Assistant",
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_alice', role: 'MEMBER' },
      false
    );
    await db.updateSessionIdentityAllocation(guestSession.id, {
      identityMode: 'GUEST_BEST_EFFORT',
      botDisplayName: "Alice's Assistant",
    });
    await db.transitionMeetingState(guestSession.id, 'PREPARING', 'TEST', 'test');
    await db.transitionMeetingState(guestSession.id, 'JOINING', 'TEST', 'test');

    await webhooks.applyNormalizedEvent({
      eventId: 'evt_guest_rejected_1',
      source: 'SELF_HOSTED',
      eventType: 'status',
      sessionId: guestSession.id,
      nextState: 'JOIN_FAILED',
      errorCode: 'GUEST_ENTRY_BLOCKED',
      errorMessage: 'Meet rejected guest entry before admission',
      rawPayload: {},
    });

    const escalated = await db.getSessionById(guestSession.id);
    expect(escalated?.state).toBe('QUEUED');
    expect(escalated?.guestEscalationUsed).toBe(true);
    expect(escalated?.identityMode).toBe('DEDICATED_ACCOUNT');
    expect(escalated?.botIdentityId).toBe(aliceBackup.id);

    // Explicit host deny must NOT auto-retry with backup
    const deniedSession = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Host Denied Test',
        meetingUrl: 'https://meet.google.com/ddd-eeee-fff',
        timezone: 'Asia/Kolkata',
        botDisplayName: "Alice's Assistant",
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_alice', role: 'MEMBER' },
      false
    );
    await db.updateSessionIdentityAllocation(deniedSession.id, {
      identityMode: 'GUEST_BEST_EFFORT',
      botDisplayName: "Alice's Assistant",
    });
    await db.transitionMeetingState(deniedSession.id, 'PREPARING', 'TEST', 'test');
    await db.transitionMeetingState(deniedSession.id, 'JOINING', 'TEST', 'test');

    await webhooks.applyNormalizedEvent({
      eventId: 'evt_host_denied_1',
      source: 'SELF_HOSTED',
      eventType: 'status',
      sessionId: deniedSession.id,
      nextState: 'ACCESS_DENIED',
      errorCode: 'HOST_DENIED',
      errorMessage: 'Host denied entry',
      rawPayload: {},
    });

    const afterDeny = await db.getSessionById(deniedSession.id);
    expect(afterDeny?.state).toBe('ACCESS_DENIED');
    expect(afterDeny?.guestEscalationUsed).toBeFalsy();
  });

  it('allows non-admin MEMBER users to manage only their own personal backup email via /api/bot/my-backup', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/bot', createBotRouter(botMgr));

    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/bot`;

    try {
      const connectRes = await fetch(`${base}/my-backup/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': 'usr_alice',
          'x-user-role': 'MEMBER',
        },
        body: JSON.stringify({
          email: 'alice.backup@gmail.com',
          storageState: { cookies: [{ name: 'SID', value: 'alice-secret-cookie' }] },
        }),
      });
      expect(connectRes.status).toBe(200);
      const connectBody = (await connectRes.json()) as any;
      expect(connectBody.identity?.email).toBe('alice.backup@gmail.com');
      expect(connectBody.identity?.authStatus).toBe('VALID');
      expect(connectBody.identity?.hasCredentials).toBe(true);
      expect(connectBody.identity?.encryptedStorageState).toBeUndefined();

      // Alice sees her own backup
      const aliceGet = await fetch(`${base}/my-backup`, {
        headers: { 'x-user-id': 'usr_alice', 'x-user-role': 'MEMBER' },
      });
      const aliceData = (await aliceGet.json()) as any;
      expect(aliceData.identity?.email).toBe('alice.backup@gmail.com');

      // Bob cannot see Alice's backup
      const bobGet = await fetch(`${base}/my-backup`, {
        headers: { 'x-user-id': 'usr_bob', 'x-user-role': 'MEMBER' },
      });
      const bobData = (await bobGet.json()) as any;
      expect(bobData.identity).toBeNull();
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
