# Outbound-calling safety and Watchdog notification coverage

> Inspected 2026-12-24 against the live code (CS `e182dd4`, Watchdog `40eabb1`) and production state. Read-only;
> nothing here changed production. Items marked **tested** are covered by automated tests; **inspected** means verified by
> reading code, logs or data only.

## 1. Can anything place an outbound call while Guided Boost has outbound paused?

| Dial path | Production state | Can it dial? |
|---|---|---|
| Caller queue (`runCallerQueuePoll`) | running every 30 s (`CALLER_QUEUE_ENABLED`) | Only a lead **offered by Guided Boost**. With the pause in effect the queue is empty (`eligibleBacklog 0`, Watchdog `gb_queue:ok`). **Inspected** (logs) + **tested** (`callerQueue.service.test.ts`: master switch off → no fetch, no dial). |
| ELIGIBLE backstop | the queue sweeper hard-codes `eligibleBackstopEnabled: false` | **No.** Inspected (`buildQueueCallReconciliationSweeper`). |
| Lead worker (poll, retry sweep, re-evaluation sweep, POLL backstop) | **not started** — startup log `lead worker disabled (LEAD_WORKER_ENABLED=false)` | **No**, while `LEAD_WORKER_ENABLED` stays false. Inspected. |
| Manual scripts (`callOneLead`, `reevaluateLead`) | only run from a shell | Only by a human, and still gated by `RETELL_CALLING_ENABLED`. |

**Latent risk:** 101 leads are `ELIGIBLE` (source `POLL`, last touched 2026-11-05). They are unreachable today, but
enabling `LEAD_WORKER_ENABLED` would re-arm the POLL backstop and could dial them. Do not enable the lead worker
without reviewing those leads first.

**Today the Guided Boost pause is the only barrier** (`RETELL_CALLING_ENABLED=true`).

### Setting `RETELL_CALLING_ENABLED=false` as a second layer — implications

- **Effect:** `requireRetellCallingEnabled` fails first in every dial path; the queue poll returns before contacting
  Guided Boost (no fetch, no ingestion, no claim). Webhooks, the booking tool, reconciliation sweeps, status reports and
  `/health/*` are unaffected; the worker keeps running (`/health/worker` unchanged). **Tested** (master-switch tests).
- **Cost:** saving the variable redeploys CallScheduler (a restart; restarts the G8 window for CallScheduler).
- **Resume coupling:** when David resumes outbound, someone must also set it back to `true`. Until then, offers are not
  consumed; Guided Boost times them out, and the Watchdog's queue check raises a WARN/CRITICAL incident for depth/age —
  so a forgotten flag is visible, not silent.
- **Rollback caution (DR-4):** a Render *Rollback* to an older deploy restores that deploy's value (`true`).

## 2. Watchdog notification coverage

| Channel | What it covers | Pushes to a human? | Evidence |
|---|---|---|---|
| Dashboard (`/dashboard`, Basic-Auth, 30 s refresh) | current status, all 4 checks, **open** incidents, queue metrics, historical metrics | No — someone must look | inspected |
| Log alerts (`LogMailer`) | every incident **open / escalate / reminder / recovery**, full text, in the Watchdog's Render logs | No | inspected only (no direct test of the log-only mailer) |
| Incident tracker | debounce (consecutive failures), one alert per incident, bounded reminders (`RE_ALERT_INTERVAL_MS`), recovery only for incidents that alerted, correlated "stall" signature | n/a | **tested** (`core/incidents.test.ts`: one open + one recovery email per incident, reminders only after the interval, undelivered alerts re-sent; `loop.test.ts`: stall correlated into ONE email, ONE recovery email) |
| Dead-man's switch (`DEAD_MANS_SWITCH_URL`, configured) | the Watchdog itself: a ping after every completed cycle; the third party alarms when pings stop | **Yes**, through the third party's own notification settings (not visible from here) | inspected; no `dead-mans-switch ping failed` warning in the logs since 2026-12-23 |
| Render health check (`/health`) | a wedged Watchdog loop (`stale`) → removed from routing, restarted at 60 s | Render deploy-failure emails only (`notifyOnFail: default`) | inspected |
| Email (SMTP) | the same open/escalate/reminder/recovery alerts, pushed | **Yes** — the only push channel for incidents about CallScheduler, Inbound, the worker or the Guided Boost queue | not configured (`"email":false`) |

Incident history: open incidents are held **in memory** (lost on restart, re-detected after the debounce if the
problem persists); past alerts survive only in the logs (Render log retention). No Watchdog incident or alert was logged
between 2026-12-18 and 2026-12-24.

**Conclusion.** Detection, deduplication and recovery already work without email, and the Watchdog's own liveness is
pushed by the dead-man's switch. What is missing without SMTP is a **push notification when a monitored service
fails** — for example Inbound down while guests are calling, or the worker stalled — outside working hours. Whether
that is required is a business decision:

- **If someone checks the dashboard on a schedule** (and the dead-man's-switch provider notifies a person), the current
  coverage is adequate and SMTP is not needed.
- **If an Inbound outage must reach someone promptly**, a push channel is needed. Cheapest options: (a) SMTP through an
  existing mailbox provider the business already pays for — needs host, port, username, app password, a sending address,
  one approved test recipient and the operational recipients; (b) a small code change to signal the existing
  dead-man's-switch provider's failure endpoint when a critical incident opens (no new provider; needs approval and a
  check that the provider supports it).
