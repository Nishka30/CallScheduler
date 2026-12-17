import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessingStatus } from '@prisma/client';
import { parseEnv } from '../src/config/env.js';
import type { QueueLead } from '../src/integrations/guidedBoost/callerQueue.schemas.js';
import type { CallerQueueClient } from '../src/integrations/guidedBoost/callerQueue.client.js';

/**
 * Load + failure-injection tests for the queue poll. No real calls or DB — the point is
 * to prove the batch pipeline's invariants under volume and injected faults:
 *   - every offer is ACCOUNTED FOR at ingest (received == sum of ingest outcomes); no
 *     offer silently disappears;
 *   - dial concurrency never exceeds the configured cap under load;
 *   - a burst of a single failure mode (rate-limit, uncertain) is handled uniformly;
 *   - a fault on one offer (DB error, thrown dial) never aborts the rest of the batch.
 */

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

vi.mock('../src/repositories/leadProcessing.repository.js', () => ({
  findByLeadId: vi.fn(),
  ingestQueueLeadProcessing: vi.fn(),
  claimEligibleLead: vi.fn(),
  markCalling: vi.fn(),
  failRateLimitExhausted: vi.fn(),
  sanitizeErrorMessage: (e: unknown) => String(e),
}));

vi.mock('../src/repositories/callRecord.repository.js', () => ({
  recordCallAttempt: vi.fn(),
}));

vi.mock('../src/services/callOrchestrator.service.js', () => ({
  placeCall: vi.fn(),
  initiateCallForLead: vi.fn(),
}));

vi.mock('../src/services/leadLifecycle.service.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, recordLifecycle: vi.fn().mockResolvedValue(true) };
});

vi.mock('../src/services/guidedBoostStatus.service.js', () => ({
  enqueuePreDialFinalStatus: vi.fn().mockResolvedValue(true),
}));

const { runCallerQueuePoll } = await import('../src/services/callerQueue.service.js');
const { findByLeadId, ingestQueueLeadProcessing, claimEligibleLead, markCalling } = await import(
  '../src/repositories/leadProcessing.repository.js'
);
const { recordCallAttempt } = await import('../src/repositories/callRecord.repository.js');
const { placeCall } = await import('../src/services/callOrchestrator.service.js');
const { enqueuePreDialFinalStatus } = await import('../src/services/guidedBoostStatus.service.js');

function config(overrides: Record<string, string> = {}) {
  return parseEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db', RETELL_CALLING_ENABLED: 'true', ...overrides });
}
function queueLead(over: Partial<QueueLead> = {}): QueueLead {
  return {
    leadId: 'lead-1',
    phone: '+447700900123',
    answers: [],
    offeredAt: new Date('2026-11-15T09:00:00.000Z'),
    callBeforeAt: new Date('2026-11-15T09:10:00.000Z'),
    isTest: false,
    ...over,
  };
}
function batchClient(leads: QueueLead[]) {
  return { fetchQueueBatch: vi.fn().mockResolvedValue(leads) } as unknown as CallerQueueClient;
}
const deps = () => ({ config: config(), now: () => new Date('2026-11-15T09:00:30.000Z') });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findByLeadId).mockResolvedValue(null);
  vi.mocked(ingestQueueLeadProcessing).mockResolvedValue({
    record: { id: 'proc', status: ProcessingStatus.ELIGIBLE },
    created: true,
  } as never);
  vi.mocked(claimEligibleLead).mockResolvedValue({ id: 'proc', version: 1 } as never);
  vi.mocked(markCalling).mockResolvedValue({ id: 'proc', version: 2 } as never);
  vi.mocked(recordCallAttempt).mockResolvedValue({ created: true, record: { id: 'call' } } as never);
  vi.mocked(placeCall).mockResolvedValue({ outcome: 'call_initiated', leadId: 'x' } as never);
});

/** The ingest-accounting invariant: every offer lands in exactly one ingest bucket. */
function ingestAccounted(s: Awaited<ReturnType<typeof runCallerQueuePoll>>): number {
  return (
    s.prepared +
    s.duplicates +
    s.rejectedPhone +
    s.cooledDown +
    s.rateLimitExhausted +
    s.callingDisabled
  );
}

describe('queue poll under load', () => {
  it('dispatches a full 20-offer batch, dialing all, never exceeding the concurrency cap', async () => {
    let active = 0;
    let peak = 0;
    vi.mocked(placeCall).mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      await Promise.resolve();
      active -= 1;
      return { outcome: 'call_initiated', leadId: 'x' } as never;
    });
    const offers = Array.from({ length: 20 }, (_, i) => queueLead({ leadId: `lead-${String(i)}` }));

    const summary = await runCallerQueuePoll({
      config: config({ CALLER_MAX_CONCURRENCY: '5' }),
      now: () => new Date('2026-11-15T09:00:30.000Z'),
      queueClient: batchClient(offers),
    });

    expect(placeCall).toHaveBeenCalledTimes(20);
    expect(summary).toMatchObject({ received: 20, prepared: 20, dialed: 20 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
    expect(ingestAccounted(summary)).toBe(summary.received);
  });

  it('accounts for every offer in a mixed batch (dupes + invalid phone + normal)', async () => {
    vi.mocked(findByLeadId).mockImplementation((leadId: string) =>
      Promise.resolve(
        leadId.startsWith('dup')
          ? ({ id: 'p', leadId, status: ProcessingStatus.CALLING, source: 'QUEUE' } as never)
          : null,
      ),
    );
    const offers = [
      ...Array.from({ length: 5 }, (_, i) => queueLead({ leadId: `dup-${String(i)}` })),
      ...Array.from({ length: 4 }, (_, i) => queueLead({ leadId: `bad-${String(i)}`, phone: '07700900123' })),
      ...Array.from({ length: 6 }, (_, i) => queueLead({ leadId: `ok-${String(i)}` })),
    ];

    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient(offers) });

    expect(summary).toMatchObject({ received: 15, duplicates: 5, rejectedPhone: 4, prepared: 6, dialed: 6 });
    expect(ingestAccounted(summary)).toBe(15); // nothing silently dropped
    expect(enqueuePreDialFinalStatus).toHaveBeenCalledTimes(4); // one not_attempted per bad phone
  });

  it('handles a rate-limit burst uniformly: all requeued, none reported terminal', async () => {
    vi.mocked(placeCall).mockResolvedValue({ outcome: 'provider_rate_limited', leadId: 'x', reason: 'rate_limited' } as never);
    const offers = Array.from({ length: 12 }, (_, i) => queueLead({ leadId: `rl-${String(i)}` }));

    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient(offers) });

    expect(summary).toMatchObject({ received: 12, prepared: 12, dialed: 0, rateLimited: 12 });
    expect(enqueuePreDialFinalStatus).not.toHaveBeenCalled();
  });

  it('handles an uncertain-provider burst: no dial counted, nothing reported (left for reconciliation)', async () => {
    vi.mocked(placeCall).mockResolvedValue({ outcome: 'provider_uncertain', leadId: 'x', reason: 'network' } as never);
    const offers = Array.from({ length: 8 }, (_, i) => queueLead({ leadId: `u-${String(i)}` }));

    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient(offers) });

    expect(summary).toMatchObject({ received: 8, prepared: 8, dialed: 0, rateLimited: 0 });
    expect(enqueuePreDialFinalStatus).not.toHaveBeenCalled();
  });

  it('a DB failure ingesting one offer never aborts the rest of the batch', async () => {
    vi.mocked(ingestQueueLeadProcessing).mockImplementation((input: { leadId: string }) => {
      if (input.leadId === 'boom') return Promise.reject(new Error('db write failed'));
      return Promise.resolve({ record: { id: 'proc', status: ProcessingStatus.ELIGIBLE }, created: true } as never);
    });
    const offers = [queueLead({ leadId: 'ok-1' }), queueLead({ leadId: 'boom' }), queueLead({ leadId: 'ok-2' })];

    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient(offers) });

    // The faulted offer is skipped (not prepared), the other two still dial.
    expect(placeCall).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ received: 3, dialed: 2 });
  });

  it('scales past the GB page size (50-offer batch all processed)', async () => {
    const offers = Array.from({ length: 50 }, (_, i) => queueLead({ leadId: `l-${String(i)}` }));
    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient(offers) });
    expect(summary).toMatchObject({ received: 50, prepared: 50, dialed: 50 });
    expect(ingestAccounted(summary)).toBe(50);
  });
});
