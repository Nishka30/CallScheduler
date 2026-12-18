import { describe, it, expect } from 'vitest';
import type { Request, Response } from 'express';
import { makeHistoricalMetricsHandler } from '../src/controllers/historicalMetrics.controller.js';
import type { HistoricalMetrics } from '../src/services/historicalMetrics.service.js';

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

const METRICS: HistoricalMetrics = {
  generatedAt: '2026-12-18T12:00:00.000Z',
  ranges: { h24: EMPTY_RANGE, d7: EMPTY_RANGE, d30: EMPTY_RANGE, all: EMPTY_RANGE },
  current: { eligibleNow: 0, oldestEligibleAgeMs: null, needsReviewNow: 0, oldestPendingReportAgeMs: null, crmFailuresNow: 0 },
  unavailable: [{ metric: 'Booking attempts', reason: 'not recorded' }],
};

function mockReq(headers: Record<string, string> = {}): Request {
  return { header: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
}

function mockRes() {
  let statusCode = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  };
  return { res: res as unknown as Response, get: () => ({ statusCode, body }) };
}

describe('GET /ops/historical-metrics handler', () => {
  it('returns 404 when the endpoint is disabled (no key configured)', async () => {
    const handler = makeHistoricalMetricsHandler({ key: undefined, getMetrics: () => Promise.resolve(METRICS) });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'anything' }), res);
    expect(get().statusCode).toBe(404);
    expect(get().body).toEqual({ error: 'not found' });
  });

  it('returns 401 when the secret header is missing', async () => {
    const handler = makeHistoricalMetricsHandler({ key: 'correct-horse', getMetrics: () => Promise.resolve(METRICS) });
    const { res, get } = mockRes();
    await handler(mockReq(), res);
    expect(get().statusCode).toBe(401);
  });

  it('returns 401 when the secret header is wrong', async () => {
    const handler = makeHistoricalMetricsHandler({ key: 'correct-horse', getMetrics: () => Promise.resolve(METRICS) });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'wrong' }), res);
    expect(get().statusCode).toBe(401);
  });

  it('returns 200 with the counts-only snapshot when the secret matches', async () => {
    const handler = makeHistoricalMetricsHandler({ key: 'correct-horse', getMetrics: () => Promise.resolve(METRICS) });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'correct-horse' }), res);
    expect(get().statusCode).toBe(200);
    expect(get().body).toEqual(METRICS);
  });

  it('returns 503 (no detail) when the build fails, leaking nothing', async () => {
    const handler = makeHistoricalMetricsHandler({
      key: 'correct-horse',
      getMetrics: () => Promise.reject(new Error('db down: host=secret.internal')),
    });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'correct-horse' }), res);
    expect(get().statusCode).toBe(503);
    expect(get().body).toEqual({ error: 'metrics unavailable' });
    expect(JSON.stringify(get().body)).not.toContain('secret');
  });
});
