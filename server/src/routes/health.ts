import { Router, Request, Response } from 'express';
import { DatabaseService } from '../database.js';
import { WorkerManager } from '../services/workerManager.js';
import { WorkerOrchestrator } from '../services/workerOrchestrator.js';
import { requireUserAuth, requireUserOrBotAuth } from '../services/security.js';

export function createHealthRouter(
  db: DatabaseService,
  workerManager: WorkerManager,
  workerOrchestrator?: WorkerOrchestrator
): Router {
  const router = Router();

  // Fast cluster health check (< 50ms)
  router.get('/health', async (_req: Request, res: Response) => {
    const workers = await db.getWorkers().catch(() => []);
    res.json({
      status: 'ok',
      service: 'Meeting Intelligence Control Plane',
      postgresConnected: db.isPostgresReady(),
      workersAvailable: workers.filter((w) => w.status === 'IDLE').length,
      timestamp: new Date().toISOString(),
    });
  });

  // Deep worker pool health inspection
  router.get('/workers/health', requireUserAuth, async (_req: Request, res: Response) => {
    const [workers, executions] = await Promise.all([
      workerManager.pollWorkerHealth().catch(() => []),
      db.getWorkerExecutions().catch(() => []),
    ]);
    res.json({ workers, executions: executions.slice(0, 20) });
  });

  // Dynamic worker registration endpoint (for horizontal scaling & container workers)
  router.post('/workers/register', requireUserOrBotAuth, async (req: Request, res: Response) => {
    if (req.auth?.role !== 'ADMIN' && req.auth?.userId !== 'bot-service') {
      res.status(403).json({ error: 'Forbidden: worker registration requires admin or bot-service credentials.' });
      return;
    }
    const { workerId, endpointUrl, maxCapacity, containerId, metadata } = req.body || {};
    if (!workerId || typeof workerId !== 'string' || !endpointUrl || typeof endpointUrl !== 'string') {
      res.status(400).json({ error: 'workerId and endpointUrl are required.' });
      return;
    }
    const cleanEndpoint = endpointUrl.trim().replace(/\/+$/, '');
    if (process.env.NODE_ENV !== 'test') {
      const probe = await fetch(`${cleanEndpoint}/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (!probe || (!probe.ok && probe.status !== 503)) {
        res.status(422).json({
          error: `Worker endpoint ${cleanEndpoint} is unreachable from the control plane; configure WORKER_ENDPOINT_URL.`,
        });
        return;
      }
    }
    try {
      if (workerOrchestrator) {
        const worker = await workerOrchestrator.registerWorker({
          workerId: workerId.trim(),
          endpointUrl: endpointUrl.trim(),
          maxCapacity: typeof maxCapacity === 'number' ? maxCapacity : undefined,
          containerId: typeof containerId === 'string' ? containerId : undefined,
          metadata,
        });
        res.json({ success: true, worker });
        return;
      }
      const now = new Date().toISOString();
      const worker = {
        workerId: workerId.trim(),
        endpointUrl: endpointUrl.trim().replace(/\/+$/, ''),
        status: 'IDLE' as const,
        capacity: Math.max(1, Number(maxCapacity || 1)),
        maxCapacity: Math.max(1, Number(maxCapacity || 1)),
        lastHeartbeat: now,
        metadata: metadata || {},
        updatedAt: now,
      };
      await db.upsertWorkerHeartbeat(worker);
      res.json({ success: true, worker });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Worker & reservation heartbeat keepalive
  router.post('/workers/heartbeat', requireUserOrBotAuth, async (req: Request, res: Response) => {
    if (req.auth?.role !== 'ADMIN' && req.auth?.userId !== 'bot-service') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const { workerId, meetingId, status, capacity } = req.body || {};
    if (!workerId) {
      res.status(400).json({ error: 'workerId is required.' });
      return;
    }
    const now = new Date().toISOString();
    const workers = await db.getWorkers();
    const existing = workers.find((w) => w.workerId === String(workerId));
    if (existing) {
      let normalizedStatus =
        status === 'BUSY' || status === 'IDLE' || status === 'DRAINING' || status === 'OFFLINE'
          ? status
          : existing.status;

      // Guard against a startup race where an idle keepalive arrives while a meeting reservation is in flight
      if (normalizedStatus === 'IDLE' && existing.status === 'BUSY' && existing.activeMeetingId) {
        const reservedAtMs =
          typeof existing.metadata?.reservedAt === 'string'
            ? new Date(existing.metadata.reservedAt).getTime()
            : 0;
        const execs = await db.getWorkerExecutions({ meetingId: existing.activeMeetingId }).catch(() => []);
        const hasActiveExec = execs.some(
          (e) => e.executionStatus === 'PROVISIONING' || e.executionStatus === 'RUNNING'
        );
        if (hasActiveExec || (reservedAtMs > 0 && Date.now() - reservedAtMs < 45_000)) {
          normalizedStatus = 'BUSY';
        }
      }

      const nextIdleSince =
        normalizedStatus === 'IDLE'
          ? existing.status === 'IDLE'
            ? existing.metadata?.idleSince || now
            : now
          : undefined;

      await db.upsertWorkerHeartbeat({
        ...existing,
        status: normalizedStatus,
        activeMeetingId:
          normalizedStatus === 'IDLE' || normalizedStatus === 'OFFLINE'
            ? undefined
            : typeof meetingId === 'string'
              ? meetingId
              : existing.activeMeetingId,
        capacity:
          typeof capacity === 'number' && normalizedStatus !== 'BUSY'
            ? capacity
            : normalizedStatus === 'IDLE'
              ? existing.maxCapacity
              : normalizedStatus === 'BUSY' || normalizedStatus === 'OFFLINE'
                ? 0
                : existing.capacity,
        lastHeartbeat: now,
        metadata: {
          ...existing.metadata,
          idleSince: nextIdleSince,
        },
        updatedAt: now,
      });
    }
    if (typeof meetingId === 'string' && meetingId.trim()) {
      await db.heartbeatReservation(meetingId.trim()).catch(() => {});
    }
    res.json({ success: true, heartbeatAt: now });
  });

  return router;
}
