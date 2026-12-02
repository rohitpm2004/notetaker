import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { validateMeetingUrl } from './services/urlValidator.js';
import { assertTransition, InvalidStateTransitionError } from './services/stateMachine.js';
import { convertZonedDateTimeToUtc, MeetingScheduler } from './services/scheduler.js';
import { DatabaseService } from './database.js';
import { WorkerManager } from './services/workerManager.js';
import { finalizeMeeting } from './services/finalization.js';
import { EmptyRoomGraceController } from './services/gracePeriod.js';
import { signWebhookPayload, verifyWebhookSignature } from './services/security.js';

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
