import { ProcessingStatus } from '@prisma/client';
import { env, type Env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import {
  findQueueTerminalsAwaitingReport,
  type QueueTerminalAwaitingReport,
} from '../repositories/leadProcessing.repository.js';
import { enqueuePreDialFinalStatus } from './guidedBoostStatus.service.js';
import type { GuidedBoostFinalStatus } from '../integrations/guidedBoost/callerStatus.schemas.js';

/**
 * Backfill sweep (Gap 1): enqueues the terminal Guided Boost final status for QUEUE
 * pre-dial dead ends whose one-shot report write never landed.
 *
 * On a pre-dial dead end the ingestion/dispatch path transitions the lead to a terminal
 * local state (SKIPPED for an invalid phone, FAILED for a provider refusal) and then —
 * as a SEPARATE best-effort write — enqueues the GB final status. If that enqueue write
 * fails (a transient DB error), the lead is left terminal with `statusReportStatus = null`
 * and Guided Boost never hears a final status: it keeps re-offering the lead until its
 * deadline, and the re-offer is a duplicate no-op that never re-reports. This sweep closes
 * that hole by finding such rows (once stale, so an in-flight enqueue is never pre-empted)
 * and enqueuing the DETERMINISTIC status for each. The existing finalization sweep then
 * delivers the now-`pending` report, so this runs BEFORE finalization in the cycle.
 *
 * It never initiates a call, never moves a lead's processing state, and never re-derives
 * an outcome from a call record — it only maps a terminal pre-dial state whose GB status is
 * unambiguous (see {@link mapTerminalToReport}) and enqueues it idempotently.
 */

/**
 * Maps a terminal QUEUE pre-dial state to the deterministic Guided Boost final status.
 *
 * A QUEUE lead can only reach:
 *   - SKIPPED via an invalid/undialable phone at ingest -> `not_attempted`
 *   - FAILED  via a pre-dial provider refusal           -> `call_failed`
 * (The uncertain path stays CALLING; post-dial terminals finalize via the webhook as
 * COMPLETED. Neither is selected for backfill.) So no call-record re-derivation is needed.
 */
export function mapTerminalToReport(row: QueueTerminalAwaitingReport): {
  status: GuidedBoostFinalStatus;
  reason: string;
} {
  if (row.status === ProcessingStatus.SKIPPED) {
    return {
      status: 'not_attempted',
      reason: row.decisionDetail ?? row.decisionReason ?? 'phone number failed E.164 validation',
    };
  }
  return { status: 'call_failed', reason: 'provider refused before dialling' };
}

export interface TerminalBackfillConfig {
  /** Only backfill rows older than this (so an in-flight enqueue is never pre-empted). */
  staleMs: number;
  maxPerCycle: number;
  batchSize: number;
}

export interface TerminalBackfillSummary {
  considered: number;
  /** New terminal reports enqueued (now `pending`, delivered by the finalization sweep). */
  enqueued: number;
  /** Rows that already had a report by the time we got to them (idempotent no-op). */
  skipped: number;
  errors: number;
}

export interface TerminalBackfillDeps {
  findDue?: (olderThan: Date, limit: number) => Promise<QueueTerminalAwaitingReport[]>;
  enqueue?: (leadId: string, status: GuidedBoostFinalStatus, reason: string) => Promise<boolean>;
  now?: () => number;
}

export class TerminalReportBackfillSweeper {
  private readonly config: TerminalBackfillConfig;
  private readonly findDue: NonNullable<TerminalBackfillDeps['findDue']>;
  private readonly enqueue: NonNullable<TerminalBackfillDeps['enqueue']>;
  private readonly now: () => number;

  constructor(config: TerminalBackfillConfig, deps: TerminalBackfillDeps = {}) {
    this.config = config;
    this.findDue = deps.findDue ?? findQueueTerminalsAwaitingReport;
    this.enqueue =
      deps.enqueue ?? ((leadId, status, reason) => enqueuePreDialFinalStatus(leadId, status, reason));
    this.now = deps.now ?? (() => Date.now());
  }

  async runSweep(): Promise<TerminalBackfillSummary> {
    const summary: TerminalBackfillSummary = {
      considered: 0,
      enqueued: 0,
      skipped: 0,
      errors: 0,
    };

    const olderThan = new Date(this.now() - this.config.staleMs);
    const due = await this.findDue(olderThan, this.config.batchSize);
    summary.considered = due.length;

    let processed = 0;
    for (const row of due) {
      if (processed >= this.config.maxPerCycle) break;
      processed += 1;

      try {
        const { status, reason } = mapTerminalToReport(row);
        const armed = await this.enqueue(row.leadId, status, reason);
        if (armed) {
          summary.enqueued += 1;
        } else {
          // Lost a race to another writer, or a report appeared since the read.
          summary.skipped += 1;
        }
      } catch (error) {
        summary.errors += 1;
        logger.warn(
          { leadId: row.leadId, err: error instanceof Error ? error.name : 'unknown' },
          'terminal-report backfill: enqueue raised unexpectedly; will retry next sweep',
        );
      }
    }

    logger.info(summary, 'QUEUE terminal-report backfill sweep complete');
    return summary;
  }
}

/**
 * Builds the terminal-report backfill sweeper, or null when status reconciliation is
 * disabled. Gated by the same `CALLER_STATUS_RECONCILE_ENABLED` flag as the failed-resend
 * sweep: both are safety nets for the final-status reporting flow.
 */
export function buildTerminalReportBackfillSweeper(
  config: Env = env,
): TerminalReportBackfillSweeper | null {
  if (!config.CALLER_STATUS_RECONCILE_ENABLED) return null;
  return new TerminalReportBackfillSweeper({
    staleMs: config.CALLER_STATUS_RETRY_BACKOFF_MS,
    maxPerCycle: config.LEAD_RECONCILE_MAX_PER_CYCLE,
    batchSize: config.LEAD_RECONCILE_BATCH_SIZE,
  });
}
