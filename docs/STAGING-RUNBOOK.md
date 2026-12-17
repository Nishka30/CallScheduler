# Staging setup & validation runbook

Cross-service runbook for bringing **CallScheduler** (outbound), **InboundAICallAgent**
(inbound) and the **Calling Operations Watchdog** up in a **controlled staging**
environment, and validating the two reliability fixes under review.

> **Status:** PREPARED, not executed. Every step below is for a human operator to run
> against **staging**. Nothing here has been run against production, nothing is
> deployed, no live calls were placed, no production email was used.

Repo paths used below:
- CallScheduler: `CallScheduler/`
- Inbound: `InboundAgent/InboundAICallAgent/`
- Watchdog: `CallScheduler/watchdog/`

Code under validation: CallScheduler HEAD `8c1a709`, Inbound HEAD `93695b6` (both local,
unpushed). Prior commits intact.

---

## 0. Safety invariants (hold for the whole runbook)

These are enforced by config defaults — keep them:

| Invariant | How it is guaranteed |
|---|---|
| **No outbound calls** | `RETELL_CALLING_ENABLED=false` — `requireRetellCallingEnabled()` throws "No call was placed." Keep false for all of §6 except an explicitly approved live-call test. |
| No automatic dialing pipeline | `LEAD_WORKER_ENABLED`, `CALLER_QUEUE_ENABLED`, `LEAD_*_ENABLED`, `CALLER_*_ENABLED` all default **false**. |
| No production DB | Point `DATABASE_URL` at a **staging** Postgres only. |
| No production CRM writes | Point `LEAD_API_KEY_CALLER` / `GUIDED_BOOST_API_KEY` at a **staging/test** Guided Boost tenant only. If no GB staging exists, skip every step marked **[live-GB]**. |
| No production email | Use a **staging/sandbox** SMTP (Mailtrap/MailHog) or the default `LogMailer`. |
| No pushes, no history rewrite | All commits stay local; use `git revert`/`checkout`, never force-push. |

### Things I need you to provide or approve before execution

1. **Staging Postgres URLs** — one for CallScheduler (required), one for Inbound (required for the F1 crash-window drill). Can be the same instance, different databases.
2. **Staging Guided Boost base URL + caller API key** (`LEAD_API_KEY_CALLER` / `GUIDED_BOOST_API_KEY`), and **a disposable test lead id** in that GB tenant. **Approve [live-GB] steps** only if this is a non-production GB tenant.
3. **Staging Retell** — only if you want a live inbound/outbound call test (§6a-live, §6b-live). **Placing any real call needs your explicit approval** and a staging Retell agent + number pointed at the staging inbound webhook.
4. **Staging SMTP credentials** (sandbox) + a test recipient, for the Watchdog email tests — or confirm you want the `LogMailer` (alerts logged, not emailed).
5. **A dead-man's-switch URL** (e.g. a healthchecks.io check you create) for the Watchdog.
6. **A DB snapshot** of each staging database taken immediately before §4 migrations (your rollback point).

I will not create accounts, keys, SMTP transports, DMS URLs, or place calls — those are yours to provision/approve.

---

## 1. Prerequisites & infrastructure dependencies

| Dependency | CallScheduler | Inbound | Watchdog |
|---|---|---|---|
| Node | ≥ 20.11 (22 recommended) | ≥ 22 | ≥ 20.11 |
| Package manager | npm | npm | npm |
| Postgres (staging) | **required** | required for F1 drill | none |
| Guided Boost (staging tenant) | read + note write | read + note/record write | **read-only** queue |
| Retell (staging) | only if live-calling | only if live inbound call | none |
| SMTP (sandbox) | — | — | optional (else LogMailer) |
| External infra | — | — | **separate host/VM** from CallScheduler + an external uptime check + a dead-man's-switch provider |

**Independence:** deploy the Watchdog on infrastructure separate from CallScheduler so a host/zone failure cannot take down both the caller and its monitor. It has zero code dependency on either service (verified).

---

## 2. Environment variables

Each service validates its env once at boot and **never echoes a value** on failure.
Copy each `.env.example` to `.env` and fill in. Secrets are marked 🔒.

### 2a. CallScheduler (`CallScheduler/.env`)

| Variable | Req? | Secret | Staging value |
|---|---|---|---|
| `DATABASE_URL` | **yes** | 🔒 | `postgresql://…staging…?sslmode=require` |
| `RETELL_CALLING_ENABLED` | — | | **`false`** (keep off) |
| `LEAD_WORKER_ENABLED` | — | | `false` |
| `CALLER_QUEUE_ENABLED` | — | | `false` (set `true` only for an approved live ingestion test) |
| `LEAD_API_KEY_CALLER` | to reach GB | 🔒 | staging GB caller key (sent as `X-Lead-API-Key`) |
| `LEAD_API_BASE_URL` | — | | staging GB host (the built-in default points at the **live** GB host — override it for staging) |
| `CALLER_QUEUE_BASE_URL` | — | | staging GB host (same: override the live default) |
| `RETELL_API_KEY` | for webhook verify / calls | 🔒 | staging Retell key |
| `RETELL_FROM_NUMBER` | only to place calls | | staging E.164 number |
| `RETELL_AGENT_ID` / `RETELL_AGENT_NAME` | only to place calls | | staging agent |
| `CRM_AGENT_EMAIL` / `CRM_AGENT_NAME` | for CRM writes | | staging write identity |
| `PORT` | — | | e.g. `3000` |

> All the `*_ENABLED` sweep flags (`LEAD_REEVAL_ENABLED`, `LEAD_RETRY_ENABLED`, `LEAD_RECONCILE_ENABLED`, `CALLER_STATUS_RECONCILE_ENABLED`, `CALLER_DEADLINE_MONITOR_ENABLED`, `LEAD_ELIGIBILITY_AUTO_ENABLED`) default **false** — leave them off for baseline staging. Confirm the exact set and any others against `CallScheduler/.env.example`.

### 2b. Inbound (`InboundAgent/InboundAICallAgent/.env`)

| Variable | Req? | Secret | Staging value |
|---|---|---|---|
| `DATABASE_URL` | **for F1 drill** | 🔒 | staging Postgres (unset = in-memory, which cannot exercise crash recovery) |
| `RETELL_API_KEY` | to verify webhooks | 🔒 | staging Retell key |
| `GUIDED_BOOST_API_KEY` | to reach GB | 🔒 | staging GB caller key |
| `GUIDED_BOOST_BASE_URL` | — | | staging GB host |
| `GUIDED_BOOST_AGENT_EMAIL` / `_NAME` | — | | staging write identity (defaults exist) |
| `GUIDED_BOOST_BRAND` | — | | default brand code, e.g. `HW` |
| `INBOUND_BRAND_NUMBERS` | — | | `+1…=HW,+1…=TH` per-number brand map (empty = single brand) |
| `PORT` | — | | `3100` |
| `CRM_DELIVERY_SWEEP_ENABLED` | — | | `true` (default; only active with a DB) |
| `CRM_DELIVERY_SWEEP_INTERVAL_MS` | — | | `60000`; set lower (e.g. `10000`) during drills |
| `CRM_DELIVERY_RETRY_AFTER_MS` | — | | `60000`; set lower (e.g. `10000`) during drills |
| `CRM_DELIVERY_LEASE_MS` | — | | `120000`; set lower (e.g. `20000`) during drills |
| `CRM_DELIVERY_SWEEP_BATCH` | — | | `50` |

### 2c. Watchdog (`CallScheduler/watchdog/.env`)

| Variable | Req? | Secret | Staging value |
|---|---|---|---|
| `CALLSCHEDULER_HEALTH_URL` | **yes** | | `http://<scheduler-host>:<port>/health/ready` |
| `CALLSCHEDULER_WORKER_URL` | recommended | | `…/health/worker` (heartbeat) |
| `INBOUND_HEALTH_URL` | recommended | | `http://<inbound-host>:3100/health/ready` |
| `GUIDED_BOOST_BASE_URL` | — | | staging GB host |
| `GUIDED_BOOST_API_KEY` | keystone | 🔒 | **read-only** staging GB caller key |
| `ALERT_EMAIL_TO` / `ALERT_EMAIL_FROM` | for email | | test recipient / from |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASSWORD` | for email | 🔒 | **sandbox** SMTP (blank `SMTP_HOST` ⇒ LogMailer) |
| `DEAD_MANS_SWITCH_URL` | **required for watchdog-death detection** | 🔒 | your healthchecks.io-style ping URL |
| `WATCHDOG_PORT` | — | | `3200` |
| `CONSECUTIVE_FAILURES_CRIT` | — | | `3`; set `1` during drills for fast firing |
| `CHECK_INTERVAL_MS` | — | | `60000`; set lower (e.g. `10000`) during drills |
| `RE_ALERT_INTERVAL_MS` | — | | `3600000` |

Full option list + defaults: `CallScheduler/watchdog/.env.example`.

---

## 3. Build, start, validate, stop — per service

Run from each service directory. Install with `npm ci` (uses the committed lockfile).

### 3a. CallScheduler
```
cd CallScheduler
npm ci
npm run build                      # tsc -p tsconfig.build.json
npm start                          # node dist/server.js   (listens on $PORT)
# validate:
curl -s localhost:$PORT/health            # 200 liveness
curl -s localhost:$PORT/health/ready      # 200 ready / 503 if a dep is down
curl -s localhost:$PORT/health/worker     # worker status (enabled/running/lastPollFinishedAt)
# stop: SIGTERM/SIGINT (Ctrl-C) — graceful shutdown closes the server + pool
```

### 3b. Inbound
```
cd InboundAgent/InboundAICallAgent
npm ci
npm run build                      # tsc -p tsconfig.build.json
npm run migrate                    # node dist/db/migrate.js  (see §4) — run BEFORE first start
npm start                          # node dist/server.js   (listens on 3100)
# validate:
curl -s localhost:3100/health             # 200 liveness
curl -s localhost:3100/health/ready       # 200 ready / 503 if the DB is down
# stop: SIGTERM/SIGINT — graceful shutdown clears the CRM-delivery sweep timer + closes the pool
```

### 3c. Watchdog
```
cd CallScheduler/watchdog
npm ci
npm run check                      # typecheck + lint + test + build (must be green)
npm start                          # node dist/index.js    (listens on $WATCHDOG_PORT)
# validate:
curl -s localhost:3200/health             # 503 before first loop, then 200 with {status,lastLoopOk,openIncidents}
# stop: SIGTERM/SIGINT — stops the loop and closes its own server
```

Pre-flight gate (run in each dir, all must be green):
```
npm run typecheck && npm run lint && npm test && npm run build
```
Expected: CallScheduler **989** tests; Inbound **142** tests; Watchdog **53** tests; 0 tsc/lint errors.

---

## 4. Database migration safety

### 4a. Inbound (raw SQL: `migrations/0001_init`, `0002_brand`, `0003_crm_delivery`)
- **Runner:** `src/db/migrate.ts` — applies every `*.sql` not yet in `_migrations`, sorted, each file in **its own transaction**, serialized by a **session advisory lock** (safe if two instances boot together). Idempotent (`IF NOT EXISTS`). Auto-runs at startup **and** is available as `npm run migrate`.
- **0003 safety:** additive only — two **nullable, no-default** columns (`call_record_sent_at`, `crm_delivery_claimed_at`) → catalog-only, no table rewrite — plus one **partial** index whose predicate exactly matches the recovery-sweep query. Existing rows keep NULL markers; the sweep/webhook converge them. No backfill.
- **Caveat:** the plain `CREATE INDEX` briefly takes a write lock while it builds; the partial index is tiny so this is sub-second. `CREATE INDEX CONCURRENTLY` is **not** usable here (the runner wraps each file in a transaction; CONCURRENTLY cannot run in one) — acceptable for this low-volume table.
- **Staging procedure:**
  1. **Snapshot the staging DB** (your rollback point).
  2. `cd InboundAgent/InboundAICallAgent && npm run build && npm run migrate`
  3. Expected log: `migration applied` for any of `0001/0002/0003` not yet applied; re-running logs `migrations up to date`.
  4. Verify:
     ```sql
     SELECT column_name FROM information_schema.columns
       WHERE table_name='inbound_calls'
         AND column_name IN ('call_record_sent_at','crm_delivery_claimed_at');     -- 2 rows
     SELECT indexname FROM pg_indexes
       WHERE tablename='inbound_calls'
         AND indexname='idx_inbound_calls_crm_delivery_pending';                    -- 1 row
     ```

### 4b. CallScheduler (Prisma)
- **Runner:** Prisma. Staging deploy: `npm run prisma:migrate:deploy` (`prisma migrate deploy` — applies pending migrations, no schema drift, no data loss on additive migrations). Check status with `npm run prisma:migrate:status`.
- **Staging procedure:**
  1. **Snapshot the staging DB.**
  2. `cd CallScheduler && npm run prisma:migrate:status` → review pending.
  3. `npm run prisma:migrate:deploy`
  4. Re-run status → `Database schema is up to date`.
- **Rollback:** Prisma has no auto-down; roll back by **restoring the snapshot** (preferred) or applying a hand-written reverse migration. Do not run against production.

> **Do not run either migration against production.** Both are staging-only here.

---

## 5. Health / readiness verification (after §3-§4)

| Service | Command | Expected |
|---|---|---|
| CallScheduler | `curl -s localhost:$PORT/health/ready` | `200`, status ready |
| CallScheduler | `curl -s localhost:$PORT/health/worker` | 200, `{enabled:false,...}` (worker off in baseline) |
| Inbound | `curl -s localhost:3100/health/ready` | `200` (DB reachable) |
| Watchdog | `curl -s localhost:3200/health` | after 1 loop: `200 {"status":"HEALTHY"|"WARNING",...,"lastLoopOk":true}` |

---

## 6. Validation tests

> Each test is deterministic. Steps marked **[live-GB]** write a test note/record to the
> Guided Boost tenant your staging key points at — run only against a **non-production**
> GB tenant with a disposable test lead. Steps marked **[live-call]** place a real call —
> run only with your **explicit approval**.

### 6a. Inbound CRM crash-window (F1) — the duplicate-note fix

The fix is already proven by the committed unit tests (`npm test` → `crmDelivery.service.test.ts`:
reclaim-of-crashed-attempt flags `CRM_NOTE_POSSIBLE_DUPLICATE` and still resends; a clean
first delivery and a cleanly-failed-then-retried delivery do **not** false-flag).

To reproduce the exact post-crash state in staging **without timing a kill**, inject the
state a crash would leave (lease held by a crashed holder, note still unmarked) and let the
recovery sweep run. Lower the sweep knobs first (set in `.env`): `CRM_DELIVERY_SWEEP_INTERVAL_MS=10000`,
`CRM_DELIVERY_RETRY_AFTER_MS=10000`, `CRM_DELIVERY_LEASE_MS=20000`, restart Inbound.

1. Seed an ANALYZED call that looks mid-delivery after a crash (staging DB, disposable test lead id `L_TEST`):
   ```sql
   -- A crashed delivery: note unmarked (crm_updated_at NULL), lease held by the crashed
   -- holder (claimed_at older than the lease), status ANALYZED, idle long enough for the sweep.
   INSERT INTO inbound_calls (id, retell_call_id, direction, brand, status, outcome, lead_id,
                              crm_delivery_claimed_at, created_at, updated_at)
   VALUES (gen_random_uuid(), 'call_f1_drill', 'inbound', 'HW', 'ANALYZED', 'INFORMATION_PROVIDED',
           'L_TEST', now() - interval '1 minute', now() - interval '2 minutes', now() - interval '2 minutes');
   ```
2. Watch the Inbound logs for the next sweep cycle. **Expected:**
   - log `crm delivery sweep complete` with `delivered: 1`;
   - a `CRM_NOTE_POSSIBLE_DUPLICATE` lifecycle event recorded (not silent);
   - the note delivered **[live-GB]** (one note on `L_TEST`, body contains `Retell call id: call_f1_drill`);
   - `crm_updated_at` and `call_record_sent_at` now set.
   ```sql
   SELECT crm_updated_at, call_record_sent_at, crm_delivery_claimed_at FROM inbound_calls
     WHERE retell_call_id='call_f1_drill';                 -- first two NOT NULL, claim NULL (released)
   SELECT event_type FROM call_events
     WHERE retell_call_id='call_f1_drill' AND event_type='CRM_NOTE_POSSIBLE_DUPLICATE';   -- 1 row
   ```
3. Negative control: seed a second row **without** a stale claim (`crm_delivery_claimed_at = NULL`),
   let the sweep deliver it, and confirm **no** `CRM_NOTE_POSSIBLE_DUPLICATE` event (clean first delivery).
4. (Optional) **[live-call]** End-to-end: with staging Retell pointed at the inbound webhook, place one
   approved test call; confirm a single note with no possible-dup event on a clean run.
5. Cleanup: delete the drill rows and the test notes on `L_TEST` in GB.

### 6b. Outbound queue, provider-failure & recovery (CallScheduler)

Keep `RETELL_CALLING_ENABLED=false` throughout (no dialing).

1. **Deterministic suites** (no network, fakes) — the authoritative provider-failure/recovery proof:
   ```
   cd CallScheduler && npm test
   ```
   Expected: **989 pass**, including `callerQueue*`, 429 Retry-After honouring + cap, reconciliation,
   terminal-report backfill, and batch failure-injection (one failure cannot strand the batch).
2. **Dry pipeline against staging GB** (reads the real staging queue, never dials):
   ```
   npm run poll:leads:preview        # ingest + classify, no side effects
   npm run poll:leads:dry            # full pipeline up to the dial gate
   ```
   Expected: leads ingested/classified; at the dial boundary, `RETELL_CALLING_ENABLED is false;
   … No call was placed.` — pipeline exercised, zero calls.
3. **Provider-failure (live)** — only with approval: enable staging Retell and point it at a sandbox
   that returns 429/5xx to observe the live backoff/cooldown + cap. Deferred unless you approve.

### 6c. Watchdog — critical-alert, recovery-email, SMTP-failure, dead-man's-switch

Set drill knobs: `CONSECUTIVE_FAILURES_CRIT=1`, `CHECK_INTERVAL_MS=10000`. Use sandbox SMTP (or LogMailer).

1. **Healthy baseline:** all targets up → `curl localhost:3200/health` = `200 HEALTHY`, `openIncidents:0`,
   no alert email, and your **dead-man's-switch shows a ping** each loop.
2. **Critical alert:** stop staging CallScheduler (or point `CALLSCHEDULER_HEALTH_URL` at a dead port).
   Within `CONSECUTIVE_FAILURES_CRIT` polls → **one** CRITICAL email (subject `[Watchdog] CRITICAL …`);
   `/health` shows the open incident. Leave it a few cycles → **no** email storm (one per incident).
3. **Recovery email:** bring CallScheduler back → **one** `RECOVERED` email; `openIncidents` → 0.
4. **SMTP-failure (F2):** make SMTP unreachable (wrong `SMTP_HOST`) while a critical is open → Watchdog
   log `failed to send alert email; will retry next cycle`; the **next** cycle re-attempts the send
   (it is **not** shelved for the re-alert interval). Restore SMTP → the critical is delivered.
5. **Dead-man's-switch:** `kill` the Watchdog process → pings stop → your external DMS provider fires
   a "missing check-in" alert, and the external uptime check on `/health` goes red. This proves watchdog
   death is detectable even though the dead process cannot report itself.

---

## 7. Privacy check (no PII in logs or alerts)

After running §6, scan every service's captured logs and the Watchdog's sent alerts for any phone,
name, email, or transcript value (static review already confirmed loggers carry only ids/counts):

```
# against collected log files / alert bodies for each service
grep -nEi '\+?[0-9]{7,}|@[a-z0-9.-]+\.[a-z]{2,}|transcript|Agent:|Caller:' <logfile> \
  | grep -vEi 'retellCallId|leadId|callRecordId|call_id|lead_id|appointment' || echo "CLEAN: no PII found"
```
Expected: `CLEAN`. The only id-like tokens present should be `retellCallId`/`leadId`/`callRecordId`
and GB offer ids — never a caller's phone/name/email or transcript text. The CRM note body (which
does contain the transcript) is sent to GB over HTTPS, **not** written to logs or alert emails.

---

## 8. Final staging execution checklist (ordered)

| # | Step | Expected result |
|---|---|---|
| 1 | Provide the §0 credentials/approvals; snapshot each staging DB | Snapshots stored (rollback point) |
| 2 | Pre-flight gates in all three dirs (`typecheck && lint && test && build`) | CS 989 / Inbound 142 / Watchdog 53 pass; 0 errors |
| 3 | Fill `.env` for all three from the §2 tables | `RETELL_CALLING_ENABLED=false`; staging-only secrets |
| 4 | Inbound migrate (§4a) | 0001-0003 applied; columns + partial index present |
| 5 | CallScheduler Prisma deploy (§4b) | `schema up to date` |
| 6 | Start all three services (§3) | health endpoints green; Watchdog `lastLoopOk:true` |
| 7 | §6a F1 crash-window drill | sweep delivers; `CRM_NOTE_POSSIBLE_DUPLICATE` recorded; markers set; negative control clean |
| 8 | §6b outbound suites + dry pipeline | 989 pass; dry run stops at the dial gate ("No call was placed"); **0 calls** |
| 9 | §6c Watchdog alert/recovery/SMTP/DMS drills | one critical, one recovery, retry-on-SMTP-failure, DMS fires on kill |
| 10 | §7 privacy scan | `CLEAN` |
| 11 | Stop all services (SIGTERM) | graceful shutdown; timers cleared; pools closed |
| 12 | Cleanup drill rows + test GB notes | staging DB/CRM returned to pre-drill state |

**GO to production** only after steps 7, 8, 9 pass, you provision the Watchdog's `DEAD_MANS_SWITCH_URL`
+ external uptime check as **required** (not optional), and you accept the documented at-least-once
note semantics (a crash-window duplicate is possible but now logged as `CRM_NOTE_POSSIBLE_DUPLICATE`
and reconcilable by Retell call id).

---

## 9. Rollback procedures

| Scope | Rollback |
|---|---|
| **Running services** | SIGTERM each (graceful). Watchdog + Inbound are safe to stop anytime; the Inbound sweep timer is unref'd and cleared on shutdown. |
| **Inbound DB (0003)** | Restore the pre-migration snapshot (preferred). Or, since 0003 is additive/harmless, leave it; to fully revert: `DROP INDEX IF EXISTS idx_inbound_calls_crm_delivery_pending; ALTER TABLE inbound_calls DROP COLUMN IF EXISTS crm_delivery_claimed_at, DROP COLUMN IF EXISTS call_record_sent_at;` then `DELETE FROM _migrations WHERE name='0003_crm_delivery.sql';` |
| **CallScheduler DB** | Restore the pre-deploy snapshot (Prisma has no auto-down). |
| **Code** | All commits are local and unpushed. To step back: `git checkout <prior-SHA>` or `git revert <SHA>` (never force-push, never rewrite history). Prior SHAs: Inbound `e0979d8`→`98f57a3`; CallScheduler `e01c5e5`→`5e1b96f`→`10c2bc4`. |
| **Config** | Setting `CRM_DELIVERY_SWEEP_ENABLED=false` (Inbound) disables the recovery sweep; stopping the Watchdog disables all monitoring. No data is mutated by either. |
| **GB test data** | Delete the drill notes on the disposable test lead; the Watchdog never writes to GB. |

---

## 10. What stays blocked (your explicit approval required)

- Placing **any** real inbound/outbound call (staging Retell live test).
- Any step marked **[live-GB]** against a production Guided Boost tenant.
- Using production SMTP credentials or a production email list.
- Running either migration against a production database.
- Pushing commits, deploying, or connecting any service to production.

I have not performed any of these and will not without your explicit go-ahead.
