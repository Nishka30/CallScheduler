import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { selectCallingWorkerStatus } from '../src/services/workerStatus.service.js';
import type { LeadWorkerStatus } from '../src/services/leadWorker.service.js';
import type { CallerQueueWorkerStatus } from '../src/services/callerQueueWorker.service.js';

/**
 * Cross-service CONTRACT (Phase 3 MON-2): CallScheduler's GET /health/worker must serve
 * exactly the shape the Watchdog's heartbeat probe is tested against
 * (contracts/health-worker.v1.json, also read by watchdog/src/probes/
 * workerHeartbeatProbe.test.ts). Drift on either side fails CI.
 */
const contract = JSON.parse(
  readFileSync(new URL('../contracts/health-worker.v1.json', import.meta.url), 'utf8'),
) as Record<'running' | 'stopped' | 'disabled', Record<string, unknown>>;

const leadDisabled: LeadWorkerStatus = {
  enabled: false,
  running: false,
  polling: false,
  consecutiveErrors: 0,
  cyclesCompleted: 0,
  intervalMs: 60_000,
};

describe('/health/worker contract (CallScheduler side)', () => {
  it('the production running status is byte-for-byte the contract fixture', () => {
    const queue: CallerQueueWorkerStatus = {
      enabled: true,
      running: true,
      polling: false,
      startedAt: '2026-12-23T10:00:00.000Z',
      lastPollStartedAt: '2026-12-23T10:05:00.000Z',
      lastPollFinishedAt: '2026-12-23T10:05:01.000Z',
      lastPollOk: true,
      lastError: 'must never be served',
      consecutiveErrors: 0,
      cyclesCompleted: 10,
      intervalMs: 30_000,
    };
    expect(selectCallingWorkerStatus(leadDisabled, queue)).toEqual(contract.running);
  });

  it('the stopped status is the contract fixture', () => {
    const queue: CallerQueueWorkerStatus = {
      enabled: true,
      running: false,
      polling: false,
      consecutiveErrors: 0,
      cyclesCompleted: 0,
      intervalMs: 30_000,
    };
    expect(selectCallingWorkerStatus(leadDisabled, queue)).toEqual(contract.stopped);
  });

  it('the all-disabled status is the contract fixture', () => {
    const queue: CallerQueueWorkerStatus = {
      enabled: false,
      running: false,
      polling: false,
      consecutiveErrors: 0,
      cyclesCompleted: 0,
      intervalMs: 30_000,
    };
    expect(selectCallingWorkerStatus(leadDisabled, queue)).toEqual(contract.disabled);
  });
});
