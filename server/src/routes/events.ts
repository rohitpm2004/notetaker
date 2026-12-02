import { Router, Request, Response } from 'express';
import { requireUserAuth } from '../services/security.js';
import { eventBus } from '../services/eventBus.js';

export const eventsRouter = Router();

// Real-time Server-Sent Events stream with Last-Event-ID reconnection replay
eventsRouter.get('/', requireUserAuth, (req: Request, res: Response) => {
  const headerId = req.headers['last-event-id'];
  const queryId = req.query.lastEventId;
  const rawId = typeof headerId === 'string' ? headerId : typeof queryId === 'string' ? queryId : undefined;
  const lastEventId = rawId ? parseInt(rawId, 10) : undefined;

  const cleanup = eventBus.addSseClient(
    res,
    req.auth?.orgId || 'default-org',
    !Number.isNaN(lastEventId) ? lastEventId : undefined
  );
  req.on('close', cleanup);
});
