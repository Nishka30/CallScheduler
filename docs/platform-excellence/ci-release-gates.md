# CI & Release Gates

> Phase 3, 2026-12-23. **Status: configured locally, every step executed locally green; NOT YET EXECUTED on
> GitHub** (nothing was pushed). No paid services: GitHub Actions only, with throwaway databases inside the
> runner.

## 1. What runs where

| Gate | When | CallScheduler repo | Inbound repo | Blocks merge? |
|---|---|---|---|---|
| TypeScript (`tsc --noEmit`) | every PR / push | CS + Watchdog | ✓ | yes |
| Lint (ESLint, type-aware) | every PR | CS + Watchdog | ✓ | yes |
| Build (`tsc -p tsconfig.build.json`) | every PR | CS + Watchdog | ✓ | yes |
| Unit / integration / failure-injection / journey tests | every PR | 1,030 + 116 | 259 | yes |
| Cross-service contract (`contracts/health-worker.v1.json`) | every PR | both sides (CS + Watchdog) | — | yes |
| Prisma schema validate | every PR | ✓ | — | yes |
| Real-PostgreSQL harness (`npm run test:pg`) | every PR | 7 (full `prisma migrate deploy`, BOOK-1 lock, double-dial) | 20 (migrations incl. pooler emulation, claims, e2e booking) | yes |
| Dependency audit | every PR | critical → block; high → report | same | critical only |
| Concurrency (8 independent connections) | every PR | in `test:pg` | in `test:pg` | yes |
| Load ramp 1→50 concurrent calls | nightly | — | fails on any error or p95 > 2 s | n/a |
| Ops-metrics volume (10k/100k leads) | nightly | fails if 100k p95 > 2 s | — | n/a |
| PgBouncer (transaction mode) path | nightly | — | claims suite through a real PgBouncer | n/a |
| Full audit incl. dev deps | nightly | report | — | n/a |

Files:
- `CallScheduler/.github/workflows/{ci,deep}.yml`
- `InboundAICallAgent/.github/workflows/{ci,deep}.yml`
- per-package `npm run verify` (typecheck → lint → build → test)
- `npm run test:pg`

## 2. Why PR vs nightly

**PR gates** are deterministic and fast (each job under ~2–3 minutes locally). They include the real-database
concurrency proofs, because duplicate-appointment and double-dial regressions are exactly what must never
merge.

**Nightly** jobs run the slower, environment-sensitive checks:
- load and volume tests, where timing varies by runner;
- the real PgBouncer path, which needs extra service containers;
- the full advisory report.

## 3. Executed locally (this session)

| Step | CallScheduler | Watchdog | Inbound |
|---|---|---|---|
| `npm run verify` | **PASS** (70 files / 1,030 tests) | **PASS** (13 / 116) | **PASS** (20 / 259) |
| `npm run test:pg` | **PASS** (7) | — | **PASS** (20) |
| `prisma validate` | **PASS** | — | — |
| audit `--audit-level=critical` | **PASS** | **PASS** | **PASS** |
| Workflow YAML | parsed & structure checked | — | parsed & structure checked |

The gate already caught one real problem during this session: a lint error in a new Watchdog contract test
failed `verify` and was fixed.

## 4. Release checklist (in addition to green CI)

1. **Migrations.**
   - Inbound `0005` runs at boot: back up the Neon branch first.
   - CallScheduler has no new migration in Phase 3.
   - If CallScheduler ever gains one, run `prisma migrate deploy` over the **direct** (non-pooler) URL (DB-2).
2. **Flags.** `LEAD_ORPHAN_REAP_ENABLED` stays **false**. Calling switches are unchanged.
3. **Monitoring.** After deploy, confirm the Watchdog shows the **caller-queue** worker on its heartbeat
   (MON-2) and that `/health` is 200.
4. **Contract.** If `/health/worker` changes, update `contracts/health-worker.v1.json`; both sides must still
   pass.
5. **Staged verification.** Run the owner-coordinated staged inbound test plan before publishing any Retell
   agent change.

## 5. Not yet covered by any gate

- Real-traffic behaviour on Render (needs staging).
- Live Retell agent configuration vs the docs (needs Retell API access in CI).
- Real Guided Boost contract (sandbox needed).
