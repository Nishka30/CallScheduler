import { describe, expect, it } from 'vitest';
import { probeHistoricalMetrics } from './historicalMetricsProbe.js';
import type { FetchImpl } from './http.js';

const clock = (): number => Date.parse('2026-12-18T12:00:00Z');

const EMPTY_RANGE = {
  leadsReceived: 0,
  callsAttempted: 0,
  callsConnected: 0,
  callsCompleted: 0,
  noAnswer: 0,
  busy: 0,
  failed: 0,
  bookingsConfirmed: 0,
  crmNotesDelivered: 0,
  statusReportsDelivered: 0,
  avgCallDurationSec: null,
};

const RESP = {
  generatedAt: '2026-12-18T12:00:00.000Z',
  ranges: {
    h24: EMPTY_RANGE,
    d7: { ...EMPTY_RANGE, leadsReceived: 29, callsAttempted: 29 },
    d30: { ...EMPTY_RANGE, leadsReceived: 138, callsAttempted: 138, callsCompleted: 96, avgCallDurationSec: 45 },
    all: { ...EMPTY_RANGE, leadsReceived: 673, bookingsConfirmed: 5 },
  },
  current: {
    eligibleNow: 101,
    oldestEligibleAgeMs: 90_000,
    needsReviewNow: 246,
    oldestPendingReportAgeMs: null,
    crmFailuresNow: 0,
  },
  unavailable: [{ metric: 'Booking attempts', reason: 'only confirmed bookings are recorded' }],
};

function jsonFetch(status: number, body: unknown, seen?: { headers?: Headers }): FetchImpl {
  return (_url, init) => {
    if (seen) seen.headers = new Headers(init?.headers);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
}

function textFetch(status: number, text: string): FetchImpl {
  return () => Promise.resolve(new Response(text, { status }));
}

describe('probeHistoricalMetrics', () => {
  it('parses ranges/current/unavailable, sends the secret header, and never leaks it', async () => {
    const seen: { headers?: Headers } = {};
    const signal = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'top-secret-key',
      { fetchImpl: jsonFetch(200, RESP, seen), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(true);
    expect(signal.ranges?.d30.leadsReceived).toBe(138);
    expect(signal.ranges?.d30.avgCallDurationSec).toBe(45);
    expect(signal.ranges?.all.bookingsConfirmed).toBe(5);
    expect(signal.current?.eligibleNow).toBe(101);
    expect(signal.current?.oldestPendingReportAgeMs).toBeNull();
    expect(signal.unavailable?.[0]?.metric).toBe('Booking attempts');
    expect(seen.headers?.get('X-Ops-Metrics-Key')).toBe('top-secret-key');
    expect(JSON.stringify(signal)).not.toContain('top-secret-key');
  });

  it('defaults missing counts to zero (tolerant) and keeps a genuine empty window at zero', async () => {
    const signal = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: jsonFetch(200, { ...RESP, ranges: { ...RESP.ranges, h24: { leadsReceived: 0 } } }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(true);
    expect(signal.ranges?.h24.callsAttempted).toBe(0);
    expect(signal.ranges?.h24.avgCallDurationSec).toBeNull();
  });

  it('handles a large window without overflow or loss', async () => {
    const signal = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: jsonFetch(200, { ...RESP, ranges: { ...RESP.ranges, all: { ...EMPTY_RANGE, leadsReceived: 2_000_000 } } }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ranges?.all.leadsReceived).toBe(2_000_000);
  });

  it('reports a 401 (wrong key) as ok:false, never a zeroed success', async () => {
    const signal = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: jsonFetch(401, { error: 'unauthorized' }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(false);
    expect(signal.ranges).toBeUndefined();
  });

  it('reports a 503 as ok:false', async () => {
    const signal = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: jsonFetch(503, { error: 'metrics unavailable' }), timeoutMs: 1000 },
      clock,
    );
    expect(signal.ok).toBe(false);
  });

  it('rejects non-JSON and an invalid schema as ok:false (never a fake zero)', async () => {
    const notJson = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: textFetch(200, 'totally not json'), timeoutMs: 1000 },
      clock,
    );
    expect(notJson.ok).toBe(false);
    expect(notJson.error).toBe('unexpected historical response');

    const badShape = await probeHistoricalMetrics(
      'https://cs.example/ops/historical-metrics',
      'k',
      { fetchImpl: jsonFetch(200, { current: RESP.current }), timeoutMs: 1000 }, // ranges missing
      clock,
    );
    expect(badShape.ok).toBe(false);
    expect(badShape.error).toBe('unexpected historical response');
  });
});
