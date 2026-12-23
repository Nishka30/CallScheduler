# Architecture & Dependency Map — TravelCallSetup platform

> Reliability-engineering baseline. Covers all three deployed services and the four
> external integrations. CallScheduler sections are from direct source reads;
> InboundAICallAgent and Watchdog sections are from a read-only inventory pass and
> are marked where a claim has not yet been re-verified line-by-line in the deep pass.
>
> **Placement note:** these six `docs/reliability/*` deliverables live in the
> CallScheduler repo as the platform hub (it physically contains `watchdog/`).
> InboundAICallAgent code fixes + regression tests are committed to the inbound repo
> and cross-referenced from `fixes-and-regression-tests.md`.
>
> Baseline test state at the start of this exercise (all executed): CallScheduler
> **1006** pass (67 files), watchdog **102** pass (11 files), InboundAICallAgent
> **169** pass (14 files) — **1277 green**.

## 1. Services, repos, deploys

| Service | Repo | Render service | DB (Neon) | Persistence | Role |
|---|---|---|---|---|---|
| CallScheduler | `Nishka30/CallScheduler` | `srv-dbfgs8q9lscs73a3q56g` (singapore) | `hidden-resonance-13968346` | Prisma migrations | Outbound AI calling (poll + GB queue) |
| InboundAICallAgent | `davidurmann-alt/InboundAICallAgent` | `srv-dbutqmuk1f9s73alnqe0` (oregon) | `wispy-art-07654907` | Raw-SQL migrations | Inbound AI calling + CRM delivery |
| Watchdog | `Nishka30/CallScheduler` (`watchdog/`) | `srv-dcie864ipgvc738qbpsg` (oregon) | none (in-memory) | — | Monitoring / alerting |

Master safety switches (outbound): `RETELL_CALLING_ENABLED` gates every external dial
and is checked first in the orchestrator; `CALLER_QUEUE_ENABLED` gates the queue worker.
Both are currently OFF in production (calling disabled).

## 2. Outbound — CallScheduler

### 2.1 Entities & state machines

**`LeadProcessing`** (`lead_processing`) — one row per lead; `ProcessingStatus`:
`PENDING → ELIGIBLE → PROCESSING → CALLING → {COMPLETED | FAILED | RETRY_PENDING}`,
plus `SKIPPED` / `NEEDS_REVIEW` (off-ramps). Concurrency token `version`; claim columns
`claimedAt/claimedBy`. Every transition is a version-guarded (or status-guarded) CAS.

**`CallRecord`** (`call_records`) — one row per call attempt; `CallStatus`:
`PENDING → INITIATED → IN_PROGRESS → {COMPLETED|FAILED|NO_ANSWER|BUSY|CANCELED}`, plus
`UNKNOWN`. Unique `retellCallId` makes webhooks idempotent. **Partial unique index**
`call_records_active_leadId_key ON (leadId) WHERE status IN (PENDING,INITIATED,IN_PROGRESS,UNKNOWN)`
= at most one active attempt per lead.

**`LeadLifecycleEvent`** (`lead_lifecycle_events`) — append-only, non-PII audit trail.
**`IntegrationCursor`** — poll watermark (advanced only after a page is durably recorded).
**`AppointmentRecord`** — local mirror of a booked appointment (unique `appointmentId`).

### 2.2 Double-dial defense (two independent DB-enforced layers)

1. **Claim serialization** — `claimEligibleLead`/`markCalling` CAS on `(id, status, version)`;
   exactly one worker reaches the dial step. Once `CALLING`, `requeueForRetry` refuses the row.
2. **Active-attempt uniqueness** — `recordCallAttempt` check-then-insert inside a transaction,
   backed by the partial unique index; a concurrent race collapses to one winner and the loser
   catches P2002 and resolves to the existing attempt (`created:false`).

Uncertain provider results (timeout/5xx) are left `CALLING` (never auto-redialled); a 429
requeues `CALLING→ELIGIBLE` (known not-placed); a pre-dial 4xx finalizes `FAILED`.
`src/services/callOrchestrator.service.ts`, `src/repositories/{leadProcessing,callRecord}.repository.ts`.

### 2.3 Webhook application (idempotent, order-independent)

`applyWebhookCallEvent` locks the row `FOR UPDATE`, then `computeSafeCallUpdate` merges with
no-downgrade status rank, terminal-state protection, write-once scalars, fuller-transcript-wins.
Unknown `call_id` → `unmatched` (never fabricates a lead link). DB errors rethrow → 5xx → Retell
retries (safe because idempotent). Terminal event finishes the lead (`completeCallingLead`, or
`scheduleRetryOrComplete` for no-answer); a late terminal resolves a reconciled lead
(`completeReconciledCall`). `src/services/retellWebhook.service.ts`.

### 2.4 Background sweeps (POLL worker and/or QUEUE worker)

| Sweep | Purpose | Redial risk |
|---|---|---|
| Call reconciliation Phase 1 | stuck `CALLING → NEEDS_REVIEW` (`call_unreconciled`) + CRM note | **Never redials** (uncertain) |
| Call reconciliation Phase 2 | stuck `PROCESSING → ELIGIBLE` (no dial was placed) | Safe (no call in flight) |
| Call reconciliation Phase 3 | ELIGIBLE backstop → orchestrator (POLL only; OFF for QUEUE) | Re-applies every gate |
| Retry sweep | due `RETRY_PENDING → ELIGIBLE` (POLL only) | Bounded by attempt cap |
| Status reconciliation / finalization / terminal-backfill | GB final-status delivery (QUEUE) | No call |
| Deadline monitor | one-shot `call_in_progress` near `callBeforeAt` (QUEUE) | No call |
| Queue health | privacy-safe counts + threshold alerts (log-only) | — |

Worker loop: self-rescheduling timer, in-flight guard (no overlap), bounded exponential
backoff, graceful stop, every sweep error-contained. `src/services/callerQueueWorker.service.ts`.

### 2.5 HTTP surface

`/health`, `/health/worker`; `/ops/queue-metrics` + `/ops/historical-metrics` (secret-gated,
read-only, counts); `/webhooks/retell/*` (signature-verified); `/calls` + `/leads` read APIs (auth);
`/leads/:id/trace` (read-only).

## 3. Inbound — InboundAICallAgent  *(inventory pass; verify in deep pass)*

### 3.1 Tables (raw-SQL migrations 0001–0004)

| Table | Key | Role |
|---|---|---|
| `inbound_calls` | PK `id`; **UNIQUE `retell_call_id`** | scalar call state + `collected_info`/`errors` JSONB + delivery markers (`crm_updated_at`, `call_record_sent_at`, `crm_delivery_claimed_at`) |
| `call_events` | PK identity; FK → `inbound_calls(id)` | lifecycle/audit timeline |
| `processed_events` | **composite PK `(retell_call_id, event_key)`** | idempotency ledger (`INSERT … ON CONFLICT DO NOTHING`) |
| `inbound_issue_deliveries` | **composite PK `(retell_call_id, signature)`** | per-call issue dedup ledger (claim/CAS) |
| `_migrations` | PK `name` | migration ledger |

Migration runner: advisory lock `727413`, each file in its own `BEGIN/COMMIT`, fail-loud at boot
(`process.exit(1)`). Leads/persons/appointments live only in Guided Boost.

### 3.2 Flows & reliability mechanisms

- **Endpoints:** `POST /webhooks/retell/` (lifecycle + `call_inbound`), `POST /webhooks/retell/functions`
  (10 tools), `/health`, `/health/ready`. Raw-body HMAC-SHA256 verify + replay window (default 5 min);
  fail-closed (`misconfigured` 503 / `unauthorized` 401).
- **Idempotency:** `processed_events` gates `call_started`/`call_ended` whole and the `call_analyzed`
  audit row; `advanceStatus` SELECT…FOR UPDATE + `CALL_STATUS_RANK` prevents late/duplicate downgrade.
- **CRM delivery:** persisted completion markers (`crmUpdatedAt`, `callRecordSentAt`) + lease claim
  (`crmDeliveryClaimedAt`); at-least-once across crash; stale-lease reclaim records
  `CRM_NOTE_POSSIBLE_DUPLICATE`; 60s recovery sweep re-drives pending (end-of-call note/call-record only).
- **Issue dedup:** `issueSignature(kind,urgency,normalizedText)`; `claimIssueDelivery` CAS;
  uncertain failure → release lease (at-least-once); definite non-delivery → abandon (clean retry).
- **Server-side call binding:** tools bind the call from `call.call_id`; model-supplied `lead_id` is a hint only.
- **Brand mapping:** `INBOUND_BRAND_NUMBERS` (`<e164>=<brand>`) resolved **once from `to_number`**, persisted;
  miss → default brand + WARN (never silently wrong).

### 3.3 Guided Boost CRM — consumed contract

Base `GUIDED_BOOST_BASE_URL`; reads send `X-Lead-API-Key`; writes add `X-Agent-Email`/`X-Agent-Name`.
Retryable: timeout, network, 5xx, 429 (Retry-After honored, cap 60s). Permanent: 4xx/401/403/404,
non-JSON body, schema mismatch. `redirect:'error'` (SSRF-safe). Interactive callers override to
`maxRetries:0` to bound dead-air. `create_lead`/`update_lead` are **gated off** (`LEAD_WRITE_ENDPOINTS_CONFIRMED=false`)
and throw `unsupported` with no network call. `/api/crm/search` contract is explicitly unverified and
appears unused by the live identify path.

## 4. Watchdog  *(inventory pass; verify in deep pass)*

4 **scored** probes → `evaluate` (pure) → `IncidentTracker` (debounce `CONSECUTIVE_FAILURES_CRIT`,
correlation `calling_stopped`, dedup) → email dispatch + dead-man-switch ping. State is **in-memory**
(restart resets streaks/incidents). `/health` returns 200 only when the last loop completed OK.

| Probe | Source | Scored? | On failure |
|---|---|---|---|
| `callscheduler_health` | `CALLSCHEDULER_HEALTH_URL` | yes | 5xx **and unreachable**→critical (FIX-5); 4xx→warn (body not inspected) |
| `inbound_health` | `INBOUND_HEALTH_URL` | yes | same as above |
| `gb_queue` | `GUIDED_BOOST_BASE_URL/api/caller/queue` | yes | read-fail→**warn**; malformed body→depth 0 |
| `worker_heartbeat` | `CALLSCHEDULER_WORKER_URL` | yes | running=false→critical; stale→warn/critical |
| `ops` | `/ops/queue-metrics` | **no (display-only)** | "unavailable"; never alerts |
| `historical` | `/ops/historical-metrics` | **no (display-only)** | "unavailable"; never alerts |

Alert transport: SMTP, else `LogMailer` (logs only, no delivery) when unconfigured. Dead-man switch
pings `DEAD_MANS_SWITCH_URL` after each completed loop (reports the watchdog, not the business).

## 5. External dependencies — failure-edge summary

| From → To | On failure | Contained? |
|---|---|---|
| CallScheduler → Lead API | read fail → `lead_unavailable`, lead left for backstop | yes |
| CallScheduler → Retell (dial) | uncertain→CALLING (reconcile); 429→requeue; 4xx→FAILED | yes |
| CallScheduler → Retell (webhook in) | unknown id→unmatched; DB error→5xx→retry | yes |
| CallScheduler → Postgres | CAS no-ops / throws → sweep retries | mostly |
| Inbound → Guided Boost | retry class vs permanent class; interactive bounded | yes (but F2: in-call inquiry/issue not swept) |
| Inbound → Postgres | pool errors swallowed; per-query surfaces to caller | partial |
| Watchdog → services | probe returns observation, never throws | yes (but under-alerts: F5) |
| Watchdog → SMTP | retry next cycle; unconfigured → log only | partial (F5) |

## 6. Known single points of failure / structural risks

- **Watchdog is a single in-memory instance** — restart resets incident/alert state; if it dies, only
  the external dead-man switch remains, and that reports the watchdog's own liveness, not the business.
- **Email is the only business-alert channel** — a persistent SMTP outage pages no one while `/health`
  stays 200.
- **Guided Boost CRM** is a shared dependency of both calling services and the watchdog's keystone signal.
- Several write endpoints (CRM notes, issues) are **non-idempotent** at the provider; dedup is best-effort
  client-side (correctly never claims exactly-once).

See `failure-scenario-matrix.md` for the enumerated scenarios and `systemic-findings.md` for the ranked gaps.
