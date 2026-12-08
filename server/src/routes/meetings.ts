import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';
import { DatabaseService } from '../database.js';
import { WhisperTranscriptionService } from '../transcription.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { NativeMeetingBotService } from '../bot.js';
import { WorkerManager } from '../services/workerManager.js';
import { WorkerOrchestrator } from '../services/workerOrchestrator.js';
import { MeetingScheduler } from '../services/scheduler.js';
import { requireUserAuth, requireUserOrBotAuth } from '../services/security.js';
import {
  CreateScheduledMeetingSchema,
  MeetingBookmarkRecord,
  MeetingSession,
  MeetingSummary,
  SpeakerIdentityState,
  SpeakerMappingRecord,
  SummaryTemplateType,
} from '../types.js';
import { finalizeMeeting, findBestLocalAudioForMeeting, isFinalizationInFlight } from '../services/finalization.js';
import { InvalidStateTransitionError } from '../services/stateMachine.js';
import { formatUserAssistantName, GENERIC_DEFAULT_BOT_NAME } from '../services/botIdentityPolicy.js';
import {
  applySpeakerMappingsToMeeting,
  deriveSpeakerSummaries,
  mergeSpeakersInMeeting,
} from '../services/speakerIdentityService.js';
import { buildPdfFilename, generateMeetingMinutesPdf } from '../services/pdfExportService.js';

const SummaryTemplateSchema = z.enum([
  'GENERAL',
  'PROJECT_REVIEW',
  'CLIENT_MEETING',
  'PLANNING',
  'INTERVIEW',
  'WEEKLY_STATUS',
]);

const UpdateMeetingTitleSchema = z.object({
  meetingTitle: z.string().trim().min(1).max(255),
});

const RetryBodySchema = z.object({
  template: SummaryTemplateSchema.optional(),
});

const SpeakerPatchSchema = z.object({
  canonicalName: z.string().trim().min(1).max(128),
  participantId: z.string().trim().min(1).max(128).optional(),
  identityState: z.enum(['IDENTIFIED', 'SUGGESTED', 'UNVERIFIED', 'UNKNOWN']).optional(),
});

const SpeakerMergeSchema = z.object({
  sourceSpeakerId: z.string().trim().min(1).max(128),
  targetSpeakerId: z.string().trim().min(1).max(128),
});

const UpdateActionItemSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'COMPLETED']).optional(),
  owner: z.string().trim().min(1).max(128).optional(),
  deadline: z.string().trim().max(128).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
});

const CreateActionItemSchema = z.object({
  task: z.string().trim().min(1).max(1000),
  owner: z.string().trim().max(128).optional(),
  deadline: z.string().trim().max(128).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
  evidenceTimestamp: z.number().nonnegative().optional(),
});

const CreateBookmarkSchema = z.object({
  timestampSec: z.number().min(0),
  label: z.string().trim().min(1).max(255),
  segmentIndex: z.number().int().min(0).optional(),
});

function parseBooleanQuery(value: unknown, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  return defaultValue;
}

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
  if (!session && req.auth?.orgId !== 'default-org') {
    await db.getMeetingById(id);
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

async function stopAssignedWorker(
  db: DatabaseService,
  session: MeetingSession | undefined,
  meetingId: string
): Promise<boolean> {
  const inActiveBotPhase =
    session?.state === 'WAITING_FOR_ADMISSION' ||
    session?.state === 'ADMITTED' ||
    session?.state === 'IN_MEETING' ||
    session?.state === 'RECORDING';
  if (!session?.workerId && !inActiveBotPhase) {
    return false;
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
    body: JSON.stringify({ botId: meetingId }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);

  if (!stopRes?.ok) return false;
  const stopBody = (await stopRes.json().catch(() => null)) as { message?: string } | null;
  if (stopBody?.message && /no active google meet bot found/i.test(stopBody.message)) {
    return false;
  }
  return true;
}

export function createMeetingsRouter(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  botService: NativeMeetingBotService,
  workerManager: WorkerManager,
  scheduler: MeetingScheduler,
  upload: multer.Multer,
  recordingsDir: string,
  workerOrchestrator?: WorkerOrchestrator
): Router {
  const router = Router();
  const releaseAssignedWorker = async (
    workerId: string | undefined,
    meetingId: string,
    execStatus: 'COMPLETED' | 'FAILED' = 'COMPLETED',
    reason?: string
  ) => {
    if (!workerId) {
      await db.completeWorkerExecutionByMeeting(meetingId, execStatus, reason).catch(() => {});
      return;
    }
    if (workerOrchestrator) {
      await workerOrchestrator.releaseWorkerSlot(workerId, meetingId, execStatus, reason).catch(() => {});
    } else {
      await workerManager.releaseWorker(workerId, meetingId).catch(() => {});
      await db.completeWorkerExecutionByMeeting(meetingId, execStatus, reason).catch(() => {});
    }
  };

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

  // Update meeting title
  router.patch('/:id', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized, session } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const parsed = UpdateMeetingTitleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid meeting title payload', details: parsed.error.flatten() });
        return;
      }

      const existing = await db.getMeetingById(id);
      if (!existing || (!session && req.auth?.orgId !== 'default-org')) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const updated = await db.updateMeetingTitle(id, parsed.data.meetingTitle);
      if (!updated) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }
      res.json({ success: true, meeting: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Export meeting minutes as PDF
  router.get('/:id/export/pdf', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized, session } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const meeting = await db.getMeetingById(id);
      if (!meeting || (!session && req.auth?.orgId !== 'default-org')) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const mode = req.query.mode === 'summary' ? 'summary' : 'full';
      const includeSpeakers = parseBooleanQuery(req.query.includeSpeakers, true);
      const includeActions = parseBooleanQuery(req.query.includeActions, true);
      const includeTranscript = parseBooleanQuery(req.query.includeTranscript, false);

      const [rawSegments, rawParticipants, rawMappings, rawBookmarks] = await Promise.all([
        db.getTranscriptSegments(id),
        db.getParticipants(id),
        db.getSpeakerMappings(id),
        db.getBookmarks(id),
      ]);

      const segments = rawSegments.length > 0 ? rawSegments : meeting.transcriptSegments || [];
      const participants = rawParticipants.length > 0 ? rawParticipants : meeting.participants || [];
      const speakerMappings = rawMappings.length > 0 ? rawMappings : meeting.speakerMappings || [];
      const bookmarks = rawBookmarks.length > 0 ? rawBookmarks : meeting.bookmarks || [];

      const consistent =
        speakerMappings.length > 0
          ? applySpeakerMappingsToMeeting(meeting, segments, speakerMappings)
          : { meeting, segments };

      const pdfBuffer = await generateMeetingMinutesPdf(
        {
          meeting: consistent.meeting,
          segments: consistent.segments,
          participants,
          speakerMappings,
          bookmarks,
        },
        {
          mode,
          includeSpeakers,
          includeActions,
          includeTranscript,
        }
      );

      const filename = buildPdfFilename(consistent.meeting.meetingTitle, consistent.meeting.createdAt);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(pdfBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'PDF generation failed';
      res.status(500).json({ error: 'Failed to export meeting minutes PDF', details: message });
    }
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
      await stopAssignedWorker(db, session, id);
      await botService.closeBot(id).catch(() => '');
      const updated = await db.transitionMeetingState(id, 'CANCELLED', 'USER_CANCELLED', 'control-plane');
      await releaseAssignedWorker(session.workerId, id, 'FAILED', 'USER_CANCELLED');
      await db.releaseBotIdentityLeaseBySession(id);
      res.json({ message: 'Meeting cancelled', session: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Retry meeting
  router.post('/:id/retry', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized, session } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const bodyParsed = RetryBodySchema.safeParse(req.body ?? {});
      if (!bodyParsed.success) {
        res.status(400).json({ error: 'Invalid retry request', details: bodyParsed.error.flatten() });
        return;
      }
      const summaryTemplate: SummaryTemplateType | undefined = bodyParsed.data.template;

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      if (isFinalizationInFlight(id)) {
        res.status(202).json({ message: 'Finalization already in progress', meeting });
        return;
      }

      const savedAudio = await findBestLocalAudioForMeeting(db, recordingsDir, id);
      const existingSegments = await db.getTranscriptSegments(id);
      const capFile = path.join(recordingsDir, `${id}_captions.txt`);
      const hasCaptions = fs.existsSync(capFile) && fs.statSync(capFile).size > 20;
      const hasTranscript = Boolean(meeting.rawTranscript && meeting.rawTranscript.trim().length > 30);
      const hasExistingTranscript = hasTranscript || existingSegments.length > 0;

      if (hasExistingTranscript || savedAudio || hasCaptions) {
        const webmPath = path.join(recordingsDir, `${id}.webm`);
        const mp3Path = path.join(recordingsDir, `${id}_audio.mp3`);
        const result = await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: id,
          sourceComponent: 'manual-retry',
          audioFilePath: savedAudio,
          audioUrl: fs.existsSync(mp3Path) ? `/api/media/recordings/${id}_audio.mp3` : meeting.audioUrl,
          videoUrl: fs.existsSync(webmPath) ? `/api/media/recordings/${id}.webm` : meeting.videoUrl,
          providedTranscript: meeting.rawTranscript,
          summaryTemplate,
          preserveExistingTranscript: hasExistingTranscript,
        });
        await releaseAssignedWorker(session?.workerId, id, 'COMPLETED');
        res.json({ message: 'Meeting re-summarized successfully', meeting: result.meeting || (await db.getMeetingById(id)) });
        return;
      }

      if (!session) {
        res.status(404).json({ error: 'Meeting not found' });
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

  // Speakers & Canonical Identity Mapping
  router.get('/:id/speakers', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const [segments, mappings, participants] = await Promise.all([
        db.getTranscriptSegments(id),
        db.getSpeakerMappings(id),
        db.getParticipants(id),
      ]);
      const resolvedSegments = segments.length > 0 ? segments : meeting.transcriptSegments || [];
      const resolvedMappings = mappings.length > 0 ? mappings : meeting.speakerMappings || [];
      const resolvedParticipants = participants.length > 0 ? participants : meeting.participants || [];
      const speakers = deriveSpeakerSummaries(meeting, resolvedSegments, resolvedMappings);

      res.json({ speakers, mappings: resolvedMappings, participants: resolvedParticipants });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/:id/speakers/:speakerId', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const speakerId = String(req.params.speakerId).trim();
      if (!speakerId) {
        res.status(400).json({ error: 'speakerId is required' });
        return;
      }

      const parsed = SpeakerPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid speaker mapping payload', details: parsed.error.flatten() });
        return;
      }

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const [segments, existingMappings] = await Promise.all([
        db.getTranscriptSegments(id),
        db.getSpeakerMappings(id),
      ]);
      const resolvedSegments = segments.length > 0 ? segments : meeting.transcriptSegments || [];
      const resolvedMappings = (existingMappings.length > 0 ? existingMappings : meeting.speakerMappings || []).map(
        (m) => ({ ...m })
      );

      const now = new Date().toISOString();
      const identityState: SpeakerIdentityState = parsed.data.identityState || 'IDENTIFIED';
      const idx = resolvedMappings.findIndex((m) => m.speakerId === speakerId);

      if (idx >= 0) {
        resolvedMappings[idx] = {
          ...resolvedMappings[idx],
          canonicalName: parsed.data.canonicalName,
          participantId: parsed.data.participantId ?? resolvedMappings[idx].participantId,
          identityState,
          confidence: identityState === 'IDENTIFIED' ? 1 : resolvedMappings[idx].confidence,
          evidenceSource: 'MANUAL_MAPPING',
          verifiedBy: req.auth?.userId,
          updatedAt: now,
        };
      } else {
        const created: SpeakerMappingRecord = {
          id: `${id}_${speakerId}`.slice(0, 128),
          meetingId: id,
          speakerId,
          canonicalName: parsed.data.canonicalName,
          participantId: parsed.data.participantId,
          identityState,
          confidence: identityState === 'IDENTIFIED' ? 1 : 0.75,
          evidenceSource: 'MANUAL_MAPPING',
          verifiedBy: req.auth?.userId,
          updatedAt: now,
        };
        resolvedMappings.push(created);
      }

      const applied = applySpeakerMappingsToMeeting(meeting, resolvedSegments, resolvedMappings);
      const savedMappings = await db.replaceSpeakerMappings(id, resolvedMappings);
      await db.saveTranscriptSegments(id, applied.segments);
      await db.saveMeeting(applied.meeting);
      await db.syncActionItemsFromSummary(id, applied.meeting.structuredSummary);

      const speakers = deriveSpeakerSummaries(applied.meeting, applied.segments, savedMappings);
      res.json({
        success: true,
        meeting: applied.meeting,
        segments: applied.segments,
        speakers,
        mappings: savedMappings,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/:id/speakers/merge', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const parsed = SpeakerMergeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid speaker merge payload', details: parsed.error.flatten() });
        return;
      }

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const [segments, existingMappings] = await Promise.all([
        db.getTranscriptSegments(id),
        db.getSpeakerMappings(id),
      ]);
      const resolvedSegments = segments.length > 0 ? segments : meeting.transcriptSegments || [];
      const resolvedMappings = existingMappings.length > 0 ? existingMappings : meeting.speakerMappings || [];

      let merged;
      try {
        merged = mergeSpeakersInMeeting(
          meeting,
          resolvedSegments,
          resolvedMappings,
          parsed.data.sourceSpeakerId,
          parsed.data.targetSpeakerId,
          req.auth?.userId
        );
      } catch (err: any) {
        res.status(400).json({ error: err?.message || 'Unable to merge speakers' });
        return;
      }

      const savedMappings = await db.replaceSpeakerMappings(id, merged.mappings);
      await db.saveTranscriptSegments(id, merged.segments);
      await db.saveMeeting(merged.meeting);
      await db.syncActionItemsFromSummary(id, merged.meeting.structuredSummary);

      const speakers = deriveSpeakerSummaries(merged.meeting, merged.segments, savedMappings);
      res.json({
        success: true,
        meeting: merged.meeting,
        segments: merged.segments,
        speakers,
        mappings: savedMappings,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Action Items
  router.patch('/:id/action-items/:itemId', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const parsed = UpdateActionItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid action item update payload', details: parsed.error.flatten() });
        return;
      }

      const updatedMeeting = await db.updateActionItemStatus(id, String(req.params.itemId), parsed.data);
      if (!updatedMeeting) {
        res.status(404).json({ error: 'Action item or meeting not found' });
        return;
      }

      res.json({
        success: true,
        meeting: updatedMeeting,
        actionItems: updatedMeeting.structuredSummary?.actionItems || [],
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/:id/action-items', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const parsed = CreateActionItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid action item payload', details: parsed.error.flatten() });
        return;
      }

      const updatedMeeting = await db.addActionItem(id, parsed.data);
      if (!updatedMeeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      res.status(201).json({
        success: true,
        meeting: updatedMeeting,
        actionItems: updatedMeeting.structuredSummary?.actionItems || [],
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Bookmarks
  router.get('/:id/bookmarks', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const bookmarks = await db.getBookmarks(id);
      res.json({ success: true, bookmarks });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/:id/bookmarks', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const parsed = CreateBookmarkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid bookmark payload', details: parsed.error.flatten() });
        return;
      }

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const bookmark: MeetingBookmarkRecord = {
        id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        meetingId: id,
        timestampSec: parsed.data.timestampSec,
        label: parsed.data.label,
        segmentIndex: parsed.data.segmentIndex,
        createdBy: req.auth?.userId,
        createdAt: new Date().toISOString(),
      };
      const bookmarks = await db.addBookmark(bookmark);
      res.status(201).json({ success: true, bookmark, bookmarks });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/:id/bookmarks/:bookmarkId', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) return;

      const meeting = await db.getMeetingById(id);
      if (!meeting) {
        res.status(404).json({ error: 'Meeting not found' });
        return;
      }

      const bookmarkId = String(req.params.bookmarkId);
      const bookmarks = await db.deleteBookmark(id, bookmarkId);
      res.json({ success: true, bookmarks });
    } catch (err) {
      handleRouteError(res, err);
    }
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

    const [meeting, segments] = await Promise.all([
      db.getMeetingById(id),
      db.getTranscriptSegments(id),
    ]);
    res.json({ success: true, segment: updated, meeting, segments });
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
      const title = meetingTitle || 'Uploaded Audio Meeting';
      await db.createScheduledMeeting({
        id,
        orgId: req.auth!.orgId,
        createdBy: req.auth!.userId,
        meetingTitle: title,
        provider: 'GOOGLE_MEET',
        meetingUrl: 'https://meet.google.com/local-audio-upload',
        scheduledAt: now,
        originalTimezone: timezone || 'UTC',
        state: 'PROCESSING',
        fencingToken: 1,
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        botDisplayName: botName || 'Sampark Saathi AI Meeting Assistant',
        botEmail: botEmail || undefined,
        captureSource: 'BOT',
        recordingPreferences: { recordVideo: false, recordAudio: true, captureSlides: false },
        createdAt: now,
        updatedAt: now,
      });
      const record: MeetingSummary = {
        id,
        meetingTitle: title,
        meetingUrl: 'https://meet.google.com/local-audio-upload',
        platform: 'GOOGLE_MEET',
        status: 'PENDING',
        lifecycleState: 'PROCESSING',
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
    if (req.auth?.userId !== 'bot-service') {
      const { authorized } = await getAuthorizedSession(db, id, req, res);
      if (!authorized) {
        if (file?.path && fs.existsSync(file.path)) {
          fs.unlinkSync(file.path);
        }
        return;
      }
    }
    if (!file) {
      res.status(400).json({ error: 'Audio file is required' });
      return;
    }

    const existing = await db.getMeetingById(id);
    if (!existing) {
      if (file.path && fs.existsSync(file.path)) {
        fs.unlinkSync(file.path);
      }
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
      const session = await db.getSessionById(id);
      await releaseAssignedWorker(session?.workerId, id, 'COMPLETED');
      await db.releaseBotIdentityLeaseBySession(id).catch(() => {});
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

    const workerStopped = await stopAssignedWorker(db, session, id);
    const botCaptions = await botService.closeBot(id);

    // Wait for active worker upload OR an in-flight background finalization (skipping wait when orphaned)
    const maxAttempts = workerStopped || isFinalizationInFlight(id) ? 240 : 4;
    let diskAudioFile: string | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const currentSession = await db.getSessionById(id);
      if (currentSession?.state === 'COMPLETED') {
        const completedMeeting = await db.getMeetingById(id);
        if (completedMeeting) {
          await releaseAssignedWorker(session?.workerId, id, 'COMPLETED');
          await db.releaseBotIdentityLeaseBySession(id).catch(() => {});
          res.json({ message: 'Meeting ended and summarized successfully', meeting: completedMeeting });
          return;
        }
      }

      diskAudioFile = await findBestLocalAudioForMeeting(db, recordingsDir, id);
      const inFlight = isFinalizationInFlight(id);
      if (!workerStopped && !inFlight) break;
      if (diskAudioFile && currentSession?.state !== 'PROCESSING' && !inFlight) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    if (!diskAudioFile) {
      diskAudioFile = await findBestLocalAudioForMeeting(db, recordingsDir, id);
    }

    const webmPath = path.join(recordingsDir, `${id}.webm`);
    const mp3Path = path.join(recordingsDir, `${id}_audio.mp3`);
    const resolvedAudioUrl = fs.existsSync(mp3Path)
      ? `/api/media/recordings/${id}_audio.mp3`
      : diskAudioFile && diskAudioFile.includes(`${path.sep}uploads${path.sep}`)
        ? `/api/media/uploads/${path.basename(diskAudioFile)}`
        : existing.audioUrl;

    try {
      const result = await finalizeMeeting(db, transcriptionService, summarizer, {
        meetingId: id,
        sourceComponent: 'manual-end',
        audioFilePath: diskAudioFile,
        audioUrl: resolvedAudioUrl,
        videoUrl: fs.existsSync(webmPath) ? `/api/media/recordings/${id}.webm` : existing.videoUrl,
        providedTranscript: req.body?.transcript || botCaptions || existing.rawTranscript,
      });

      if (result.alreadyProcessing) {
        res.status(202).json({ message: 'Finalization already in progress or completed', meeting: await db.getMeetingById(id) });
        return;
      }

      await releaseAssignedWorker(session?.workerId, id, 'COMPLETED');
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
