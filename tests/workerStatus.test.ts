import { describe, expect, it, vi } from 'vitest';
import type { LeadWorkerStatus } from '../src/services/leadWorker.service.js';
import type { CallerQueueWorkerStatus } from '../src/services/callerQueueWorker.service.js';

/**
 * Phase 3 MON-2 — /health/worker must report the worker that actually DOES the calling.
 *
 * Production runs LEAD_WORKER_ENABLED=false with the caller-queue worker active
 * (verified from the production startup log). The endpoint used to report only the
 * (disabled) LeadWorker, so the Watchdog's heartbeat check read "intentionally disabled
 * → OK" forever and a stalled queue worker was invisible.
 */

const LEAD_DISABLED: LeadWorkerStatus = {
  enabled: false,
  running: false,
  polling: false,
  consecutiveErrors: 0,
  cyclesCompleted: 0,
  intervalMs: 60_000,
};

function queue(over: Partial<CallerQueueWorkerStatus> = {}): CallerQueueWorkerStatus {
  return {
    enabled: true,
    running: true,
    polling: false,
    lastPollStartedAt: '2026-12-23T10:00:00.000Z',
    lastPollFinishedAt: '2026-12-23T10:00:01.000Z',
    lastPollOk: true,
    lastError: 'connect ECONNREFUSED db.internal:5432',
    consecutiveErrors: 0,
    cyclesCompleted: 42,
    intervalMs: 30_000,
    ...over,
  };
}

const state = vi.hoisted((): { lead: unknown; queue: unknown } => ({
  lead: undefined,
  queue: undefined,
}));
vi.mock('../src/services/leadWorker.service.js', () => ({
  getLeadWorkerStatus: () => state.lead,
}));
vi.mock('../src/services/callerQueueWorker.service.js', () => ({
  getCallerQueueWorkerStatus: () => state.queue,
}));

const { selectCallingWorkerStatus } = await import('../src/services/workerStatus.service.js');
const { workerStatus } = await import('../src/controllers/health.controller.js');

function respond() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  return res;
}

describe('MON-2 — /health/worker in the PRODUCTION configuration (lead off, queue on)', () => {
  it('reports the caller-queue worker, not the disabled lead worker', () => {
    state.lead = LEAD_DISABLED;
    state.queue = queue();
    const res = respond();

    workerStatus({} as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      worker: 'caller_queue',
      enabled: true,
      running: true,
      lastPollFinishedAt: '2026-12-23T10:00:01.000Z',
    });
  });

  it('a stopped queue worker is reported unhealthy (503), so the heartbeat check can see it', () => {
    state.lead = LEAD_DISABLED;
    state.queue = queue({ running: false });
    const res = respond();

    workerStatus({} as never, res as never);

    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ worker: 'caller_queue', enabled: true, running: false });
  });

  it('never exposes lastError / lastSummary on this unauthenticated endpoint', () => {
    state.lead = LEAD_DISABLED;
    state.queue = queue({ lastSummary: { offered: 1 } as never });
    const res = respond();

    workerStatus({} as never, res as never);

    expect(res.body).not.toHaveProperty('lastError');
    expect(res.body).not.toHaveProperty('lastSummary');
  });
});

describe('selectCallingWorkerStatus', () => {
  it('no worker enabled → reports intentionally disabled (unchanged meaning for the Watchdog)', () => {
    const s = selectCallingWorkerStatus(LEAD_DISABLED, queue({ enabled: false, running: false }));
    expect(s).toMatchObject({ worker: 'none', enabled: false });
  });

  it('only the lead worker enabled → reports the lead worker (unchanged behaviour)', () => {
    const lead: LeadWorkerStatus = {
      ...LEAD_DISABLED,
      enabled: true,
      running: true,
      lastPollFinishedAt: '2026-12-23T09:59:00.000Z',
    };
    const s = selectCallingWorkerStatus(lead, queue({ enabled: false, running: false }));
    expect(s).toMatchObject({ worker: 'lead', enabled: true, running: true });
  });

  it('both enabled → a stopped worker wins', () => {
    const lead: LeadWorkerStatus = { ...LEAD_DISABLED, enabled: true, running: false };
    const s = selectCallingWorkerStatus(lead, queue());
    expect(s).toMatchObject({ worker: 'lead', running: false });
  });

  it('both enabled and running → the STALEST one is reported (either stalling is caught)', () => {
    const lead: LeadWorkerStatus = {
      ...LEAD_DISABLED,
      enabled: true,
      running: true,
      lastPollFinishedAt: '2026-12-23T08:00:00.000Z', // 2h old
    };
    const s = selectCallingWorkerStatus(lead, queue());
    expect(s).toMatchObject({ worker: 'lead', lastPollFinishedAt: '2026-12-23T08:00:00.000Z' });
  });

  it('lists every worker\'s enabled/running state for operators', () => {
    const s = selectCallingWorkerStatus(LEAD_DISABLED, queue());
    expect(s.workers).toEqual({
      lead: { enabled: false, running: false },
      caller_queue: { enabled: true, running: true },
    });
  });
});
