import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessingStatus } from '@prisma/client';
import { parseEnv } from '../src/config/env.js';
import type { QueueLead } from '../src/integrations/guidedBoost/callerQueue.schemas.js';
import type { CallerQueueClient } from '../src/integrations/guidedBoost/callerQueue.client.js';

/**
 * Phase 1 — batch ingestion. Guided Boost offers up to 20 open leads per poll.
 * `runCallerQueuePoll` must process EVERY offer in the batch, must not let a
 * duplicate or rejected offer block the rest, and must report a terminal status
 * to Guided Boost for offers that stop before a Retell call is initiated.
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

// The terminal pre-dial reporter is asserted here at the wiring level; its own
// durable behaviour (markStatusReportPending) is unit-tested in the status suite.
vi.mock('../src/services/guidedBoostStatus.service.js', () => ({
  enqueuePreDialFinalStatus: vi.fn().mockResolvedValue(true),
}));

const { runCallerQueuePoll } = await import('../src/services/callerQueue.service.js');
const { findByLeadId, ingestQueueLeadProcessing, claimEligibleLead, markCalling, failRateLimitExhausted } =
  await import('../src/repositories/leadProcessing.repository.js');
const { recordCallAttempt } = await import('../src/repositories/callRecord.repository.js');
const { placeCall } = await import('../src/services/callOrchestrator.service.js');
const { enqueuePreDialFinalStatus } = await import('../src/services/guidedBoostStatus.service.js');

function config(overrides: Record<string, string> = {}) {
  return parseEnv({
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RETELL_CALLING_ENABLED: 'true',
    ...overrides,
  });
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

describe('runCallerQueuePoll — batch ingestion', () => {
  it('processes every offer in the batch (no head-of-line block on the oldest)', async () => {
    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([
        queueLead({ leadId: 'a' }),
        queueLead({ leadId: 'b' }),
        queueLead({ leadId: 'c' }),
      ]),
    });

    expect(placeCall).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({ enabled: true, fetched: true, received: 3, dialed: 3 });
  });

  it('a duplicate offer does not prevent processing of later offers', async () => {
    vi.mocked(findByLeadId).mockImplementation((leadId: string) =>
      Promise.resolve(
        leadId === 'b'
          ? ({ id: 'p', leadId, status: ProcessingStatus.CALLING, source: 'QUEUE' } as never)
          : null,
      ),
    );

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([
        queueLead({ leadId: 'a' }),
        queueLead({ leadId: 'b' }),
        queueLead({ leadId: 'c' }),
      ]),
    });

    // a and c dialled; b skipped as a duplicate but never blocked the batch.
    expect(placeCall).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ received: 3, dialed: 2, duplicates: 1 });
  });

  it('the SAME leadId offered twice in one batch is dialled once; the repeat is a duplicate', async () => {
    // Guided Boost can include the same open lead more than once in a single
    // batch. The unique-leadId ingest (P2002 -> created:false) must make the
    // second appearance a no-op so the lead is never dialled twice.
    const seen = new Set<string>();
    vi.mocked(ingestQueueLeadProcessing).mockImplementation((input: { leadId: string }) => {
      const created = !seen.has(input.leadId);
      seen.add(input.leadId);
      return Promise.resolve({
        record: { id: `proc-${input.leadId}`, status: ProcessingStatus.ELIGIBLE },
        created,
      } as never);
    });

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([
        queueLead({ leadId: 'dup' }),
        queueLead({ leadId: 'dup' }),
        queueLead({ leadId: 'other' }),
      ]),
    });

    // 'dup' dialled exactly once, 'other' once; the second 'dup' is a duplicate.
    expect(placeCall).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ received: 3, dialed: 2, duplicates: 1 });
  });

  it('an unexpected throw from one dial never aborts the rest of the batch', async () => {
    // Defence in depth for the bounded-concurrency pool: even if a dial throws
    // (rather than resolving with an outcome), the other offers must still be
    // dialled and the poll must resolve, not reject.
    vi.mocked(placeCall).mockImplementation((params: { leadId: string }) => {
      if (params.leadId === 'boom') throw new Error('unexpected dial failure');
      return Promise.resolve({ outcome: 'call_initiated', leadId: params.leadId } as never);
    });

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([
        queueLead({ leadId: 'ok-1' }),
        queueLead({ leadId: 'boom' }),
        queueLead({ leadId: 'ok-2' }),
      ]),
    });

    expect(placeCall).toHaveBeenCalledTimes(3); // every offer attempted
    expect(summary).toMatchObject({ received: 3, dialed: 2 }); // the two good ones dialled
  });

  it('reports not_attempted to Guided Boost for an invalid-phone offer, and keeps dialling the rest', async () => {
    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([
        queueLead({ leadId: 'bad', phone: '07700900123' }),
        queueLead({ leadId: 'good' }),
      ]),
    });

    expect(enqueuePreDialFinalStatus).toHaveBeenCalledWith(
      'bad',
      'not_attempted',
      expect.any(String),
      expect.anything(),
    );
    expect(placeCall).toHaveBeenCalledTimes(1); // the good one still dialled
    expect(summary).toMatchObject({ received: 2, rejectedPhone: 1, dialed: 1 });
  });

  it('reports call_failed to Guided Boost when Retell refuses before dialling', async () => {
    vi.mocked(placeCall).mockResolvedValue({
      outcome: 'provider_failed',
      leadId: 'x',
      reason: 'invalid_destination',
    } as never);

    await runCallerQueuePoll({ ...deps(), queueClient: batchClient([queueLead({ leadId: 'z' })]) });

    expect(enqueuePreDialFinalStatus).toHaveBeenCalledWith(
      'z',
      'call_failed',
      expect.any(String),
      expect.anything(),
    );
  });

  it('does NOT report a terminal status for a rate-limited dial (GB keeps the offer open to re-offer)', async () => {
    // A transient 429 is requeued (CALLING -> ELIGIBLE) by the orchestrator, so the
    // offer must NOT be reported terminal to Guided Boost: GB keeps it open and
    // re-offers it, and a later poll re-dials. Counting it separately keeps the
    // batch summary honest (not a dial, not a permanent failure).
    vi.mocked(placeCall).mockResolvedValue({
      outcome: 'provider_rate_limited',
      leadId: 'x',
      reason: 'rate_limited',
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'rl' })]),
    });

    expect(enqueuePreDialFinalStatus).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ received: 1, dialed: 0, rateLimited: 1 });
  });

  it('dispatches dials concurrently up to CALLER_MAX_CONCURRENCY (ingest does not block on Retell)', async () => {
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

    const offers = Array.from({ length: 6 }, (_, i) => queueLead({ leadId: `lead-${i}` }));
    const summary = await runCallerQueuePoll({
      config: config({ CALLER_MAX_CONCURRENCY: '3' }),
      now: () => new Date('2026-11-15T09:00:30.000Z'),
      queueClient: batchClient(offers),
    });

    expect(placeCall).toHaveBeenCalledTimes(6);
    expect(summary).toMatchObject({ received: 6, dialed: 6 });
    expect(peak).toBeGreaterThan(1); // concurrent, not sequential
    expect(peak).toBeLessThanOrEqual(3); // but never above the cap
  });

  it('re-dispatches an undialled ELIGIBLE queue lead that GB re-offers (crash-before-dispatch recovery)', async () => {
    // The row was ingested to ELIGIBLE on a prior cycle but never dialled (crash
    // or dispatch error). GB keeps re-offering it with its phone, so this cycle
    // recovers it. The ELIGIBLE->PROCESSING claim guarantees only one dispatch wins.
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.ELIGIBLE,
      source: 'QUEUE',
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(placeCall).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ received: 1, prepared: 1, dialed: 1 });
  });

  it('does NOT re-dial a queue lead already CALLING (still a duplicate)', async () => {
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.CALLING,
      source: 'QUEUE',
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(placeCall).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ received: 1, duplicates: 1, dialed: 0 });
  });

  it('does NOT re-dial a rate-limited ELIGIBLE offer still within its cooldown (honours Retry-After)', async () => {
    // now = 09:00:30; cooldown ends 09:01:00 (future) -> must not re-dial this cycle.
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.ELIGIBLE,
      source: 'QUEUE',
      attemptCount: 1,
      nextRetryAt: new Date('2026-11-15T09:01:00.000Z'),
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(placeCall).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ received: 1, dialed: 0, cooledDown: 1 });
  });

  it('re-dials a rate-limited ELIGIBLE offer once its cooldown has elapsed', async () => {
    // cooldown ended 09:00:00 (past) -> due again.
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.ELIGIBLE,
      source: 'QUEUE',
      attemptCount: 1,
      nextRetryAt: new Date('2026-11-15T09:00:00.000Z'),
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(placeCall).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ received: 1, dialed: 1 });
  });

  it('finalises FAILED and reports call_failed when the rate-limit retry cap is reached', async () => {
    vi.mocked(failRateLimitExhausted).mockResolvedValue(true);
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.ELIGIBLE,
      source: 'QUEUE',
      attemptCount: 5, // == default CALLER_RATE_LIMIT_MAX_ATTEMPTS
      nextRetryAt: null,
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(failRateLimitExhausted).toHaveBeenCalledWith('lead-1', expect.any(Date));
    expect(placeCall).not.toHaveBeenCalled();
    expect(enqueuePreDialFinalStatus).toHaveBeenCalledWith(
      'lead-1',
      'call_failed',
      expect.any(String),
      expect.anything(),
    );
    expect(summary).toMatchObject({ received: 1, dialed: 0, rateLimitExhausted: 1 });
  });

  it('treats an exhausted offer whose finalise CAS lost as a duplicate (never a false report)', async () => {
    vi.mocked(failRateLimitExhausted).mockResolvedValue(false);
    vi.mocked(findByLeadId).mockResolvedValue({
      id: 'p',
      leadId: 'lead-1',
      status: ProcessingStatus.ELIGIBLE,
      source: 'QUEUE',
      attemptCount: 5,
      nextRetryAt: null,
    } as never);

    const summary = await runCallerQueuePoll({
      ...deps(),
      queueClient: batchClient([queueLead({ leadId: 'lead-1' })]),
    });

    expect(enqueuePreDialFinalStatus).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ received: 1, duplicates: 1, dialed: 0 });
  });

  it('does NOT dial an offer whose callBeforeAt has passed by dispatch time (GB owns the timeout)', async () => {
    // GB only returns open offers at fetch, but time passes during ingest+dispatch.
    // An offer that crosses its deadline mid-cycle must not be dialled: GB will set
    // timed_out itself, so we neither dial nor report a (false) caller final status.
    const summary = await runCallerQueuePoll({
      ...deps(), // now = 09:00:30
      queueClient: batchClient([
        // deadline already passed at dispatch time
        queueLead({ leadId: 'expired', callBeforeAt: new Date('2026-11-15T09:00:00.000Z') }),
        // still open
        queueLead({ leadId: 'live', callBeforeAt: new Date('2026-11-15T09:10:00.000Z') }),
      ]),
    });

    expect(placeCall).toHaveBeenCalledTimes(1); // only the live offer dialled
    expect(claimEligibleLead).not.toHaveBeenCalledWith('expired', expect.anything(), expect.anything());
    // GB owns the timeout: we do NOT report a caller final status for an expired offer.
    expect(enqueuePreDialFinalStatus).not.toHaveBeenCalledWith('expired', expect.anything(), expect.anything(), expect.anything());
    expect(summary).toMatchObject({ received: 2, dialed: 1, expired: 1 });
  });

  it('empty batch: does nothing', async () => {
    const summary = await runCallerQueuePoll({ ...deps(), queueClient: batchClient([]) });
    expect(summary).toMatchObject({ enabled: true, fetched: false, received: 0 });
    expect(placeCall).not.toHaveBeenCalled();
  });

  it('master switch off: never fetches the batch', async () => {
    const client = batchClient([queueLead()]);
    await runCallerQueuePoll({ config: config({ RETELL_CALLING_ENABLED: 'false' }), queueClient: client });
    expect(client.fetchQueueBatch).not.toHaveBeenCalled();
  });
});
