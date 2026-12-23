# Release Verification Checklist

> A release is **not** "fully verified" if any gate below is missing or skipped. Run per package
> from its own root. A change that crosses services runs the gate for every affected package.
>
> **Last full executed run (all three packages, this session):** every package typecheck 0, lint 0,
> build 0, tests pass — CallScheduler **1013**, InboundAICallAgent **230**, Watchdog **103** (total
> **1346**), plus **12/12** PGlite and **16/16** real PostgreSQL 17 multi-connection checks of the
> inbound repository SQL. Deltas this exercise: Inbound 169 → 230 (+1 FIX-2, +5 FIX-3, +3 FIX-4,
> +30 FIX-6, +22 FIX-7); Watchdog 102 → 103 (+1 FIX-5); CallScheduler 1006 → 1013 (+7 FIX-1, prior
> pass). Nothing committed or deployed.

## Per-package gates

### CallScheduler (`F:\TravelCallSetup\CallScheduler`)

```bash
npm run typecheck          # tsc --noEmit — 0 errors
npm run lint               # eslint . — 0 errors
npm test                   # vitest run — all pass (1013)
npm run build              # tsc -p tsconfig.build.json — 0 errors
npx prisma validate        # schema valid
npx prisma migrate status  # (needs DATABASE_URL) no pending/failed migration
```

### InboundAICallAgent (`F:\TravelCallSetup\InboundAgent\InboundAICallAgent`)

```bash
npm run typecheck          # if present, else: npx tsc --noEmit
npm run lint               # eslint . — 0 errors
npm test                   # vitest run — all pass (230; was 169 baseline)
npm run build              # 0 errors
# migrations run at boot (fail-loud); verify locally against a disposable DB only.
# Real-Postgres checks for repository SQL / migrations (never a network DB):
#  - PGlite (in-process WASM Postgres) semantic suite — FIX-6/7. Last run: 12/12.
#  - Disposable local PostgreSQL 17 server (embedded-postgres, 127.0.0.1, non-persistent)
#    with 8 independent connections — claim/lease/concurrency suite, FIX-7. Last run: 16/16.
#    Use an ABSOLUTE scratch data dir; never run it from inside the repo (see FIX-7 incident).
```

### Watchdog (`F:\TravelCallSetup\CallScheduler\watchdog`)

```bash
npm run typecheck || npx tsc --noEmit
npm run lint
npm test                   # vitest run — all pass (103; was 102 baseline)
npm run build
```

## Cross-cutting checks

- **Migration safety:** every CallScheduler migration is additive or a guarded index; the inbound
  raw-SQL runner is advisory-locked + per-file transactional + fail-loud. Review any new migration for
  reversibility and deploy ordering (migrations run before the server listens in both services).
- **Config consistency:** new env var has a zod entry + a safe default; a default-OFF flag must leave
  production behavior unchanged (verify by running the suite with the flag unset). New flags added this
  exercise: `LEAD_ORPHAN_REAP_ENABLED` (default false).
- **Safety-switch invariants:** `RETELL_CALLING_ENABLED` / `CALLER_QUEUE_ENABLED` gate all dialling;
  confirm a disabled system performs no external call and no DB write in the orchestrator.
- **Double-dial / double-booking invariants:** any change touching claim CAS, the partial unique index,
  the webhook merge, or the booking guard must keep its invariant test green and must not relax a guard.
- **Mock completeness:** a new exported function on a module that other tests `vi.mock` must be added to
  those mocks (vitest throws "No X export is defined on the mock" otherwise — see FIX-1).
- **Cross-service compatibility:** when the Retell tool/webhook contract or the GB contract changes,
  run the contract tests in both calling services (`agentConfigDocs.test.ts`, GB client tests).
- **Watchdog ↔ services probe contract (verified this session by direct read):** CallScheduler exposes
  `GET /health`, `/health/ready`, and `/ops/queue-metrics`; Inbound exposes `GET /health`, `/health/ready`
  (503 when a dependency is down). These match the watchdog's `CALLSCHEDULER_HEALTH_URL`,
  `CALLSCHEDULER_OPS_METRICS_URL`, and `INBOUND_HEALTH_URL`. After FIX-5, **both** a readiness 503
  (dependency down) and a fully-unreachable process (connection refused) grade `critical` (debounced),
  so each service's two down-modes now page. Re-verify these paths if any service's routing changes.

## Failure-injection / concurrency gates (must be present, not skipped)

- Outbound: claim race, active-attempt race (P2002), webhook duplicate/out-of-order/terminal-downgrade,
  uncertain-result-stays-CALLING, 429 requeue, reconciliation CAS races, **orphan reaper lead-state gating**.
- Inbound: `processed_events` idempotency, monotonic `advanceStatus`, CRM delivery crash-window markers +
  lease reclaim, issue dedup ledger (concurrent/repeat/uncertain), signature + replay window.
- Watchdog: probe timeout/non-200/malformed mapping, debounce, incident open/close/dedup, dead-man-switch.

## Release sign-off

- [ ] All per-package gates green (paste counts).
- [ ] New/changed migrations reviewed for safety + ordering.
- [ ] New flags default to the current production behavior.
- [ ] No safeguard weakened; invariant tests green.
- [ ] Behavioral changes at a safety boundary explicitly approved before deploy.
