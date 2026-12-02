import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import {
  BotIdentityAuditLog,
  BotIdentityRecord,
  CalendarConnection,
  CalendarEvent,
  CalendarEventOverride,
  CalendarEventSubscriber,
  CalendarSyncState,
  CaptureProviderType,
  MeetingAccessClassification,
  MeetingArtifact,
  MeetingEventRecord,
  MeetingJob,
  MeetingParticipant,
  MeetingParticipantEvent,
  MeetingSession,
  MeetingState,
  MeetingSummary,
  MeetingWorker,
  OrgJoinStrategy,
  OrgPolicyRecord,
  TranscriptSegment,
  UserProfile,
  WebhookEventRecord,
} from './types.js';
import { assertTransition, mapStateToLegacyStatus } from './services/stateMachine.js';
import { eventBus } from './services/eventBus.js';

const { Pool } = pg;

const SENSITIVE_DIAGNOSTIC_KEY_RE =
  /cookie|token|password|secret|authorization|storage_?state|credential|jwt|sid|api_?key|bearer/i;

export function sanitizeTextValue(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+\b/g, '[REDACTED_JWT]')
    .replace(/(cookie|authorization|token|password|secret|sid)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s;,&]+)/gi, '$1=[REDACTED]')
    .replace(/"(password|token|secret|cookie|authorization|apiKey|sid)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
}

export function sanitizeDiagnostics(input: Record<string, unknown>): Record<string, unknown> {
  const cleanValue = (val: unknown): unknown => {
    if (typeof val === 'string') return sanitizeTextValue(val);
    if (Array.isArray(val)) return val.map(cleanValue);
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (SENSITIVE_DIAGNOSTIC_KEY_RE.test(k)) continue;
        out[k] = cleanValue(v);
      }
      return out;
    }
    return val;
  };
  return cleanValue(input) as Record<string, unknown>;
}

export class DatabaseService {
  private pool: pg.Pool | null = null;
  private isPgConnected = false;

  // In-memory / local JSON fallback stores (used when PostgreSQL is unavailable in local dev/tests)
  private memoryStore: Map<string, MeetingSummary> = new Map();
  private sessionStore: Map<string, MeetingSession> = new Map();
  private eventsStore: Map<string, MeetingEventRecord[]> = new Map();
  private participantsStore: Map<string, MeetingParticipant[]> = new Map();
  private participantEventsStore: Map<string, MeetingParticipantEvent[]> = new Map();
  private artifactsStore: Map<string, MeetingArtifact[]> = new Map();
  private segmentsStore: Map<string, TranscriptSegment[]> = new Map();
  private workersStore: Map<string, MeetingWorker> = new Map();
  private jobsStore: Map<string, MeetingJob> = new Map();
  private webhookIds: Set<string> = new Set();
  private webhookEventsStore: Map<string, WebhookEventRecord> = new Map();
  private calendarConnectionsStore: Map<string, CalendarConnection> = new Map();
  private calendarEventsStore: Map<string, CalendarEvent> = new Map();
  private calendarSyncStatesStore: Map<string, CalendarSyncState> = new Map();
  private calendarSubscribersStore: Map<string, CalendarEventSubscriber> = new Map();
  private orgPoliciesStore: Map<string, OrgPolicyRecord> = new Map();
  private usersStore: Map<string, UserProfile> = new Map();
  private botIdentitiesStore: Map<string, BotIdentityRecord> = new Map();
  private botIdentityLeasesStore: Map<string, Set<string>> = new Map();
  private botIdentityAuditStore: BotIdentityAuditLog[] = [];

  private localDbPath: string;
  public readonly initPromise: Promise<void>;

  constructor(options?: { disablePostgres?: boolean; localDbPath?: string }) {
    this.localDbPath = options?.localDbPath ?? path.resolve(process.cwd(), 'local_meetings_db.json');
    this.loadFromLocalFile();

    if (options?.disablePostgres) {
      this.initPromise = Promise.resolve();
      return;
    }

    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) {
      this.initPromise = Promise.resolve();
      return;
    }

    this.pool = new Pool({
      connectionString: dbUrl,
      connectionTimeoutMillis: 3000,
    });

    this.initPromise = this.initPostgres();

    // Auto-reconnect retry loop if PostgreSQL boots after server or temporarily restarts
    setInterval(() => {
      if (!this.isPgConnected && this.pool) {
        this.initPostgres().catch(() => { });
      }
    }, 5000).unref();
  }

  public isPostgresReady(): boolean {
    return this.isPgConnected;
  }

  private loadFromLocalFile() {
    try {
      if (fs.existsSync(this.localDbPath)) {
        const data = fs.readFileSync(this.localDbPath, 'utf8');
        const list: MeetingSummary[] = JSON.parse(data);
        for (const item of list) {
          this.memoryStore.set(item.id, item);
          if (!this.sessionStore.has(item.id)) {
            this.sessionStore.set(item.id, {
              id: item.id,
              orgId: 'default-org',
              createdBy: 'legacy',
              meetingTitle: item.meetingTitle,
              provider: item.platform || 'GOOGLE_MEET',
              meetingUrl: item.meetingUrl,
              scheduledAt: item.scheduledAt || item.createdAt,
              originalTimezone: item.originalTimezone || 'UTC',
              state: item.lifecycleState || (item.status === 'COMPLETED' ? 'COMPLETED' : 'SCHEDULED'),
              fencingToken: 0,
              maxDurationMinutes: 480,
              emptyGraceSeconds: 300,
              botDisplayName: item.botDisplayName || 'Sampark Saathi AI Meeting Assistant',
              botEmail: item.botEmail,
              captureSource: item.captureSource || 'BOT',
              recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
              createdAt: item.createdAt,
              updatedAt: item.createdAt,
            });
          }
        }
      }
    } catch (err) {
      console.warn('Could not read local_meetings_db.json, starting fresh store:', err);
    }
  }

  private persistToLocalFile() {
    try {
      const data = JSON.stringify(Array.from(this.memoryStore.values()), null, 2);
      fs.writeFileSync(this.localDbPath, data, 'utf8');
    } catch (err) {
      console.error('Failed to write local JSON DB:', err);
    }
  }

  private async initPostgres(): Promise<void> {
    if (!this.pool) return;
    try {
      const client = await this.pool.connect();
      try {
        const migrationsDir = path.resolve(process.cwd(), 'migrations');
        if (fs.existsSync(migrationsDir)) {
          const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
          for (const file of files) {
            const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
            await client.query(sql);
          }
        }
        this.isPgConnected = true;
        console.log('PostgreSQL connected and migrations applied.');
      } finally {
        client.release();
      }
    } catch (err) {
      console.warn('PostgreSQL unavailable; using in-memory/local fallback:', (err as Error).message);
      this.isPgConnected = false;
    }
  }

  // --- Sessions & Transactional Outbox ---

  public async createScheduledMeeting(
    session: MeetingSession,
    initialJob?: MeetingJob
  ): Promise<MeetingSession> {
    const sanitizedDiagnostics = session.diagnostics
      ? sanitizeDiagnostics(session.diagnostics)
      : undefined;
    const sessionToSave: MeetingSession = sanitizedDiagnostics
      ? { ...session, diagnostics: sanitizedDiagnostics }
      : session;

    this.sessionStore.set(sessionToSave.id, sessionToSave);
    const summary: MeetingSummary = {
      id: sessionToSave.id,
      meetingTitle: sessionToSave.meetingTitle,
      meetingUrl: sessionToSave.meetingUrl,
      platform: sessionToSave.provider,
      status: mapStateToLegacyStatus(sessionToSave.state),
      lifecycleState: sessionToSave.state,
      scheduledAt: sessionToSave.scheduledAt,
      originalTimezone: sessionToSave.originalTimezone,
      rawTranscript: '',
      botEmail: sessionToSave.botEmail,
      botDisplayName: sessionToSave.botDisplayName,
      captureSource: sessionToSave.captureSource,
      errorCode: sessionToSave.errorCode,
      diagnostics: sanitizedDiagnostics,
      createdAt: sessionToSave.createdAt,
    };
    this.memoryStore.set(sessionToSave.id, summary);
    this.persistToLocalFile();

    const initEvent: MeetingEventRecord = {
      meetingId: sessionToSave.id,
      oldState: null,
      newState: sessionToSave.state,
      eventType: 'MEETING_CREATED',
      sourceComponent: 'control-plane',
      occurredAt: sessionToSave.createdAt,
    };
    this.pushLocalEvent(initEvent);

    if (initialJob) {
      this.jobsStore.set(initialJob.id, initialJob);
    }

    if (this.isPgConnected && this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO meeting_sessions (
            id, org_id, created_by, meeting_title, provider, meeting_url,
            scheduled_at, original_timezone, state, fencing_token,
            max_duration_minutes, empty_grace_seconds, bot_display_name,
            bot_email, bot_identity_id, identity_mode, join_eligibility_note,
            guest_escalation_used, capture_source, capture_provider, external_bot_id, admission_status,
            access_classification, dedup_key, recording_preferences, diagnostics, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
          [
            sessionToSave.id,
            sessionToSave.orgId,
            sessionToSave.createdBy,
            sessionToSave.meetingTitle,
            sessionToSave.provider,
            sessionToSave.meetingUrl,
            sessionToSave.scheduledAt,
            sessionToSave.originalTimezone,
            sessionToSave.state,
            sessionToSave.fencingToken,
            sessionToSave.maxDurationMinutes,
            sessionToSave.emptyGraceSeconds,
            sessionToSave.botDisplayName,
            sessionToSave.botEmail || null,
            sessionToSave.botIdentityId || null,
            sessionToSave.identityMode || null,
            sessionToSave.joinEligibilityNote || null,
            Boolean(sessionToSave.guestEscalationUsed),
            sessionToSave.captureSource,
            sessionToSave.captureProvider || 'SELF_HOSTED',
            sessionToSave.externalBotId || null,
            sessionToSave.admissionStatus || null,
            sessionToSave.accessClassification || null,
            sessionToSave.dedupKey || null,
            JSON.stringify(sessionToSave.recordingPreferences || {}),
            sanitizedDiagnostics ? JSON.stringify(sanitizedDiagnostics) : null,
            sessionToSave.createdAt,
            sessionToSave.updatedAt,
          ]
        );
        await client.query(
          `INSERT INTO meeting_events (meeting_id, old_state, new_state, event_type, source_component, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [initEvent.meetingId, null, initEvent.newState, initEvent.eventType, initEvent.sourceComponent, initEvent.occurredAt]
        );
        if (initialJob) {
          await client.query(
            `INSERT INTO meeting_jobs (
              id, meeting_id, job_type, idempotency_key, status, run_at,
              fencing_token, attempts, max_attempts, payload, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            ON CONFLICT (idempotency_key) DO NOTHING`,
            [
              initialJob.id,
              initialJob.meetingId,
              initialJob.jobType,
              initialJob.idempotencyKey,
              initialJob.status,
              initialJob.runAt,
              initialJob.fencingToken,
              initialJob.attempts,
              initialJob.maxAttempts,
              JSON.stringify(initialJob.payload),
              initialJob.createdAt,
              initialJob.updatedAt,
            ]
          );
        }
        await client.query(
          `INSERT INTO meeting_summaries (
            id, meeting_title, meeting_url, platform, status, raw_transcript, capture_source, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
          [
            summary.id,
            summary.meetingTitle,
            summary.meetingUrl,
            summary.platform,
            summary.status,
            '',
            summary.captureSource,
            summary.createdAt,
          ]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    return sessionToSave;
  }

  public async getAllSessions(orgId?: string): Promise<MeetingSession[]> {
    if (this.isPgConnected && this.pool) {
      const sql = orgId
        ? 'SELECT * FROM meeting_sessions WHERE org_id = $1 ORDER BY created_at DESC'
        : 'SELECT * FROM meeting_sessions ORDER BY created_at DESC';
      const res = await this.pool.query(sql, orgId ? [orgId] : []);
      return res.rows.map((r) => this.mapRowToSession(r));
    }
    return Array.from(this.sessionStore.values())
      .filter((s) => !orgId || s.orgId === orgId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  public async getSessionById(id: string, orgId?: string): Promise<MeetingSession | undefined> {
    if (this.isPgConnected && this.pool) {
      const sql = orgId
        ? 'SELECT * FROM meeting_sessions WHERE id = $1 AND org_id = $2'
        : 'SELECT * FROM meeting_sessions WHERE id = $1';
      const params = orgId ? [id, orgId] : [id];
      const res = await this.pool.query(sql, params);
      if (res.rows.length > 0) {
        return this.mapRowToSession(res.rows[0]);
      }
      return undefined;
    }
    const local = this.sessionStore.get(id);
    if (local && orgId && local.orgId !== orgId) return undefined;
    return local;
  }

  public async transitionMeetingState(
    meetingId: string,
    toState: MeetingState,
    eventType: string,
    sourceComponent: string,
    updates?: Partial<
      Pick<
        MeetingSession,
        | 'workerId'
        | 'fencingToken'
        | 'actualDispatchAt'
        | 'actualJoinAt'
        | 'actualCompletedAt'
        | 'dispatchDelayMs'
        | 'admissionDurationMs'
        | 'errorCode'
        | 'errorMessage'
      >
    >,
    errorDetails?: Record<string, unknown>
  ): Promise<MeetingSession> {
    const current = await this.getSessionById(meetingId);
    if (!current) {
      throw new Error(`Meeting session ${meetingId} not found`);
    }

    assertTransition(meetingId, current.state, toState);

    const now = new Date().toISOString();
    const nextSession: MeetingSession = {
      ...current,
      ...updates,
      state: toState,
      updatedAt: now,
    };

    this.sessionStore.set(meetingId, nextSession);
    const existingSummary = this.memoryStore.get(meetingId);
    if (existingSummary) {
      existingSummary.status = mapStateToLegacyStatus(toState);
      existingSummary.lifecycleState = toState;
      existingSummary.workerId = nextSession.workerId;
      existingSummary.dispatchDelayMs = nextSession.dispatchDelayMs;
      existingSummary.admissionDurationMs = nextSession.admissionDurationMs;
      existingSummary.errorCode = nextSession.errorCode;
      existingSummary.errorMessage = nextSession.errorMessage;
      this.memoryStore.set(meetingId, existingSummary);
      this.persistToLocalFile();
    }

    const evt: MeetingEventRecord = {
      meetingId,
      oldState: current.state,
      newState: toState,
      eventType,
      sourceComponent,
      errorDetails,
      occurredAt: now,
    };
    this.pushLocalEvent(evt);

    if (this.isPgConnected && this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE meeting_sessions SET
            state = $2,
            worker_id = COALESCE($3, worker_id),
            fencing_token = COALESCE($4, fencing_token),
            actual_dispatch_at = COALESCE($5, actual_dispatch_at),
            actual_join_at = COALESCE($6, actual_join_at),
            actual_completed_at = COALESCE($7, actual_completed_at),
            dispatch_delay_ms = COALESCE($8, dispatch_delay_ms),
            admission_duration_ms = COALESCE($9, admission_duration_ms),
            error_code = COALESCE($10, error_code),
            error_message = COALESCE($11, error_message),
            updated_at = $12
           WHERE id = $1`,
          [
            meetingId,
            toState,
            updates?.workerId ?? null,
            updates?.fencingToken ?? null,
            updates?.actualDispatchAt ?? null,
            updates?.actualJoinAt ?? null,
            updates?.actualCompletedAt ?? null,
            updates?.dispatchDelayMs ?? null,
            updates?.admissionDurationMs ?? null,
            updates?.errorCode ?? null,
            updates?.errorMessage ?? null,
            now,
          ]
        );
        await client.query(
          `INSERT INTO meeting_events (meeting_id, old_state, new_state, event_type, source_component, error_details, occurred_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [meetingId, current.state, toState, eventType, sourceComponent, errorDetails ? JSON.stringify(errorDetails) : null, now]
        );
        await client.query('UPDATE meeting_summaries SET status = $2 WHERE id = $1', [
          meetingId,
          mapStateToLegacyStatus(toState),
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    eventBus.publish({
      type: this.mapStateToNotificationType(toState),
      meetingId,
      orgId: nextSession.orgId,
      state: toState,
      message: `${nextSession.meetingTitle}: ${toState.replace(/_/g, ' ').toLowerCase()}`,
      timestamp: now,
      metadata: { eventType, sourceComponent, errorMessage: nextSession.errorMessage },
    });

    return nextSession;
  }

  /**
   * Atomically claims the transition into PROCESSING so concurrent completion triggers
   * (/end, /audio, webhooks) cannot summarize the same meeting twice.
   */
  public async claimProcessingLock(meetingId: string, sourceComponent: string): Promise<boolean> {
    if (this.isPgConnected && this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query(
          `UPDATE meeting_sessions
           SET state = 'PROCESSING', updated_at = NOW()
           WHERE id = $1 AND state NOT IN ('PROCESSING', 'COMPLETED', 'CANCELLED')
           RETURNING state`,
          [meetingId]
        );
        if (res.rowCount === 0) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query(
          `INSERT INTO meeting_events (meeting_id, old_state, new_state, event_type, source_component)
           VALUES ($1, NULL, 'PROCESSING', 'CLAIM_PROCESSING_LOCK', $2)`,
          [meetingId, sourceComponent]
        );
        await client.query('COMMIT');
        return true;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const current = this.sessionStore.get(meetingId);
    if (!current) return false;
    if (current.state === 'PROCESSING' || current.state === 'COMPLETED' || current.state === 'CANCELLED') {
      return false;
    }
    const prev = current.state;
    current.state = 'PROCESSING';
    current.updatedAt = new Date().toISOString();
    this.sessionStore.set(meetingId, current);
    this.pushLocalEvent({
      meetingId,
      oldState: prev,
      newState: 'PROCESSING',
      eventType: 'CLAIM_PROCESSING_LOCK',
      sourceComponent,
      occurredAt: current.updatedAt,
    });
    return true;
  }

  // --- Legacy & Dashboard Meeting Summary API ---

  public async saveMeeting(meeting: MeetingSummary): Promise<void> {
    this.memoryStore.set(meeting.id, meeting);
    this.persistToLocalFile();

    const existingSession = this.sessionStore.get(meeting.id);
    if (!existingSession) {
      this.sessionStore.set(meeting.id, {
        id: meeting.id,
        orgId: 'default-org',
        createdBy: 'system',
        meetingTitle: meeting.meetingTitle,
        provider: meeting.platform || 'GOOGLE_MEET',
        meetingUrl: meeting.meetingUrl,
        scheduledAt: meeting.scheduledAt || meeting.createdAt,
        originalTimezone: meeting.originalTimezone || 'UTC',
        state: meeting.lifecycleState || (meeting.status === 'COMPLETED' ? 'COMPLETED' : 'QUEUED'),
        fencingToken: 0,
        maxDurationMinutes: 480,
        emptyGraceSeconds: 300,
        botDisplayName: meeting.botDisplayName || 'Sampark Saathi AI Meeting Assistant',
        botEmail: meeting.botEmail,
        captureSource: meeting.captureSource,
        recordingPreferences: { recordVideo: true, recordAudio: true, captureSlides: true },
        createdAt: meeting.createdAt,
        updatedAt: new Date().toISOString(),
      });
    } else if (meeting.lifecycleState) {
      existingSession.state = meeting.lifecycleState;
      existingSession.updatedAt = new Date().toISOString();
    }

    if (this.isPgConnected && this.pool) {
      try {
        await this.pool.query(
          `INSERT INTO meeting_summaries (
            id, meeting_title, meeting_url, platform, company_name, status,
            raw_transcript, audio_url, video_url, structured_summary, capture_source, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (id) DO UPDATE SET
            meeting_title = EXCLUDED.meeting_title,
            company_name = COALESCE(EXCLUDED.company_name, meeting_summaries.company_name),
            status = EXCLUDED.status,
            raw_transcript = EXCLUDED.raw_transcript,
            structured_summary = EXCLUDED.structured_summary,
            audio_url = COALESCE(EXCLUDED.audio_url, meeting_summaries.audio_url),
            video_url = COALESCE(EXCLUDED.video_url, meeting_summaries.video_url);`,
          [
            meeting.id,
            meeting.meetingTitle,
            meeting.meetingUrl,
            meeting.platform,
            meeting.companyName || null,
            meeting.status,
            meeting.rawTranscript,
            meeting.audioUrl || null,
            meeting.videoUrl || null,
            meeting.structuredSummary ? JSON.stringify(meeting.structuredSummary) : null,
            meeting.captureSource,
            meeting.createdAt,
          ]
        );
      } catch (err) {
        console.error('Failed to write meeting to PostgreSQL, preserved locally:', err);
      }
    }
  }

  public async getMeetingById(id: string): Promise<MeetingSummary | undefined> {
    if (this.isPgConnected && this.pool) {
      try {
        const res = await this.pool.query(
          `SELECT m.*, s.state AS lifecycle_state, s.scheduled_at, s.original_timezone,
                  s.dispatch_delay_ms, s.admission_duration_ms, s.worker_id, s.error_code, s.error_message, s.diagnostics, s.bot_display_name
           FROM meeting_summaries m
           LEFT JOIN meeting_sessions s ON s.id = m.id
           WHERE m.id = $1`,
          [id]
        );
        if (res.rows.length > 0) {
          return this.mapRowToSummary(res.rows[0]);
        }
      } catch (err) {
        console.error('PostgreSQL query error, falling back to memory store:', err);
      }
    }
    const summary = this.memoryStore.get(id);
    if (!summary) return undefined;
    const session = this.sessionStore.get(id);
    return {
      ...summary,
      lifecycleState: session?.state ?? summary.lifecycleState,
      scheduledAt: session?.scheduledAt ?? summary.scheduledAt,
      originalTimezone: session?.originalTimezone ?? summary.originalTimezone,
      dispatchDelayMs: session?.dispatchDelayMs ?? summary.dispatchDelayMs,
      admissionDurationMs: session?.admissionDurationMs ?? summary.admissionDurationMs,
      workerId: session?.workerId ?? summary.workerId,
      errorCode: session?.errorCode ?? summary.errorCode,
      errorMessage: session?.errorMessage ?? summary.errorMessage,
      diagnostics: session?.diagnostics ?? summary.diagnostics,
      transcriptSegments: this.segmentsStore.get(id),
      participants: this.participantsStore.get(id),
      artifacts: this.artifactsStore.get(id),
    };
  }

  public async getAllMeetings(orgId?: string): Promise<MeetingSummary[]> {
    if (this.isPgConnected && this.pool) {
      try {
        const res = orgId
          ? await this.pool.query(
            `SELECT m.*, s.state AS lifecycle_state, s.scheduled_at, s.original_timezone,
                      s.dispatch_delay_ms, s.admission_duration_ms, s.worker_id, s.error_code, s.error_message, s.diagnostics, s.bot_display_name
               FROM meeting_summaries m
               LEFT JOIN meeting_sessions s ON s.id = m.id
               WHERE COALESCE(s.org_id, 'default-org') = $1
               ORDER BY m.created_at DESC`,
            [orgId]
          )
          : await this.pool.query(
            `SELECT m.*, s.state AS lifecycle_state, s.scheduled_at, s.original_timezone,
                      s.dispatch_delay_ms, s.admission_duration_ms, s.worker_id, s.error_code, s.error_message, s.diagnostics, s.bot_display_name
               FROM meeting_summaries m
               LEFT JOIN meeting_sessions s ON s.id = m.id
               ORDER BY m.created_at DESC`
          );
        return res.rows.map((r) => this.mapRowToSummary(r));
      } catch (err) {
        console.error('PostgreSQL query error, falling back to memory store:', err);
      }
    }

    return Array.from(this.memoryStore.values())
      .filter((m) => {
        if (!orgId) return true;
        const s = this.sessionStore.get(m.id);
        return !s || s.orgId === orgId;
      })
      .map((m) => {
        const s = this.sessionStore.get(m.id);
        return {
          ...m,
          lifecycleState: s?.state ?? m.lifecycleState,
          scheduledAt: s?.scheduledAt ?? m.scheduledAt,
          originalTimezone: s?.originalTimezone ?? m.originalTimezone,
          workerId: s?.workerId ?? m.workerId,
          errorCode: s?.errorCode ?? m.errorCode,
          errorMessage: s?.errorMessage ?? m.errorMessage,
          diagnostics: s?.diagnostics ?? m.diagnostics,
        };
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  // --- Workers & Leases ---

  public async upsertWorkerHeartbeat(worker: MeetingWorker): Promise<void> {
    this.workersStore.set(worker.workerId, worker);
    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `INSERT INTO meeting_workers (worker_id, status, active_meeting_id, last_heartbeat, capacity, max_capacity, endpoint_url, metadata, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (worker_id) DO UPDATE SET
           status = EXCLUDED.status,
           active_meeting_id = EXCLUDED.active_meeting_id,
           last_heartbeat = EXCLUDED.last_heartbeat,
           capacity = EXCLUDED.capacity,
           endpoint_url = COALESCE(EXCLUDED.endpoint_url, meeting_workers.endpoint_url),
           metadata = EXCLUDED.metadata,
           updated_at = EXCLUDED.updated_at`,
        [
          worker.workerId,
          worker.status,
          worker.activeMeetingId || null,
          worker.lastHeartbeat,
          worker.capacity,
          worker.maxCapacity,
          worker.endpointUrl || null,
          JSON.stringify(worker.metadata || {}),
          worker.updatedAt,
        ]
      );
    }
  }

  public async getWorkers(): Promise<MeetingWorker[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query('SELECT * FROM meeting_workers ORDER BY worker_id');
      return res.rows.map((r) => ({
        workerId: r.worker_id,
        status: r.status,
        activeMeetingId: r.active_meeting_id || undefined,
        lastHeartbeat: r.last_heartbeat,
        capacity: r.capacity,
        maxCapacity: r.max_capacity,
        endpointUrl: r.endpoint_url || undefined,
        metadata: r.metadata,
        updatedAt: r.updated_at,
      }));
    }
    return Array.from(this.workersStore.values());
  }

  // --- Jobs Outbox ---

  public async upsertJob(job: MeetingJob): Promise<void> {
    this.jobsStore.set(job.id, job);
    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `INSERT INTO meeting_jobs (
          id, meeting_id, job_type, idempotency_key, status, run_at,
          lease_owner, lease_expires_at, fencing_token, attempts, max_attempts,
          last_error, payload, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        ON CONFLICT (id) DO UPDATE SET
          status = EXCLUDED.status,
          run_at = EXCLUDED.run_at,
          lease_owner = EXCLUDED.lease_owner,
          lease_expires_at = EXCLUDED.lease_expires_at,
          fencing_token = EXCLUDED.fencing_token,
          attempts = EXCLUDED.attempts,
          last_error = EXCLUDED.last_error,
          updated_at = EXCLUDED.updated_at`,
        [
          job.id,
          job.meetingId,
          job.jobType,
          job.idempotencyKey,
          job.status,
          job.runAt,
          job.leaseOwner || null,
          job.leaseExpiresAt || null,
          job.fencingToken,
          job.attempts,
          job.maxAttempts,
          job.lastError || null,
          JSON.stringify(job.payload),
          job.createdAt,
          job.updatedAt,
        ]
      );
    }
  }

  public async getDueJobs(nowIso: string): Promise<MeetingJob[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        `SELECT * FROM meeting_jobs
         WHERE status = 'PENDING' AND run_at <= $1
         ORDER BY run_at ASC
         LIMIT 25`,
        [nowIso]
      );
      return res.rows.map((r) => ({
        id: r.id,
        meetingId: r.meeting_id,
        jobType: r.job_type,
        idempotencyKey: r.idempotency_key,
        status: r.status,
        runAt: r.run_at,
        leaseOwner: r.lease_owner || undefined,
        leaseExpiresAt: r.lease_expires_at || undefined,
        fencingToken: Number(r.fencing_token),
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        lastError: r.last_error || undefined,
        payload: r.payload,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    }
    const nowMs = new Date(nowIso).getTime();
    return Array.from(this.jobsStore.values())
      .filter((j) => j.status === 'PENDING' && new Date(j.runAt).getTime() <= nowMs)
      .sort((a, b) => new Date(a.runAt).getTime() - new Date(b.runAt).getTime());
  }

  public async cancelPendingJobsForMeeting(meetingId: string): Promise<void> {
    for (const [id, job] of this.jobsStore.entries()) {
      if (job.meetingId === meetingId && job.status === 'PENDING') {
        this.jobsStore.set(id, { ...job, status: 'CANCELLED', updatedAt: new Date().toISOString() });
      }
    }
    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `UPDATE meeting_jobs SET status = 'CANCELLED', updated_at = NOW()
         WHERE meeting_id = $1 AND status = 'PENDING'`,
        [meetingId]
      );
    }
  }

  // --- Participants, Artifacts, Transcripts, Events, Webhook Deduplication ---

  public async recordParticipantEvent(event: MeetingParticipantEvent): Promise<void> {
    const list = this.participantEventsStore.get(event.meetingId) || [];
    list.push(event);
    this.participantEventsStore.set(event.meetingId, list);

    const roster = this.participantsStore.get(event.meetingId) || [];
    let participant = roster.find((p) => p.displayName === event.displayName);
    if (!participant) {
      participant = {
        id: `${event.meetingId}_${Buffer.from(event.displayName).toString('hex').slice(0, 16)}`,
        meetingId: event.meetingId,
        displayName: event.displayName,
        isBot: /sampark|bot|notetaker|assistant/i.test(event.displayName),
        firstJoinedAt: event.occurredAt,
      };
      roster.push(participant);
    }
    if (event.eventType === 'LEFT') {
      participant.lastLeftAt = event.occurredAt;
    } else {
      participant.lastLeftAt = undefined;
    }
    this.participantsStore.set(event.meetingId, roster);

    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `INSERT INTO meeting_participants (id, meeting_id, display_name, is_bot, first_joined_at, last_left_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET last_left_at = EXCLUDED.last_left_at`,
        [
          participant.id,
          participant.meetingId,
          participant.displayName,
          participant.isBot,
          participant.firstJoinedAt,
          participant.lastLeftAt || null,
        ]
      );
      await this.pool.query(
        `INSERT INTO meeting_participant_events (meeting_id, participant_id, display_name, event_type, occurred_at, source)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [event.meetingId, participant.id, event.displayName, event.eventType, event.occurredAt, event.source]
      );
    }
  }

  public async getParticipants(meetingId: string): Promise<MeetingParticipant[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        'SELECT * FROM meeting_participants WHERE meeting_id = $1 ORDER BY first_joined_at ASC',
        [meetingId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        meetingId: r.meeting_id,
        displayName: r.display_name,
        platformParticipantId: r.platform_participant_id || undefined,
        speakerId: r.speaker_id || undefined,
        isBot: r.is_bot,
        firstJoinedAt: r.first_joined_at,
        lastLeftAt: r.last_left_at || undefined,
      }));
    }
    return this.participantsStore.get(meetingId) || [];
  }

  public async saveArtifact(artifact: MeetingArtifact): Promise<void> {
    const list = this.artifactsStore.get(artifact.meetingId) || [];
    const idx = list.findIndex((a) => a.id === artifact.id);
    if (idx >= 0) list[idx] = artifact;
    else list.push(artifact);
    this.artifactsStore.set(artifact.meetingId, list);

    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `INSERT INTO meeting_artifacts (
          id, meeting_id, type, storage_provider, object_key, mime_type,
          file_size_bytes, duration_seconds, checksum_sha256, upload_status,
          retention_until, metadata, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO UPDATE SET
          upload_status = EXCLUDED.upload_status,
          file_size_bytes = EXCLUDED.file_size_bytes,
          checksum_sha256 = EXCLUDED.checksum_sha256`,
        [
          artifact.id,
          artifact.meetingId,
          artifact.type,
          artifact.storageProvider,
          artifact.objectKey,
          artifact.mimeType,
          artifact.fileSizeBytes,
          artifact.durationSeconds ?? null,
          artifact.checksumSha256 ?? null,
          artifact.uploadStatus,
          artifact.retentionUntil ?? null,
          JSON.stringify(artifact.metadata || {}),
          artifact.createdAt,
        ]
      );
    }
  }

  public async getArtifacts(meetingId: string): Promise<MeetingArtifact[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        'SELECT * FROM meeting_artifacts WHERE meeting_id = $1 ORDER BY created_at ASC',
        [meetingId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        meetingId: r.meeting_id,
        type: r.type,
        storageProvider: r.storage_provider,
        objectKey: r.object_key,
        mimeType: r.mime_type,
        fileSizeBytes: Number(r.file_size_bytes),
        durationSeconds: r.duration_seconds ?? undefined,
        checksumSha256: r.checksum_sha256 ?? undefined,
        uploadStatus: r.upload_status,
        retentionUntil: r.retention_until ?? undefined,
        metadata: r.metadata,
        createdAt: r.created_at,
      }));
    }
    return this.artifactsStore.get(meetingId) || [];
  }

  public async saveTranscriptSegments(meetingId: string, segments: TranscriptSegment[]): Promise<void> {
    this.segmentsStore.set(meetingId, segments);
    if (this.isPgConnected && this.pool && segments.length > 0) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM transcript_segments WHERE meeting_id = $1', [meetingId]);
        for (const seg of segments) {
          await client.query(
            `INSERT INTO transcript_segments (
              meeting_id, segment_index, start_ts, end_ts, speaker_id, speaker_name, text, confidence, language, is_partial
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              meetingId,
              seg.segmentIndex,
              seg.start,
              seg.end,
              seg.speakerId,
              seg.speakerName ?? null,
              seg.text,
              seg.confidence ?? null,
              seg.language ?? null,
              Boolean(seg.isPartial),
            ]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  public async getTranscriptSegments(meetingId: string): Promise<TranscriptSegment[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        'SELECT * FROM transcript_segments WHERE meeting_id = $1 ORDER BY segment_index ASC',
        [meetingId]
      );
      return res.rows.map((r) => ({
        segmentIndex: r.segment_index,
        start: Number(r.start_ts),
        end: Number(r.end_ts),
        speakerId: r.speaker_id,
        speakerName: r.speaker_name || undefined,
        text: r.text,
        confidence: r.confidence !== null ? Number(r.confidence) : undefined,
        language: r.language || undefined,
        isPartial: r.is_partial,
      }));
    }
    return this.segmentsStore.get(meetingId) || [];
  }

  public async updateTranscriptSegment(
    meetingId: string,
    segmentIndex: number,
    updates: Partial<TranscriptSegment>
  ): Promise<TranscriptSegment | null> {
    const segments = await this.getTranscriptSegments(meetingId);
    const seg = segments.find((s) => s.segmentIndex === segmentIndex);
    if (!seg) return null;

    if (updates.speakerId !== undefined) seg.speakerId = updates.speakerId;
    if (updates.speakerName !== undefined) seg.speakerName = updates.speakerName;
    if (updates.text !== undefined) seg.text = updates.text;

    await this.saveTranscriptSegments(meetingId, segments);
    return seg;
  }

  public async getMeetingEvents(meetingId: string): Promise<MeetingEventRecord[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        'SELECT * FROM meeting_events WHERE meeting_id = $1 ORDER BY occurred_at ASC',
        [meetingId]
      );
      return res.rows.map((r) => ({
        id: Number(r.id),
        meetingId: r.meeting_id,
        oldState: r.old_state,
        newState: r.new_state,
        eventType: r.event_type,
        sourceComponent: r.source_component,
        errorDetails: r.error_details || undefined,
        occurredAt: r.occurred_at,
      }));
    }
    return this.eventsStore.get(meetingId) || [];
  }

  public async recordWebhookEventOnce(
    eventId: string,
    source: string,
    eventType: string,
    payload: Record<string, unknown>
  ): Promise<boolean> {
    const rec: WebhookEventRecord = {
      eventId,
      source,
      eventType,
      payload,
      status: 'PROCESSING',
      attemptCount: 1,
      receivedAt: new Date().toISOString(),
    };
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        `INSERT INTO webhook_events (event_id, source, event_type, payload, status, attempt_count)
         VALUES ($1,$2,$3,$4,'PROCESSING',1)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id`,
        [eventId, source, eventType, JSON.stringify(payload)]
      );
      return (res.rowCount ?? 0) > 0;
    }
    if (this.webhookIds.has(eventId)) return false;
    this.webhookIds.add(eventId);
    this.webhookEventsStore.set(eventId, rec);
    return true;
  }

  public async markWebhookEventProcessed(eventId: string): Promise<void> {
    const local = this.webhookEventsStore.get(eventId);
    if (local) {
      local.status = 'PROCESSED';
      local.lastError = undefined;
    }
    if (this.isPgConnected && this.pool) {
      await this.pool.query(
        `UPDATE webhook_events SET status = 'PROCESSED', last_error = NULL WHERE event_id = $1`,
        [eventId]
      );
    }
  }

  public async markWebhookEventFailed(eventId: string, errorMessage: string, maxAttempts = 3): Promise<WebhookEventRecord | null> {
    const local = this.webhookEventsStore.get(eventId);
    if (local) {
      local.attemptCount += 1;
      local.lastError = errorMessage;
      local.status = local.attemptCount >= maxAttempts ? 'DEAD_LETTER' : 'FAILED';
      local.nextRetryAt = local.status === 'FAILED' ? new Date(Date.now() + 60_000).toISOString() : undefined;
    }
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        `UPDATE webhook_events
         SET attempt_count = COALESCE(attempt_count, 0) + 1,
             last_error = $2,
             status = CASE WHEN COALESCE(attempt_count, 0) + 1 >= $3 THEN 'DEAD_LETTER' ELSE 'FAILED' END,
             next_retry_at = CASE WHEN COALESCE(attempt_count, 0) + 1 >= $3 THEN NULL ELSE NOW() + INTERVAL '1 minute' END
         WHERE event_id = $1
         RETURNING *`,
        [eventId, errorMessage, maxAttempts]
      );
      if (res.rows[0]) {
        const r = res.rows[0];
        return {
          id: Number(r.id),
          eventId: r.event_id,
          source: r.source,
          eventType: r.event_type,
          payload: r.payload || {},
          status: r.status,
          attemptCount: Number(r.attempt_count || 1),
          lastError: r.last_error || undefined,
          nextRetryAt: r.next_retry_at || undefined,
          receivedAt: r.received_at,
        };
      }
    }
    return local || null;
  }

  public async getFailedOrDeadLetterWebhooks(limit = 50): Promise<WebhookEventRecord[]> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query(
        `SELECT * FROM webhook_events WHERE status IN ('FAILED', 'DEAD_LETTER') ORDER BY received_at DESC LIMIT $1`,
        [limit]
      );
      return res.rows.map((r) => ({
        id: Number(r.id),
        eventId: r.event_id,
        source: r.source,
        eventType: r.event_type,
        payload: r.payload || {},
        status: r.status,
        attemptCount: Number(r.attempt_count || 1),
        lastError: r.last_error || undefined,
        nextRetryAt: r.next_retry_at || undefined,
        receivedAt: r.received_at,
      }));
    }
    return Array.from(this.webhookEventsStore.values())
      .filter((w) => w.status === 'FAILED' || w.status === 'DEAD_LETTER')
      .slice(0, limit);
  }

  public async getWebhookEventById(eventId: string): Promise<WebhookEventRecord | null> {
    if (this.isPgConnected && this.pool) {
      const res = await this.pool.query('SELECT * FROM webhook_events WHERE event_id = $1', [eventId]);
      if (res.rows[0]) {
        const r = res.rows[0];
        return {
          id: Number(r.id),
          eventId: r.event_id,
          source: r.source,
          eventType: r.event_type,
          payload: r.payload || {},
          status: r.status,
          attemptCount: Number(r.attempt_count || 1),
          lastError: r.last_error || undefined,
          nextRetryAt: r.next_retry_at || undefined,
          receivedAt: r.received_at,
        };
      }
      return null;
    }
    return this.webhookEventsStore.get(eventId) || null;
  }

  private pushLocalEvent(evt: MeetingEventRecord) {
    const list = this.eventsStore.get(evt.meetingId) || [];
    list.push(evt);
    this.eventsStore.set(evt.meetingId, list);
  }

  private mapRowToSession(r: any): MeetingSession {
    return {
      id: r.id,
      orgId: r.org_id,
      createdBy: r.created_by,
      meetingTitle: r.meeting_title,
      provider: r.provider,
      meetingUrl: r.meeting_url,
      scheduledAt: r.scheduled_at,
      originalTimezone: r.original_timezone,
      actualDispatchAt: r.actual_dispatch_at || undefined,
      actualJoinAt: r.actual_join_at || undefined,
      actualCompletedAt: r.actual_completed_at || undefined,
      dispatchDelayMs: r.dispatch_delay_ms ?? undefined,
      admissionDurationMs: r.admission_duration_ms ?? undefined,
      state: r.state,
      workerId: r.worker_id || undefined,
      fencingToken: Number(r.fencing_token || 0),
      maxDurationMinutes: r.max_duration_minutes,
      emptyGraceSeconds: r.empty_grace_seconds,
      botDisplayName: r.bot_display_name,
      botEmail: r.bot_email || undefined,
      botIdentityId: r.bot_identity_id || undefined,
      identityMode: r.identity_mode || undefined,
      joinEligibilityNote: r.join_eligibility_note || undefined,
      guestEscalationUsed: Boolean(r.guest_escalation_used),
      captureSource: r.capture_source,
      captureProvider: (r.capture_provider as CaptureProviderType) || 'SELF_HOSTED',
      externalBotId: r.external_bot_id || undefined,
      admissionStatus: r.admission_status || undefined,
      accessClassification: (r.access_classification as MeetingAccessClassification) || undefined,
      dedupKey: r.dedup_key || undefined,
      recordingPreferences: r.recording_preferences || {},
      errorCode: r.error_code || undefined,
      errorMessage: r.error_message || undefined,
      diagnostics: r.diagnostics || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private mapRowToSummary(row: any): MeetingSummary {
    return {
      id: row.id,
      meetingTitle: row.meeting_title,
      meetingUrl: row.meeting_url,
      platform: row.platform,
      companyName: row.company_name,
      status: row.status,
      lifecycleState: row.lifecycle_state || undefined,
      scheduledAt: row.scheduled_at || undefined,
      originalTimezone: row.original_timezone || undefined,
      dispatchDelayMs: row.dispatch_delay_ms ?? undefined,
      admissionDurationMs: row.admission_duration_ms ?? undefined,
      workerId: row.worker_id || undefined,
      botDisplayName: row.bot_display_name || undefined,
      errorCode: row.error_code || undefined,
      errorMessage: row.error_message || undefined,
      diagnostics: row.diagnostics || undefined,
      rawTranscript: row.raw_transcript,
      audioUrl: row.audio_url,
      videoUrl: row.video_url,
      structuredSummary: row.structured_summary,
      captureSource: row.capture_source,
      createdAt: row.created_at,
    };
  }

  private mapStateToNotificationType(state: MeetingState) {
    switch (state) {
      case 'SCHEDULED':
        return 'MEETING_SCHEDULED' as const;
      case 'PREPARING':
      case 'JOINING':
        return 'BOT_STARTING' as const;
      case 'WAITING_FOR_ADMISSION':
        return 'WAITING_FOR_ADMISSION' as const;
      case 'IN_MEETING':
        return 'BOT_ADMITTED' as const;
      case 'RECORDING':
        return 'RECORDING_STARTED' as const;
      case 'RECONNECTING':
        return 'RECONNECTING' as const;
      case 'EMPTY_GRACE_PERIOD':
        return 'EMPTY_GRACE_STARTED' as const;
      case 'PARTICIPANT_RETURNED':
        return 'EMPTY_GRACE_CANCELLED' as const;
      case 'FINALIZING':
        return 'RECORDING_COMPLETED' as const;
      case 'PROCESSING':
        return 'PROCESSING_STARTED' as const;
      case 'COMPLETED':
        return 'INTELLIGENCE_READY' as const;
      case 'ADMISSION_TIMEOUT':
        return 'ADMISSION_TIMEOUT' as const;
      case 'CANCELLED':
        return 'MEETING_CANCELLED' as const;
      default:
        return 'PROCESSING_FAILED' as const;
    }
  }

  // ==========================================
  // Calendar Integration Repository Methods
  // ==========================================

  public async upsertCalendarConnection(conn: CalendarConnection): Promise<void> {
    this.calendarConnectionsStore.set(conn.id, conn);
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO calendar_connections (
          id, org_id, user_id, google_subject, google_email, encrypted_refresh_token,
          granted_scopes, connection_status, auto_join_enabled, auto_join_preferences,
          connected_at, last_sync_at, last_error, disconnected_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        ON CONFLICT (org_id, user_id, google_email) DO UPDATE SET
          encrypted_refresh_token = EXCLUDED.encrypted_refresh_token,
          granted_scopes = EXCLUDED.granted_scopes,
          connection_status = EXCLUDED.connection_status,
          auto_join_enabled = EXCLUDED.auto_join_enabled,
          auto_join_preferences = EXCLUDED.auto_join_preferences,
          last_sync_at = EXCLUDED.last_sync_at,
          last_error = EXCLUDED.last_error,
          disconnected_at = EXCLUDED.disconnected_at,
          updated_at = NOW()`,
        [
          conn.id,
          conn.orgId,
          conn.userId,
          conn.googleSubject,
          conn.googleEmail,
          conn.encryptedRefreshToken,
          conn.grantedScopes,
          conn.connectionStatus,
          conn.autoJoinEnabled,
          JSON.stringify(conn.autoJoinPreferences),
          conn.connectedAt,
          conn.lastSyncAt || null,
          conn.lastError || null,
          conn.disconnectedAt || null,
          conn.createdAt,
          conn.updatedAt,
        ]
      );
    }
  }

  public async getCalendarConnection(orgId: string, userId: string): Promise<CalendarConnection | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `SELECT * FROM calendar_connections 
         WHERE org_id = $1 AND user_id = $2 AND connection_status != 'DISCONNECTED'
         ORDER BY updated_at DESC LIMIT 1`,
        [orgId, userId]
      );
      if (res.rows.length === 0) return null;
      return this.mapCalendarConnectionRow(res.rows[0]);
    }
    const found = Array.from(this.calendarConnectionsStore.values()).find(
      (c) => c.orgId === orgId && c.userId === userId && c.connectionStatus !== 'DISCONNECTED'
    );
    return found || null;
  }

  public async getCalendarConnectionById(id: string): Promise<CalendarConnection | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM calendar_connections WHERE id = $1', [id]);
      if (res.rows.length === 0) return null;
      return this.mapCalendarConnectionRow(res.rows[0]);
    }
    return this.calendarConnectionsStore.get(id) || null;
  }

  public async getAllActiveCalendarConnections(): Promise<CalendarConnection[]> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        "SELECT * FROM calendar_connections WHERE connection_status IN ('CONNECTED', 'HEALTHY', 'SYNCING')"
      );
      return res.rows.map((r) => this.mapCalendarConnectionRow(r));
    }
    return Array.from(this.calendarConnectionsStore.values()).filter(
      (c) => c.connectionStatus === 'CONNECTED' || c.connectionStatus === 'HEALTHY' || c.connectionStatus === 'SYNCING'
    );
  }

  public async deleteCalendarConnection(id: string): Promise<void> {
    const conn = this.calendarConnectionsStore.get(id);
    if (conn) {
      conn.connectionStatus = 'DISCONNECTED';
      conn.disconnectedAt = new Date().toISOString();
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        "UPDATE calendar_connections SET connection_status = 'DISCONNECTED', disconnected_at = NOW() WHERE id = $1",
        [id]
      );
    }
  }

  public async updateCalendarSettings(
    id: string,
    autoJoinEnabled: boolean,
    preferences: any
  ): Promise<void> {
    const conn = this.calendarConnectionsStore.get(id);
    if (conn) {
      conn.autoJoinEnabled = autoJoinEnabled;
      conn.autoJoinPreferences = { ...conn.autoJoinPreferences, ...preferences };
      conn.updatedAt = new Date().toISOString();
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        'UPDATE calendar_connections SET auto_join_enabled = $1, auto_join_preferences = $2, updated_at = NOW() WHERE id = $3',
        [autoJoinEnabled, JSON.stringify(preferences), id]
      );
    }
  }

  public async upsertCalendarSyncState(state: CalendarSyncState): Promise<void> {
    this.calendarSyncStatesStore.set(state.id, state);
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO calendar_sync_states (
          id, calendar_connection_id, calendar_id, sync_token, last_full_sync_at,
          last_incremental_sync_at, sync_status, last_sync_error, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW())
        ON CONFLICT (calendar_connection_id, calendar_id) DO UPDATE SET
          sync_token = COALESCE(EXCLUDED.sync_token, calendar_sync_states.sync_token),
          last_full_sync_at = COALESCE(EXCLUDED.last_full_sync_at, calendar_sync_states.last_full_sync_at),
          last_incremental_sync_at = COALESCE(EXCLUDED.last_incremental_sync_at, calendar_sync_states.last_incremental_sync_at),
          sync_status = EXCLUDED.sync_status,
          last_sync_error = EXCLUDED.last_sync_error,
          updated_at = NOW()`,
        [
          state.id,
          state.calendarConnectionId,
          state.calendarId,
          state.syncToken || null,
          state.lastFullSyncAt || null,
          state.lastIncrementalSyncAt || null,
          state.syncStatus,
          state.lastSyncError || null,
        ]
      );
    }
  }

  public async getCalendarSyncState(connectionId: string, calendarId = 'primary'): Promise<CalendarSyncState | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        'SELECT * FROM calendar_sync_states WHERE calendar_connection_id = $1 AND calendar_id = $2',
        [connectionId, calendarId]
      );
      if (res.rows.length === 0) return null;
      const row = res.rows[0];
      return {
        id: row.id,
        calendarConnectionId: row.calendar_connection_id,
        calendarId: row.calendar_id,
        syncToken: row.sync_token,
        lastFullSyncAt: row.last_full_sync_at,
        lastIncrementalSyncAt: row.last_incremental_sync_at,
        syncStatus: row.sync_status,
        lastSyncError: row.last_sync_error,
      };
    }
    const found = Array.from(this.calendarSyncStatesStore.values()).find(
      (s) => s.calendarConnectionId === connectionId && s.calendarId === calendarId
    );
    return found || null;
  }

  public async upsertCalendarEvent(evt: CalendarEvent): Promise<void> {
    const existingLocal = this.calendarEventsStore.get(evt.id);
    this.calendarEventsStore.set(evt.id, {
      ...evt,
      eventOverride: evt.eventOverride || existingLocal?.eventOverride || 'AUTO',
      recurringSeriesOverride: evt.recurringSeriesOverride || existingLocal?.recurringSeriesOverride,
    });
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO calendar_events (
          id, org_id, calendar_connection_id, google_calendar_id, google_event_id,
          google_ical_uid, recurring_event_id, event_title, event_description, event_location,
          organizer, attendees, provider, meeting_url, scheduled_start_at, scheduled_end_at,
          event_timezone, event_status, visibility, is_all_day, auto_join_eligible,
          meeting_session_id, assistant_invite_status, invited_bot_email,
          event_override, recurring_series_override, last_synced_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
        ON CONFLICT (calendar_connection_id, google_event_id) DO UPDATE SET
          event_title = EXCLUDED.event_title,
          event_description = EXCLUDED.event_description,
          event_location = EXCLUDED.event_location,
          organizer = EXCLUDED.organizer,
          attendees = EXCLUDED.attendees,
          provider = EXCLUDED.provider,
          meeting_url = EXCLUDED.meeting_url,
          scheduled_start_at = EXCLUDED.scheduled_start_at,
          scheduled_end_at = EXCLUDED.scheduled_end_at,
          event_timezone = EXCLUDED.event_timezone,
          event_status = EXCLUDED.event_status,
          visibility = EXCLUDED.visibility,
          is_all_day = EXCLUDED.is_all_day,
          auto_join_eligible = EXCLUDED.auto_join_eligible,
          meeting_session_id = COALESCE(calendar_events.meeting_session_id, EXCLUDED.meeting_session_id),
          assistant_invite_status = CASE WHEN EXCLUDED.assistant_invite_status = 'INVITED' THEN 'INVITED' ELSE calendar_events.assistant_invite_status END,
          invited_bot_email = COALESCE(EXCLUDED.invited_bot_email, calendar_events.invited_bot_email),
          event_override = COALESCE(calendar_events.event_override, EXCLUDED.event_override),
          recurring_series_override = COALESCE(calendar_events.recurring_series_override, EXCLUDED.recurring_series_override),
          last_synced_at = NOW(),
          updated_at = NOW()`,
        [
          evt.id,
          evt.orgId,
          evt.calendarConnectionId,
          evt.googleCalendarId,
          evt.googleEventId,
          evt.googleIcalUid || null,
          evt.recurringEventId || null,
          evt.eventTitle,
          evt.eventDescription || null,
          evt.eventLocation || null,
          JSON.stringify(evt.organizer || {}),
          JSON.stringify(evt.attendees || []),
          evt.provider || null,
          evt.meetingUrl || null,
          evt.scheduledStartAt,
          evt.scheduledEndAt,
          evt.eventTimezone,
          evt.eventStatus,
          evt.visibility,
          evt.isAllDay,
          evt.autoJoinEligible,
          evt.meetingSessionId || null,
          evt.assistantInviteStatus || 'NOT_INVITED',
          evt.invitedBotEmail || null,
          evt.eventOverride || 'AUTO',
          evt.recurringSeriesOverride || null,
          evt.lastSyncedAt,
          evt.createdAt,
          evt.updatedAt,
        ]
      );
    }
  }

  public async getCalendarEventsByConnection(connectionId: string): Promise<CalendarEvent[]> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `SELECT * FROM calendar_events 
         WHERE calendar_connection_id = $1 AND event_status != 'cancelled'
         ORDER BY scheduled_start_at ASC LIMIT 100`,
        [connectionId]
      );
      return res.rows.map((r) => this.mapCalendarEventRow(r));
    }
    return Array.from(this.calendarEventsStore.values())
      .filter((e) => e.calendarConnectionId === connectionId && e.eventStatus !== 'cancelled')
      .sort((a, b) => new Date(a.scheduledStartAt).getTime() - new Date(b.scheduledStartAt).getTime());
  }

  public async getUpcomingAutoJoinEvents(lookaheadMinutes = 30): Promise<CalendarEvent[]> {
    const now = new Date();
    const graceStart = new Date(now.getTime() - 5 * 60 * 1000);
    const future = new Date(now.getTime() + lookaheadMinutes * 60 * 1000);
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `SELECT e.* FROM calendar_events e
         JOIN calendar_connections c ON e.calendar_connection_id = c.id
         WHERE COALESCE(e.event_override, 'AUTO') != 'SKIP'
           AND (
             e.event_override = 'FORCE_JOIN'
             OR (e.auto_join_eligible = true AND c.auto_join_enabled = true)
           )
           AND e.event_status = 'CONFIRMED'
           AND e.meeting_session_id IS NULL
           AND e.scheduled_start_at >= $1
           AND e.scheduled_start_at <= $2
         ORDER BY e.scheduled_start_at ASC`,
        [graceStart.toISOString(), future.toISOString()]
      );
      return res.rows.map((r) => this.mapCalendarEventRow(r));
    }
    return Array.from(this.calendarEventsStore.values()).filter((e) => {
      const conn = this.calendarConnectionsStore.get(e.calendarConnectionId);
      if (!conn) return false;
      const override = e.eventOverride || 'AUTO';
      if (override === 'SKIP') return false;
      const eligible = override === 'FORCE_JOIN' || (e.autoJoinEligible && conn.autoJoinEnabled);
      const start = new Date(e.scheduledStartAt).getTime();
      return (
        eligible &&
        e.eventStatus === 'CONFIRMED' &&
        !e.meetingSessionId &&
        start >= graceStart.getTime() &&
        start <= future.getTime()
      );
    });
  }

  public async updateCalendarEventOverride(
    eventId: string,
    override: CalendarEventOverride,
    applyToSeries = false
  ): Promise<CalendarEvent | null> {
    const evt = await this.getCalendarEventById(eventId);
    if (!evt) return null;

    evt.eventOverride = override;
    if (applyToSeries && evt.recurringEventId) {
      evt.recurringSeriesOverride = override;
    }
    this.calendarEventsStore.set(eventId, evt);

    if (applyToSeries && evt.recurringEventId) {
      for (const item of this.calendarEventsStore.values()) {
        if (item.calendarConnectionId === evt.calendarConnectionId && item.recurringEventId === evt.recurringEventId) {
          item.eventOverride = override;
          item.recurringSeriesOverride = override;
        }
      }
    }

    if (this.pool && this.isPgConnected) {
      if (applyToSeries && evt.recurringEventId) {
        await this.pool.query(
          `UPDATE calendar_events
           SET event_override = $1, recurring_series_override = $1, updated_at = NOW()
           WHERE calendar_connection_id = $2 AND recurring_event_id = $3`,
          [override, evt.calendarConnectionId, evt.recurringEventId]
        );
      } else {
        await this.pool.query(
          `UPDATE calendar_events SET event_override = $1, updated_at = NOW() WHERE id = $2`,
          [override, eventId]
        );
      }
    }
    return evt;
  }

  public async findActiveSessionByDedupKey(dedupKey: string): Promise<MeetingSession | undefined> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `SELECT * FROM meeting_sessions
         WHERE dedup_key = $1
           AND state NOT IN ('FAILED', 'CANCELLED', 'ACCESS_DENIED', 'ORGANIZATION_POLICY_BLOCKED', 'AUTHENTICATION_REQUIRED')
         ORDER BY created_at DESC LIMIT 1`,
        [dedupKey]
      );
      return res.rows[0] ? this.mapRowToSession(res.rows[0]) : undefined;
    }
    const blocked = new Set(['FAILED', 'CANCELLED', 'ACCESS_DENIED', 'ORGANIZATION_POLICY_BLOCKED', 'AUTHENTICATION_REQUIRED']);
    return Array.from(this.sessionStore.values()).find((s) => s.dedupKey === dedupKey && !blocked.has(s.state));
  }

  public async addCalendarEventSubscriber(sub: Omit<CalendarEventSubscriber, 'id' | 'createdAt'>): Promise<void> {
    const key = `${sub.orgId}:${sub.calendarEventId}`;
    this.calendarSubscribersStore.set(key, { ...sub, createdAt: new Date().toISOString() });
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO calendar_event_subscribers (org_id, session_id, calendar_event_id, user_id, attendee_email)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (org_id, calendar_event_id) DO UPDATE SET
           session_id = EXCLUDED.session_id`,
        [sub.orgId, sub.sessionId, sub.calendarEventId, sub.userId, sub.attendeeEmail || null]
      );
    }
  }

  public async getCalendarSubscribersBySession(sessionId: string): Promise<CalendarEventSubscriber[]> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        'SELECT * FROM calendar_event_subscribers WHERE session_id = $1 ORDER BY created_at ASC',
        [sessionId]
      );
      return res.rows.map((r) => ({
        id: Number(r.id),
        orgId: r.org_id,
        sessionId: r.session_id,
        calendarEventId: r.calendar_event_id,
        userId: r.user_id,
        attendeeEmail: r.attendee_email || undefined,
        createdAt: r.created_at,
      }));
    }
    return Array.from(this.calendarSubscribersStore.values()).filter((s) => s.sessionId === sessionId);
  }

  public async linkCalendarEventToSession(calendarEventId: string, sessionId: string): Promise<void> {
    const evt = this.calendarEventsStore.get(calendarEventId);
    if (evt) {
      evt.meetingSessionId = sessionId;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query('UPDATE calendar_events SET meeting_session_id = $1, updated_at = NOW() WHERE id = $2', [
        sessionId,
        calendarEventId,
      ]);
      await this.pool.query('UPDATE meeting_sessions SET calendar_event_id = $1, auto_dispatched = true WHERE id = $2', [
        calendarEventId,
        sessionId,
      ]);
    }
  }

  private mapCalendarConnectionRow(row: any): CalendarConnection {
    return {
      id: row.id,
      orgId: row.org_id,
      userId: row.user_id,
      googleSubject: row.google_subject,
      googleEmail: row.google_email,
      encryptedRefreshToken: row.encrypted_refresh_token,
      grantedScopes: row.granted_scopes || [],
      connectionStatus: row.connection_status,
      autoJoinEnabled: row.auto_join_enabled,
      autoJoinPreferences: row.auto_join_preferences || {},
      connectedAt: row.connected_at,
      lastSyncAt: row.last_sync_at,
      lastError: row.last_error,
      disconnectedAt: row.disconnected_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapCalendarEventRow(row: any): CalendarEvent {
    return {
      id: row.id,
      orgId: row.org_id,
      calendarConnectionId: row.calendar_connection_id,
      googleCalendarId: row.google_calendar_id,
      googleEventId: row.google_event_id,
      googleIcalUid: row.google_ical_uid,
      recurringEventId: row.recurring_event_id,
      eventTitle: row.event_title,
      eventDescription: row.event_description,
      eventLocation: row.event_location,
      organizer: row.organizer || {},
      attendees: row.attendees || [],
      provider: row.provider,
      meetingUrl: row.meeting_url,
      scheduledStartAt: row.scheduled_start_at,
      scheduledEndAt: row.scheduled_end_at,
      eventTimezone: row.event_timezone,
      eventStatus: row.event_status,
      visibility: row.visibility,
      isAllDay: row.is_all_day,
      autoJoinEligible: row.auto_join_eligible,
      meetingSessionId: row.meeting_session_id,
      assistantInviteStatus: row.assistant_invite_status || 'NOT_INVITED',
      invitedBotEmail: row.invited_bot_email || undefined,
      eventOverride: (row.event_override as CalendarEventOverride) || 'AUTO',
      recurringSeriesOverride: (row.recurring_series_override as CalendarEventOverride) || undefined,
      lastSyncedAt: row.last_synced_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Users & Authentication ---

  public async upsertUser(user: {
    id: string;
    googleId: string;
    email: string;
    displayName: string;
    avatarUrl?: string;
    orgId?: string;
    role?: 'ADMIN' | 'MEMBER';
  }): Promise<UserProfile> {
    const orgId = user.orgId || 'default-org';
    const role = user.role || 'MEMBER';
    const now = new Date().toISOString();

    if (this.pool && this.isPgConnected) {
      const sql = `
        INSERT INTO meeting_users (id, google_id, email, display_name, avatar_url, org_id, role, last_login_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
        ON CONFLICT (google_id) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          avatar_url = EXCLUDED.avatar_url,
          last_login_at = NOW()
        RETURNING *;
      `;
      const res = await this.pool.query(sql, [
        user.id,
        user.googleId,
        user.email,
        user.displayName,
        user.avatarUrl || null,
        orgId,
        role,
      ]);
      const mapped = this.mapUserRow(res.rows[0]);
      this.usersStore.set(mapped.id, mapped);
      return mapped;
    }

    const existing = Array.from(this.usersStore.values()).find(
      (u) => u.googleId === user.googleId || u.email === user.email
    );
    const updated: UserProfile = {
      id: existing ? existing.id : user.id,
      googleId: user.googleId,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      orgId,
      role,
      createdAt: existing ? existing.createdAt : now,
      lastLoginAt: now,
    };
    this.usersStore.set(updated.id, updated);
    return updated;
  }

  public async getUserById(id: string): Promise<UserProfile | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM meeting_users WHERE id = $1', [id]);
      if (res.rows.length === 0) return null;
      return this.mapUserRow(res.rows[0]);
    }
    return this.usersStore.get(id) || null;
  }

  public async getUserByGoogleId(googleId: string): Promise<UserProfile | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM meeting_users WHERE google_id = $1', [googleId]);
      if (res.rows.length === 0) return null;
      return this.mapUserRow(res.rows[0]);
    }
    const found = Array.from(this.usersStore.values()).find((u) => u.googleId === googleId);
    return found || null;
  }

  public async getUserByEmail(email: string): Promise<UserProfile | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM meeting_users WHERE LOWER(email) = LOWER($1)', [email]);
      if (res.rows.length === 0) return null;
      return this.mapUserRow(res.rows[0]);
    }
    const found = Array.from(this.usersStore.values()).find(
      (u) => u.email.toLowerCase() === email.toLowerCase()
    );
    return found || null;
  }

  public async updateUserRole(userId: string, role: 'ADMIN' | 'MEMBER'): Promise<UserProfile | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `UPDATE meeting_users SET role = $2 WHERE id = $1 RETURNING *`,
        [userId, role]
      );
      if (res.rows.length === 0) return null;
      const mapped = this.mapUserRow(res.rows[0]);
      this.usersStore.set(mapped.id, mapped);
      return mapped;
    }
    const existing = this.usersStore.get(userId);
    if (!existing) return null;
    existing.role = role;
    return existing;
  }

  public async countUsersByOrg(orgId: string): Promise<number> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT COUNT(*)::int AS cnt FROM meeting_users WHERE org_id = $1', [orgId]);
      return Number(res.rows[0]?.cnt || 0);
    }
    return Array.from(this.usersStore.values()).filter((u) => u.orgId === orgId).length;
  }

  // --- Organization Policies ---

  public async getOrgPolicy(orgId: string): Promise<OrgPolicyRecord> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM org_policies WHERE org_id = $1', [orgId]);
      if (res.rows[0]) {
        const r = res.rows[0];
        const mapped: OrgPolicyRecord = {
          orgId: r.org_id,
          defaultCaptureProvider: (r.default_capture_provider as CaptureProviderType) || 'SELF_HOSTED',
          joinStrategy: (r.join_strategy as OrgJoinStrategy) || 'DEDICATED_FIRST',
          allowGuestFallback: Boolean(r.allow_guest_fallback),
          allowedPlatforms: Array.isArray(r.allowed_platforms) ? r.allowed_platforms : ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
          requireAdminBotApproval: Boolean(r.require_admin_bot_approval),
          assistantGroupEmail: r.assistant_group_email || undefined,
          defaultBotDisplayName: r.default_bot_display_name || 'Sampark Saathi AI Meeting Assistant',
          updatedAt: r.updated_at,
        };
        this.orgPoliciesStore.set(orgId, mapped);
        return mapped;
      }
    }
    return (
      this.orgPoliciesStore.get(orgId) || {
        orgId,
        defaultCaptureProvider: (process.env.CAPTURE_PROVIDER?.toUpperCase() as CaptureProviderType) || 'SELF_HOSTED',
        joinStrategy: 'DEDICATED_FIRST',
        allowGuestFallback: false,
        allowedPlatforms: ['GOOGLE_MEET', 'ZOOM', 'MS_TEAMS'],
        requireAdminBotApproval: false,
        defaultBotDisplayName: 'Sampark Saathi AI Meeting Assistant',
        updatedAt: new Date().toISOString(),
      }
    );
  }

  public async upsertOrgPolicy(policy: OrgPolicyRecord): Promise<OrgPolicyRecord> {
    const saved: OrgPolicyRecord = {
      ...policy,
      joinStrategy: policy.joinStrategy || 'DEDICATED_FIRST',
      updatedAt: new Date().toISOString(),
    };
    this.orgPoliciesStore.set(policy.orgId, saved);
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO org_policies (
          org_id, default_capture_provider, join_strategy, allow_guest_fallback, allowed_platforms,
          require_admin_bot_approval, assistant_group_email, default_bot_display_name, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
        ON CONFLICT (org_id) DO UPDATE SET
          default_capture_provider = EXCLUDED.default_capture_provider,
          join_strategy = EXCLUDED.join_strategy,
          allow_guest_fallback = EXCLUDED.allow_guest_fallback,
          allowed_platforms = EXCLUDED.allowed_platforms,
          require_admin_bot_approval = EXCLUDED.require_admin_bot_approval,
          assistant_group_email = EXCLUDED.assistant_group_email,
          default_bot_display_name = EXCLUDED.default_bot_display_name,
          updated_at = NOW()`,
        [
          saved.orgId,
          saved.defaultCaptureProvider,
          saved.joinStrategy || 'DEDICATED_FIRST',
          saved.allowGuestFallback,
          JSON.stringify(saved.allowedPlatforms),
          saved.requireAdminBotApproval,
          saved.assistantGroupEmail || null,
          saved.defaultBotDisplayName,
        ]
      );
    }
    return saved;
  }

  private mapUserRow(row: any): UserProfile {
    return {
      id: row.id,
      googleId: row.google_id,
      email: row.email,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      orgId: row.org_id,
      role: row.role as 'ADMIN' | 'MEMBER',
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    };
  }

  // --- Bot Identities & Audit Trail (Strictly Separate from Employee OAuth) ---

  public async upsertBotIdentity(identity: BotIdentityRecord): Promise<BotIdentityRecord> {
    const cleanProfileDir = identity.profileDir?.trim() || undefined;
    const normalizedIdentity: BotIdentityRecord = {
      ...identity,
      profileDir: cleanProfileDir,
      maxConcurrentSessions: cleanProfileDir ? 1 : (identity.maxConcurrentSessions ?? 1),
    };
    this.botIdentitiesStore.set(normalizedIdentity.id, normalizedIdentity);
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        `INSERT INTO bot_identities (
          id, display_name, email, workspace_domain, platform, auth_type,
          provider_login_id, provider_login_group_id, profile_dir, max_concurrent_sessions,
          active_session_count, assigned_worker_id, encrypted_storage_state,
          auth_status, active_session_id, is_enabled, last_verified_at, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        ON CONFLICT (id) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          email = EXCLUDED.email,
          workspace_domain = EXCLUDED.workspace_domain,
          platform = EXCLUDED.platform,
          auth_type = EXCLUDED.auth_type,
          provider_login_id = EXCLUDED.provider_login_id,
          provider_login_group_id = EXCLUDED.provider_login_group_id,
          profile_dir = EXCLUDED.profile_dir,
          max_concurrent_sessions = EXCLUDED.max_concurrent_sessions,
          active_session_count = EXCLUDED.active_session_count,
          assigned_worker_id = EXCLUDED.assigned_worker_id,
          encrypted_storage_state = EXCLUDED.encrypted_storage_state,
          auth_status = EXCLUDED.auth_status,
          active_session_id = EXCLUDED.active_session_id,
          is_enabled = EXCLUDED.is_enabled,
          last_verified_at = EXCLUDED.last_verified_at,
          updated_at = NOW()
        RETURNING *`,
        [
          normalizedIdentity.id,
          normalizedIdentity.displayName,
          normalizedIdentity.email || null,
          normalizedIdentity.workspaceDomain || null,
          normalizedIdentity.platform,
          normalizedIdentity.authType || 'LEGACY_COOKIE_SESSION',
          normalizedIdentity.providerLoginId || null,
          normalizedIdentity.providerLoginGroupId || null,
          normalizedIdentity.profileDir || null,
          normalizedIdentity.maxConcurrentSessions ?? 1,
          normalizedIdentity.activeSessionCount ?? 0,
          normalizedIdentity.assignedWorkerId || null,
          normalizedIdentity.encryptedStorageState || null,
          normalizedIdentity.authStatus,
          normalizedIdentity.activeSessionId || null,
          normalizedIdentity.isEnabled,
          normalizedIdentity.lastVerifiedAt || null,
          normalizedIdentity.createdAt,
          normalizedIdentity.updatedAt,
        ]
      );
      const mapped = this.mapBotIdentityRow(res.rows[0]);
      this.botIdentitiesStore.set(mapped.id, mapped);
      return mapped;
    }
    return normalizedIdentity;
  }

  public async getBotIdentities(): Promise<BotIdentityRecord[]> {
    if (this.pool && this.isPgConnected) {
      // Self-heal any leases stuck on already-terminal sessions (e.g., manual /end or crash)
      await this.pool.query(`
        WITH stale AS (
          DELETE FROM bot_identity_leases l
          USING meeting_sessions s
          WHERE l.session_id = s.id
            AND s.state IN ('COMPLETED', 'FAILED', 'CANCELLED', 'ACCESS_DENIED', 'AUTHENTICATION_REQUIRED', 'ORGANIZATION_POLICY_BLOCKED', 'ADMISSION_TIMEOUT', 'JOIN_FAILED')
          RETURNING l.bot_identity_id
        )
        UPDATE bot_identities b
        SET active_session_count = COALESCE((
              SELECT COUNT(*)::int FROM bot_identity_leases l2 WHERE l2.bot_identity_id = b.id
            ), 0),
            active_session_id = (
              SELECT l2.session_id FROM bot_identity_leases l2 WHERE l2.bot_identity_id = b.id ORDER BY l2.leased_at DESC LIMIT 1
            ),
            updated_at = NOW()
        WHERE b.id IN (SELECT bot_identity_id FROM stale)
           OR (
             b.active_session_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM bot_identity_leases l3 WHERE l3.bot_identity_id = b.id)
           )
           OR (
             b.active_session_count > 0
             AND NOT EXISTS (SELECT 1 FROM bot_identity_leases l4 WHERE l4.bot_identity_id = b.id)
           )
      `);
      const res = await this.pool.query('SELECT * FROM bot_identities ORDER BY id ASC');
      const rows = res.rows.map((r) => this.mapBotIdentityRow(r));
      for (const r of rows) this.botIdentitiesStore.set(r.id, r);
      return rows;
    }
    return Array.from(this.botIdentitiesStore.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public async getBotIdentityById(id: string): Promise<BotIdentityRecord | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM bot_identities WHERE id = $1', [id]);
      if (res.rows.length === 0) return null;
      return this.mapBotIdentityRow(res.rows[0]);
    }
    return this.botIdentitiesStore.get(id) || null;
  }

  public async getBotIdentityByWorkerId(workerId: string): Promise<BotIdentityRecord | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM bot_identities WHERE assigned_worker_id = $1 LIMIT 1', [workerId]);
      if (res.rows.length === 0) return null;
      return this.mapBotIdentityRow(res.rows[0]);
    }
    return Array.from(this.botIdentitiesStore.values()).find((b) => b.assignedWorkerId === workerId) || null;
  }

  public async claimBotIdentityLease(botIdentityId: string, sessionId: string): Promise<boolean> {
    if (this.pool && this.isPgConnected) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const idRes = await client.query(
          `SELECT * FROM bot_identities WHERE id = $1 FOR UPDATE`,
          [botIdentityId]
        );
        const row = idRes.rows[0];
        if (!row || !row.is_enabled || row.auth_status !== 'VALID') {
          await client.query('ROLLBACK');
          return false;
        }
        const alreadyLeased = await client.query(
          `SELECT 1 FROM bot_identity_leases WHERE bot_identity_id = $1 AND session_id = $2`,
          [botIdentityId, sessionId]
        );
        if ((alreadyLeased.rowCount ?? 0) === 0) {
          const maxCap = row.profile_dir ? 1 : Number(row.max_concurrent_sessions || 1);
          const countRes = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM bot_identity_leases WHERE bot_identity_id = $1`,
            [botIdentityId]
          );
          const currentCount = Number(countRes.rows[0]?.cnt || 0);
          if (currentCount >= maxCap) {
            await client.query('ROLLBACK');
            return false;
          }
          await client.query(
            `INSERT INTO bot_identity_leases (bot_identity_id, session_id) VALUES ($1, $2)`,
            [botIdentityId, sessionId]
          );
          await client.query(
            `UPDATE bot_identities
             SET active_session_id = $2, active_session_count = $3, updated_at = NOW()
             WHERE id = $1`,
            [botIdentityId, sessionId, currentCount + 1]
          );
        }
        await client.query('COMMIT');
        return true;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
    const item = this.botIdentitiesStore.get(botIdentityId);
    if (!item || !item.isEnabled || item.authStatus !== 'VALID') return false;
    const leases = this.botIdentityLeasesStore.get(botIdentityId) || new Set<string>();
    if (!leases.has(sessionId)) {
      const maxCap = item.profileDir ? 1 : (item.maxConcurrentSessions ?? 1);
      if (leases.size >= maxCap) return false;
      leases.add(sessionId);
      this.botIdentityLeasesStore.set(botIdentityId, leases);
    }
    item.activeSessionId = sessionId;
    item.activeSessionCount = leases.size;
    item.updatedAt = new Date().toISOString();
    return true;
  }

  public async releaseBotIdentityLeaseBySession(sessionId: string): Promise<string | null> {
    if (this.pool && this.isPgConnected) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const del = await client.query(
          `DELETE FROM bot_identity_leases WHERE session_id = $1 RETURNING bot_identity_id`,
          [sessionId]
        );
        const releasedId = del.rows[0]?.bot_identity_id || null;
        if (releasedId) {
          const cntRes = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM bot_identity_leases WHERE bot_identity_id = $1`,
            [releasedId]
          );
          const remaining = Number(cntRes.rows[0]?.cnt || 0);
          await client.query(
            `UPDATE bot_identities
             SET active_session_id = CASE WHEN active_session_id = $2 THEN NULL ELSE active_session_id END,
                 active_session_count = $3,
                 updated_at = NOW()
             WHERE id = $1`,
            [releasedId, sessionId, remaining]
          );
        }
        await client.query('COMMIT');
        return releasedId;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
    for (const [id, leases] of this.botIdentityLeasesStore.entries()) {
      if (leases.delete(sessionId)) {
        const item = this.botIdentitiesStore.get(id);
        if (item) {
          item.activeSessionCount = leases.size;
          if (item.activeSessionId === sessionId) {
            item.activeSessionId = Array.from(leases)[0];
          }
          item.updatedAt = new Date().toISOString();
        }
        return id;
      }
    }
    return null;
  }

  public async updateSessionDiagnostics(
    sessionId: string,
    diagnostics: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const sanitized = sanitizeDiagnostics(diagnostics);
    const local = this.sessionStore.get(sessionId);
    if (local) {
      local.diagnostics = sanitized;
      local.updatedAt = new Date().toISOString();
    }
    const mem = this.memoryStore.get(sessionId);
    if (mem) {
      mem.diagnostics = sanitized;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `UPDATE meeting_sessions
         SET diagnostics = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, JSON.stringify(sanitized)]
      );
    }
    return sanitized;
  }

  public async updateSessionProviderInfo(
    sessionId: string,
    updates: {
      captureProvider?: CaptureProviderType;
      externalBotId?: string;
      admissionStatus?: string;
      accessClassification?: MeetingAccessClassification;
    }
  ): Promise<void> {
    const local = this.sessionStore.get(sessionId);
    if (local) {
      if (updates.captureProvider !== undefined) local.captureProvider = updates.captureProvider;
      if (updates.externalBotId !== undefined) local.externalBotId = updates.externalBotId;
      if (updates.admissionStatus !== undefined) local.admissionStatus = updates.admissionStatus;
      if (updates.accessClassification !== undefined) local.accessClassification = updates.accessClassification;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `UPDATE meeting_sessions
         SET capture_provider = COALESCE($2, capture_provider),
             external_bot_id = COALESCE($3, external_bot_id),
             admission_status = COALESCE($4, admission_status),
             access_classification = COALESCE($5, access_classification),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          updates.captureProvider || null,
          updates.externalBotId || null,
          updates.admissionStatus || null,
          updates.accessClassification || null,
        ]
      );
    }
  }

  public async updateSessionIdentityAllocation(
    sessionId: string,
    updates: { botIdentityId?: string; identityMode?: string; joinEligibilityNote?: string; botDisplayName?: string }
  ): Promise<void> {
    const local = this.sessionStore.get(sessionId);
    if (local) {
      if (updates.botIdentityId !== undefined) local.botIdentityId = updates.botIdentityId;
      if (updates.identityMode !== undefined) local.identityMode = updates.identityMode as any;
      if (updates.joinEligibilityNote !== undefined) local.joinEligibilityNote = updates.joinEligibilityNote;
      if (updates.botDisplayName !== undefined) local.botDisplayName = updates.botDisplayName;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `UPDATE meeting_sessions
         SET bot_identity_id = COALESCE($2, bot_identity_id),
             identity_mode = COALESCE($3, identity_mode),
             join_eligibility_note = COALESCE($4, join_eligibility_note),
             bot_display_name = COALESCE($5, bot_display_name),
             updated_at = NOW()
         WHERE id = $1`,
        [
          sessionId,
          updates.botIdentityId || null,
          updates.identityMode || null,
          updates.joinEligibilityNote || null,
          updates.botDisplayName || null,
        ]
      );
    }
  }

  public async markSessionGuestEscalation(
    sessionId: string,
    botIdentityId: string,
    botEmail?: string,
    botDisplayName?: string
  ): Promise<void> {
    const local = this.sessionStore.get(sessionId);
    if (local) {
      local.guestEscalationUsed = true;
      local.identityMode = 'DEDICATED_ACCOUNT';
      local.botIdentityId = botIdentityId;
      local.botEmail = botEmail;
      if (botDisplayName) local.botDisplayName = botDisplayName;
      local.joinEligibilityNote = 'Escalated from blocked guest entry to dedicated organization bot';
      local.errorCode = undefined;
      local.errorMessage = undefined;
      local.admissionStatus = undefined;
      local.updatedAt = new Date().toISOString();
    }
    const mem = this.memoryStore.get(sessionId);
    if (mem) {
      mem.botEmail = botEmail;
      if (botDisplayName) mem.botDisplayName = botDisplayName;
      mem.errorMessage = undefined;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `UPDATE meeting_sessions
         SET guest_escalation_used = TRUE,
             identity_mode = 'DEDICATED_ACCOUNT',
             bot_identity_id = $2,
             bot_email = $3,
             bot_display_name = COALESCE($4, bot_display_name),
             join_eligibility_note = 'Escalated from blocked guest entry to dedicated organization bot',
             error_code = NULL,
             error_message = NULL,
             admission_status = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, botIdentityId, botEmail || null, botDisplayName || null]
      );
    }
  }

  public async recordBotIdentityAudit(entry: Omit<BotIdentityAuditLog, 'id' | 'createdAt'>): Promise<void> {
    const now = new Date().toISOString();
    this.botIdentityAuditStore.unshift({ ...entry, createdAt: now });
    if (this.botIdentityAuditStore.length > 200) this.botIdentityAuditStore.length = 200;
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `INSERT INTO bot_identity_audit_logs (bot_identity_id, actor_user_id, action, metadata)
         VALUES ($1, $2, $3, $4)`,
        [entry.botIdentityId, entry.actorUserId, entry.action, JSON.stringify(entry.metadata || {})]
      );
    }
  }

  public async getBotIdentityAuditLogs(limit = 50): Promise<BotIdentityAuditLog[]> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query(
        'SELECT * FROM bot_identity_audit_logs ORDER BY created_at DESC LIMIT $1',
        [limit]
      );
      return res.rows.map((r) => ({
        id: Number(r.id),
        botIdentityId: r.bot_identity_id,
        actorUserId: r.actor_user_id,
        action: r.action,
        metadata: r.metadata || {},
        createdAt: r.created_at,
      }));
    }
    return this.botIdentityAuditStore.slice(0, limit);
  }

  public async getCalendarEventById(eventId: string): Promise<CalendarEvent | null> {
    if (this.pool && this.isPgConnected) {
      const res = await this.pool.query('SELECT * FROM calendar_events WHERE id = $1', [eventId]);
      if (res.rows.length === 0) return null;
      return this.mapCalendarEventRow(res.rows[0]);
    }
    return this.calendarEventsStore.get(eventId) || null;
  }

  public async updateCalendarEventInviteStatus(
    eventId: string,
    status: 'NOT_INVITED' | 'INVITED' | 'EXTERNAL_REQUEST_REQUIRED',
    invitedBotEmail?: string
  ): Promise<void> {
    const local = this.calendarEventsStore.get(eventId);
    if (local) {
      local.assistantInviteStatus = status;
      local.invitedBotEmail = invitedBotEmail;
    }
    if (this.pool && this.isPgConnected) {
      await this.pool.query(
        `UPDATE calendar_events
         SET assistant_invite_status = $2,
             invited_bot_email = COALESCE($3, invited_bot_email),
             updated_at = NOW()
         WHERE id = $1`,
        [eventId, status, invitedBotEmail || null]
      );
    }
  }

  private mapBotIdentityRow(row: any): BotIdentityRecord {
    return {
      id: row.id,
      displayName: row.display_name,
      email: row.email || undefined,
      workspaceDomain: row.workspace_domain || undefined,
      platform: row.platform,
      authType: row.auth_type || 'LEGACY_COOKIE_SESSION',
      providerLoginId: row.provider_login_id || undefined,
      providerLoginGroupId: row.provider_login_group_id || undefined,
      profileDir: row.profile_dir || undefined,
      maxConcurrentSessions: row.profile_dir ? 1 : Number(row.max_concurrent_sessions ?? 1),
      activeSessionCount: Number(row.active_session_count ?? (row.active_session_id ? 1 : 0)),
      assignedWorkerId: row.assigned_worker_id || undefined,
      encryptedStorageState: row.encrypted_storage_state || undefined,
      authStatus: row.auth_status,
      activeSessionId: row.active_session_id || undefined,
      isEnabled: row.is_enabled,
      lastVerifiedAt: row.last_verified_at || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
