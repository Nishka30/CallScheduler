import { describe, it, expect } from 'vitest';
import type { Request, Response } from 'express';
import { makeQueueMetricsHandler } from '../src/controllers/opsMetrics.controller.js';
import type { QueueHealthSnapshot } from '../src/services/queueObservability.service.js';

const SNAPSHOT: QueueHealthSnapshot = {
  timestamp: '2026-12-17T00:00:00.000Z',
  eligibleBacklog: 4,
  inFlight: 2,
  stuckCalling: 1,
  reportsPending: 3,
  reportsFailed: 0,
  terminalsAwaitingReport: 5,
};

function mockReq(headers: Record<string, string> = {}): Request {
  return {
    header: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

interface CapturedRes {
  res: Response;
  get: () => { statusCode: number; body: unknown };
}

function mockRes(): CapturedRes {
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

describe('GET /ops/queue-metrics handler', () => {
  it('returns 404 when the endpoint is disabled (no key configured)', async () => {
    const handler = makeQueueMetricsHandler({
      key: undefined,
      getSnapshot: () => Promise.resolve(SNAPSHOT),
    });
    const { res, get } = mockRes();
    // Even with a header present, a disabled endpoint must not reveal itself.
    await handler(mockReq({ 'x-ops-metrics-key': 'anything' }), res);
    expect(get().statusCode).toBe(404);
    expect(get().body).toEqual({ error: 'not found' });
  });

  it('returns 401 when the secret header is missing', async () => {
    const handler = makeQueueMetricsHandler({
      key: 'correct-horse',
      getSnapshot: () => Promise.resolve(SNAPSHOT),
    });
    const { res, get } = mockRes();
    await handler(mockReq(), res);
    expect(get().statusCode).toBe(401);
    expect(get().body).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 when the secret header is wrong', async () => {
    const handler = makeQueueMetricsHandler({
      key: 'correct-horse',
      getSnapshot: () => Promise.resolve(SNAPSHOT),
    });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'wrong' }), res);
    expect(get().statusCode).toBe(401);
  });

  it('returns 200 with COUNTS ONLY when the secret header matches', async () => {
    const handler = makeQueueMetricsHandler({
      key: 'correct-horse',
      getSnapshot: () => Promise.resolve(SNAPSHOT),
    });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'correct-horse' }), res);
    expect(get().statusCode).toBe(200);
    expect(get().body).toEqual(SNAPSHOT);
    // No field beyond the counts + timestamp may be exposed (no PII leakage).
    expect(Object.keys(get().body as object).sort()).toEqual(
      [
        'eligibleBacklog',
        'inFlight',
        'reportsFailed',
        'reportsPending',
        'stuckCalling',
        'terminalsAwaitingReport',
        'timestamp',
      ].sort(),
    );
  });

  it('returns 503 (no detail) when the snapshot build fails', async () => {
    const handler = makeQueueMetricsHandler({
      key: 'correct-horse',
      getSnapshot: () => Promise.reject(new Error('db down: host=secret')),
    });
    const { res, get } = mockRes();
    await handler(mockReq({ 'x-ops-metrics-key': 'correct-horse' }), res);
    expect(get().statusCode).toBe(503);
    expect(get().body).toEqual({ error: 'metrics unavailable' });
    expect(JSON.stringify(get().body)).not.toContain('secret');
  });
});
