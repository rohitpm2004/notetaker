import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseService } from './database.js';
import { DeepSeekSummarizerService } from './deepseek.js';
import { WhisperTranscriptionService } from './transcription.js';
import { NativeMeetingBotService } from './bot.js';
import { WorkerManager } from './services/workerManager.js';
import { WorkerOrchestrator } from './services/workerOrchestrator.js';
import { BotIdentityManager } from './services/botIdentityManager.js';
import { MeetingScheduler } from './services/scheduler.js';
import { CalendarSyncService } from './services/calendarSyncService.js';
import { CalendarAutoDispatcher } from './services/calendarAutoDispatcher.js';
import { createMediaOrgGuard, requireUserAuth } from './services/security.js';
import { reconcileInterruptedProcessingMeetings } from './services/finalization.js';

// Modular route handlers
import { createHealthRouter } from './routes/health.js';
import { createConfigRouter } from './routes/config.js';
import { createBotRouter } from './routes/bot.js';
import { eventsRouter } from './routes/events.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createMeetingsRouter } from './routes/meetings.js';
import { createCalendarRouter } from './routes/calendar.js';
import { createAuthRouter } from './routes/auth.js';
import { createAdminRouter } from './routes/admin.js';
import { ProviderRegistry } from './providers/ProviderRegistry.js';

dotenv.config();

const app = express();
const port = process.env.PORT || 5000;

const allowedOrigins = [
  process.env.CLIENT_URL,
  process.env.APP_PUBLIC_URL,
  process.env.CONTROL_PLANE_PUBLIC_URL,
]
  .filter((v): v is string => Boolean(v && v.trim()))
  .map((v) => v.trim().replace(/\/+$/, ''));

const useCorsAllowlist =
  process.env.NODE_ENV === 'production' &&
  Boolean(process.env.CLIENT_URL || process.env.APP_PUBLIC_URL);

app.use(
  cors({
    origin: useCorsAllowlist
      ? (origin, callback) => {
          if (!origin || allowedOrigins.includes(origin.replace(/\/+$/, ''))) {
            callback(null, true);
            return;
          }
          callback(new Error('Origin not allowed by CORS'));
        }
      : true,
    credentials: true,
  })
);
app.use(
  express.json({
    limit: '50mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);

// Media and recording directory configuration
const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const getRootDir = () => (process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd());
const recordingsDir = path.resolve(getRootDir(), 'bot-engine', 'assets', 'recordings');

// Multer storage for client uploads
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp3';
    const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    cb(null, `${uniqueSuffix}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['.mp3', '.wav', '.m4a', '.webm', '.mp4', '.ogg'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext) || file.mimetype.startsWith('audio/') || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported media file type.'));
    }
  },
});

// Services Initialization
const db = new DatabaseService();
const summarizer = new DeepSeekSummarizerService();
const transcriptionService = new WhisperTranscriptionService();
const botService = new NativeMeetingBotService();
const workerManager = new WorkerManager(db);
const workerOrchestrator = new WorkerOrchestrator(db, workerManager);
const botIdentityManager = new BotIdentityManager(db);
const providerRegistry = new ProviderRegistry();
const scheduler = new MeetingScheduler(
  db,
  workerManager,
  async (session) => {
    await botService.launchBot(session.id, session.meetingUrl, session.botDisplayName);
  },
  botIdentityManager,
  providerRegistry,
  workerOrchestrator
);
const calendarSyncService = new CalendarSyncService(db, providerRegistry);
const calendarAutoDispatcher = new CalendarAutoDispatcher(db, scheduler);

// Static media streaming for recordings and uploaded audio with strict org-ownership checks and HTTP Range support
app.use('/api/media/uploads', requireUserAuth, createMediaOrgGuard(db, 'uploads'), express.static(uploadsDir));
app.use('/api/media/recordings', requireUserAuth, createMediaOrgGuard(db, 'recordings'), express.static(recordingsDir));

// Startup worker pool & cron triggers
if (process.env.NODE_ENV !== 'test') {
  db.initPromise.then(async () => {
    await workerManager.seedConfiguredWorkers();
    await botIdentityManager.seedDefaultBotIdentities();
    reconcileInterruptedProcessingMeetings(db, transcriptionService, summarizer, recordingsDir).catch((err) => {
      console.warn('[STARTUP-RECONCILE] Interrupted processing recovery error:', err?.message || err);
    });
    scheduler.start(5000);
    workerManager.startHealthMonitor(30_000);
    calendarSyncService.startPeriodicSync(Number(process.env.GOOGLE_CALENDAR_RECONCILE_SECONDS || 60));
    calendarAutoDispatcher.start(30);
  });
}

// Mount Modular Express Routers
app.use('/api', createHealthRouter(db, workerManager, workerOrchestrator));
app.use('/api/config', createConfigRouter(transcriptionService, summarizer));
app.use('/api/bot', createBotRouter(botIdentityManager, workerOrchestrator));
app.use('/api/events', eventsRouter);

const webhooksRouter = createWebhooksRouter(
  db,
  transcriptionService,
  summarizer,
  workerManager,
  botIdentityManager,
  providerRegistry,
  recordingsDir,
  scheduler,
  workerOrchestrator
);
app.use('/api/webhooks', webhooksRouter);
app.use('/', webhooksRouter); // Support legacy /v2/meeting/app/bot/status and /api/bot-engine/webhook
app.use(
  '/api/admin',
  createAdminRouter(
    db,
    providerRegistry,
    async (eventId) => {
      const evtRecord = await db.getWebhookEventById(eventId);
      if (!evtRecord) return { replayed: false, error: 'Webhook event not found' };
      const provider = providerRegistry.get(evtRecord.source === 'RECALL' ? 'RECALL' : 'SELF_HOSTED');
      const normalized = provider.normalizeWebhookEvent(evtRecord.payload);
      if (!normalized) return { replayed: false, error: 'Payload could not be normalized' };
      await webhooksRouter.applyNormalizedEvent(normalized);
      await db.markWebhookEventProcessed(eventId);
      return { replayed: true };
    },
    botIdentityManager,
    workerOrchestrator
  )
);

app.use(
  '/api/meetings',
  createMeetingsRouter(
    db,
    transcriptionService,
    summarizer,
    botService,
    workerManager,
    scheduler,
    upload,
    recordingsDir,
    workerOrchestrator
  )
);
app.use('/api/auth', createAuthRouter(db, calendarSyncService));
app.use('/api/calendar', createCalendarRouter(db, calendarSyncService, requireUserAuth));

if (process.env.NODE_ENV !== 'test') {
  app.listen(port, () => {
    console.log(`Server listening on http://localhost:${port}`);
  });
}

export { app, db, scheduler, workerManager };
