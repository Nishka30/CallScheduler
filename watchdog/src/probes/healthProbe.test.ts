import { describe, expect, it } from 'vitest';
import { probeHealth } from './healthProbe.js';
import { probeWorkerHeartbeat } from './workerHeartbeatProbe.js';
import type { FetchImpl } from './http.js';

function jsonFetch(status: number, body: unknown): FetchImpl {
  return () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
}
function timeoutFetch(): FetchImpl {
  const err = new Error('timeout');
  err.name = 'TimeoutError';
  return () => Promise.reject(err);
}

describe('probeHealth', () => {
  it('ok on 200', async () => {
    const r = await probeHealth('https://x', { fetchImpl: jsonFetch(200, { status: 'ok' }), timeoutMs: 500 });
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
  });

  it('not ok on 503, carrying the status', async () => {
    const r = await probeHealth('https://x', { fetchImpl: jsonFetch(503, { status: 'down' }), timeoutMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(503);
  });

  it('not ok and no status on a timeout', async () => {
    const r = await probeHealth('https://x', { fetchImpl: timeoutFetch(), timeoutMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.status).toBeUndefined();
    expect(r.error).toContain('timed out');
  });
});

describe('probeWorkerHeartbeat', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  const clock = (): number => now;

  it('reads a running worker and computes staleness', async () => {
    const body = { enabled: true, running: true, lastPollFinishedAt: '2026-12-17T11:59:00Z' };
    const r = await probeWorkerHeartbeat('https://x/health/worker', { fetchImpl: jsonFetch(200, body), timeoutMs: 500 }, clock);
    expect(r).toMatchObject({ ok: true, enabled: true, running: true, staleMs: 60_000 });
  });

  it('parses the 503 body (enabled but not running)', async () => {
    const body = { enabled: true, running: false };
    const r = await probeWorkerHeartbeat('https://x/health/worker', { fetchImpl: jsonFetch(503, body), timeoutMs: 500 }, clock);
    expect(r).toMatchObject({ ok: true, enabled: true, running: false });
  });

  it('reports unreadable when the endpoint is unreachable', async () => {
    const r = await probeWorkerHeartbeat('https://x/health/worker', { fetchImpl: timeoutFetch(), timeoutMs: 500 }, clock);
    expect(r.ok).toBe(false);
  });
});
