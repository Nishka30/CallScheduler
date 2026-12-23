# Systemic Findings — ranked

> Ranked by customer impact × likelihood × blast radius. "Confirmed" = verified by direct
> source read in this exercise. "Candidate" = surfaced by the read-only inventory pass and
> scheduled for line-by-line confirmation (and a reproduction test) in its service's deep pass.
> No finding here is a test result unless it links a committed, executed test.
>
> Fixes and their regression tests are tracked in `fixes-and-regression-tests.md`.
> Safety rule honored throughout: no safeguard is weakened to close a finding; any change at
> the double-dial / double-booking boundary is called out for explicit approval before deploy.

## F1 — Inbound: duplicate booking within one call is not idempotency-guarded  *(Confirmed · HIGH · FIXED — FIX-2)*

**Where:** `inboundTools.service.ts` `bookTool` (~538), `booking.service.ts` `bookConsultation` (~214–303).
**Defect:** the only guard against a second booking is `record.hasExistingConsultation` (a *pre-existing*
consultation). A `book_consultation` tool call that is retried by Retell, or replayed within the 5-minute
signature window, *after* a successful booking in the same call is not blocked by booking state
(`bookingStatus===CONFIRMED` / existing `appointmentId`); it relies solely on the just-booked slot no
longer appearing in fresh availability. `bookTeamAppointment` is a single-shot POST with no idempotency
key, so if the slot still appears the customer is **double-booked**.
**Failure scenario:** caller books 3pm; Retell redelivers the tool call; availability still lists 3pm
(cache lag); second POST creates a second appointment. Real customer, real CRM record.
**Fix direction:** gate `bookTool` on the call's own booking state (CONFIRMED / appointmentId present →
return the existing booking), and/or send an idempotency key. Does NOT weaken a safeguard — it adds one.
**Verified + resolved:** confirmed by direct read — `bookTool` guarded only `hasExistingConsultation`,
never the record's own `bookingStatus`/`appointmentId`. FIX-2 adds an in-call CONFIRMED-booking guard
that returns the existing appointment (`already_booked:true`) without re-fetching slots or re-booking.
Regression test + 175 inbound tests green. See `fixes-and-regression-tests.md` → FIX-2.

## F2 — Inbound: failed in-call inquiry/issue deliveries are never auto-redelivered  *(Confirmed · HIGH · FIXED (inquiry) — FIX-3; issue redelivery scoped to follow-up)*

**Where:** recovery sweep `crmDelivery.service.ts:128–157` / `findCrmDeliveryPending`
(`postgresCallRepository.ts:369–389`) keys only on the end-of-call note/call-record markers.
**Defect:** `submitInquiry` failure sets `inquiryStatus=FAILED`; `submitIssue` failure records an error;
neither is re-driven by any sweep. If the call produced no `leadId`, `finalizeCrmUpdate` marks `no_lead`
and skips the note entirely, so a captured inquiry/issue is retained locally but may reach Guided Boost
**nowhere**.
**Failure scenario:** new caller, GB inquiry POST times out mid-call, call ends with no lead → the lead is
silently lost to the CRM despite being captured locally.
**Fix direction:** extend the recovery sweep (or add a sibling) to re-drive FAILED inquiry/issue
deliveries from durable local state, bounded and deduped (reuse the issue-signature ledger pattern).
**Verified + resolved (inquiry):** confirmed by direct read — `deliverInboundCrm`/`sweepPendingCrmDeliveries`
re-drive only the note + call-record markers, and `finalizeCrmUpdate`'s `no_lead` branch sets
`crmUpdatedAt`, so a no-lead call with a FAILED inquiry is marked done and never revisited → the captured
lead is lost. FIX-3 adds a dedicated, idempotent `sweepFailedInquiries` (new `findFailedInquiries` repo
query, idle-gated, 24h `created_at` max-age bound) that re-drives `submitInquiry` to eventual delivery
without duplicate leads (GB dedups; `created:false` is success). +5 regression tests, 175 inbound green.
See `fixes-and-regression-tests.md` → FIX-3. **Issue (`log_issue`) redelivery is deliberately scoped
out** here (kind/content not persisted on the record; in-call at-least-once already exists via
`inbound_issue_deliveries`) and tracked as an L-item in `remaining-risks-and-limitations.md`.

## F3 — Outbound: orphaned non-terminal CallRecord has no reaper  *(Confirmed · MEDIUM)*

**Where:** `placeCall` (`callOrchestrator.service.ts:447–484`) — crash window between
`retellClient.createPhoneCall` returning and `attachProviderCallId` persisting; recovery
`reconcileStuckCalling` (`leadProcessing.repository.ts:1249`) touches only `lead_processing`.
**Defect (verified):** a worker crash in that window leaves a `CallRecord` in `PENDING` with
`retellCallId = null`. No sweep ever resolves a non-terminal `CallRecord` by age (`markCallAttemptFailed`
is called only from the orchestrator; grep confirms no reaper). Because the partial unique index counts
`PENDING` as active, the dead row **permanently occupies the lead's active-attempt slot**: the lead is
recovered to `NEEDS_REVIEW` (`call_unreconciled`) but any deliberate future dial is silently refused as
`duplicate_attempt`, and the orphan is invisible/unmonitored. A late webhook can never match it
(`retellCallId` is null).
**Failure scenario:** OOM/deploy kills the worker just after Retell accepts; lead parks in NEEDS_REVIEW;
an operator re-eligibles it to retry; the orchestrator returns `duplicate_attempt` and never dials —
the lead is uncontactable through the system, with no signal.
**Blast radius:** one lead per occurrence; low frequency (ms window). Does NOT cause a double-dial (it
over-blocks). **Fix direction (two parts):** (a) *observability* — count orphaned non-terminal CallRecords
(safe, zero behavior change), surfaced in the queue-health snapshot; (b) *safe resolution* — a reaper that
terminalizes an orphan **only when its lead is no longer in an active calling state** (already reconciled),
so no automatic second dial is ever enabled — this touches the double-dial boundary and is proposed for
explicit approval before deploy.

## F4 — Inbound: lifecycle mark-before-write crash window loses call metadata  *(Confirmed · MEDIUM · FIXED — FIX-4)*

**Where:** `inboundWebhook.service.ts:207–240` — `markEventProcessed` commits before the
`call_started`/`call_ended` field writes, which are not in the same transaction
(`postgresCallRepository.ts:262–269` vs `161–182`).
**Defect:** a crash after the idempotency mark but before the field `update()` means a Retell retry sees
the duplicate mark and no-ops, permanently losing `startedAt`/`endedAt`/`durationMs`/`disconnectionReason`.
The `call_analyzed` path was deliberately redesigned to avoid exactly this; the other two were not.
**Blast radius:** lost metadata (not customer-facing, not a double-call). **Fix direction:** mark + field
write in one transaction, or mark *after* the durable field write (mirror the analyzed path).
**Verified + resolved:** confirmed by direct read — `markEventProcessed` ran before the field writes for
both `call_started` and `call_ended`. FIX-4 reorders both to write fields + advance status on every
delivery and mark *after*, gating only the append-only audit rows (mirrors `handleCallAnalyzed`). +3
regression tests (pre-marked-then-retry preserves metadata; dedup row stays exactly-once), 178 inbound
green. See `fixes-and-regression-tests.md` → FIX-4.

## F5 — Watchdog: monitoring reports availability, not business health  *(Confirmed · MEDIUM/HIGH · PARTIALLY FIXED — FIX-5)*

**Where (all cited):** `healthProbe.ts:15` + `http.ts:63` (HTTP 200 only, body never inspected);
`evaluate.ts:141–147` (connection-refused/timeout → **warn**, only a 5xx → critical) + `incidents.ts:115–117`
(warn not alertable unless `ALERT_ON_WARN`, default false); `types.ts:42–44` + `loop.ts:191` (ops/historical
display-only, never scored); `render.ts:339` (dashboard text asserts stuck calls are "treated as critical" —
**false**).
**Defect:** a hard-down CallScheduler (process dead → connection refused) surfaces as a non-paging WARN; a
200 from the HTTP layer is treated as business-healthy even if calling/DB/CRM are broken; a pile of
`stuckCalling` or failing CRM deliveries never alerts. The dashboard actively misstates that stuck calls
are critical.
**Failure scenario:** calling pipeline wedged but `/health` returns 200 (or process dead → warn) → badge
stays HEALTHY/WARNING, no page, operator misled by the "critical" text.
**Fix direction (Watchdog phase):** (a) correct the false dashboard text (safe, immediate); (b) treat
unreachable health as critical (or alert-on-warn for health); (c) score the stuck/CRM-failure metrics into
at least a warn. Each is additive hardening.
**Verified + resolved (a + b):** confirmed by direct read — `evaluate.healthOutcome` graded a hard-down
(no status) as `warn`, only a 5xx as `critical`; `evaluate()` emits no ops/stuck check, so the
`render.ts` "treats stuck calls as critical" line was false. FIX-5 makes an **unreachable** probe
`critical` (5xx unchanged; 4xx stays warn), relying on the existing consecutive-failure debounce to
prevent flapping, and rewrites the dashboard text to be truthful. +1 regression test (net), 103 watchdog
green. See `fixes-and-regression-tests.md` → FIX-5. **(c) remains open** — scoring ops/stuck/CRM-failure
metrics into paging needs owner-agreed thresholds and a new scored signal; tracked as the F5 residual in
`remaining-risks-and-limitations.md`. **(Health body-depth / "200 ≠ business-healthy", the `/health/ready`
reachability-only limitation (L2), remains a documented structural limitation.)**

## Lower-tier (documented; fix if cheap, else record in remaining-risks)

- **L1 Inbound** — non-booking write tools (`add_call_note`) have no replay dedup within the 5-min window.
- **L2 Inbound** — readiness checks GB/DB by key-presence / `SELECT 1` only; a reachable-but-down CRM reads "up".
- **L3 Inbound** — `markIssueDeliverySent` best-effort; a failed marker allows a lease-window possible-duplicate agent email (accepted by design; ensure it is observable).
- **L4 Inbound** — `call_analyzed` before `call_ended` can deliver a note/call-record missing duration, never re-sent.
- **L5 Watchdog** — malformed GB queue body reads as depth 0 ("drained"); SMTP-unconfigured = alerts only logged; dead-man switch reports the watchdog, not the business; single in-memory instance (SPOF).
- **L6 Inbound** — `/api/crm/search` contract unverified (and appears unused by the live identify path); confirm or remove.

## Explicitly verified as SOUND (do not re-litigate)

- Outbound two-layer double-dial prevention (claim CAS + partial unique index + P2002 resolve).
- Outbound webhook idempotency/order-independence (`FOR UPDATE`, no-downgrade rank, terminal protection).
- Outbound uncertain-result handling (left CALLING, never auto-redialled) and 429 requeue safety.
- Outbound reconciliation never auto-redials an uncertain call; QUEUE one-attempt invariant (source filters).
- Inbound CRM delivery at-least-once + crash-recoverable markers + lease; issue dedup ledger (0004).
- Inbound raw-body signature verify + replay window + `processed_events` idempotency + monotonic status.
