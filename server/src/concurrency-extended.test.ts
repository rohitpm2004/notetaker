import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseService } from './database.js';
import { WorkerManager } from './services/workerManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { eventBus, MeetingNotificationEvent } from './services/eventBus.js';

function createTempDb(): { db: DatabaseService; dbPath: string } {
  const dbPath = path.join(os.tmpdir(), `concurrency_test_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
  const db = new DatabaseService({ disablePostgres: true, localDbPath: dbPath });
  return { db, dbPath };
}

describe('Concurrency & Cluster Load Distribution', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.MEETING_BOT_URLS;
    for (const f of tempFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  });

  it('allocates 2 concurrent meetings to worker-1 and worker-2 without collision', async () => {
    process.env.MEETING_BOT_URLS = 'http://localhost:3001,http://localhost:3002';
    const { db, dbPath } = createTempDb();
    tempFiles.push(dbPath);

    const workerManager = new WorkerManager(db);
    await workerManager.seedConfiguredWorkers();

    const dispatched: { meetingId: string; workerUrl: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      return {
        ok: true,
        json: async () => ({ success: true, message: 'Joined' }),
      } as any;
    });

    const scheduler = new MeetingScheduler(db, workerManager, async (session) => {
      const workers = await db.getWorkers();
      const worker = workers.find((w) => w.workerId === session.workerId);
      dispatched.push({ meetingId: session.id, workerUrl: worker?.endpointUrl || '' });
    });

    // Schedule 2 concurrent immediate meetings
    const m1 = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Team Standup Concurrent 1',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        platform: 'GOOGLE_MEET',
        timezone: 'UTC',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        botDisplayName: 'Assistant 1',
      },
      { userId: 'u1', orgId: 'org-test', role: 'ADMIN' },
      true
    );

    const m2 = await scheduler.scheduleMeeting(
      {
        meetingTitle: 'Client Review Concurrent 2',
        meetingUrl: 'https://us02web.zoom.us/j/98765432101',
        platform: 'ZOOM',
        timezone: 'UTC',
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        botDisplayName: 'Assistant 2',
      },
      { userId: 'u2', orgId: 'org-test', role: 'ADMIN' },
      true
    );

    // Run scheduler tick to dispatch both
    await scheduler.tick();

    const s1 = await db.getSessionById(m1.id);
    const s2 = await db.getSessionById(m2.id);

    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    expect(s1?.workerId).toBeTruthy();
    expect(s2?.workerId).toBeTruthy();
    expect(s1?.workerId).not.toBe(s2?.workerId);

    const allocatedWorkers = [s1?.workerId, s2?.workerId].sort();
    expect(allocatedWorkers).toEqual(['worker-1', 'worker-2']);

    // Release worker-1 and verify capacity returns
    await workerManager.releaseWorker(s1!.workerId!, m1.id);
    const workersAfterRelease = await db.getWorkers();
    const released = workersAfterRelease.find((w) => w.workerId === s1!.workerId);
    expect(released?.status).toBe('IDLE');
    expect(released?.capacity).toBe(1);
  });
});

describe('Transcript Segments & Diarization Correction', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  });

  it('saves transcript segments and allows editing speaker name and text', async () => {
    const { db, dbPath } = createTempDb();
    tempFiles.push(dbPath);

    const meetingId = 'test_meet_diarization';
    await db.saveTranscriptSegments(meetingId, [
      {
        segmentIndex: 0,
        speakerId: 'spk_0',
        speakerName: 'Speaker 1',
        start: 0,
        end: 4.5,
        text: 'Hello everyone welcome to the meeting.',
        confidence: 0.95,
      },
      {
        segmentIndex: 1,
        speakerId: 'spk_1',
        speakerName: 'Speaker 2',
        start: 4.6,
        end: 9.0,
        text: 'Thanks. Let us review the action items.',
        confidence: 0.92,
      },
    ]);

    const initial = await db.getTranscriptSegments(meetingId);
    expect(initial).toHaveLength(2);
    expect(initial[0].speakerName).toBe('Speaker 1');

    // Update speaker name to verified user
    const updated = await db.updateTranscriptSegment(meetingId, 0, {
      speakerName: 'Alice Johnson (Product Lead)',
      text: 'Hello everyone, welcome to our engineering sprint review.',
    });

    expect(updated).toBeDefined();
    expect(updated?.speakerName).toBe('Alice Johnson (Product Lead)');
    expect(updated?.text).toBe('Hello everyone, welcome to our engineering sprint review.');

    const reloaded = await db.getTranscriptSegments(meetingId);
    expect(reloaded[0].speakerName).toBe('Alice Johnson (Product Lead)');
    expect(reloaded[1].speakerName).toBe('Speaker 2');
  });
});

describe('SSE Event Bus Reconnection & Ring Buffer Replay', () => {
  it('assigns monotonic IDs and replays missed events to reconnecting clients', () => {
    const writtenData: string[] = [];
    const mockRes: any = {
      writeHead: vi.fn(),
      write: vi.fn((data: string) => writtenData.push(data)),
    };

    // Publish 3 events
    eventBus.publish({
      type: 'MEETING_SCHEDULED',
      meetingId: 'meet_sse_1',
      orgId: 'test-org',
      message: 'Meeting 1 scheduled',
      timestamp: new Date().toISOString(),
    });

    eventBus.publish({
      type: 'RECORDING_STARTED',
      meetingId: 'meet_sse_1',
      orgId: 'test-org',
      message: 'Recording started',
      timestamp: new Date().toISOString(),
    });

    eventBus.publish({
      type: 'RECORDING_COMPLETED',
      meetingId: 'meet_sse_1',
      orgId: 'test-org',
      message: 'Recording completed',
      timestamp: new Date().toISOString(),
    });

    // Client reconnects with lastEventId = 1; should replay events 2 and 3
    const cleanup = eventBus.addSseClient(mockRes, 'test-org', 1);
    expect(mockRes.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({ 'Content-Type': 'text/event-stream' })
    );

    // Verify replay occurred
    const replayed = writtenData.filter((d) => d.startsWith('id: '));
    expect(replayed.length).toBeGreaterThanOrEqual(2);
    cleanup();
  });
});
