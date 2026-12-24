# Investigation — the three orphaned outbound call records (DR-3)

> Investigated 2026-12-23 (read-only SQL on Neon `hidden-resonance-13968346` / `production`; code history).
> **Nothing was modified.** `LEAD_ORPHAN_REAP_ENABLED` is unset (off); the live reconciliation log reports
> `orphanedCallRecords:3, reapEnabled:false, reapedOrphans:0` every cycle.

## The records

| `call_records.id` | `leadId` | Created (UTC) | `status` | `retellCallId` | Lead (`lead_processing`) | Provider response (`lastError`) |
|---|---|---|---|---|---|---|
| `872243e3-6e59-49b8-8dd7-f56078aa60fc` | `f8b23adf-dfca-4c2c-89d1-9647cb9190b3` | 2026-10-27 20:15:36 | PENDING | NULL | `FAILED`, attempts 1, source POLL | **400** "Call country not supported: IE" |
| `2196fbde-7606-4480-8125-fc6650de9a77` | `b91b706a-fd80-4bd2-914a-ccafa2322ea6` | 2026-10-28 16:05:46 | PENDING | NULL | `FAILED`, attempts 1, source POLL | **402** "Credit balance exhausted" |
| `2dd2cb5a-e94a-48e0-9991-e7c637ddaebd` | `2845f3c5-142b-4fa6-9f9e-f73e24efa139` | 2026-10-28 17:01:29 | PENDING | NULL | `FAILED`, attempts 1, source POLL | **402** "Credit balance exhausted" |

All three rows are untouched since creation (`updatedAt = createdAt`), with no `startedAt`, `endedAt`, outcome,
agent, provider metadata, transcript or note. Each lead has exactly **one** call record (no later attempt), no
lifecycle events, and no Guided Boost status report (`statusReportStatus` NULL; these came from the old POLL path,
not the caller queue). Render logs for those dates are past the 30-day retention, so the database is the only record.

## Root cause

1. The orchestrator inserted the attempt row (`PENDING`) before calling Retell `create-call`.
2. Retell **rejected** the request (400 / 402). A rejected `create-call` returns no `call_id`, so **no call was placed
   and no provider id exists to recover**.
3. The orchestrator of that time marked the **lead** `FAILED` but never finalised the **attempt row**.
4. Fixed on **2026-10-30** in `1fc2421` (`recordPreDialFailure`: a provider refusal before dialling now sets the
   `CallRecord` to `FAILED`). No orphan has been created since; all three predate the fix.

## Answers

| Question | Answer |
|---|---|
| Did Retell accept the call? | **No.** 400 / 402 rejections; no call, no charge, no conversation. |
| Can a provider call id be recovered? | **No.** None was ever issued. |
| Could any lead be dialled again? | **Not automatically.** The leads are `FAILED` with no `nextRetryAt`, and a `FAILED` lead "awaits an explicit retry decision". In addition each `PENDING` row occupies the partial unique index `call_records_active_leadId_key`, which **blocks any new attempt** for these three leads. |
| Is it safe to resolve them? | **Yes, technically** — the leads are not in an active calling state and no call exists. But resolving **frees the index slot**, so these leads would become dialable again **if** anything later re-offers them (calling is enabled in production). Decide per lead whether it should ever be called (one number is in an unsupported country). |

## Proposed resolution — NOT executed, needs explicit approval

Mark each row `FAILED` with the reason the current code would have recorded, guarded so it can only touch these three
never-dialled rows. Backup branch `pre-phase3-20261223-1626` (`br-curly-leaf-ae2hhb46`) already contains them.

```sql
UPDATE call_records
SET status = 'FAILED', "disconnectionReason" = 'provider_refused_pre_dial', "endedAt" = now(), "updatedAt" = now()
WHERE id IN ('872243e3-6e59-49b8-8dd7-f56078aa60fc', '2196fbde-7606-4480-8125-fc6650de9a77', '2dd2cb5a-e94a-48e0-9991-e7c637ddaebd')
  AND "retellCallId" IS NULL
  AND status = 'PENDING';
-- expect: UPDATE 3. Afterwards G3-7 = 0 and the reconciliation WARN stops.
```

Alternatives: leave them (harmless log noise, and they keep blocking re-dial of these leads), or enable the reaper
(sets `CANCELED` / `orphaned_unreconciled` — less accurate than `FAILED` for a known provider refusal, and the reaper
stays on for future orphans).

## Resolution — executed 2026-12-24 11:37:44 UTC (approved; David confirmed the leads are not to be re-dialled)

Pre-check (read-only, immediately before): all three rows unchanged since creation — `PENDING`, `retellCallId` NULL,
no `startedAt`/`endedAt`/outcome/`disconnectionReason`, `updatedAt = createdAt`, one call record per lead, each lead
`FAILED` with its original Retell 400/402 error; no triggers on `call_records`.

Executed as one atomic `DO` block: lock the three rows by exact id (`FOR UPDATE`), re-assert every pre-condition above
plus the lead state, `RAISE EXCEPTION` (full rollback) unless exactly 3 matched, update by exact id, `RAISE EXCEPTION`
unless exactly 3 rows changed.

Verified afterwards:

| Check | Result |
|---|---|
| The three rows | `FAILED`, `disconnectionReason = provider_refused_pre_dial`, `endedAt = updatedAt = 2026-12-24 11:37:44.935Z`, `retellCallId` still NULL, `createdAt` unchanged |
| Other `call_records` | total 179 → 179; `FAILED` 37 → 40; rows modified since the pre-check = exactly these 3 ids |
| `lead_processing` | 0 rows modified |
| Orphans | G3-7 = 0; the reconciliation log reports `orphanedCallRecords:0` from the next cycle (last WARN 11:37:37) |
| Reaper | `LEAD_ORPHAN_REAP_ENABLED` still unset (off); `reapedOrphans:0` |
| Rows deleted | none |

Restore point if ever needed: Neon branch `pre-phase3-20261223-1626` (`br-curly-leaf-ae2hhb46`).
