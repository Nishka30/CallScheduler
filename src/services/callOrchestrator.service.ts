import { randomUUID } from 'node:crypto';
import { env, requireRetellCallingEnabled, type Env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { LeadApiClient } from '../integrations/leadApi/client.js';
import { LeadApiError } from '../integrations/leadApi/errors.js';
import { RetellClient } from '../integrations/retell/client.js';
import { RetellApiError, describeRetellError } from '../integrations/retell/errors.js';
import type { LeadDetail, LeadListRow } from '../integrations/leadApi/schemas.js';
import { evaluateListEligibility, readPhoneVerdict } from './leadEligibility.service.js';
import { evaluateCrmGate } from './crmGate.service.js';
import { evaluateCallWindow, isHoldActive } from './callWindow.service.js';
import {
  buildLeadCallContext,
  describeContextForLog,
  type LeadCallContext,
} from './leadContext.service.js';
import { buildAgentDynamicVariables } from '../integrations/retell/dynamicVariables.js';
import {
  claimEligibleLead,
  markCalling,
  completeProcessing,
  requeueRateLimitedCall,
  finalizeRejectedEligibleLead,
  finalizeHoldExpired,
} from '../repositories/leadProcessing.repository.js';
import {
  recordCallAttempt,
  attachProviderCallId,
  markCallAttemptFailed,
} from '../repositories/callRecord.repository.js';
import { deliverCallNote } from './callNoteDelivery.service.js';
import { enqueueReviewNote } from './reviewNoteDelivery.service.js';
import {
  recordLifecycle,
  holdRemainingLabel,
  LifecycleEvent,
  LifecycleStatus,
} from './leadLifecycle.service.js';
import { ProcessingStatus } from '@prisma/client';

/**
 * End-to-end outbound-call orchestrator.
 *
 * Wires the already-built pieces (Lead API reads, eligibility, caller-hold,
 * call-context, processing-state machine, call-record lifecycle, Retell client)
 * into one guarded sequence for a single lead. It is **not** wired into polling
 * and places no call unless `RETELL_CALLING_ENABLED` is true — which it checks
 * first, before any external request or DB write.
 *
 * It never writes to the CRM, never changes CRM lead status, and never assumes a
 * booking. All state stays in the local `ai_caller` database.
 */

export type OrchestratorOutcome =
  /** Master switch is off — nothing was done (the default state). */
  | 'calling_disabled'
  /** The Lead API read (detail/person) failed; nothing was attempted. */
  | 'lead_unavailable'
  /** Hard eligibility rule failed (deleted / not a lead / blocked status / undecidable). */
  | 'rejected_eligibility'
  /** Phone is not a validated E.164 number. */
  | 'rejected_phone'
  /** The caller hold is not active (null / expired) — do not call late. */
  | 'rejected_hold_expired'
  /** Could not claim the lead (not ELIGIBLE, or another worker won the race). */
  | 'claim_failed'
  /** An unresolved call attempt already exists for this lead. */
  | 'duplicate_attempt'
  /** Retell accepted the call; provider call id is linked. */
  | 'call_initiated'
  /** Provider timeout / 5xx AFTER the request — the call may have happened; must reconcile. */
  | 'provider_uncertain'
  /** Provider rate-limited (429) the dial — call NOT placed, transient; requeued ELIGIBLE for retry. */
  | 'provider_rate_limited'
  /** Provider refused before dialling (auth/config/invalid destination/4xx). */
  | 'provider_failed';

export interface OrchestratorResult {
  outcome: OrchestratorOutcome;
  leadId: string;
  /** Machine-readable sub-reason (e.g. the eligibility reason), safe to log. */
  reason?: string;
  callRecordId?: string;
  retellCallId?: string;
}

export interface OrchestratorDeps {
  leadApiClient?: LeadApiClient;
  retellClient?: RetellClient;
  config?: Env;
  workerId?: string;
  now?: () => Date;
}

/**
 * Attempts one outbound call for a single lead, running the full guarded flow.
 *
 * Order is deliberate: the disabled-switch guard comes first (so a disabled
 * system does nothing at all), then read-only Lead API validation, then the
 * atomic claim + attempt record + state transition, and only then the call.
 */
export async function initiateCallForLead(
  leadId: string,
  deps: OrchestratorDeps = {},
): Promise<OrchestratorResult> {
  const config = deps.config ?? env;
  const now = deps.now ?? (() => new Date());
  const workerId = deps.workerId ?? `orchestrator-${randomUUID()}`;

  // 1. Master switch. While off, do nothing external and nothing in the DB.
  try {
    requireRetellCallingEnabled(config);
  } catch {
    logger.info({ leadId }, 'call orchestrator: calling disabled, no action taken');
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALLING_DISABLED,
      status: LifecycleStatus.REJECTED,
      reason: 'calling_disabled',
      detail: 'RETELL_CALLING_ENABLED is false; no call placed',
    });
    return { outcome: 'calling_disabled', leadId };
  }

  const leadApiClient = deps.leadApiClient ?? new LeadApiClient({}, config);

  // 2. Fetch FRESH lead detail (never act on a stale poll snapshot).
  let detail: LeadDetail;
  try {
    detail = await leadApiClient.getLead(leadId);
  } catch (error) {
    return await leadReadFailure(leadId, error, 'lead detail');
  }

  // 3. Re-check the hard eligibility rules against the fresh detail. We reuse
  //    evaluateListEligibility: a SKIPPED outcome means a hard rule failed
  //    (deleted / not-a-lead / blocked status); NEEDS_REVIEW with the
  //    "awaiting_new_lead_rule_confirmation" reason means the hard rules passed
  //    and only the (already-satisfied) auto-eligibility switch held it back;
  //    any other NEEDS_REVIEW reason is an undecidable field and is rejected.
  const row = toListRow(leadId, detail);
  const eligibility = evaluateListEligibility({ row, now: now(), config });
  const hardRulesPassed =
    eligibility.outcome === 'ELIGIBLE' ||
    (eligibility.outcome === 'NEEDS_REVIEW' &&
      eligibility.reason === 'awaiting_new_lead_rule_confirmation');
  if (!hardRulesPassed) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.ELIGIBILITY_CHECKED,
      status: LifecycleStatus.REJECTED,
      reason: eligibility.reason,
      ...(eligibility.detail === undefined ? {} : { detail: eligibility.detail }),
      metadata: { outcome: eligibility.outcome },
    });
    // Persist the terminal/retryable decision so the lead does not stay stuck
    // ELIGIBLE. A SKIPPED eligibility outcome is a business no (terminal); a
    // NEEDS_REVIEW outcome is a data gap the re-evaluation sweep can retry.
    await persistEligibleRejection(
      leadId,
      eligibility.outcome === 'SKIPPED' ? ProcessingStatus.SKIPPED : ProcessingStatus.NEEDS_REVIEW,
      eligibility.reason,
      eligibility.detail,
      now(),
    );
    return { outcome: 'rejected_eligibility', leadId, reason: eligibility.reason };
  }
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.ELIGIBILITY_CHECKED,
    status: LifecycleStatus.PASSED,
    detail: 'Hard eligibility rules passed',
  });

  // 3b. Oct 20 brief routing/ownership gate: phone present, not deleted, not yet
  //     assigned, no booked call, and crm_route not legacy/crm. (The active-hold
  //     check is applied separately at step 5.)
  const crmGate = evaluateCrmGate(row);
  const crmGateMetadata = {
    crmRoute: typeof row.crm_route === 'string' ? row.crm_route : null,
    salesAgentAssigned: Boolean(row.sales_agent_email),
    bookedCall: row.booked_call !== null && row.booked_call !== undefined,
    phonePresent: Boolean(row.phone ?? row.whatsapp),
  };
  if (!crmGate.ok) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CRM_GATE_CHECKED,
      status: LifecycleStatus.REJECTED,
      reason: crmGate.reason,
      ...(crmGate.detail === undefined ? {} : { detail: crmGate.detail }),
      metadata: crmGateMetadata,
    });
    // Routing/ownership failures (legacy/crm route, already assigned/booked,
    // no contact number) are terminal business decisions -> SKIPPED.
    await persistEligibleRejection(
      leadId,
      ProcessingStatus.SKIPPED,
      crmGate.reason,
      crmGate.detail,
      now(),
    );
    return { outcome: 'rejected_eligibility', leadId, reason: crmGate.reason };
  }
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.CRM_GATE_CHECKED,
    status: LifecycleStatus.PASSED,
    detail: 'Routing/ownership gate passed',
    metadata: crmGateMetadata,
  });

  // 4. Phone verdict — only a validated E.164 number may be dialled.
  const verdict = readPhoneVerdict(detail.phone);
  if (verdict.status !== 'valid') {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.PHONE_CHECKED,
      status: LifecycleStatus.REJECTED,
      reason: verdict.status === 'invalid' ? 'phone_not_validated' : 'phone_verdict_unreadable',
      detail: verdict.status === 'invalid' ? verdict.detail : 'phone verdict was absent or unreadable',
    });
    // invalid = a number that can never be dialled (terminal -> SKIPPED);
    // unreadable = the verdict shape was missing (a data gap the sweep can
    // retry -> NEEDS_REVIEW). Mirrors evaluatePhoneEligibility's mapping.
    if (verdict.status === 'invalid') {
      await persistEligibleRejection(
        leadId,
        ProcessingStatus.SKIPPED,
        'phone_not_validated',
        verdict.detail,
        now(),
      );
    } else {
      await persistEligibleRejection(
        leadId,
        ProcessingStatus.NEEDS_REVIEW,
        'phone_verdict_unreadable',
        verdict.observedKeys.length > 0
          ? `phone verdict keys: ${verdict.observedKeys.slice(0, 12).join(', ')}`
          : 'phone verdict was absent or not an object',
        now(),
      );
    }
    return {
      outcome: 'rejected_phone',
      leadId,
      reason: verdict.status === 'invalid' ? verdict.detail : 'phone verdict unreadable',
    };
  }
  const toNumber = verdict.e164;
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.PHONE_CHECKED,
    status: LifecycleStatus.PASSED,
    detail: 'Validated dialable number present',
  });

  // 5. Caller hold — only call WITHIN an active hold window; never call late.
  const current = detail.current ?? detail.captured ?? {};
  const holdRaw =
    typeof current['caller_hold_until'] === 'string' ? current['caller_hold_until'] : null;
  if (!isHoldActive(evaluateCallWindow(holdRaw, now()))) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.HOLD_CHECKED,
      status: LifecycleStatus.EXPIRED,
      reason: 'caller_hold_inactive',
      detail: 'Caller hold is not active',
      metadata: { callerHoldUntil: holdRaw },
    });
    // The call window is not open. We never extend the hold or dial late. For a
    // first attempt this is terminal (SKIPPED); for a no-answer RETRY it returns
    // to RETRY_PENDING to await a re-issued hold WITHOUT consuming an attempt —
    // finalizeHoldExpired decides from the row.
    await persistHoldExpired(leadId, config, now());
    return { outcome: 'rejected_hold_expired', leadId, reason: 'caller hold is not active' };
  }
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.HOLD_CHECKED,
    status: LifecycleStatus.ACTIVE,
    detail:
      holdRemainingLabel(holdRaw, now().getTime()) !== null
        ? `Caller hold active, remaining ${holdRemainingLabel(holdRaw, now().getTime())}`
        : 'Caller hold active',
    metadata: {
      callerHoldUntil: holdRaw,
      remainingHold: holdRemainingLabel(holdRaw, now().getTime()),
    },
  });

  // 6. Person context (best-effort; it enriches the call but never gates it, and
  //    it is NOT sent to Retell yet — see the dynamic-variable note below).
  const personKey =
    detail.personKey ??
    (typeof current['person_key'] === 'string' ? current['person_key'] : undefined);
  let context;
  try {
    const history = personKey ? await leadApiClient.getPerson(personKey) : undefined;
    context = buildLeadCallContext(leadId, detail, history ? { history } : {});
  } catch (error) {
    // History is non-essential; proceed without it rather than block the call.
    logger.warn(
      { leadId, err: errName(error) },
      'person context fetch failed; continuing without history',
    );
    context = buildLeadCallContext(leadId, detail);
  }
  logger.debug(describeContextForLog(context), 'call orchestrator: context prepared');

  // 6b. Re-check the caller hold immediately before committing to a call. The
  //     step-5 hold check can be seconds stale by now — fetching person history
  //     above is a network call that can take time — so a hold that lapsed in the
  //     gap must not be dialled. Re-uses the already-fresh `caller_hold_until` with
  //     the current clock (no new fetch), and returns BEFORE any claim or attempt,
  //     so the lead is left untouched (never stuck mid-call) and is not retried.
  if (!isHoldActive(evaluateCallWindow(holdRaw, now()))) {
    logger.info(
      { leadId },
      'call orchestrator: caller hold lapsed before dialling; not placing a call',
    );
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.HOLD_CHECKED,
      status: LifecycleStatus.EXPIRED,
      reason: 'caller_hold_lapsed',
      detail: 'Caller hold lapsed before dialling',
      metadata: { callerHoldUntil: holdRaw },
    });
    await persistHoldExpired(leadId, config, now());
    return {
      outcome: 'rejected_hold_expired',
      leadId,
      reason: 'caller hold lapsed before dialling',
    };
  }

  // 7. Claim the ELIGIBLE lead atomically (serialises workers).
  const claimed = await claimEligibleLead(leadId, workerId, now());
  if (!claimed) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_ATTEMPT,
      status: LifecycleStatus.REJECTED,
      reason: 'claim_failed',
      detail: 'Lead not ELIGIBLE or already claimed by another worker',
    });
    return { outcome: 'claim_failed', leadId, reason: 'lead not ELIGIBLE or already claimed' };
  }

  // 8. Transition PROCESSING -> CALLING before dialling. Once CALLING,
  //    requeueForRetry refuses the lead, so an uncertain call is never redialled.
  const calling = await markCalling(claimed.id, claimed.version, now());
  if (!calling) {
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_ATTEMPT,
      status: LifecycleStatus.REJECTED,
      reason: 'claim_failed',
      detail: 'Could not transition to CALLING',
    });
    return { outcome: 'claim_failed', leadId, reason: 'could not transition to CALLING' };
  }

  // 9. Record the attempt BEFORE invoking Retell. The partial unique index +
  //    this check mean a second active attempt cannot be opened.
  const attempt = await recordCallAttempt(personKey ? { leadId, personKey } : { leadId });
  if (!attempt.created) {
    // An unresolved attempt already exists (e.g. a prior uncertain call).
    logger.warn({ leadId }, 'call orchestrator: active attempt already exists; not dialling');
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
    detail: 'Outbound call attempt opened',
    metadata: { callRecordId: attempt.record.id },
  });

  // 10. Place the call. Every gate and the atomic claim/CALLING/attempt
  //     bookkeeping are already done above; hand off to the reusable placeCall
  //     primitive for the pure dialling mechanics (dynamic variables, the
  //     single-shot Retell request, provider-id linking, and failure
  //     classification). placeCall makes no eligibility/claim/duplicate decision.
  const retellClient = deps.retellClient ?? new RetellClient({}, config);
  return placeCall({
    leadId,
    toNumber,
    context,
    callRecordId: attempt.record.id,
    processingId: calling.id,
    processingVersion: calling.version,
    retellClient,
    config,
    now,
  });
}

/** Everything placeCall needs to dial an ALREADY-APPROVED, ALREADY-CLAIMED lead. */
export interface PlaceCallParams {
  leadId: string;
  /** Validated E.164 destination. The caller is responsible for validation. */
  toNumber: string;
  /** Built lead context; placeCall derives the agent dynamic variables from it. */
  context: LeadCallContext;
  /** The already-opened active CallRecord id (claim + attempt done by the caller). */
  callRecordId: string;
  /** The CALLING processing row id/version, for terminal failure finalisation. */
  processingId: string;
  processingVersion: number;
  /** Retell client to dial with (already constructed with the right config). */
  retellClient: RetellClient;
  /** App config (for rate-limit backoff knobs on a 429 requeue). Defaults to env. */
  config?: Env;
  /** Clock, injected for tests. */
  now: () => Date;
}

/**
 * Places an ALREADY-APPROVED, ALREADY-CLAIMED outbound call and classifies the
 * provider result. This is the reusable call-placement primitive.
 *
 * By the time it runs, the caller has ALREADY performed every gate and all the
 * atomic bookkeeping: master switch, lead eligibility, CRM routing gate, phone
 * validation, caller-hold window, the version-guarded claim, PROCESSING->CALLING,
 * and the duplicate-safe attempt record. placeCall therefore makes NO
 * eligibility/claim/duplicate/retry/booking/status decisions — it only:
 *   1. builds the Travel Call Agent dynamic variables from the context (the TWO
 *      confirmed prompt variables only; missing values omitted, nothing invented),
 *   2. invokes Retell single-shot (the client re-checks the switch + E.164),
 *   3. links the provider call id and records the RETELL_INITIATED event, and
 *   4. classifies any provider failure (uncertain -> left CALLING for
 *      reconciliation; permanent -> FAILED) via the existing handleDialFailure.
 *
 * The behavior is identical to the inline step 10 it was extracted from.
 */
export async function placeCall(params: PlaceCallParams): Promise<OrchestratorResult> {
  const { leadId, toNumber, context, callRecordId, processingId, processingVersion, retellClient, now } =
    params;
  const config = params.config ?? env;

  const dynamicVariables = buildAgentDynamicVariables(context);
  try {
    const call = await retellClient.createPhoneCall({
      toNumber,
      idempotencyKey: callRecordId,
      metadata: { leadId, callRecordId },
      ...(Object.keys(dynamicVariables).length > 0 ? { dynamicVariables } : {}),
    });

    await attachProviderCallId(callRecordId, call.callId, now());

    await recordLifecycle({
      leadId,
      event: LifecycleEvent.RETELL_INITIATED,
      status: LifecycleStatus.INITIATED,
      detail: 'Retell accepted the outbound call',
      metadata: { callRecordId, retellCallId: call.callId },
    });

    logger.info(
      { leadId, callRecordId, retellCallId: call.callId },
      'call orchestrator: outbound call initiated',
    );
    return {
      outcome: 'call_initiated',
      leadId,
      callRecordId,
      retellCallId: call.callId,
    };
  } catch (error) {
    return handleDialFailure(leadId, callRecordId, processingId, processingVersion, error, config, now);
  }
}

/**
 * Builds a `LeadListRow`-shaped object from a lead detail response, so the
 * eligibility/CRM-gate logic (written against the list shape) can be re-run
 * against FRESH detail. Exported for reuse by the explicit NEEDS_REVIEW
 * re-evaluation path (`leadReevaluation.service.ts`) - never duplicated.
 */
export function toListRow(leadId: string, detail: LeadDetail): LeadListRow {
  const cur = detail.current ?? detail.captured ?? {};
  return {
    id: leadId,
    updated_at:
      typeof cur['updated_at'] === 'string' ? cur['updated_at'] : new Date(0).toISOString(),
    created_at: cur['created_at'],
    is_deleted: cur['is_deleted'],
    is_lead: cur['is_lead'],
    lead_status: cur['lead_status'],
    caller_hold_until: cur['caller_hold_until'],
    crm_route: cur['crm_route'],
    booked_call: cur['booked_call'],
    sales_agent_email: cur['sales_agent_email'],
    phone: cur['phone'],
    whatsapp: cur['whatsapp'],
    person_key: detail.personKey ?? cur['person_key'],
  } as unknown as LeadListRow;
}

/**
 * Persists an early calling-stage rejection (one that returns BEFORE the lead is
 * claimed) so the row does not stay stuck ELIGIBLE, and emits the per-lead "not
 * called" diagnostic line (leadId + persisted status + reason code + detail).
 *
 * The underlying write is a status-guarded CAS on ELIGIBLE, so if another worker
 * already claimed the lead it is a safe no-op. Best-effort by design: a failure to
 * persist is logged and never thrown, so it can never change the orchestrator's
 * returned outcome or mask the real rejection reason.
 */
async function persistEligibleRejection(
  leadId: string,
  status: typeof ProcessingStatus.SKIPPED | typeof ProcessingStatus.NEEDS_REVIEW,
  reason: string,
  detail: string | undefined,
  now: Date,
): Promise<void> {
  try {
    const applied = await finalizeRejectedEligibleLead(leadId, status, reason, detail, now);
    logger.info(
      {
        leadId,
        persistedStatus: status,
        reason,
        ...(detail === undefined ? {} : { detail }),
        applied,
      },
      'call orchestrator: lead reached the calling stage but was not called; rejection persisted',
    );
    // Record a persistent CRM review-note intent for a freshly-applied NEEDS_REVIEW
    // (the review-note sweep delivers it reliably). A SKIPPED rejection is a terminal
    // business decision and is NOT surfaced here.
    if (applied && status === ProcessingStatus.NEEDS_REVIEW) {
      await enqueueReviewNote(leadId, reason, detail);
    }
  } catch (error) {
    logger.warn(
      { leadId, reason, err: errName(error) },
      'call orchestrator: could not persist calling-stage rejection; lead left unchanged',
    );
  }
}

/**
 * Persists the hold-expired outcome for an ELIGIBLE lead the orchestrator refused
 * because the caller hold is not active. `finalizeHoldExpired` decides, from the
 * row, between RETRY_PENDING (a no-answer retry awaiting a re-issued hold — no
 * attempt consumed) and SKIPPED (a first attempt or an exhausted one). Best-effort:
 * a failure is logged, never thrown, and never changes the returned outcome.
 */
async function persistHoldExpired(leadId: string, config: Env, now: Date): Promise<void> {
  try {
    const nextRetryAt = new Date(now.getTime() + config.LEAD_RETRY_RECHECK_MS);
    const result = await finalizeHoldExpired(
      leadId,
      nextRetryAt,
      config.LEAD_RETRY_MAX_ATTEMPTS,
      now,
    );
    logger.info(
      { leadId, result },
      'call orchestrator: caller hold not active; hold-expired outcome persisted',
    );
  } catch (error) {
    logger.warn(
      { leadId, err: errName(error) },
      'call orchestrator: could not persist hold-expired outcome; lead left unchanged',
    );
  }
}

async function leadReadFailure(
  leadId: string,
  error: unknown,
  what: string,
): Promise<OrchestratorResult> {
  logger.warn({ leadId, err: errName(error) }, `call orchestrator: ${what} fetch failed`);
  const reason =
    error instanceof LeadApiError ? `${what} fetch failed (${error.kind})` : `${what} fetch failed`;
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.LEAD_UNAVAILABLE,
    status: LifecycleStatus.REJECTED,
    reason: 'lead_unavailable',
    detail: reason,
    metadata: { kind: error instanceof LeadApiError ? error.kind : 'unknown' },
  });
  return { outcome: 'lead_unavailable', leadId, reason };
}

/**
 * Classifies a Retell failure safely.
 *
 *   - uncertain (timeout / 5xx): the call MAY have been placed. Do NOT mark the
 *     attempt failed and do NOT retry — leave it CALLING for reconciliation.
 *   - permanent (auth / config / invalid destination / 4xx): the call did NOT
 *     happen, so finalise the attempt and processing as FAILED.
 */
async function handleDialFailure(
  leadId: string,
  callRecordId: string,
  processingId: string,
  processingVersion: number,
  error: unknown,
  config: Env,
  now: () => Date,
): Promise<OrchestratorResult> {
  const safe = error instanceof RetellApiError ? describeRetellError(error) : { kind: 'unknown' };

  if (error instanceof RetellApiError && error.uncertain) {
    logger.error(
      { leadId, callRecordId, ...safe },
      'call orchestrator: UNCERTAIN provider result; leaving CALLING for reconciliation',
    );
    await recordLifecycle({
      leadId,
      event: LifecycleEvent.CALL_FAILED,
      status: LifecycleStatus.FAILED,
      reason: 'provider_uncertain',
      detail: 'Uncertain provider result; left CALLING for reconciliation',
      metadata: { callRecordId, kind: safe.kind },
    });
    return { outcome: 'provider_uncertain', leadId, callRecordId, reason: error.kind };
  }

  // TRANSIENT rate-limit (429): the request was REJECTED, so the call was DEFINITELY
  // not placed (no call_id, no webhook will ever arrive) — but the failure is
  // temporary. Finalising FAILED and reporting a terminal `call_failed` to Guided
  // Boost would permanently drop a dialable offer for a passing burst. Instead
  // requeue the CALLING row straight back to ELIGIBLE (safe precisely because no
  // call is in flight): GB keeps the offer open and re-offers it, and the next poll
  // re-dials, bounded by the offer deadline. The requeue is a version+status CAS, so
  // if the lead already moved on we fall through to the permanent path (a safe no-op).
  if (error instanceof RetellApiError && error.kind === 'rate_limited') {
    // Honour the provider's Retry-After (clamped), or a fallback backoff, as a cooldown
    // on the requeued ELIGIBLE row so the next poll does not immediately re-dial into the
    // same rate-limit. The QUEUE recovery path reads this before re-dispatching.
    const backoffMs = Math.min(
      error.retryAfterMs ?? config.CALLER_RATE_LIMIT_BACKOFF_MS,
      config.CALLER_RATE_LIMIT_MAX_BACKOFF_MS,
    );
    const nextRetryAt = new Date(now().getTime() + backoffMs);
    const requeued = await requeueRateLimitedCall(processingId, processingVersion, nextRetryAt);
    if (requeued) {
      // Resolve the attempt so a later retry can open a fresh CallRecord. No CRM
      // note: a transient retry is not a terminal business result (unlike the
      // permanent path below, which delivers a failure note via recordPreDialFailure).
      try {
        await markCallAttemptFailed(callRecordId, 'rate_limited');
      } catch (resolveError) {
        logger.warn(
          { leadId, callRecordId, err: errName(resolveError) },
          'call orchestrator: could not resolve attempt after rate-limit requeue; retry will reconcile',
        );
      }
      await recordLifecycle({
        leadId,
        event: LifecycleEvent.CALL_FAILED,
        status: LifecycleStatus.FAILED,
        reason: 'provider_rate_limited',
        detail: 'Provider rate-limited the dial (429); requeued ELIGIBLE for retry (no call placed)',
        metadata: {
          callRecordId,
          kind: safe.kind,
          // Surface the provider's advised backoff (from Retry-After) so operators
          // can see sustained rate-limiting; the queue re-offer cadence governs the
          // actual re-dial timing today.
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        },
      });
      logger.warn(
        { leadId, callRecordId, ...safe },
        'call orchestrator: provider rate-limited the dial; requeued ELIGIBLE for retry',
      );
      return { outcome: 'provider_rate_limited', leadId, callRecordId, reason: 'rate_limited' };
    }
    // CAS lost: the lead is no longer CALLING at the owned version. Fall through.
  }

  // Definitely not dialled (pre-flight refusal or a 4xx the provider rejected):
  // safe to finalise as FAILED. We do NOT open another attempt or retry — a
  // confirmed pre-dial rejection is terminal and awaits an explicit retry
  // decision, exactly like any other FAILED lead.
  await completeProcessing(processingId, processingVersion, ProcessingStatus.FAILED, error);
  // Record the failed-before-dialling attempt locally (CallRecord -> FAILED) and
  // as a CRM note. Best-effort: it never changes the outcome and never retries the
  // call; a failure here is logged, not thrown.
  await recordPreDialFailure(leadId, callRecordId, error);
  await recordLifecycle({
    leadId,
    event: LifecycleEvent.CALL_FAILED,
    status: LifecycleStatus.FAILED,
    reason: error instanceof RetellApiError ? error.kind : 'provider_refused',
    detail: 'Provider refused before dialling; marked FAILED',
    metadata: { callRecordId, kind: safe.kind },
  });
  logger.error(
    { leadId, callRecordId, ...safe },
    'call orchestrator: provider refused before dialling; marked FAILED',
  );
  return {
    outcome: 'provider_failed',
    leadId,
    callRecordId,
    reason: error instanceof RetellApiError ? error.kind : 'unknown',
  };
}

async function recordPreDialFailure(
  leadId: string,
  callRecordId: string,
  error: unknown,
): Promise<void> {
  try {
    const reason = error instanceof RetellApiError ? error.kind : 'provider_refused';
    const record = await markCallAttemptFailed(callRecordId, reason);
    await deliverCallNote(record);
  } catch (noteError) {
    logger.warn(
      { leadId, callRecordId, err: noteError instanceof Error ? noteError.name : 'unknown' },
      'call orchestrator: could not record pre-dial failure note; processing already marked FAILED',
    );
  }
}

function errName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}
