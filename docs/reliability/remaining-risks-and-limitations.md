# Remaining Risks & Limitations

> What is NOT fully closed, what is unverifiable here, and what needs your approval or external
> coordination. Updated as the deep passes proceed. "Unverified in this exercise" means no executed
> test proves it end-to-end (code-reading only), per the honesty rule.
>
> **Phase 3 (2026-12-23) supersedes the open items below where they overlap** — see
> [`../platform-excellence/final-readiness-report.md`](../platform-excellence/final-readiness-report.md) and the master
> [`findings-register.md`](../platform-excellence/findings-register.md) (new HIGH fixes: SEC-1..3, BOOK-1..3, DB-1,
> MON-2; new production blocker: MON-1 — production Watchdog alerts are log-only).

## Needs your approval before deploy

- **Enable `LEAD_ORPHAN_REAP_ENABLED`** (FIX-1). Implemented + tested, inert by default. Recommended:
  deploy OFF first (observability), confirm orphan count ~0, then enable. A reaped lead's deliberate
  retry may be the lead's second call (first outcome genuinely unknown) — surface in the operator runbook.
- **Watchdog hard-down → critical (FIX-5).** Behavior change: once deployed, a *sustained* unreachable
  CallScheduler/Inbound will **page** where it previously produced a silent `warn`. This is the intended
  correctness fix (a down service should page) and is flapping-safe via the existing consecutive-failure
  debounce, but it widens the paging surface — e.g. a *planned* full outage will now alert. No config
  change needed (`ALERT_ON_WARN` untouched). Awareness item, not a code blocker.
- **Inbound F1/F2/F4 fixes** are inert-safe (prevent a duplicate / recover a lost lead / preserve metadata;
  none place a call or send anything new) but are **not yet committed or deployed** — they land with your
  go-ahead alongside the normal deploy path (origin remote + `trigger_deploy`, since the auto-deploy webhook
  is dead on the moved repo).
- **Inbound L7 (FIX-6) carries a schema migration** (`0005_issue_redelivery.sql`, which runs at boot).
  It is additive and verified on real Postgres. Once deployed, the sweep will **re-send** issues whose
  in-call delivery was *definitively rejected* (each re-send can email an agent), and only those.
  Uncertain ones are never re-sent. Deploy with your approval. A Neon branch snapshot before the first
  deploy is recommended, as with any migration.

## Open findings not yet fixed (see systemic-findings.md)

- **F1** ✅ **FIXED (FIX-2)** — in-call duplicate-booking guard added to `bookTool`. Inert-safe (only
  prevents a second booking). Not yet committed/deployed.
- **F2** ✅ **FIXED (inquiry half, FIX-3)** — `sweepFailedInquiries` re-drives FAILED inquiries idempotently
  (idle-gated, 24h max-age). Not yet committed/deployed (DB- + flag-gated backstop).
  **Issue (`log_issue`) redelivery remains open — see L7 below.**
- **F4** ✅ **FIXED (FIX-4)** — lifecycle field writes now precede the one-shot mark (mirrors
  `handleCallAnalyzed`); start/end metadata survives a crash-window retry. Inert-safe. Not yet committed/deployed.
- **F5** ⚙️ **PARTIALLY FIXED (FIX-5)** — hard-down (unreachable) now grades `critical` (debounced) so a
  sustained full outage pages, and the false "stuck calls are critical" dashboard text is corrected.
  **Still open:** HTTP-200 taken as business-healthy (body not inspected — structural, see L2), and
  scoring stuck/CRM-failure metrics into paging (needs owner thresholds — see F5 residual below). The
  severity change widens the paging surface on deploy — owner awareness item (see "Needs your approval").
- All **178 inbound** + **103 watchdog** + **1013 CallScheduler** package tests green after the above.
- Lower-tier **L1–L6** (inbound tool replay dedup; readiness reachability; issue possible-duplicate email
  observability; analyzed-before-ended duration; watchdog SMTP/dead-man/SPOF; `/api/crm/search` confirm-or-remove).
- **F5 residual — score ops/stuck/CRM-failure metrics into paging.** Today these `ops` metrics are
  display-only; FIX-5 made the dashboard honest about that but did not add scoring. Adding it needs
  owner-agreed warn/crit thresholds (stuck-calling count, reports-failed count) and a new scored signal
  wired into `evaluate()` — a new paging source, so an owner decision, not an autonomous change. MEDIUM.
- **L7** ✅ **FIXED for definite failures (FIX-6)** — durable `log_issue` redelivery via migration `0005`
  plus `sweepFailedIssues`. Verified by 208 inbound tests and 12/12 on real Postgres (PGlite). Not yet
  committed or deployed.
  **Residual, bounded by the CRM contract:** Guided Boost's issue endpoint has **no idempotency key**, so
  an issue whose delivery outcome is **uncertain** (timeout, 5xx, unreadable body, crashed mid-POST)
  **cannot be safely auto-retried**. Such issues are held in a terminal `uncertain` state, counted and
  logged as a WARN for manual verification in Guided Boost. They are **not paged** (that is F5-c).
  - **Recommended permanent fix:** ask Guided Boost to support an idempotency key on
    `POST /api/caller/inbound/issues`, for example honoring a client-supplied `(call_id, signature)` and
    returning the existing issue on a repeat. Uncertain deliveries could then be retried safely.
  - ✅ **Closed (FIX-7, owner decision):** an uncertain delivery is now never re-sent automatically,
    including a same-call `log_issue` repeated by the agent. It is suppressed with
    `ISSUE_RETRY_SUPPRESSED` and the agent gets an honest "passed on, no need to repeat" reply.
  - ✅ **Concurrency verified on a real PostgreSQL 17.12 server** with 8 independent connections
    (16/16): one claimer per row, no concurrent double-send, live leases never reclaimed, expired leases
    become `uncertain`, and definite rejections are retried within the cap. **Not reproduced:** Neon's
    PgBouncer transaction pooling (the claim uses only single statements, so it is compatible by
    construction, but this was not executed). The real-PG harnesses live outside the repo and CI;
    adding a CI job that runs them is a recommended follow-up.

## Cannot be verified from here (require live/owner coordination)

- **End-to-end calling** — no real call is placed (hard safety constraint). The outbound double-dial
  invariant is proven by unit/concurrency tests + the DB index, not by a live double-dial attempt.
- **Guided Boost contract** — exercised against mocks and the client's own classification; the live GB
  responses (exact status codes, body shapes, 409/429 behavior, the `/api/crm/search` param) are not
  verified against the real service here. `create_lead`/`update_lead` are gated off pending confirmation.
- **Retell live behavior** — tool/webhook contract is validated against the backend schema and via the
  playground; real duplicate/out-of-order delivery and signature timing are not exercised live.
- **Published-vs-draft Retell config** — both brand agents show `is_published:false` while their bound
  numbers serve the current (applied) version; resolving this and the authorised staged inbound tests are
  owner-coordinated (see `InboundAICallAgent/docs/inbound-staged-test-plan.md`).
- **Production env values** — Render returns names only; `INBOUND_BRAND_NUMBERS` and secrets are confirmed
  by the owner, not readable here.

## Structural limitations (documented, accepted unless you want them changed)

- **Watchdog is a single in-memory instance** (SPOF); restart resets incident/alert state; email is the
  only business-alert channel; the dead-man switch reports the watchdog's liveness, not the business.
- **Non-idempotent CRM writes** (notes, issues) — dedup is best-effort client-side; the system correctly
  never claims exactly-once where the provider has no dedup key.
- **No cross-service transaction** — calling services and the CRM are eventually consistent via durable
  intents + sweeps; a window of "recorded locally, not yet in CRM" is expected and bounded, not eliminated.

## Standing operational items (owner)

- Rotate the Retell API key previously pasted into the session.
- Run the authorised staged inbound tests per the staged test plan, then publish both agents.
