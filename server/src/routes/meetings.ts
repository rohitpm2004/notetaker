import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseService } from '../database.js';
import { WhisperTranscriptionService } from '../transcription.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { NativeMeetingBotService } from '../bot.js';
import { WorkerManager } from '../services/workerManager.js';
import { MeetingScheduler } from '../services/scheduler.js';
import { requireUserAuth, requireUserOrBotAuth } from '../services/security.js';
import { CreateScheduledMeetingSchema, MeetingSession, MeetingSummary } from '../types.js';
import { finalizeMeeting } from '../services/finalization.js';
import { InvalidStateTransitionError } from '../services/stateMachine.js';
import { formatUserAssistantName, GENERIC_DEFAULT_BOT_NAME } from '../services/botIdentityPolicy.js';

async function getAuthorizedSession(
  db: DatabaseService,
  id: string,
  req: Request,
  res: Response
): Promise<{ authorized: boolean; session: MeetingSession | undefined }> {
  const session = await db.getSessionById(id);
  if (session && session.orgId !== req.auth!.orgId) {
    res.status(404).json({ error: 'Meeting not found' });
    return { authorized: false, session: undefined };
  }
  return { authorized: true, session };
}

function handleRouteError(res: Response, err: unknown): void {
  if (err instanceof InvalidStateTransitionError) {
    res.status(409).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
}

export function createMeetingsRouter(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  botService: NativeMeetingBotService,
  workerManager: WorkerManager,
  scheduler: MeetingScheduler,
  upload: multer.Multer,
  recordingsDir: string
): Router {
  const router = Router();

  // Create scheduled or immediate meeting
  router.post('/', requireUserAuth, async (req: Request, res: Response) => {
    const parsed = CreateScheduledMeetingSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid meeting schedule request', details: parsed.error.flatten() });
      return;
    }

    try {
      const immediate = !parsed.data.scheduledDate && !parsed.data.scheduledAt;
      const input = { ...parsed.data };
      if (!input.botDisplayName || input.botDisplayName === GENERIC_DEFAULT_BOT_NAME) {
        const owner = req.auth?.userId ? await db.getUserById(req.auth.userId) : null;
        if (owner) {
          input.botDisplayName = formatUserAssistantName(owner.displayName || owner.email);
        }
      }
      const session = await scheduler.scheduleMeeting(input, req.auth!, immediate);
      const meeting = await db.getMeetingById(session.id);
      res.status(201).json({ message: immediate ? 'Meeting bot queued' : 'Meeting scheduled', session, meeting });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Get all meetings
  router.get('/', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const meetings = await db.getAllMeetings(req.auth?.orgId);
      for (const m of meetings) {
        if (!m.videoUrl && fs.existsSync(path.join(recordingsDir, `${m.id}.webm`))) {
          m.videoUrl = `/api/media/recordings/${m.id}.webm`;
        }
        if (!m.audioUrl && fs.existsSync(path.join(recordingsDir, `${m.id}_audio.mp3`))) {
          m.audioUrl = `/api/media/recordings/${m.id}_audio.mp3`;
        }
      }
      res.json(meetings);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Get meeting by ID
  router.get('/:id', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized, session } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const meeting = await db.getMeetingById(id);
    if (!meeting || (!session && req.auth?.orgId !== 'default-org')) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }
    if (!meeting.videoUrl && fs.existsSync(path.join(recordingsDir, `${id}.webm`))) {
      meeting.videoUrl = `/api/media/recordings/${id}.webm`;
    }
    if (!meeting.audioUrl && fs.existsSync(path.join(recordingsDir, `${id}_audio.mp3`))) {
      meeting.audioUrl = `/api/media/recordings/${id}_audio.mp3`;
    }
    res.json(meeting);
  });

  // Dispatch immediately
  router.post('/:id/dispatch-now', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const session = await db.getSessionById(id, req.auth?.orgId);
      if (!session) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }
      await db.upsertJob({
        id: `job_${id}_manual_${Date.now()}`,
        meetingId: id,
        jobType: 'DISPATCH',
        idempotencyKey: `dispatch-now:${id}:${Date.now()}`,
        status: 'PENDING',
        runAt: new Date().toISOString(),
        fencingToken: session.fencingToken,
        attempts: 0,
        maxAttempts: 3,
        payload: { provider: session.provider, url: session.meetingUrl },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await scheduler.tick();
      res.json({ message: 'Dispatch triggered', session: await db.getSessionById(id) });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Cancel meeting
  router.post('/:id/cancel', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const session = await db.getSessionById(id, req.auth?.orgId);
      if (!session) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }
      await db.cancelPendingJobsForMeeting(id);
      const updated = await db.transitionMeetingState(id, 'CANCELLED', 'USER_CANCELLED', 'control-plane');
      res.json({ message: 'Meeting cancelled', session: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Retry meeting
  router.post('/:id/retry', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const meeting = await db.getMeetingById(id);
      const session = await db.getSessionById(id, req.auth?.orgId);
      if (!meeting || !session) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      if (meeting.rawTranscript && meeting.rawTranscript.length > 30) {
        const result = await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: id,
          sourceComponent: 'manual-retry',
          providedTranscript: meeting.rawTranscript,
        });
        res.json({ message: 'Retried intelligence generation', ...result });
        return;
      }

      await db.transitionMeetingState(id, 'QUEUED', 'USER_RETRY_DISPATCH', 'control-plane');
      await db.upsertJob({
        id: `job_${id}_retry_${Date.now()}`,
        meetingId: id,
        jobType: 'DISPATCH',
        idempotencyKey: `retry:${id}:${Date.now()}`,
        status: 'PENDING',
        runAt: new Date().toISOString(),
        fencingToken: session.fencingToken,
        attempts: 0,
        maxAttempts: 3,
        payload: { provider: session.provider, url: session.meetingUrl },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await scheduler.tick();
      res.json({ message: 'Meeting re-queued for dispatch' });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Participants
  router.get('/:id/participants', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    res.json({ participants: await db.getParticipants(id) });
  });

  // Transcript & Segments
  router.get('/:id/transcript', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const meeting = await db.getMeetingById(id);
    if (!meeting) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }
    const segments = await db.getTranscriptSegments(id);
    res.json({ rawTranscript: meeting.rawTranscript, segments });
  });

  router.get('/:id/segments', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const segments = await db.getTranscriptSegments(id);
    res.json({ success: true, segments });
  });

  router.patch('/:id/segments/:segmentIndex', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const segmentIndex = parseInt(req.params.segmentIndex, 10);
    if (Number.isNaN(segmentIndex)) {
      res.status(400).json({ error: 'Valid segmentIndex is required' });
      return;
    }

    const { speakerName, speakerId, text } = req.body;
    const updated = await db.updateTranscriptSegment(id, segmentIndex, {
      speakerName,
      speakerId,
      text,
    });

    if (!updated) {
      res.status(404).json({ error: 'Transcript segment not found' });
      return;
    }

    res.json({ success: true, segment: updated });
  });

  // Artifacts & Manifest
  router.get('/:id/artifacts', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    res.json({ artifacts: await db.getArtifacts(id) });
  });

  router.get('/:id/manifest', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const artifacts = await db.getArtifacts(id);
    const manifestArtifact = artifacts.find((a) => a.type === 'RECORDING_MANIFEST');
    if (manifestArtifact?.metadata) {
      res.json({ success: true, manifest: manifestArtifact.metadata });
      return;
    }
    res.json({
      success: true,
      manifest: {
        meetingId: id,
        recordingState: 'COMPLETE',
        hasAudio: artifacts.some((a) => a.type === 'AUDIO'),
        hasVideo: artifacts.some((a) => a.type === 'VIDEO'),
        segments: [],
      },
    });
  });

  router.get('/:id/intelligence', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const meeting = await db.getMeetingById(id);
    if (!meeting) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }
    res.json({ structuredSummary: meeting.structuredSummary });
  });

  router.get('/:id/events', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    res.json({ events: await db.getMeetingEvents(id) });
  });

  // Legacy immediate dispatch
  router.post('/dispatch', requireUserAuth, async (req: Request, res: Response) => {
    const { meetingUrl, meetingTitle, botName, botEmail, platform, timezone, scheduledDate, scheduledTime } = req.body;
    if (!meetingUrl) {
      res.status(400).json({ error: 'meetingUrl is required' });
      return;
    }

    if (meetingUrl === 'Local Audio File') {
      const id = `meet_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const now = new Date().toISOString();
      const record: MeetingSummary = {
        id,
        meetingTitle: meetingTitle || 'Uploaded Audio Meeting',
        meetingUrl: 'https://meet.google.com/local-audio-upload',
        platform: 'GOOGLE_MEET',
        status: 'PENDING',
        lifecycleState: 'QUEUED',
        rawTranscript: '',
        captureSource: 'BOT',
        botEmail: botEmail || undefined,
        createdAt: now,
      };
      await db.saveMeeting(record);
      res.status(201).json({ message: 'Audio session initialized', meeting: record });
      return;
    }

    try {
      const session = await scheduler.scheduleMeeting(
        {
          meetingTitle: meetingTitle || `Meeting Session (${new Date().toLocaleTimeString()})`,
          meetingUrl,
          platform,
          scheduledDate,
          scheduledTime,
          timezone: timezone || 'UTC',
          botDisplayName: botName || 'Sampark Saathi AI Meeting Assistant',
          botEmail: botEmail || undefined,
          maxDurationMinutes: Number(process.env.MAX_RECORDING_DURATION_MINUTES || 480),
          emptyGraceSeconds: Number(process.env.MEETING_EMPTY_GRACE_PERIOD_SECONDS || 300),
          recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        },
        req.auth!,
        !scheduledDate && !scheduledTime
      );

      const meeting = await db.getMeetingById(session.id);
      res.status(201).json({ message: 'Meeting bot dispatched successfully', meeting, session });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Audio upload -> Single Finalization Pipeline
  router.post('/:id/audio', requireUserOrBotAuth, upload.single('audio'), async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Audio file is required' });
      return;
    }

    const existing = await db.getMeetingById(id);
    if (!existing) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }

    try {
      const webmPath = path.join(recordingsDir, `${id}.webm`);
      const result = await finalizeMeeting(db, transcriptionService, summarizer, {
        meetingId: id,
        sourceComponent: 'audio-upload',
        audioFilePath: file.path,
        audioUrl: `/api/media/uploads/${path.basename(file.path)}`,
        videoUrl: fs.existsSync(webmPath) ? `/api/media/recordings/${id}.webm` : undefined,
      });

      if (result.alreadyProcessing) {
        res.status(202).json({ message: 'Meeting is already processing or completed', meeting: await db.getMeetingById(id) });
        return;
      }
      res.json({ message: 'Audio transcribed & summarized successfully', meeting: result.meeting });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // End Call & Summarize -> Single Finalization Pipeline
  router.post('/:id/end', requireUserAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const { authorized, session } = await getAuthorizedSession(db, id, req, res);
    if (!authorized) return;
    const existing = await db.getMeetingById(id);
    if (!existing) {
      res.status(404).json({ error: 'Meeting not found' });
      return;
    }

    const workers = await db.getWorkers();
    const worker = workers.find((w) => w.workerId === session?.workerId);
    const workerUrl = worker?.endpointUrl || process.env.MEETING_BOT_URL || 'http://localhost:3001';

    const stopRes = await fetch(`${workerUrl}/google/stop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.BOT_SERVICE_KEY ? { 'x-sa-api-key': process.env.BOT_SERVICE_KEY } : {}),
      },
      body: JSON.stringify({ botId: id }),
    }).catch(() => null);

    const botCaptions = await botService.closeBot(id);

    const possibleAudioPaths = [
      path.resolve(process.cwd(), '..', 'bot-engine', 'assets', 'recordings', `${id}_audio.mp3`),
      path.resolve(process.cwd(), '..', 'bot-engine', 'assets', 'recordings', `${id}.webm`),
      path.resolve(process.cwd(), 'uploads', `${id}.mp3`),
      path.resolve(process.cwd(), 'uploads', `${id}.webm`),
    ];

    // Wait for worker PulseAudio/WebM muxing + /audio upload (up to 45s when active worker acknowledged stop)
    const maxAttempts = stopRes?.ok ? 90 : 16;
    let diskAudioFile: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const currentSession = await db.getSessionById(id);
      if (currentSession?.state === 'COMPLETED') {
        const completedMeeting = await db.getMeetingById(id);
        if (completedMeeting) {
          res.json({ message: 'Meeting finalized from worker upload', meeting: completedMeeting });
          return;
        }
      }
      for (const p of possibleAudioPaths) {
        if (fs.existsSync(p) && fs.statSync(p).size > 1000) {
          diskAudioFile = p;
          break;
        }
      }
      if (diskAudioFile) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    const webmPath = path.join(recordingsDir, `${id}.webm`);
    const mp3Path = path.join(recordingsDir, `${id}_audio.mp3`);

    try {
      const result = await finalizeMeeting(db, transcriptionService, summarizer, {
        meetingId: id,
        sourceComponent: 'manual-end',
        audioFilePath: diskAudioFile,
        audioUrl: fs.existsSync(mp3Path) ? `/api/media/recordings/${id}_audio.mp3` : undefined,
        videoUrl: fs.existsSync(webmPath) ? `/api/media/recordings/${id}.webm` : undefined,
        providedTranscript: req.body?.transcript || botCaptions || existing.rawTranscript,
      });

      if (result.alreadyProcessing) {
        res.status(202).json({ message: 'Finalization already in progress or completed', meeting: await db.getMeetingById(id) });
        return;
      }

      if (session?.workerId) {
        await workerManager.releaseWorker(session.workerId, id);
      }
      await db.releaseBotIdentityLeaseBySession(id);

      res.json({ message: 'Meeting ended and summarized successfully', meeting: result.meeting });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Simulation endpoint
  router.post('/simulate', requireUserAuth, async (req: Request, res: Response) => {
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_SIMULATE_ENDPOINT !== 'true') {
      res.status(403).json({ error: 'Simulation endpoint is disabled in production.' });
      return;
    }
    const { meetingTitle, meetingUrl, sampleTranscript } = req.body;
    const id = `sim_${Date.now()}`;
    const title = meetingTitle || 'Campus Placement Drive & Review';
    const transcript =
      sampleTranscript ||
      `
Recruiter (TCS): Good morning team. Today we are conducting the 2026 campus placement drive for the Software Trainee role.
Placement Officer: Welcome sir. We have 150 students from CSE, IT, and ECE branches.
Recruiter (TCS): Excellent. The CTC offered is 7.5 LPA for the Digital profile. Location will be Bengaluru or Hyderabad.
Recruiter (TCS): Eligibility criteria is 7.0 CGPA with no active backlogs. There is a 1-year service bond.
Placement Officer: Understood. Action item for placement cell: We will compile the eligible student list by tomorrow 5 PM.
Lead Developer: We will prepare the test labs and ensure all machines are ready for the online round.
Recruiter: Great, let's schedule the technical interview panel for Thursday.
`;

    const structuredSummary = await summarizer.summarizeMeeting(title, transcript, { allowMockFallback: true });
    const simulationRecord: MeetingSummary = {
      id,
      meetingTitle: title,
      meetingUrl: meetingUrl || 'https://meet.google.com/xyz-sample-call',
      platform: 'GOOGLE_MEET',
      companyName: structuredSummary.companyName,
      status: 'COMPLETED',
      lifecycleState: 'COMPLETED',
      rawTranscript: transcript,
      structuredSummary,
      captureSource: 'BOT',
      createdAt: new Date().toISOString(),
    };

    await db.saveMeeting(simulationRecord);
    res.json({ message: 'Simulation complete', meeting: simulationRecord });
  });

  return router;
}
