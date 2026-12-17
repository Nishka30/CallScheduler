import { randomUUID } from 'node:crypto';
import { ProcessingStatus } from '@prisma/client';
import { env, requireRetellCallingEnabled, type Env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { LeadSource, isQueueSource } from '../lib/leadSource.js';
import { CallerQueueClient } from '../integrations/guidedBoost/callerQueue.client.js';
import type { QueueLead } from '../integrations/guidedBoost/callerQueue.schemas.js';
import type { LeadDetail } from '../integrations/leadApi/schemas.js';
import { RetellClient } from '../integrations/retell/client.js';
import { readPhoneVerdict } from './leadEligibility.service.js';
import {
  buildLeadCallContext,
  type LeadCallContext,
} from './leadContext.service.js';
import { placeCall, type OrchestratorResult } from './callOrchestrator.service.js';
import {
  claimEligibleLead,
  failRateLimitExhausted,
  findByLeadId,
  ingestQueueLeadProcessing,
  markCalling,
} from '../repositories/leadProcessing.repository.js';
import { recordCallAttempt } from '../repositories/callRecord.repository.js';
import { recordLifecycle, LifecycleEvent, LifecycleStatus } from './leadLifecycle.service.js';
import { enqueuePreDialFinalStatus } from './guidedBoostStatus.service.js';
import { mapWithConcurrency } from '../lib/concurrency.js';

/**
 * Guided Boost queue ingestion (Step 3).
 *
 * Consumes `GET /api/caller/queue` and safely turns an offered item into an
 * internal QUEUE-sourced `LeadProcessing` candidate. It reuses the existing
 * technical-safety primitives and deliberately STOPS at the "prepared for the
 * call path" boundary — it does NOT dial (see `prepareBoundaryNote`).
 *
 * Business eligibility is NOT re-checked here: Guided Boost has already decided a
 * queued lead is business-eligible, so the poll-only `crm_route` / ownership gate
 * is intentionally not applied. Technical safety IS retained: the master calling
 * switch, a validated E.164 phone, and idempotent duplicate protection keyed on the
 * unique `leadId`.
 */

export type QueueIngestOutcome =
  /** Master calling switch is off — nothing ingested, nothing prepared. */
  | 'calling_disabled'
  /** Already seen this lead (any existing processing row) — no second candidate. */
  | 'duplicate'
  /** Phone failed the existing E.164 verdict — recorded SKIPPED, never dialled. */
  | 'rejected_phone'
  /** A rate-limited offer still within its Retry-After cooldown — not re-dialled yet. */
  | 'cooling_down'
  /** A rate-limited offer that exhausted its retry cap — finalised FAILED, report call_failed. */
  | 'rate_limit_exhausted'
  /** Passed technical safety; ingested ELIGIBLE and ready for the call path. */
  | 'prepared';

export interface QueueIngestResult {
  outcome: QueueIngestOutcome;
  leadId: string;
  reason?: string;
  /** Present on 'prepared': the internal representation for the future call path. */
  queueLead?: QueueLead;
  /** Present on 'prepared': the validated E.164 destination to dial. */
  phoneE164?: string;
  /** Present on 'prepared': whether this call created a fresh processing row. */
  created?: boolean;
}

export interface CallerQueueDeps {
  config?: Env;
  queueClient?: CallerQueueClient;
  retellClient?: RetellClient;
  workerId?: string;
  now?: () => Date;
}

/**
 * Builds the Travel Call Agent call context for a QUEUE lead by REUSING the
 * existing `buildLeadCallContext` — the single source of truth for answer IDs and
 * dynamic-variable mapping — rather than a second context system.
 *
 * It synthesizes the minimal `LeadDetail` the builder reads from the confirmed
 * queue payload (no `getLead`/`getPerson` network reads):
 *   - name  → current.name       → customer_name
 *   - brand → current.brand      → brand_name
 *   - page_slug → current.page_slug → enquired_destination (dynamic, never Nepal)
 *   - time_zone → current.time_zone → customer_timezone*
 *   - answers → the existing answer-ID mapping (preferred_trek, travel_timing, …)
 *   - phone → a minimal valid verdict so the builder resolves the dialable number
 *
 * `summary` is intentionally NOT mapped: the existing context builder does not
 * consume a summary field. Absent fields are simply omitted — nothing invented.
 */
export function buildQueueCallContext(queueLead: QueueLead): LeadCallContext {
  const current: Record<string, unknown> = {};
  if (queueLead.name) current['name'] = queueLead.name;
  if (queueLead.brand) current['brand'] = queueLead.brand;
  if (queueLead.pageSlug) current['page_slug'] = queueLead.pageSlug;
  if (queueLead.timeZone) current['time_zone'] = queueLead.timeZone;

  const detail: LeadDetail = {
    current,
    captured: {},
    answers: queueLead.answers,
    // The builder runs the offered number through `readPhoneVerdict`; a minimal
    // valid verdict reuses that exact path (the number was already validated at
    // ingest and is re-validated by the Retell client before dialling).
    phone: { phone_e164: queueLead.phone, valid: true },
  };

  return buildLeadCallContext(queueLead.leadId, detail);
}

/**
 * STEP 3 BOUNDARY — why ingestion stops before `placeCall`.
 *
 * `placeCall` dials and leaves the lead CALLING, awaiting a terminal Retell
 * webhook. For a QUEUE lead that webhook would run the EXISTING webhook path,
 * which (a) does not report the outcome back to Guided Boost (Step 4) and (b)
 * could schedule a forbidden no-answer RETRY_PENDING (Step 5). Leaving a queue
 * lead ELIGIBLE and enabling the reconciliation ELIGIBLE-backstop would also
 * re-hand it to `initiateCallForLead`, which applies the poll-only `crm_route`
 * gate (Step 5 exclusion). So executing a queue call is unsafe until Steps 4–5.
 * Step 3 therefore ingests + prepares only, and reports the dependency.
 */
export const prepareBoundaryNote =
  'queue lead prepared; dialling deferred to Step 4 (status reporting) + Step 5 (webhook/backstop)';

/**
 * Idempotently ingests one offered queue lead and prepares it for the call path.
 *
 * Does NOT dial. Returns a typed outcome describing where the lead landed.
 */
export async function ingestQueueLead(
  queueLead: QueueLead,
  deps: CallerQueueDeps = {},
): Promise<QueueIngestResult> {
  const config = deps.config ?? env;
  const now = deps.now ?? (() => new Date());
  const leadId = queueLead.leadId;

  // 1. Technical safety: master calling switch. While off, do nothing.
  try {
    requireRetellCallingEnabled(config);
  } catch {
    logger.info({ leadId }, 'caller queue: calling disabled; queue lead not ingested');
    return { outcome: 'calling_disabled', leadId };
  }

  // 2. Idempotent duplicate protection — one LeadProcessing row per leadId.
  //
  //    Any existing row means this lead is already in the workflow, so a repeated
  //    Guided Boost offer must NOT start a second candidate/call. This is a
  //    deliberate, per-state decision grounded in the existing state machine, not
  //    a blanket "a row exists so discard":
  //
  //      - QUEUE active (PROCESSING/CALLING) or pending (ELIGIBLE prepared /
  //        RETRY_PENDING): an attempt is in flight or imminent — a second attempt
  //        would break the one-call guarantee. Skip.
  //      - QUEUE terminal (COMPLETED/FAILED/SKIPPED): our single queue attempt is
  //        already done. David's contract keeps the lead on the queue only until a
  //        FINAL STATUS is reported (Step 4) or the deadline passes, so a repeat
  //        offer here is just "we haven't reported yet" — never a reason to dial
  //        again. Skip. (Reporting the final status, which makes GB stop offering,
  //        is Step 4.)
  //      - POLL active (PROCESSING/CALLING) or pending/retry (PENDING/ELIGIBLE/
  //        NEEDS_REVIEW/RETRY_PENDING): a poll call is in flight, imminent, or
  //        retry-scheduled. MUST block to preserve the one-call guarantee.
  //      - POLL terminal (COMPLETED/FAILED/SKIPPED): the poll path already reached
  //        a terminal decision for this lead. Re-opening it for a QUEUE attempt
  //        would require a terminal -> active transition the state machine
  //        deliberately does not provide (the only re-open paths are NEEDS_REVIEW
  //        -only); synthesising one here would be inventing behaviour. A POLL
  //        COMPLETED lead was also already called, so a queue call would be a
  //        second call to the same person. Skip. (In the queue deployment the poll
  //        worker is disabled, so a pre-existing POLL row is only a cutover-era
  //        artifact — see the Step-3 report.)
  //
  //    In every case the safe, non-inventing outcome is the same: do not create a
  //    new attempt. We never downgrade or re-open the existing row.
  const existing = await findByLeadId(leadId);
  if (existing) {
    // Crash-before-dispatch RECOVERY: a QUEUE row still ELIGIBLE on a LATER offer
    // was prepared but never dialled (the process crashed between ingest and
    // dispatch, or a prior dispatch errored). Guided Boost keeps re-offering an
    // un-finalized lead with its phone, so we can safely re-dispatch it this cycle
    // — no PII is stored at rest; the fresh offer carries the number. The
    // ELIGIBLE->PROCESSING claim in the dial path is a version-CAS, so only ONE
    // dispatch can ever win even if cycles overlap: re-preparing never double-dials.
    // Every other existing state (CALLING/PROCESSING in flight, terminal, POLL,
    // NEEDS_REVIEW) keeps the one-call guarantee and is skipped as a duplicate.
    if (existing.status === ProcessingStatus.ELIGIBLE && isQueueSource(existing.source)) {
      // Rate-limit retry CAP: a QUEUE offer that the provider rate-limited on every
      // attempt up to the cap is finalised FAILED (reported call_failed by the caller)
      // rather than re-dispatched until the deadline. attemptCount grows only via the
      // 429 requeue for a QUEUE lead, so it is the rate-limit retry counter here.
      if (existing.attemptCount >= config.CALLER_RATE_LIMIT_MAX_ATTEMPTS) {
        const failed = await failRateLimitExhausted(leadId, now());
        if (failed) {
          logger.warn(
            { leadId, attemptCount: existing.attemptCount },
            'caller queue: rate-limit retries exhausted; finalised FAILED (will report call_failed)',
          );
          return { outcome: 'rate_limit_exhausted', leadId, reason: 'rate_limit_exhausted' };
        }
        // CAS lost (the row was claimed/finalised elsewhere): do not report; treat as a
        // duplicate no-op so we never mis-report over a real outcome.
        return { outcome: 'duplicate', leadId, reason: 'already_in_workflow' };
      }

      // Rate-limit COOLDOWN: honour the provider's Retry-After — do not re-dial until the
      // persisted cooldown elapses. GB keeps re-offering, so a later poll re-dials once due.
      if (existing.nextRetryAt && existing.nextRetryAt.getTime() > now().getTime()) {
        logger.info(
          { leadId, nextRetryAt: existing.nextRetryAt.toISOString() },
          'caller queue: offer cooling down after a rate-limit; not re-dialling yet',
        );
        return { outcome: 'cooling_down', leadId, reason: 'rate_limit_cooldown' };
      }

      const verdict = readPhoneVerdict({ phone_e164: queueLead.phone, valid: true });
      if (verdict.status === 'valid') {
        logger.info(
          { leadId },
          'caller queue: recovering an undialled ELIGIBLE queue lead for re-dispatch',
        );
        return {
          outcome: 'prepared',
          leadId,
          queueLead,
          phoneE164: verdict.e164,
          created: false,
        };
      }
      // A phone that is no longer dialable falls through to the duplicate no-op;
      // the existing SKIPPED/ELIGIBLE row and its reporting are left untouched.
    }
    logger.info(
      { leadId, status: existing.status, source: existing.source },
      'caller queue: lead already in the workflow; skipping duplicate offer',
    );
    return { outcome: 'duplicate', leadId, reason: 'already_in_workflow' };
  }

  // 3. Technical safety: phone. Reuse the EXISTING E.164 verdict logic (no second
  //    validator) by wrapping the offered number in a minimal verdict. Guided Boost
  //    pre-qualifies business eligibility, but a dialable number is still required.
  const verdict = readPhoneVerdict({ phone_e164: queueLead.phone, valid: true });
  if (verdict.status !== 'valid') {
    await ingestQueueLeadProcessing({
      leadId,
      status: ProcessingStatus.SKIPPED,
      ...(queueLead.offeredAt ? { offeredAt: queueLead.offeredAt } : {}),
      ...(queueLead.callBeforeAt ? { callBeforeAt: queueLead.callBeforeAt } : {}),
      decisionReason: 'phone_not_validated',
      decisionDetail: verdict.status === 'invalid' ? verdict.detail : 'phone verdict unreadable',
      now: now(),
    });
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.LEAD_RECEIVED,
      status: LifecycleStatus.RECEIVED,
      detail: 'Guided Boost queue offer received',
      metadata: { source: LeadSource.QUEUE, isTest: queueLead.isTest },
    });
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.PHONE_CHECKED,
      status: LifecycleStatus.REJECTED,
      reason: 'phone_not_validated',
      detail: 'Queue phone is not a valid E.164 number; not dialled',
    });
    logger.info({ leadId }, 'caller queue: offered lead has an invalid phone; recorded not-attempted');
    return { outcome: 'rejected_phone', leadId, reason: 'phone_not_validated' };
  }

  // 4. Ingest as a callable QUEUE candidate (ELIGIBLE). Idempotent: a concurrent
  //    offer that already created the row yields created=false (treated as duplicate).
  const ingest = await ingestQueueLeadProcessing({
    leadId,
    status: ProcessingStatus.ELIGIBLE,
    ...(queueLead.offeredAt ? { offeredAt: queueLead.offeredAt } : {}),
    ...(queueLead.callBeforeAt ? { callBeforeAt: queueLead.callBeforeAt } : {}),
    now: now(),
  });
  if (!ingest.created) {
    logger.info(
      { leadId, status: ingest.record.status },
      'caller queue: row already existed at ingest; skipping duplicate offer',
    );
    return { outcome: 'duplicate', leadId, reason: 'already_in_workflow' };
  }

  await recordLifecycle({
    leadId,
    event: LifecycleEvent.LEAD_RECEIVED,
    status: LifecycleStatus.RECEIVED,
    detail: 'Guided Boost queue offer received',
    metadata: {
      source: LeadSource.QUEUE,
      isTest: queueLead.isTest,
      callBeforeAt: queueLead.callBeforeAt ? queueLead.callBeforeAt.toISOString() : null,
      offeredAt: queueLead.offeredAt ? queueLead.offeredAt.toISOString() : null,
    },
  });
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.PHONE_CHECKED,
    status: LifecycleStatus.PASSED,
    detail: 'Validated dialable number present',
  });

  logger.info(
    { leadId, callBeforeAt: queueLead.callBeforeAt ? queueLead.callBeforeAt.toISOString() : null },
    `caller queue: ${prepareBoundaryNote}`,
  );
  return {
    outcome: 'prepared',
    leadId,
    queueLead,
    phoneE164: verdict.e164,
    created: ingest.created,
  };
}

/**
 * Dials a PREPARED queue lead through the SHARED `placeCall` primitive.
 *
 * Preconditions are produced by `ingestQueueLead` (outcome 'prepared'): a QUEUE
 * `LeadProcessing` row in ELIGIBLE, a validated E.164 number, and the queue
 * payload for context. This function performs ONLY the same technical-safety
 * bookkeeping the poll orchestrator does between "approved" and "dial" — it runs
 * NO business-eligibility gate (no `crm_route`/ownership check): Guided Boost
 * already qualified the lead. It never calls `initiateCallForLead`, so the
 * poll-only gates can never apply to a queue lead.
 *
 * Steps (all reusing existing machinery):
 *   1. claim ELIGIBLE → PROCESSING (version-CAS; a lost race ⇒ claim_failed, no dial)
 *   2. PROCESSING → CALLING (version-CAS)
 *   3. open the active CallRecord (duplicate-safe; an existing attempt ⇒ no dial)
 *   4. build the call context from the payload
 *   5. placeCall(...) — the client re-checks the master switch + E.164, single-shot
 *
 * `source = QUEUE`, `offeredAt`, and `callBeforeAt` set at ingest are preserved
 * (none of these transitions touch them). Returns the orchestrator's own result
 * type so the outcome vocabulary is shared with the poll path.
 */
export async function dialPreparedQueueLead(
  prepared: { leadId: string; queueLead: QueueLead; phoneE164: string },
  deps: CallerQueueDeps = {},
): Promise<OrchestratorResult> {
  const config = deps.config ?? env;
  const now = deps.now ?? (() => new Date());
  const workerId = deps.workerId ?? `queue-${randomUUID()}`;
  const { leadId, queueLead, phoneE164 } = prepared;

  // 1. Claim the ELIGIBLE queue row (version-CAS). A lost race — another worker or
  //    the (future) backstop already took it — yields null and we do not dial.
  const claimed = await claimEligibleLead(leadId, workerId, now());
  if (!claimed) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_ATTEMPT,
      status: LifecycleStatus.REJECTED,
      reason: 'claim_failed',
      detail: 'Queue lead not ELIGIBLE or already claimed by another worker',
    });
    return { outcome: 'claim_failed', leadId, reason: 'lead not ELIGIBLE or already claimed' };
  }

  // 2. PROCESSING -> CALLING before dialling (version-CAS).
  const calling = await markCalling(claimed.id, claimed.version, now());
  if (!calling) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_ATTEMPT,
      status: LifecycleStatus.REJECTED,
      reason: 'claim_failed',
      detail: 'Could not transition queue lead to CALLING',
    });
    return { outcome: 'claim_failed', leadId, reason: 'could not transition to CALLING' };
  }

  // 3. Open the active attempt record (duplicate-safe). An existing unresolved
  //    attempt means a call is already in flight — never open a second CallRecord.
  const attempt = await recordCallAttempt({ leadId });
  if (!attempt.created) {
    logger.warn({ leadId }, 'caller queue: active attempt already exists; not dialling');
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_ATTEMPT,
      status: LifecycleStatus.REJECTED,
      reason: 'duplicate_attempt',
      detail: 'An unresolved call attempt already exists',
      metadata: { callRecordId: attempt.record.id },
    });
    return { outcome: 'duplicate_attempt', leadId, callRecordId: attempt.record.id };
  }
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.CALL_ATTEMPT,
    status: LifecycleStatus.ATTEMPTED,
    detail: 'Outbound queue call attempt opened',
    metadata: { callRecordId: attempt.record.id, source: LeadSource.QUEUE },
  });

  // 4. Build context from the payload (reuses the existing builder). 5. Dial.
  const context = buildQueueCallContext(queueLead);
  const retellClient = deps.retellClient ?? new RetellClient({}, config);
  return placeCall({
    leadId,
    toNumber: phoneE164,
    context,
    callRecordId: attempt.record.id,
    processingId: calling.id,
    processingVersion: calling.version,
    retellClient,
    config,
    now,
  });
}

export interface CallerQueuePollSummary {
  /** Whether the master switch allowed the cycle to run. */
  enabled: boolean;
  /** Whether at least one lead was offered on this poll. */
  fetched: boolean;
  /** Total offers returned by Guided Boost this cycle (up to 20). */
  received: number;
  /** Offers that passed technical safety and reached the call path. */
  prepared: number;
  /** Offers Retell accepted this cycle (call_initiated). */
  dialed: number;
  /** Offers already seen (existing processing row) — skipped, never block the batch. */
  duplicates: number;
  /** Offers rejected for an invalid phone — reported terminal to Guided Boost. */
  rejectedPhone: number;
  /** Dials the provider rate-limited (429) — requeued ELIGIBLE for retry, NOT reported terminal. */
  rateLimited: number;
  /** Re-offered rate-limited offers still within their Retry-After cooldown — not re-dialled. */
  cooledDown: number;
  /** Rate-limited offers that exhausted the retry cap — finalised FAILED + reported call_failed. */
  rateLimitExhausted: number;
  /** Offers skipped because the master switch flipped mid-cycle. */
  callingDisabled: number;
  /** Terminal pre-dial statuses successfully enqueued to Guided Boost this cycle. */
  terminalReported: number;
  /** Prepared offers whose deadline passed before dispatch — not dialled (GB times them out). */
  expired: number;
  /** The ingestion outcome of the FIRST (oldest) offer — kept for back-compat. */
  outcome?: QueueIngestOutcome;
  /** The call outcome of the FIRST dialled offer — kept for back-compat. */
  callOutcome?: OrchestratorResult['outcome'];
  /** The lead id of the FIRST offer — kept for back-compat. */
  leadId?: string;
}

function emptySummary(enabled: boolean, fetched: boolean): CallerQueuePollSummary {
  return {
    enabled,
    fetched,
    received: 0,
    prepared: 0,
    dialed: 0,
    duplicates: 0,
    rejectedPhone: 0,
    rateLimited: 0,
    cooledDown: 0,
    rateLimitExhausted: 0,
    callingDisabled: 0,
    terminalReported: 0,
    expired: 0,
  };
}

/**
 * Reads the whole batch of open offers. Prefers `fetchQueueBatch` (all offers);
 * falls back to the single-offer `fetchQueue` for a client that predates batch
 * support, so existing callers and tests keep working.
 */
async function fetchOffers(client: CallerQueueClient): Promise<QueueLead[]> {
  const batchFetch = (client as { fetchQueueBatch?: () => Promise<QueueLead[]> }).fetchQueueBatch;
  if (typeof batchFetch === 'function') {
    return batchFetch.call(client);
  }
  const one = await client.fetchQueue();
  return one ? [one] : [];
}

/**
 * One queue poll cycle: fetch the WHOLE batch of open offers → validate → ingest
 * and dial EACH offer. Guided Boost returns up to 20 open offers per poll and
 * re-offers an in-flight lead until it receives a final status, so consuming only
 * the head (the previous behaviour) let the oldest re-offered lead block the 19
 * behind it until they expired at their 10-minute deadline. Here every offer is
 * processed: a duplicate or a malformed offer is accounted for and skipped, never
 * allowed to stall the offers behind it.
 *
 * The master switch is checked first so a disabled system performs no external
 * request and no ingestion at all.
 */
export async function runCallerQueuePoll(
  deps: CallerQueueDeps = {},
): Promise<CallerQueuePollSummary> {
  const config = deps.config ?? env;

  try {
    requireRetellCallingEnabled(config);
  } catch {
    logger.debug('caller queue: calling disabled; skipping queue poll');
    return emptySummary(false, false);
  }

  const client = deps.queueClient ?? new CallerQueueClient({}, config);
  const offers = await fetchOffers(client);
  if (offers.length === 0) {
    return emptySummary(true, false);
  }

  const summary = emptySummary(true, true);
  summary.received = offers.length;

  // Phase A — INGEST every offer first (fast, DB-only, no network). This is where
  // the batch is drained: a duplicate, rejected or malformed offer is accounted
  // for and set aside, never allowed to block the offers behind it. Ingestion runs
  // sequentially so the back-compat "first offer" summary fields are deterministic
  // and so the offers are persisted in Guided Boost's oldest-first order.
  const toDial: PreparedDial[] = [];
  for (const offer of offers) {
    try {
      const prepared = await ingestOffer(offer, deps, summary);
      if (prepared) {
        toDial.push(prepared);
      }
    } catch (err) {
      logger.error(
        { leadId: offer.leadId, err: err instanceof Error ? err.message : String(err) },
        'caller queue: an offer failed to ingest; continuing with the rest of the batch',
      );
    }
  }

  // Phase B — DISPATCH the dials with bounded concurrency. Separating this from
  // ingestion means a slow Retell request never blocks ingesting (or dialling) the
  // offers behind it, and the concurrency cap keeps dial-initiation bursts bounded.
  await mapWithConcurrency(toDial, config.CALLER_MAX_CONCURRENCY, (prepared) =>
    dispatchDial(prepared, deps, summary),
  );

  return summary;
}

/** A fully-validated offer ready to dial, carried in memory only (no PII at rest). */
interface PreparedDial {
  leadId: string;
  queueLead: QueueLead;
  phoneE164: string;
}

/**
 * Ingests a single offer and folds its outcome into the cycle summary. Returns a
 * {@link PreparedDial} for an offer that passed technical safety (to be dialled in
 * Phase B), or `null` for a duplicate/rejected/disabled offer. A rejected phone is
 * reported terminal to Guided Boost here, before any dial, so GB stops re-offering
 * an un-dialable lead.
 */
async function ingestOffer(
  offer: QueueLead,
  deps: CallerQueueDeps,
  summary: CallerQueuePollSummary,
): Promise<PreparedDial | null> {
  const result = await ingestQueueLead(offer, deps);

  // Back-compat: expose the first offer's ingestion outcome at the top level.
  if (summary.outcome === undefined) {
    summary.outcome = result.outcome;
    summary.leadId = result.leadId;
  }

  switch (result.outcome) {
    case 'duplicate':
      summary.duplicates += 1;
      return null;
    case 'calling_disabled':
      summary.callingDisabled += 1;
      return null;
    case 'cooling_down':
      // Honouring Retry-After: the re-offered lead is still cooling down. Not a dial,
      // not a failure — GB keeps the offer open and a later poll re-dials when due.
      summary.cooledDown += 1;
      return null;
    case 'rate_limit_exhausted':
      // Retries exhausted: the row is now FAILED. Report call_failed so GB stops
      // re-offering it (same durable, idempotent reporting as any pre-dial dead end).
      summary.rateLimitExhausted += 1;
      await reportPreDialTerminal(
        result.leadId,
        'call_failed',
        'provider rate-limited every dial attempt up to the retry cap',
        deps,
        summary,
      );
      return null;
    case 'rejected_phone':
      summary.rejectedPhone += 1;
      // An unusable phone is a dead end GB must hear about, or it re-offers the
      // lead until the deadline. GB requires a reason for not_attempted.
      await reportPreDialTerminal(
        result.leadId,
        'not_attempted',
        result.reason ?? 'phone number failed E.164 validation',
        deps,
        summary,
      );
      return null;
    case 'prepared':
      break;
  }

  if (!result.queueLead || result.phoneE164 === undefined) {
    return null;
  }

  summary.prepared += 1;
  return { leadId: result.leadId, queueLead: result.queueLead, phoneE164: result.phoneE164 };
}

/**
 * Dials one prepared offer and folds the call outcome into the cycle summary.
 * Isolated: a thrown error here is logged and swallowed so a single bad dial can
 * never abort the concurrent dispatch of the rest of the batch. A permanent
 * pre-dial provider refusal is reported terminal to Guided Boost; an UNCERTAIN
 * outcome is deliberately NOT reported — a call may be in flight and the
 * webhook/reconciliation path owns its eventual outcome (never a blind redial).
 */
async function dispatchDial(
  prepared: PreparedDial,
  deps: CallerQueueDeps,
  summary: CallerQueuePollSummary,
): Promise<void> {
  try {
    // Expired-offer guard. Guided Boost returns only OPEN offers, but Phase A
    // ingestion + bounded Phase B dispatch take time, so an offer can cross its
    // `callBeforeAt` deadline between fetch and dial. Dialling past the deadline
    // would risk a call GB has already timed out. We skip the dial and report
    // NOTHING: `timed_out` is a Guided-Boost-set status (not in the caller's final
    // vocabulary), and reporting `not_attempted` would wrongly claim a caller
    // decision. The ELIGIBLE row is left intact; GB stops offering once its own
    // deadline sweep sets `timed_out`.
    const deadline = prepared.queueLead.callBeforeAt;
    if (deadline) {
      const nowTs = (deps.now ?? (() => new Date()))();
      if (deadline.getTime() <= nowTs.getTime()) {
        summary.expired += 1;
        logger.info(
          { leadId: prepared.leadId, callBeforeAt: deadline.toISOString() },
          'caller queue: offer deadline passed before dispatch; not dialling (GB will time it out)',
        );
        return;
      }
    }

    const call = await dialPreparedQueueLead(prepared, deps);
    if (summary.callOutcome === undefined) {
      summary.callOutcome = call.outcome;
    }
    if (call.outcome === 'call_initiated') {
      summary.dialed += 1;
    } else if (call.outcome === 'provider_rate_limited') {
      // Transient 429: the orchestrator already requeued the lead ELIGIBLE. Do NOT
      // report a terminal status — Guided Boost keeps the offer open and re-offers
      // it, and the next poll re-dials. Counted separately so the summary stays
      // honest (neither a dial nor a permanent failure).
      summary.rateLimited += 1;
      logger.info(
        { leadId: prepared.leadId },
        'caller queue: dial rate-limited; requeued for retry (GB re-offers), not reported terminal',
      );
    } else if (call.outcome === 'provider_failed') {
      await reportPreDialTerminal(
        prepared.leadId,
        'call_failed',
        `provider refused before dialling: ${call.reason ?? 'unknown'}`,
        deps,
        summary,
      );
    }
  } catch (err) {
    logger.error(
      { leadId: prepared.leadId, err: err instanceof Error ? err.message : String(err) },
      'caller queue: a dial failed; continuing with the rest of the batch',
    );
  }
}

/** Best-effort durable terminal report for a pre-dial dead end. Never throws. */
async function reportPreDialTerminal(
  leadId: string,
  status: 'not_attempted' | 'call_failed',
  reason: string,
  deps: CallerQueueDeps,
  summary: CallerQueuePollSummary,
): Promise<void> {
  const reported = await enqueuePreDialFinalStatus(
    leadId,
    status,
    reason,
    deps.now ? { now: deps.now } : {},
  );
  if (reported) {
    summary.terminalReported += 1;
  }
}
