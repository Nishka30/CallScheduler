# Performance Assessment

> Phase 3, 2026-12-23. **Measured, not assumed.** All runs are LOCAL against disposable PostgreSQL 17
> (embedded, OS temp dir), with Guided Boost faked in-process (`https://gb.loadtest.invalid` never resolves; any
> other outbound request is refused). The scripts are in the repos and repeatable:
> `InboundAICallAgent/scripts/load/inbound-load.ts` and `CallScheduler/scripts/load/ops-metrics-load.ts`.
> Hardware: a developer Windows workstation. Absolute numbers will differ on Render 0.5 CPU, but the shape and
> bottlenecks hold.

## 1. Inbound — concurrent calls end to end (Guided Boost latency 150 ms ± 20%)

Each simulated call runs the real signed path: `call_started` → `identify_caller` → inquiry / issue / booking
(50/25/25) → `call_ended` → `call_analyzed` (with CRM note + call record).

| Concurrent calls | Calls | Throughput | p50 | p95 | p99 | Errors | DB lock waiters | Peak RSS |
|---|---|---|---|---|---|---|---|---|
| 1 | 4 | 1.1 calls/s | 166 ms | 385 ms | 392 ms | 0 | 0 | 96 MB |
| 5 | 20 | 5.3 | 168 | 365 | 386 | 0 | 0 | 110 MB |
| 10 | 40 | 10.8 | 156 | 352 | 385 | 0 | 0 | 122 MB |
| 25 | 100 | 23.4 | 172 | 382 | 423 | 0 | 0 | 129 MB |
| 50 | 200 | 33.4 | 251 | 520 | 567 | 0 | 0 | 165 MB |
| 100 | 400 | **37.9 (plateau)** | 421 | 879 | 935 | **0** | **0** | 203 MB |

**Bottleneck (PERF-1), measured.**
- `maxActiveBackends` pins at exactly **10** (the node-pg pool max) from 50 concurrent calls onward.
- The DB-only steps (`call_started`, `call_ended`) rise from **14–23 ms p50** at 10 concurrent to
  **247–330 ms** at 100, which is pool queueing. There is no lock contention.
- One call costs **≈85 DB transactions** for ≈4.4 Guided Boost calls, because every `update`/`recordLifecycle`
  re-reads the full record and timeline.

**Why this is not a production risk.**
- The test compresses a whole call into about one second. A real call spreads its ~7 requests over minutes.
- 100 truly simultaneous live calls ≈ 100 × 85 tx ÷ ~240 s ≈ **35 tx/s**. Measured capacity is
  ≈ 31.7 calls/s × 85 ≈ **2,700 tx/s**, i.e. **~75× headroom**.
- Retell concurrency and Guided Boost latency bind long before the database.

**DEFERRED** (documented): trim the per-call queries if call volume ever grows by 50×.

## 2. Inbound — degraded CRM (Guided Boost latency 2 s)

| Concurrent | Errors | identify p50 | submit_inquiry p50 | book p50 | `call_analyzed` p50 / p95 |
|---|---|---|---|---|---|
| 1 | 0 | 2,214 ms | 2,144 ms | — | 4,596 / 4,596 ms |
| 10 | 0 | 1,988 | 2,134 | 3,711 | 3,900 / 4,488 |
| 25 | 0 | 2,125 | 1,983 | 4,146 | 3,986 / 4,654 |

Correct under stress: no errors and no duplicates. Two latency effects follow directly from CRM latency.

- **PERF-2 (PROPOSED).** `call_analyzed` awaits two **sequential** CRM writes, each with a 10 s client timeout.
  Retell webhooks time out at **10 s** and are retried up to 2 more times (Retell docs). So a CRM slower than
  ~5 s per call makes Retell retry. The delivery claim keeps this correct; it's load amplification, not data
  damage. Fix: acknowledge first, deliver asynchronously (the sweep is the backstop).
- **Caller-facing silence** during `book_consultation` is ~4–4.7 s at a 2 s CRM. That's within Retell's 120 s
  tool timeout, but noticeable to the caller.
- **O1 (FIXED).** Before the fix, a slow or erroring CRM during `submit_inquiry` could produce **40 s+** of dead
  air, because it used the default client with retries. It is now bounded at 8 s with no retries.

## 3. CallScheduler — ops/historical metrics vs data volume

The real `buildHistoricalMetrics()` (polled by the Watchdog every 60 s) and `buildQueueHealthSnapshot()` were
run after the real `prisma migrate deploy`, against synthetic non-PII data spread over two years.

| Leads | Call records | Lifecycle events | Historical p50 / p95 | Queue snapshot p50 / p95 |
|---|---|---|---|---|
| 10,000 | 30,000 | 60,000 | 32 / 38 ms | 8 / 10 ms |
| 100,000 | 300,000 | 600,000 | 162 / 172 ms | 47 / 53 ms |
| 500,000 | 1,500,000 | 3,000,000 | **623 / 680 ms** | 186 / 325 ms |

Plan: **parallel index-only scan** on `call_records_createdAt_idx`, **0 heap fetches**. The cost grows linearly
because of the all-time range. At one poll per 60 s, even 500k leads uses about 1% of one DB core.
**DEFERRED (PERF-3).** The nightly CI job fails if the 100k-lead p95 exceeds 2 s.

## 4. Other measured or verified properties

| Item | Result |
|---|---|
| Outbound double-dial index | 8 concurrent `recordCallAttempt` → exactly 1 active attempt (real PG) |
| Booking lock overhead | the lock is held only for the booking critical section; other leads are never serialised (real PG) |
| Retry storms | none possible from the sweeps: single-flight + bounded batches + idle gates + attempt/age caps |
| Backpressure | the GB queue worker is in-flight-guarded with exponential backoff; Inbound tool calls fail fast (8 s, no retries) |
| Memory | ≤ 203 MB RSS at 100 concurrent compressed calls (512 MB plan) |

## 5. Not measured (and why)

- **Production latency:** no production traffic exists to sample (calling is disabled), and load against
  production is prohibited.
- **Render 0.5-CPU throughput:** needs a staging service. The shape is expected to hold; the absolute
  ceiling will be lower.
- **A real PgBouncer in the path:** not available locally (PGB-1). The CI job is prepared.
