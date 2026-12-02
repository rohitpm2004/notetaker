import { Router, Request, Response } from 'express';
import { DatabaseService } from '../database.js';
import { WorkerManager } from '../services/workerManager.js';
import { requireUserAuth } from '../services/security.js';

export function createHealthRouter(db: DatabaseService, workerManager: WorkerManager): Router {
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
    const workers = await workerManager.pollWorkerHealth().catch(() => []);
    res.json({ workers });
  });

  return router;
}
