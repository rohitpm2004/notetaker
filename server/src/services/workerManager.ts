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

  constructor(private readonly db: DatabaseService) {
    // Seed in-memory immediately; index.ts also awaits seedConfiguredWorkers() after db.initPromise
    this.seedConfiguredWorkers().catch(() => {});
  }

  public async seedConfiguredWorkers(): Promise<void> {
    const raw = process.env.MEETING_BOT_URLS || process.env.MEETING_BOT_URL || 'http://localhost:3001';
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
    excludeWorkerId?: string
  ): Promise<WorkerReservation | null> {
    let workers = await this.db.getWorkers();
    if (workers.length === 0) {
      await this.seedConfiguredWorkers();
      workers = await this.db.getWorkers();
    }
    const idle = workers.filter((w) => w.status === 'IDLE' && w.capacity > 0 && w.endpointUrl);
    const available = preferredWorkerId
      ? idle.find((w) => w.workerId === preferredWorkerId)
      : (excludeWorkerId ? idle.find((w) => w.workerId !== excludeWorkerId) : undefined) || idle[0];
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
      updatedAt: now,
    });

    return {
      workerId: available.workerId,
      endpointUrl: available.endpointUrl,
      fencingToken,
    };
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
      updatedAt: now,
    });
  }

  public async pollWorkerHealth(staleThresholdMs: number = 90_000): Promise<MeetingWorker[]> {
    const workers = await this.db.getWorkers();
    const nowMs = Date.now();

    for (const w of workers) {
      if (w.endpointUrl) {
        try {
          // Attempt deep health check first
          const healthRes = await fetch(`${w.endpointUrl}/health`, { signal: AbortSignal.timeout(2500) }).catch(() => null);
          if (healthRes && (healthRes.ok || healthRes.status === 503)) {
            const body = (await healthRes.json()) as any;
            const isBusy = Boolean(body?.isBusy);
            const now = new Date().toISOString();
            await this.db.upsertWorkerHeartbeat({
              ...w,
              status: isBusy ? 'BUSY' : 'IDLE',
              capacity: isBusy ? 0 : w.maxCapacity,
              activeMeetingId: isBusy ? w.activeMeetingId : undefined,
              lastHeartbeat: now,
              metadata: {
                ...w.metadata,
                liveness: body?.liveness ?? true,
                readiness: body?.readiness ?? !isBusy,
                browserHealthy: body?.subsystems?.browser ?? true,
                cdpHealthy: body?.subsystems?.cdp ?? true,
                audioHealthy: body?.subsystems?.audioCapture ?? true,
                videoHealthy: body?.subsystems?.videoCapture ?? true,
                ffmpegHealthy: body?.subsystems?.ffmpeg ?? true,
                diskHealthy: body?.subsystems?.disk ?? true,
                storageHealthy: body?.subsystems?.storage ?? true,
                uptime: body?.uptime,
                checkedAt: now,
              },
              updatedAt: now,
            });
            continue;
          }

          // Fallback to /isbusy
          const res = await fetch(`${w.endpointUrl}/isbusy`, { signal: AbortSignal.timeout(2500) });
          if (res.ok) {
            const body = (await res.json()) as { data?: number };
            const isBusy = body?.data === 1;
            const now = new Date().toISOString();
            await this.db.upsertWorkerHeartbeat({
              ...w,
              status: isBusy ? 'BUSY' : 'IDLE',
              capacity: isBusy ? 0 : w.maxCapacity,
              activeMeetingId: isBusy ? w.activeMeetingId : undefined,
              lastHeartbeat: now,
              metadata: {
                ...w.metadata,
                liveness: true,
                readiness: !isBusy,
                checkedAt: now,
              },
              updatedAt: now,
            });
            continue;
          }
        } catch {
          // Fall through to stale heartbeat check
        }
      }

      const ageMs = nowMs - new Date(w.lastHeartbeat).getTime();
      if (ageMs > staleThresholdMs && w.status !== 'OFFLINE') {
        await this.db.upsertWorkerHeartbeat({
          ...w,
          status: 'OFFLINE',
          capacity: 0,
          updatedAt: new Date().toISOString(),
        });
      }
    }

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
