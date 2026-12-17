import { ProcessingStatus } from '@prisma/client';
import { logger } from '../lib/logger.js';
import {
  countQueueByStatus,
  countQueueStatusReports,
  countStuckCalling,
  countQueueTerminalsAwaitingReport,
} from '../repositories/leadProcessing.repository.js';

/**
 * Queue health observability (Phase 10): a privacy-safe, point-in-time snapshot of the
 * outbound queue plus threshold-based alert conditions.
 *
 * Everything here is COUNTS only — never a phone number, name, transcript or any lead
 * field — so it is safe to log and scrape. The snapshot answers "is the queue healthy
 * right now": how big the undialled backlog is, how many calls are in flight or look
 * stuck, and how much final-status reporting is pending or failing. The alert evaluation
 * turns those into structured, actionable signals operators can route.
 */

export interface QueueHealthSnapshot {
  timestamp: string;
  /** Undialled QUEUE offers waiting to be dispatched (ELIGIBLE). */
  eligibleBacklog: number;
  /** QUEUE calls currently in flight (CALLING). */
  inFlight: number;
  /** CALLING leads with no terminal webhook past the stuck threshold (likely lost). */
  stuckCalling: number;
  /** QUEUE final-status reports armed but not yet delivered. */
  reportsPending: number;
  /** QUEUE final-status reports that failed delivery and await re-send. */
  reportsFailed: number;
  /** QUEUE terminal rows whose final-status report was never enqueued (backfill backlog). */
  terminalsAwaitingReport: number;
}

export type QueueAlertLevel = 'warning' | 'critical';

export interface QueueAlert {
  /** Stable machine-readable code, e.g. `eligible_backlog_high`. */
  code: string;
  level: QueueAlertLevel;
  /** The observed value that tripped the alert. */
  value: number;
  /** The threshold it crossed. */
  threshold: number;
  /** Short, non-PII human description. */
  message: string;
}

export interface QueueAlertThresholds {
  /** Warn when the undialled ELIGIBLE backlog reaches this. */
  eligibleBacklog: number;
  /** Warn when this many CALLING leads look stuck. */
  stuckCalling: number;
  /** Warn when this many final-status reports are stuck in `failed`. */
  reportsFailed: number;
  /** Warn when this many terminal rows still have no report enqueued. */
  terminalsAwaitingReport: number;
}

/** Sensible default alert thresholds. Tunable by passing explicit thresholds. */
export const DEFAULT_QUEUE_ALERT_THRESHOLDS: QueueAlertThresholds = {
  eligibleBacklog: 50,
  stuckCalling: 1,
  reportsFailed: 10,
  terminalsAwaitingReport: 5,
};

export interface QueueObservabilityDeps {
  countByStatus?: () => Promise<Record<string, number>>;
  countStatusReports?: () => Promise<{ pending: number; failed: number }>;
  countStuck?: (olderThan: Date) => Promise<number>;
  countTerminalsAwaiting?: (olderThan: Date) => Promise<number>;
  now?: () => Date;
}

/**
 * Builds the queue health snapshot. `stuckCallingMs` and `terminalStaleMs` define how old
 * a CALLING lead / an unreported terminal must be before it counts (so freshly in-flight
 * work is never flagged).
 */
export async function buildQueueHealthSnapshot(
  stuckCallingMs: number,
  terminalStaleMs: number,
  deps: QueueObservabilityDeps = {},
): Promise<QueueHealthSnapshot> {
  const now = deps.now ?? (() => new Date());
  const nowDate = now();
  const byStatus = await (deps.countByStatus ?? countQueueByStatus)();
  const reports = await (deps.countStatusReports ?? countQueueStatusReports)();
  const stuckCalling = await (deps.countStuck ?? countStuckCalling)(
    new Date(nowDate.getTime() - stuckCallingMs),
  );
  const terminalsAwaitingReport = await (deps.countTerminalsAwaiting ?? countQueueTerminalsAwaitingReport)(
    new Date(nowDate.getTime() - terminalStaleMs),
  );

  return {
    timestamp: nowDate.toISOString(),
    eligibleBacklog: byStatus[ProcessingStatus.ELIGIBLE] ?? 0,
    inFlight: byStatus[ProcessingStatus.CALLING] ?? 0,
    stuckCalling,
    reportsPending: reports.pending,
    reportsFailed: reports.failed,
    terminalsAwaitingReport,
  };
}

/** Evaluates alert conditions against the snapshot. Returns an empty array when healthy. */
export function evaluateQueueAlerts(
  snapshot: QueueHealthSnapshot,
  thresholds: QueueAlertThresholds = DEFAULT_QUEUE_ALERT_THRESHOLDS,
): QueueAlert[] {
  const alerts: QueueAlert[] = [];
  const check = (
    value: number,
    threshold: number,
    level: QueueAlertLevel,
    code: string,
    message: string,
  ): void => {
    if (value >= threshold) alerts.push({ code, level, value, threshold, message });
  };

  check(
    snapshot.eligibleBacklog,
    thresholds.eligibleBacklog,
    'warning',
    'eligible_backlog_high',
    'Undialled queue backlog is growing; dials may not be keeping up with offers.',
  );
  check(
    snapshot.stuckCalling,
    thresholds.stuckCalling,
    'critical',
    'stuck_calling',
    'Calls are stuck in CALLING with no terminal webhook; outcomes may be unreconciled.',
  );
  check(
    snapshot.reportsFailed,
    thresholds.reportsFailed,
    'warning',
    'status_reports_failing',
    'Final-status delivery to Guided Boost is failing repeatedly.',
  );
  check(
    snapshot.terminalsAwaitingReport,
    thresholds.terminalsAwaitingReport,
    'warning',
    'terminals_unreported',
    'Terminal offers have no final status enqueued; the backfill sweep may be disabled or behind.',
  );
  return alerts;
}

/**
 * Computes the snapshot and logs it as a structured metric, plus any alerts at warn level.
 * Safe to call on every worker cycle (counts only). Never throws out — a failure is logged
 * and swallowed so it can never disrupt the poll/sweep cycle.
 */
export async function reportQueueHealth(
  stuckCallingMs: number,
  terminalStaleMs: number,
  thresholds: QueueAlertThresholds = DEFAULT_QUEUE_ALERT_THRESHOLDS,
  deps: QueueObservabilityDeps = {},
): Promise<QueueHealthSnapshot | null> {
  try {
    const snapshot = await buildQueueHealthSnapshot(stuckCallingMs, terminalStaleMs, deps);
    logger.info({ queueHealth: snapshot }, 'queue health snapshot');
    for (const alert of evaluateQueueAlerts(snapshot, thresholds)) {
      logger.warn({ alert }, `queue alert: ${alert.code}`);
    }
    return snapshot;
  } catch (error) {
    logger.warn(
      { err: error instanceof Error ? error.name : 'unknown' },
      'queue health snapshot failed; skipping this cycle',
    );
    return null;
  }
}
