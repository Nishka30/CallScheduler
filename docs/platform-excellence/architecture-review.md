# Architecture Review

> Phase 3, 2026-12-23. Evidence-based: every statement below was verified in the code or against read-only
> production observation. Finding IDs refer to [findings-register.md](findings-register.md).

## 1. The system as it actually runs

| Service | Repo / Render | Live commit | Role | State |
|---|---|---|---|---|
| CallScheduler | `Nishka30/CallScheduler` · Singapore | `8874c54` | Outbound: ingests GB leads (queue mode in prod), dials via Retell, books via the `book_consultation` tool, reports outcomes to GB | Caller-queue worker running (30s); LeadWorker disabled; **calling disabled** (all queue metrics 0 for 4 days) |
| InboundAICallAgent | `davidurmann-alt/…` · Oregon | `af2e55d` | Inbound: Retell webhooks + 10 agent tools; identifies callers, captures inquiries/issues, books consultations, delivers call notes/records to GB | Live for HW + PH numbers |
| Watchdog | CallScheduler repo `watchdog/` · Oregon | `81b7443` | Read-only monitor: health, worker heartbeat, GB queue, ops/historical metrics, dashboard, dead-man's switch | Running; **alerts log-only** (MON-1) |
| Databases | Neon: CS `hidden-resonance`, Inbound `wispy-art` | — | Separate databases; no cross-service DB access | — |

All three services run as **single instances** (0.5 CPU / 512 MB). None has a Render health check (OPS-1).

## 2. Separation of responsibilities & coupling — sound

- **No shared database, no direct service-to-service calls.** The only runtime coupling is the Watchdog
  reading CallScheduler/Inbound HTTP endpoints. That contract is now pinned by a shared fixture tested on
  both sides (`contracts/health-worker.v1.json`; MON-2).
- **Guided Boost is the system of record**; both services treat it as an external, unreliable dependency
  (timeouts, retry classification, idempotency guards). This is the right shape.
- **State machines with DB-enforced invariants** carry the safety-critical logic:
  - outbound: version-CAS lead claim + partial unique index (one active call per lead), proven on real PG
    under 8-way concurrency;
  - inbound: atomic claim ledgers for issues and, now, bookings (BOOK-2).

## 3. Where complexity is NOT earning its keep (candidates — nothing removed)

| ID | What | Evidence | Recommendation |
|---|---|---|---|
| ARCH-1 | Five independent Guided Boost HTTP transports | each re-implements timeout/retry/backoff/`Retry-After`/error kinds; they already diverge (`rate_limited` vs `rate_limit`; CS calendar GET ignores `Retry-After`; inconsistent write identity headers) | one shared transport per repo, with the retry-safety rules (never retry non-idempotent writes) in one tested place |
| ARCH-2 | Near-duplicate code | `constantTimeEqual` ×3; LeadWorker ≈ CallerQueueWorker loop; inbound signature-verify+parse ×2; interactive client factory ×3 | extract shared helpers |
| ARCH-3 | Dead code / unused config / ignored tool args | full list in the register, each proven unreferenced by whole-repo search | remove in **one** dedicated, reviewed change — deliberately not mixed into the safety fixes |

These are maintainability items, not defects. Removing them now would add review risk to a change set that
is about safety. They are recommended as the first follow-up refactor.

## 4. Transaction boundaries & state — what changed in Phase 3

| Area | Before | After | Evidence |
|---|---|---|---|
| CS booking | check-then-act; concurrent calls could both book | per-lead advisory-lock critical section + persisted uncertainty marker (no schema change) | BOOK-1, real PG |
| Inbound booking | non-atomic `ATTEMPTED` write; uncertain stored as retryable | atomic CAS; uncertain held | BOOK-2/3, real PG e2e |
| Inbound migrations | session lock across transactions | transaction-scoped lock per file — pooler-safe | DB-1, real PG |
| Inbound sweeps | could overlap | single-flight | B1 |
| Tool argument trust | model-supplied phone / lead ids trusted | server-side identity and lead scope only | SEC-1..3 |

## 5. Configuration management

- All config is zod-validated at boot with safe defaults; secrets never logged (verified in both loggers).
- **Gaps:**
  - No infrastructure-as-code: build and start commands exist only in the Render dashboard (OPS-2).
  - Node is unpinned (`>=20.11`).
  - The Watchdog's alert channel is unconfigured in production (MON-1).
  - Whether the Neon URLs are pooled or direct is undocumented (DB-2).

## 6. Background processing

| Process | Interval | Overlap guard | Notes |
|---|---|---|---|
| CS LeadWorker / CallerQueueWorker | 60s / 30s (chained timeouts) | in-flight promise ✓ | backoff on errors ✓ |
| Inbound CRM / inquiry / issue sweeps | 60s | **single-flight (added, B1)** | bounded batches, idle-gated |
| Watchdog loop | 60s | **in-flight guard (added, MON-4)** | stale-loop `/health` (added) |

## 7. Verdict

The architecture is fundamentally sound: small services, clear ownership, DB-enforced invariants. Phase 3
found its weaknesses at the **edges**, not in the core design:
- trusting model-supplied identifiers;
- non-atomic booking;
- pooler-unsafe session state;
- a monitor that couldn't see the production worker or tell anyone.

Those edges are now fixed locally (or proposed where they need production action). The remaining
architectural work is consolidation (ARCH-1..3), not redesign.
