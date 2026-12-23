# Cross-region DB latency (PERF-4) and pooled/direct verification (DB-2)

> 2026-12-23. All production evidence was gathered read-only: Render app logs, Render service metadata, and Neon
> `pg_stat_*` views with one read-only statement per call. Only booleans and counts were printed; no connection string,
> address or credential. **No database was moved and no setting was changed.**

## 1. Topology

| Service | Render region | Neon region | Path |
|---|---|---|---|
| CallScheduler | Singapore | **aws-us-east-2** (Ohio) | Asia ↔ US East |
| Inbound | Oregon | **ap-southeast-1** (Singapore) | US West ↔ Asia |
| Watchdog | Oregon | (no DB) | — |

Each service is far from its own database. Each would be close to the **other** service's database region.

## 2. Request latency vs. DB time, measured separately

### 2a. CallScheduler, production (Render app logs, 10 consecutive minutes, 2026-12-22 20:44–20:53 UTC)

| Route | Touches DB | Production `responseTime` | DB round trips (measured locally) | Local DB ms | Implied production cost per round trip |
|---|---|---|---|---|---|
| `/health/worker` | no | **0–1 ms** | 0 | 0 | — |
| `/ops/queue-metrics` | yes | **871–3063 ms** (typically ~1,050 ms) | 4 | 5.3–5.7 ms (warm) | **~260 ms** |
| `/ops/historical-metrics` | yes | **653–1518 ms** (typically ~880 ms) | 3 | 3.2–3.4 ms (warm) | **~290 ms** |

Reading the table:
- Without the DB, the process answers in about 1 ms, and the same queries take about 5 ms against a co-located database. So **more than 99%** of the
  production latency on DB-backed routes is spent on **round trips to the database**, not on computation or query execution.
- The ~3 s outliers (2 of 20) fit a cold connection, where TLS plus authentication add several more round trips.
- This agrees with the earlier Phase 3 figure of about 165 ms per query. The measurement then was a 5-query snapshot, at 830 ms.

### 2b. Inbound, round trips per request (measured on a local DB; Inbound has had no production traffic since 2026-12-05)

| Request (live-call path) | DB round trips | Projected DB time at 170–260 ms per round trip |
|---|---|---|
| `call_started` webhook | 17 | 2.9–4.4 s |
| `identify_caller` tool | **14** | **2.4–3.6 s** |
| `get_available_slots` tool | 6 | 1.0–1.6 s (plus Guided Boost) |
| `add_call_note` tool | 6 | 1.0–1.6 s |
| `log_issue` tool | **16** | **2.7–4.2 s** |
| `call_ended` webhook | 14 | 2.4–3.6 s |

These are **projections**, not measurements. The round-trip counts are measured; the per-round-trip cost is taken from
CallScheduler's production figure (US West ↔ Singapore is of the same order). The tool rows matter most: they run **while
the caller waits** on a live conversation. The instrumentation below measures the real figure from the first live call after
deploy.

## 3. Instrumentation added (safe, uncommitted)

The completion line of each access log entry (`request completed`) now carries **`dbQueries`** and **`dbMs`** next to
pino-http's **`responseTime`**, so `responseTime − dbMs` is the non-DB remainder.

- **CS.** A Prisma `$allOperations` query extension (`src/lib/prisma.ts`) covers model, raw and in-transaction operations.
- **Inbound.** A `pg` pool wrapper (`src/db/pool.ts`) times at the **caller**, for `pool.query` and for app-checked-out clients.
  pg-pool resumes a waiting acquire inside the **releasing** request's async context, so timing inside the driver would
  misattribute the wait.
- **Privacy.** Only a count and a duration are recorded. There is no SQL, parameter, row, or table name. Background sweeps,
  which run outside a request, are not counted.
- **Proof on real PostgreSQL.**
  - Inbound `src/testing/pg/dbTiming.pg.test.ts` (5) covers exactly-once counting, correct attribution **under pool
    contention**, no double count on client reuse, and failed queries being counted.
  - CS `tests/pg/dbTiming.pg.test.ts` (3) covers model, raw and transaction operations, and concurrent requests kept separate.
  - Through the real app wiring, CS `tests/dbTimingLog.test.ts` (2) checks the fields on the log line and that the body is never logged.
  - Mutants killed: an untimed `pool.query`, and a wrapper not removed on release.

After deploy, read the evidence from the logs: `request completed` lines where `dbQueries > 0`. Compare `dbMs / dbQueries` (production
cost per round trip) and `responseTime - dbMs`.

## 4. Options (owner decision; no database has been moved)

| Option | Effect | Cost and risk |
|---|---|---|
| A. Move each **Render service** next to its DB: CS → Ohio (`us-east`), Inbound → Singapore | Round trips drop to about 1–2 ms each | A new service (region is fixed at creation), new URL, and Retell webhook and tool URLs to update |
| B. Move each **Neon database** next to its service: CS DB → Singapore, Inbound DB → `us-west-2` | Same effect | A new Neon project (region is fixed per project), data migration, and a cut-over window |
| C. Reduce round trips (batch the 14–17 statements per request) | 2–5× fewer round trips | Code change in the claim and ledger paths that were just hardened; needs the same real-PG proof |
| D. Accept for now | None | 2–4 s DB time per live-call tool call (projected) |

Recommendation: measure first with the new instrumentation on the first staged inbound test call. If `identify_caller` /
`log_issue` exceed about 1.5 s, plan **B for Inbound**. It is the latency-critical service, and its DB is small: 0 rows in the issue
ledger, last call 2026-12-05.

## 5. Pooled vs. direct (DB-2): VERIFIED from metadata only

Neon's pooler is PgBouncer running **on the compute**. It reaches Postgres from `127.0.0.1`/`::1` as `application_name='pgbouncer'`.
A direct client appears with a **remote** address.

**CallScheduler: POOLED.**
- `pg_stat_activity` on `neondb`: a `pgbouncer` backend of local origin was opened at **21:02:37.534 UTC**, the exact second
  of the Watchdog's per-minute CS poll (CS logs show its requests at `:37`/`:38`). There were **no** remote-origin client
  sessions in any of 3 samples.
- `pg_stat_database` over 2 minutes: `xact_commit` +70 but `sessions` +1. Prisma (direct) would keep **persistent** remote
  backends, which would be visible. None were.

**Inbound: POOLED.**
- Over 2 sweep intervals (2 min): app-table scans +2, so the sweeps ran and queried. `sessions` **+0**.
- Inbound's `pg` pool closes idle clients after 30 s, and the sweep runs every 60 s. A **direct** connection must therefore open a new backend on
  every sweep (≥ +2). A flat counter means the queries rode PgBouncer's reused server connection.

**Consequences:**
- **Inbound boot migrations on the pooler are safe.** They use DB-1's **transaction-level** `pg_advisory_xact_lock`, which is correct under
  PgBouncer transaction mode.
- **CS Prisma has no `directUrl` (DB-2, still open).** `prisma migrate deploy` with the production `DATABASE_URL` would run
  through PgBouncer transaction mode, but Prisma Migrate takes a **session** advisory lock. Phase 3 adds **no** CS migration, so
  this does not block this release. For any future CS migration, run `migrate deploy` from a trusted shell with
  `DATABASE_URL` set to the **direct** (non-`-pooler`) string, or add `directUrl = env("DIRECT_URL")`.
- **Booking lock (BOOK-1) is unaffected.** It uses `pg_try_advisory_xact_lock` inside an interactive transaction, which is transaction-scoped
  and pooler-safe. This was proven on real PG.
