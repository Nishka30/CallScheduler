# Phase 3 Deployment & Rollback Plan

> Prepared 2026-12-23; **revised 2026-12-23 (operational-risk closure)** — re-verified against the exact working
> trees and live deploys; adds dual-key Retell verification, nodemailer 11, DB-timing instrumentation, the Inbound
> readiness bound, verified pooling, and the exact commit plan (§12).
> **Planning document — nothing has been deployed, pushed, committed or migrated.**
> Every production fact below was verified **read-only** on 2026-12-22 20:20–20:30 UTC (Render API/logs,
> Neon metadata and read-only SQL). No credential was read or printed.
> Companion checklists: [Retell key rotation](checklist-retell-key-rotation.md) ·
> [Alert channel](checklist-alert-channel.md) · [Render health checks](checklist-render-health-checks.md) ·
> [Staging verification](checklist-staging-verification.md) ·
> [C1–C11 thresholds (for approval)](paging-thresholds-for-approval.md) ·
> [Latency & pooling evidence](latency-and-pooling-evidence.md) ·
> [G3 production data checks](checklist-g3-production-data.md) ·
> [Deployment risk register DR-1…DR-8](findings-register.md#deployment-risks-dr-1dr-8).

## 1. Verified starting point

| Item | Verified value |
|---|---|
| CallScheduler repo | `master` = origin = `8874c54` (0/0). Render CS live `8874c54` (`dep-dcio7pu8bjmc73der6pg`). Render Watchdog live `81b7443` (`dep-dcio3i8u01pc73eo0ntg`) |
| Inbound repo | `master` = `bc52997` on BOTH `Nishka30/…` (local origin) and `davidurmann-alt/…` (Render source) — same repo via redirect. Render Inbound live `af2e55d` (`dep-dckesmjl550s739djif0`); `bc52997` is docs-only |
| Auto-deploy | Render reports `autoDeploy: yes`, trigger `commit`, branch `master` on **all three** (re-read 2026-12-23). CS: deploys **every** commit (rootDir `""`). Watchdog: only when `watchdog/` changes (rootDir `watchdog/`). Inbound: source repo `davidurmann-alt/InboundAICallAgent`; `bc52997` (pushed) did **not** deploy, so the webhook appears dead → **treat a push as a possible deploy anyway**, and use `trigger_deploy` if none starts within 2 min |
| Databases | PostgreSQL **18.7** on both. CS: Neon `hidden-resonance-13968346`, branch `production` (`br-wild-field-aei9qkdu`), **us-east-2**. Inbound: `wispy-art-07654907`, `production` (`br-damp-tooth-a1sbbasq`), **ap-southeast-1** |
| Backups | **0 snapshots** in either project. Inbound has an old branch `backup-2026-12-18`. Point-in-time restore window = **24 hours** (`history_retention_seconds: 86400`) |
| CS migrations | 12 applied, 0 failed/rolled back; latest `20261115110959_status_report_reason` = local latest. **Phase 3 adds none** |
| Inbound migrations | `0001`–`0004` applied; `inbound_issue_deliveries` exists with **0 rows**; 0 of 5 `0005` columns present → `0005` applies fresh |
| Inbound data at risk on deploy | failed inquiries redeliverable now: **0** (1 historical, from **2026-11-22**, outside the 24h window — re-verified 2026-12-23 08:08 UTC); CRM deliveries pending: **0**; unresolved booking attempts: **0** |
| Render health checks | `healthCheckPath: ""` on all three |
| Alert delivery | Watchdog prod log `"email":false` → **log-only** |
| Pooled vs direct DB URL | **VERIFIED POOLED on both** (metadata only) — see §5 |

## 2. Change inventory → service → dependency

### CallScheduler repo (one push deploys CallScheduler; Watchdog only if `watchdog/` changed)

| Target | Runtime changes (in build) | Finding | Risk |
|---|---|---|---|
| **CallScheduler** | `src/config/env.ts`, `repositories/callRecord.repository.ts`, `services/callReconciliation.service.ts` | FIX-1 orphan reaper (behind `LEAD_ORPHAN_REAP_ENABLED`, default **false**) | Low: observability only while the flag is off |
| | `services/retellBookingFunction.service.ts` | BOOK-1 per-lead advisory lock + uncertain marker | Low: calling disabled; no schema change |
| | `controllers/health.controller.ts`, `services/workerStatus.service.ts`, `services/callerQueueWorker.service.ts` | MON-2 / SEC-4 `/health/worker` reports the caller-queue worker | **Behaviour change visible to the Watchdog** (see §6) |
| | `package-lock.json` (body-parser 2.4.0, qs 6.17.2) | DEP-1 | Low; full suite + real-PG green |
| | `package.json` (+ `embedded-postgres` devDep, `test:pg`, `verify`) | HARN-1 | Build only: Render's `npm ci --include=dev` will download the PG binary (slower build, no runtime effect) |
| **Watchdog** | `alerts/mailer.ts`, `core/evaluate.ts`, `dashboard/render.ts`, `loop.ts`, `probes/queueProbe.ts`, `server.ts` | FIX-5 hard-down critical, MON-3, MON-4 | Low; with alerting log-only, severity changes are only visible on the dashboard |
| **CallScheduler** (added 2026-12-23) | `integrations/retell/webhookVerify.ts`, `config/env.ts`, `controllers/retellWebhook.controller.ts`, `controllers/retellBookingFunction.controller.ts`, `services/retellWebhook.service.ts`, `services/retellBookingFunction.service.ts`, `server.ts`, `.env.example` | ROT-1 dual-key verification (`RETELL_API_KEY_PREVIOUS` + `_UNTIL`; unset = identical behaviour) | Low: no new var set → primary-only, as today. **Boot now fails** on an invalid rotation config (by design) |
| | `lib/prisma.ts` (Prisma `$allOperations` extension), `lib/dbTiming.ts`, `middleware/requestLogger.ts`, `app.ts` | PERF-4 per-request `dbQueries`/`dbMs` | **Medium-low: wraps every DB operation** (one `performance.now()` pair; `$on` handlers unchanged). Proven on real PG (model/raw/transaction + BOOK-1 suite green) |
| **Watchdog** (added 2026-12-23) | `package.json`/lock (nodemailer **6.10.1 → 11.1.0**, `@types/nodemailer` removed), `alerts/mailer.ts` (30 s send deadline, transport closed), `alerts/testEmail.ts`, `sendTestEmail.ts`, `config/env.ts` (`ALERT_TEST_EMAIL_TO`) | MON-1 prerequisites | Low while SMTP is unset (LogMailer path; nodemailer not loaded). Real v11 delivery proven against a local fake SMTP |
| Not deployed (repo only) | `tests/**`, `contracts/`, `scripts/load/`, `vitest*.config.ts`, `tsconfig.json`, `docs/**`, `.github/workflows/**` | — | **Pushing `.github/workflows/` starts GitHub Actions** on that repo (expected; uses the repo's Actions minutes) |

### Inbound repo

| Runtime change | Finding | Risk |
|---|---|---|
| `migrations/0005_issue_redelivery.sql` (runs at **boot**) | FIX-6/7 durable issue ledger | Additive (`ADD COLUMN IF NOT EXISTS`, backfill on 0 rows, partial index); verified on PG **18.7** |
| `src/db/migrate.ts` | DB-1 pooler-safe migration lock | Runs once per boot |
| `src/services/inboundTools.service.ts` | SEC-1/2/3, BOOK-2, O1, FIX-2 | **Live-call behaviour change** (caller verification, booking refusal messages) |
| `src/services/booking.service.ts` | BOOK-3 | live-call behaviour |
| `src/services/issue.service.ts`, `src/repositories/*`, `src/domain/call.ts` | FIX-6/7 | live-call + background |
| `src/services/crmDelivery.service.ts`, `src/server.ts`, `src/lib/singleFlight.ts` | FIX-3, B1 | background sweeps (ON by default) |
| `src/services/inboundWebhook.service.ts` | FIX-4 | webhook ordering |
| `src/services/inquiry.service.ts` | BOOK-2 operator note | inquiry text |
| `package.json` / lock (+ `embedded-postgres` devDep) | HARN-1 | build only |
| `src/integrations/retell/webhookVerify.ts`, `src/config/env.ts`, both Retell controllers, `inboundWebhook.service.ts`, `inboundTools.service.ts`, `src/server.ts`, `.env.example` (added 2026-12-23) | ROT-1 dual-key verification | Low: unset vars → primary-only, as today; invalid rotation config fails boot |
| `src/db/pool.ts`, `src/lib/dbTiming.ts`, `src/middleware/requestLogger.ts`, `src/app.ts` (added 2026-12-23) | PERF-4 instrumentation | **Medium-low: wraps `pool.query` / checked-out clients** — attribution + no double count proven on real PG under contention |
| `src/services/health.service.ts` (added 2026-12-23) | readiness DB ping bounded at 2 s | Low; prerequisite for the Render health check |
| tests, `src/testing/**`, `scripts/`, docs, `.github/` | — | not in runtime build (`tsconfig.build` excludes) |

**Retell agents:** no change required. Tool names and arguments are unchanged; new outcomes (`delivery:'unconfirmed'`,
`booking_in_progress`) carry their own spoken guidance in `message`/`reason`. **No publishing.**

### Cross-service dependencies

| Pair | Compatibility (proven by the shared contract fixture + tests) | Ordering constraint |
|---|---|---|
| Watchdog ⇄ CallScheduler `/health/worker` | new Watchdog parses old CS shape (sees the disabled LeadWorker → "intentionally disabled", as today); old Watchdog parses new CS shape (`worker`/`workers` extra fields are ignored; it then monitors the **queue** worker) | none hard; **Watchdog first** is preferred so monitoring improves before other changes |
| Inbound ⇄ CallScheduler | no runtime coupling | none |
| Inbound ⇄ Watchdog | only `INBOUND_HEALTH_URL` | none |
| Inbound code ⇄ migration `0005` | new code **requires** `0005` (new columns); `0005` runs at boot **before** the server listens | enforced automatically by the boot sequence |

## 3. Feature flags (code default → production)

Render exposes names only. Production *values* below come from the services' own startup logs where logged;
otherwise "unknown (set)".

| Service | Flag | Code default | Production |
|---|---|---|---|
| CS | `LEAD_ORPHAN_REAP_ENABLED` | **false** | **not set → false** ✓ (must stay off) |
| CS | `RETELL_CALLING_ENABLED` | false | set; calling observed disabled (all queue metrics 0 for 4 days) |
| CS | `CALLER_QUEUE_ENABLED` | false | set → **on** (log: "caller queue worker started") |
| CS | `LEAD_WORKER_ENABLED` | false | set → **off** (log) |
| CS | `CALLER_DEADLINE_MONITOR_ENABLED` | false | set → **on** (log) |
| CS | `CALLER_STATUS_RECONCILE_ENABLED` | false | set → **on** (log) |
| CS | `LEAD_RECONCILE_ENABLED` | false | set → **on** (log: crash-recovery reconciliation enabled) |
| CS | `LEAD_ELIGIBILITY_AUTO_ENABLED`, `LEAD_REEVAL_ENABLED`, `LEAD_RETRY_ENABLED`, `LEAD_WORKER_USE_DB_LOCK` | false | set; values unknown |
| Inbound | `CRM_DELIVERY_SWEEP_ENABLED` | **true** | not set → **true** (the new inquiry + issue sweeps run on deploy) |
| Inbound | `LEAD_WRITE_ENDPOINTS_CONFIRMED` (code constant) | **false** | n/a (create/update lead stay disabled) |
| Inbound | `GUIDED_BOOST_NEW_LEAD_ENABLED` | — | set, but **read nowhere in the code** (dead config) |
| Watchdog | `ALERT_ON_WARN`, `DEEP_REPORT_EMAIL` | false | not set → false |
| Watchdog | SMTP (`SMTP_HOST`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`) | unset | **unset → alerts log-only** |

**No flag changes are part of this deploy.** F5-c thresholds C1–C11 are **not** included.

## 4. Backup procedure & rollback limitations (Neon)

| Step | How | Why |
|---|---|---|
| B1 | Inbound: create branch `pre-phase3-YYYYMMDD-HHMM` from `production` (Console → Branches → Create, parent = production, "current data") **immediately before** the Inbound deploy | `0005` changes schema; branch = instant copy-on-write restore point |
| B2 | CallScheduler: same, branch `pre-phase3-YYYYMMDD-HHMM` from `production` | no schema change, but booking markers / health behaviour change; cheap insurance |
| B3 | Record both branch ids and the UTC timestamp in the deploy log | PITR covers only **24h** — after that only the branch remains |
| B4 | Do **not** delete `backup-2026-12-18`; delete the new branches only after 7 days of stable operation | storage cost is negligible at 33–59 MB |

**Limitations:**
- Restoring a branch is a **point-in-time copy**: every write after it (new calls, notes, ledger rows) is lost
  from the restored copy. Prefer **forward fixes** and code rollback (schema is additive) over data restore.
- PITR is limited to **24 hours** on the current plan.
- No down-migration exists for `0005`. Removing its columns would need a manual `ALTER TABLE … DROP COLUMN`,
  which is destructive, needs approval, and is **not** needed for a code rollback (see §8).

## 5. Pooled vs direct production DB connection — VERIFIED: both POOLED (metadata only)

Full evidence: [latency-and-pooling-evidence.md §5](latency-and-pooling-evidence.md). In short:
- **CS:** a compute-local `pgbouncer` backend opened at the exact second of the Watchdog's per-minute CS poll; no
  remote-origin client session in any sample; `sessions` +1 while `xact_commit` +70 over 2 min.
- **Inbound:** over two 60 s sweeps (pool idle-close 30 s) app-table scans rose but `sessions` stayed flat — a
  direct client would have opened ≥ 2 new backends.

**Impact:**
- Inbound runtime + boot migrations: safe (DB-1 transaction-level lock).
- CS runtime: safe (transaction-scoped locks only; BOOK-1 proven on real PG).
- **DB-2 (still open):** CS `schema.prisma` has **no `directUrl`**. Phase 3 has **no CS migration**, so no impact now; any
  future `prisma migrate deploy` must run with the **direct** (non-`-pooler`) URL or after adding `directUrl`.

## 6. Deployment order (rationale)

1. **Backups** (B1–B3).
2. **Watchdog first** (watchdog-only commit). This improves monitoring before anything else changes and is
   compatible with both CS versions. CS also rebuilds at this commit, but with **unchanged CS code** (the
   commit touches only `watchdog/`).
3. **CallScheduler** (CS commit). `/health/worker` now reports the caller-queue worker; the Watchdog
   heartbeat starts monitoring it. Calling stays disabled, so the BOOK-1 lock is dormant until calls resume.
4. **Inbound** (push + `trigger_deploy`). `0005` runs at boot; the new caller-verification, booking and
   issue behaviours go live. Highest customer impact → deployed last, in a quiet window, observed closely,
   followed by the staged test.

Each stage is independently roll-backable, and each has a GO/NO-GO gate (§10).

## 7. Post-deployment smoke tests

All smoke tests are **read-only or owner-coordinated**. They never call real customers or write test data
into customer CRM records. "Active" tests run only through the [staging/staged test plan](checklist-staging-verification.md).

| # | Area | Check | Pass criterion | Type |
|---|---|---|---|---|
| S1 | Deployed commit | Render `list_deploys` per service | `status: live`, `commit.id` = the pushed SHA | read-only |
| S2 | Health | `GET` CS `/health`, `/health/ready`; Inbound `/health`, `/health/ready`; Watchdog `/health` | all 200; Watchdog body `stale:false` | read-only (public) |
| S3 | Worker | `GET` CS `/health/worker` | 200, `worker:"caller_queue"`, `running:true`, `lastPollFinishedAt` < 60 s old, **no `lastError` field** | read-only |
| S4 | Queue processing | CS logs | `queue health snapshot` every ~34 s; no `queue alert`; no repeated `poll failed` | logs |
| S5 | Watchdog monitoring | Watchdog logs + dashboard | `watchdog cycle complete` every 60 s with `worker_heartbeat:ok` (now the queue worker), `gb_queue:ok`, `inbound_health:ok`; no overlapping-cycle warnings | logs/dashboard |
| S6 | CRM connectivity (read) | Watchdog `gb_queue` check | `ok` (proves the Guided Boost API is reachable with a valid key) | read-only |
| S7 | Migration `0005` | Neon read-only SQL | `_migrations` lists `0005_issue_redelivery.sql`; 5 new columns present; index `inbound_issue_deliveries_redelivery_idx` exists; ledger row count unchanged | read-only SQL |
| S8 | Inbound boot + sweeps | Inbound logs | `migration applied` (0005 only) then `crm delivery recovery sweep started`; no sweep `query failed`; `issue deliveries need manual review` absent | logs |
| S9 | Webhook delivery | **Staged test call** (owner, test identity). **Excluded until SG-3** (new lead, DR-7); webhook delivery is also exercised by S10/S12 | `call_started`/`call_ended`/`call_analyzed` 2xx; one `inbound_calls` row; CRM note + call record delivered **to the designated test lead only** | owner-coordinated |
| S10 | Issue delivery + dedup | Staged call: `log_issue` once, then repeat the same issue | 1 ledger row `status='sent'`; repeat → deduplicated; **1** Guided Boost issue | owner-coordinated |
| S11 | Booking idempotency | **Excluded until SG-2** (consultant notification, DR-6). With SG-2: staged call on a **test lead**, book once, then ask again | first: confirmed with consultant + time; second: `already_booked` (no 2nd appointment). Concurrency already proven on PG 18.7 | owner-coordinated |
| S12 | Caller verification (SEC-1) | Staged call from an **unknown** number that speaks a known test number | identified at most; `details_withheld` (no trip/payment read out) | owner-coordinated |
| S13 | Alert delivery | only after the [alert-channel checklist](checklist-alert-channel.md) | real test email **received** | owner |

## 8. Rollback triggers, steps and DB recovery

**Triggers (any one → roll back that service):**
- a `/health` or `/health/ready` non-200 for > 5 min after deploy;
- the Inbound deploy fails to boot (migration error);
- a 5xx rate on `/webhooks/retell*` > 0 sustained, or any spike of 401 signature failures;
- repeated sweep `query failed` errors;
- any evidence of a **duplicate** appointment, issue or note;
- caller-verification regression in the staged test;
- the Watchdog stops completing cycles (`/health` 503 `stale`);
- unexpected Guided Boost writes.

**Steps (per service):**

| Service | Rollback | Data considerations |
|---|---|---|
| Watchdog | Render → Deploys → previous live (`dep-dcio3i8u01pc73eo0ntg`, `81b7443`) → **Rollback** | stateless; open incidents reset (in-memory). Rolls nodemailer back to 6.10.1 (advisory) — last resort once SMTP is live |
| CallScheduler | Render rollback to `dep-dcio7pu8bjmc73der6pg` (`8874c54`) | no schema change; `booking_uncertain` lifecycle rows are inert for the old code; reaper flag was off |
| Inbound | Render rollback to `dep-dckesmjl550s739djif0` (`af2e55d`) | **Keep `0005` in place.** It is additive and the old code works with it: old inserts use the original columns; the new columns are nullable/defaulted. Old code reverts to pre-Phase-3 semantics for any ledger rows written meanwhile (it may re-send an `uncertain` row, flagged as a possible duplicate). |

### 8a. A Render rollback restores CONFIGURATION, not only code (DR-4, DR-5)

Per Render's rollback documentation (checked 2026-12-23), a rollback reuses the **target deploy's** start command,
build artifact, instance count, **health-check path** and **environment variables**. Rolling back therefore also
reverts **every environment-variable change made since the target deploy**, without any warning. The service's saved
configuration is not overwritten, so the **next standard deploy** uses the current variables again.

**Safe rollback target by phase:**

| Phase (when the rollback is needed) | Environment of the old deploys | Safe way back |
|---|---|---|
| **During Stages 1–3 and G4–G8** (no env change made yet) | identical to today's | Render **Rollback** to the deploy ids in the table above |
| **Retell rotation steps 5–6** (`RETELL_API_KEY`=new, `_PREVIOUS`=old, badge still on the **old** key) | pre-step-5 deploys hold the **old** key only | Rollback to a pre-step-5 deploy works only **while the badge is on the old key**: it restores old key + old/any code. Do not move the badge afterwards without redoing step 5 |
| **Rotation steps 7–8** (badge moved to the **new** key) | pre-step-5 deploys hold the **old** key | **Never** roll back to a pre-step-5 deploy: every webhook/tool call becomes **401**. Roll back only to a deploy created **at or after step 5**, or use **Deploy a specific commit** (below) |
| **After rotation steps 9–10** (old key removed/revoked) | every pre-step-9 deploy holds a removed or **revoked** key | Roll back only to deploys created **after step 9**. For older **code**, use **Deploy a specific commit**: a standard deploy that rebuilds the old commit with the **current** variables. The pre-Phase-3 code works with the new key alone |
| **After alert channel phase B/C** (`SMTP_*`, `ALERT_*` set on the Watchdog) | earlier deploys have **no** SMTP variables | A rollback to an earlier deploy **silently returns alerting to log-only** (startup log `"email":false`). Use **Deploy a specific commit**, or confirm `"email":true` immediately after any rollback |
| **After setting Render health-check paths** | earlier deploys have an **empty** path | The rollback runs without the HTTP health check (TCP only) until the next standard deploy. This is acceptable, but note it |

**Deploy a specific commit** (Render Dashboard → service → *Deploys* → *Manual Deploy* → *Deploy a specific commit*,
or the API *Trigger Deploy* endpoint with a `commitId`) is a **standard** deploy. It builds that commit and uses the
service's **current** configuration. Prefer it over *Rollback* whenever any environment variable has changed since the
target deploy. It takes a full build (≈1–2 min) instead of an instant switch. Auto-deploy works the same way as for
rollback (Render docs): the **Dashboard** method **disables** auto-deploy, and the **API** method does **not**.

**Dashboard vs API rollback and auto-deploy (DR-5):**

- **Dashboard → Deploys → Rollback** automatically **disables auto-deploy** for that service. After the incident
  is resolved, re-enable it deliberately under *Settings*. Until then, a push to `master` does **not** deploy.
- **API rollback** (the Render API's *Roll back deploy* endpoint) **does not** disable auto-deploy. The next
  push to `master` redeploys the code you just rolled back. If you use the API, also set the service's `autoDeploy` to
  `no` (a production setting change, which needs approval) **before** anyone pushes.
- **Inbound note:** its setting reads `autoDeploy: yes`, but the webhook has not fired since the repository moved. Treat
  every push as a possible deploy anyway.
- **Recommendation:** use the **Dashboard** rollback for CallScheduler and the Watchdog (every master push deploys
  CallScheduler) so that a stray push cannot undo the rollback.

**Notes:**
- **Key-rotation interaction (critical):** the pre-Phase-3 code **ignores** `RETELL_API_KEY_PREVIOUS`. Start the
  rotation only after G7 + 24 h stable, and choose rollback targets with the phase table above.
- **Health-check interaction:** once a Render health-check path is set, a rollback target must also answer it.
  `/health/ready` exists on the old CS/Inbound code (same semantics; old Inbound ping unbounded); the old Watchdog
  `/health` lacks stale detection but still answers 200.
- **After any rollback:** confirm the startup log values that depend on configuration (`retellKeyRotation`, Watchdog
  `"email"`) match what you expect, and check the service's auto-deploy setting.
- **Inbound boot failure** (e.g. `0005` errors): the runner applies each file in its own transaction and
  records it only on COMMIT, so a failed `0005` leaves **no partial schema** and no `_migrations` row. The
  process exits before listening, so Render keeps the **previous** instance live. Fix forward and redeploy.
  No restore needed.
- **Data restore (last resort, approval required):** restore from the `pre-phase3-…` branch (or PITR within
  24 h). Writes after that point are lost from the restored copy.

## 9. Commit-hash & health verification (after each stage)

1. **`git rev-parse HEAD`** on the pushed branch → record SHA.
2. **Render `list_deploys`** → newest deploy `status: live`, `commit.id` == SHA; for Inbound,
   `trigger: api` with the same commit.
3. **S2/S3** health endpoints return 200 (and, once configured, the Render health check shows *healthy*).
4. **Watchdog dashboard** reflects the stage (e.g. after CS: heartbeat reads the **caller_queue** worker).

## 10. Deployment sequence with GO / NO-GO gates

| Gate | Condition to proceed (GO) | NO-GO action |
|---|---|---|
| **G0 Approval** | You approve this plan, the deploy window, and items A1–A3 (§11) | stop |
| **G1 Pre-flight** | Commits created exactly as §12; then, from a **clean checkout of each commit** (`git worktree add`), `npm ci && npm run verify` (+ `npm run test:pg` for CS/Inbound) green; PG 18.7 harness green; `npm audit --omit=dev --audit-level=critical` clean; no secrets in `git show --stat`/diff; `.env.example` contains placeholders only | fix, re-run |
| **G2 Backups** | `pre-phase3` branches created in both Neon projects; ids + UTC time recorded | do not deploy |
| **G3 Baseline** | S1–S6 captured on the current deploy, **and** the read-only checks in [checklist-g3-production-data.md](checklist-g3-production-data.md): G3-1 `inquiries_due_for_resubmit` = 0 · G3-2 `crm_delivery_pending` = 0 · G3-3 `bookings_attempted` = 0 · G3-4 `calls_in_progress` = 0 · G3-5 issue-ledger counts recorded as baseline · G3-6 migrations = 0001–0004 · G3-7 CS orphans recorded (baseline 3, informational) | investigate first; a non-zero G3-1 needs an explicit decision to re-submit that inquiry |
| **Stage 1 — Watchdog** | push commits **T + W** together (§12; T is test-only) | — |
| **G4** | S1 (Watchdog + CS live at new SHA), S2 Watchdog `/health` 200, S5 cycles every 60 s, startup log `"email":false` (SMTP still unset), no new incidents for 15 min | roll back the Watchdog |
| **Stage 2 — CallScheduler** | push the CS commit | — |
| **G5** | S1–S6 green for 30 min; `/health/worker` = `caller_queue`; Watchdog heartbeat `ok` on the queue worker; startup log `retellKeyRotation.previousKeyConfigured:false`; `request completed` lines for `/ops/*` carry `dbQueries`/`dbMs` | roll back CS |
| **G3-L (immediately before Stage 3)** | re-run G3-1…G3-5 (within 15 min; G3-5 must equal its G3 baseline) **and** G3-L: `advisory_locks_total` = 0 and `migration_lock_727413` = 0 (DR-1) | do **not** start Stage 3; wait and re-check; never terminate backends without approval |
| **Stage 3 — Inbound** | quiet window; push commits **I + J** together; if no deploy starts within 2 min, **`trigger_deploy`** | — |
| **G6** | boot log shows only `0005` applied; `previousKeyConfigured:false`; S1–S2, S7–S8 green; no errors for 30 min | roll back Inbound (keep `0005`) |
| **G7 Staged verification** | safeguards SG-1 (and SG-4 stop rule) in place; owner runs S10, S10b, S12 and the Inbound staged plan's S1–S5, and all pass. **S9 runs only with SG-3, and S11 only with SG-2**; otherwise they are recorded as "not run (DR-7 / DR-6)", which does not fail G7 | roll back Inbound; on any SG-4 stop, alert the Guided Boost owner first |
| **G8 Close** | 24 h stable; decide when to delete the `pre-phase3` branches (≥7 days) | extend observation |
| **Then (separate approvals)** | Render health-check paths ([checklist](checklist-render-health-checks.md)) → alert channel phases A/B/C ([checklist](checklist-alert-channel.md)) → Retell key rotation ([checklist](checklist-retell-key-rotation.md)) | — |

## 11. Decisions still requiring your approval

| # | Decision | Notes |
|---|---|---|
| A1 | **Approve this deployment plan and a window** | Inbound in a quiet period (live inbound numbers) |
| A2 | **Create the Neon `pre-phase3` branches** | production-side action |
| A3 | **Push to `master` and `trigger_deploy` Inbound** | starts GitHub Actions too |
| A4 | ~~Pooled vs direct URLs~~ — **resolved: both pooled** (§5). DB-2 `directUrl` still open for future CS migrations | no action for this release |
| A5 | **Alert channel** — SMTP provider, the **approved test recipient**, operational recipients; phases A/B/C. nodemailer 11 upgrade is **done in code** (ships in commit W) | [checklist](checklist-alert-channel.md) |
| A6 | **Render health-check paths** — CS `/health/ready`, Inbound `/health/ready`, Watchdog `/health`; accept the readiness-vs-liveness trade-off | [checklist](checklist-render-health-checks.md) |
| A7 | **Retell key rotation** — dual-key verification is **implemented** (ships with this release); approve the window (after G8) and the `_UNTIL` value | [checklist](checklist-retell-key-rotation.md) |
| A8 | **C1–C11 paging thresholds** | [for approval](paging-thresholds-for-approval.md) — not implemented |
| A9 | **SEC-5** — what unverified callers may hear | unchanged; needs a Retell prompt change + publishing approval |
| A10 | **BOOK-4** — may a trip-booked guest book a consultation? | unchanged |
| A11 | **Staged test identities** — a Guided Boost test lead/brand and test phone numbers | required for S9–S12 |
| A12 | **Cross-region placement** (PERF-4) — measured: CS DB-backed routes ~0.9–1.1 s, >99 % DB round trips (~260–290 ms each); Inbound tool calls make 6–16 round trips (projected 1–4 s). Decide after the first instrumented staged call | [evidence](latency-and-pooling-evidence.md); separate change |
| A15 | **Accept deployment risks DR-1…DR-8** (each has a mitigation; none is a code blocker) | [risk register](findings-register.md#deployment-risks-dr-1dr-8) |
| A14 | **DEP-1 (deferred part)** — high advisories still open: `zod <4.6.6` (all three packages; fix = zod 4 major) and `effect`/`deepmerge-ts` via the `prisma` CLI (CS). Not critical; release gate (`--audit-level=critical`) passes | schedule a separate zod 4 migration |
| A13 | `LEAD_ORPHAN_REAP_ENABLED` stays **off** | confirm unchanged |

## 12. Exact commit plan (to be created only after approval A3)

All paths verified against `git status` on 2026-12-23 (CS `master` = origin = `8874c54`; Inbound `master` =
origin = `bc52997`). Stage **explicit paths only** — never `git add .`/`-A`.

**CallScheduler repo**

| Commit | Paths | Deploys |
|---|---|---|
| **T** `test(cs): make leadReevaluation tests hermetic — inject fake Lead API client + explicit test config (TEST-3)` | `tests/leadReevaluation.test.ts` | Test-only (not in any build). **First** commit; pushed **together with W** in Stage 1, so it adds no deploy |
| **W** `fix(watchdog): stale-loop health, hard-down critical, bounded SMTP (nodemailer 11), approved-recipient alert test` | `contracts/` (the shared health-worker fixture — **required by** the Watchdog heartbeat-probe contract test; B1), `watchdog/package.json`, `watchdog/package-lock.json`, `watchdog/src/alerts/mailer.ts`, `watchdog/src/alerts/mailer.test.ts`, `watchdog/src/alerts/mailer.smtp.test.ts`, `watchdog/src/alerts/testEmail.ts`, `watchdog/src/alerts/testEmail.test.ts`, `watchdog/src/alerts/testEmail.guard.test.ts`, `watchdog/src/alerts/recipients.ts`, `watchdog/src/alerts/recipients.test.ts`, `watchdog/src/alerts/sendTestEmail.cli.test.ts`, `watchdog/src/sendTestEmail.ts`, `watchdog/src/config/env.ts`, `watchdog/src/core/evaluate.ts`, `watchdog/src/core/evaluate.test.ts`, `watchdog/src/dashboard/render.ts`, `watchdog/src/dashboard/render.test.ts`, `watchdog/src/loop.ts`, `watchdog/src/loop.test.ts`, `watchdog/src/probes/queueProbe.ts`, `watchdog/src/probes/queueProbe.test.ts`, `watchdog/src/probes/workerHeartbeatProbe.test.ts`, `watchdog/src/server.ts`, `watchdog/src/server.test.ts` | Watchdog **and** a CS rebuild of unchanged CS code (`contracts/` is a test fixture, outside both build roots) — push alone (Stage 1) |
| **C** `feat(cs): booking lock, worker status, dual-key Retell verification, per-request DB timing, orphan reaper (off)` | `src/app.ts`, `src/server.ts`, `src/config/env.ts`, `src/controllers/health.controller.ts`, `src/controllers/retellBookingFunction.controller.ts`, `src/controllers/retellWebhook.controller.ts`, `src/integrations/retell/webhookVerify.ts`, `src/lib/prisma.ts`, `src/lib/dbTiming.ts`, `src/middleware/requestLogger.ts`, `src/repositories/callRecord.repository.ts`, `src/services/callReconciliation.service.ts`, `src/services/callerQueueWorker.service.ts`, `src/services/retellBookingFunction.service.ts`, `src/services/retellWebhook.service.ts`, `src/services/workerStatus.service.ts`, `.env.example`, `package.json`, `package-lock.json`, `tests/bookingRace.test.ts`, `tests/contracts.test.ts`, `tests/dbTimingLog.test.ts`, `tests/retellKeyRotation.test.ts`, `tests/retellKeyRotationRoute.test.ts`, `tests/workerStatus.test.ts`, `tests/callReconciliation.test.ts`, `tests/callsApi.test.ts`, `tests/retellBookingFunction.test.ts`, `tests/pg/`, `vitest.config.ts`, `vitest.pg.config.ts`, `tsconfig.json` | CS (Stage 2) |
| **D** `docs/ci: platform-excellence + reliability docs, load scripts, CI workflows` | `docs/platform-excellence/`, `docs/reliability/`, `scripts/`, `.github/` | push **together with C** (one CS deploy of the head; starts GitHub Actions) |

**Inbound repo**

| Commit | Paths | Deploys |
|---|---|---|
| **I** `feat(inbound): trust boundary, booking claim, durable issue redelivery (0005), pooler-safe migrations, dual-key Retell verification, DB timing, bounded readiness` | `migrations/0005_issue_redelivery.sql`, `src/app.ts`, `src/server.ts`, `src/config/env.ts`, `src/controllers/retellFunctions.controller.ts`, `src/controllers/retellWebhook.controller.ts`, `src/controllers/retellKeyRotation.controller.test.ts`, `src/db/migrate.ts`, `src/db/pool.ts`, `src/domain/call.ts`, `src/integrations/retell/webhookVerify.ts`, `src/lib/dbTiming.ts`, `src/lib/singleFlight.ts`, `src/lib/singleFlight.test.ts`, `src/middleware/requestLogger.ts`, `src/repositories/callRepository.ts`, `src/repositories/postgresCallRepository.ts`, `src/services/booking.service.ts`, `src/services/crmDelivery.service.ts`, `src/services/crmDelivery.service.test.ts`, `src/services/health.service.ts`, `src/services/healthReadiness.test.ts`, `src/services/inboundFlow.test.ts`, `src/services/inboundTools.service.ts`, `src/services/inboundTools.test.ts`, `src/services/inboundWebhook.service.ts`, `src/services/inboundWebhook.test.ts`, `src/services/inquiry.service.ts`, `src/services/issue.service.ts`, `src/services/issue.service.test.ts`, `src/services/bookingRace.test.ts`, `src/services/inCallClient.test.ts`, `src/services/issueRedelivery.test.ts`, `src/services/journeys.test.ts`, `src/services/retellKeyRotation.test.ts`, `src/services/toolTrustBoundary.test.ts`, `src/testing/pg/`, `.env.example`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `vitest.pg.config.ts` | Inbound (Stage 3) |
| **J** `docs/ci: staging safeguards, load script, CI workflows` | `docs/inbound-staged-test-plan.md`, `scripts/`, `.github/` | push with I (documentation, test tooling and CI only — no runtime change) |

Record each SHA (`git rev-parse HEAD`) in the deploy log; S1 compares it with Render's `commit.id`.

**Per-commit verification from clean exports (2026-12-23, after B1/B6/TEST-3).** Every stage rebuilt from a
fresh `git archive HEAD` export (no `.env`, fresh `npm ci`, `dist/` deleted) with the planned commits' files applied
cumulatively — nothing committed, no worktree created:

| Stage | Build (Render cmd) | Typecheck | Lint | Unit/integration | Real PG | Critical audit |
|---|---|---|---|---|---|---|
| CS: HEAD + **T** | ✓ | ✓ | ✓ | CS **1006/1006**; `leadReevaluation.test.ts` alone **9/9** | — | — |
| CS: + **W** | Watchdog ✓; CS ✓ | ✓ / ✓ | ✓ / ✓ | Watchdog **244/244**; CS 1006/1006 | — | ✓ / ✓ |
| CS: + **C** | ✓ | ✓ | ✓ | CS **1064/1064**; Watchdog 244/244 | **10/10** | ✓ |
| CS: + **D** | ✓ | ✓ (incl. `scripts/`) | ✓ | CS 1064/1064 | — | — |
| Inbound: HEAD + **I** | ✓ | ✓ | ✓ | **278/278** | **25/25** | ✓ |
| Inbound: + **J** | ✓ | ✓ (incl. `scripts/`) | ✓ | 278/278 | — | — |

Files to commit: T 1 + W 25 + C 35 + D 25 = **86** (all CS changes); I 48 + J 4 = **52** (all Inbound changes). The
clean-export run used D 24 and J 3. Each later gained one documentation file: D the G3 checklist
(`docs/platform-excellence/checklist-g3-production-data.md`), J the staged test plan (`docs/inbound-staged-test-plan.md`).
Neither file is in a build or test path. At the time of that run, the final staged trees were byte-identical to the working
trees (0 differences). B1 counterfactual: W without `contracts/` → `ENOENT`.

**GitHub CI (simulated):** every `ci.yml` job — CS `callscheduler`, `callscheduler-postgres`, `watchdog`, `security`;
Inbound `verify`, `postgres`, `security` — replayed with its exact steps on the final staged trees in a scrubbed
environment (no `.env`, no inherited variables, `CI=true`): **all exit 0**. Two hidden `.env` dependencies were found
and fixed on the way (TEST-3, TEST-3b). Not verifiable here: GitHub's Linux runners themselves (never pushed;
0 filename-case mismatches across 856 relative imports). `deep.yml` is nightly/manual only — not a push gate.

**Test counts these commits must reproduce (2026-12-23; identical with and without `.env`):** CS 1064 unit/integration
+ 10 real-PG; Watchdog **244** (130 + 114 B6 regression tests; also 244/244 on Node **26.15.1**, the version Render
runs for CS and the Watchdog); Inbound 278 + 25 real-PG; `verify` exit 0 in all three; critical audit clean.
