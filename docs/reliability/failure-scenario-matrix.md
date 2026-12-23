# Failure & Scenario Matrix

> One row per important scenario from the mandate (Phase 2 A–E). Columns: expected behavior →
> current handling (with evidence) → existing automated coverage → gap/finding. "✓ test" names a
> real test file in the suite; "—" = no direct coverage found; a finding id (F#/L#) links
> `systemic-findings.md`. CallScheduler rows are from direct reads; Inbound/Watchdog rows that are
> not yet line-verified are marked *(inv)* and will be confirmed in the deep pass.

## A. CallScheduler — outbound processing

| # | Scenario | Expected | Current handling (evidence) | Coverage | Gap |
|---|---|---|---|---|---|
| A1 | Duplicate lead ingestion | second ingest is a no-op | unique `leadId`; `ensureProcessingRecord`/`ingestQueueLeadProcessing` P2002→read | ✓ leadProcessing.repository, callerQueueBatch.service | — |
| A2 | Batch at max size | bounded, all recorded | batch schemas enforce size; cursor advances only after full page | ✓ callerQueueBatch.schemas, leadPolling | verify max-size bound in deep pass |
| A3 | Empty/malformed/partial batch | reject bad, keep good | zod schemas per row | ✓ callerQueue*.schemas | — |
| A4 | Two workers, same lead | one wins | claim CAS on `(id,status,version)` | ✓ concurrency, callRecord.repository | — |
| A5 | Concurrent dispatch + reconciliation | no double action | version/status-guarded CAS throughout | ✓ concurrency, callReconciliation | — |
| A6 | Crash before dispatch (in PROCESSING) | requeue, no call | `requeueStuckProcessing` PROCESSING→ELIGIBLE, un-counts attempt | ✓ callReconciliation | — |
| A7 | **Crash after provider accept, before persist** | no double-dial; attempt resolvable | lead→NEEDS_REVIEW (never redial); **CallRecord orphan PENDING/null never reaped** | partial | **F3** |
| A8 | Retell timeout / uncertain | leave CALLING, reconcile | `handleDialFailure` uncertain→stays CALLING | ✓ callOrchestrator, retellErrors | — |
| A9 | Retell 429 + Retry-After | requeue ELIGIBLE, honor backoff | `requeueRateLimitedCall` + clamp | ✓ callOrchestrator, placeCall, retellErrors | — |
| A10 | Retell 4xx / malformed | finalize FAILED (no retry) | pre-dial refusal → `completeProcessing(FAILED)` + note | ✓ placeCall, retellErrors | — |
| A11 | Retry exhaustion | COMPLETED at cap | `scheduleRetryOrComplete` cap → COMPLETED | ✓ retrySweep, leadProcessing.repository | — |
| A12 | Expired offer / hold lapses | do not dial late | double hold re-check (steps 5 & 6b) before claim | ✓ callOrchestrator, callWindow | — |
| A13 | Lead becomes ineligible mid-flight | re-check fresh detail | fresh `getLead` + re-run eligibility/CRM gate before claim | ✓ callOrchestrator | — |
| A14 | Stuck CALLING | surface for review, no redial | `reconcileStuckCalling` → NEEDS_REVIEW + note | ✓ callReconciliation, statusReconciliation | (A7 orphan aside) |
| A15 | Reconciliation races active worker | CAS no-op loser | all reconcile transitions version/status-guarded | ✓ callReconciliation | — |
| A16 | Duplicate webhook delivery | idempotent no-op | `applyWebhookCallEvent` merge; `completeCallingLead` status-guarded | ✓ retellWebhook, callRecord.repository | — |
| A17 | Out-of-order webhook | no-downgrade merge | status rank + terminal protection + write-once | ✓ retellWebhook, callRecord.repository | — |
| A18 | Late event downgrading terminal | refused | `TERMINAL_STATUSES` guard + UNKNOWN floor | ✓ callRecord.repository | — |
| A19 | DB failure during transition | throw → 5xx → retry (safe) | webhook rethrows; secondary effects contained | ✓ retellWebhook | — |
| A20 | Restart mid-work | resume, no loss | persistent state + sweeps re-pick | ✓ shutdown, callReconciliation | — |
| A21 | **Prove no active double-dial** | invariant holds | two DB layers + uncertain-stays-CALLING | ✓ concurrency, callRecord.repository, callOrchestrator | add explicit property/race test (see release checklist) |

## B. InboundAICallAgent — inbound processing  *(inv — confirm in deep pass)*

| # | Scenario | Expected | Current handling (evidence) | Coverage | Gap |
|---|---|---|---|---|---|
| B1 | Unknown caller, no id | treat as new/unknown | `identifyCaller` degrade-to-unknown | ✓ callerIdentification | — |
| B2 | Unknown phone, then email | re-identify by email | `identify_caller` optional `email` → re-identify | ✓ inboundTools, callerIdentification | — |
| B3 | Existing guest by phone | gated existing-guest flow | `recommended_flow` server-derived | ✓ inboundFlow, inboundTools | — |
| B4 | Existing guest only after email | re-identify, route booking | email re-identify + `verifiedByPhone` gating | ✓ inboundTools | — |
| B5 | Existing booking enquiry | existing-booking flow, no new lead | `hasBooking`→`existing_booking` | ✓ inboundFlow | — |
| B6 | Existing lead `created:false` | adopt lead, no dup | `on_existing_lead` adopts `lead_id` | ✓ inquiry (service) | — |
| B7 | Existing lead, no lead id | adopt nothing (safe) | omitted `lead_id` → no adopt | ✓ inquiry | — |
| B8 | New enquiry | create inquiry | `submitInquiry` | ✓ inboundTools, inboundFlow | — |
| B9 | Urgent issue | escalate, dedup | `log_issue` + issue ledger | ✓ issue.service, inboundTools | — |
| B10 | Repeated urgent (same call) | no duplicate | `claimIssueDelivery` CAS | ✓ issue.service | — |
| B11 | Different issues (same call) | both delivered | distinct signature | ✓ issue.service | — |
| B12 | Same issue (different calls) | both (different call) | PK `(retell_call_id,signature)` | ✓ issue.service | — |
| B13 | Simultaneous issue submits | one wins, other dedup | claim CAS | ✓ issue.service | — |
| B14 | Webhook delivered multiple times | idempotent | `processed_events` ledger | ✓ inboundWebhook | — |
| B15 | Webhooks out of order | monotonic status | `advanceStatus` rank | ✓ inboundWebhook | — |
| B16 | Call ends before CRM delivery | durable, swept | markers + 60s sweep | ✓ crmDelivery.service | — |
| B17 | Crash after CRM accept, before confirm | at-least-once, possible-dup flagged | markers after 200 + lease reclaim → `CRM_NOTE_POSSIBLE_DUPLICATE` | ✓ crmDelivery.service | — |
| B18 | CRM unavailable (note) | retry class vs permanent | GB error classification | ✓ guidedBoost/client | — |
| B19 | CRM auth failure | permanent, surfaced | 401/403→`auth` permanent | ✓ guidedBoost/client | — |
| B20 | Invalid tool arguments | reject | per-tool zod schemas | ✓ inboundTools | — |
| B21 | Unknown brand / number | default + WARN | `resolveBrand` miss → default + warn | ✓ brand | — |
| B22 | Booking w/o enough info | refuse | booking validates before write | ✓ booking | — |
| B23 | Availability changes mid-booking | re-validate slot | slot re-check before write | ✓ booking | — |
| B24 | Booking response missing appt id | treat as failure | success only when GB returns appointment | ✓ booking | — |
| B25 | Existing booking → new-enquiry flow | never | routing precedence | ✓ inboundFlow | — |
| B26 | **Duplicate booking (same call)** | idempotent | **FIXED (FIX-2):** in-call CONFIRMED-booking guard returns existing appt | ✓ inboundTools | **F1 ✓** |
| B27 | **Failed in-call inquiry** | durable + redelivered | **FIXED (FIX-3):** `sweepFailedInquiries` re-drives FAILED inquiries | ✓ crmDelivery | **F2 ✓** |
| B27b | **Failed in-call issue (`log_issue`)** | durable + redelivered, never duplicated | **FIXED (FIX-6):** definite failures durably redelivered (0005 ledger payload + `sweepFailedIssues`); uncertain held for review and **never re-sent, same-call included (FIX-7)** — GB has no idempotency key | ✓ issueRedelivery + inboundFlow + PGlite + **real PG 17 multi-connection (16/16)** | **L7 ✓ (definite) / uncertain = contract-bound** |
| B28 | **Lifecycle mark-before-write crash** | no metadata loss | **FIXED (FIX-4):** writes+advance before mark; audit rows gated | ✓ inboundWebhook | **F4 ✓** |

## C. Guided Boost CRM integration  *(inv)*

| Aspect | Current (evidence) | Gap |
|---|---|---|
| Auth headers | `X-Lead-API-Key` (read), `X-Agent-Email/Name` (write) | — |
| Status handling | 5xx/429/timeout/network retryable; 4xx/401/403/404 permanent | — |
| Retry-After | parsed (s or HTTP-date), cap 60s | — |
| Empty/invalid JSON | empty→success(null); non-empty unparseable→`contract` permanent | verify empty-body assumption per endpoint |
| Duplicate submissions | inquiries dedup 30 min (provider); notes/issues non-idempotent | client-side dedup best-effort; F2 |
| Backwards compat | permissive zod boundary + extractors | — |
| `/api/crm/search` | contract unverified; appears unused by live path | **L6** confirm/remove |

## D. Retell integration

| Aspect | Current (evidence) | Gap |
|---|---|---|
| Outbound (CallScheduler) | dial with idempotency key; signature-verified webhooks; uncertain/429/4xx classified | — |
| Inbound tool/webhook contract | raw-body HMAC + replay window; server-side call binding | contract-vs-backend test exists (agentConfigDocs) |
| Published vs draft config | both brand agents applied, `is_published:false`; numbers serve current version | operational (not code) — staged tests then publish |
| Duplicate/out-of-order events | idempotent both services | — |

## E. Watchdog  *(cited inventory)*

| # | Should detect | Current | Gap |
|---|---|---|---|
| E1 | Service unavailable | **FIXED (FIX-5):** unreachable → critical (debounced); pages when sustained | **F5 ✓** |
| E2 | App health (business) | HTTP 200 only, body not inspected | **F5** |
| E3 | Worker heartbeat | `worker_heartbeat` running/stale → critical/warn | ✓ |
| E4 | Stale queue activity | `gb_queue` depth/age/past-deadline | ✓ (read-fail only warn) |
| E5 | GB auth failure | read fail → warn (keystone can go dark) | **F5/L5** |
| E6 | GB endpoint failure | warn | **F5** |
| E7 | DB connectivity | not directly probed (only via /health 200) | **F5** |
| E8 | Missing historical metrics | display-only "unavailable" | display-only |
| E9 | Stale monitoring data | dashboard STALE banner | ✓ |
| E10 | Monitoring process failure | external dead-man switch (watchdog liveness only) | **L5** |
| E11 | Dead-man switch failure | ping failure logged, no retry/escalate | **L5** |
| E12 | Alert delivery failure | SMTP retry next cycle; unconfigured → log only | **F5/L5** |
| E13 | Stuck calls / CRM failures | **dashboard text corrected (FIX-5);** scoring into paging still deferred (owner thresholds) | **F5 residual** |

## Failure-injection coverage to add (Phase 3)

Deterministic tests, per finding: F3 orphan reaper/observability (DB-backed), F1 duplicate-booking replay,
F2 in-call inquiry/issue redelivery, F4 lifecycle crash-window transaction, F5 watchdog
unreachable→critical + stuck-metric scoring + dashboard-text correction. Crash-window tests assert
interruption *before and after* each external side effect and each local persistence step.
