import { describe, expect, it } from 'vitest';
import { probeOpsMetrics } from './opsMetricsProbe.js';
import type { FetchImpl } from './http.js';

const clock = (): number => Date.parse('2026-12-17T12:00:00Z');

const SNAPSHOT = {
  timestamp: '2026-12-17T12:00:00.000Z',
  eligibleBacklog: 4,
  inFlight: 2,
  stuckCalling: 1,
  reportsPending: 3,
  reportsFailed: 0,
  terminalsAwaitingReport: 5,
};

function jsonFetch(status: number, body: unknown, seen?: { headers?: Headers }): FetchImpl {
  return (_url, init) => {
    if (seen) seen.headers = new Headers(init?.headers);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
}

describe('probeOpsMetrics', () => {
  it('parses the counts and sends the secret header (never in the result)', async () => {
    const seen: { headers?: Headers } = {};
    const signal = await probeOpsMetrics(
      'https://cs.example/ops/queue-metrics',
      'top-secret-key',
      { fetchImpl: jsonFetch(200, SNAPSHOT, seen), timeoutMs: 1000 },
      clock,
    );
    expect(signal).toEqual({
      ok: true,
      eligibleBacklog: 4,
      inFlight: 2,
      stuckCalling: 1,
      reportsPending: 3,
      reportsFailed: 0,
      terminalsAwaitingReport: 5,
    });
    expect(seen.headers?.get('X-Ops-Metrics-Key')).toBe('top-secret-key');
    expect(JSON.stringify(signal)).not.toContain('top-secret-key');
  });

  it('reports a non-2xx response as ok:false (not an exception)', async () => {
    const signal = await probeOpsMetrics(
      'https://cs.example/ops/queue-metrics',
      'k',
      { fetchImpl: jsonFetch(503, { error: 'metrics unavailable' }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(false);
    expect(signal.error).toBeDefined();
  });

  it('reports a 401 (wrong key) as ok:false', async () => {
    const signal = await probeOpsMetrics(
      'https://cs.example/ops/queue-metrics',
      'k',
      { fetchImpl: jsonFetch(401, { error: 'unauthorized' }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(false);
  });

  it('rejects an unexpected body shape', async () => {
    const signal = await probeOpsMetrics(
      'https://cs.example/ops/queue-metrics',
      'k',
      { fetchImpl: jsonFetch(200, { eligibleBacklog: 'not-a-number' }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(false);
    expect(signal.error).toBe('unexpected metrics response');
  });
});
