# Checklist — G3 production data checks (read-only)

> Gate **G3** of [deployment-and-rollback-plan.md](deployment-and-rollback-plan.md) §10, plus check **G3-L**, which runs
> **immediately before Stage 3**. Every statement below is a plain `SELECT` on application tables or the `pg_locks`
> catalog view. None writes, locks rows or calls a function with side effects. Run them one statement at a time in the
> Neon SQL editor or through a read-only `run_sql`. Record each result with the UTC time in the deploy log.
>
> Verified on 2026-12-23: every column exists in the **live** schema (checked through `information_schema.columns`),
> and every statement was executed verbatim against production. The results are shown as the **baseline**.

## Where to run

| Checks | Database | Neon project | Branch |
|---|---|---|---|
| G3-1 … G3-6, G3-L | Inbound | `wispy-art-07654907` | `production` = `br-damp-tooth-a1sbbasq` (database `neondb`) |
| G3-7 | CallScheduler | `hidden-resonance-13968346` | `production` = `br-wild-field-aei9qkdu` (database `neondb`) |

## When to run

- **G3-1 … G3-7:** after G2 (backups) and **before Stage 1**. Re-run G3-1 … G3-5 **within 15 minutes before Stage 3**, because
  Stage 3 is when the Inbound jobs that write to Guided Boost first start.
- **G3-L:** **immediately before Stage 3** (push I + J / `trigger_deploy`), and again before any roll-forward
  that follows an Inbound rollback.

## The checks

### G3-1 — failed in-call inquiries the new re-submit job would send to Guided Boost (must be 0)

```sql
SELECT count(*) AS inquiries_due_for_resubmit
  FROM inbound_calls
 WHERE status IN ('ENDED', 'ANALYZED')
   AND inquiry_status = 'FAILED'
   AND created_at >= now() - interval '25 hours';
```

The code's criteria (`findFailedInquiries`) are: status `ENDED`/`ANALYZED`, `inquiry_status = 'FAILED'`, created within
`INQUIRY_REDELIVERY_MAX_AGE_MS` (24 h), and idle for longer than `CRM_DELIVERY_RETRY_AFTER_MS` (60 s; not set on Render, so the default
applies). This check deliberately uses **25 h and no idle filter**. That makes it a **superset** of what the job would pick up,
so a 0 here guarantees 0 there, including for an inquiry that fails between the check and the deploy's first run.
**Pass: 0.** If > 0: stop, and decide explicitly whether that customer's inquiry should be re-submitted to Guided Boost.

### G3-2 — call results still waiting to be delivered to the CRM (must be 0)

```sql
SELECT count(*) AS crm_delivery_pending
  FROM inbound_calls
 WHERE status = 'ANALYZED'
   AND (crm_updated_at IS NULL OR call_record_sent_at IS NULL);
```

This is a superset of `findCrmDeliveryPending`, which also requires `updated_at` to be older than 60 s. That job already runs in
production today. A non-zero count means CRM notes or call records would be (re)sent around the restart. **Pass: 0.**

### G3-3 — bookings left in progress (must be 0)

```sql
SELECT count(*) AS bookings_attempted
  FROM inbound_calls
 WHERE booking_status = 'ATTEMPTED';
```

The new booking claim (BOOK-2) treats an `ATTEMPTED` row as "booking in progress" and refuses to book again on that
call. **Pass: 0.**

### G3-4 — Inbound calls in progress (must be 0: quiet window)

```sql
SELECT count(*) AS calls_in_progress
  FROM inbound_calls
 WHERE status NOT IN ('ENDED', 'ANALYZED');
```

A row that is not in a terminal state is either a live call or a record stranded by a previous restart. **Pass: 0** at
the moment of Stage 3. If > 0, wait. If the count stays the same for over an hour, investigate before deploying.

### G3-5 — issue-ledger baseline (must equal the recorded baseline)

```sql
SELECT count(*)                                AS ledger_rows,
       count(*) FILTER (WHERE status <> 'sent') AS ledger_not_sent,
       max(created_at)                         AS ledger_newest
  FROM inbound_issue_deliveries;
```

Before 0005, the table has **no** `issue`/`kind`/`urgency`/`updated_at` columns, so every row written before the
deploy has a NULL payload and can **never** be redelivered by the new job. This check proves the table is unchanged
between G3 and Stage 3, and it is the baseline for smoke test S7 ("row count unchanged by the migration").
**Baseline 2026-12-23:** `0 / 0 / NULL`. **Pass:** equals the baseline recorded at G3. A change means new inbound traffic
arrived; re-run G3-1 … G3-4.

### G3-6 — Inbound migration baseline (must be exactly 0001–0004)

```sql
SELECT string_agg(name, ',' ORDER BY name) AS applied_migrations
  FROM _migrations;
```

**Pass:** `0001_init.sql,0002_brand.sql,0003_crm_delivery.sql,0004_inbound_issue_deliveries.sql`. After Stage 3, S7
expects the same list plus `0005_issue_redelivery.sql`.

### G3-7 — CallScheduler orphaned call records (informational baseline)

```sql
SELECT count(*) AS orphan_call_records
  FROM call_records
 WHERE "retellCallId" IS NULL
   AND status IN ('PENDING', 'INITIATED', 'IN_PROGRESS', 'UNKNOWN')
   AND "createdAt" <= now() - interval '30 minutes';
```

This mirrors `countOrphanedCallRecords`: the same four `UNRESOLVED_STATUSES`. The age threshold is `LEAD_STUCK_CALLING_MS`. Production value
**1 800 000 ms = 30 min**, verified 2026-12-23 from CallScheduler's startup log (`"stuckCallingMs":1800000` in
`caller queue worker: crash-recovery reconciliation enabled`). The query's `interval '30 minutes'` matches it. If that log
line shows a different value at G3 time, substitute it. **Baseline 2026-12-23:
3.** This is not a pass/fail check. After Stage 2, expect one WARN per reconciliation cycle (`orphaned active call records detected`)
with this count. **No writes:** `LEAD_ORPHAN_REAP_ENABLED` is unset, so it stays off. See DR-3.

### G3-L — migration advisory lock (immediately before Stage 3; must be 0 / 0)

```sql
SELECT count(*)                                                  AS advisory_locks_total,
       count(*) FILTER (WHERE classid = 0 AND objid = 727413)    AS migration_lock_727413
  FROM pg_locks
 WHERE locktype = 'advisory';
```

The live (old) Inbound migration runner takes a **session** advisory lock on key `727413`. Through Neon's pooler, that
lock can leak and stay held on a pooled server connection. The new runner takes `pg_advisory_xact_lock(727413)` with
**no timeout**, so a leaked lock would make the new deploy's boot **wait indefinitely** (DR-1). For a `bigint` key,
`pg_locks` shows `classid` = the high 32 bits (0) and `objid` = the low 32 bits.
**Baseline 2026-12-23:** `0 / 0`. **Pass: both 0.** If `migration_lock_727413` > 0: do **not** start Stage 3. The lock clears when
its pooled server connection closes. Re-check after a few minutes, and if it persists, investigate before deploying.
Never terminate backends without explicit approval.

## Recording template

| Check | UTC time | Result | Pass? |
|---|---|---|---|
| G3-1 inquiries_due_for_resubmit | | | = 0 |
| G3-2 crm_delivery_pending | | | = 0 |
| G3-3 bookings_attempted | | | = 0 |
| G3-4 calls_in_progress | | | = 0 |
| G3-5 ledger_rows / not_sent / newest | | | = baseline |
| G3-6 applied_migrations | | | = 0001–0004 |
| G3-7 orphan_call_records (CS) | | | record (baseline 3) |
| G3-L advisory locks (just before Stage 3) | | | 0 / 0 |
