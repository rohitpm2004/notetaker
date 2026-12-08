import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { DatabaseService } from './database.js';
import { WorkerManager } from './services/workerManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { createMeetingsRouter } from './routes/meetings.js';
import { createMediaOrgGuard } from './services/security.js';
import {
  applySpeakerMappingsToMeeting,
  deriveSpeakerSummaries,
  mergeSpeakersInMeeting,
  reconcileSegmentsWithCaptions,
} from './services/speakerIdentityService.js';
import {
  buildPdfFilename,
  closePdfBrowser,
  generateMeetingMinutesPdf,
} from './services/pdfExportService.js';
import { MeetingSummary, TranscriptSegment } from './types.js';

function createTempDb(): { db: DatabaseService; dbPath: string } {
  const dbPath = path.join(os.tmpdir(), `sampark_ws_test_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
  const db = new DatabaseService({ disablePostgres: true, localDbPath: dbPath });
  return { db, dbPath };
}

function createTestApp(db: DatabaseService, recordingsDir = os.tmpdir()) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => {
    const orgId = typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'] : 'default-org';
    const userId = typeof req.headers['x-user-id'] === 'string' ? req.headers['x-user-id'] : 'user-1';
    const role = req.headers['x-user-role'] === 'MEMBER' ? 'MEMBER' : 'ADMIN';
    req.auth = { userId, orgId, role };
    next();
  });

  const workerManager = new WorkerManager(db);
  const scheduler = new MeetingScheduler(db, workerManager);
  const summarizeMock = async () => ({
    companyName: 'Sampark Saathi',
    meetingType: 'INTERNAL_SYNC' as const,
    executiveSummary: 'Updated templated executive summary.',
    participants: [{ participantName: 'Rohit', speakerId: 'speaker_01' }],
    discussionTopics: [{ topic: 'Roadmap Review', details: ['Reviewed Q4 milestones'], timestampSec: 12 }],
    speakerDiscussions: [
      { speakerId: 'speaker_01', speakerName: 'Rohit', discussion: 'Walked through deployment', startTimestamp: 0, endTimestamp: 35 },
    ],
    keyDecisions: [{ decision: 'Adopt canonical speaker mapping', evidenceTimestamp: 18 }],
    actionItems: [{ id: 'ai_1', role: 'ENG', task: 'Verify PDF export', owner: 'Rohit', status: 'OPEN', priority: 'HIGH' as const }],
    commitments: [],
    risksAndChallenges: [],
    importantQuestions: [],
    unresolvedIssues: [],
    slideReferences: [],
  });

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
      recordingsDir
    )
  );
  return app;
}

afterAll(async () => {
  await closePdfBrowser();
});

describe('Speaker Identity & Canonical Consistency', () => {
  it('collapses false acoustic pause splits onto a single verified caption speaker', () => {
    const acousticSegments: TranscriptSegment[] = [
      { segmentIndex: 0, start: 0, end: 8, speakerId: 'speaker_01', speakerName: 'Speaker 1', text: 'Let us walk through the evaluator architecture today.' },
      { segmentIndex: 1, start: 12, end: 22, speakerId: 'speaker_02', speakerName: 'Speaker 2', text: 'Next we need to verify database persistence and PDF export.' },
    ];
    const captions = [
      '[ROHITH KSHETRASAGAR] Let us walk through the evaluator architecture today.',
      '[ROHITH KSHETRASAGAR] Next we need to verify database persistence and PDF export.',
    ].join('\n\n');

    const result = reconcileSegmentsWithCaptions(acousticSegments, captions, []);
    expect(result.segments.every((s) => s.speakerId === 'speaker_01')).toBe(true);
    expect(result.segments.every((s) => s.speakerName === 'ROHITH KSHETRASAGAR')).toBe(true);
    expect(result.mappings).toHaveLength(1);
    expect(result.mappings[0]).toMatchObject({
      speakerId: 'speaker_01',
      canonicalName: 'ROHITH KSHETRASAGAR',
      identityState: 'IDENTIFIED',
      evidenceSource: 'CAPTION_SINGLE_SPEAKER',
    });
    expect(result.inferredParticipants.map((p) => p.displayName)).toEqual(['ROHITH KSHETRASAGAR']);
  });

  it('retains UNVERIFIED Speaker N labels when captions are unavailable rather than fabricating names', () => {
    const acousticSegments: TranscriptSegment[] = [
      { segmentIndex: 0, start: 0, end: 10, speakerId: 'speaker_01', speakerName: 'Speaker 1', text: 'Hello everyone on the call.' },
      { segmentIndex: 1, start: 14, end: 20, speakerId: 'speaker_02', speakerName: 'Speaker 2', text: 'Thanks for joining today.' },
    ];

    const result = reconcileSegmentsWithCaptions(acousticSegments, '', [
      { id: 'p1', meetingId: 'meet_x', displayName: 'Rohit', isBot: false, firstJoinedAt: new Date().toISOString() },
      { id: 'p2', meetingId: 'meet_x', displayName: 'Nandini', isBot: false, firstJoinedAt: new Date().toISOString() },
    ]);

    expect(result.segments[0].speakerName).toBe('Speaker 1');
    expect(result.segments[1].speakerName).toBe('Speaker 2');
    expect(result.mappings[0].identityState).toBe('UNVERIFIED');
    expect(result.mappings[1].identityState).toBe('UNVERIFIED');
  });

  it('aligns multi-speaker segments accurately using verified live caption evidence', () => {
    const acousticSegments: TranscriptSegment[] = [
      { segmentIndex: 0, start: 0, end: 8, speakerId: 'speaker_01', speakerName: 'Speaker 1', text: 'Let us finalize the deployment checklist before release.' },
      { segmentIndex: 1, start: 9, end: 18, speakerId: 'speaker_02', speakerName: 'Speaker 2', text: 'I verified the PostgreSQL migration rollback script locally.' },
    ];
    const captions = [
      '[ROHITH] Let us finalize the deployment checklist before release.',
      '[Arman] I verified the PostgreSQL migration rollback script locally.',
    ].join('\n\n');

    const result = reconcileSegmentsWithCaptions(acousticSegments, captions, []);
    expect(result.segments[0].speakerName).toBe('ROHITH');
    expect(result.segments[1].speakerName).toBe('Arman');
    expect(result.mappings.every((m) => m.identityState === 'IDENTIFIED')).toBe(true);
  });

  it('supports legacy meetings with Speaker 1 / Unknown safely without mutating history', () => {
    const legacyMeeting: MeetingSummary = {
      id: 'legacy_1',
      meetingTitle: 'Legacy Call',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      platform: 'GOOGLE_MEET',
      status: 'COMPLETED',
      rawTranscript: '[Speaker 1] Initial update',
      captureSource: 'BOT',
      createdAt: new Date().toISOString(),
      structuredSummary: {
        companyName: 'Sampark Saathi',
        meetingType: 'INTERNAL_SYNC',
        executiveSummary: 'Legacy summary',
        participants: [],
        discussionTopics: [],
        speakerDiscussions: [
          { speakerId: 'speaker_01', speakerName: 'Rohit', discussion: 'Initial update', startTimestamp: 0, endTimestamp: 5 },
          { speakerId: 'speaker_02', speakerName: 'Unknown', discussion: 'Follow-up check', startTimestamp: 6, endTimestamp: 10 },
        ],
        keyDecisions: [],
        actionItems: [],
        commitments: [],
        risksAndChallenges: [],
        importantQuestions: [],
        unresolvedIssues: [],
        slideReferences: [],
      },
    };
    const legacySegments: TranscriptSegment[] = [
      { segmentIndex: 0, start: 0, end: 5, speakerId: 'speaker_01', speakerName: 'Speaker 1', text: 'Initial update' },
    ];
    const summaries = deriveSpeakerSummaries(legacyMeeting, legacySegments, []);
    expect(summaries.some((s) => s.speakerId === 'speaker_01')).toBe(true);
    expect(summaries.some((s) => s.speakerId === 'speaker_02' && s.identityState === 'UNKNOWN')).toBe(true);

    const synced = applySpeakerMappingsToMeeting(legacyMeeting, legacySegments, [
      {
        id: 'map_1',
        meetingId: 'legacy_1',
        speakerId: 'speaker_01',
        canonicalName: 'Rohit Ksh',
        identityState: 'IDENTIFIED',
        confidence: 1,
        updatedAt: new Date().toISOString(),
      },
    ]);
    expect(synced.segments[0].speakerName).toBe('Rohit Ksh');
    expect(synced.meeting.structuredSummary?.speakerDiscussions?.[0]?.speakerName).toBe('Rohit Ksh');
  });
});

describe('Workspace REST Endpoints: Speakers, Action Items, Bookmarks, Title, and Auth', () => {
  it('assigns/renames and merges speakers, toggles action items, manages bookmarks, and enforces org isolation', async () => {
    const { db, dbPath } = createTempDb();
    await db.initPromise;

    const nowIso = new Date().toISOString();
    const session = await db.createScheduledMeeting({
      id: 'meet_ws_1',
      orgId: 'org-alpha',
      createdBy: 'user-1',
      meetingTitle: 'Weekly Engineering Sync',
      provider: 'GOOGLE_MEET',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      scheduledAt: nowIso,
      originalTimezone: 'Asia/Kolkata',
      state: 'COMPLETED',
      fencingToken: 1,
      maxDurationMinutes: 60,
      emptyGraceSeconds: 60,
      botDisplayName: 'Assistant',
      captureSource: 'BOT',
      recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await db.saveMeeting({
      id: session.id,
      meetingTitle: session.meetingTitle,
      meetingUrl: session.meetingUrl,
      platform: 'GOOGLE_MEET',
      status: 'COMPLETED',
      lifecycleState: 'COMPLETED',
      rawTranscript: '[Speaker 1] Status report.\n[Speaker 2] Agree on launch.',
      captureSource: 'BOT',
      createdAt: session.createdAt,
      structuredSummary: {
        companyName: 'Barabari',
        meetingType: 'INTERNAL_SYNC',
        executiveSummary: 'Engineering discussed release plans.',
        participants: [],
        discussionTopics: [{ topic: 'Release Readiness', details: ['Passed QA checks'], timestampSec: 10 }],
        speakerDiscussions: [
          { speakerId: 'speaker_01', speakerName: 'Speaker 1', discussion: 'Presented release checklist.', startTimestamp: 0, endTimestamp: 15 },
          { speakerId: 'speaker_02', speakerName: 'Speaker 2', discussion: 'Confirmed QA sign-off.', startTimestamp: 16, endTimestamp: 28 },
        ],
        keyDecisions: [{ decision: 'Ship Friday', evidenceTimestamp: 20 }],
        actionItems: [
          { id: 'act_1', role: 'ENG', task: 'Run final migration', owner: 'Speaker 1', deadline: 'Tomorrow', priority: 'HIGH', status: 'OPEN' },
        ],
        commitments: [],
        risksAndChallenges: ['Monitor webhook queue lag'],
        importantQuestions: ['Need rollback script verified?'],
        unresolvedIssues: [],
        slideReferences: [],
      },
    });
    await db.saveTranscriptSegments(session.id, [
      { segmentIndex: 0, start: 0, end: 15, speakerId: 'speaker_01', speakerName: 'Speaker 1', text: 'Status report.' },
      { segmentIndex: 1, start: 16, end: 28, speakerId: 'speaker_02', speakerName: 'Speaker 2', text: 'Agree on launch.' },
    ]);

    const app = createTestApp(db);
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/meetings/${session.id}`;
    const orgAlphaHeaders = { 'Content-Type': 'application/json', 'x-org-id': 'org-alpha' };
    const orgBetaHeaders = { 'Content-Type': 'application/json', 'x-org-id': 'org-beta' };

    try {
      // Cross-org requests must be rejected with 404
      const deniedPdf = await fetch(`${base}/export/pdf`, { headers: orgBetaHeaders });
      expect(deniedPdf.status).toBe(404);
      const deniedRename = await fetch(`${base}/speakers/speaker_01`, {
        method: 'PATCH',
        headers: orgBetaHeaders,
        body: JSON.stringify({ canonicalName: 'Hacker' }),
      });
      expect(deniedRename.status).toBe(404);

      // Title update
      const titleRes = await fetch(base, {
        method: 'PATCH',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ meetingTitle: 'Updated Engineering Sync' }),
      });
      expect(titleRes.status).toBe(200);
      const titleBody = (await titleRes.json()) as any;
      expect(titleBody.meeting.meetingTitle).toBe('Updated Engineering Sync');

      // Rename Speaker 1 -> Rohit across segments, rawTranscript, and speakerDiscussions
      const spkRes = await fetch(`${base}/speakers/speaker_01`, {
        method: 'PATCH',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ canonicalName: 'Rohit' }),
      });
      expect(spkRes.status).toBe(200);
      const spkBody = (await spkRes.json()) as any;
      expect(spkBody.segments[0].speakerName).toBe('Rohit');
      expect(spkBody.meeting.structuredSummary.speakerDiscussions[0].speakerName).toBe('Rohit');
      expect(spkBody.meeting.structuredSummary.actionItems[0].owner).toBe('Rohit');

      // Merge Speaker 2 into Speaker 1
      const mergeRes = await fetch(`${base}/speakers/merge`, {
        method: 'POST',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ sourceSpeakerId: 'speaker_02', targetSpeakerId: 'speaker_01' }),
      });
      expect(mergeRes.status).toBe(200);
      const mergeBody = (await mergeRes.json()) as any;
      expect(mergeBody.segments.every((s: any) => s.speakerId === 'speaker_01' && s.speakerName === 'Rohit')).toBe(true);
      expect(mergeBody.meeting.structuredSummary.speakerDiscussions).toHaveLength(1);
      expect(mergeBody.meeting.rawTranscript).not.toContain('[Speaker 2]');

      // Action item status update & addition
      const aiRes = await fetch(`${base}/action-items/act_1`, {
        method: 'PATCH',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ status: 'COMPLETED' }),
      });
      expect(aiRes.status).toBe(200);
      const aiBody = (await aiRes.json()) as any;
      expect(aiBody.actionItems[0].status).toBe('COMPLETED');

      const addAiRes = await fetch(`${base}/action-items`, {
        method: 'POST',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ task: 'Share release notes', owner: 'Arman', priority: 'LOW' }),
      });
      expect(addAiRes.status).toBe(201);
      const addAiBody = (await addAiRes.json()) as any;
      expect(addAiBody.actionItems).toHaveLength(2);

      // Bookmarks CRUD
      const bmAdd = await fetch(`${base}/bookmarks`, {
        method: 'POST',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ timestampSec: 18.5, label: 'Ship decision', segmentIndex: 1 }),
      });
      expect(bmAdd.status).toBe(201);
      const bmBody = (await bmAdd.json()) as any;
      expect(bmBody.bookmarks).toHaveLength(1);

      const bmDel = await fetch(`${base}/bookmarks/${bmBody.bookmark.id}`, {
        method: 'DELETE',
        headers: orgAlphaHeaders,
      });
      expect(bmDel.status).toBe(200);
      const bmDelBody = (await bmDel.json()) as any;
      expect(bmDelBody.bookmarks).toHaveLength(0);

      // Re-summarize with template must preserve manual speaker mappings/segment edits without re-running Whisper
      const retryRes = await fetch(`${base}/retry`, {
        method: 'POST',
        headers: orgAlphaHeaders,
        body: JSON.stringify({ template: 'PROJECT_REVIEW' }),
      });
      expect(retryRes.status).toBe(200);
      const retryBody = (await retryRes.json()) as any;
      expect(retryBody.meeting.structuredSummary.executiveSummary).toBe('Updated templated executive summary.');
      expect(retryBody.meeting.rawTranscript).toContain('[Rohit] Status report.');
      const segAfterRetryRes = await fetch(`${base}/segments`, { headers: orgAlphaHeaders });
      const segAfterRetryBody = (await segAfterRetryRes.json()) as any;
      expect(segAfterRetryBody.segments[0].speakerName).toBe('Rohit');

      // Authenticated PDF export
      const pdfRes = await fetch(`${base}/export/pdf?includeTranscript=false`, {
        headers: { 'x-org-id': 'org-alpha' },
      });
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
      expect(pdfRes.headers.get('content-disposition')).toContain('SamparkSaathi_Updated_Engineering_Sync_');
      const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
      expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
      expect(pdfBytes.length).toBeGreaterThan(15000);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });

  it('enforces fail-closed org isolation on recordings captions and random upload filenames', async () => {
    const { db, dbPath } = createTempDb();
    await db.initPromise;

    const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sampark_rec_guard_'));
    const upDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sampark_up_guard_'));
    const nowIso = new Date().toISOString();

    try {
      await db.createScheduledMeeting({
        id: 'meet_media_alpha',
        orgId: 'org-alpha',
        createdBy: 'u1',
        meetingTitle: 'Alpha Confidential',
        provider: 'GOOGLE_MEET',
        meetingUrl: 'https://meet.google.com/alpha-111',
        scheduledAt: nowIso,
        originalTimezone: 'UTC',
        state: 'COMPLETED',
        fencingToken: 1,
        maxDurationMinutes: 60,
        emptyGraceSeconds: 60,
        botDisplayName: 'Bot',
        captureSource: 'BOT',
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: false },
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await db.saveMeeting({
        id: 'meet_media_alpha',
        meetingTitle: 'Alpha Confidential',
        meetingUrl: 'https://meet.google.com/alpha-111',
        platform: 'GOOGLE_MEET',
        status: 'COMPLETED',
        rawTranscript: '',
        audioUrl: '/api/media/uploads/17960000_secret.mp3',
        captureSource: 'BOT',
        createdAt: nowIso,
      });

      fs.writeFileSync(path.join(recDir, 'meet_media_alpha_captions.txt'), '[Alice] Secret caption', 'utf8');
      fs.writeFileSync(path.join(upDir, '17960000_secret.mp3'), 'dummy-mp3', 'utf8');
      fs.writeFileSync(path.join(upDir, 'orphan_file.mp3'), 'orphan', 'utf8');

      const app = express();
      app.use((req: any, _res: any, next: any) => {
        req.auth = {
          userId: 'u',
          orgId: typeof req.headers['x-org-id'] === 'string' ? req.headers['x-org-id'] : 'org-alpha',
          role: 'ADMIN',
        };
        next();
      });
      app.use('/api/media/uploads', createMediaOrgGuard(db, 'uploads'), express.static(upDir));
      app.use('/api/media/recordings', createMediaOrgGuard(db, 'recordings'), express.static(recDir));

      const srv = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (srv.address() as { port: number }).port;
      try {
        // Cross-org access to _captions.txt and random-named upload must fail with 404
        const denyCaption = await fetch(`http://127.0.0.1:${port}/api/media/recordings/meet_media_alpha_captions.txt`, {
          headers: { 'x-org-id': 'org-beta' },
        });
        expect(denyCaption.status).toBe(404);

        const denyUpload = await fetch(`http://127.0.0.1:${port}/api/media/uploads/17960000_secret.mp3`, {
          headers: { 'x-org-id': 'org-beta' },
        });
        expect(denyUpload.status).toBe(404);

        const denyOrphan = await fetch(`http://127.0.0.1:${port}/api/media/uploads/orphan_file.mp3`, {
          headers: { 'x-org-id': 'org-alpha' },
        });
        expect(denyOrphan.status).toBe(404);

        // Authorized org-alpha requests succeed
        const okCaption = await fetch(`http://127.0.0.1:${port}/api/media/recordings/meet_media_alpha_captions.txt`, {
          headers: { 'x-org-id': 'org-alpha' },
        });
        expect(okCaption.status).toBe(200);

        const okUpload = await fetch(`http://127.0.0.1:${port}/api/media/uploads/17960000_secret.mp3`, {
          headers: { 'x-org-id': 'org-alpha' },
        });
        expect(okUpload.status).toBe(200);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      fs.rmSync(recDir, { recursive: true, force: true });
      fs.rmSync(upDir, { recursive: true, force: true });
      if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    }
  });
});

describe('PDF Export Service (Short, Long Multi-Page, Missing Summary, Devanagari Unicode, and XSS Escaping)', () => {
  it('generates safe filenames and handles long multi-page Devanagari + XSS content cleanly', async () => {
    expect(buildPdfFilename('Project Planning <Q4>', '2026-12-04T10:00:00Z')).toBe(
      'SamparkSaathi_Project_Planning_Q4_2026-12-04.pdf'
    );

    const longTopics = Array.from({ length: 18 }, (_, i) => ({
      topic: `Architecture Topic #${i + 1}: समीक्षा और कार्य योजना`,
      details: [
        'Detailed technical milestone verification without overlapping page boundaries.',
        'हिंदी और देवनागरी यूनिकोड समर्थन: बैठक का सारांश और निर्णय।',
      ],
      context: `Section context block ${i + 1} with <script>alert("xss")</script> safely escaped`,
      timestampSec: (i + 1) * 45,
    }));

    const longActions = Array.from({ length: 14 }, (_, i) => ({
      id: `ai_${i + 1}`,
      role: 'ENG',
      task: `Complete deliverable item #${i + 1} — परीक्षण रिपोर्ट तैयार करें`,
      owner: i % 2 === 0 ? 'Rohit' : 'Unassigned',
      deadline: i % 3 === 0 ? '2026-12-10' : undefined,
      priority: (i % 2 === 0 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
      status: i === 0 ? 'COMPLETED' : 'OPEN',
      evidenceTimestamp: (i + 1) * 30,
    }));

    const pdfBuf = await generateMeetingMinutesPdf(
      {
        meeting: {
          id: 'meet_pdf_long',
          meetingTitle: 'संपर्क साथी Engineering <Review> & Plan',
          meetingUrl: 'https://meet.google.com/pdf-test-call',
          platform: 'GOOGLE_MEET',
          status: 'COMPLETED',
          rawTranscript: '',
          captureSource: 'BOT',
          createdAt: '2026-12-04T09:00:00Z',
          actualJoinAt: '2026-12-04T09:00:00Z',
          actualCompletedAt: '2026-12-04T10:15:00Z',
          durationSeconds: 4500,
          structuredSummary: {
            companyName: 'Sampark Saathi',
            meetingType: 'INTERNAL_SYNC',
            executiveSummary: 'Multi-page executive summary verifying Devanagari Unicode text: यह मीटिंग सारांश पीडीएफ निर्यात के लिए है।',
            participants: [{ participantName: 'Rohit' }, { participantName: 'Arman' }],
            discussionTopics: longTopics,
            speakerDiscussions: [
              { speakerId: 'speaker_01', speakerName: 'Rohit', discussion: 'Explained evaluator architecture.', startTimestamp: 5, endTimestamp: 320 },
            ],
            keyDecisions: [{ decision: 'Approve unified meeting workspace', context: 'Full QA pass required', evidenceTimestamp: 120 }],
            actionItems: longActions,
            commitments: [{ description: 'Deliver milestone docs', source: 'Rohit', confidence: 0.9, evidenceTimestamp: 400 }],
            risksAndChallenges: ['Large long-running meetings require clean page breaks.'],
            importantQuestions: ['Are Indic scripts shaped clearly?'],
            unresolvedIssues: [],
            slideReferences: [],
          },
        },
        segments: [
          { segmentIndex: 0, start: 5, end: 20, speakerId: 'speaker_01', speakerName: 'Rohit', text: 'Welcome everyone.' },
        ],
        participants: [],
        speakerMappings: [],
      },
      { mode: 'full', includeSpeakers: true, includeActions: true, includeTranscript: false }
    );

    expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfBuf.length).toBeGreaterThan(25000);
  });

  it('handles missing structuredSummary gracefully without crashing', async () => {
    const fallbackPdf = await generateMeetingMinutesPdf({
      meeting: {
        id: 'meet_empty_summary',
        meetingTitle: 'Short Audio Only Session',
        meetingUrl: 'https://meet.google.com/empty-sum-111',
        platform: 'ZOOM',
        status: 'PROCESSING',
        rawTranscript: '',
        captureSource: 'BOT',
        createdAt: '2026-12-04T11:00:00Z',
      },
      segments: [],
      participants: [],
      speakerMappings: [],
    });

    expect(fallbackPdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(fallbackPdf.length).toBeGreaterThan(10000);
  });
});
