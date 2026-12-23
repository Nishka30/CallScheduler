# Final Readiness Report — Phase 3 Platform Excellence

> 2026-12-23. Classifications: **PASS** verified with evidence · **BLOCKED** a known issue prevents release ·
> **NOT VERIFIED** insufficient evidence · **DEFERRED** deliberately postponed with reasoning.
> Verification levels: **local** (unit/integration), **local-PG** (disposable real PostgreSQL 17), **contract**
> (cross-service), **staging** (none exists), **production** (read-only observation only).
> **Passing tests are not production readiness.** Nothing was committed, pushed, deployed or migrated.

## 1. Architecture & system health

Sound core: small services, no shared database, and DB-enforced invariants for the safety-critical paths. The
weaknesses were at the edges and are fixed locally (see 3).

Production, observed read-only:
- all three services live and level with git;
- calling disabled, all queue metrics 0;
- the caller-queue worker running;
- **Watchdog alerts log-only**;
- no Render health checks.

**Overall: PASS (local), with production blockers listed in 11.**

## 2. Confirmed issues discovered in Phase 3

**HIGH:**
- SEC-1, SEC-2, SEC-3 (trusting the model's arguments)
- BOOK-1, BOOK-2, BOOK-3 (duplicate appointments)
- DB-1 (pooler-unsafe migrations)
- MON-1 (no alert delivery)
- MON-2 (production worker invisible)
- DEP-1 (reachable body-parser DoS)

**MED:**
- SEC-4, SEC-5, SEC-6
- BOOK-4, O1, B1, E2E-1
- MON-3..9, OPS-1
- DB-2, PERF-2, ARCH-1, TEST-2

**LOW / INFO:**
- SEC-7..10, MON-10, OPS-2
- DB-3, DB-4
- PERF-1, PERF-3
- ARCH-2, ARCH-3, TEST-1

## 3. Issues fixed (local; reproduced first, then fixed, with regression tests)

| ID | Reproduction (before) | After | Level |
|---|---|---|---|
| SEC-1/2/3 | spoken number "verified"; foreign lead read and written (8 failing tests) | server-side identity and lead scope only | local, mutation-checked |
| BOOK-1 (CS) | 2 concurrent bookings → **2 appointments** | → 1; uncertain marker blocks re-book | local + **local-PG** (8 → 1; lock seen in `pg_locks`) |
| BOOK-2/3 (Inbound) | 5 concurrent → **5 appointments**; retry after timeout → 2 | → 1; uncertain held | local + **local-PG** e2e (8 workers → 1 POST) |
| DB-1 | transaction-pooling emulation left **1 advisory lock** held → next boot blocked | 0 locks; concurrent boots still exactly-once | local-PG |
| MON-2 | heartbeat read the disabled LeadWorker | reports the queue worker; shared contract | local + contract |
| MON-3 | malformed queue body = "healthy" | read failure | local |
| MON-4 | **3 overlapping monitor cycles** | 1; SMTP bounded; stale `/health` 503 | local |
| O1 | in-call inquiry on the retried client (40 s+ dead air) | interactive 8 s, no retries | local |
| B1 | sweeps could overlap | single-flight | local |
| SEC-4 | public `lastError` | removed | local + contract |
| DEP-1 | body-parser 2.3.0 / qs 6.16.0 | 2.4.0 / 6.17.2 | local + local-PG |
| E2E-1 | no chained journeys; confirmation details unasserted | 4 strict chained journeys (HW + PH) | local, mutation-checked |
| HARN-1 | real-PG proofs lived only in a scratch folder | `npm run test:pg` in both repos | local-PG |

## 4. Security findings

The 4 HIGH findings are fixed. Remaining:
- **PROPOSED (owner):** SEC-5 (unverified caller identification; needs a Retell prompt change) and SEC-6
  (rate limiting / timeouts).
- **LOW:** SEC-7..10.
- **DEFERRED** (major upgrades, unreachable or bounded): Prisma CLI chain, zod, nodemailer.

Webhook HMAC, bearer/ops auth, SQL parameterisation, SSRF posture and log redaction: **PASS**.

## 5. Performance (measured, local)

- **Inbound:** 0 errors and 0 DB lock waits from 1 to 100 concurrent compressed calls.
  - Linear scaling to ~23 calls/s, plateau ~38 calls/s (pool of 10).
  - p95 352–423 ms up to 25 concurrent; 879 ms at 100.
  - ≈85 DB transactions per call; **~75× headroom** over 100 truly concurrent live calls.
- **Slow CRM (2 s):** `call_analyzed` 4.0–4.7 s (PERF-2, PROPOSED).
- **CS historical metrics:** 32 / 162 / **623 ms** p50 at 10k / 100k / 500k leads.
- Peak memory 203 MB at 100 concurrent (512 MB plan).

**PASS** for current volume. Render-hardware numbers: **NOT VERIFIED** (no staging).

## 6. End-to-end coverage

- All 9 inbound journeys: **PASS** (local).
  - 4 are chained (webhook → tools → CRM delivery) and cover HW + PH.
  - Booking-failure and repeated-issue journeys are also proven on local-PG.
- Outbound journeys: **PASS** (local); dispatch and booking also proven on local-PG.
- Gaps (see `end-to-end-coverage.md`):
  - outbound brands: **NOT VERIFIED**;
  - TH/AH end-to-end: **NOT VERIFIED**;
  - real `appointment_records` persistence under concurrency: **NOT VERIFIED**;
  - staging and production: **NOT VERIFIED** (by design).

## 7. PostgreSQL concurrency (local-PG, 8 independent backends)

| Property | Result |
|---|---|
| Only one worker can claim (issue ledger, booking claim) | **PASS**: 40 rounds × 8 connections → exactly 1 each; lock waits proven via `pg_stat_activity` |
| No concurrent double-send | **PASS**: 8 concurrent `submitIssue` → 1 POST; 2 sweeps + an in-call retry → 1 POST; 8 concurrent bookings → 1 appointment |
| Live lease never reclaimed by recovery | **PASS** |
| Crashed / expired lease → uncertain, never resent | **PASS** (backend killed after commit; 8 racers all refused) |
| Definite rejection → bounded retry | **PASS**: one winner per round, stops at exactly 8 attempts |
| Claimer killed mid-transaction | **PASS**: claim aborted, waiter claimed cleanly |
| Outbound double-dial index / booking advisory lock | **PASS** (8 → 1; lock released on error) |
| Migrations (both repos) apply in order, idempotently, under concurrent boots | **PASS** |
| Real PgBouncer in the path | **NOT VERIFIED** locally (no pooler available); emulation PASS; CI nightly job prepared |

## 8. Monitoring & alerting

- **BLOCKED for production paging:** MON-1, no alert delivery channel.
- Fixed locally: MON-2/3/4.
- F5-c thresholds C1–C11: **PROPOSED, not implemented**. They are based on time constants and
  CallScheduler's own alert rules, because production has no traffic to calibrate against; re-tune after two
  weeks of live calling.

## 9. Exact test counts (executed this session)

| Package | Unit / integration | Real PostgreSQL | Was (Phase 3 start) |
|---|---|---|---|
| CallScheduler | **1,030** (70 files) | **7** | 1,013 |
| Watchdog | **116** (13 files) | — | 103 |
| InboundAICallAgent | **259** (20 files) | **20** | 230 |
| **Total** | **1,405** | **27** | 1,346 |

Plus the local load and volume runs in section 5. All typecheck, lint, build, `prisma validate` and
critical-audit gates: **PASS**.

## 10. CI / release gates

PR and nightly workflows are authored and YAML-validated for both repos, and every step was executed locally
green. **NOT VERIFIED on GitHub**: they only run once pushed.

## 11. Remaining risks

| Risk | Class |
|---|---|
| No production paging (MON-1) | **BLOCKED** (for production readiness) |
| Phase 1–3 fixes not deployed; inbound migration `0005` pending | **BLOCKED** until approved deploy |
| Production DB URLs pooled or direct is unknown (DB-1 fixed; DB-2 open) | NOT VERIFIED |
| Unverified callers still identified (SEC-5) | PROPOSED |
| No rate limiting (SEC-6) | PROPOSED |
| Slow CRM → Retell webhook retries (PERF-2) | PROPOSED |
| No staging; no live traffic; Retell agents still draft-but-serving | NOT VERIFIED |
| Exposed Retell API key not yet rotated | BLOCKED (security hygiene) |
| Major dependency upgrades (Prisma, zod, nodemailer) | DEFERRED |
| Architecture consolidation (ARCH-1..3) | DEFERRED |

## 12. Actions requiring your approval

1. **Deploy** CallScheduler (FIX-1, BOOK-1, MON-2, SEC-4, DEP-1), Watchdog (FIX-5, MON-3/4) and Inbound
   (FIX-2..7, SEC-1..3, BOOK-2/3, O1, B1, DB-1, migration `0005`). Back up the Neon branch first. Inbound
   deploys via `trigger_deploy` because the auto-deploy webhook is dead.
2. **Configure alert delivery** (MON-1), after the nodemailer upgrade.
3. **Approve or adjust the F5-c thresholds** (C1–C11).
4. **Set Render health checks** (OPS-1).
5. **Confirm whether the production Neon URLs are pooled**; add `DIRECT_URL` for Prisma migrate (DB-2).
6. **SEC-5 product decision** and the matching Retell prompt change (needs publishing approval and the staged
   test plan).
7. **BOOK-4 product decision:** should a trip-booked guest be able to book a consultation?
8. **Rotate the exposed Retell API key.**
9. Keep `LEAD_ORPHAN_REAP_ENABLED` **off** until separately approved (unchanged).
