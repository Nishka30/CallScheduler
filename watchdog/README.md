# Calling Operations Watchdog

An **independent, read-only external monitor** for the AI calling operation. It
answers one question well — *"is calling alive and making progress?"* — and emails a
human when the answer is no, **including when CallScheduler itself is down**.

It implements [`../docs/CALLING-OPS-WATCHDOG-DESIGN.md`](../docs/CALLING-OPS-WATCHDOG-DESIGN.md).

## Why it is a separate service

CallScheduler already has in-process observability (the Phase E queue-health sweep).
That dies exactly when CallScheduler dies, so it structurally cannot report the single
most important outage: *"calling has silently stopped."* This Watchdog closes that gap
by observing **from the outside** and surviving a CallScheduler outage.

### Independence (hard guarantees)

- **Zero code dependency.** Nothing here imports CallScheduler or Inbound. It lives in
  this folder for convenience only; it is its own npm package with its own
  `node_modules`, and it talks to everything over plain HTTP/SMTP.
- **No shared process, scheduler, or database.** It is stateless across restarts
  (a small in-memory incident table for alert dedup is the only state; losing it costs
  at most one duplicate alert).
- **Deploy it on different infrastructure** from CallScheduler (different host/VM/
  region/project) so a host or zone failure cannot take down both the caller and its
  monitor.

## What it checks

| Signal | Source (GET only) | Catches |
|---|---|---|
| CallScheduler health | `CALLSCHEDULER_HEALTH_URL` | process down / unreachable / 5xx |
| Inbound health (optional) | `INBOUND_HEALTH_URL` | inbound service down |
| **GB queue drain** (keystone) | `GET {GB}/api/caller/queue` | up but **not dialing** — offers piling up & aging past `call_before` |
| Worker heartbeat (optional) | `CALLSCHEDULER_WORKER_URL` (`/health/worker`) | HTTP up but the poll loop is wedged (stale `lastPollFinishedAt`) |

The GB queue read is the one signal that distinguishes "healthily idle (queue empty)"
from "dead (queue full and aging)" **without trusting CallScheduler at all** — it is
read straight from Guided Boost. It is the exact same read CallScheduler's
`CallerQueueClient` performs; the Watchdog only reads it (never claims, dials, or
writes) and forwards only **counts and ages**, never lead contents (no PII).

## Read-only & privacy

It never places a call, never writes to Guided Boost or any CRM, never changes
CallScheduler/Inbound/Retell state. Alert bodies contain severity, which checks fired,
and derived numbers (queue depth, oldest-offer age, past-deadline count, probe status)
— **never** phone numbers, names, emails, or lead contents. Secrets (the GB key, SMTP
password) are attached only to the relevant request/transport and are never logged.

## Who watches the watchdog

1. **Dead-man's switch** (`DEAD_MANS_SWITCH_URL`): pinged after every loop that
   completes. If the Watchdog crashes/hangs, the pings stop and that third party
   (e.g. healthchecks.io) alerts — independent of both the Watchdog and CallScheduler.
2. **Its own `/health`** on `WATCHDOG_PORT`: returns `200` only after a successful
   loop, `503` before the first loop or after a failed one, for an external uptime
   check.

Both work **without SMTP** — the dashboard and these two signals give full visibility
with email left entirely optional.

## Operations dashboard

A password-protected web dashboard reuses the same monitoring loop/evaluator — no
extra service, no SMTP:

- `GET /dashboard` — HTML; overall status, each monitored service's status/response
  time, worker enabled/running + last poll + heartbeat age, Guided Boost queue
  depth/oldest-offer age/past-deadline, open incidents + severity, the last completed
  monitoring cycle, and whether the monitoring loop itself is healthy/stale. Auto-
  refreshes every 30s and has a clear healthy and "waiting for first cycle" state.
- `GET /api/status` — the same snapshot as JSON.
- `GET /health` — unchanged: machine-readable, unauthenticated, correct status codes.

Enable it by setting **both** `DASHBOARD_USER` and `DASHBOARD_PASSWORD`. When either is
unset, `/dashboard` and `/api/status` return **404** (the dashboard is simply not
exposed). Credentials use HTTP Basic Auth (constant-time compared); always serve the
Watchdog over HTTPS so the header is encrypted.

**Open it after deployment:** browse to `https://<watchdog-host>/dashboard` and enter
the `DASHBOARD_USER` / `DASHBOARD_PASSWORD` you configured.

Optionally, set `CALLSCHEDULER_OPS_METRICS_URL` (CallScheduler's `/ops/queue-metrics`)
and `CALLSCHEDULER_OPS_METRICS_KEY` (matching its `OPS_METRICS_KEY`) to also show
CallScheduler's internal queue counts — eligible backlog, in-flight, **stuck-calling**,
status-report **pending/failed**, and **unreported terminals**. The secret is sent
server-side only (never to the browser). These counts are **display-only**: they are
not fed into incidents or alerts.

## Setup (local)

```bash
cd watchdog
npm install
cp .env.example .env     # then edit .env
npm run check            # typecheck + lint + test + build (all must pass)
npm run dev              # run with live reload
```

Minimum config to start: `CALLSCHEDULER_HEALTH_URL`. Add `GUIDED_BOOST_API_KEY`
(read-only caller key) to enable the keystone queue check. Without SMTP configured,
alerts are **logged, not emailed** (the `LogMailer`) — safe for local runs.

## Run (production)

```bash
npm ci
npm run build
node dist/index.js       # or: npm start
```

Deploy on infrastructure **separate** from CallScheduler. Set, at minimum:

- `CALLSCHEDULER_HEALTH_URL`, `INBOUND_HEALTH_URL`, `CALLSCHEDULER_WORKER_URL`
- `GUIDED_BOOST_API_KEY` (read-only caller key)
- `SMTP_HOST`/`SMTP_PORT`/`SMTP_SECURE`/`SMTP_USER`/`SMTP_PASSWORD`,
  `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`
- `DEAD_MANS_SWITCH_URL` (recommended)

Point an **external** uptime monitor at `http://<host>:<WATCHDOG_PORT>/health` and a
cron-ping monitor at your `DEAD_MANS_SWITCH_URL`. See [`.env.example`](.env.example)
for every option and its default.

## Alert behaviour

- A critical fires only after `CONSECUTIVE_FAILURES_CRIT` consecutive bad polls
  (anti-flap). One email per **incident**, not per poll; a reminder at most every
  `RE_ALERT_INTERVAL_MS`; a **recovery** email when it clears.
- "CallScheduler unhealthy **and** GB queue critical" is correlated into **one**
  incident ("Calling operation appears STOPPED"), not three emails.
- Warn-level issues are tracked and shown in reports but do not page unless
  `ALERT_ON_WARN=true`.
- A periodic deep digest (every `DEEP_CHECK_INTERVAL_MS`, default 8h) summarises
  overall state; emailed only when `DEEP_REPORT_EMAIL=true`.

## Tests

```bash
npm test
```

51 deterministic tests, no network: the pure evaluator across the ok/warn/critical
matrix; incident debounce, correlation, dedup, re-alert and recovery; each probe
against a fake `fetch` (healthy, 5xx, timeout, malformed); and an end-to-end loop with
fake fetch + fake mailer proving the stall case emits one correlated alert, recovery
sends exactly one email, and the dead-man's switch is pinged only on a completed loop.

## Staging-validation checklist

Run against **staging** endpoints (never production, and never with live email
credentials, until approved):

1. `npm run check` — all gates green.
2. Boot with a bad config (e.g. `CHECK_INTERVAL_MS=10`) → it refuses to start with a
   clear error. (Verified: config is validated once at boot.)
3. Boot against a staging CallScheduler that is **up** → `GET /health` returns `200`,
   `status: HEALTHY`, `openIncidents: 0`; no alert email.
4. Stop staging CallScheduler → within `CONSECUTIVE_FAILURES_CRIT` polls, one
   `CRITICAL` email arrives; `GET /health` shows the open incident.
5. Point `GUIDED_BOOST_API_KEY` at the staging GB caller key → confirm the queue check
   reports depth/age/past-deadline and that a backed-up staging queue raises the
   correlated "calling stopped" alert.
6. Restart staging CallScheduler → exactly one **recovery** email; `openIncidents`
   returns to 0.
7. Stop the Watchdog process → confirm the dead-man's switch provider fires and the
   external uptime check on `/health` goes red.
8. Confirm no alert body or log line contains a phone number, name, or email.

## Not done here (by constraint)

No live email credentials are configured, nothing is deployed, and no connection to
production has been made. Those are operational steps for the owner after review.
