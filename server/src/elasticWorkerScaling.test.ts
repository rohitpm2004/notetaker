import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { DatabaseService } from './database.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { WorkerManager } from './services/workerManager.js';
import { WorkerOrchestrator } from './services/workerOrchestrator.js';
import { MeetingScheduler } from './services/scheduler.js';
import { createHealthRouter } from './routes/health.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { WhisperTranscriptionService } from './transcription.js';
import { DeepSeekSummarizerService } from './deepseek.js';
import { ProviderRegistry } from './providers/ProviderRegistry.js';

describe('Elastic Worker Auto-Scaling (Pre-warm, Unbounded Burst, OOM Guard, Security & Idle Scale-In)', () => {
  const envBackup: Record<string, string | undefined> = {};
  const trackedVars = [
    'WORKER_ORCHESTRATOR_MODE',
    'MIN_WARM_WORKERS',
    'MAX_WORKER_CONTAINERS',
    'MAX_GLOBAL_ACTIVE_MEETINGS',
    'ELASTIC_MIN_FREE_RAM_MB',
    'WORKER_PREWARM_LEAD_SECONDS',
    'WORKER_IDLE_TIMEOUT',
    'CONTROL_PLANE_PUBLIC_URL',
    'BOT_SERVICE_KEY',
    'AWS_REGION',
    'ECS_CLUSTER',
    'ECS_TASK_DEFINITION',
    'ECS_SUBNETS',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'NODE_ENV',
  ];

  let db: DatabaseService;
  let botMgr: BotIdentityManager;
  let workerMgr: WorkerManager;

  beforeEach(async () => {
    for (const k of trackedVars) envBackup[k] = process.env[k];
    db = new DatabaseService({ disablePostgres: true, localDbPath: ':memory:' });
    await db.initPromise;
    botMgr = new BotIdentityManager(db);
    workerMgr = new WorkerManager(db);
    await workerMgr.seedConfiguredWorkers();
    for (const w of await db.getWorkers()) {
      await db.upsertWorkerHeartbeat({ ...w, status: 'OFFLINE', capacity: 0 });
    }
  });

  afterEach(() => {
    for (const k of trackedVars) {
      if (envBackup[k] === undefined) delete process.env[k];
      else process.env[k] = envBackup[k];
    }
  });

  it('pre-warms ECS tasks with SigV4 auth, honors ceiling/floor without double-counting, and scales down idle workers even when keepalive heartbeats refresh', async () => {
    process.env.WORKER_ORCHESTRATOR_MODE = 'ecs';
    process.env.MIN_WARM_WORKERS = '1';
    process.env.MAX_WORKER_CONTAINERS = '3';
    process.env.MAX_GLOBAL_ACTIVE_MEETINGS = '0';
    process.env.WORKER_PREWARM_LEAD_SECONDS = '120';
    process.env.WORKER_IDLE_TIMEOUT = '15000';
    process.env.CONTROL_PLANE_PUBLIC_URL = 'https://api.samparksaathi.example.com';
    process.env.BOT_SERVICE_KEY = 'prod-elastic-worker-secret';
    process.env.AWS_REGION = 'ap-south-1';
    process.env.ECS_CLUSTER = 'sampark-workers';
    process.env.ECS_TASK_DEFINITION = 'sampark-meeting-worker';
    process.env.ECS_SUBNETS = 'subnet-111,subnet-222';
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_TEST_KEY';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret_test_key';

    let virtualClockMs = Date.now();
    let taskSeq = 0;
    const startedTasks: string[] = [];
    const stoppedTasks: string[] = [];
    const sigV4AuthHeaders: string[] = [];
    const taskIpByArn = new Map<string, string>();
    const dispatchedCalls: Array<{ botId: string; url: string }> = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://ecs.ap-south-1.amazonaws.com')) {
        const headers = (init?.headers || {}) as Record<string, string>;
        // Assert valid AWS SigV4 headers on every ECS control-plane request
        expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/.+\/ap-south-1\/ecs\/aws4_request, SignedHeaders=.*host.*x-amz-date.*x-amz-target.*, Signature=[0-9a-f]{64}$/);
        expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
        expect(headers.host).toBe('ecs.ap-south-1.amazonaws.com');
        sigV4AuthHeaders.push(headers.Authorization);

        const target = headers['x-amz-target'] || '';
        const body = JSON.parse(String(init?.body || '{}'));
        if (target.endsWith('.RunTask')) {
          taskSeq++;
          const arn = `arn:aws:ecs:ap-south-1:123456:task/sampark-workers/task-${taskSeq}`;
          startedTasks.push(arn);
          taskIpByArn.set(arn, `10.0.1.${10 + taskSeq}`);
          return new Response(JSON.stringify({ tasks: [{ taskArn: arn }] }), { status: 200 });
        }
        if (target.endsWith('.DescribeTasks')) {
          const arn = body.tasks?.[0];
          const ip = taskIpByArn.get(arn) || '10.0.1.99';
          return new Response(
            JSON.stringify({
              tasks: [
                {
                  taskArn: arn,
                  lastStatus: 'RUNNING',
                  attachments: [{ details: [{ name: 'privateIPv4Address', value: ip }] }],
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (target.endsWith('.StopTask')) {
          stoppedTasks.push(body.task);
          return new Response(JSON.stringify({ task: { taskArn: body.task, lastStatus: 'STOPPING' } }), { status: 200 });
        }
      }
      if (url.startsWith('http://10.0.1.') && url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'healthy', isBusy: false }), { status: 200 });
      }
      if (url.endsWith('/health') || url.endsWith('/isbusy')) {
        return new Response(JSON.stringify({ status: 'offline' }), { status: 503 });
      }
      if (url.includes('/google/join')) {
        const payload = JSON.parse(String(init?.body || '{}'));
        dispatchedCalls.push({ botId: payload.botId, url });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      return origFetch(input, init);
    }) as any;

    try {
      const orchestrator = new WorkerOrchestrator(db, workerMgr, () => 8192, () => virtualClockMs);
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, undefined, orchestrator);
      const webhooks = createWebhooksRouter(
        db,
        new WhisperTranscriptionService(),
        new DeepSeekSummarizerService(),
        workerMgr,
        botMgr,
        new ProviderRegistry(),
        undefined,
        scheduler,
        orchestrator
      );

      await db.upsertOrgPolicy({
        orgId: 'org-elastic',
        defaultCaptureProvider: 'SELF_HOSTED',
        joinStrategy: 'AUTHENTICATED_FIRST',
        allowGuestFallback: true,
        allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
        requireAdminBotApproval: false,
        defaultBotDisplayName: 'Assistant',
        maxBotsPerUser: 5,
        maxActiveMeetingsPerUser: 5,
        maxActiveMeetingsPerTenant: 10,
        updatedAt: new Date(virtualClockMs).toISOString(),
      });

      // 1. Pre-warm upcoming demand of 3 with MAX_WORKER_CONTAINERS=3 -> must spawn all 3 without double-counting
      const prewarmedAll = await orchestrator.ensureCapacityForDemand(3);
      expect(prewarmedAll).toBe(3);
      expect(startedTasks).toHaveLength(3);
      expect(sigV4AuthHeaders.length).toBeGreaterThanOrEqual(3);

      // 2. Pre-warm thrash protection: even after 20s (> idleTimeoutMs=15s), pre-warmed worker stays protected until prewarmLeadSeconds window finishes
      virtualClockMs += 20_000;
      await orchestrator.reclaimStaleResources(180_000);
      expect(stoppedTasks).toHaveLength(0);

      // 3. Schedule 3 concurrent calls -> all 3 use the prewarmed pool without spawning a 4th (beyond MAX_WORKER_CONTAINERS=3)
      for (let i = 0; i < 3; i++) {
        const code = `c${String.fromCharCode(97 + i)}d`;
        await scheduler.scheduleMeeting(
          {
            meetingTitle: `Elastic Call ${i + 1}`,
            meetingUrl: `https://meet.google.com/${code}-efgh-ijk`,
            timezone: 'UTC',
            botDisplayName: 'Bot',
            maxDurationMinutes: 60,
            emptyGraceSeconds: 300,
            recordingPreferences: { recordVideo: false, recordAudio: true, captureSlides: false },
          },
          { orgId: 'org-elastic', userId: `usr-e${i}`, role: 'MEMBER' },
          false
        );
      }

      const dispatched = await scheduler.tick(new Date(Date.now() + 1000));
      expect(dispatched).toBe(3);
      expect(startedTasks).toHaveLength(3);

      // 4. Keepalive pollWorkerHealth runs while calls are PROVISIONING/RUNNING -> must NOT flip BUSY workers back to IDLE!
      await workerMgr.pollWorkerHealth();
      const workersAfterPoll = await db.getWorkers();
      const busyWorkers = workersAfterPoll.filter((w) => w.status === 'BUSY');
      expect(busyWorkers).toHaveLength(3);

      // 5. Real webhook recording completion on calls 1 & 2 calls orchestrator.releaseWorkerSlot() via webhooks router
      for (const idx of [0, 1]) {
        const callId = dispatchedCalls[idx].botId;
        await db.transitionMeetingState(callId, 'RECORDING', 'REC', 'test');
        await db.transitionMeetingState(callId, 'FINALIZING', 'FIN', 'test');
        await webhooks.applyNormalizedEvent({
          eventId: `evt-done-${idx}`,
          sessionId: callId,
          source: 'SELF_HOSTED',
          eventType: 'status',
          nextState: 'COMPLETED',
          rawPayload: { status: 'completed' },
        });
      }

      // 6. Simulate keepalive heartbeats refreshing updatedAt while idle workers sit past idleTimeoutMs
      virtualClockMs += 25_000;
      await workerMgr.pollWorkerHealth();
      await orchestrator.reclaimStaleResources(180_000);

      // MIN_WARM_WORKERS=1 keeps at least 1 healthy replica (so both idle dynamic workers scale down while BUSY call 3 stays running)
      expect(stoppedTasks).toHaveLength(2);
      expect(orchestrator.getElasticStatus().activeDynamicWorkers).toBe(1);

      // 7. Complete call 3 -> MIN_WARM_WORKERS=1 retains that 1 healthy worker even past idleTimeoutMs
      await db.transitionMeetingState(dispatchedCalls[2].botId, 'RECORDING', 'REC', 'test');
      await db.transitionMeetingState(dispatchedCalls[2].botId, 'FINALIZING', 'FIN', 'test');
      await webhooks.applyNormalizedEvent({
        eventId: 'evt-done-2',
        sessionId: dispatchedCalls[2].botId,
        source: 'SELF_HOSTED',
        eventType: 'status',
        nextState: 'COMPLETED',
        rawPayload: { status: 'completed' },
      });
      virtualClockMs += 25_000;
      await orchestrator.reclaimStaleResources(180_000);
      expect(stoppedTasks).toHaveLength(2);
      expect(orchestrator.getElasticStatus().activeDynamicWorkers).toBe(1);

      // 8. Drop MIN_WARM_WORKERS=0 -> scales all the way to 0 idle workers
      process.env.MIN_WARM_WORKERS = '0';
      await orchestrator.reclaimStaleResources(180_000);
      expect(stoppedTasks).toHaveLength(3);
      expect(orchestrator.getElasticStatus().activeDynamicWorkers).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('prevents host OOM in docker mode and rejects localhost CONTROL_PLANE_PUBLIC_URL in ecs mode', async () => {
    process.env.WORKER_ORCHESTRATOR_MODE = 'docker';
    process.env.ELASTIC_MIN_FREE_RAM_MB = '1800';
    process.env.MAX_WORKER_CONTAINERS = '0';

    const lowRamOrchestrator = new WorkerOrchestrator(db, workerMgr, () => 950);
    expect(await lowRamOrchestrator.ensureCapacityForDemand(3)).toBe(0);
    expect(await lowRamOrchestrator.reserveWorkerSlot({ meetingId: 'meet_oom_guard' })).toBeNull();

    // Verify ECS rejects unreachable localhost control plane URL
    process.env.WORKER_ORCHESTRATOR_MODE = 'ecs';
    process.env.ECS_SUBNETS = 'subnet-111';
    process.env.CONTROL_PLANE_PUBLIC_URL = 'http://localhost:5000';
    const ecsOrchestrator = new WorkerOrchestrator(db, workerMgr);
    await expect(
      ecsOrchestrator.reserveWorkerSlot({ meetingId: 'meet_bad_url' })
    ).rejects.toThrow(/CONTROL_PLANE_PUBLIC_URL/);
  });

  it('enforces real requireUserOrBotAuth in production on /api/workers/*, preserves BUSY reservations against early idle heartbeats, and leaves idleSince intact', async () => {
    process.env.NODE_ENV = 'production';
    process.env.BOT_SERVICE_KEY = 'real-service-key-123';
    const orchestrator = new WorkerOrchestrator(db, workerMgr);
    const app = express();
    app.use(express.json());
    app.use('/api', createHealthRouter(db, workerMgr, orchestrator));

    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = srv.address() as any;
      const base = `http://127.0.0.1:${addr.port}/api`;

      // Unauthenticated registration rejected (401)
      const unauth = await fetch(`${base}/workers/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workerId: 'dyn-w1', endpointUrl: `${base}` }),
      });
      expect(unauth.status).toBe(401);

      // Unreachable internal bridge IP rejected (422)
      const unreachable = await fetch(`${base}/workers/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'real-service-key-123' },
        body: JSON.stringify({ workerId: 'dyn-bad', endpointUrl: 'http://10.0.0.99:3000' }),
      });
      expect(unreachable.status).toBe(422);

      // Authenticated registration with reachable /health probe succeeds (200)
      const reg = await fetch(`${base}/workers/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'real-service-key-123' },
        body: JSON.stringify({ workerId: 'dyn-w1', endpointUrl: `${base}`, maxCapacity: 1 }),
      });
      expect(reg.status).toBe(200);

      // Reserve workerSlot (BUSY) -> immediate early IDLE keepalive MUST NOT wipe active reservation!
      const reservation = await orchestrator.reserveWorkerSlot({ meetingId: 'm_protected' });
      expect(reservation?.workerId).toBe('dyn-w1');

      const earlyIdleHb = await fetch(`${base}/workers/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'real-service-key-123' },
        body: JSON.stringify({ workerId: 'dyn-w1', status: 'IDLE', capacity: 1 }),
      });
      expect(earlyIdleHb.status).toBe(200);
      let w = (await db.getWorkers()).find((item) => item.workerId === 'dyn-w1');
      expect(w?.status).toBe('BUSY');
      expect(w?.activeMeetingId).toBe('m_protected');

      // Release slot cleanly -> repeated IDLE heartbeats keep original idleSince (allowing idle scale-in!)
      await orchestrator.releaseWorkerSlot('dyn-w1', 'm_protected', 'COMPLETED');
      w = (await db.getWorkers()).find((item) => item.workerId === 'dyn-w1');
      const initialIdleSince = w?.metadata?.idleSince;
      expect(initialIdleSince).toBeTruthy();

      await new Promise((r) => setTimeout(r, 25));
      await fetch(`${base}/workers/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'real-service-key-123' },
        body: JSON.stringify({ workerId: 'dyn-w1', status: 'IDLE', capacity: 1 }),
      });
      w = (await db.getWorkers()).find((item) => item.workerId === 'dyn-w1');
      expect(w?.status).toBe('IDLE');
      expect(w?.metadata?.idleSince).toBe(initialIdleSince);

      // Clean OFFLINE shutdown transition
      const offRes = await fetch(`${base}/workers/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'real-service-key-123' },
        body: JSON.stringify({ workerId: 'dyn-w1', status: 'OFFLINE', capacity: 0 }),
      });
      expect(offRes.status).toBe(200);
      w = (await db.getWorkers()).find((item) => item.workerId === 'dyn-w1');
      expect(w?.status).toBe('OFFLINE');
      expect(w?.capacity).toBe(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('prevents pollWorkerHealth() from overwriting a concurrent reserveWorker() call made during an in-flight /health fetch', async () => {
    await db.upsertWorkerHeartbeat({
      workerId: 'race-w1',
      endpointUrl: 'http://10.0.2.50:3000',
      status: 'IDLE',
      capacity: 1,
      maxCapacity: 1,
      lastHeartbeat: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const origFetch = globalThis.fetch;
    let resolveHealth!: (res: Response) => void;
    globalThis.fetch = ((input: string | URL) => {
      const url = String(input);
      if (url === 'http://10.0.2.50:3000/health') {
        return new Promise<Response>((resolve) => {
          resolveHealth = resolve;
        });
      }
      if (url.endsWith('/health') || url.endsWith('/isbusy')) {
        return Promise.resolve(new Response(JSON.stringify({ status: 'offline' }), { status: 503 }));
      }
      return origFetch(input);
    }) as any;

    try {
      const pollPromise = workerMgr.pollWorkerHealth();
      await new Promise((r) => setTimeout(r, 15));
      // Reserve worker WHILE pollWorkerHealth's /health request is still in flight
      const res = await workerMgr.reserveWorker('meet_concurrent_race');
      expect(res?.workerId).toBe('race-w1');

      // Now /health responds stale { isBusy: false } -> MUST NOT overwrite BUSY reservation back to IDLE!
      resolveHealth(new Response(JSON.stringify({ status: 'healthy', isBusy: false }), { status: 200 }));
      await pollPromise;

      const latest = (await db.getWorkers()).find((w) => w.workerId === 'race-w1');
      expect(latest?.status).toBe('BUSY');
      expect(latest?.activeMeetingId).toBe('meet_concurrent_race');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('dispatches multiple due meetings concurrently in ecs mode with 0=unlimited caps and ignores stale worker pinning', async () => {
    process.env.WORKER_ORCHESTRATOR_MODE = 'ecs';
    process.env.ECS_CLUSTER = 'sampark-saathi-workers';
    process.env.ECS_TASK_DEFINITION = 'sampark-meeting-worker';
    process.env.ECS_SUBNETS = 'subnet-111';
    process.env.AWS_REGION = 'ap-south-1';
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_TEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret_test';
    process.env.CONTROL_PLANE_PUBLIC_URL = 'https://notes-api.example.com';
    process.env.MAX_ACTIVE_MEETINGS_PER_USER = '0';
    process.env.MAX_ACTIVE_MEETINGS_PER_TENANT = '0';

    const botMgr = new BotIdentityManager(db);
    const bot1 = await botMgr.registerOrUpdateIdentity(
      {
        platform: 'GOOGLE_MEET',
        displayName: 'Kirsagar minakas',
        email: 'bot1@example.com',
        ownerUserId: 'usr_par',
        organizationId: 'org_par',
        profileDir: '/tmp/old-profile-1',
        assignedWorkerId: 'worker-1',
      },
      'usr_par'
    );
    await botMgr.saveAuthenticatedSession(
      bot1.id,
      'bot1@example.com',
      { cookies: [{ name: 'SID', value: 'secret-bot-cookie-1' }] },
      'usr_par'
    );
    const bot2 = await botMgr.registerOrUpdateIdentity(
      {
        platform: 'GOOGLE_MEET',
        displayName: 'Kirsagarnandini',
        email: 'bot2@example.com',
        ownerUserId: 'usr_par',
        organizationId: 'org_par',
        profileDir: '/tmp/old-profile-2',
        assignedWorkerId: 'worker-2',
      },
      'usr_par'
    );
    await botMgr.saveAuthenticatedSession(
      bot2.id,
      'bot2@example.com',
      { cookies: [{ name: 'SID', value: 'secret-bot-cookie-2' }] },
      'usr_par'
    );
    expect(bot1.id).toBeTruthy();
    expect(bot2.id).toBeTruthy();

    const orchestrator = new WorkerOrchestrator(db, workerMgr);
    const registry = new ProviderRegistry();
    const joinCalls: string[] = [];
    const origFetch = globalThis.fetch;
    let spawnSeq = 0;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers || {}) as Record<string, string>;
      const target = String(headers['x-amz-target'] || headers['X-Amz-Target'] || '');
      if (url.includes('ecs.ap-south-1.amazonaws.com') && target.endsWith('.RunTask')) {
        spawnSeq++;
        const idx = spawnSeq;
        const workerIdMatch = String(init?.body || '').match(/worker-ecs-[a-z0-9-]+/);
        if (workerIdMatch) {
          await orchestrator.registerWorker({
            workerId: workerIdMatch[0],
            endpointUrl: `http://10.0.1.${20 + idx}:3000`,
            containerId: `arn:aws:ecs:ap-south-1:123:task/${idx}`,
          });
        }
        return new Response(JSON.stringify({ tasks: [{ taskArn: `arn:aws:ecs:ap-south-1:123:task/${idx}` }] }), { status: 200 });
      }
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
      }
      if (url.endsWith('/google/join')) {
        joinCalls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return origFetch(input, init);
    }) as any;

    try {
      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, registry, orchestrator);
      const auth = { userId: 'usr_par', email: 'u@example.com', orgId: 'org_par', role: 'ADMIN' as const };
      await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Call 1',
          meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 30,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        auth,
        false
      );
      await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Call 2',
          meetingUrl: 'https://meet.google.com/ddd-eeee-fff',
          timezone: 'UTC',
          botDisplayName: 'Bot',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 30,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        auth,
        false
      );

      const dispatched = await scheduler.tick(new Date(Date.now() + 5000));
      expect(dispatched).toBe(2);
      expect(joinCalls.length).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
