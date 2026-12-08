import express from 'express';
import http from 'node:http';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { validateMeetingUrl } from './services/urlValidator.js';
import { assertTransition, InvalidStateTransitionError, mapLegacyStatusToState } from './services/stateMachine.js';
import { convertZonedDateTimeToUtc, MeetingScheduler } from './services/scheduler.js';
import { DatabaseService } from './database.js';
import { WorkerManager } from './services/workerManager.js';
import { finalizeMeeting, parseCaptionTranscript, parseTranscriptToSegments } from './services/finalization.js';
import { DeepSeekSummarizerService } from './deepseek.js';
import { EmptyRoomGraceController } from './services/gracePeriod.js';
import { signWebhookPayload, verifyWebhookSignature } from './services/security.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createMeetingsRouter } from './routes/meetings.js';

function createTempDb(): { db: DatabaseService; dbPath: string } {
  const dbPath = path.join(os.tmpdir(), `sampark_test_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
  const db = new DatabaseService({ disablePostgres: true, localDbPath: dbPath });
  return { db, dbPath };
}

describe('URL Validation & SSRF Guard', () => {
  it('accepts valid Google Meet, Zoom, and Microsoft Teams HTTPS URLs', () => {
    expect(validateMeetingUrl('https://meet.google.com/abc-defg-hij')).toMatchObject({
      valid: true,
      provider: 'GOOGLE_MEET',
    });
    expect(validateMeetingUrl('https://us02web.zoom.us/j/12345678901')).toMatchObject({
      valid: true,
      provider: 'ZOOM',
    });
    expect(validateMeetingUrl('https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc')).toMatchObject({
      valid: true,
      provider: 'MS_TEAMS',
    });
  });

  it('rejects HTTP, private IPs, localhost, and mismatched providers', () => {
    expect(validateMeetingUrl('http://meet.google.com/abc-defg-hij').valid).toBe(false);
    expect(validateMeetingUrl('https://localhost:3001/google/join').valid).toBe(false);
    expect(validateMeetingUrl('https://169.254.169.254/latest/meta-data').valid).toBe(false);
    expect(validateMeetingUrl('https://user:pass@meet.google.com/abc-defg-hij').valid).toBe(false);
    expect(validateMeetingUrl('https://meet.google.com/abc-defg-hij', 'ZOOM').valid).toBe(false);
  });
});

describe('Meeting Lifecycle State Machine', () => {
  it('allows valid lifecycle transitions and rejects illegal jumps', () => {
    expect(() => assertTransition('m1', 'SCHEDULED', 'QUEUED')).not.toThrow();
    expect(() => assertTransition('m1', 'RECORDING', 'EMPTY_GRACE_PERIOD')).not.toThrow();
    expect(() => assertTransition('m1', 'EMPTY_GRACE_PERIOD', 'RECORDING')).not.toThrow();
    expect(() => assertTransition('m1', 'SCHEDULED', 'COMPLETED')).toThrow(InvalidStateTransitionError);
    expect(() => assertTransition('m1', 'COMPLETED', 'RECORDING')).toThrow(InvalidStateTransitionError);
  });
});

describe('Timezone Conversion', () => {
  it('converts Asia/Kolkata local date/time accurately to UTC', () => {
    const utc = convertZonedDateTimeToUtc('2026-11-27', '10:00', 'Asia/Kolkata');
    expect(utc).toBe('2026-11-27T04:30:00.000Z');
  });
});

describe('Concurrent 3-Meeting Scheduling & Worker Isolation', () => {
  const createdFiles: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.MEETING_BOT_URLS;
    for (const f of createdFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  });

  it('dispatches Meet, Zoom, and Teams concurrently to 3 isolated workers with unique fencing tokens', async () => {
    process.env.MEETING_BOT_URLS = 'http://worker1:3001,http://worker2:3001,http://worker3:3001';
    const { db, dbPath } = createTempDb();
    createdFiles.push(dbPath);
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);

    const dispatchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      dispatchedUrls.push(String(input));
      return new Response(JSON.stringify({ success: true }), { status: 202 });
    });

    const auth = { userId: 'emp-1', orgId: 'org-1', role: 'ADMIN' as const };
    const m1 = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Meeting A (Meet)',
        meetingUrl: 'https://meet.google.com/aaa-bbbb-ccc',
        timezone: 'UTC',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );
    const m2 = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Meeting B (Zoom)',
        meetingUrl: 'https://zoom.us/j/98765432101',
        timezone: 'UTC',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );
    const m3 = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Meeting C (Teams)',
        meetingUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
        timezone: 'UTC',
        botDisplayName: 'Sampark Saathi AI Meeting Assistant',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );

    const count = await scheduler.tick(new Date(Date.now() + 5000));
    expect(count).toBe(3);
    expect(dispatchedUrls).toEqual([
      'http://worker1:3001/google/join',
      'http://worker2:3001/zoom/join',
      'http://worker3:3001/microsoft/join',
    ]);

    const s1 = await db.getSessionById(m1.id);
    const s2 = await db.getSessionById(m2.id);
    const s3 = await db.getSessionById(m3.id);
    expect(new Set([s1?.workerId, s2?.workerId, s3?.workerId]).size).toBe(3);
    expect(new Set([s1?.fencingToken, s2?.fencingToken, s3?.fencingToken]).size).toBe(3);
  });
});

describe('Single Completion Pipeline Idempotency', () => {
  it('allows only one concurrent finalization call to process and summarize a meeting', async () => {
    const { db, dbPath } = createTempDb();
    const auth = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);

    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Idempotency Check',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'UTC',
        botDisplayName: 'Bot',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );

    const summarizeMock = vi.fn().mockResolvedValue({
      companyName: 'TestCo',
      meetingType: 'INTERNAL_SYNC',
      executiveSummary: 'Summary once.',
      participants: [],
      discussionTopics: [],
      speakerDiscussions: [],
      keyDecisions: [],
      actionItems: [],
      commitments: [],
      risksAndChallenges: [],
      importantQuestions: [],
      unresolvedIssues: [],
      slideReferences: [],
    });

    const fakeTranscription = { transcribeWithSegments: vi.fn() } as any;
    const fakeSummarizer = { summarizeMeeting: summarizeMock } as any;

    const [r1, r2, r3] = await Promise.all([
      finalizeMeeting(db, fakeTranscription, fakeSummarizer, {
        meetingId: session.id,
        sourceComponent: 'manual-end',
        providedTranscript: 'Hello team, let us ship on Friday.',
      }),
      finalizeMeeting(db, fakeTranscription, fakeSummarizer, {
        meetingId: session.id,
        sourceComponent: 'audio-upload',
        providedTranscript: 'Hello team, let us ship on Friday.',
      }),
      finalizeMeeting(db, fakeTranscription, fakeSummarizer, {
        meetingId: session.id,
        sourceComponent: 'webhook',
        providedTranscript: 'Hello team, let us ship on Friday.',
      }),
    ]);

    const winners = [r1, r2, r3].filter((r) => !r.alreadyProcessing);
    expect(winners).toHaveLength(1);
    expect(summarizeMock).toHaveBeenCalledTimes(1);

    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  it('generates an intelligent attendance summary when no attendees join without throwing errors', async () => {
    const { db, dbPath } = createTempDb();
    const auth = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);

    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Empty Call Test',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'UTC',
        botDisplayName: 'Bot',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );

    const fakeTranscription = { transcribeWithSegments: vi.fn() } as any;
    const fakeSummarizer = { summarizeMeeting: vi.fn() } as any;

    const result = await finalizeMeeting(db, fakeTranscription, fakeSummarizer, {
      meetingId: session.id,
      sourceComponent: 'manual-end',
      providedTranscript: '',
    });

    expect(result.meeting).toBeDefined();
    expect(result.meeting?.status).toBe('COMPLETED');
    expect(result.meeting?.structuredSummary?.executiveSummary).toContain('No other participants joined');
    expect(result.meeting?.structuredSummary?.discussionTopics[0]?.topic).toContain('No Attendees Joined');

    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  it('reclaims orphaned PROCESSING sessions on manual-end and releases bot identity lease', async () => {
    const { db, dbPath } = createTempDb();
    const { reconcileInterruptedProcessingMeetings } = await import('./services/finalization.js');
    const auth = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);

    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Orphaned Crash Recovery Test',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'UTC',
        botDisplayName: 'Bot',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      auth,
      false
    );

    await db.upsertBotIdentity({
      id: 'bot_orphan_test',
      displayName: 'Orphan Test Bot',
      email: 'bot@example.com',
      platform: 'GOOGLE_MEET',
      authStatus: 'VALID',
      isEnabled: true,
      maxConcurrentSessions: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(await db.claimBotIdentityLease('bot_orphan_test', session.id)).toBe(true);

    // Simulate crash mid-finalization: DB stuck in PROCESSING with no active in-memory task
    expect(await db.claimProcessingLock(session.id, 'audio-upload')).toBe(true);

    const fakeTranscription = { transcribeWithSegments: vi.fn() } as any;
    const fakeSummarizer = {
      summarizeMeeting: vi.fn().mockResolvedValue({
        companyName: 'TestCo',
        meetingType: 'INTERNAL_SYNC',
        executiveSummary: 'Recovered from crash cleanly.',
        participants: [],
        discussionTopics: [],
        speakerDiscussions: [],
        keyDecisions: [],
        actionItems: [],
        commitments: [],
        risksAndChallenges: [],
        importantQuestions: [],
        unresolvedIssues: [],
        slideReferences: [],
      }),
    } as any;

    // 1. Background/automated source cannot immediately steal a fresh (<3m) PROCESSING lock
    const blockedRetry = await finalizeMeeting(db, fakeTranscription, fakeSummarizer, {
      meetingId: session.id,
      sourceComponent: 'audio-upload',
      providedTranscript: 'Team reviewed Q4 deliverables.',
    });
    expect(blockedRetry.alreadyProcessing).toBe(true);

    // 2. Startup reconcile / manual-end reclaims orphaned lock cleanly and releases bot lease
    await db.saveMeeting({
      id: session.id,
      meetingTitle: 'Orphaned Crash Recovery Test',
      meetingUrl: session.meetingUrl,
      platform: 'GOOGLE_MEET',
      status: 'IN_CALL',
      rawTranscript: 'Team reviewed Q4 deliverables and agreed to deploy Friday.',
      captureSource: 'BOT',
      createdAt: session.createdAt,
    });
    const recoveredCount = await reconcileInterruptedProcessingMeetings(
      db,
      fakeTranscription,
      fakeSummarizer,
      path.dirname(dbPath)
    );
    expect(recoveredCount).toBe(1);

    const afterSession = await db.getSessionById(session.id);
    const afterBot = await db.getBotIdentityById('bot_orphan_test');
    expect(afterSession?.state).toBe('COMPLETED');
    expect(afterBot?.activeSessionCount).toBe(0);
    expect(afterBot?.activeSessionId).toBeUndefined();

    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });
});

describe('5-Minute Empty-Room Grace Period Controller', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels grace timer when a human participant returns after 4 minutes', () => {
    const onExpired = vi.fn();
    const onState = vi.fn();
    const grace = new EmptyRoomGraceController(300, onExpired, onState);

    grace.updateHumanCount(2);
    grace.updateHumanCount(0);
    expect(grace.isInGracePeriod()).toBe(true);
    expect(onState).toHaveBeenCalledWith('EMPTY_GRACE_PERIOD');

    vi.advanceTimersByTime(240_000); // 4 minutes
    expect(onExpired).not.toHaveBeenCalled();

    grace.updateHumanCount(1);
    expect(grace.isInGracePeriod()).toBe(false);
    expect(onState).toHaveBeenCalledWith('PARTICIPANT_RETURNED');

    vi.advanceTimersByTime(120_000); // Past original 5 minutes
    expect(onExpired).not.toHaveBeenCalled();
    grace.dispose();
  });

  it('triggers expiration after 5 minutes when nobody returns', () => {
    const onExpired = vi.fn();
    const grace = new EmptyRoomGraceController(300, onExpired);

    grace.updateHumanCount(1);
    grace.updateHumanCount(0);
    vi.advanceTimersByTime(299_999);
    expect(onExpired).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    grace.dispose();
  });
});

describe('Webhook HMAC Signature Verification', () => {
  it('accepts valid HMAC-SHA256 signatures and rejects tampered payloads', () => {
    process.env.BOT_WEBHOOK_SECRET = 'super-secret-key';
    const body = JSON.stringify({ botId: 'meet_123', state: 'IN_MEETING' });
    const sig = signWebhookPayload(body, 'super-secret-key');

    const reqValid: any = { headers: { 'x-webhook-signature': sig }, body: JSON.parse(body), rawBody: body };
    const resValid: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const nextValid = vi.fn();
    verifyWebhookSignature(reqValid, resValid, nextValid);
    expect(nextValid).toHaveBeenCalledTimes(1);

    const reqInvalid: any = { headers: { 'x-webhook-signature': '0000' }, body: JSON.parse(body), rawBody: body };
    const resInvalid: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const nextInvalid = vi.fn();
    verifyWebhookSignature(reqInvalid, resInvalid, nextInvalid);
    expect(nextInvalid).not.toHaveBeenCalled();
    expect(resInvalid.status).toHaveBeenCalledWith(401);

    delete process.env.BOT_WEBHOOK_SECRET;
  });
});

describe('Bot Status Transition & Worker Stop Handling', () => {
  it('preserves uppercase MeetingState values and transitions WAITING_FOR_ADMISSION -> RECORDING -> CANCELLED', async () => {
    expect(mapLegacyStatusToState('RECORDING')).toBe('RECORDING');
    expect(mapLegacyStatusToState('IN_MEETING')).toBe('IN_MEETING');
    expect(() => assertTransition('m_1', 'WAITING_FOR_ADMISSION', 'RECORDING')).not.toThrow();
    expect(() => assertTransition('m_1', 'RECORDING', 'CANCELLED')).not.toThrow();

    const { db, dbPath } = createTempDb();
    await db.initPromise;
    await db.upsertWorkerHeartbeat({
      workerId: 'worker-test',
      status: 'IDLE',
      lastHeartbeat: new Date().toISOString(),
      capacity: 1,
      maxCapacity: 1,
      endpointUrl: 'http://127.0.0.1:3999',
      updatedAt: new Date().toISOString(),
    });
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);
    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Status Transition Test',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'UTC',
        botDisplayName: 'Bot',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { userId: 'u1', orgId: 'default-org', role: 'ADMIN' },
      false
    );

    const reserved = await workerManager.reserveWorker(session.id, 'worker-test');
    expect(reserved?.workerId).toBe('worker-test');
    await db.transitionMeetingState(session.id, 'PREPARING', 'W', 'test', { workerId: 'worker-test' });
    await db.transitionMeetingState(session.id, 'JOINING', 'D', 'test');
    await db.transitionMeetingState(session.id, 'WAITING_FOR_ADMISSION', 'WFA', 'test');

    const app = express();
    app.use(express.json());
    const webhooksRouter = createWebhooksRouter(db, {} as any, {} as any, workerManager);
    const meetingsRouter = createMeetingsRouter(
      db,
      {} as any,
      {} as any,
      { closeBot: vi.fn().mockResolvedValue('') } as any,
      workerManager,
      scheduler,
      { single: () => (_req: any, _res: any, next: any) => next() } as any,
      os.tmpdir()
    );
    app.use('/', webhooksRouter);
    app.use('/api/meetings', meetingsRouter);

    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}`;

    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const patchRes = await fetch(`${url}/v2/meeting/app/bot/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId: session.id, status: ['joined', 'recording'] }),
      });
      expect(patchRes.status).toBe(200);

      const recordedSession = await db.getSessionById(session.id);
      expect(recordedSession?.state).toBe('RECORDING');
      expect(recordedSession?.actualJoinAt).toBeTruthy();

      const stopCalls: string[] = [];
      fetchSpy.mockImplementation(async (input: any, init?: any) => {
        const target = String(input);
        if (target.includes('/google/stop')) {
          stopCalls.push(target);
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return realFetch(input, init);
      });

      const cancelRes = await fetch(`${url}/api/meetings/${session.id}/cancel`, { method: 'POST' });
      expect(cancelRes.status).toBe(200);
      expect(stopCalls).toEqual(['http://127.0.0.1:3999/google/stop']);

      const cancelledSession = await db.getSessionById(session.id);
      expect(cancelledSession?.state).toBe('CANCELLED');
      const workers = await db.getWorkers();
      expect(workers.find((w) => w.workerId === 'worker-test')?.activeMeetingId).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });

  it('deduplicates rolling punctuation/case caption edits and builds clean diarized segments per speaker', () => {
    const raw = [
      'ROHITH KSHETRASAGAR',
      'Hey hi.',
      'ROHITH KSHETRASAGAR',
      "hey, hi, we've",
      'ROHITH KSHETRASAGAR',
      "Hey, hi, we've been testing this.",
      "ROHITH's Assistant has joined",
      'Nandini Kirsagar',
      'Got it.',
      'Nandini Kirsagar',
      'Got it, let us verify the fix.',
      'ROHITH KSHETRASAGAR',
      'Sounds good to me.',
    ].join('\n');

    const cleaned = parseCaptionTranscript(raw);
    const turns = cleaned.split('\n\n');
    expect(turns).toEqual([
      "[ROHITH KSHETRASAGAR] Hey, hi, we've been testing this.",
      '[Nandini Kirsagar] Got it, let us verify the fix.',
      '[ROHITH KSHETRASAGAR] Sounds good to me.',
    ]);

    const flattened = turns.join(' ').replace(
      "[ROHITH KSHETRASAGAR] Hey, hi, we've been testing this.",
      "[ROHITH KSHETRASAGAR] Hey hi. [ROHITH KSHETRASAGAR] hey, hi, we've [ROHITH KSHETRASAGAR] Hey, hi, we've been testing this."
    );
    const segments = parseTranscriptToSegments(flattened);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({
      speakerName: 'ROHITH KSHETRASAGAR',
      speakerId: 'speaker_01',
      text: "Hey, hi, we've been testing this.",
    });
    expect(segments[1]).toMatchObject({
      speakerName: 'Nandini Kirsagar',
      speakerId: 'speaker_02',
      text: 'Got it, let us verify the fix.',
    });
    expect(segments[2]).toMatchObject({
      speakerName: 'ROHITH KSHETRASAGAR',
      speakerId: 'speaker_01',
      text: 'Sounds good to me.',
    });

    // Multi-speaker pinned DOM window should drop older re-emitted bubbles while growing the active turn
    const multiSpeakerPinned = [
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in',
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[ROHITH KSHETRASAGAR] It happens somet.',
      '[ROHITH KSHETRASAGAR] It happens sometime I will show you.',
    ].join('\n\n');
    const multiCleaned = parseCaptionTranscript(multiSpeakerPinned).split('\n\n');
    expect(multiCleaned).toEqual([
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[ROHITH KSHETRASAGAR] It happens sometime I will show you.',
    ]);
  });
});

describe('Caption Reconstruction & Long-Call Summary Guardrails', () => {
  it('strips Meet UI chrome and merges rolling caption windows without losing earlier lines', () => {
    const rollingRaw = [
      'closed_caption\nLive captions\nlanguage\nEnglish (United Kingdom)\nArma Sahar\nWe are testing internal tools.',
      'closed_caption\nLive captions\nArma Sahar\nWe are testing internal tools.\nROHITH KSHETRASAGAR\nOkay sounds good\nsummarize_auto_2\nSummarise captions\nclose\nClose',
      'closed_caption\nLive captions\nROHITH KSHETRASAGAR\nOkay sounds good\nSyeda Saniyya\nLet us start the icebreaker.',
    ].join('\n\n');

    const cleaned = parseCaptionTranscript(rollingRaw);
    expect(cleaned).not.toContain('closed_caption');
    expect(cleaned).not.toContain('Summarise captions');
    expect(cleaned).toContain('Arma Sahar');
    expect(cleaned).toContain('We are testing internal tools.');
    expect(cleaned).toContain('Okay sounds good');
    expect(cleaned).toContain('Let us start the icebreaker.');
  });

  it('instructs DeepSeek to write a proportional multi-paragraph MoM for 1h+ calls (never brief)', async () => {
    const createMock = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              companyName: 'Barabari',
              meetingType: 'INTERNAL_SYNC',
              executiveSummary: 'Comprehensive two-hour session covering tools, onboarding, and roadmap.',
              discussionTopics: [{ topic: 'Tool Testing', details: ['Verified bot join'] }],
              keyDecisions: [],
              actionItems: [],
              risksAndChallenges: [],
            }),
          },
        },
      ],
    });

    const svc = new DeepSeekSummarizerService('test-key');
    (svc as any).client = { chat: { completions: { create: createMock } } };

    await svc.summarizeMeeting('Long Sync', 'Speaker 1 discussed architecture and roadmap.', {
      durationSeconds: 7500,
      segments: Array.from({ length: 120 }, (_, i) => ({
        segmentIndex: i,
        start: i * 60,
        end: i * 60 + 30,
        speakerId: 'speaker_01',
        speakerName: 'Speaker 1',
        text: 'Line',
      })),
    });

    const sentMessages = createMock.mock.calls[0][0].messages;
    expect(sentMessages[0].content).toContain('PROPORTIONAL FULL-CALL DEPTH (~125 minutes)');
    expect(sentMessages[0].content).toContain('NEVER describe it as brief');
    expect(sentMessages[1].content).toContain('Duration: 125 minutes');
    expect(createMock.mock.calls[0][0].max_tokens).toBe(8192);
  });

  it('allows POST /api/meetings/:id/retry (Re-Summarize) on an already COMPLETED meeting', async () => {
    const { db, dbPath } = createTempDb();
    await db.initPromise;
    const workerManager = new WorkerManager(db);
    const scheduler = new MeetingScheduler(db, workerManager);
    const session = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Completed Retry Test',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        timezone: 'UTC',
        botDisplayName: 'Bot',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
      },
      { userId: 'u1', orgId: 'default-org', role: 'ADMIN' },
      false
    );
    await db.transitionMeetingState(session.id, 'PREPARING', 'W', 'test');
    await db.transitionMeetingState(session.id, 'JOINING', 'J', 'test');
    await db.transitionMeetingState(session.id, 'IN_MEETING', 'I', 'test');
    await db.transitionMeetingState(session.id, 'FINALIZING', 'F', 'test');
    await db.transitionMeetingState(session.id, 'COMPLETED', 'C', 'test');
    await db.saveMeeting({
      id: session.id,
      meetingTitle: 'Completed Retry Test',
      meetingUrl: session.meetingUrl,
      platform: 'GOOGLE_MEET',
      status: 'COMPLETED',
      lifecycleState: 'COMPLETED',
      rawTranscript: '[Speaker 1] Discussed Q3 rollout, benchmarks, and action items in detail across the call.',
      captureSource: 'BOT',
      createdAt: new Date().toISOString(),
    });

    const summarizeMock = vi.fn().mockResolvedValue({
      companyName: 'Barabari',
      meetingType: 'INTERNAL_SYNC',
      executiveSummary: 'Fresh updated summary across full meeting.',
      discussionTopics: [{ topic: 'Q3 Rollout', details: ['Benchmarks reviewed'] }],
      keyDecisions: [{ decision: 'Proceed with Q3 rollout' }],
      actionItems: [{ task: 'Run benchmarks', owner: 'Speaker 1', status: 'OPEN' }],
      risksAndChallenges: [],
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/meetings',
      createMeetingsRouter(
        db,
        {} as any,
        { summarizeMeeting: summarizeMock } as any,
        {} as any,
        workerManager,
        scheduler,
        { single: () => (_req: any, _res: any, next: any) => next() } as any,
        os.tmpdir()
      )
    );

    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/meetings/${session.id}/retry`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(summarizeMock).toHaveBeenCalledTimes(1);
      expect(body.meeting?.structuredSummary?.executiveSummary).toBe('Fresh updated summary across full meeting.');
      expect(body.meeting?.structuredSummary?.discussionTopics).toHaveLength(1);
      expect(body.meeting?.transcriptSegments?.length).toBeGreaterThanOrEqual(1);
      expect(body.meeting?.transcriptSegments?.[0]?.speakerName).toBe('Speaker 1');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });

  it('attaches an error listener to pg.Pool so idle Neon ECONNRESET never crashes the process', async () => {
    const prevDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://offline:offline@127.0.0.1:1/offline';
    const dbPath = path.join(os.tmpdir(), `sampark_pool_err_${Date.now()}.json`);
    const db = new DatabaseService({ localDbPath: dbPath });
    try {
      await db.initPromise;
      const pool = (db as any).pool;
      expect(pool).toBeTruthy();
      expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
      expect(() => pool.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
      await pool.end().catch(() => {});
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });

  it('deduplicates rolling punctuation/case caption edits and builds clean diarized segments per speaker', () => {
    const raw = [
      'ROHITH KSHETRASAGAR',
      'Hey hi.',
      'ROHITH KSHETRASAGAR',
      "hey, hi, we've",
      'ROHITH KSHETRASAGAR',
      "Hey, hi, we've been testing this.",
      "ROHITH's Assistant has joined",
      'Nandini Kirsagar',
      'Got it.',
      'Nandini Kirsagar',
      'Got it, let us verify the fix.',
      'ROHITH KSHETRASAGAR',
      'Sounds good to me.',
    ].join('\n');

    const cleaned = parseCaptionTranscript(raw);
    const turns = cleaned.split('\n\n');
    expect(turns).toEqual([
      "[ROHITH KSHETRASAGAR] Hey, hi, we've been testing this.",
      '[Nandini Kirsagar] Got it, let us verify the fix.',
      '[ROHITH KSHETRASAGAR] Sounds good to me.',
    ]);

    const flattened = turns.join(' ').replace(
      "[ROHITH KSHETRASAGAR] Hey, hi, we've been testing this.",
      "[ROHITH KSHETRASAGAR] Hey hi. [ROHITH KSHETRASAGAR] hey, hi, we've [ROHITH KSHETRASAGAR] Hey, hi, we've been testing this."
    );
    const segments = parseTranscriptToSegments(flattened);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({
      speakerName: 'ROHITH KSHETRASAGAR',
      speakerId: 'speaker_01',
      text: "Hey, hi, we've been testing this.",
    });
    expect(segments[1]).toMatchObject({
      speakerName: 'Nandini Kirsagar',
      speakerId: 'speaker_02',
      text: 'Got it, let us verify the fix.',
    });
    expect(segments[2]).toMatchObject({
      speakerName: 'ROHITH KSHETRASAGAR',
      speakerId: 'speaker_01',
      text: 'Sounds good to me.',
    });

    // Multi-speaker pinned DOM window should drop older re-emitted bubbles while growing the active turn
    const multiSpeakerPinned = [
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in',
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[ROHITH KSHETRASAGAR] It happens somet.',
      '[ROHITH KSHETRASAGAR] It happens sometime I will show you.',
    ].join('\n\n');
    const multiCleaned = parseCaptionTranscript(multiSpeakerPinned).split('\n\n');
    expect(multiCleaned).toEqual([
      '[Gayathri Thakur] student they open they stored in it.',
      '[ROHITH KSHETRASAGAR] and agent join in the',
      '[Gayathri Thakur] down',
      '[ROHITH KSHETRASAGAR] It happens sometime I will show you.',
    ]);
  });
});
