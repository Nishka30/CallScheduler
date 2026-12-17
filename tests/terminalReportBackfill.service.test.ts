import { describe, expect, it, vi } from 'vitest';
import { ProcessingStatus } from '@prisma/client';

/**
 * Gap 1 backfill: a QUEUE pre-dial dead end whose terminal GB status was never enqueued
 * (the one-shot report write failed) must still get its deterministic final status
 * enqueued, so Guided Boost hears an outcome instead of only timing the offer out.
 */

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

const {
  TerminalReportBackfillSweeper,
  mapTerminalToReport,
  buildTerminalReportBackfillSweeper,
} = await import('../src/services/terminalReportBackfill.service.js');

const CONFIG = { staleMs: 60_000, maxPerCycle: 20, batchSize: 100 };

function sweeper(
  rows: Array<{
    leadId: string;
    status: typeof ProcessingStatus.SKIPPED | typeof ProcessingStatus.FAILED;
    decisionReason: string | null;
    decisionDetail: string | null;
  }>,
  enqueue = vi.fn().mockResolvedValue(true),
  nowMs = Date.parse('2026-12-17T12:00:00.000Z'),
) {
  const findDue = vi.fn().mockResolvedValue(rows);
  const s = new TerminalReportBackfillSweeper(CONFIG, { findDue, enqueue, now: () => nowMs });
  return { s, findDue, enqueue };
}

describe('mapTerminalToReport', () => {
  it('maps SKIPPED to not_attempted, preferring the decision detail as the reason', () => {
    expect(
      mapTerminalToReport({
        leadId: 'x',
        status: ProcessingStatus.SKIPPED,
        decisionReason: 'phone_not_validated',
        decisionDetail: 'E.164 check failed',
      }),
    ).toEqual({ status: 'not_attempted', reason: 'E.164 check failed' });
  });

  it('falls back to the decision reason, then a generic reason, for SKIPPED', () => {
    expect(
      mapTerminalToReport({
        leadId: 'x',
        status: ProcessingStatus.SKIPPED,
        decisionReason: 'phone_not_validated',
        decisionDetail: null,
      }),
    ).toEqual({ status: 'not_attempted', reason: 'phone_not_validated' });
    expect(
      mapTerminalToReport({
        leadId: 'x',
        status: ProcessingStatus.SKIPPED,
        decisionReason: null,
        decisionDetail: null,
      }).reason,
    ).toMatch(/E\.164/);
  });

  it('maps FAILED to call_failed', () => {
    expect(
      mapTerminalToReport({
        leadId: 'x',
        status: ProcessingStatus.FAILED,
        decisionReason: null,
        decisionDetail: null,
      }),
    ).toEqual({ status: 'call_failed', reason: 'provider refused before dialling' });
  });
});

describe('TerminalReportBackfillSweeper', () => {
  it('enqueues the deterministic terminal status for each stale row', async () => {
    const { s, enqueue } = sweeper([
      { leadId: 'a', status: ProcessingStatus.SKIPPED, decisionReason: 'phone_not_validated', decisionDetail: null },
      { leadId: 'b', status: ProcessingStatus.FAILED, decisionReason: null, decisionDetail: null },
    ]);

    const summary = await s.runSweep();

    expect(enqueue).toHaveBeenCalledWith('a', 'not_attempted', expect.any(String));
    expect(enqueue).toHaveBeenCalledWith('b', 'call_failed', 'provider refused before dialling');
    expect(summary).toMatchObject({ considered: 2, enqueued: 2, skipped: 0, errors: 0 });
  });

  it('queries only rows older than now - staleMs', async () => {
    const nowMs = Date.parse('2026-12-17T12:00:00.000Z');
    const { s, findDue } = sweeper([], vi.fn().mockResolvedValue(true), nowMs);

    await s.runSweep();

    const olderThan = findDue.mock.calls[0]![0] as Date;
    expect(olderThan.getTime()).toBe(nowMs - CONFIG.staleMs);
  });

  it('counts an idempotent no-op (enqueue returns false) as skipped, not enqueued', async () => {
    const { s, enqueue } = sweeper(
      [{ leadId: 'a', status: ProcessingStatus.SKIPPED, decisionReason: null, decisionDetail: null }],
      vi.fn().mockResolvedValue(false),
    );

    const summary = await s.runSweep();

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ considered: 1, enqueued: 0, skipped: 1 });
  });

  it('contains an enqueue error and keeps going', async () => {
    const enqueue = vi
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce(true);
    const { s } = sweeper(
      [
        { leadId: 'a', status: ProcessingStatus.FAILED, decisionReason: null, decisionDetail: null },
        { leadId: 'b', status: ProcessingStatus.FAILED, decisionReason: null, decisionDetail: null },
      ],
      enqueue,
    );

    const summary = await s.runSweep();

    expect(summary).toMatchObject({ considered: 2, enqueued: 1, errors: 1 });
  });

  it('respects maxPerCycle', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      leadId: `l-${String(i)}`,
      status: ProcessingStatus.FAILED,
      decisionReason: null,
      decisionDetail: null,
    }));
    const enqueue = vi.fn().mockResolvedValue(true);
    const s = new TerminalReportBackfillSweeper(
      { ...CONFIG, maxPerCycle: 2 },
      { findDue: vi.fn().mockResolvedValue(rows), enqueue, now: () => Date.now() },
    );

    const summary = await s.runSweep();

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(summary.enqueued).toBe(2);
  });
});

describe('buildTerminalReportBackfillSweeper', () => {
  it('returns null when status reconciliation is disabled', async () => {
    const { parseEnv } = await import('../src/config/env.js');
    const cfg = parseEnv({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      CALLER_STATUS_RECONCILE_ENABLED: 'false',
    });
    expect(buildTerminalReportBackfillSweeper(cfg)).toBeNull();
  });

  it('builds a sweeper when status reconciliation is enabled', async () => {
    const { parseEnv } = await import('../src/config/env.js');
    const cfg = parseEnv({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      CALLER_STATUS_RECONCILE_ENABLED: 'true',
    });
    expect(buildTerminalReportBackfillSweeper(cfg)).toBeInstanceOf(TerminalReportBackfillSweeper);
  });
});
