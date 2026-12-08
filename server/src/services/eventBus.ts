import { EventEmitter } from 'node:events';
import { Response } from 'express';

export interface MeetingNotificationEvent {
  id?: number;
  type:
    | 'MEETING_SCHEDULED'
    | 'BOT_STARTING'
    | 'WAITING_FOR_ADMISSION'
    | 'BOT_ADMITTED'
    | 'RECORDING_STARTED'
    | 'RECORDING_INTERRUPTED'
    | 'RECONNECTING'
    | 'PARTICIPANT_JOINED'
    | 'PARTICIPANT_LEFT'
    | 'EMPTY_GRACE_STARTED'
    | 'EMPTY_GRACE_CANCELLED'
    | 'RECORDING_COMPLETED'
    | 'ADMISSION_TIMEOUT'
    | 'PROCESSING_STARTED'
    | 'INTELLIGENCE_READY'
    | 'PROCESSING_FAILED'
    | 'MEETING_CANCELLED'
    | 'WORKER_HEARTBEAT'
    | 'BOT_REAUTH_REQUIRED'
    | 'WORKER_CAPACITY_QUEUED';
  meetingId: string;
  orgId?: string;
  state?: string;
  message: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

class MeetingEventBus extends EventEmitter {
  private clients: Set<{ res: Response; orgId: string }> = new Set();
  private eventRingBuffer: MeetingNotificationEvent[] = [];
  private readonly maxBufferSize = 500;
  private nextEventId = 1;

  public publish(event: MeetingNotificationEvent): void {
    const sequencedEvent: MeetingNotificationEvent = {
      ...event,
      id: event.id || this.nextEventId++,
    };

    // Keep ring buffer bounded
    this.eventRingBuffer.push(sequencedEvent);
    if (this.eventRingBuffer.length > this.maxBufferSize) {
      this.eventRingBuffer.shift();
    }

    this.emit('meeting_event', sequencedEvent);
    const payload = `id: ${sequencedEvent.id}\ndata: ${JSON.stringify(sequencedEvent)}\n\n`;

    for (const client of this.clients) {
      if (!sequencedEvent.orgId || client.orgId === sequencedEvent.orgId || client.orgId === '*') {
        try {
          client.res.write(payload);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }

  public addSseClient(res: Response, orgId: string = 'default-org', lastEventId?: number): () => void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'CONNECTED', timestamp: new Date().toISOString() })}\n\n`);

    // Replay missed events if client reconnected with a valid Last-Event-ID
    if (typeof lastEventId === 'number' && !Number.isNaN(lastEventId)) {
      const missed = this.eventRingBuffer.filter(
        (ev) =>
          typeof ev.id === 'number' &&
          ev.id > lastEventId &&
          (!ev.orgId || orgId === '*' || ev.orgId === orgId)
      );
      for (const ev of missed) {
        try {
          res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
        } catch {
          break;
        }
      }
    }

    const entry = { res, orgId };
    this.clients.add(entry);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        this.clients.delete(entry);
      }
    }, 20000);

    return () => {
      clearInterval(keepAlive);
      this.clients.delete(entry);
    };
  }
}

export const eventBus = new MeetingEventBus();
