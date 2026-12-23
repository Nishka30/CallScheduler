import type { z } from 'zod';
import { logger } from '../lib/logger.js';
import { matchRetellSignature, verifyRetellSignature } from '../integrations/retell/webhookVerify.js';
import {
  BOOK_FUNCTION,
  GET_SLOTS_FUNCTION,
  bookArgsSchema,
  getSlotsArgsSchema,
  readFunctionArgs,
  retellFunctionRequestSchema,
} from '../integrations/retell/functionSchemas.js';
import { CalendarClient } from '../integrations/leadApi/calendar.client.js';
import { LeadApiError } from '../integrations/leadApi/errors.js';
import {
  normalizeTimezone,
  timezoneLabel,
  zonedDateRangeUtc,
  formatSlotLocal,
} from '../lib/timezone.js';
import { offerTeamSlots, type SlotOffer } from './teamScheduling.service.js';
import {
  bookAppointment,
  type BookingRequest,
  type BookingResult,
} from './appointmentBooking.service.js';
import { buildBookingNote } from './bookingNote.service.js';
import {
  findByRetellCallId,
  setCallRecordCustomerTz,
} from '../repositories/callRecord.repository.js';
import { findLatestAppointmentForLead } from '../repositories/appointmentRecord.repository.js';
import { recordLifecycleEvent } from '../repositories/leadLifecycle.repository.js';
import { prisma } from '../lib/prisma.js';
import type { MeetingType } from '../integrations/leadApi/calendar.schemas.js';

/**
 * Handles Retell booking-tool ("custom function") requests for the Travel Call
 * Agent, HTTP-agnostically (the controller maps the result to a status code).
 *
 * Security model, by construction:
 *   1. The request is authenticated with the SAME signature scheme as the
 *      webhook (`x-retell-signature`, HMAC keyed by the Retell API key), fail
 *      closed. See the note in the controller/README about confirming Retell's
 *      custom-function auth before go-live.
 *   2. The lead is bound SERVER-SIDE: `call.call_id` → the `CallRecord` we
 *      stamped when WE placed the call. A lead id in the model's `args` is never
 *      trusted, so the agent cannot book for an unrelated lead.
 *   3. Booking only proceeds when the agent asserts the customer confirmed, and
 *      the chosen slot is re-validated against FRESH availability.
 *   4. Duplicate/retried invocations are idempotent: an existing appointment for
 *      the lead is returned as-is instead of booking again, and an uncertain
 *      upstream result is never auto-retried or reported as success.
 */

export interface ProcessBookingFunctionInput {
  rawBody: string;
  signature: string | undefined;
  apiKey: string | undefined;
  /**
   * The OLD key during a zero-downtime rotation, already filtered for expiry by
   * `activePreviousRetellKey()`. Undefined outside a rotation.
   */
  previousApiKey?: string | undefined;
  now?: number;
}

export type BookingFunctionResult =
  | { status: 'misconfigured'; reason: string }
  | { status: 'unauthorized'; reason: string }
  | { status: 'bad_request'; reason: string }
  | { status: 'unknown_call'; reason: string }
  | { status: 'ok'; operation: 'get_slots' | 'book'; payload: Record<string, unknown> };

/** Optional UTC window for availability queries. */
export interface SlotRange {
  from?: string;
  to?: string;
}

export interface BookingFunctionDeps {
  verify?: typeof verifyRetellSignature;
  /** Resolves the authoritative lead for a provider call id (server-side binding). */
  findCallByProviderId?: (
    callId: string,
  ) => Promise<{
    leadId: string;
    personKey?: string | null;
    callRecordId?: string;
    customerTz?: string | null;
  } | null>;
  /** Existing appointment for a lead, for idempotency. */
  findExistingAppointment?: (
    leadId: string,
  ) => Promise<{ appointmentId: string; startsAt: Date | null } | null>;
  offerSlots?: (leadId: string, tz: string, range?: SlotRange) => Promise<SlotOffer>;
  book?: (request: BookingRequest) => Promise<BookingResult>;
  /** Persists the customer's confirmed timezone to the bound call record. */
  persistTimezone?: (callRecordId: string, timezone: string) => Promise<void>;
  /**
   * Runs `fn` while holding THE booking lock for a lead, or returns `undefined` without
   * running it when another booking for that lead is in flight (Phase 3 BOOK-1). The
   * default is a non-blocking, transaction-scoped Postgres advisory lock, so it is
   * enforced across instances and released automatically if the process dies.
   */
  withBookingLock?: <T>(leadId: string, fn: () => Promise<T>) => Promise<T | undefined>;
  /** True when this lead had an UNCERTAIN, unreconciled booking recently (may exist). */
  findRecentUncertainBooking?: (leadId: string) => Promise<boolean>;
  /** Records that a booking for this lead ended UNCERTAIN and unreconciled. */
  recordUncertainBooking?: (leadId: string) => Promise<void>;
}

/** Namespace (first int32) of the per-lead booking advisory lock — distinct from the poll lock. */
const BOOKING_LOCK_NAMESPACE = 0x424f_4f4b; // "BOOK"
/**
 * Upper bound for one booking under the lock: fresh availability (interactive, ≤8s) +
 * the single-shot appointment POST + read-only reconciliation of an uncertain write
 * (bounded retries). Generous so the lock is never released mid-booking.
 */
const BOOKING_LOCK_TIMEOUT_MS = 120_000;
/** How long an UNCERTAIN, unreconciled booking blocks a re-book for the same lead. */
export const UNCERTAIN_BOOKING_HOLD_MS = 24 * 60 * 60 * 1000;
/** Lifecycle event code for an uncertain, unreconciled booking. */
export const BOOKING_UNCERTAIN_EVENT = 'booking_uncertain';

async function defaultBookingLock<T>(
  leadId: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(${BOOKING_LOCK_NAMESPACE}::int4, hashtext(${leadId})) AS locked`;
      if (rows[0]?.locked !== true) return undefined;
      return fn();
    },
    { timeout: BOOKING_LOCK_TIMEOUT_MS, maxWait: 5_000 },
  );
}

async function defaultFindRecentUncertainBooking(leadId: string): Promise<boolean> {
  const since = new Date(Date.now() - UNCERTAIN_BOOKING_HOLD_MS);
  const hit = await prisma.leadLifecycleEvent.findFirst({
    where: { leadId, event: BOOKING_UNCERTAIN_EVENT, createdAt: { gte: since } },
    select: { id: true },
  });
  return hit !== null;
}

async function defaultRecordUncertainBooking(leadId: string): Promise<void> {
  await recordLifecycleEvent({
    leadId,
    event: BOOKING_UNCERTAIN_EVENT,
    status: 'uncertain',
    reason: 'booking_unreconciled',
    detail: 'Booking write outcome unknown and not reconciled; re-booking blocked for review.',
  });
}

/** How many slots to offer the agent at once. */
const SLOT_LIMIT = 3;

/**
 * The slots lookup is INTERACTIVE — the customer is on the line. A slow or broken
 * team-slots upstream must fail fast into a spoken fallback, not run the full
 * retry budget (~40s observed in production: up to 4 attempts × the 10s default
 * timeout). So the booking tool reads availability with a short timeout and NO
 * retries. A schema-contract failure is already permanent (never retried); this
 * additionally bounds a slow/5xx upstream. The booking WRITE keeps the normal
 * single-shot behaviour.
 */
const INTERACTIVE_SLOTS_TIMEOUT_MS = 8_000;

function interactiveCalendarClient(): CalendarClient {
  return new CalendarClient({ timeoutMs: INTERACTIVE_SLOTS_TIMEOUT_MS, maxRetries: 0 });
}

/**
 * Reads fresh availability for the interactive tool, degrading any upstream
 * failure (schema contract mismatch, timeout, 5xx, network) into a thrown
 * `LeadApiError` the caller converts to a spoken fallback. Values are never
 * logged — only the sanitized issue paths carried on the error.
 */
function logSlotsLookupFailure(leadId: string, fn: string, error: unknown): void {
  if (error instanceof LeadApiError) {
    logger.error(
      {
        leadId,
        fn,
        kind: error.kind,
        ...(error.status === undefined ? {} : { status: error.status }),
        path: error.path,
        ...(error.issues === undefined ? {} : { issues: error.issues }),
      },
      'booking function: team-slots lookup failed; returning a graceful fallback',
    );
    return;
  }
  logger.error(
    { leadId, fn, err: error instanceof Error ? error.name : 'unknown' },
    'booking function: unexpected slots-lookup error; returning a graceful fallback',
  );
}

export async function processBookingFunction(
  input: ProcessBookingFunctionInput,
  deps: BookingFunctionDeps = {},
): Promise<BookingFunctionResult> {
  const verify = deps.verify ?? verifyRetellSignature;

  // 1. Authenticate — fail closed, exactly like the call-lifecycle webhook.
  if (!input.apiKey) {
    return { status: 'misconfigured', reason: 'RETELL_API_KEY not configured for verification' };
  }
  if (!input.signature) {
    return { status: 'unauthorized', reason: 'missing signature header' };
  }
  const keySlot = matchRetellSignature(
    input.rawBody,
    input.signature,
    { primary: input.apiKey, previous: input.previousApiKey },
    input.now === undefined ? {} : { now: input.now },
    verify,
  );
  if (keySlot === null) {
    return { status: 'unauthorized', reason: 'invalid signature' };
  }
  if (keySlot === 'previous') {
    logger.warn({ keySlot, route: 'booking_tool' }, 'retell signature verified with PREVIOUS api key');
  }

  // 2. Parse the envelope.
  let json: unknown;
  try {
    json = JSON.parse(input.rawBody);
  } catch {
    return { status: 'bad_request', reason: 'body is not valid JSON' };
  }
  const parsed = retellFunctionRequestSchema.safeParse(json);
  if (!parsed.success) {
    return { status: 'bad_request', reason: 'payload did not match the expected shape' };
  }
  const request = parsed.data;
  const functionName = request.name ?? undefined;

  // 3. Bind the lead SERVER-SIDE from the call id. Never from the args.
  //    STRICT, PRODUCTION-ONLY: call.call_id -> CallRecord.retellCallId -> leadId.
  //    A lead id in the args is never trusted; an unknown call id is refused (403).
  const findCall = deps.findCallByProviderId ?? defaultFindCall;
  const callRecord = await findCall(request.call.call_id);
  if (!callRecord) {
    logger.warn(
      { callId: request.call.call_id, fn: functionName },
      'booking function: no call record for this call id; refusing',
    );
    return { status: 'unknown_call', reason: 'call id is not associated with a known lead' };
  }
  const leadId = callRecord.leadId;
  const personKey = callRecord.personKey ?? undefined;
  const callRecordId = callRecord.callRecordId;
  // Timezone captured during get_available_slots (persisted on the call record),
  // used as a fallback if the book args omit it — so a valid, slot-based booking is
  // never blocked merely because the model left `timezone` out of the book call.
  const boundTimezone = callRecord.customerTz ?? undefined;

  // Defence in depth: if Retell echoes a lead id in metadata, it must agree.
  const metaLeadId = readMetaLeadId(request.call.metadata);
  if (metaLeadId !== undefined && metaLeadId !== leadId) {
    logger.error(
      { callId: request.call.call_id },
      'booking function: metadata lead id disagrees with the call record; refusing',
    );
    return { status: 'unknown_call', reason: 'lead association mismatch' };
  }

  const args = readFunctionArgs(request);

  if (functionName === GET_SLOTS_FUNCTION) {
    return handleGetSlots(leadId, callRecordId, args, deps);
  }
  if (functionName === BOOK_FUNCTION) {
    return handleBook(leadId, personKey, callRecordId, boundTimezone, args, deps);
  }
  return { status: 'bad_request', reason: `unsupported function "${functionName ?? '(none)'}"` };
}

async function handleGetSlots(
  leadId: string,
  callRecordId: string | undefined,
  rawArgs: Record<string, unknown>,
  deps: BookingFunctionDeps,
): Promise<BookingFunctionResult> {
  const args = getSlotsArgsSchema.safeParse(rawArgs);
  if (!args.success) {
    return {
      status: 'ok',
      operation: 'get_slots',
      payload: { available: false, error: 'A timezone is required to look up available times.' },
    };
  }

  // Normalise the LLM-supplied timezone to an IANA id the CRM accepts (it 400s on
  // "India Standard Time", "GMT+5:30", etc.). Unknown values ask, never guess.
  const tz = normalizeTimezone(args.data.timezone);
  if (tz === null) {
    return {
      status: 'ok',
      operation: 'get_slots',
      payload: {
        available: false,
        error:
          'I need the customer’s timezone in a standard form (for example “Asia/Kolkata”). Please confirm their city or country.',
      },
    };
  }

  // Persist the confirmed timezone as soon as it is established (not only at booking).
  await persistConfirmedTimezone(callRecordId, tz, deps);

  // Date-specific availability: a `date` is interpreted in the customer's confirmed
  // timezone and converted to the correct UTC day window (DST-safe); otherwise an
  // explicit `from`/`to` is forwarded; otherwise the CRM's default window is used.
  let range: SlotRange = {};
  if (args.data.date !== undefined) {
    const computed = zonedDateRangeUtc(args.data.date, tz);
    if (computed === null) {
      return {
        status: 'ok',
        operation: 'get_slots',
        payload: {
          available: false,
          error: 'I didn’t catch a valid date. Which day works for you (for example 2026-11-05)?',
        },
      };
    }
    range = computed;
  } else {
    if (args.data.from !== undefined && !Number.isNaN(Date.parse(args.data.from))) {
      range.from = args.data.from;
    }
    if (args.data.to !== undefined && !Number.isNaN(Date.parse(args.data.to))) {
      range.to = args.data.to;
    }
  }

  const label = timezoneLabel(tz);
  let offer: SlotOffer;
  try {
    offer = deps.offerSlots
      ? await deps.offerSlots(leadId, tz, range)
      : await offerTeamSlots(leadId, tz, interactiveCalendarClient(), {
          limit: SLOT_LIMIT,
          ...range,
        });
  } catch (error) {
    // Any upstream failure (schema mismatch, timeout, 5xx) becomes a spoken
    // fallback — never an unhandled 500, and never fabricated slots.
    logSlotsLookupFailure(leadId, GET_SLOTS_FUNCTION, error);
    return {
      status: 'ok',
      operation: 'get_slots',
      payload: {
        available: false,
        reason:
          'I could not look up available times just now. Take the customer’s details and let them know a consultant will follow up.',
      },
    };
  }

  if (offer.mode === 'none' || offer.slots.length === 0) {
    return {
      status: 'ok',
      operation: 'get_slots',
      payload: {
        available: false,
        timezone: tz,
        timezone_label: label,
        reason: args.data.date
          ? 'No consultant is available on that date. Ask the customer for another day and check that date.'
          : 'No consultant is currently available to book. Take the customer’s details and let them know a consultant will follow up.',
      },
    };
  }

  // Up to three times, in the customer's confirmed local timezone — formatted by us
  // so the customer never hears a raw GMT offset. `starts_at` stays the UTC instant.
  const slots = offer.slots.slice(0, SLOT_LIMIT).map((s) => {
    const local = formatSlotLocal(s.startsAt, tz) ?? s.local;
    return { starts_at: s.startsAt, ...(local === undefined ? {} : { local }) };
  });
  return {
    status: 'ok',
    operation: 'get_slots',
    payload: { available: true, timezone: tz, timezone_label: label, slots },
  };
}

async function handleBook(
  leadId: string,
  personKey: string | undefined,
  callRecordId: string | undefined,
  boundTimezone: string | undefined,
  rawArgs: Record<string, unknown>,
  deps: BookingFunctionDeps,
): Promise<BookingFunctionResult> {
  const parsed = bookArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    // Report the field that is ACTUALLY missing/invalid, not a blanket message —
    // so the agent knows exactly what to supply (see the earlier misleading
    // "need destination and time" when only the timezone was absent).
    return bookError(describeBookArgsError(parsed.error));
  }
  const args = parsed.data;

  // The agent must have confirmed the summary with the customer.
  if (args.confirmed !== true) {
    return bookError('Please confirm the destination and time with the customer before booking.');
  }

  // Timezone is used ONLY for the booking's `customer_tz` (never to alter the chosen
  // `starts_at`, which stays the exact UTC instant from get_available_slots). Prefer
  // the arg; otherwise fall back to the timezone already captured during
  // get_available_slots (persisted on the call record). Only ask if neither is usable.
  const tz = resolveBookingTimezone(args.timezone, boundTimezone);
  if (tz === null) {
    return bookError(
      'I need the customer’s timezone in a standard form (for example “Asia/Kolkata”) before I can book.',
    );
  }

  // Persist the same confirmed timezone used for the booking.
  await persistConfirmedTimezone(callRecordId, tz, deps);

  // 4. Serialise bookings for this lead (Phase 3 BOOK-1). The upstream appointment POST
  // is not idempotent and appointment_records.leadId is not unique, so the existing-
  // appointment check, the booking and its persistence must run as ONE critical section:
  // a racing duplicate (Retell retry / replay while the first booking is in flight)
  // stands down instead of booking a second appointment.
  const withLock = deps.withBookingLock ?? defaultBookingLock;
  const locked = await withLock(leadId, () =>
    bookUnderLock(leadId, args, tz, personKey, deps),
  );
  if (locked === undefined) {
    logger.info({ leadId }, 'booking function: another booking for this lead is in flight');
    return bookInProgress();
  }
  return locked;
}

/** The critical section of a booking; runs only while holding the lead's booking lock. */
async function bookUnderLock(
  leadId: string,
  args: z.infer<typeof bookArgsSchema>,
  tz: string,
  personKey: string | undefined,
  deps: BookingFunctionDeps,
): Promise<BookingFunctionResult> {
  // Idempotency: if this lead is already booked, return that — never rebook.
  const findExisting = deps.findExistingAppointment ?? defaultFindExistingAppointment;
  const existing = await findExisting(leadId);
  if (existing) {
    logger.info(
      { leadId },
      'booking function: appointment already exists; returning it (idempotent)',
    );
    return {
      status: 'ok',
      operation: 'book',
      payload: {
        booked: true,
        already_booked: true,
        appointment_id: existing.appointmentId,
        ...(existing.startsAt ? { starts_at: existing.startsAt.toISOString() } : {}),
      },
    };
  }

  // An earlier booking for this lead ended UNCERTAIN and was not reconciled: the
  // appointment MAY already exist upstream, so never book again automatically.
  const findUncertain = deps.findRecentUncertainBooking ?? defaultFindRecentUncertainBooking;
  if (await findUncertain(leadId)) {
    logger.warn({ leadId }, 'booking function: prior uncertain booking unreconciled; not re-booking');
    return bookInProgress();
  }

  // Re-read FRESH availability: it carries the routing mode and lets us confirm
  // the chosen slot is still open (never trust a stale client-side slot list).
  // If this read fails we must NOT book (we cannot verify the slot) — degrade to
  // a spoken follow-up instead of a 500.
  let offer: SlotOffer;
  try {
    offer = deps.offerSlots
      ? await deps.offerSlots(leadId, tz)
      : await offerTeamSlots(leadId, tz, interactiveCalendarClient(), { limit: 20 });
  } catch (error) {
    logSlotsLookupFailure(leadId, BOOK_FUNCTION, error);
    return bookError(
      'I could not check availability just now. Take the customer’s details and let them know a consultant will follow up.',
    );
  }

  const note = buildBookingNote({
    confirmedDestination: args.confirmed_destination,
    ...(args.preferred_trek === undefined ? {} : { preferredTrek: args.preferred_trek }),
    ...(args.trip_duration === undefined ? {} : { tripDuration: args.trip_duration }),
    ...(args.group_size === undefined ? {} : { groupSize: args.group_size }),
    ...(args.travel_timing === undefined ? {} : { travelTiming: args.travel_timing }),
    ...(args.special_requirements === undefined
      ? {}
      : { specialRequirements: args.special_requirements }),
    ...(args.destination_changed_from === undefined
      ? {}
      : { changedFromDestination: args.destination_changed_from }),
  });

  const meetingType: MeetingType = args.meeting_type ?? 'phone';

  const request: BookingRequest = {
    leadId,
    mode: offer.mode,
    chosenStartsAt: args.starts_at,
    customerTz: tz,
    meetingType,
    notes: note,
    customerAgreed: true,
    offeredSlots: offer.slots,
    // Lets an uncertain booking be reconciled read-only against the person's
    // appointments without an extra lead lookup.
    ...(personKey === undefined ? {} : { personKey }),
  };

  const result = deps.book ? await deps.book(request) : await bookAppointment(request);
  if (result.outcome === 'uncertain') {
    // Persist the uncertainty BEFORE answering, so any retry (even on another instance)
    // refuses to book. Best-effort: the lock already covered the concurrent case.
    const recordUncertain = deps.recordUncertainBooking ?? defaultRecordUncertainBooking;
    try {
      await recordUncertain(leadId);
    } catch (error) {
      logger.error(
        { leadId, err: error instanceof Error ? error.name : 'unknown' },
        'booking function: failed to record the uncertain booking marker',
      );
    }
  }
  return mapBookingResult(leadId, result);
}

/** The booking is in flight or its outcome is unconfirmed: never book again. */
function bookInProgress(): BookingFunctionResult {
  return {
    status: 'ok',
    operation: 'book',
    payload: {
      booked: false,
      booking_in_progress: true,
      reason:
        'This consultation booking is already being confirmed. Do not try to book again — tell the customer it is being finalised and they will receive a confirmation shortly.',
    },
  };
}

function mapBookingResult(leadId: string, result: BookingResult): BookingFunctionResult {
  switch (result.outcome) {
    case 'booked':
      return {
        status: 'ok',
        operation: 'book',
        payload: {
          booked: true,
          ...(result.appointmentId ? { appointment_id: result.appointmentId } : {}),
          ...(result.agentName ? { consultant: result.agentName } : {}),
        },
      };
    case 'slot_conflict':
    case 'slot_not_offered':
    case 'no_slots':
      return bookError(
        'That time is no longer available. Offer the customer another time and try again.',
      );
    case 'routing_none':
      return bookError(
        'No consultant is currently available to book. Take the customer’s details for follow-up instead.',
      );
    case 'rejected_not_agreed':
      return bookError('Please confirm the destination and time with the customer before booking.');
    case 'invalid_timezone':
      return bookError('I need the customer’s timezone in a standard form before I can book.');
    case 'invalid_meeting_type':
      return bookError('That consultation type is not supported.');
    case 'uncertain':
      // Upstream may have booked; do NOT claim success and do NOT rebook.
      logger.error({ leadId }, 'booking function: UNCERTAIN upstream result; needs reconciliation');
      return bookError(
        'The booking is still being confirmed. Tell the customer it is being finalised and that they will get a confirmation shortly; do not try to book again.',
      );
    case 'write_scope_disabled':
      // Never expose the permission detail to the model; log it instead.
      logger.error({ leadId }, 'booking function: appointments write scope disabled (403)');
      return bookError(
        'Booking is temporarily unavailable. Take the customer’s details for follow-up.',
      );
    case 'failed':
    default:
      logger.error({ leadId, reason: result.reason }, 'booking function: upstream booking failed');
      return bookError(
        'I could not complete the booking just now. Take the customer’s details for follow-up.',
      );
  }
}

function bookError(message: string): BookingFunctionResult {
  return { status: 'ok', operation: 'book', payload: { booked: false, reason: message } };
}

/**
 * Turns a `bookArgsSchema` failure into a PRECISE, actionable message naming the
 * field that is actually missing/invalid — never the old blanket "need destination
 * and time" (which was returned even when only the timezone was absent).
 */
function describeBookArgsError(error: z.ZodError): string {
  const fields = new Set(error.issues.map((issue) => String(issue.path[0] ?? '')));
  if (fields.has('confirmed_destination')) {
    return 'I still need the confirmed destination before I can book.';
  }
  if (fields.has('starts_at')) {
    return 'I still need the chosen time before I can book. Use the exact time returned by get_available_slots.';
  }
  if (fields.has('meeting_type')) {
    return 'That consultation type is not supported.';
  }
  if (fields.has('timezone')) {
    return 'I need the customer’s timezone in a standard form before I can book.';
  }
  return 'I still need the confirmed destination and a chosen time before I can book.';
}

/**
 * Resolves the booking's `customer_tz`: the arg when it normalises to a valid IANA
 * zone, otherwise the timezone captured during `get_available_slots` (persisted on
 * the call record). Never alters `starts_at`. Returns null only when neither is usable.
 */
function resolveBookingTimezone(
  argTimezone: string | undefined,
  boundTimezone: string | undefined,
): string | null {
  if (argTimezone) {
    const normalized = normalizeTimezone(argTimezone);
    if (normalized) return normalized;
  }
  if (boundTimezone) {
    return normalizeTimezone(boundTimezone) ?? boundTimezone;
  }
  return null;
}

function readMetaLeadId(metadata: Record<string, unknown> | null | undefined): string | undefined {
  if (!metadata) return undefined;
  const value = metadata['leadId'] ?? metadata['lead_id'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function defaultFindCall(
  callId: string,
): Promise<{
  leadId: string;
  personKey?: string | null;
  callRecordId?: string;
  customerTz?: string | null;
} | null> {
  const record = await findByRetellCallId(callId);
  return record
    ? {
        leadId: record.leadId,
        personKey: record.personKey,
        callRecordId: record.id,
        customerTz: record.customerTz,
      }
    : null;
}

/**
 * Persists the confirmed timezone to the bound call record as soon as it is
 * established (on the first slots lookup and on booking). Best-effort: a failure
 * here never fails the tool call and never alters booking.
 */
async function persistConfirmedTimezone(
  callRecordId: string | undefined,
  timezone: string,
  deps: BookingFunctionDeps,
): Promise<void> {
  if (callRecordId === undefined) return;
  const persist = deps.persistTimezone ?? setCallRecordCustomerTz;
  try {
    await persist(callRecordId, timezone);
  } catch (error) {
    logger.warn(
      { callRecordId, err: error instanceof Error ? error.name : 'unknown' },
      'booking function: could not persist confirmed timezone; continuing',
    );
  }
}

async function defaultFindExistingAppointment(
  leadId: string,
): Promise<{ appointmentId: string; startsAt: Date | null } | null> {
  const record = await findLatestAppointmentForLead(leadId);
  return record ? { appointmentId: record.appointmentId, startsAt: record.startsAt } : null;
}
