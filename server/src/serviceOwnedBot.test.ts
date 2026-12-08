import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { DatabaseService, sanitizeDiagnostics } from './database.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { selectJoinIdentityPolicy } from './services/botIdentityPolicy.js';
import { WorkerManager } from './services/workerManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { CalendarAutoDispatcher } from './services/calendarAutoDispatcher.js';
import { CalendarEventClassifier } from './services/calendarEventClassifier.js';
import { canonicalizeMeetingUrl } from './services/urlValidator.js';
import { RecallMeetingProvider } from './providers/RecallMeetingProvider.js';
import { ProviderRegistry } from './providers/ProviderRegistry.js';
import { NativeGoogleMeetArtifactProvider } from './providers/NativeGoogleMeetArtifactProvider.js';
import { createBotRouter } from './routes/bot.js';
import { createAdminRouter } from './routes/admin.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createCalendarRouter } from './routes/calendar.js';
import { createMeetingsRouter } from './routes/meetings.js';
import { createHealthRouter } from './routes/health.js';
import { finalizeMeeting } from './services/finalization.js';
import { encryptToken, decryptToken } from './services/cryptoService.js';
import { requireUserAuth, requireUserOrBotAuth, verifyWebhookSignature } from './services/security.js';
import { CalendarConnection, CalendarEvent, CreateScheduledMeetingSchema } from './types.js';

describe('Service-Owned AI Meeting Assistant (E2E Architecture Verification)', () => {
  let db: DatabaseService;
  let botMgr: BotIdentityManager;
  let workerMgr: WorkerManager;
  let providerRegistry: ProviderRegistry;
  let tempDbPath: string;

  beforeEach(async () => {
    delete process.env.API_AUTH_TOKEN;
    delete process.env.RECALL_API_KEY;
    delete process.env.RECALL_WEBHOOK_SECRET;
    delete process.env.ENABLE_GOOGLE_MEET_NATIVE_PROVIDER;

    tempDbPath = path.join(os.tmpdir(), `ss-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    db = new DatabaseService({ disablePostgres: true, localDbPath: tempDbPath });
    await db.initPromise;
    botMgr = new BotIdentityManager(db);
    await botMgr.seedDefaultBotIdentities();
    workerMgr = new WorkerManager(db);
    providerRegistry = new ProviderRegistry();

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

  afterEach(() => {
    delete process.env.RECALL_WEBHOOK_SECRET;
    delete process.env.RECALL_API_KEY;
    if (tempDbPath && fs.existsSync(tempDbPath)) {
      fs.unlinkSync(tempDbPath);
    }
  });

  it('enforces strict guest fallback OFF by default and transitions to AUTHENTICATION_REQUIRED', async () => {
    const policy = await db.getOrgPolicy('default-org');
    expect(policy.allowGuestFallback).toBe(false);
    expect(policy.defaultCaptureProvider).toBe('SELF_HOSTED');

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Restricted Call Without Bot',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'Asia/Kolkata',
        botDisplayName: "Rohith's Assistant",
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_rohit', role: 'MEMBER' },
      false
    );

    await scheduler.tick(new Date(Date.now() + 1000));
    const updated = await db.getSessionById(session.id);
    expect(updated?.state).toBe('AUTHENTICATION_REQUIRED');
    expect(updated?.errorCode).toBe('AUTHENTICATION_REQUIRED');
  });

  it('deduplicates multiple employees in the same organizational meeting using iCalUID and canonical URL', async () => {
    const now = new Date().toISOString();
    await db.upsertOrgPolicy({
      orgId: 'default-org',
      defaultCaptureProvider: 'SELF_HOSTED',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
      updatedAt: now,
    });

    const conn1: CalendarConnection = {
      id: 'cal_emp1',
      orgId: 'default-org',
      userId: 'usr_emp1',
      googleSubject: 'sub_1',
      googleEmail: 'rohit@barabari.org',
      encryptedRefreshToken: 'enc1',
      grantedScopes: ['calendar.events.readonly'],
      connectionStatus: 'HEALTHY',
      autoJoinEnabled: true,
      autoJoinPreferences: {
        allowedProviders: ['GOOGLE_MEET'],
        excludePersonalKeywords: [],
        excludePrivateEvents: true,
        requireManualApproval: false,
        botDisplayName: "Rohit's Assistant",
      },
      connectedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const conn2: CalendarConnection = {
      ...conn1,
      id: 'cal_emp2',
      userId: 'usr_emp2',
      googleSubject: 'sub_2',
      googleEmail: 'teammate@barabari.org',
    };
    await db.upsertCalendarConnection(conn1);
    await db.upsertCalendarConnection(conn2);

    const startIso = new Date(Date.now() + 5 * 60_000).toISOString();
    const endIso = new Date(Date.now() + 65 * 60_000).toISOString();

    const baseEvt: Omit<CalendarEvent, 'id' | 'calendarConnectionId' | 'googleEventId'> = {
      orgId: 'default-org',
      googleCalendarId: 'primary',
      googleIcalUid: 'ical-org-sync-123@google.com',
      eventTitle: 'Weekly Product Sync',
      organizer: { email: 'rohit@barabari.org', self: true },
      attendees: [{ email: 'rohit@barabari.org' }, { email: 'teammate@barabari.org' }],
      provider: 'GOOGLE_MEET',
      meetingUrl: 'https://meet.google.com/abc-defg-hij?pli=1',
      scheduledStartAt: startIso,
      scheduledEndAt: endIso,
      eventTimezone: 'Asia/Kolkata',
      eventStatus: 'CONFIRMED',
      visibility: 'default',
      isAllDay: false,
      autoJoinEligible: true,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    await db.upsertCalendarEvent({ ...baseEvt, id: 'evt_1', calendarConnectionId: 'cal_emp1', googleEventId: 'g_1' });
    await db.upsertCalendarEvent({
      ...baseEvt,
      id: 'evt_2',
      calendarConnectionId: 'cal_emp2',
      googleEventId: 'g_2',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
    });

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const dispatcher = new CalendarAutoDispatcher(db, scheduler);
    await dispatcher.processUpcomingCalendarEvents(30);

    const meetings = await db.getAllMeetings('default-org');
    expect(meetings).toHaveLength(1);
    const subscribers = await db.getCalendarSubscribersBySession(meetings[0].id);
    expect(subscribers).toHaveLength(2);
    expect(canonicalizeMeetingUrl('https://meet.google.com/abc-defg-hij/?authuser=0')).toBe(
      'https://meet.google.com/abc-defg-hij'
    );
  });

  it('supports platform-scoped Zoom/Teams identities, Google Login Groups, and group invitations', async () => {
    const zoomBot = await botMgr.registerOrUpdateIdentity(
      {
        id: 'bot_zoom_1',
        displayName: 'Sampark Zoom Bot',
        email: 'zoom-bot@samparksaathi.ai',
        platform: 'ZOOM',
        authType: 'ZOOM_SERVICE_ACCOUNT',
      },
      'admin'
    );
    await botMgr.saveAuthenticatedSession('bot_zoom_1', 'zoom-bot@samparksaathi.ai', { cookies: [{ name: 'zm', value: 'ok' }] }, 'admin');

    const groupBot = await botMgr.registerOrUpdateIdentity(
      {
        id: 'bot_google_group_1',
        displayName: 'Sampark Saathi Workspace Pool',
        email: 'bot1@bots.samparksaathi.ai',
        platform: 'GOOGLE_MEET',
        authType: 'RECALL_LOGIN_GROUP',
        providerLoginGroupId: 'lg_uuid_123',
        maxConcurrentSessions: 30,
      },
      'admin'
    );
    expect(groupBot.authStatus).toBe('VALID');
    expect(zoomBot.platform).toBe('ZOOM');

    const zoomDecision = selectJoinIdentityPolicy({
      provider: 'ZOOM',
      botIdentities: await db.getBotIdentities(),
      workers: [],
      guestModeAllowed: false,
    });
    expect(zoomDecision.mode).toBe('DEDICATED_ACCOUNT');
    expect(zoomDecision.botIdentity?.id).toBe('bot_zoom_1');

    const meetGroupDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      attendees: [{ email: 'assistants@bots.samparksaathi.ai' }],
      assistantGroupEmail: 'assistants@bots.samparksaathi.ai',
      botIdentities: await db.getBotIdentities(),
      workers: [],
      guestModeAllowed: false,
    });
    expect(meetGroupDecision.mode).toBe('DEDICATED_ACCOUNT');
    expect(meetGroupDecision.isInvitedAssistant).toBe(true);
  });

  it('evaluates CalendarEventClassifier joinScope, audienceScope, and recurringPolicy', () => {
    const prefs = {
      allowedProviders: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'] as any,
      excludePersonalKeywords: ['dentist'],
      excludePrivateEvents: true,
      requireManualApproval: false,
      botDisplayName: 'Assistant',
      joinScope: 'ORGANIZED_BY_ME' as const,
      audienceScope: 'INTERNAL_ONLY' as const,
      recurringPolicy: 'SKIP_RECURRING' as const,
    };

    const base = {
      status: 'confirmed',
      start: { dateTime: new Date().toISOString() },
      hangoutLink: 'https://meet.google.com/abc-defg-hij',
      organizer: { email: 'rohit@barabari.org', self: true },
      attendees: [{ email: 'rohit@barabari.org' }, { email: 'colleague@barabari.org' }],
    };

    expect(CalendarEventClassifier.classifyEvent(base, prefs, true, 'rohit@barabari.org').isEligible).toBe(true);
    expect(
      CalendarEventClassifier.classifyEvent(
        { ...base, organizer: { email: 'other@barabari.org', self: false } },
        prefs,
        true,
        'rohit@barabari.org'
      ).isEligible
    ).toBe(false);
    expect(
      CalendarEventClassifier.classifyEvent(
        { ...base, attendees: [{ email: 'rohit@barabari.org' }, { email: 'client@external.com' }] },
        prefs,
        true,
        'rohit@barabari.org'
      ).isEligible
    ).toBe(false);
    expect(
      CalendarEventClassifier.classifyEvent(
        { ...base, recurringEventId: 'series_1' },
        prefs,
        true,
        'rohit@barabari.org'
      ).isEligible
    ).toBe(false);
  });

  it('verifies Recall webhook HMAC, handles waiting room / denial states, deduplication, and dead-letter replay', async () => {
    const secret = 'whsec_' + Buffer.from('super-secret-recall-key-32-bytes!!').toString('base64');
    process.env.RECALL_WEBHOOK_SECRET = secret;

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Employee Absent Call',
        meetingUrl: 'https://meet.google.com/xyz-abcd-efg',
        timezone: 'Asia/Kolkata',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        captureProvider: 'RECALL',
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_rohit', role: 'MEMBER' },
      false
    );
    await db.transitionMeetingState(session.id, 'QUEUED', 'TEST', 'test');
    await db.transitionMeetingState(session.id, 'PREPARING', 'TEST', 'test');
    await db.transitionMeetingState(session.id, 'JOINING', 'TEST', 'test');

    const webhooksRouter = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr, providerRegistry);
    const app = express();
    app.use(express.json());
    app.use('/api/webhooks', webhooksRouter);
    app.use(
      '/api/admin',
      createAdminRouter(db, providerRegistry, async (eventId) => {
        const rec = await db.getWebhookEventById(eventId);
        if (!rec) return { replayed: false };
        const norm = providerRegistry.get('RECALL').normalizeWebhookEvent(rec.payload);
        if (norm) await webhooksRouter.applyNormalizedEvent(norm);
        await db.markWebhookEventProcessed(eventId);
        return { replayed: true };
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as any).port;
      const payload = {
        event: 'bot.in_waiting_room',
        data: {
          data: { code: 'in_waiting_room', sub_code: null, updated_at: '2026-12-01T10:00:00Z' },
          bot: { id: 'recall_bot_1', metadata: { sessionId: session.id } },
        },
      };
      const rawBody = JSON.stringify(payload);
      const msgId = 'msg_123';
      const ts = String(Math.floor(Date.now() / 1000));
      const secretBytes = Buffer.from(secret.slice('whsec_'.length), 'base64');
      const sig = crypto.createHmac('sha256', secretBytes).update(`${msgId}.${ts}.${rawBody}`).digest('base64');

      // Invalid signature rejected with 401
      const badRes = await fetch(`http://127.0.0.1:${port}/api/webhooks/recall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'webhook-id': msgId, 'webhook-timestamp': ts, 'webhook-signature': 'v1,invalid' },
        body: rawBody,
      });
      expect(badRes.status).toBe(401);

      // Valid HMAC transitions session to WAITING_FOR_ADMISSION
      const goodRes = await fetch(`http://127.0.0.1:${port}/api/webhooks/recall`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': msgId,
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${sig}`,
        },
        body: rawBody,
      });
      expect(goodRes.status).toBe(200);
      expect((await db.getSessionById(session.id))?.state).toBe('WAITING_FOR_ADMISSION');

      // Duplicate delivery returns deduplicated: true
      const dupRes = await fetch(`http://127.0.0.1:${port}/api/webhooks/recall`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': msgId,
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${sig}`,
        },
        body: rawBody,
      });
      expect((await dupRes.json()).deduplicated).toBe(true);

      // Denied entry webhook moves to ACCESS_DENIED
      const deniedPayload = {
        event: 'bot.recording_permission_denied',
        data: {
          data: { code: 'recording_permission_denied', sub_code: 'zoom_local_recording_request_denied_by_host', updated_at: '2026-12-01T10:01:00Z' },
          bot: { id: 'recall_bot_1', metadata: { sessionId: session.id } },
        },
      };
      const rawDenied = JSON.stringify(deniedPayload);
      const sigDenied = crypto.createHmac('sha256', secretBytes).update(`msg_124.${ts}.${rawDenied}`).digest('base64');
      await fetch(`http://127.0.0.1:${port}/api/webhooks/recall`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': 'msg_124',
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${sigDenied}`,
        },
        body: rawDenied,
      });
      expect((await db.getSessionById(session.id))?.state).toBe('ACCESS_DENIED');

      // Failed webhook dead-letter queue + admin replay
      await db.recordWebhookEventOnce('dl_evt_1', 'RECALL', 'bot.in_waiting_room', {
        event: 'bot.in_call_not_recording',
        data: { data: { code: 'in_call_not_recording', updated_at: '2026-12-01T10:02:00Z' }, bot: { id: 'recall_bot_1', metadata: { sessionId: session.id } } },
      });
      await db.markWebhookEventFailed('dl_evt_1', 'Simulated transient failure', 2);
      const dlListRes = await fetch(`http://127.0.0.1:${port}/api/admin/webhooks/dead-letter`, {
        headers: { 'x-user-role': 'ADMIN' },
      });
      const dlBody = await dlListRes.json();
      expect(dlBody.events.some((e: any) => e.eventId === 'dl_evt_1' && e.status === 'DEAD_LETTER')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces RBAC role separation between MEMBER employees and ADMIN org admins and gates Native GA provider', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/bot', createBotRouter(botMgr));
    app.use('/api/admin', createAdminRouter(db, providerRegistry, async () => ({ replayed: false })));
    app.use('/api/calendar', createCalendarRouter(db, { syncConnection: async () => ({ syncedCount: 0, syncType: 'FULL' }) } as any, requireUserAuth));

    const nativeProvider = new NativeGoogleMeetArtifactProvider();
    expect(nativeProvider.isConfigured()).toBe(false);
    const recallProvider = new RecallMeetingProvider();
    expect(recallProvider.isConfigured()).toBe(false);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as any).port;
      const memberRes = await fetch(`http://127.0.0.1:${port}/api/bot/identities`, {
        headers: { 'x-user-role': 'MEMBER' },
      });
      expect(memberRes.status).toBe(403);

      const memberAdminRes = await fetch(`http://127.0.0.1:${port}/api/admin/policy`, {
        headers: { 'x-user-role': 'MEMBER' },
      });
      expect(memberAdminRes.status).toBe(403);

      const adminRes = await fetch(`http://127.0.0.1:${port}/api/admin/policy`, {
        headers: { 'x-user-role': 'ADMIN' },
      });
      expect(adminRes.status).toBe(200);
      const adminJson = await adminRes.json();
      expect(adminJson.policy.allowGuestFallback).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves mixed-case speaker captions and ignores exit toasts during finalization', async () => {
    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Caption Preservation Test',
        meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc',
        timezone: 'Asia/Kolkata',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_rohit', role: 'MEMBER' },
      false
    );

    const recDir = path.resolve(process.cwd(), '..', 'bot-engine', 'assets', 'recordings');
    fs.mkdirSync(recDir, { recursive: true });
    const capPath = path.join(recDir, `${session.id}_captions.txt`);
    fs.writeFileSync(
      capPath,
      [
        'language\nEnglish\n\nNandini Kirsagar\nHey hi.',
        'Nandini Kirsagar\nHey hi. Let us discuss the note taker app requirements.',
        'Nandini Kirsagar has left the meeting',
      ].join('\n\n'),
      'utf8'
    );

    try {
      const mockTranscriber = { transcribeWithSegments: async () => ({ text: '', segments: [], isPartial: false }) } as any;
      const mockSummarizer = {
        summarizeMeeting: async () => ({
          companyName: 'Test Org',
          meetingType: 'INTERNAL_SYNC',
          executiveSummary: 'Discussed note taker app requirements.',
          keyDecisions: [],
          actionItems: [],
          risksAndChallenges: [],
        }),
      } as any;

      const res = await finalizeMeeting(db, mockTranscriber, mockSummarizer, {
        meetingId: session.id,
        sourceComponent: 'test-caption-parser',
      });
      expect(res.meeting?.rawTranscript).toContain('[Nandini Kirsagar]');
      expect(res.meeting?.rawTranscript).toContain('Let us discuss the note taker app requirements.');
      expect(res.meeting?.rawTranscript).not.toContain('has left the meeting');
    } finally {
      if (fs.existsSync(capPath)) fs.unlinkSync(capPath);
    }
  });

  it('derives dynamic <LoggedInUser> Assistant names per user (never hardcoded Rohit) and respects explicit invites in hybrid mode', async () => {
    await db.upsertUser({
      id: 'usr_nandini',
      googleId: 'gid_nandini',
      email: 'nandini.kirsagar@example.com',
      displayName: 'Nandini Kirsagar',
      orgId: 'default-org',
      role: 'MEMBER',
    });
    await db.upsertUser({
      id: 'usr_alex',
      googleId: 'gid_alex',
      email: 'alex.johnson@example.com',
      displayName: 'Alex Johnson',
      orgId: 'default-org',
      role: 'MEMBER',
    });

    await db.upsertOrgPolicy({
      orgId: 'default-org',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'GUEST_FIRST_HYBRID',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
      updatedAt: new Date().toISOString(),
    });

    const poolBot = await botMgr.registerOrUpdateIdentity(
      {
        displayName: 'Org Pool Bot 1',
        email: 'poolbot1@acme.com',
        platform: 'GOOGLE_MEET',
      },
      'admin'
    );
    await botMgr.saveAuthenticatedSession(
      poolBot.id,
      'poolbot1@acme.com',
      { cookies: [{ name: 'SID', value: 'valid-cookie' }] },
      'admin'
    );

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);

    const nandiniSession = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Nandini Sync',
        meetingUrl: 'https://meet.google.com/nan-dini-aaa',
        timezone: 'Asia/Kolkata',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_nandini', role: 'MEMBER' },
      false
    );
    expect(nandiniSession.botDisplayName).toBe("Nandini's Assistant");

    const alexSession = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Alex Sync',
        meetingUrl: 'https://meet.google.com/ale-xjoh-bbb',
        timezone: 'Asia/Kolkata',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_alex', role: 'MEMBER' },
      false
    );
    expect(alexSession.botDisplayName).toBe("Alex's Assistant");

    // In GUEST_FIRST_HYBRID, uninvited meetings use guest first even when a VALID dedicated bot exists
    const uninvitedDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      employeeFirstName: 'Nandini',
      botIdentities: await db.getBotIdentities(),
      workers: [],
      guestModeAllowed: true,
      strategy: 'GUEST_FIRST_HYBRID',
    });
    expect(uninvitedDecision.mode).toBe('GUEST_BEST_EFFORT');
    expect(uninvitedDecision.botDisplayName).toBe("Nandini's Assistant");

    // When the dedicated bot IS explicitly invited on the calendar event, go straight to DEDICATED_ACCOUNT
    const invitedDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      attendees: [{ email: 'poolbot1@acme.com' }],
      employeeFirstName: 'Nandini',
      botIdentities: await db.getBotIdentities(),
      workers: [],
      guestModeAllowed: true,
      strategy: 'GUEST_FIRST_HYBRID',
    });
    expect(invitedDecision.mode).toBe('DEDICATED_ACCOUNT');
    expect(invitedDecision.botDisplayName).toBe('Org Pool Bot 1');
  });

  it('escalates blocked guest entry once to dedicated admin bot in GUEST_FIRST_HYBRID and never loops or bypasses host denial', async () => {
    await db.upsertUser({
      id: 'usr_priya',
      googleId: 'gid_priya',
      email: 'priya.sharma@example.com',
      displayName: 'Priya Sharma',
      orgId: 'default-org',
      role: 'MEMBER',
    });

    await db.upsertOrgPolicy({
      orgId: 'default-org',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'GUEST_FIRST_HYBRID',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
      updatedAt: new Date().toISOString(),
    });

    const registered = await botMgr.registerOrUpdateIdentity(
      {
        displayName: 'Org Pool Fallback Bot',
        email: 'fallback@acme.com',
        platform: 'GOOGLE_MEET',
      },
      'admin'
    );
    const dedicated = await botMgr.saveAuthenticatedSession(
      registered.id,
      'fallback@acme.com',
      { cookies: [{ name: 'SID', value: 'fallback-cookie' }] },
      'admin'
    );

    const dispatches: Array<{ botDisplayName?: string; hasCookies: boolean }> = [];
    const mockWorker = http.createServer((req, res) => {
      if (req.url === '/google/join' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          dispatches.push({
            botDisplayName: parsed.name,
            hasCookies: Boolean(parsed.storageState),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockWorker.listen(0, '127.0.0.1', () => resolve()));
    const workerPort = (mockWorker.address() as any).port;

    try {
      const now = new Date().toISOString();
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-1',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${workerPort}`,
        updatedAt: now,
      });
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-2',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${workerPort}`,
        updatedAt: now,
      });

      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
      const webhooks = createWebhooksRouter(
        db,
        {} as any,
        {} as any,
        workerMgr,
        botMgr,
        providerRegistry,
        undefined,
        scheduler
      );

      // Step 1: Priya triggers immediate join -> starts as GUEST_BEST_EFFORT ("Priya's Assistant") without cookies
      const session = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'External Org Locked Call',
          meetingUrl: 'https://meet.google.com/org-lock-ccc',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_priya', role: 'MEMBER' },
        true
      );
      await scheduler.tick();

      let s1 = await db.getSessionById(session.id);
      expect(s1?.identityMode).toBe('GUEST_BEST_EFFORT');
      expect(s1?.botDisplayName).toBe("Priya's Assistant");
      expect(s1?.guestEscalationUsed).toBe(false);
      expect(dispatches).toHaveLength(1);
      expect(dispatches[0]).toEqual({ botDisplayName: "Priya's Assistant", hasCookies: false });

      // Step 2: Host org blocks unsigned guests ("You can't join this video call") -> automatic 1-time escalation
      const guestBlockedEvt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId: session.id,
        state: 'failed',
        error: "Google Meet blocked unsigned guest: You can't join this video call",
      });
      expect(guestBlockedEvt?.nextState).toBe('AUTHENTICATION_REQUIRED');
      await webhooks.applyNormalizedEvent(guestBlockedEvt!);

      let s2 = await db.getSessionById(session.id);
      expect(s2?.guestEscalationUsed).toBe(true);
      expect(s2?.identityMode).toBe('DEDICATED_ACCOUNT');
      expect(s2?.botIdentityId).toBe(dedicated.id);
      expect(dispatches).toHaveLength(2);
      expect(dispatches[1]).toEqual({ botDisplayName: 'Org Pool Fallback Bot', hasCookies: true });

      // Step 3: If the escalated attempt also fails, it MUST NOT loop back or escalate again
      await webhooks.applyNormalizedEvent({
        eventId: 'evt_second_auth_fail',
        source: 'SELF_HOSTED',
        eventType: 'status',
        sessionId: session.id,
        nextState: 'AUTHENTICATION_REQUIRED',
        errorCode: 'AUTHENTICATION_REQUIRED',
        errorMessage: 'Second auth failure',
        rawPayload: {},
      });
      const s3 = await db.getSessionById(session.id);
      expect(s3?.state).toBe('AUTHENTICATION_REQUIRED');
      expect(dispatches).toHaveLength(2);

      // Step 4: Host explicit ACCESS_DENIED on a guest session NEVER bypasses via dedicated bot
      const deniedSession = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Host Explicitly Denied Call',
          meetingUrl: 'https://meet.google.com/hst-deny-ddd',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_priya', role: 'MEMBER' },
        true
      );
      await scheduler.tick();
      await webhooks.applyNormalizedEvent({
        eventId: 'evt_host_denied',
        source: 'SELF_HOSTED',
        eventType: 'status',
        sessionId: deniedSession.id,
        nextState: 'ACCESS_DENIED',
        errorCode: 'ACCESS_DENIED',
        errorMessage: 'Host denied entry',
        rawPayload: {},
      });
      const deniedAfter = await db.getSessionById(deniedSession.id);
      expect(deniedAfter?.state).toBe('ACCESS_DENIED');
      expect(deniedAfter?.guestEscalationUsed).toBe(false);
    } finally {
      await new Promise<void>((resolve) => mockWorker.close(() => resolve()));
    }
  });

  it('prefers another idle worker on escalation and recovers cleanly from 409 closing-worker collisions via PREPARING -> QUEUED', async () => {
    await db.upsertUser({
      id: 'usr_kiran',
      googleId: 'gid_kiran',
      email: 'kiran@example.com',
      displayName: 'Kiran Rao',
      orgId: 'default-org',
      role: 'MEMBER',
    });

    await db.upsertOrgPolicy({
      orgId: 'default-org',
      defaultCaptureProvider: 'SELF_HOSTED',
      joinStrategy: 'GUEST_FIRST_HYBRID',
      allowGuestFallback: true,
      allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
      requireAdminBotApproval: false,
      defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
      updatedAt: new Date().toISOString(),
    });

    const bot = await botMgr.registerOrUpdateIdentity(
      { displayName: 'Org Pool Retry Bot', email: 'retrybot@acme.com', platform: 'GOOGLE_MEET' },
      'admin'
    );
    await botMgr.saveAuthenticatedSession(
      bot.id,
      'retrybot@acme.com',
      { cookies: [{ name: 'SID', value: 'cookie-retry' }] },
      'admin'
    );

    let worker1Calls = 0;
    const worker1Server = http.createServer((req, res) => {
      if (req.url === '/google/join' && req.method === 'POST') {
        worker1Calls++;
        if (worker1Calls === 2) {
          // Simulate 409 while worker-1 Chrome browser is still tearing down
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Another meeting is currently being processed.' }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => worker1Server.listen(0, '127.0.0.1', () => resolve()));
    const port1 = (worker1Server.address() as any).port;

    let worker2Calls = 0;
    const worker2Server = http.createServer((req, res) => {
      if (req.url === '/google/join' && req.method === 'POST') {
        worker2Calls++;
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => worker2Server.listen(0, '127.0.0.1', () => resolve()));
    const port2 = (worker2Server.address() as any).port;

    try {
      const now = new Date().toISOString();
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-1',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${port1}`,
        updatedAt: now,
      });
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-2',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${port2}`,
        updatedAt: now,
      });

      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
      const webhooks = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr, providerRegistry, undefined, scheduler);

      const s = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Escalation Worker Routing Test',
          meetingUrl: 'https://meet.google.com/wrk-rout-eee',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_kiran', role: 'MEMBER' },
        true
      );
      await scheduler.tick();
      expect(worker1Calls).toBe(1);

      const evt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId: s.id,
        state: 'failed',
        error: "Google Meet denied anonymous guest entry (\"You can't join this video call\").",
      });
      await webhooks.applyNormalizedEvent(evt!);

      const escalated = await db.getSessionById(s.id);
      expect(worker2Calls).toBe(1);
      expect(escalated?.workerId).toBe('worker-2');
      expect(escalated?.state).toBe('JOINING');

      // Also verify single-worker 409 reverts cleanly PREPARING -> QUEUED and retries cleanly
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-2',
        status: 'OFFLINE',
        lastHeartbeat: now,
        capacity: 0,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${port2}`,
        updatedAt: now,
      });
      const s2 = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Single Worker 409 Retry Test',
          meetingUrl: 'https://meet.google.com/one-wrkr-fff',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_kiran', role: 'MEMBER' },
        true
      );
      await scheduler.tick(); // hits worker1Calls === 2 -> 409!
      const after409 = await db.getSessionById(s2.id);
      expect(after409?.state).toBe('QUEUED');

      await scheduler.tick(new Date(Date.now() + 20_000)); // worker1Calls === 3 -> 202 Accepted!
      const afterRetry = await db.getSessionById(s2.id);
      expect(afterRetry?.state).toBe('JOINING');
      expect(worker1Calls).toBe(3);
    } finally {
      await new Promise<void>((resolve) => worker1Server.close(() => resolve()));
      await new Promise<void>((resolve) => worker2Server.close(() => resolve()));
    }
  });

  it('supports all 4 join policies (GUEST_ONLY never escalates, AUTHENTICATED_ONLY blocks, GUEST_FIRST skips challenge) and profileDir concurrency=1', async () => {
    await db.upsertUser({
      id: 'usr_maya',
      googleId: 'gid_maya',
      email: 'maya@example.com',
      displayName: 'Maya Verma',
      orgId: 'default-org',
      role: 'MEMBER',
    });

    // 1. profileDir forces maxConcurrentSessions = 1 and forwards userDataDir on /google/join
    const profileBot = await botMgr.registerOrUpdateIdentity(
      {
        displayName: 'Profile Dir Bot',
        email: 'profilebot@acme.com',
        platform: 'GOOGLE_MEET',
        profileDir: '/data/chrome-profiles/bot-1',
        maxConcurrentSessions: 5,
      },
      'admin'
    );
    expect((profileBot as any).profileDir).toBeUndefined();
    expect(profileBot.profileStorageReference).toBeTruthy();
    expect((await db.getBotIdentityById(profileBot.id))?.profileDir).toBe('/data/chrome-profiles/bot-1');
    expect(profileBot.maxConcurrentSessions).toBe(1);

    // Mark bot VALID with profileDir (or storageState) and test single-session lease lock
    await botMgr.saveAuthenticatedSession(
      profileBot.id,
      'profilebot@acme.com',
      { cookies: [{ name: 'SID', value: 'prof-sid' }] },
      'admin'
    );
    expect(await botMgr.claimLease(profileBot.id, 'sess_lock_1')).toBe(true);
    expect(await botMgr.claimLease(profileBot.id, 'sess_lock_2')).toBe(false);
    await botMgr.releaseLeaseBySession('sess_lock_1');

    // 2. AUTHENTICATED_ONLY blocks when no dedicated bot is valid (even if guestModeAllowed=true)
    const authOnlyBlocked = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      employeeFirstName: 'Maya',
      botIdentities: [],
      workers: [],
      guestModeAllowed: true,
      strategy: 'AUTHENTICATED_ONLY',
    });
    expect(authOnlyBlocked.mode).toBe('BLOCKED_AUTH_REQUIRED');

    // 3. GUEST_ONLY picks guest even when valid dedicated bot exists
    const guestOnlyDecision = selectJoinIdentityPolicy({
      provider: 'GOOGLE_MEET',
      employeeFirstName: 'Maya',
      botIdentities: await db.getBotIdentities(),
      workers: [],
      strategy: 'GUEST_ONLY',
    });
    expect(guestOnlyDecision.mode).toBe('GUEST_BEST_EFFORT');
    expect(guestOnlyDecision.botDisplayName).toBe("Maya's Assistant");

    // 4. PATCH /api/admin/policy accepts all 4 canonical modes
    const app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRouter(db, providerRegistry, async () => ({ replayed: false })));
    const adminServer = http.createServer(app);
    await new Promise<void>((resolve) => adminServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const port = (adminServer.address() as any).port;
      for (const mode of ['GUEST_FIRST', 'AUTHENTICATED_FIRST', 'GUEST_ONLY', 'AUTHENTICATED_ONLY'] as const) {
        const res = await fetch(`http://127.0.0.1:${port}/api/admin/policy`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-user-role': 'ADMIN' },
          body: JSON.stringify({ joinStrategy: mode }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.policy.joinStrategy).toBe(mode);
      }
    } finally {
      await new Promise<void>((resolve) => adminServer.close(() => resolve()));
    }

    // 5. Integration: GUEST_ONLY does NOT escalate on GUEST_ACCESS_REJECTED; GUEST_FIRST escalates on GUEST_ACCESS_REJECTED but NOT on GOOGLE_SECURITY_CHALLENGE
    const receivedJoins: Array<{ url?: string; userDataDir?: string; name?: string }> = [];
    const mockWorker = http.createServer((req, res) => {
      if (req.url === '/google/join' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          receivedJoins.push({ url: parsed.url, userDataDir: parsed.userDataDir, name: parsed.name });
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mockWorker.listen(0, '127.0.0.1', () => resolve()));
    const wPort = (mockWorker.address() as any).port;

    try {
      const now = new Date().toISOString();
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-1',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${wPort}`,
        updatedAt: now,
      });
      await db.upsertWorkerHeartbeat({
        workerId: 'worker-2',
        status: 'IDLE',
        lastHeartbeat: now,
        capacity: 1,
        maxCapacity: 1,
        endpointUrl: `http://127.0.0.1:${wPort}`,
        updatedAt: now,
      });

      const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
      const webhooks = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr, providerRegistry, undefined, scheduler);

      // GUEST_ONLY never escalates
      await db.upsertOrgPolicy({
        orgId: 'default-org',
        defaultCaptureProvider: 'SELF_HOSTED',
        joinStrategy: 'GUEST_ONLY',
        allowGuestFallback: true,
        allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
        requireAdminBotApproval: false,
        defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
        updatedAt: now,
      });

      const sGuestOnly = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Guest Only Call',
          meetingUrl: 'https://meet.google.com/gst-only-aaa',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_maya', role: 'MEMBER' },
        true
      );
      await scheduler.tick();
      const rejEvt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId: sGuestOnly.id,
        state: 'failed',
        error: 'GUEST_ACCESS_REJECTED: Sign in required',
      });
      await webhooks.applyNormalizedEvent(rejEvt!);
      const sGuestOnlyAfter = await db.getSessionById(sGuestOnly.id);
      expect(sGuestOnlyAfter?.state).toBe('AUTHENTICATION_REQUIRED');
      expect(sGuestOnlyAfter?.guestEscalationUsed).toBe(false);
      expect(receivedJoins).toHaveLength(1);

      // GUEST_FIRST does NOT escalate on GOOGLE_SECURITY_CHALLENGE
      await db.upsertOrgPolicy({
        orgId: 'default-org',
        defaultCaptureProvider: 'SELF_HOSTED',
        joinStrategy: 'GUEST_FIRST',
        allowGuestFallback: true,
        allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
        requireAdminBotApproval: false,
        defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
        updatedAt: now,
      });

      const sChallenge = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Security Challenge Call',
          meetingUrl: 'https://meet.google.com/sec-chal-bbb',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_maya', role: 'MEMBER' },
        true
      );
      await scheduler.tick();
      const chalEvt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId: sChallenge.id,
        state: 'failed',
        error: 'GOOGLE_SECURITY_CHALLENGE: Verify it is you',
      });
      expect(chalEvt?.nextState).toBe('ORGANIZATION_POLICY_BLOCKED');
      expect(chalEvt?.errorCode).toBe('GOOGLE_SECURITY_CHALLENGE');
      await webhooks.applyNormalizedEvent(chalEvt!);
      const sChallengeAfter = await db.getSessionById(sChallenge.id);
      expect(sChallengeAfter?.state).toBe('ORGANIZATION_POLICY_BLOCKED');
      expect(sChallengeAfter?.guestEscalationUsed).toBe(false);

      // GUEST_FIRST DOES escalate once on GUEST_ACCESS_REJECTED and forwards userDataDir from profileDir
      const sEscalate = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Escalate With ProfileDir Call',
          meetingUrl: 'https://meet.google.com/esc-prof-ccc',
          timezone: 'Asia/Kolkata',
          botDisplayName: 'Sampark Saathi AI Meeting Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_maya', role: 'MEMBER' },
        true
      );
      await scheduler.tick();
      const escEvt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
        botId: sEscalate.id,
        state: 'failed',
        error: 'GUEST_ACCESS_REJECTED: You cannot join as guest',
      });
      await webhooks.applyNormalizedEvent(escEvt!);
      const sEscalateAfter = await db.getSessionById(sEscalate.id);
      expect(sEscalateAfter?.guestEscalationUsed).toBe(true);
      expect(sEscalateAfter?.botIdentityId).toBe(profileBot.id);
      expect(receivedJoins[receivedJoins.length - 1].userDataDir).toBe('/data/chrome-profiles/bot-1');
    } finally {
      await new Promise<void>((resolve) => mockWorker.close(() => resolve()));
    }
  });

  it('classifies infrastructure vs Meet-policy taxonomy, sanitizes diagnostics, maps waiting_for_admission, and computes /api/admin/join-metrics', async () => {
    const provider = providerRegistry.get('SELF_HOSTED');

    // Infrastructure failures MUST remain FAILED with exact errorCode (never Meet access refusal)
    for (const code of [
      'CHROME_START_FAILURE',
      'CDP_CONNECTION_FAILURE',
      'DOCKER_WORKER_UNHEALTHY',
      'AUDIO_INITIALIZATION_FAILURE',
      'RECORDING_INITIALIZATION_FAILURE',
    ] as const) {
      const evt = provider.normalizeWebhookEvent({
        botId: 'meet_infra_1',
        state: 'failed',
        error: `${code}: simulated worker timeout during startup`,
        diagnostics: {
          stage: 'launch',
          cookies: [{ name: 'SID', value: 'SECRET_COOKIE' }],
          accessToken: 'SECRET_TOKEN',
          password: 'SECRET_PASSWORD',
          nested: { refreshToken: 'SECRET_REFRESH', detail: 'cdp socket closed' },
        },
      });
      expect(evt?.nextState).toBe('FAILED');
      expect(evt?.errorCode).toBe(code);
      expect(evt?.diagnostics).toBeDefined();
    }

    // Meet-policy taxonomy
    const challengeEvt = provider.normalizeWebhookEvent({
      botId: 'meet_tax_1',
      state: 'failed',
      error: 'GOOGLE_SECURITY_CHALLENGE: captcha prompt',
    });
    expect(challengeEvt?.nextState).toBe('ORGANIZATION_POLICY_BLOCKED');
    expect(challengeEvt?.errorCode).toBe('GOOGLE_SECURITY_CHALLENGE');

    const signInEvt = provider.normalizeWebhookEvent({
      botId: 'meet_tax_2',
      state: 'failed',
      error: 'requires_sign_in',
    });
    expect(signInEvt?.nextState).toBe('AUTHENTICATION_REQUIRED');
    expect(signInEvt?.errorCode).toBe('AUTHENTICATION_REQUIRED');

    const timeoutEvt = provider.normalizeWebhookEvent({
      botId: 'meet_tax_3',
      state: 'failed',
      error: 'GUEST_ADMISSION_TIMEOUT: Lobby wait exceeded 180s',
    });
    expect(timeoutEvt?.nextState).toBe('ADMISSION_TIMEOUT');
    expect(timeoutEvt?.errorCode).toBe('GUEST_ADMISSION_TIMEOUT');

    // Diagnostic sanitization strips cookies/tokens/passwords before saving
    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const webhooks = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr, providerRegistry, undefined, scheduler);

    const makeSession = async (title: string, url: string) =>
      scheduler.scheduleMeeting(
        {
          meetingTitle: title,
          meetingUrl: url,
          timezone: 'UTC',
          botDisplayName: 'Assistant',
          maxDurationMinutes: 30,
          emptyGraceSeconds: 120,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'default-org', userId: 'usr_metrics', role: 'ADMIN' },
        false
      );

    // 1. Guest waiting_for_admission via PATCH /v2/meeting/app/bot/status -> ADMISSION_TIMEOUT with sanitized diagnostics
    const sWaitTimeout = await makeSession('Wait Timeout Call', 'https://meet.google.com/met-wait-aaa');
    await db.updateSessionIdentityAllocation(sWaitTimeout.id, { identityMode: 'GUEST_BEST_EFFORT' });
    await db.transitionMeetingState(sWaitTimeout.id, 'QUEUED', 'TEST', 'test');
    await db.transitionMeetingState(sWaitTimeout.id, 'PREPARING', 'TEST', 'test');
    await db.transitionMeetingState(sWaitTimeout.id, 'JOINING', 'TEST', 'test');

    const app = express();
    app.use(express.json());
    app.use('/api/webhooks', webhooks);
    app.use('/api/admin', createAdminRouter(db, providerRegistry, async () => ({ replayed: false })));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const port = (server.address() as any).port;
      await fetch(`http://127.0.0.1:${port}/api/webhooks/v2/meeting/app/bot/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botId: sWaitTimeout.id,
          status: ['processing', 'waiting_for_admission'],
          diagnostics: {
            stage: 'lobby',
            cookies: ['SID=leaked'],
            token: 'Bearer leaked',
            password: 'pw',
          },
        }),
      });
      const afterWait = await db.getSessionById(sWaitTimeout.id);
      expect(afterWait?.state).toBe('WAITING_FOR_ADMISSION');
      const diagJson = JSON.stringify(afterWait?.diagnostics || {});
      expect(diagJson).toContain('lobby');
      expect(diagJson).not.toContain('leaked');
      expect(diagJson).not.toContain('cookies');
      expect(diagJson).not.toContain('token');
      expect(diagJson).not.toContain('password');

      await webhooks.applyNormalizedEvent(
        provider.normalizeWebhookEvent({
          botId: sWaitTimeout.id,
          state: 'failed',
          error: 'GUEST_ADMISSION_TIMEOUT: Lobby timeout',
        })!
      );

      // 2. Guest direct admitted/completed
      const sGuestOk = await makeSession('Guest OK', 'https://meet.google.com/met-gsta-bbb');
      await db.updateSessionIdentityAllocation(sGuestOk.id, { identityMode: 'GUEST_BEST_EFFORT' });
      await db.transitionMeetingState(sGuestOk.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sGuestOk.id, 'JOINING', 'T', 't');
      await db.transitionMeetingState(sGuestOk.id, 'COMPLETED', 'T', 't').catch(async () => {
        await db.transitionMeetingState(sGuestOk.id, 'IN_MEETING', 'T', 't');
        await db.transitionMeetingState(sGuestOk.id, 'FINALIZING', 'T', 't');
        await db.transitionMeetingState(sGuestOk.id, 'PROCESSING', 'T', 't');
        await db.transitionMeetingState(sGuestOk.id, 'COMPLETED', 'T', 't');
      });

      // 3. Authenticated joined
      const sAuthOk = await makeSession('Auth OK', 'https://meet.google.com/met-auth-ccc');
      await db.updateSessionIdentityAllocation(sAuthOk.id, { identityMode: 'DEDICATED_ACCOUNT' });
      await db.transitionMeetingState(sAuthOk.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sAuthOk.id, 'JOINING', 'T', 't');
      await db.transitionMeetingState(sAuthOk.id, 'IN_MEETING', 'T', 't', { actualJoinAt: new Date().toISOString() });

      // 4. Guest rejected
      const sRej = await makeSession('Guest Rejected', 'https://meet.google.com/met-reja-ddd');
      await db.updateSessionIdentityAllocation(sRej.id, { identityMode: 'GUEST_BEST_EFFORT' });
      await db.transitionMeetingState(sRej.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sRej.id, 'JOINING', 'T', 't');
      await webhooks.applyNormalizedEvent(
        provider.normalizeWebhookEvent({
          botId: sRej.id,
          state: 'failed',
          error: "GUEST_ACCESS_REJECTED: You can't join this video call",
        })!
      );

      // 5. Security challenge
      const sSec = await makeSession('Sec Challenge', 'https://meet.google.com/met-seca-eee');
      await db.transitionMeetingState(sSec.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sSec.id, 'JOINING', 'T', 't');
      await webhooks.applyNormalizedEvent(
        provider.normalizeWebhookEvent({
          botId: sSec.id,
          state: 'failed',
          error: 'GOOGLE_SECURITY_CHALLENGE: captcha',
        })!
      );

      // 6. Browser/CDP failure
      const sCdp = await makeSession('CDP Fail', 'https://meet.google.com/met-cdpa-fff');
      await db.transitionMeetingState(sCdp.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sCdp.id, 'JOINING', 'T', 't');
      await webhooks.applyNormalizedEvent(
        provider.normalizeWebhookEvent({
          botId: sCdp.id,
          state: 'failed',
          error: 'CDP_CONNECTION_FAILURE: DevTools disconnected',
        })!
      );

      // 7. Docker/Audio failure
      const sAud = await makeSession('Audio Fail', 'https://meet.google.com/met-auda-ggg');
      await db.transitionMeetingState(sAud.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sAud.id, 'JOINING', 'T', 't');
      await webhooks.applyNormalizedEvent(
        provider.normalizeWebhookEvent({
          botId: sAud.id,
          state: 'failed',
          error: 'AUDIO_INITIALIZATION_FAILURE: PulseAudio sink missing',
        })!
      );

      // 8. Host denied
      const sDenied = await makeSession('Host Denied', 'https://meet.google.com/met-dena-hhh');
      await db.transitionMeetingState(sDenied.id, 'QUEUED', 'T', 't');
      await db.transitionMeetingState(sDenied.id, 'JOINING', 'T', 't');
      await webhooks.applyNormalizedEvent({
        eventId: 'evt_den_008',
        source: 'SELF_HOSTED',
        eventType: 'status',
        sessionId: sDenied.id,
        nextState: 'ACCESS_DENIED',
        errorCode: 'ACCESS_DENIED',
        errorMessage: 'Host denied',
        rawPayload: {},
      });

      const metricsRes = await fetch(`http://127.0.0.1:${port}/api/admin/join-metrics`, {
        headers: { 'x-user-role': 'ADMIN' },
      });
      expect(metricsRes.status).toBe(200);
      const metrics = await metricsRes.json();
      expect(metrics.guestDirectOrAdmitted).toBe(1);
      expect(metrics.guestWaitingTimedOut).toBe(1);
      expect(metrics.guestAccessRejected).toBe(1);
      expect(metrics.authenticatedJoined).toBe(1);
      expect(metrics.securityChallenges).toBe(1);
      expect(metrics.browserOrCdpFailures).toBe(1);
      expect(metrics.dockerOrAudioFailures).toBe(1);
      expect(metrics.hostDenied).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('distinguishes HOST_DENIED from GUEST_ACCESS_REJECTED, allows WAITING_FOR_ADMISSION -> RECORDING/AUTHENTICATION_REQUIRED, and redacts inline token values', async () => {
    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const webhooks = createWebhooksRouter(db, {} as any, {} as any, workerMgr, botMgr, providerRegistry, undefined, scheduler);

    // 1. HOST_DENIED never maps to GUEST_ACCESS_REJECTED or triggers fallback
    const hostDeniedEvt = providerRegistry.get('SELF_HOSTED').normalizeWebhookEvent({
      botId: 'meet_host_deny_1',
      state: 'failed',
      error: 'HOST_DENIED: Someone in the call denied your request to join.',
    });
    expect(hostDeniedEvt?.nextState).toBe('ACCESS_DENIED');
    expect(hostDeniedEvt?.errorCode).toBe('HOST_DENIED');

    // 2. WAITING_FOR_ADMISSION -> RECORDING succeeds cleanly
    const sWait = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Wait Then Admitted',
        meetingUrl: 'https://meet.google.com/wai-trcd-iii',
        timezone: 'Asia/Kolkata',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 60,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { orgId: 'default-org', userId: 'usr_rohit', role: 'MEMBER' },
      false
    );
    await db.transitionMeetingState(sWait.id, 'PREPARING', 'TEST', 'test');
    await db.transitionMeetingState(sWait.id, 'JOINING', 'TEST', 'test');
    await db.transitionMeetingState(sWait.id, 'WAITING_FOR_ADMISSION', 'TEST', 'test');
    await webhooks.applyNormalizedEvent({
      eventId: 'evt_wait_rec_1',
      source: 'SELF_HOSTED',
      eventType: 'status',
      sessionId: sWait.id,
      nextState: 'RECORDING',
      rawPayload: {},
    });
    expect((await db.getSessionById(sWait.id))?.state).toBe('RECORDING');

    // 3. Inline secrets in diagnostic string values & new sensitive keys are scrubbed
    const scrubbed = sanitizeDiagnostics({
      detail: 'Auth failed with Bearer abc123.def.ghi and SID=secret123',
      nested: { jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.sig', ok: true },
      consoleErrors: ['token=my_secret_tok', 'jwt=eyJhbGciOiJIUzI1NiJ9.payload123.sig456'],
    });
    expect(JSON.stringify(scrubbed)).not.toContain('abc123.def.ghi');
    expect(JSON.stringify(scrubbed)).not.toContain('secret123');
    expect(JSON.stringify(scrubbed)).not.toContain('my_secret_tok');
    expect(JSON.stringify(scrubbed)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect((scrubbed.nested as any).jwt).toBeUndefined();
    expect((scrubbed.nested as any).ok).toBe(true);
  });

  it('accepts manual dispatch payload with empty botEmail or blank title and defaults guest name cleanly', () => {
    const parsed = CreateScheduledMeetingSchema.safeParse({
      meetingUrl: 'https://meet.google.com/vtq-mspu-oat',
      meetingTitle: 'bot1',
      botDisplayName: "ROHITH's Assistant",
      botEmail: '',
      timezone: 'Asia/Kolkata',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.botEmail).toBeUndefined();
      expect(parsed.data.meetingTitle).toBe('bot1');
      expect(parsed.data.botDisplayName).toBe("ROHITH's Assistant");
    }

    const parsedBlankTitle = CreateScheduledMeetingSchema.safeParse({
      meetingUrl: 'https://meet.google.com/vtq-mspu-oat',
      meetingTitle: '   ',
      botEmail: '   ',
    });
    expect(parsedBlankTitle.success).toBe(true);
    if (parsedBlankTitle.success) {
      expect(parsedBlankTitle.data.meetingTitle).toBe('Instant Meeting');
      expect(parsedBlankTitle.data.botEmail).toBeUndefined();
    }
  });

  it('hardens production auth, crypto key rotation, webhook/bot auth, and cross-org meeting isolation', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevApiToken = process.env.API_AUTH_TOKEN;
    const prevBotKey = process.env.BOT_SERVICE_KEY;
    const prevWebhookSecret = process.env.BOT_WEBHOOK_SECRET;
    const prevOauthKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
    const prevCalKey = process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
    const prevLegacyMigration = process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION;

    const scheduler = new MeetingScheduler(db, workerMgr, undefined, botMgr, providerRegistry);
    const mockTranscriber = { transcribeWithSegments: async () => ({ text: 'hello', segments: [], isPartial: false }) } as any;
    const mockSummarizer = {
      summarizeMeeting: async () => ({
        companyName: 'Test Org',
        meetingType: 'INTERNAL_SYNC',
        executiveSummary: 'Summary',
        keyDecisions: [],
        actionItems: [],
        risksAndChallenges: [],
      }),
    } as any;
    const upload = multer({ dest: os.tmpdir() });
    const app = express();
    app.use(express.json());
    app.get('/__test/user-auth', requireUserAuth, (req, res) => res.json({ auth: req.auth }));
    app.post('/__test/webhook', verifyWebhookSignature, (_req, res) => res.json({ ok: true }));
    app.post('/__test/user-or-bot', requireUserOrBotAuth, (req, res) => res.json({ auth: req.auth }));
    app.use(
      '/api/meetings',
      createMeetingsRouter(db, mockTranscriber, mockSummarizer, {} as any, workerMgr, scheduler, upload, os.tmpdir())
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    try {
      // 1. Legacy token encrypted in dev decrypts after CALENDAR_TOKEN_ENCRYPTION_KEY is configured, and new tokens use new key
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      delete process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
      process.env.NODE_ENV = 'test';
      const legacyEncrypted = encryptToken('refresh-token-legacy-123');

      process.env.NODE_ENV = 'production';
      expect(() => encryptToken('should-throw-without-key')).toThrow();

      process.env.CALENDAR_TOKEN_ENCRYPTION_KEY = 'prod-calendar-key-32-bytes-minimum!!';
      const newEncrypted = encryptToken('refresh-token-new-456');
      expect(decryptToken(newEncrypted)).toBe('refresh-token-new-456');
      expect(decryptToken(legacyEncrypted)).toBe('refresh-token-legacy-123');

      process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION = 'false';
      expect(() => decryptToken(legacyEncrypted)).toThrow();
      delete process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION;

      // 2. requireUserAuth rejects unauthenticated x-user-role: ADMIN in NODE_ENV=production (401), even if API_AUTH_TOKEN is unset
      delete process.env.API_AUTH_TOKEN;
      const prodUnauthRes = await fetch(`http://127.0.0.1:${port}/__test/user-auth`, {
        headers: { 'x-user-role': 'ADMIN', 'x-org-id': 'org-evil' },
      });
      expect(prodUnauthRes.status).toBe(401);

      process.env.API_AUTH_TOKEN = 'prod-api-secret';
      const prodValidTokenRes = await fetch(`http://127.0.0.1:${port}/__test/user-auth`, {
        headers: { Authorization: 'Bearer prod-api-secret', 'x-org-id': 'org-evil', 'x-user-role': 'MEMBER' },
      });
      expect(prodValidTokenRes.status).toBe(200);
      expect(await prodValidTokenRes.json()).toEqual({
        auth: { userId: 'service-api', orgId: 'default-org', role: 'ADMIN' },
      });

      // 3. verifyWebhookSignature accepts x-sa-api-key and requireUserOrBotAuth guards /:id/audio in production
      process.env.BOT_SERVICE_KEY = 'bot-service-secret-xyz';
      process.env.BOT_WEBHOOK_SECRET = 'bot-hmac-secret-xyz';

      const webhookBadKey = await fetch(`http://127.0.0.1:${port}/__test/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'wrong-key' },
        body: JSON.stringify({ event: 'status' }),
      });
      expect(webhookBadKey.status).toBe(401);

      const webhookGoodKey = await fetch(`http://127.0.0.1:${port}/__test/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sa-api-key': 'bot-service-secret-xyz' },
        body: JSON.stringify({ event: 'status' }),
      });
      expect(webhookGoodKey.status).toBe(200);

      const audioUnauth = await fetch(`http://127.0.0.1:${port}/api/meetings/any_id/audio`, {
        method: 'POST',
      });
      expect(audioUnauth.status).toBe(401);

      const audioBadBotKey = await fetch(`http://127.0.0.1:${port}/api/meetings/any_id/audio`, {
        method: 'POST',
        headers: { 'x-sa-api-key': 'wrong' },
      });
      expect(audioBadBotKey.status).toBe(401);

      // Valid bot key passes requireUserOrBotAuth and reaches route handler (400 missing audio file)
      const audioGoodBotKey = await fetch(`http://127.0.0.1:${port}/api/meetings/any_id/audio`, {
        method: 'POST',
        headers: { 'x-sa-api-key': 'bot-service-secret-xyz' },
      });
      expect(audioGoodBotKey.status).toBe(400);

      // 4. Cross-org access to /:id/transcript (and /:id even from default-org) returns 404
      process.env.NODE_ENV = 'test';
      delete process.env.API_AUTH_TOKEN;

      const orgAlphaSession = await scheduler.scheduleMeeting(
        {
          meetingTitle: 'Alpha Secret Sync',
          meetingUrl: 'https://meet.google.com/alp-hase-crt',
          timezone: 'UTC',
          botDisplayName: 'Assistant',
          maxDurationMinutes: 60,
          emptyGraceSeconds: 300,
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        { orgId: 'org-alpha', userId: 'usr_alpha', role: 'ADMIN' },
        false
      );

      const crossOrgTranscriptDefault = await fetch(
        `http://127.0.0.1:${port}/api/meetings/${orgAlphaSession.id}/transcript`,
        { headers: { 'x-org-id': 'default-org' } }
      );
      expect(crossOrgTranscriptDefault.status).toBe(404);

      const crossOrgTranscriptBeta = await fetch(
        `http://127.0.0.1:${port}/api/meetings/${orgAlphaSession.id}/transcript`,
        { headers: { 'x-org-id': 'org-beta' } }
      );
      expect(crossOrgTranscriptBeta.status).toBe(404);

      const crossOrgGetDefault = await fetch(`http://127.0.0.1:${port}/api/meetings/${orgAlphaSession.id}`, {
        headers: { 'x-org-id': 'default-org' },
      });
      expect(crossOrgGetDefault.status).toBe(404);

      const sameOrgTranscript = await fetch(
        `http://127.0.0.1:${port}/api/meetings/${orgAlphaSession.id}/transcript`,
        { headers: { 'x-org-id': 'org-alpha' } }
      );
      expect(sameOrgTranscript.status).toBe(200);

      // 5. Production route guards: /simulate (403), /workers/health (401), /bot/google-account* (403/400), calendar ownership (404/403/200)
      app.use('/api', createHealthRouter(db, workerMgr));
      app.use('/api/bot', createBotRouter(botMgr));
      app.use(
        '/api/calendar',
        createCalendarRouter(db, { syncConnection: async () => ({ syncedCount: 0, syncType: 'FULL' }) } as any, requireUserAuth)
      );

      await db.upsertCalendarConnection({
        id: 'cal_owner_1',
        orgId: 'org-alpha',
        userId: 'usr_owner',
        googleSubject: 'sub_owner',
        googleEmail: 'owner@alpha.org',
        encryptedRefreshToken: 'enc',
        grantedScopes: ['calendar.events.readonly'],
        connectionStatus: 'HEALTHY',
        autoJoinEnabled: true,
        autoJoinPreferences: {
          allowedProviders: ['GOOGLE_MEET'],
          excludePersonalKeywords: [],
          excludePrivateEvents: true,
          requireManualApproval: false,
          botDisplayName: 'Assistant',
        },
        connectedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      expect((await fetch(`http://127.0.0.1:${port}/api/calendar/connections/cal_owner_1`, { method: 'DELETE', headers: { 'x-org-id': 'org-beta', 'x-user-id': 'usr_other', 'x-user-role': 'ADMIN' } })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/api/calendar/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'x-org-id': 'org-alpha', 'x-user-id': 'usr_other', 'x-user-role': 'MEMBER' }, body: JSON.stringify({ connectionId: 'cal_owner_1', autoJoinEnabled: false }) })).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/calendar/sync/cal_owner_1`, { method: 'POST', headers: { 'x-org-id': 'org-alpha', 'x-user-id': 'usr_other', 'x-user-role': 'MEMBER' } })).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/calendar/sync/cal_owner_1`, { method: 'POST', headers: { 'x-org-id': 'org-alpha', 'x-user-id': 'usr_owner', 'x-user-role': 'MEMBER' } })).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/api/bot/google-account`, { headers: { 'x-user-role': 'MEMBER' } })).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/bot/google-account/verify`, { method: 'POST', headers: { 'x-user-role': 'MEMBER' } })).status).toBe(403);

      process.env.NODE_ENV = 'production';
      delete process.env.API_AUTH_TOKEN;
      expect((await fetch(`http://127.0.0.1:${port}/api/workers/health`)).status).toBe(401);

      process.env.API_AUTH_TOKEN = 'prod-api-secret';
      expect((await fetch(`http://127.0.0.1:${port}/api/meetings/simulate`, { method: 'POST', headers: { Authorization: 'Bearer prod-api-secret' } })).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/api/bot/google-account/login`, { method: 'POST', headers: { Authorization: 'Bearer prod-api-secret' } })).status).toBe(400);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevApiToken === undefined) delete process.env.API_AUTH_TOKEN;
      else process.env.API_AUTH_TOKEN = prevApiToken;
      if (prevBotKey === undefined) delete process.env.BOT_SERVICE_KEY;
      else process.env.BOT_SERVICE_KEY = prevBotKey;
      if (prevWebhookSecret === undefined) delete process.env.BOT_WEBHOOK_SECRET;
      else process.env.BOT_WEBHOOK_SECRET = prevWebhookSecret;
      if (prevOauthKey === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY;
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = prevOauthKey;
      if (prevCalKey === undefined) delete process.env.CALENDAR_TOKEN_ENCRYPTION_KEY;
      else process.env.CALENDAR_TOKEN_ENCRYPTION_KEY = prevCalKey;
      if (prevLegacyMigration === undefined) delete process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION;
      else process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION = prevLegacyMigration;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
