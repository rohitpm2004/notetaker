import { DatabaseService } from '../database.js';
import { MeetingWorker } from '../types.js';

export interface WorkerReservation {
  workerId: string;
  endpointUrl: string;
  fencingToken: number;
}

export class WorkerManager {
  private fencingCounter = Date.now();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reserveLock: Promise<void> = Promise.resolve();

  constructor(private readonly db: DatabaseService) {
    // Seed in-memory immediately; index.ts also awaits seedConfiguredWorkers() after db.initPromise
    this.seedConfiguredWorkers().catch(() => {});
  }

  public async seedConfiguredWorkers(): Promise<void> {
    const mode = (process.env.WORKER_ORCHESTRATOR_MODE || 'pool').toLowerCase();
    const explicitUrls = (process.env.MEETING_BOT_URLS || process.env.MEETING_BOT_URL || '').trim();
    if (!explicitUrls && mode !== 'pool') {
      // In elastic docker/ecs mode without explicit static worker URLs, do not seed a fake localhost:3001 worker
      // and retire any stale seeded pool rows so dynamic ECS/Docker workers handle dispatches.
      const existing = await this.db.getWorkers().catch(() => []);
      const now = new Date().toISOString();
      for (const w of existing) {
        if (w.metadata?.seeded && w.status !== 'OFFLINE') {
          await this.db
            .upsertWorkerHeartbeat({
              ...w,
              status: 'OFFLINE',
              activeMeetingId: undefined,
              capacity: 0,
              updatedAt: now,
            })
            .catch(() => {});
        }
      }
      return;
    }
    const raw = explicitUrls || 'http://localhost:3001';
    const urls = raw
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    for (let idx = 0; idx < urls.length; idx++) {
      const endpointUrl = urls[idx];
      const workerId = `worker-${idx + 1}`;
      const now = new Date().toISOString();
      await this.db
        .upsertWorkerHeartbeat({
          workerId,
          status: 'IDLE',
          lastHeartbeat: now,
          capacity: 1,
          maxCapacity: 1,
          endpointUrl,
          metadata: { seeded: true },
          updatedAt: now,
        })
        .catch(() => {});
    }
  }

  public async reserveWorker(
    meetingId: string,
    preferredWorkerId?: string,
    excludeWorkerId?: string,
    strictPinning: boolean = false
  ): Promise<WorkerReservation | null> {
    const run = async (): Promise<WorkerReservation | null> => {
      let workers = await this.db.getWorkers();
      if (workers.length === 0) {
        await this.seedConfiguredWorkers();
        workers = await this.db.getWorkers();
      }
      const idle = workers.filter((w) => w.status === 'IDLE' && w.capacity > 0 && w.endpointUrl);
      const preferred = preferredWorkerId ? idle.find((w) => w.workerId === preferredWorkerId) : undefined;
      const unexcluded = excludeWorkerId ? idle.find((w) => w.workerId !== excludeWorkerId) : undefined;
      const available = preferred || (strictPinning && preferredWorkerId ? undefined : unexcluded || idle[0]);
      if (!available || !available.endpointUrl) {
        return null;
      }

      const fencingToken = ++this.fencingCounter;
      const now = new Date().toISOString();

      await this.db.upsertWorkerHeartbeat({
        ...available,
        status: 'BUSY',
        activeMeetingId: meetingId,
        capacity: 0,
        lastHeartbeat: now,
        metadata: {
          ...available.metadata,
          reservedAt: now,
          idleSince: undefined,
        },
        updatedAt: now,
      });

      return {
        workerId: available.workerId,
        endpointUrl: available.endpointUrl,
        fencingToken,
      };
    };

    const next = this.reserveLock.then(run, run);
    this.reserveLock = next.then(() => undefined, () => undefined);
    return next;
  }

  public async releaseWorker(workerId: string, meetingId?: string): Promise<void> {
    const workers = await this.db.getWorkers();
    const existing = workers.find((w) => w.workerId === workerId);
    if (!existing) return;
    if (meetingId && existing.activeMeetingId && existing.activeMeetingId !== meetingId) {
      return; // Fencing guard: do not release if another meeting now owns this worker
    }
    const now = new Date().toISOString();
    await this.db.upsertWorkerHeartbeat({
      ...existing,
      status: 'IDLE',
      activeMeetingId: undefined,
      capacity: existing.maxCapacity,
      lastHeartbeat: now,
      metadata: {
        ...existing.metadata,
        reservedAt: undefined,
        idleSince: now,
      },
      updatedAt: now,
    });
  }

  private async isWorkerReservationProtected(w: MeetingWorker, nowMs: number): Promise<boolean> {
    if (w.status !== 'BUSY' || !w.activeMeetingId) return false;
    const reservedAtMs =
      typeof w.metadata?.reservedAt === 'string' ? new Date(w.metadata.reservedAt).getTime() : 0;
    if (reservedAtMs > 0 && nowMs - reservedAtMs < 45_000) return true;
    const execs = await this.db.getWorkerExecutions({ meetingId: w.activeMeetingId }).catch(() => []);
    return execs.some((e) => e.executionStatus === 'PROVISIONING' || e.executionStatus === 'RUNNING');
  }

  private async commitPollHealthUpdate(
    workerId: string,
    rawBusy: boolean,
    isHealthyReady: boolean,
    liveness: boolean,
    metadataExtras: Record<string, unknown>
  ): Promise<void> {
    const run = async () => {
      const latest = (await this.db.getWorkers()).find((item) => item.workerId === workerId);
      if (!latest) return;
      const nowMs = Date.now();
      const protectedBusy = !rawBusy && (await this.isWorkerReservationProtected(latest, nowMs));
      const isBusy = rawBusy || protectedBusy;
      const nextStatus = isBusy ? 'BUSY' : isHealthyReady ? 'IDLE' : 'OFFLINE';
      const now = new Date(nowMs).toISOString();
      await this.db.upsertWorkerHeartbeat({
        ...latest,
        status: nextStatus,
        capacity: nextStatus === 'IDLE' ? latest.maxCapacity : 0,
        activeMeetingId: isBusy ? latest.activeMeetingId : undefined,
        lastHeartbeat: now,
        metadata: {
          ...latest.metadata,
          idleSince: nextStatus === 'IDLE' ? (latest.metadata?.idleSince || now) : undefined,
          liveness,
          readiness: isHealthyReady && !isBusy,
          ...metadataExtras,
          checkedAt: now,
        },
        updatedAt: now,
      });
    };
    const next = this.reserveLock.then(run, run);
    this.reserveLock = next.then(() => undefined, () => undefined);
    await next;
  }

  public async pollWorkerHealth(staleThresholdMs: number = 90_000): Promise<MeetingWorker[]> {
    const workers = await this.db.getWorkers();
    const nowMs = Date.now();

    for (const w of workers) {
      if (w.status === 'OFFLINE' && (w.metadata?.terminatedAt || w.metadata?.dynamicDriver)) {
        continue; // Terminated dynamic container/ECS task; do not probe recycled VPC IPs
      }
      if (w.endpointUrl) {
        try {
          // Attempt deep health check first
          const healthRes = await fetch(`${w.endpointUrl}/health`, { signal: AbortSignal.timeout(2500) }).catch(() => null);
          if (healthRes && (healthRes.ok || healthRes.status === 503)) {
            const body = (await healthRes.json()) as any;
            const rawBusy = Boolean(body?.isBusy);
            const isHealthyReady = healthRes.ok && body?.readiness !== false;
            await this.commitPollHealthUpdate(w.workerId, rawBusy, isHealthyReady, body?.liveness ?? healthRes.ok, {
              browserHealthy: body?.subsystems?.browser ?? true,
              cdpHealthy: body?.subsystems?.cdp ?? true,
              audioHealthy: body?.subsystems?.audioCapture ?? true,
              videoHealthy: body?.subsystems?.videoCapture ?? true,
              ffmpegHealthy: body?.subsystems?.ffmpeg ?? true,
              diskHealthy: body?.subsystems?.disk ?? true,
              storageHealthy: body?.subsystems?.storage ?? true,
              uptime: body?.uptime,
            });
            continue;
          }

          // Fallback to /isbusy
          const res = await fetch(`${w.endpointUrl}/isbusy`, { signal: AbortSignal.timeout(2500) });
          if (res.ok) {
            const body = (await res.json()) as { data?: number };
            await this.commitPollHealthUpdate(w.workerId, body?.data === 1, true, true, {});
            continue;
          }
        } catch {
          if (w.metadata?.registeredDynamically && w.status !== 'OFFLINE') {
            await this.commitPollHealthUpdate(w.workerId, false, false, false, {});
            continue;
          }
          // Fall through to stale heartbeat check
        }
      }

      const ageMs = nowMs - new Date(w.lastHeartbeat).getTime();
      if (ageMs > staleThresholdMs && w.status !== 'OFFLINE') {
        const lostMeetingId = w.activeMeetingId;
        await this.db.upsertWorkerHeartbeat({
          ...w,
          status: 'OFFLINE',
          activeMeetingId: undefined,
          capacity: 0,
          updatedAt: new Date().toISOString(),
        });
        if (lostMeetingId) {
          await this.db.completeWorkerExecutionByMeeting(lostMeetingId, 'FAILED', 'WORKER_HEARTBEAT_LOST').catch(() => {});
          await this.db.releaseBotIdentityLeaseBySession(lostMeetingId).catch(() => {});
        }
      }
    }

    await this.db.reclaimExpiredReservations(staleThresholdMs * 2).catch(() => {});
    return this.db.getWorkers();
  }

  public startHealthMonitor(intervalMs: number = 30_000): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.pollWorkerHealth().catch(() => {});
    }, intervalMs);
  }

  public stopHealthMonitor(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
