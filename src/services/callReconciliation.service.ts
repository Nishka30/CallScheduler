import { ProcessingStatus } from '@prisma/client';
import { env, type Env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { LeadApiClient } from '../integrations/leadApi/client.js';
import {
  findStuckCalling,
  findStuckProcessing,
  findEligibleNotCalled,
  reconcileStuckCalling,
  requeueStuckProcessing,
  findByLeadId,
  type ReconcileLead,
} from '../repositories/leadProcessing.repository.js';
import {
  countOrphanedCallRecords,
  findOrphanedCallRecords,
  cancelOrphanedCallAttempt,
  type OrphanedCallRecord,
} from '../repositories/callRecord.repository.js';
import { initiateCallForLead, type OrchestratorResult } from './callOrchestrator.service.js';
import { enqueueReviewNote } from './reviewNoteDelivery.service.js';

/**
 * Processing states in which a lead could still be dialled — automatically (poll /
 * ELIGIBLE backstop / retry sweep) or because a call is in flight. The orphan reaper
 * NEVER resolves an orphan while its lead is in one of these, so freeing the slot can
 * never enable an automatic second dial; only a resolved lead (NEEDS_REVIEW / terminal)
 * is reapable, and dialling such a lead is a deliberate operator action.
 */
const ACTIVE_CALLING_STATUSES: ReadonlySet<ProcessingStatus> = new Set([
  ProcessingStatus.PENDING,
  ProcessingStatus.ELIGIBLE,
  ProcessingStatus.PROCESSING,
  ProcessingStatus.CALLING,
  ProcessingStatus.RETRY_PENDING,
]);

/**
 * Reconciliation sweep that recovers leads stranded in an in-progress state by a
 * missing webhook, a crash, or a transient failure — so no lead silently disappears.
 *
 * Three independent, error-contained phases:
 *   1. **Stuck CALLING** (terminal webhook missed): CALLING -> NEEDS_REVIEW
 *      (`call_unreconciled`) + CRM note. SAFE FALLBACK — the call may have connected,
 *      so it is NEVER auto-redialled and NEVER marked completed. (Retell has no read
 *      endpoint wired, so we cannot query the real state; this surfaces it for review.)
 *   2. **Stuck PROCESSING** (crashed after claim, before it dialled — no call placed):
 *      PROCESSING -> ELIGIBLE, un-counting the dial-less claim.
 *   3. **ELIGIBLE backstop** (left ELIGIBLE but not called — a transient
 *      `lead_unavailable`, or a crash mid-retry): re-hand to the orchestrator, which
 *      re-applies EVERY gate (hold, CRM, phone, claim). Skipped entirely when calling
 *      is disabled, so it can never strand a lead in ELIGIBLE with no dialler.
 *
 * Every transition is a version-guarded CAS (safe under concurrent workers and
 * duplicate execution); duplicate calls are prevented by the orchestrator's claim and
 * the active-attempt unique guard.
 */

export interface CallReconcileConfig {
  callingEnabled: boolean;
  stuckCallingMs: number;
  stuckProcessingMs: number;
  eligibleBackstopMs: number;
  maxPerCycle: number;
  batchSize: number;
  /**
   * Whether Phase 3 (the ELIGIBLE backstop) may run. Defaults to true (the POLL
   * deployment). The QUEUE deployment sets this false: there, `initiateCallForLead`
   * would wrongly apply the poll-only `crm_route`/ownership gate and would never
   * report the outcome back to Guided Boost, and GB re-offering + the in-poll
   * crash-before-dispatch recovery already own ELIGIBLE re-dispatch. Phases 1 and 2
   * (stuck CALLING -> NEEDS_REVIEW, stuck PROCESSING -> ELIGIBLE) remain safe and run.
   */
  eligibleBackstopEnabled?: boolean;
  /**
   * When true, Phase 4 CANCELS orphaned call attempts (default off). Counting orphans is
   * always on regardless. Reaping only ever touches an orphan whose lead is not in an
   * active calling state, so it can never enable an automatic dial.
   */
  orphanReapEnabled?: boolean;
}

export interface CallReconcileSummary {
  stuckCalling: number;
  reconciledCalling: number;
  stuckProcessing: number;
  requeuedProcessing: number;
  eligibleBackstop: number;
  /** Orphaned active CallRecords observed (no provider id, past the stuck timeout). Always counted. */
  orphanedCallRecords: number;
  /** Orphaned attempts resolved to CANCELED this cycle (0 when reaping is off). */
  reapedOrphans: number;
  /** Orchestrator hand-offs that returned without throwing. NOT a count of dials. */
  backstopAttempted: number;
  /** Per-lead orchestrator outcome of each hand-off (e.g. call_initiated,
   *  rejected_eligibility, rejected_hold_expired, lead_unavailable, duplicate_attempt,
   *  claim_failed, provider_failed). Makes clear how many were actually called. */
  backstopOutcomes: Record<string, number>;
  races: number;
  errors: number;
}

export interface CallReconcileDeps {
  findStuckCalling?: (olderThan: Date, limit: number) => Promise<ReconcileLead[]>;
  findStuckProcessing?: (olderThan: Date, limit: number) => Promise<ReconcileLead[]>;
  findEligibleNotCalled?: (olderThan: Date, limit: number) => Promise<ReconcileLead[]>;
  reconcileStuckCalling?: (id: string, version: number, now: Date) => Promise<boolean>;
  requeueStuckProcessing?: (id: string, version: number, now: Date) => Promise<boolean>;
  callInitiator?: (leadId: string) => Promise<OrchestratorResult>;
  enqueueReviewNote?: (leadId: string, reason: string, detail?: string) => Promise<unknown>;
  countOrphanedCallRecords?: (olderThan: Date) => Promise<number>;
  findOrphanedCallRecords?: (olderThan: Date, limit: number) => Promise<OrphanedCallRecord[]>;
  cancelOrphanedCallAttempt?: (id: string, now: Date) => Promise<boolean>;
  findLeadStatus?: (leadId: string) => Promise<{ status: ProcessingStatus } | null>;
  now?: () => number;
}

export class CallReconciliationSweeper {
  private readonly config: CallReconcileConfig;
  private readonly findStuckCalling: NonNullable<CallReconcileDeps['findStuckCalling']>;
  private readonly findStuckProcessing: NonNullable<CallReconcileDeps['findStuckProcessing']>;
  private readonly findEligibleNotCalled: NonNullable<CallReconcileDeps['findEligibleNotCalled']>;
  private readonly reconcileStuckCalling: NonNullable<CallReconcileDeps['reconcileStuckCalling']>;
  private readonly requeueStuckProcessing: NonNullable<CallReconcileDeps['requeueStuckProcessing']>;
  private readonly callInitiator: NonNullable<CallReconcileDeps['callInitiator']>;
  private readonly enqueueReviewNote: NonNullable<CallReconcileDeps['enqueueReviewNote']>;
  private readonly countOrphanedCallRecords: NonNullable<CallReconcileDeps['countOrphanedCallRecords']>;
  private readonly findOrphanedCallRecords: NonNullable<CallReconcileDeps['findOrphanedCallRecords']>;
  private readonly cancelOrphanedCallAttempt: NonNullable<CallReconcileDeps['cancelOrphanedCallAttempt']>;
  private readonly findLeadStatus: NonNullable<CallReconcileDeps['findLeadStatus']>;
  private readonly now: () => number;

  constructor(config: CallReconcileConfig, deps: CallReconcileDeps = {}) {
    this.config = config;
    this.findStuckCalling = deps.findStuckCalling ?? findStuckCalling;
    this.findStuckProcessing = deps.findStuckProcessing ?? findStuckProcessing;
    this.findEligibleNotCalled = deps.findEligibleNotCalled ?? findEligibleNotCalled;
    this.reconcileStuckCalling = deps.reconcileStuckCalling ?? reconcileStuckCalling;
    this.requeueStuckProcessing = deps.requeueStuckProcessing ?? requeueStuckProcessing;
    this.callInitiator = deps.callInitiator ?? ((leadId) => initiateCallForLead(leadId));
    this.enqueueReviewNote =
      deps.enqueueReviewNote ??
      ((leadId, reason, detail) => enqueueReviewNote(leadId, reason, detail));
    this.countOrphanedCallRecords = deps.countOrphanedCallRecords ?? countOrphanedCallRecords;
    this.findOrphanedCallRecords = deps.findOrphanedCallRecords ?? findOrphanedCallRecords;
    this.cancelOrphanedCallAttempt = deps.cancelOrphanedCallAttempt ?? cancelOrphanedCallAttempt;
    this.findLeadStatus = deps.findLeadStatus ?? ((leadId) => findByLeadId(leadId));
    this.now = deps.now ?? (() => Date.now());
  }

  async runSweep(): Promise<CallReconcileSummary> {
    const summary: CallReconcileSummary = {
      stuckCalling: 0,
      reconciledCalling: 0,
      stuckProcessing: 0,
      requeuedProcessing: 0,
      eligibleBackstop: 0,
      orphanedCallRecords: 0,
      reapedOrphans: 0,
      backstopAttempted: 0,
      backstopOutcomes: {},
      races: 0,
      errors: 0,
    };
    const nowMs = this.now();

    // Phase 1: stuck CALLING -> NEEDS_REVIEW/call_unreconciled + CRM note.
    try {
      const stuck = await this.findStuckCalling(
        new Date(nowMs - this.config.stuckCallingMs),
        this.config.batchSize,
      );
      summary.stuckCalling = stuck.length;
      for (const row of stuck.slice(0, this.config.maxPerCycle)) {
        const ok = await this.reconcileStuckCalling(row.id, row.version, new Date(nowMs));
        if (!ok) {
          summary.races += 1;
          continue;
        }
        summary.reconciledCalling += 1;
        try {
          await this.enqueueReviewNote(
            row.leadId,
            'call_unreconciled',
            'call stuck in CALLING past the reconciliation timeout; no terminal webhook received',
          );
        } catch (error) {
          logger.warn(
            { leadId: row.leadId, err: error instanceof Error ? error.name : 'unknown' },
            'call reconciliation: review-note enqueue raised unexpectedly; decision retained',
          );
        }
      }
    } catch (error) {
      summary.errors += 1;
      logger.error(
        { err: error instanceof Error ? error.name : 'unknown' },
        'call reconciliation: stuck-CALLING phase failed (other phases continue)',
      );
    }

    // Phase 2: stuck PROCESSING -> ELIGIBLE (no dial was placed in PROCESSING).
    try {
      const stuck = await this.findStuckProcessing(
        new Date(nowMs - this.config.stuckProcessingMs),
        this.config.batchSize,
      );
      summary.stuckProcessing = stuck.length;
      for (const row of stuck.slice(0, this.config.maxPerCycle)) {
        const ok = await this.requeueStuckProcessing(row.id, row.version, new Date(nowMs));
        if (ok) summary.requeuedProcessing += 1;
        else summary.races += 1;
      }
    } catch (error) {
      summary.errors += 1;
      logger.error(
        { err: error instanceof Error ? error.name : 'unknown' },
        'call reconciliation: stuck-PROCESSING phase failed (other phases continue)',
      );
    }

    // Phase 3: ELIGIBLE backstop -> orchestrator. Only when calling is enabled (so we
    // never move work toward a dialler that will refuse and strand it) AND the backstop
    // is enabled (off in the QUEUE deployment, where GB re-offering + in-poll recovery
    // own ELIGIBLE re-dispatch and `initiateCallForLead` would be the wrong path).
    if (this.config.callingEnabled && this.config.eligibleBackstopEnabled !== false) {
      try {
        const eligible = await this.findEligibleNotCalled(
          new Date(nowMs - this.config.eligibleBackstopMs),
          this.config.batchSize,
        );
        summary.eligibleBackstop = eligible.length;
        for (const row of eligible.slice(0, this.config.maxPerCycle)) {
          try {
            // `backstopAttempted` counts hand-offs to the orchestrator, NOT dials.
            // The real per-lead result is captured below (and in the lead's
            // lifecycle events), so a run that re-hands many legacy/expired leads
            // is never mistaken for a run that placed that many calls.
            const result = await this.callInitiator(row.leadId);
            summary.backstopAttempted += 1;
            const outcome = result.outcome ?? 'unknown';
            summary.backstopOutcomes[outcome] = (summary.backstopOutcomes[outcome] ?? 0) + 1;
            logger.info(
              { leadId: row.leadId, outcome },
              'call reconciliation: backstop hand-off outcome',
            );
          } catch (error) {
            summary.errors += 1;
            logger.warn(
              { leadId: row.leadId, err: error instanceof Error ? error.name : 'unknown' },
              'call reconciliation: backstop call attempt raised; will retry next sweep',
            );
          }
        }
      } catch (error) {
        summary.errors += 1;
        logger.error(
          { err: error instanceof Error ? error.name : 'unknown' },
          'call reconciliation: ELIGIBLE-backstop phase failed (other phases continue)',
        );
      }
    }

    // Phase 4: orphaned CallRecord observability (+ optional safe reaping). An orphan is a
    // non-terminal attempt with NO provider call id — left by a crash between the provider
    // accepting the dial and `attachProviderCallId` persisting. It can never match a webhook,
    // yet the partial unique index counts it as active, so it holds the lead's active-attempt
    // slot forever and silently blocks any future dial for that lead. Counting is always on so
    // the leak is never silent; resolving it is behind `orphanReapEnabled` and only ever
    // touches an orphan whose lead is NOT in an active calling state, so it can never enable
    // an automatic second dial. Error-contained like every other phase.
    try {
      const orphanOlderThan = new Date(nowMs - this.config.stuckCallingMs);
      summary.orphanedCallRecords = await this.countOrphanedCallRecords(orphanOlderThan);
      if (summary.orphanedCallRecords > 0) {
        logger.warn(
          {
            orphanedCallRecords: summary.orphanedCallRecords,
            reapEnabled: this.config.orphanReapEnabled === true,
          },
          'call reconciliation: orphaned active call records detected (no provider id; crash-window leak)',
        );
      }
      if (this.config.orphanReapEnabled === true && summary.orphanedCallRecords > 0) {
        const orphans = await this.findOrphanedCallRecords(orphanOlderThan, this.config.batchSize);
        for (const orphan of orphans.slice(0, this.config.maxPerCycle)) {
          const lead = await this.findLeadStatus(orphan.leadId);
          // Only resolve when the lead is NOT in an active calling state. Then no sweep or
          // poll will auto-dial it, so freeing the slot cannot cause a second call; a later
          // dial would be a deliberate operator decision on an already-reviewed lead.
          if (lead && ACTIVE_CALLING_STATUSES.has(lead.status)) continue;
          const reaped = await this.cancelOrphanedCallAttempt(orphan.id, new Date(nowMs));
          if (reaped) summary.reapedOrphans += 1;
          else summary.races += 1;
        }
      }
    } catch (error) {
      summary.errors += 1;
      logger.error(
        { err: error instanceof Error ? error.name : 'unknown' },
        'call reconciliation: orphan-reaper phase failed (other phases already ran)',
      );
    }

    logger.info(summary, 'call reconciliation sweep complete');
    return summary;
  }
}

/** Builds the call-reconciliation sweeper from config, or null when disabled. */
export function buildCallReconciliationSweeper(
  config: Env = env,
): CallReconciliationSweeper | null {
  if (!config.LEAD_RECONCILE_ENABLED) return null;
  const client = new LeadApiClient({}, config);
  return new CallReconciliationSweeper(
    {
      callingEnabled: config.RETELL_CALLING_ENABLED,
      stuckCallingMs: config.LEAD_STUCK_CALLING_MS,
      stuckProcessingMs: config.LEAD_STUCK_PROCESSING_MS,
      eligibleBackstopMs: config.LEAD_ELIGIBLE_BACKSTOP_MS,
      maxPerCycle: config.LEAD_RECONCILE_MAX_PER_CYCLE,
      batchSize: config.LEAD_RECONCILE_BATCH_SIZE,
      orphanReapEnabled: config.LEAD_ORPHAN_REAP_ENABLED,
    },
    { callInitiator: (leadId) => initiateCallForLead(leadId, { config, leadApiClient: client }) },
  );
}

/**
 * Builds the QUEUE-mode call-reconciliation sweeper, or null when disabled.
 *
 * Runs ONLY the two crash-safe recovery phases for queue leads:
 *   - Phase 1 (stuck CALLING -> NEEDS_REVIEW): a queue call whose terminal webhook
 *     never arrived has an UNCERTAIN outcome, so it is surfaced for review and NEVER
 *     auto-redialled. Guided Boost owns the eventual timeout of the offer.
 *   - Phase 2 (stuck PROCESSING -> ELIGIBLE): a lead the process claimed but crashed
 *     before dialling (no call was placed) is requeued, then re-dispatched by the
 *     in-poll crash-before-dispatch recovery on the next Guided Boost offer.
 *
 * Phase 3 (the ELIGIBLE backstop) is DISABLED: `initiateCallForLead` is the poll
 * path and would mis-gate a queue lead and skip Guided Boost status reporting.
 * No `callInitiator` is wired, so the backstop could never dial even if it ran.
 */
export function buildQueueCallReconciliationSweeper(
  config: Env = env,
): CallReconciliationSweeper | null {
  if (!config.LEAD_RECONCILE_ENABLED) return null;
  return new CallReconciliationSweeper({
    callingEnabled: config.RETELL_CALLING_ENABLED,
    stuckCallingMs: config.LEAD_STUCK_CALLING_MS,
    stuckProcessingMs: config.LEAD_STUCK_PROCESSING_MS,
    eligibleBackstopMs: config.LEAD_ELIGIBLE_BACKSTOP_MS,
    maxPerCycle: config.LEAD_RECONCILE_MAX_PER_CYCLE,
    batchSize: config.LEAD_RECONCILE_BATCH_SIZE,
    eligibleBackstopEnabled: false,
    orphanReapEnabled: config.LEAD_ORPHAN_REAP_ENABLED,
  });
}
