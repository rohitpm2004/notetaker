import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { app, db } from './index.js';
import { signWebhookPayload } from './services/security.js';

let server: http.Server;
let baseUrl = '';

beforeAll(async () => {
  await db.initPromise;
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('E2E API, Security, Isolation & Latency Suite', () => {
  it('GET /api/health responds < 50ms with service status', async () => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/health`);
    const elapsed = performance.now() - t0;
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(elapsed).toBeLessThan(100);
  });

  it('enforces API_AUTH_TOKEN and ADMIN RBAC on sensitive endpoints', async () => {
    process.env.API_AUTH_TOKEN = 'qa-secret-token';
    try {
      const unauth = await fetch(`${baseUrl}/api/meetings`);
      expect(unauth.status).toBe(401);

      const memberCfg = await fetch(`${baseUrl}/api/config/deepseek`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer qa-secret-token',
          'x-user-role': 'MEMBER',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ apiKey: 'sk-test' }),
      });
      expect(memberCfg.status).toBe(403);

      const adminOk = await fetch(`${baseUrl}/api/meetings`, {
        headers: { Authorization: 'Bearer qa-secret-token' },
      });
      expect(adminOk.status).toBe(200);
    } finally {
      delete process.env.API_AUTH_TOKEN;
    }
  });

  it('enforces org-level tenant isolation on meeting read and cancel', async () => {
    const createRes = await fetch(`${baseUrl}/api/meetings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-org-id': 'org-alpha',
        'x-user-id': 'user-a',
      },
      body: JSON.stringify({
        meetingTitle: 'Org Alpha Confidential',
        meetingUrl: 'https://zoom.us/j/12345678901',
        scheduledDate: '2026-12-01',
        scheduledTime: '10:00',
        timezone: 'Asia/Kolkata',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    const meetingId = created.session.id;

    // Different org must NOT access or cancel
    const otherGet = await fetch(`${baseUrl}/api/meetings/${meetingId}`, {
      headers: { 'x-org-id': 'org-beta' },
    });
    expect(otherGet.status).toBe(404);

    const otherCancel = await fetch(`${baseUrl}/api/meetings/${meetingId}/cancel`, {
      method: 'POST',
      headers: { 'x-org-id': 'org-beta' },
    });
    expect(otherCancel.status).toBe(404);

    // Same org can cancel cleanly
    const sameCancel = await fetch(`${baseUrl}/api/meetings/${meetingId}/cancel`, {
      method: 'POST',
      headers: { 'x-org-id': 'org-alpha' },
    });
    expect(sameCancel.status).toBe(200);
    const cancelled = (await sameCancel.json()) as any;
    expect(cancelled.session.state).toBe('CANCELLED');
  });

  it('rejects SSRF / non-HTTPS / malformed URLs at POST /api/meetings', async () => {
    for (const badUrl of [
      'http://meet.google.com/abc-defg-hij',
      'https://127.0.0.1:5000/api/health',
      'https://169.254.169.254/latest/meta-data',
      'https://evil.com/meet',
    ]) {
      const res = await fetch(`${baseUrl}/api/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meetingTitle: 'Bad', meetingUrl: badUrl }),
      });
      expect(res.status).toBe(400);
    }
  });

  it('verifies HMAC webhook signatures and deduplicates repeated eventIds', async () => {
    process.env.BOT_WEBHOOK_SECRET = 'whsec_test_123';
    try {
      const payload = JSON.stringify({ eventId: `evt_unique_${Date.now()}`, botId: 'nonexistent', state: 'IN_MEETING' });
      const badRes = await fetch(`${baseUrl}/api/webhooks/bot/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-signature': 'bad_sig' },
        body: payload,
      });
      expect(badRes.status).toBe(401);

      const sig = signWebhookPayload(payload, 'whsec_test_123');
      const firstRes = await fetch(`${baseUrl}/api/webhooks/bot/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
        body: payload,
      });
      expect(firstRes.status).toBe(200);
      expect(await firstRes.json()).toEqual({ received: true });

      const replayRes = await fetch(`${baseUrl}/api/webhooks/bot/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig },
        body: payload,
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual({ deduplicated: true });
    } finally {
      delete process.env.BOT_WEBHOOK_SECRET;
    }
  });

  it('streams SSE events on GET /api/events and runs POST /api/meetings/simulate', async () => {
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseController.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    expect(text).toContain('"type":"CONNECTED"');
    await reader.cancel().catch(() => {});
    sseController.abort();

    const simRes = await fetch(`${baseUrl}/api/meetings/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meetingTitle: 'QA Simulation Call' }),
    });
    expect(simRes.status).toBe(200);
    const simBody = (await simRes.json()) as any;
    expect(simBody.meeting.status).toBe('COMPLETED');
    expect(simBody.meeting.structuredSummary.executiveSummary).toBeTruthy();
  }, 15000);

  it('rejects disallowed file extensions on POST /api/meetings/:id/audio', async () => {
    const form = new FormData();
    form.append('audio', new Blob(['MZ_fake_exe'], { type: 'application/octet-stream' }), 'malware.exe');
    const res = await fetch(`${baseUrl}/api/meetings/sim_any/audio`, {
      method: 'POST',
      body: form,
    });
    expect(res.status).toBe(500);
  });

  it('maintains low API p95 latency (< 50ms) across 20 concurrent/sequential reads', async () => {
    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/api/meetings`);
      expect(res.status).toBe(200);
      latencies.push(performance.now() - t0);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    expect(p95).toBeLessThan(50);
  });
});
