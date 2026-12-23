import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessingStatus } from '@prisma/client';
import {
  CallReconciliationSweeper,
  buildQueueCallReconciliationSweeper,
  type CallReconcileConfig,
} from '../src/services/callReconciliation.service.js';
import { parseEnv } from '../src/config/env.js';

function env(overrides: Record<string, string> = {}) {
  return parseEnv({
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RETELL_CALLING_ENABLED: 'true',
    ...overrides,
  });
}

const NOW = new Date('2026-10-01T12:00:00.000Z').getTime();

function cfg(overrides: Partial<CallReconcileConfig> = {}): CallReconcileConfig {
  return {
    callingEnabled: true,
    stuckCallingMs: 1_800_000,
    stuckProcessingMs: 600_000,
    eligibleBackstopMs: 300_000,
    maxPerCycle: 20,
    batchSize: 100,
    ...overrides,
  };
}

let findStuckCalling: ReturnType<typeof vi.fn>;
let findStuckProcessing: ReturnType<typeof vi.fn>;
let findEligibleNotCalled: ReturnType<typeof vi.fn>;
let reconcileStuckCalling: ReturnType<typeof vi.fn>;
let requeueStuckProcessing: ReturnType<typeof vi.fn>;
let callInitiator: ReturnType<typeof vi.fn>;
let enqueueReviewNote: ReturnType<typeof vi.fn>;
let countOrphanedCallRecords: ReturnType<typeof vi.fn>;
let findOrphanedCallRecords: ReturnType<typeof vi.fn>;
let cancelOrphanedCallAttempt: ReturnType<typeof vi.fn>;
let findLeadStatus: ReturnType<typeof vi.fn>;

function sweeper(config = cfg()) {
  return new CallReconciliationSweeper(config, {
    findStuckCalling,
    findStuckProcessing,
    findEligibleNotCalled,
    reconcileStuckCalling,
    requeueStuckProcessing,
    callInitiator,
    enqueueReviewNote,
    countOrphanedCallRecords,
    findOrphanedCallRecords,
    cancelOrphanedCallAttempt,
    findLeadStatus,
    now: () => NOW,
  });
}

const orphan = (o: Record<string, unknown> = {}) => ({
  id: 'c1',
  leadId: 'l1',
  status: 'PENDING',
  createdAt: new Date(NOW - 3_600_000),
  ...o,
});

const lead = (o: Record<string, unknown> = {}) => ({
  id: 'p1',
  leadId: 'l1',
  version: 2,
  attemptCount: 1,
  ...o,
});

beforeEach(() => {
  findStuckCalling = vi.fn().mockResolvedValue([]);
  findStuckProcessing = vi.fn().mockResolvedValue([]);
  findEligibleNotCalled = vi.fn().mockResolvedValue([]);
  reconcileStuckCalling = vi.fn().mockResolvedValue(true);
  requeueStuckProcessing = vi.fn().mockResolvedValue(true);
  callInitiator = vi.fn().mockResolvedValue({ outcome: 'call_initiated', leadId: 'l1' });
  enqueueReviewNote = vi.fn().mockResolvedValue('sent');
  countOrphanedCallRecords = vi.fn().mockResolvedValue(0);
  findOrphanedCallRecords = vi.fn().mockResolvedValue([]);
  cancelOrphanedCallAttempt = vi.fn().mockResolvedValue(true);
  findLeadStatus = vi.fn().mockResolvedValue(null);
});

describe('CallReconciliationSweeper', () => {
  it('reconciles a stuck CALLING lead and notifies the CRM (safe fallback, no redial)', async () => {
    findStuckCalling.mockResolvedValue([lead()]);

    const summary = await sweeper().runSweep();

    expect(findStuckCalling).toHaveBeenCalledWith(new Date(NOW - 1_800_000), 100);
    expect(reconcileStuckCalling).toHaveBeenCalledWith('p1', 2, new Date(NOW));
    expect(enqueueReviewNote).toHaveBeenCalledWith('l1', 'call_unreconciled', expect.any(String));
    expect(callInitiator).not.toHaveBeenCalled(); // never auto-redials a stuck call
    expect(summary.reconciledCalling).toBe(1);
  });

  it('requeues a stuck PROCESSING lead back to ELIGIBLE (no dial happened there)', async () => {
    findStuckProcessing.mockResolvedValue([lead()]);

    const summary = await sweeper().runSweep();

    expect(findStuckProcessing).toHaveBeenCalledWith(new Date(NOW - 600_000), 100);
    expect(requeueStuckProcessing).toHaveBeenCalledWith('p1', 2, new Date(NOW));
    expect(summary.requeuedProcessing).toBe(1);
  });

  it('backstops a stranded ELIGIBLE lead through the orchestrator (all gates apply)', async () => {
    findEligibleNotCalled.mockResolvedValue([lead()]);

    const summary = await sweeper().runSweep();

    expect(findEligibleNotCalled).toHaveBeenCalledWith(new Date(NOW - 300_000), 100);
    expect(callInitiator).toHaveBeenCalledWith('l1');
    expect(summary.backstopAttempted).toBe(1);
  });

  it('does NOT run the ELIGIBLE backstop when calling is disabled (never strands a lead)', async () => {
    findEligibleNotCalled.mockResolvedValue([lead()]);

    await sweeper(cfg({ callingEnabled: false })).runSweep();

    expect(findEligibleNotCalled).not.toHaveBeenCalled();
    expect(callInitiator).not.toHaveBeenCalled();
  });

  it('skips the ELIGIBLE backstop when eligibleBackstopEnabled is false, but still runs phases 1 and 2 (QUEUE mode)', async () => {
    // In the QUEUE deployment, GB re-offering + the in-poll recovery owns ELIGIBLE
    // re-dispatch, and `initiateCallForLead` would wrongly apply the poll-only gate
    // and never report to GB. So the backstop must be off, while stuck CALLING and
    // stuck PROCESSING recovery (safe, no redial / requeue-only) still run.
    findStuckCalling.mockResolvedValue([lead({ id: 'pc', leadId: 'lc' })]);
    findStuckProcessing.mockResolvedValue([lead({ id: 'pp', leadId: 'lp' })]);
    findEligibleNotCalled.mockResolvedValue([lead({ id: 'pe', leadId: 'le' })]);

    const summary = await sweeper(cfg({ eligibleBackstopEnabled: false })).runSweep();

    expect(reconcileStuckCalling).toHaveBeenCalledWith('pc', 2, new Date(NOW));
    expect(requeueStuckProcessing).toHaveBeenCalledWith('pp', 2, new Date(NOW));
    expect(findEligibleNotCalled).not.toHaveBeenCalled();
    expect(callInitiator).not.toHaveBeenCalled();
    expect(summary.reconciledCalling).toBe(1);
    expect(summary.requeuedProcessing).toBe(1);
    expect(summary.eligibleBackstop).toBe(0);
  });

  it('counts a lost CAS race without erroring', async () => {
    findStuckCalling.mockResolvedValue([lead()]);
    reconcileStuckCalling.mockResolvedValue(false);

    const summary = await sweeper().runSweep();

    expect(summary.races).toBe(1);
    expect(enqueueReviewNote).not.toHaveBeenCalled(); // only notify when the CAS applied
  });

  it('contains errors in one phase so the others still run', async () => {
    findStuckCalling.mockRejectedValue(new Error('db blip'));
    findStuckProcessing.mockResolvedValue([lead()]);

    const summary = await sweeper().runSweep();

    expect(summary.errors).toBeGreaterThanOrEqual(1);
    expect(requeueStuckProcessing).toHaveBeenCalled(); // processing phase still ran
  });
});

describe('CallReconciliationSweeper — orphaned CallRecord phase (F3)', () => {
  it('always COUNTS orphans (observability) but never cancels when reaping is off', async () => {
    countOrphanedCallRecords.mockResolvedValue(2);

    const summary = await sweeper(cfg()).runSweep(); // orphanReapEnabled undefined (off)

    expect(countOrphanedCallRecords).toHaveBeenCalledWith(new Date(NOW - 1_800_000));
    expect(summary.orphanedCallRecords).toBe(2);
    expect(summary.reapedOrphans).toBe(0);
    expect(findOrphanedCallRecords).not.toHaveBeenCalled();
    expect(cancelOrphanedCallAttempt).not.toHaveBeenCalled();
  });

  it('with reaping ON, cancels an orphan whose lead is RESOLVED (NEEDS_REVIEW)', async () => {
    countOrphanedCallRecords.mockResolvedValue(1);
    findOrphanedCallRecords.mockResolvedValue([orphan()]);
    findLeadStatus.mockResolvedValue({ status: ProcessingStatus.NEEDS_REVIEW });

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(cancelOrphanedCallAttempt).toHaveBeenCalledWith('c1', new Date(NOW));
    expect(summary.reapedOrphans).toBe(1);
  });

  it('with reaping ON, cancels an orphan whose lead row is gone (null)', async () => {
    countOrphanedCallRecords.mockResolvedValue(1);
    findOrphanedCallRecords.mockResolvedValue([orphan()]);
    findLeadStatus.mockResolvedValue(null);

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(cancelOrphanedCallAttempt).toHaveBeenCalledWith('c1', new Date(NOW));
    expect(summary.reapedOrphans).toBe(1);
  });

  it('with reaping ON, NEVER cancels an orphan whose lead is still CALLING (no double-dial risk)', async () => {
    countOrphanedCallRecords.mockResolvedValue(1);
    findOrphanedCallRecords.mockResolvedValue([orphan()]);
    findLeadStatus.mockResolvedValue({ status: ProcessingStatus.CALLING });

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(cancelOrphanedCallAttempt).not.toHaveBeenCalled();
    expect(summary.reapedOrphans).toBe(0);
  });

  it('with reaping ON, leaves an orphan whose lead is ELIGIBLE (could still be dialled)', async () => {
    countOrphanedCallRecords.mockResolvedValue(1);
    findOrphanedCallRecords.mockResolvedValue([orphan()]);
    findLeadStatus.mockResolvedValue({ status: ProcessingStatus.ELIGIBLE });

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(cancelOrphanedCallAttempt).not.toHaveBeenCalled();
    expect(summary.reapedOrphans).toBe(0);
  });

  it('counts a lost reap CAS race without throwing', async () => {
    countOrphanedCallRecords.mockResolvedValue(1);
    findOrphanedCallRecords.mockResolvedValue([orphan()]);
    findLeadStatus.mockResolvedValue({ status: ProcessingStatus.COMPLETED });
    cancelOrphanedCallAttempt.mockResolvedValue(false); // an id attached between read and write

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(summary.reapedOrphans).toBe(0);
    expect(summary.races).toBe(1);
  });

  it('contains an orphan-phase error so the summary still returns', async () => {
    countOrphanedCallRecords.mockRejectedValue(new Error('db blip'));
    findStuckProcessing.mockResolvedValue([lead()]);

    const summary = await sweeper(cfg({ orphanReapEnabled: true })).runSweep();

    expect(summary.errors).toBeGreaterThanOrEqual(1);
    expect(summary.requeuedProcessing).toBe(1); // earlier phases still ran
  });
});

describe('buildQueueCallReconciliationSweeper — feature flag', () => {
  it('returns null when LEAD_RECONCILE_ENABLED is false', () => {
    expect(buildQueueCallReconciliationSweeper(env())).toBeNull();
  });

  it('builds a sweeper when LEAD_RECONCILE_ENABLED is true', () => {
    expect(buildQueueCallReconciliationSweeper(env({ LEAD_RECONCILE_ENABLED: 'true' }))).toBeInstanceOf(
      CallReconciliationSweeper,
    );
  });
});
