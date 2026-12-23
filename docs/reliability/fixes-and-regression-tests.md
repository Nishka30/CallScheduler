# Fixes & Regression Tests

> One entry per fix: defect → root cause → reproduction → test that demonstrated it →
> change → regression test → before/after → remaining risk. Nothing here is committed,
> pushed, or deployed without explicit approval. Each entry states whether its change is
> inert in production (safe to land) or needs approval before deploy.

---

## FIX-1 — Orphaned call-attempt leak made observable + safely resolvable (finding F3)

**Status:** implemented in the working tree; **all gates green** (typecheck 0, lint 0, build 0,
CallScheduler tests **1013** pass, was 1006). **Not committed/deployed.** The observability half is
inert-safe (read + log only). The reaper half is behind a new **default-OFF** flag, so production
behavior is unchanged until the flag is enabled — which needs your approval (it sits near the
double-dial boundary).

**Original defect:** a worker crash in the window between Retell accepting an outbound dial and
`attachProviderCallId` persisting leaves a `CallRecord` in `PENDING` with `retellCallId = null`.
No sweep ever resolves a non-terminal `CallRecord` by age. Because the partial unique index
`call_records_active_leadId_key` counts `PENDING` as active, the dead row permanently occupies the
lead's active-attempt slot: the lead is recovered to `NEEDS_REVIEW` (`call_unreconciled`) but any
deliberate future dial is silently refused as `duplicate_attempt`, and the orphan is unmonitored.

**Root cause:** crash-window recovery was built at the lead level (`reconcileStuckCalling`:
`CALLING → NEEDS_REVIEW`) but not at the call-record level; the orphan has no recovery path (a late
webhook keys on `retellCallId`, which is null here).

**Reproduction (deterministic test, no DB):** drive `CallReconciliationSweeper.runSweep` with an
orphan present and the owning lead in various states; assert the sweep counts the orphan, and — with
reaping on — resolves it only when the lead is not in an active calling state.

**Change:**
- `src/repositories/callRecord.repository.ts` — `countOrphanedCallRecords` (read-only),
  `findOrphanedCallRecords`, `cancelOrphanedCallAttempt` (guarded `retellCallId IS NULL` + unresolved
  status → `CANCELED`, `disconnectionReason='orphaned_unreconciled'`; sets no outcome/note).
- `src/services/callReconciliation.service.ts` — Phase 4: always COUNTS orphans (logged as a WARN
  when > 0, in `CallReconcileSummary.orphanedCallRecords`); when `orphanReapEnabled`, CANCELS an
  orphan **only** when its lead is not in `{PENDING, ELIGIBLE, PROCESSING, CALLING, RETRY_PENDING}`.
- `src/config/env.ts` — `LEAD_ORPHAN_REAP_ENABLED` (default `false`); age threshold reuses
  `LEAD_STUCK_CALLING_MS`. Wired through both build functions.

**Why this does not weaken the double-dial safeguard:** the reaper only resolves an orphan whose lead
is already in a resolved state (`NEEDS_REVIEW`/terminal), where no sweep or poll auto-dials. Freeing
the slot therefore cannot cause an *automatic* second call; it only unblocks a *deliberate*
operator-initiated retry of an already-reviewed lead (the operator owns that risk, informed by
`call_unreconciled` + the CRM note). The write is guarded on `retellCallId IS NULL`, so a dial that
persisted after all is never clobbered. The partial unique index remains fully in force.

**Regression tests** (`tests/callReconciliation.test.ts`, +7, file 9 → 16):
- always counts orphans; never cancels when reaping off;
- reaps when lead is `NEEDS_REVIEW`; reaps when lead row is gone (null);
- never reaps when lead is `CALLING`; never reaps when lead is `ELIGIBLE`;
- counts a lost reap CAS race without throwing; orphan-phase error is contained.
Plus `tests/callsApi.test.ts` mock extended with the three new exports (module-graph load).

**Before:** orphan invisible and permanent; NEEDS_REVIEW lead silently un-recallable.
**After:** orphan is counted and logged every sweep (visible); with the flag enabled, resolved so a
deliberate retry is possible — with no automatic-dial risk.

**Remaining risk / needs approval:** enabling `LEAD_ORPHAN_REAP_ENABLED` in production. Recommended
rollout: deploy with the flag OFF first (observability only) to confirm the orphan count is ~0 in
practice, then enable reaping. A deliberate operator retry of a reaped lead will place a call that
*may* be the lead's second (the first call's outcome is genuinely unknown) — this is surfaced by
`call_unreconciled`; document it in the operator runbook before enabling.

---

## FIX-2 — Inbound in-call duplicate-booking guard (finding F1)

**Repo:** `InboundAICallAgent` (`src/services/inboundTools.service.ts`). **Status:** implemented;
**all inbound gates green** (typecheck 0, lint 0, build 0, inbound tests **175** pass, was 169).
**Not committed/deployed.** Inert-safe: a pure additional guard on an already-booked call; it can
only *prevent* a second write, never cause one.

**Original defect:** the `book_consultation` tool guarded against a *pre-existing* booking
(`hasExistingConsultation`, discovered at caller identification) but not against a booking **this
call already made**. If the agent (or the caller) invoked `book_consultation` twice in one call —
a repeated turn, a retried tool-call, an "actually can you book that again" — the second invocation
re-ran `getTeamSlots` + `bookTeamAppointment`, creating a **second appointment** for the same
consultation.

**Root cause:** booking idempotency was keyed on *external* state (the CRM's existing-consultation
flag) only; the tool had no check on the record's own `bookingStatus`/`appointmentId`, which already
carry the result of an in-call booking.

**Reproduction (deterministic test, no CRM):** seed an ANALYZED call, mark it
`bookingStatus=CONFIRMED` + `appointmentId='A1'` (as a first successful booking would), then invoke
`book_consultation` again; without the guard it calls `bookTeamAppointment` a second time.

**Change:** in `bookTool`, after the `hasExistingConsultation` guard and **before** the ATTEMPTED
update, return early when `record.bookingStatus === CONFIRMED && record.appointmentId`:
`{ booked: true, already_booked: true, appointment_id, meeting_type, reason: "…already booked, so I
won't create a duplicate." }`. No slots fetched, no appointment created.

**Regression test** (`src/services/inboundTools.test.ts`, +1, file 19 → 20): a second
`book_consultation` on a CONFIRMED record returns `already_booked:true` with the original
`appointment_id`, and asserts `getTeamSlots` and `bookTeamAppointment` are **not** called.

**Before:** a repeated in-call booking created a duplicate appointment.
**After:** the second attempt is a safe no-op that reports the existing appointment.

**Remaining risk:** none material. The guard requires both `CONFIRMED` and a non-empty
`appointmentId`; an ATTEMPTED-but-unconfirmed booking still proceeds (correct — it was never
confirmed). Cross-call duplicates (two separate calls) remain governed by the CRM existing-guest /
`hasExistingConsultation` path, unchanged.

---

## FIX-3 — Inbound failed-inquiry redelivery recovery sweep (finding F2)

**Repo:** `InboundAICallAgent`. **Status:** implemented; **all inbound gates green** (typecheck 0,
lint 0, build 0, inbound tests **175** pass). **Not committed/deployed.** Inert-safe in the sense that
matters: the new sweep only runs when CRM-delivery sweeps are already enabled (a database plus
`CRM_DELIVERY_SWEEP_ENABLED`), reuses the existing interval, and re-drives a **retry-safe, idempotent**
operation —
it can recover a lost lead but cannot create a duplicate one.

**Original defect:** when an in-call `submit_inquiry` fails (CRM down / timeout / transient), the
inquiry is retained locally as `inquiryStatus=FAILED` — but **nothing re-sends it**. The CRM-delivery
recovery sweep (`deliverInboundCrm`/`sweepPendingCrmDeliveries`) re-drives only the end-of-call
*note* and *call-record*, never the inquiry. Worse, if the call never obtained a lead, the
end-of-call note path hits the `no_lead` branch in `finalizeCrmUpdate`, which **sets the
`crmUpdatedAt` completion marker anyway** — so the delivery sweep considers the call done and never
revisits it. Net effect: a **newly captured lead** whose inquiry POST failed is **stranded locally
and lost to the CRM** with no recovery.

**Root cause:** the recovery backstop was scoped to the note + call-record completion markers only;
the inquiry submission (a distinct CRM write, with its own `inquiryStatus` state) had no recovery
path, and the `no_lead` marker masked the gap.

**Reproduction (deterministic test, no CRM):** seed an ANALYZED call with `inquiryStatus=FAILED` and
no lead, advance `now` past the idle threshold, run the sweep; assert `submit_inquiry` is re-driven,
the record flips to `SENT`, and the returned `lead_id` is adopted onto the record.

**Change:**
- `src/domain/call.ts` — `INQUIRY_REDELIVERY_MAX_AGE_MS = 24h` (neutral home; both repositories import
  it, avoiding the `callRepository ↔ postgresCallRepository` cycle).
- `src/repositories/callRepository.ts` (+ `postgresCallRepository.ts`) — `findFailedInquiries(olderThanMs,
  limit, now?)`: finished (`ENDED`/`ANALYZED`) calls with `inquiry_status='FAILED'`, idle ≥ `olderThanMs`,
  **and created within the last `INQUIRY_REDELIVERY_MAX_AGE_MS`** (so a permanently-failing inquiry ages
  out instead of retrying forever or starving the per-sweep limit). Oldest-idle first, capped.
- `src/services/crmDelivery.service.ts` — `sweepFailedInquiries(repo, {client?}, options?)`: re-drives
  `submitInquiry` per id. `submitInquiry` is retry-safe (Guided Boost dedups identical/recent inquiries
  within ~30 min; `created:false` is success), flips `FAILED → SENT` and adopts the returned lead on
  success, and retains `FAILED` on repeated failure. Bounded, idle-gated, never throws.
- `src/server.ts` — invoked alongside `sweepPendingCrmDeliveries` in the same (DB-gated, flag-gated,
  unref'd) sweep interval.

**Why no duplicate leads:** redelivery calls the same idempotent inquiry endpoint used in-call; GB
dedups within its window and returns `created:false` for an existing recent lead, which `submitInquiry`
treats as success and never turns into a second local lead. A repeated failure refreshes `updatedAt`,
so the idle guard re-arms the ~60s cadence; `created_at` max-age bounds the total retry window.

**Regression tests** (`src/services/crmDelivery.service.test.ts`, +5, file 11 → 16):
- re-drives an idle FAILED inquiry (no lead captured) → `SENT`, lead adopted;
- ignores an already-`SENT` inquiry; does not pick up a still-fresh FAILED one (idle guard);
- retains `FAILED` when redelivery fails again (bounded retry, no loss);
- ages a permanently-failing inquiry out after the max-age window.

**Before:** a failed in-call inquiry with no lead was permanently stranded (lead lost to CRM).
**After:** it is re-driven to eventual delivery, idempotently, and ages out if permanently failing.

**Scoped out (documented follow-up, not a silent gap):** `log_issue` (urgent-issue) redelivery is
**not** added here — the issue *kind/content* is not persisted on the call record the way the inquiry
is, and the in-call path already provides at-least-once delivery for uncertain failures via the
`inbound_issue_deliveries` ledger. A durable issue-redelivery queue is recorded in
`remaining-risks-and-limitations.md` as a narrower follow-up (L-item), to be implemented only if the
owner wants it.

**Remaining risk:** a *permanent* inquiry failure (e.g. a 4xx the CRM will always reject) retries at
the ~60s cadence until it ages out at 24h, then remains `FAILED` locally and visible in the trace.
This is bounded and observable, not silent; if such failures prove common, add an explicit attempt
counter (schema change) rather than relying on age-out.

---

## FIX-4 — Inbound lifecycle mark-before-write crash window loses call metadata (finding F4)

**Repo:** `InboundAICallAgent` (`src/services/inboundWebhook.service.ts`). **Status:** implemented;
**all inbound gates green** (typecheck 0, lint 0, build 0, inbound tests **178** pass, was 175).
**Not committed/deployed.** Inert-safe: a reordering within one webhook handler; it adds idempotent
re-application and cannot place a call, create a booking, or send anything new.

**Original defect:** `handleLifecycleEvent` marked the one-shot event ledger row
(`markEventProcessed`) **before** writing the event's fields. For `call_started` the field is
`startedAt`; for `call_ended` they are `endedAt`, `durationMs`, `disconnectionReason`. If the process
crashes between the committed mark and the field `update`, the Retell retry sees the event as already
processed and **short-circuits** (`return … changed:false`) before the writes — so the metadata is
**permanently lost** (Retell will not retry past a 200, and no sweep backfills these fields).

**Root cause:** the mark (idempotency ledger) and the field writes were separate operations, not one
transaction, with the mark first. This is the exact hazard `handleCallAnalyzed` was previously
restructured to avoid (idempotent artifact writes first, one-shot audit row last); `call_started` /
`call_ended` had not received the same treatment.

**Reproduction (deterministic test, no DB):** pre-mark the event (`markEventProcessed`) on a record
whose field is unset — emulating a delivery that committed the mark then crashed — and deliver the
webhook; without the fix the field stays unset.

**Change:** reorder both branches to mirror `handleCallAnalyzed` — run `advanceStatus` (monotonic) and
the field `update` (last-writer-wins on identical webhook values) **on every delivery**, then
`markEventProcessed`, and gate **only** the append-only lifecycle audit rows
(`INBOUND_RECEIVED`/`CALL_STARTED`, `CALL_ENDED`) behind the mark. An unknown lifecycle event is still
marked once. The top-level pre-mark short-circuit is removed.

**Why the dedup guard is not weakened:** the timeline audit rows remain gated by the mark, so they are
still written **exactly once**; only the idempotent field writes now run unconditionally (identical
values; `advanceStatus` never downgrades, so out-of-order/duplicate deliveries are safe).

**Regression tests** (`src/services/inboundWebhook.test.ts`, +3, file 18 → 21):
- `call_ended` metadata (endedAt/durationMs/disconnectionReason) is applied even when the event was
  pre-marked (crash emulation);
- `call_started` `startedAt` is applied even when pre-marked;
- a duplicate `call_ended` does not duplicate the `CALL_ENDED` timeline row (dedup intact), metadata present.

**Before:** a crash between the mark and the write permanently stranded call start/end metadata.
**After:** metadata is re-applied idempotently on retry; the audit timeline stays exactly-once.

**Remaining risk:** a residual *tiny* window remains for the append-only audit row only (crash after
the mark, before `recordLifecycle` → that row is skipped on retry) — identical to the accepted
`handleCallAnalyzed` tradeoff. This loses a non-essential observability row, never the customer-facing
metadata or any downstream-used field. Eliminating it entirely would require a single DB transaction
around mark + writes (a larger change, not warranted for an audit row).

---

## FIX-5 — Watchdog: hard-down now pages + false dashboard text corrected (finding F5)

**Repo:** `CallScheduler/watchdog` (`src/core/evaluate.ts`, `src/dashboard/render.ts`). **Status:**
implemented; **all watchdog gates green** (typecheck 0, lint 0, build 0, watchdog tests **103** pass,
was 102). **Not committed/deployed.** Two parts: the dashboard-text fix is inert (wording only); the
severity fix is a **behavior change to a production monitoring service** — it changes *when a page
fires* and should have owner awareness before deploy (see "needs awareness" below). It does **not**
remove a safeguard; it strengthens one.

**Original defects (verified by direct read):**
1. **Hard-down is only `warn` (non-paging).** `healthOutcome` graded a failed readiness probe as
   `critical` **only** on a 5xx; an *unreachable* service (connection refused / timeout / DNS — no
   numeric status) was `warn`. Since `warn` does not page unless `ALERT_ON_WARN` (default false), a
   **completely-down CallScheduler/Inbound never paged** — the monitor was blind to the most severe
   failure, while a 503 (service up, erroring) *did* page. Backwards.
2. **False dashboard claim.** `render.ts` told operators "The monitor treats stuck calls as critical."
   `evaluate()` emits **no** ops/stuck-calling check at all (ops metrics are display-only, never scored
   into `overall`), so the statement was untrue and could cause an operator to wrongly assume a stuck
   backlog would page them.

**Root cause:** (1) severity keyed on `status >= 500` only, with no branch for "no response"; (2)
dashboard copy drifted from the evaluator (ops metrics were never wired into scoring).

**Change:**
- `evaluate.ts` `healthOutcome` — a failed probe is `critical` when **unreachable** (`status ===
  undefined`) **or** a 5xx; a non-5xx status (e.g. 4xx — a probe misconfig/auth issue, not a down
  service) stays `warn`. Distinct reason text per case.
- `render.ts` — the "Stuck calling" guidance now says the metric is surfaced for investigation and is
  **not** on its own a paging signal (the overall status is driven by the health, queue-drain and
  worker-heartbeat checks) — matching actual behavior.

**Why this does not cause flapping / alert noise:** the `IncidentTracker` consecutive-failure debounce
(`incidents.ts` `debounce`) holds any `critical` at `warn` until `consecutiveFailuresCrit` consecutive
bad polls — so a single transient unreachable blip does **not** page; only a *sustained* hard-down
escalates to a paging critical. The "calling_stopped" correlation still fires (it requires
`callscheduler_health !== ok`, which a hard-down still satisfies).

**Regression tests** (`src/core/evaluate.test.ts`, net +1, file: changed 1 + added 1 = 103 total):
- unreachable / hard-down (no status) → `critical` (was asserted `warn`; the old test encoded the bug);
- a non-5xx status (404) → `warn` (probe misconfig, not a down service); 5xx → `critical` unchanged.

**Before:** a fully-down service produced a silent `warn`; the dashboard falsely claimed stuck calls page.
**After:** a sustained hard-down pages as critical (debounced); the dashboard text is truthful.

**Needs owner awareness before deploy (not a blocker):** after this ships, a sustained
unreachable CallScheduler/Inbound will **page** where it previously did not. That is the intended fix,
but the owner should know the paging surface widened (e.g. a planned full outage will now alert). No
config change is required; `ALERT_ON_WARN` is untouched.

**Deliberately deferred (follow-up, needs owner thresholds):** *scoring ops/stuck-calling and
CRM-failure metrics into the overall status* (so a stuck/CRM backlog can itself page). This needs
agreed warn/crit thresholds and a new signal plumbed into `evaluate()`, and would add a new paging
source — an owner tuning decision, tracked in `remaining-risks-and-limitations.md` (F5 residual / L-tier).
This fix makes the dashboard honest about today's behavior rather than silently changing paging volume.

---

## FIX-6 — Durable `log_issue` redelivery, definite failures only (finding L7)

**Repo:** `InboundAICallAgent`. **Status:** implemented; inbound gates green (typecheck 0, lint 0,
build 0, inbound tests **208** pass, was 178), **plus 12/12 against a real Postgres engine** (PGlite, see
below). **Not committed/deployed.** Ships a schema migration (`0005`) that runs at boot on deploy —
additive, so it needs your deploy approval like any migration.

**Contract finding (the gate set for this work):** Guided Boost's issue endpoint
`POST /api/caller/inbound/issues` has **no idempotency key and no dedup contract**. The request body is
`{brand, issue, phone, lead_id, urgency, email?, kind?, summary?, transcript?, call_id?}`. The client
sends it **single-shot, deliberately not retried, "because it sends email and must not be duplicated"**.
`call_id` is metadata here; the client documents only the *calls* endpoint as an idempotent upsert keyed by
`call_id`, and the *inquiries* endpoint as provider-deduped within 30 min. **Conclusion:** a re-POST of an
issue can create a duplicate issue record **and** a duplicate agent email. Safe durable redelivery is
therefore possible **only** where the earlier attempt provably did not land.

**Original defect:** a `log_issue` that failed in-call was never re-sent after the call. On a definite
failure the ledger row was **deleted** (`abandonIssueDelivery`), and the issue text/kind/urgency were never
persisted anywhere recoverable. An existing guest's escalation could be lost after a CRM outage.

**Design (reuses the existing ledger and safety net; no new delivery path):**
- **Persist the payload on the existing ledger row** (`inbound_issue_deliveries`, migration `0005`): `issue`,
  `kind`, `urgency`, plus `updated_at` and a **sticky `uncertain`** flag. Everything else in the GB request
  (phone, leadId, email, summary, transcript) is read live from the call record at redelivery time.
- **Explicit terminal states:** `claimed` (in flight), `sent` (terminal), `failed` (last attempt was a
  definite non-delivery; the row is now **retained, not deleted**), `uncertain` (outcome unknown).
- **Definite vs uncertain** uses the existing classifier, unchanged. Definite = `client`/4xx, `auth`,
  `not_found`, `rate_limit`/429, or an `ok:false` body. Uncertain = `network`/timeout, `server`/5xx,
  `contract` (unreadable 2xx), or any non-provider throw.
- **Sticky `uncertain`** is computed **inside the single atomic claim upsert**:
  `uncertain := old.uncertain OR old.status = 'claimed'`, where a reclaimed `claimed` row is a crashed
  in-flight POST. `possibleDuplicate` is the new value of `uncertain`. Once any attempt *may* have landed,
  the row is never treated as clean again (only a successful send ends it). An earlier draft derived this
  from a CTE snapshot of the prior status; I rejected it because, under READ COMMITTED, that snapshot can
  be stale relative to the row the upsert actually locks.
- **`sweepFailedIssues`** (`issue.service.ts`), run in the existing DB- and flag-gated sweep interval:
  1. **Reap** `claimed` rows older than `ISSUE_STALE_CLAIM_MS` (10 min, far beyond the 60 s lease) and move
     them to `uncertain`. This is a state change only; nothing is POSTed.
  2. **Re-drive** only `status='failed' AND uncertain=false` rows with a payload, that are idle, under
     `ISSUE_REDELIVERY_MAX_ATTEMPTS` (8, in-call attempts included) and younger than
     `ISSUE_REDELIVERY_MAX_AGE_MS` (24 h). Each re-drive goes through the unchanged `submitIssue`, so the
     atomic claim, classification, sent marker and lead/owner adoption are all reused. A concurrent in-call
     retry or a second sweep instance stands down instead of double-POSTing. A payload whose kind or urgency
     is outside the contract is never sent.
  3. **Count** deliveries needing a human: `uncertain`, plus `failed` rows that are sticky-uncertain,
     exhausted or aged out. The count is logged as a WARN when above zero. Each re-drive also records
     `ISSUE_REDELIVERY_ATTEMPTED` on the call's own trace.
- **Uncertain outcomes are never auto-retried by the sweep.** This is the safest alternative available
  under the current contract: hold the issue in a terminal review state, surface it, and let a human check
  Guided Boost before re-sending.

**Existing behavior preserved (requirement 8):** all 9 pre-existing `issue.service.test.ts` tests pass
**unmodified**. The in-call semantics are identical to `0004`:
- a definite failure followed by a same-call retry re-POSTs cleanly;
- an uncertain failure followed by a same-call retry re-POSTs and is flagged `ISSUE_POSSIBLE_DUPLICATE`;
- concurrent or repeated submissions POST once;
- a delivered issue survives a failed marker write.

**Regression tests** (`src/services/issueRedelivery.test.ts`, new, 30 tests):
- **Recovery after restart/call end:** a fresh client and no in-call params; the request is rebuilt from
  the ledger and the call record, and the GB body is asserted. `ok:false`, 429, 401 and 404 are all
  redelivered.
- **Terminal once sent:** repeated sweeps never re-POST, a repeated in-call `log_issue` after redelivery
  dedups, and a call with several issues redelivers only the failed one.
- **Timeouts and provider errors:** in-call timeout, 5xx, unreadable body and an unexpected throw are
  never re-POSTed and are counted for review. A redelivery that itself times out becomes uncertain and
  stops. Sticky case: uncertain followed by definite is never auto-retried.
- **Process crash mid-POST:** reaped to `uncertain`, never re-POSTed, and reaping is idempotent. An
  in-window claim is never reaped. An agent re-raise of a reaped issue is re-sent and flagged a possible
  duplicate (pre-existing in-call behavior).
- **Concurrency:** two concurrent sweeps POST once; a sweep racing an in-call retry POSTs once.
- **Bounds:** exactly `MAX_ATTEMPTS` POSTs in total and then surfaced; age-out after 24 h; the idle gate
  holds; an invalid persisted kind is never sent; a repository failure in any phase is contained.
- **Ledger `possibleDuplicate` model matrix** (fresh / definite / uncertain / crashed / sticky / live /
  sent), which the Postgres upsert mirrors.

**Mutation check (the tests can fail):** five deliberate breaks to the repository were each caught. Each
was restored byte-identical afterwards.
- M1: sweep ignores the sticky flag → caught by the sticky test.
- M2: abandon deletes the row again → caught by 8+ tests.
- M3: reclaim always flags a possible duplicate → caught by 3 tests, **including a pre-existing one**.
- M4: no attempt cap → caught by the bounded test.
- M5: an uncertain release looks definite → caught by 8 tests.

**Real-Postgres verification (PGlite, run in the scratchpad only, no network DB):** the **real**
`PostgresCallRepository`, with `getPool()` pointed at an in-process WASM Postgres, applied migrations
`0001`–`0005`. **12/12 pass:**
- `0005` applies and is idempotent on re-run;
- a pre-`0005` row is backfilled, never redelivered or counted, and is flagged a possible duplicate if
  ever reclaimed;
- `ON CONFLICT … SET` reads the **old** row (definite reclaim stays clean; crashed `claimed` becomes
  uncertain);
- `rowCount = 0` when the conflict `WHERE` rejects;
- the redelivery query, idle gate, cap, age-out and review count behave as specified;
- the reaper only touches stale claims;
- end to end, `submitIssue → sweepFailedIssues` works on real SQL.

**Not verified:** multi-connection row-lock concurrency, because PGlite is a single connection. That
property rests on Postgres's `ON CONFLICT DO UPDATE` row locking, with the same conflict target and
`WHERE` as the `0004` claim, which `0005` left unchanged (it only adds `SET` columns).

**Deploy / rollback compatibility:** `0005` is additive (nullable or defaulted columns, `IF NOT EXISTS`,
plus a partial index on a small table). Old code keeps working against the widened table during a rolling
deploy. A row that old code released (`claimed`, lease NULL) is never reaped or redelivered, and is
correctly flagged a possible duplicate if new code ever reclaims it. If you roll back after `0005`, old
code ignores the new columns and at worst flags a definite reclaim as a possible duplicate, which is the
conservative direction.

**Remaining risk / owner decisions:**
1. **Uncertain issues need a human.** They are counted and logged, not paged. Wiring this count into the
   Watchdog falls under the separately-scoped paging thresholds (F5-c).
2. **The durable fix for uncertain outcomes is an idempotency contract from Guided Boost.** For example,
   the issues endpoint could honor a client-supplied idempotency key (our `(call_id, signature)`) and return
   the existing issue on a repeat. With that, uncertain deliveries could be retried safely and these could
   all be closed automatically.
3. ~~Pre-existing in-call behavior: a same-call re-invocation after an uncertain outcome re-POSTs.~~
   **Superseded by FIX-7** (owner decision): uncertain deliveries are now never re-sent, in-call
   included.
4. **Data note:** the raw issue text now also lives on the ledger row. The same text is already stored in
   the call's transcript and summary.

---

## FIX-7 — L7 close-out: no same-call re-send after an uncertain outcome (A), and multi-connection PostgreSQL proof (B)

**Repo:** `InboundAICallAgent`. **Status:** implemented and verified; **not committed or deployed**. It
does not change migration `0005`'s SQL; only that file's header comment was updated.

**Evidence (all executed this session):**
- Inbound gates: typecheck 0, lint 0, build ok, **230 tests pass** (15 files; was 208).
- Cross-service: CallScheduler **1013**, Watchdog **103**, unchanged and green.
- Real **PostgreSQL 17.12** server with independent connections: **16/16**.
- PGlite semantic suite, updated to the new claim model: **12/12**.
- Mutation checks: **4/4** in-memory mutants and **2/2** real-server mutants caught; all files restored
  byte-identical.

### A. Same-call uncertain retry protection

**Change (owner-approved):** the claim is now the single atomic decision point for whether a Guided Boost
issue POST may happen. It is identical in the in-memory and Postgres repositories.
- **Claimed** only for a fresh row, or a row whose last attempt was a clean definite rejection (`failed`,
  sticky `uncertain` = false) under `ISSUE_REDELIVERY_MAX_ATTEMPTS`.
- **Otherwise refused with a reason:** `sent`, `in_flight` (live lease), `uncertain`, or `exhausted`.
- **An expired or crashed `claimed` row is never reclaimed.** The claim converts it to `uncertain`
  (Postgres uses a guarded `UPDATE`; when two workers race, the loser's `WHERE` re-check makes it a no-op).
- `abandonIssueDelivery` and `releaseIssueDeliveryLease` now act only on a row that is still `claimed`.
  A slow holder's late 4xx therefore cannot downgrade an `uncertain` row, while a late success still
  records `sent`. This guard is defense in depth: the sticky flag already blocks a re-send in that race,
  so no test fails if the guard alone is removed.

**What the caller and agent see:**
- `submitIssue` returns a new `outcome: 'uncertain'`, both for an attempt that itself failed
  uncertainly and for a suppressed retry (`suppressed: true`, `deduplicated: true`). It records
  `ISSUE_RETRY_SUPPRESSED` with `reason: uncertain_prior_attempt`.
- An exhausted same-call retry returns `failed` + `suppressed`, with `reason: attempts_exhausted`.
- The `log_issue` tool answers `delivery: 'unconfirmed'` with an honest message ("passed to our team …
  no need to repeat it") and never claims an alert was sent.
- `ISSUE_POSSIBLE_DUPLICATE` is no longer emitted. It is kept as a legacy name for historical trace rows.
- **Preserved:** re-sends after a definite rejection (now under the shared attempt cap), dedup of a
  sent or in-flight issue, and independent delivery of a different issue in the same call.

**Tests:**
- One pre-existing test was **changed on purpose** to the new rule: `issue.service.test.ts`
  "never re-sends after an API timeout". The other 8 pre-existing issue tests pass **unmodified**.
- In `issueRedelivery.test.ts`:
  - sequential (3 retries) and concurrent (5 simultaneous retries) same-call cases for **timeout, 5xx,
    unreadable body, transport error and an unexpected throw**, each asserting zero extra POSTs;
  - a concurrent first attempt that then times out;
  - the sweep never resends a suppressed issue, and a different issue still sends;
  - definite retry still succeeds and stops at the cap; a sent issue still dedups;
  - an expired claim met by a same-call retry before any reap;
  - the claim model matrix, including the slow-holder race.
- In `inboundFlow.test.ts`: the real signed `log_issue` tool path repeated 3× after a timeout or 5xx
  (one Guided Boost request, honest reply), and a definite rejection retried and confirmed.

### B. Independent-connection concurrency on real PostgreSQL

**Environment:**
- A disposable local **PostgreSQL 17.12** server from `embedded-postgres`, bound to 127.0.0.1 and
  non-persistent, run from the scratchpad.
- **Production Neon was not touched.** The machine also has your own `postgresql-x64-18` Windows
  service; it was **not used or modified**.
- Migrations `0001`–`0005` were applied by the project's own `runMigrations()`, run **twice
  concurrently**; the advisory lock serialised them and each file applied exactly once.
- 8 workers, each owning a dedicated `pg.Client`, i.e. its own backend (distinct `pg_backend_pid`s
  asserted). The **unmodified** repository and services were routed to each worker's connection.

**Results, 16/16:**
- **Only one worker can claim:**
  - fresh row, 8 connections × 40 rounds: exactly one claim per round;
  - definitely-failed row, 8 × 40 reclaim rounds: exactly one winner per round;
  - **lock proof:** B was observed in `pg_stat_activity` with `wait_event_type = 'Lock'` on A's
    uncommitted claim, and stood down (`in_flight`) on COMMIT;
  - A's backend killed mid-claim with `pg_terminate_backend`: its transaction aborted and the waiting
    worker then claimed cleanly (`attempts = 1`).
- **No concurrent double-send:**
  - 8 workers ran `submitIssue` with a 400 ms in-flight POST: **1 Guided Boost POST**;
  - 2 sweeps plus an in-call retry on separate connections: **1 POST**;
  - after an in-call timeout, 7 concurrent same-call retries sent **0** more; after a 5xx or an
    unreadable body, sequential retries sent **0**.
- **Recovery cannot reclaim a live lease:** 7 concurrent claimers, the sweep and the reaper were all
  refused or no-ops; the row (status, attempts, `claimed_at`) was byte-for-byte unchanged.
- **An expired or crashed lease becomes uncertain, not re-sendable:**
  - the claimer's backend was killed after commit, then 8 later claimers raced: all were refused
    `uncertain` and the row became `uncertain` with attempts still 1. The sweep did not resend it and a
    claim an hour later was still refused;
  - 5 untouched stale claims were reaped **exactly once** in total by 8 concurrent reapers;
  - slow holder: a late 4xx cannot downgrade the row, and a late success still wins.
- **Definite rejection stays eligible for bounded retry:** 8 workers raced each round, with at most one
  winner per round; it stopped at exactly `MAX_ATTEMPTS` with every worker refused `exhausted`. The
  sweep redelivers a clean 429 exactly once from another connection.

**Mutation check on the real server:**
- B-M1, a claim that reclaims any non-sent row, failed **12/16**.
- B-M2, with no expired → `uncertain` conversion, failed exactly the **2** expired-lease tests.

**Harness incident, disclosed:** my first run created the throwaway cluster inside the **project** folder
(`InboundAICallAgent/data/l7verify`), because I passed a relative data path and launched from the project
directory. It was then stuck behind a test bug of mine: I read a worker's backend PID after that worker
had started a blocked query, and a `pg.Client` runs one query at a time. I verified the folder was solely
mine (created at run start, untracked, nothing else inside) and removed it; `git status` is clean of it.
I also confirmed no orphan server remained. The harness now uses an absolute scratchpad path,
error-tolerant clients, a rollback in `afterEach` and a `lock_timeout`, so a single failing test cannot
cascade. The server log of the final run shows **no crash or restart**: its only `FATAL` lines are the
two deliberate terminations.

**Still not covered:** Neon's own pooler (PgBouncer, transaction mode) was not reproduced. The claim
uses only single statements (no session state), so it is pooler-compatible by construction, but that
was not executed. These harnesses live in the scratchpad (`pgserver/`, `pgverify/`), not in the repo or
CI; adding a real-Postgres CI job is a recommended follow-up.
