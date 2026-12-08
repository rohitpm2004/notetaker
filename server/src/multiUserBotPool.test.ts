import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import http from 'node:http';
import { DatabaseService } from './database.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { selectJoinIdentityPolicy } from './services/botIdentityPolicy.js';
import { WorkerManager } from './services/workerManager.js';
import { WorkerOrchestrator } from './services/workerOrchestrator.js';
import { MeetingScheduler } from './services/scheduler.js';
import { createBotRouter } from './routes/bot.js';
import { createAdminRouter } from './routes/admin.js';
import { createHealthRouter } from './routes/health.js';
import { ProviderRegistry } from './providers/ProviderRegistry.js';

function createHttpTestApp(
  db: DatabaseService,
  botMgr: BotIdentityManager,
  workerMgr: WorkerManager,
  orchestrator: WorkerOrchestrator
) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => {
    req.auth = {
      userId: typeof req.headers['x-user-id'] === 'string' ? req.headers['x-user-id'] : 'usr-a',
      orgId: typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'] : 'org-1',
      role: req.headers['x-user-role'] === 'ADMIN' ? 'ADMIN' : 'MEMBER',
    };
    next();
  });
  app.use('/api/bot', createBotRouter(botMgr));
  app.use('/api/admin', createAdminRouter(db, new ProviderRegistry(), async () => ({ replayed: false }), botMgr));
  app.use('/api', createHealthRouter(db, workerMgr, orchestrator));
  return app;
}

describe('Multi-User, Multi-Account Bot Pool & Dynamic Worker Architecture', () => {
  let db: DatabaseService;
  let botMgr: BotIdentityManager;
  let workerMgr: WorkerManager;
  let orchestrator: WorkerOrchestrator;

  beforeEach(async () => {
    db = new DatabaseService({ disablePostgres: true, localDbPath: ':memory:' });
    await db.initPromise;
    botMgr = new BotIdentityManager(db);
    workerMgr = new WorkerManager(db);
    orchestrator = new WorkerOrchestrator(db, workerMgr);

    // Seed 5 warm workers dynamically (not pinned 1:1 to accounts)
    for (let i = 1; i <= 5; i++) {
      await orchestrator.registerWorker({
        workerId: `worker-${i}`,
        endpointUrl: `http://worker-${i}:3000`,
        maxCapacity: 1,
      });
    }

    await db.upsertOrgPolicy({
      orgId: 'org-1',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'AUTHENTICATED_FIRST',
      allowGuestFallback: false,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi Assistant',
      maxBotsPerUser: 5,
      maxActiveMeetingsPerUser: 3,
      maxActiveMeetingsPerTenant: 15,
      updatedAt: new Date().toISOString(),
    });
  });

  it('enforces multi-user account creation, duplicate email prevention, quota cap, strict isolation, and BUSY delete guard', async () => {
    const app = createHttpTestApp(db, botMgr, workerMgr, orchestrator);
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;
    const headersA = { 'Content-Type': 'application/json', 'x-user-id': 'user-a', 'x-org-id': 'org-1' };
    const headersB = { 'Content-Type': 'application/json', 'x-user-id': 'user-b', 'x-org-id': 'org-1' };
    const headersAdmin = { 'Content-Type': 'application/json', 'x-user-id': 'admin-1', 'x-org-id': 'org-1', 'x-user-role': 'ADMIN' };

    try {
      // User A adds and connects 3 accounts
      const createdIds: string[] = [];
      for (const suffix of ['a1', 'a2', 'a3']) {
        const res = await fetch(`${base}/bot/my-bots`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ displayName: `Bot ${suffix}`, email: `${suffix}@gmail.com` }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as any;
        expect(body.identity.ownerUserId).toBe('user-a');
        expect(body.identity.assignedWorkerId).toBeUndefined();
        expect(body.identity.profileDir).toBeUndefined();
        expect(body.identity.profileStorageReference).toMatch(/^prof_/);
        createdIds.push(body.identity.id);

        const conn = await fetch(`${base}/bot/my-bots/${body.identity.id}/connect`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({
            email: `${suffix}@gmail.com`,
            storageState: { cookies: [{ name: 'SID', value: `secret-${suffix}`, domain: '.google.com' }] },
          }),
        });
        expect(conn.status).toBe(200);
        const connBody = (await conn.json()) as any;
        expect(connBody.identity.canonicalStatus).toBe('READY');
      }

      // Prevent duplicate email in same user pool
      const dupRes = await fetch(`${base}/bot/my-bots`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ displayName: 'Dup', email: 'a1@gmail.com' }),
      });
      expect(dupRes.status).toBe(409);

      // Add up to quota limit (5), then 6th fails with 403
      for (const suffix of ['a4', 'a5']) {
        const res = await fetch(`${base}/bot/my-bots`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ displayName: `Bot ${suffix}`, email: `${suffix}@gmail.com` }),
        });
        expect(res.status).toBe(201);
      }
      const overQuota = await fetch(`${base}/bot/my-bots`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ displayName: 'Bot a6', email: 'a6@gmail.com' }),
      });
      expect(overQuota.status).toBe(403);

      // User B adds own bot; User B cannot list, connect, or delete User A's bots
      const resB = await fetch(`${base}/bot/my-bots`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({ displayName: 'Bot B1', email: 'b1@gmail.com' }),
      });
      expect(resB.status).toBe(201);

      const listB = await fetch(`${base}/bot/my-bots`, { headers: headersB });
      const listBJson = (await listB.json()) as any;
      expect(listBJson.identities).toHaveLength(1);
      expect(listBJson.identities[0].email).toBe('b1@gmail.com');

      const hijackConnect = await fetch(`${base}/bot/my-bots/${createdIds[0]}/connect`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({ email: 'a1@gmail.com', storageState: { cookies: [{ name: 'SID', value: 'x' }] } }),
      });
      expect(hijackConnect.status).toBe(403);

      const hijackDelete = await fetch(`${base}/bot/my-bots/${createdIds[0]}`, {
        method: 'DELETE',
        headers: headersB,
      });
      expect(hijackDelete.status).toBe(403);

      // Admin /fleet shows separated workerPool and masked user emails without leaking raw cookies/paths
      const fleetRes = await fetch(`${base}/admin/fleet`, { headers: headersAdmin });
      expect(fleetRes.status).toBe(200);
      const fleetJson = (await fleetRes.json()) as any;
      expect(fleetJson.workerPool.totalSlots).toBe(5);
      expect(fleetJson.userBots.some((u: any) => u.maskedEmail === 'a1***@gmail.com')).toBe(true);
      expect(JSON.stringify(fleetJson)).not.toContain('secret-a1');

      // Busy bot cannot be deleted while active in a meeting
      await db.claimBotIdentityLease(createdIds[0], 'active_meet_1', { workerId: 'worker-1', ttlSeconds: 120 });
      const busyDel = await fetch(`${base}/bot/my-bots/${createdIds[0]}`, {
        method: 'DELETE',
        headers: headersA,
      });
      expect(busyDel.status).toBe(409);

      await db.releaseBotIdentityLeaseBySession('active_meet_1');
      const okDel = await fetch(`${base}/bot/my-bots/${createdIds[0]}`, {
        method: 'DELETE',
        headers: headersA,
      });
      expect(okDel.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('allocates distinct user bots cleanly across concurrent meetings, queues overflow when busy, and keeps healthy bots working on REAUTH_REQUIRED', async () => {
    // Connect 3 accounts for User A and 2 accounts for User B
    const botsA: string[] = [];
    for (const email of ['a1@gmail.com', 'a2@gmail.com', 'a3@gmail.com']) {
      const created = await botMgr.registerUserBotAccount({
        ownerUserId: 'user-a',
        organizationId: 'org-1',
        displayName: email,
        email,
      });
      await botMgr.saveAuthenticatedSession(
        created.id,
        email,
        { cookies: [{ name: 'SID', value: `cookie-${email}`, domain: '.google.com' }] },
        'user-a'
      );
      botsA.push(created.id);
    }
    const botB1 = await botMgr.registerUserBotAccount({
      ownerUserId: 'user-b',
      organizationId: 'org-1',
      displayName: 'b1',
      email: 'b1@gmail.com',
    });
    await botMgr.saveAuthenticatedSession(
      botB1.id,
      'b1@gmail.com',
      { cookies: [{ name: 'SID', value: 'cookie-b1', domain: '.google.com' }] },
      'user-b'
    );

    const origFetch = globalThis.fetch;
    const dispatched: Array<{ botId: string; botIdentityId: string; userId: string }> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      dispatched.push({
        botId: payload.botId,
        botIdentityId: payload.botIdentityId,
        userId: payload.userId,
      });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as any;

    try {
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, undefined, orchestrator);

      // Schedule 4 concurrent meetings for User A (3 bots connected) + 1 for User B
      const sA1 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'A Call 1',
          meetingUrl: 'https://meet.google.com/aaa-aaaa-aaa',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'user-a', role: 'MEMBER' },
        false
      );
      const sA2 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'A Call 2',
          meetingUrl: 'https://meet.google.com/bbb-bbbb-bbb',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'user-a', role: 'MEMBER' },
        false
      );
      const sA3 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'A Call 3',
          meetingUrl: 'https://meet.google.com/ccc-cccc-ccc',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'user-a', role: 'MEMBER' },
        false
      );
      const sA4 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'A Call 4 (Queue Overflow)',
          meetingUrl: 'https://meet.google.com/ddd-dddd-ddd',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'user-a', role: 'MEMBER' },
        false
      );
      const sB1 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'B Call 1',
          meetingUrl: 'https://meet.google.com/eee-eeee-eee',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'user-b', role: 'MEMBER' },
        false
      );

      await scheduler.tick(new Date(Date.now() + 1000));

      // User A gets 3 distinct identities, User B gets Bot B1, A Call 4 waits queued (never silently dropped or assigned B1!)
      const dispatchedForA = dispatched.filter((d) => d.userId === 'user-a');
      expect(dispatchedForA).toHaveLength(3);
      expect(new Set(dispatchedForA.map((d) => d.botIdentityId)).size).toBe(3);

      const dispatchedForB = dispatched.filter((d) => d.userId === 'user-b');
      expect(dispatchedForB).toHaveLength(1);
      expect(dispatchedForB[0].botIdentityId).toBe(botB1.id);

      const overflowSession = await db.getSessionById(sA4.id);
      expect(overflowSession?.state).toBe('SCHEDULED');

      // Expire one bot -> remaining A bots still work when sA1 & sA2 finish
      const completeMeeting = async (meetingId: string, reason: string) => {
        await db.transitionMeetingState(meetingId, 'RECORDING', `${reason}_REC`, 'test');
        await db.transitionMeetingState(meetingId, 'FINALIZING', `${reason}_FIN`, 'test');
        await db.transitionMeetingState(meetingId, 'COMPLETED', reason, 'test');
      };

      const usedFirstBotId = dispatchedForA[0].botIdentityId;
      await completeMeeting(sA1.id, 'END');
      await orchestrator.releaseWorkerSlot((await db.getSessionById(sA1.id))!.workerId!, sA1.id, 'COMPLETED');
      await botMgr.releaseLeaseBySession(sA1.id);
      await botMgr.markReauthRequired(usedFirstBotId, 'SESSION_EXPIRED', 'Google cookies expired', 'system');

      // Release A2 -> sA4 should pick A2's freed healthy bot (skipping expired usedFirstBotId)
      const freedHealthyBotId = dispatchedForA[1].botIdentityId;
      await completeMeeting(sA2.id, 'END');
      await orchestrator.releaseWorkerSlot((await db.getSessionById(sA2.id))!.workerId!, sA2.id, 'COMPLETED');
      await botMgr.releaseLeaseBySession(sA2.id);

      await scheduler.tick(new Date(Date.now() + 2000));
      const call4Dispatched = dispatched.find((d) => d.botId === sA4.id);
      expect(call4Dispatched?.botIdentityId).toBe(freedHealthyBotId);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('prevents concurrent race double-leasing and recovers stale expired reservations after worker crash', async () => {
    const bot = await botMgr.registerUserBotAccount({
      ownerUserId: 'user-race',
      organizationId: 'org-1',
      displayName: 'Race Bot',
      email: 'race@gmail.com',
    });
    await botMgr.saveAuthenticatedSession(
      bot.id,
      'race@gmail.com',
      { cookies: [{ name: 'SID', value: 'race-sid', domain: '.google.com' }] },
      'user-race'
    );

    // 10 simultaneous lease attempts on the same identity -> exactly 1 succeeds
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        db.claimBotIdentityLease(bot.id, `race_meet_${idx}`, { workerId: 'worker-1', ttlSeconds: 1 })
      )
    );
    expect(attempts.filter(Boolean)).toHaveLength(1);

    // Simulated worker crash (wait > TTL / reclaimExpiredReservations with short window)
    await new Promise((r) => setTimeout(r, 1100));
    const reclaimed = await db.reclaimExpiredReservations(500);
    expect(reclaimed).toBeGreaterThanOrEqual(1);

    const afterCrash = await db.getBotIdentityById(bot.id);
    expect(afterCrash?.activeSessionId).toBeUndefined();
    expect(afterCrash?.activeSessionCount).toBe(0);

    // Identity is cleanly selectable again
    const policy = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      ownerUserId: 'user-race',
      organizationId: 'org-1',
      botIdentities: await db.getBotIdentities(),
      workers: await db.getWorkers(),
    });
    expect(policy.mode).toBe('DEDICATED_ACCOUNT');
    expect(policy.botIdentity?.id).toBe(bot.id);
  });

  it('scales progressively to 10 workers and drains 20 simultaneous multi-user meetings fairly without collisions', async () => {
    // Expand warm pool to 10 workers
    for (let i = 6; i <= 10; i++) {
      await orchestrator.registerWorker({
        workerId: `worker-${i}`,
        endpointUrl: `http://worker-${i}:3000`,
        maxCapacity: 1,
      });
    }
    await db.upsertOrgPolicy({
      orgId: 'org-1',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'AUTHENTICATED_FIRST',
      allowGuestFallback: false,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi Assistant',
      maxBotsPerUser: 10,
      maxActiveMeetingsPerUser: 5,
      maxActiveMeetingsPerTenant: 15,
      updatedAt: new Date().toISOString(),
    });

    // Provision 4 users x 5 bots = 20 dedicated identities
    for (let u = 1; u <= 4; u++) {
      const uid = `load-user-${u}`;
      for (let b = 1; b <= 5; b++) {
        const email = `u${u}-bot${b}@gmail.com`;
        const rec = await botMgr.registerUserBotAccount({
          ownerUserId: uid,
          organizationId: 'org-1',
          displayName: email,
          email,
        });
        await botMgr.saveAuthenticatedSession(
          rec.id,
          email,
          { cookies: [{ name: 'SID', value: `sid-${uid}-${b}`, domain: '.google.com' }] },
          uid
        );
      }
    }

    const origFetch = globalThis.fetch;
    const dispatchedCalls: Array<{ botId: string; userId: string; botIdentityId: string; workerUrl: string }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      dispatchedCalls.push({
        botId: payload.botId,
        userId: payload.userId,
        botIdentityId: payload.botIdentityId,
        workerUrl: url,
      });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as any;

    try {
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, undefined, orchestrator);
      const scheduledIds: string[] = [];
      for (let m = 0; m < 20; m++) {
        const u = (m % 4) + 1;
        const code = `l${String.fromCharCode(97 + Math.floor(m / 26))}${String.fromCharCode(97 + (m % 26))}`;
        const s = await scheduler.scheduleMeeting(
          {
            meetingTitle: `Load Meeting ${m + 1}`,
            meetingUrl: `https://meet.google.com/${code}-abcd-efg`,
            timezone: 'UTC',
            botDisplayName: 'Bot',
            maxDurationMinutes: 60,
            emptyGraceSeconds: 300,
            recordingPreferences: { recordVideo: false, recordAudio: true, captureSlides: false },
          },
          { orgId: 'org-1', userId: `load-user-${u}`, role: 'MEMBER' },
          false
        );
        scheduledIds.push(s.id);
      }

      // Tick 1: fills all 10 workers cleanly across all 4 users without identity or worker collision
      const wave1Count = await scheduler.tick(new Date(Date.now() + 1000));
      expect(wave1Count).toBe(10);
      expect(new Set(dispatchedCalls.map((c) => c.botIdentityId)).size).toBe(10);
      expect(new Set(dispatchedCalls.map((c) => c.workerUrl)).size).toBe(10);
      // Every one of the 4 users got fair representation in Wave 1
      expect(new Set(dispatchedCalls.map((c) => c.userId)).size).toBe(4);

      // Complete wave 1 -> release workers & leases
      for (const call of dispatchedCalls.slice(0, 10)) {
        const s = await db.getSessionById(call.botId);
        await db.transitionMeetingState(call.botId, 'RECORDING', 'LOAD_WAVE_1_REC', 'test');
        await db.transitionMeetingState(call.botId, 'FINALIZING', 'LOAD_WAVE_1_FIN', 'test');
        await db.transitionMeetingState(call.botId, 'COMPLETED', 'LOAD_WAVE_1_DONE', 'test');
        if (s?.workerId) await orchestrator.releaseWorkerSlot(s.workerId, call.botId, 'COMPLETED');
        await botMgr.releaseLeaseBySession(call.botId);
      }

      // Tick 2: drains remaining 10 queued meetings seamlessly
      const wave2Count = await scheduler.tick(new Date(Date.now() + 2000));
      expect(wave2Count).toBe(10);
      expect(dispatchedCalls).toHaveLength(20);
      expect(new Set(dispatchedCalls.map((c) => c.botId)).size).toBe(20);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('does not count QUEUED immediate meetings against maxActiveMeetingsPerUser and dispatches 2nd call using org shared bot', async () => {
    await db.upsertOrgPolicy({
      orgId: 'org-1',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'AUTHENTICATED_FIRST',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Assistant',
      maxBotsPerUser: 5,
      maxActiveMeetingsPerUser: 2,
      maxActiveMeetingsPerTenant: 10,
      updatedAt: new Date().toISOString(),
    });

    const userBot = await botMgr.registerUserBotAccount({
      ownerUserId: 'usr-q',
      organizationId: 'org-1',
      displayName: 'Personal Assistant',
      email: 'personal@gmail.com',
    });
    await botMgr.saveAuthenticatedSession(
      userBot.id,
      'personal@gmail.com',
      { cookies: [{ name: 'SID', value: 'sid-personal', domain: '.google.com' }] },
      'usr-q'
    );

    const nowIso = new Date().toISOString();
    const orgBot = await db.upsertBotIdentity({
      id: 'org_shared_1',
      displayName: 'Org Shared Bot',
      email: 'shared@gmail.com',
      organizationId: 'org-1',
      platform: 'GOOGLE_MEET',
      authType: 'LEGACY_COOKIE_SESSION',
      authStatus: 'UNCONFIGURED',
      isEnabled: true,
      maxConcurrentSessions: 1,
      activeSessionCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await botMgr.saveAuthenticatedSession(
      orgBot.id,
      'shared@gmail.com',
      { cookies: [{ name: 'SID', value: 'sid-shared', domain: '.google.com' }] },
      'admin'
    );

    const origFetch = globalThis.fetch;
    const dispatched: Array<{ botId: string; botIdentityId: string }> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      dispatched.push({ botId: payload.botId, botIdentityId: payload.botIdentityId });
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as any;

    try {
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, undefined, orchestrator);
      const s1 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Call 1',
          meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: false, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'usr-q', role: 'MEMBER' },
        false
      );
      await scheduler.tick(new Date(Date.now() + 1000));
      await db.transitionMeetingState(s1.id, 'RECORDING', 'REC', 'test');

      // Schedule 2nd call as immediate (starts in state='QUEUED'): countActiveSessionsByUser MUST only count Call 1 (1 < 2)
      await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Call 2 Immediate',
          meetingUrl: 'https://meet.google.com/ddd-eeee-fff',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: false, recordAudio: true, captureSlides: false },
        },
        { orgId: 'org-1', userId: 'usr-q', role: 'MEMBER' },
        true
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(dispatched).toHaveLength(2);
      expect(new Set(dispatched.map((d) => d.botIdentityId))).toEqual(new Set([userBot.id, orgBot.id]));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
