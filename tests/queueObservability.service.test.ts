import { describe, expect, it, vi } from 'vitest';
import { ProcessingStatus } from '@prisma/client';

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

const {
  buildQueueHealthSnapshot,
  evaluateQueueAlerts,
  reportQueueHealth,
  DEFAULT_QUEUE_ALERT_THRESHOLDS,
} = await import('../src/services/queueObservability.service.js');

const NOW = new Date('2026-12-17T12:00:00.000Z');

function deps(over: Record<string, unknown> = {}) {
  return {
    countByStatus: vi.fn().mockResolvedValue({
      [ProcessingStatus.ELIGIBLE]: 7,
      [ProcessingStatus.CALLING]: 2,
    }),
    countStatusReports: vi.fn().mockResolvedValue({ pending: 3, failed: 1 }),
    countStuck: vi.fn().mockResolvedValue(0),
    countTerminalsAwaiting: vi.fn().mockResolvedValue(0),
    now: () => NOW,
    ...over,
  };
}

describe('buildQueueHealthSnapshot', () => {
  it('composes a privacy-safe counts-only snapshot', async () => {
    const snap = await buildQueueHealthSnapshot(600_000, 120_000, deps());
    expect(snap).toEqual({
      timestamp: NOW.toISOString(),
      eligibleBacklog: 7,
      inFlight: 2,
      stuckCalling: 0,
      reportsPending: 3,
      reportsFailed: 1,
      terminalsAwaitingReport: 0,
    });
  });

  it('queries stuck/terminal counts with now minus the staleness windows', async () => {
    const countStuck = vi.fn().mockResolvedValue(0);
    const countTerminalsAwaiting = vi.fn().mockResolvedValue(0);
    await buildQueueHealthSnapshot(600_000, 90_000, deps({ countStuck, countTerminalsAwaiting }));
    expect(countStuck.mock.calls[0]![0]).toEqual(new Date(NOW.getTime() - 600_000));
    expect(countTerminalsAwaiting.mock.calls[0]![0]).toEqual(new Date(NOW.getTime() - 90_000));
  });

  it('defaults missing status buckets to 0', async () => {
    const snap = await buildQueueHealthSnapshot(1, 1, deps({ countByStatus: vi.fn().mockResolvedValue({}) }));
    expect(snap.eligibleBacklog).toBe(0);
    expect(snap.inFlight).toBe(0);
  });
});

describe('evaluateQueueAlerts', () => {
  const healthy = {
    timestamp: NOW.toISOString(),
    eligibleBacklog: 0,
    inFlight: 0,
    stuckCalling: 0,
    reportsPending: 0,
    reportsFailed: 0,
    terminalsAwaitingReport: 0,
  };

  it('returns no alerts when everything is below threshold', () => {
    expect(evaluateQueueAlerts(healthy)).toEqual([]);
  });

  it('raises a critical alert for even one stuck CALLING lead', () => {
    const alerts = evaluateQueueAlerts({ ...healthy, stuckCalling: 1 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ code: 'stuck_calling', level: 'critical', value: 1, threshold: 1 });
  });

  it('raises backlog, failed-report and unreported-terminal warnings at their thresholds', () => {
    const alerts = evaluateQueueAlerts({
      ...healthy,
      eligibleBacklog: 50,
      reportsFailed: 10,
      terminalsAwaitingReport: 5,
    });
    expect(alerts.map((a) => a.code).sort()).toEqual([
      'eligible_backlog_high',
      'status_reports_failing',
      'terminals_unreported',
    ]);
    expect(alerts.every((a) => a.level === 'warning')).toBe(true);
  });

  it('respects custom thresholds', () => {
    const alerts = evaluateQueueAlerts({ ...healthy, eligibleBacklog: 5 }, {
      ...DEFAULT_QUEUE_ALERT_THRESHOLDS,
      eligibleBacklog: 5,
    });
    expect(alerts.map((a) => a.code)).toContain('eligible_backlog_high');
  });
});

describe('reportQueueHealth', () => {
  it('returns the snapshot and never throws on a query failure', async () => {
    const ok = await reportQueueHealth(1, 1, DEFAULT_QUEUE_ALERT_THRESHOLDS, deps());
    expect(ok).not.toBeNull();

    const bad = await reportQueueHealth(1, 1, DEFAULT_QUEUE_ALERT_THRESHOLDS, {
      ...deps(),
      countByStatus: vi.fn().mockRejectedValue(new Error('db down')),
    });
    expect(bad).toBeNull();
  });
});
