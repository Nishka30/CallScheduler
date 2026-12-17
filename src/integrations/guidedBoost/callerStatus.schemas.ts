import { z } from 'zod';

/**
 * Typed contract for the Guided Boost caller FINAL-STATUS report
 * (`POST /api/caller/leads/<lead_id>/status`).
 *
 * SOURCE OF TRUTH: David's confirmed written contract, now VERIFIED field-for-field
 * against the Guided Boost source (`src/routes/api/caller/leads.$id.status.ts` and
 * `src/lib/caller-offers.server.ts`, snapshot 2026-12-01). GB's `reportStatus` reads
 * exactly `status`, `reason`, `summary`, `transcript`, `recording_url`, `call_id`,
 * `started_at`, `ended_at` — the names below — and maps `started_at`/`ended_at` to
 * its own `call_started_at`/`call_ended_at` columns. Nothing here is invented.
 *
 * `call_in_progress` (the one-time near-deadline extension signal) is defined lower
 * in this file but kept OUT of the FINAL status enum, so a final result can never be
 * set to it. GB confirms it as an accepted interim status (`INTERIM_STATUS`).
 */

/** The nine confirmed FINAL statuses (terminal results of one call attempt). */
export const GUIDED_BOOST_FINAL_STATUSES = [
  'booked',
  'reached_no_booking',
  'callback_requested',
  'no_answer',
  'voicemail',
  'wrong_number',
  'do_not_call',
  'call_failed',
  'not_attempted',
] as const;

export type GuidedBoostFinalStatus = (typeof GUIDED_BOOST_FINAL_STATUSES)[number];

export const guidedBoostFinalStatusSchema = z.enum(GUIDED_BOOST_FINAL_STATUSES);

/** True for one of the nine confirmed final statuses. */
export function isGuidedBoostFinalStatus(value: unknown): value is GuidedBoostFinalStatus {
  return (
    typeof value === 'string' &&
    (GUIDED_BOOST_FINAL_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * The request body for a final-status report. Minimal, confirmed fields only:
 * the status, and an optional short non-PII reason (e.g. `busy`,
 * `no final result from provider`). Artifact fields (summary/transcript/recording/
 * call id/times) are deliberately NOT sent in this step.
 */
/**
 * The request body for a final-status report.
 *
 * `status` + optional `reason` are always present. The artifact fields are
 * included ONLY when actually available (never fabricated). Their exact JSON names
 * are CONFIRMED against GB's `reportStatus`/`details()` (snapshot 2026-12-01): GB
 * truncates `reason` to 500 chars (we cap at 200), `summary` to 4000, `transcript`
 * to 60000, `recording_url` to 1000, `call_id` to 200 — all within our bounds.
 */
export const finalStatusRequestSchema = z.object({
  status: guidedBoostFinalStatusSchema,
  reason: z.string().min(1).max(200).optional(),
  summary: z.string().min(1).optional(),
  transcript: z.string().min(1).optional(),
  recording_url: z.string().min(1).optional(),
  call_id: z.string().min(1).optional(),
  started_at: z.string().min(1).optional(),
  ended_at: z.string().min(1).optional(),
});

export type FinalStatusRequest = z.infer<typeof finalStatusRequestSchema>;

/**
 * The success response. David's contract returns an acknowledgement; we read only
 * `ok` and tolerate extra fields. A re-send of the SAME final status is safe and
 * also returns ok. A DIFFERENT final status after one was accepted returns HTTP
 * 409 (handled by the client via the status code, not this body).
 */
export const finalStatusResponseSchema = z
  .object({ ok: z.boolean().nullish() })
  .passthrough();

export type FinalStatusResponse = z.infer<typeof finalStatusResponseSchema>;

// ---------------------------------------------------------------------------
// call_in_progress — the near-deadline extension signal (Step 8).
//
// Per David's written contract, this is an INTERMEDIATE status (NOT a final one):
// sent as the call nears `call_before`. Guided Boost may extend the deadline by a
// fixed amount ONCE and returns the updated `call_before`:
//   extension granted:  { ok: true, extended: true,  call_before: "<new time>" }
//   no extension left:   { ok: true, extended: false, call_before: "<same time>" }
// It is deliberately kept out of the FINAL status enum so a final result can never
// be set to `call_in_progress`.
// ---------------------------------------------------------------------------

/** An absolute ISO-8601-ish timestamp Date can parse (shared local copy). */
const isoTimestampField = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be a parseable ISO-8601 timestamp');

export const callInProgressRequestSchema = z.object({
  status: z.literal('call_in_progress'),
});

export type CallInProgressRequest = z.infer<typeof callInProgressRequestSchema>;

export const callInProgressResponseSchema = z
  .object({
    ok: z.boolean().nullish(),
    /** Whether Guided Boost granted the (one-time) extension. */
    extended: z.boolean().nullish(),
    /** The authoritative deadline after this call — new if extended, else unchanged. */
    call_before: isoTimestampField.nullish(),
  })
  .passthrough();

export type CallInProgressResponse = z.infer<typeof callInProgressResponseSchema>;
