# Monitoring & Operational Excellence Assessment (incl. F5 part C proposals)

> Phase 3, 2026-12-23. IDs refer to [findings-register.md](findings-register.md). **No paging rule has been
> implemented or enabled.** The F5-c thresholds below are PROPOSALS awaiting your approval.

## 0. The precondition: nobody is paged today (MON-1, HIGH)

The production Watchdog logged at start-up: `"email":false` — *"SMTP/email not fully configured; alerts will
be LOGGED, not emailed"*. Every incident therefore becomes a log line. The only external signals are:
- the **dead-man's switch**, which only proves the Watchdog loop ran;
- a human looking at the dashboard.

**Until an alert channel is configured, no threshold below can page anyone.** Recommended order:
1. upgrade `nodemailer` to the fixed major (DEP-1);
2. configure SMTP (`SMTP_HOST`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`, credentials);
3. send one deliberate test alert;
4. then apply the approved F5-c thresholds.

## 1. Detection behaviour (current code, defaults: 60 s poll, 3-poll debounce)

| Condition | Severity | Time to page* | Notes |
|---|---|---|---|
| CS/Inbound unreachable or 5xx | critical | 2–3 min | unreachable was warn-only before FIX-5 |
| Readiness 4xx | warn | never | MON-10 |
| Calling worker stopped | critical | 2–3 min | **now covers the production queue worker** (MON-2 fixed) |
| Calling worker stale | warn 5 min, critical 15 min | ≈17–18 min | |
| Worker failing every cycle | — | **never** | looks fresh: `lastPollFinishedAt` is set even on failure (MON-6) |
| GB queue depth ≥20 / ≥3 past deadline | critical | 2–3 min | depth saturates at 20 (MON-5) |
| GB oldest offer ≥ 60 min | critical | ≈62–63 min | |
| GB queue read failure / revoked key | warn | never | MON-9 |
| Malformed GB queue body | warn | never (but no longer "healthy") | MON-3 fixed (was a false all-clear) |
| Ops-metrics 401/500 | dashboard only | never | MON-9 |
| Monitor wedged | `/health` 503 after 3 intervals; dead-man's switch stops | external | MON-4 fixed |
| Flapping check (ok/critical alternating) | — | **never** | any ok poll resets the debounce (MON-7) |
| Watchdog restart | — | re-pages a persisting fault once; recovery is lost for a fault that cleared meanwhile | MON-8 |

\* Only if an alert channel exists (MON-1).

## 2. Fixed in Phase 3 (local, verified)

- **MON-2:** heartbeat now sees the worker that actually calls. Pinned by a shared contract fixture tested in
  both CallScheduler and the Watchdog.
- **MON-3:** a malformed GB queue body is a read failure, not "drained".
- **MON-4:** cycles never overlap (3 overlapping cycles reproduced, then fixed); SMTP timeouts bounded at
  10 s / 10 s / 20 s; `/health` returns 503 when the loop is stale.
- **FIX-5** (earlier): hard-down is critical; the dashboard text no longer claims stuck calls page.

## 3. Evidence available for thresholds

Production has **no live traffic to calibrate against**. Four days of CallScheduler queue snapshots (every
~33 s) are **all zeros**, with **zero** `queue alert` lines, because calling is disabled. The proposals are
therefore derived from:
- the system's own **time constants**: stuck-calling after 30 min; status-report retries 5 × 5 min; CRM sweep
  60 s; issue redelivery cap 8 attempts / 24 h;
- CallScheduler's existing **internal alert rules** (`DEFAULT_QUEUE_ALERT_THRESHOLDS`: backlog ≥50 warn,
  stuck ≥1 critical, failed reports ≥10 warn, unreported terminals ≥5 warn), so paging agrees with what the
  service itself already calls a problem;
- **failure semantics**: whether a condition means lost customer outcomes or just delay.

They should be **re-tuned after two weeks of real traffic** once calling is enabled.

## 4. F5 part C — proposed thresholds (NOT implemented)

| # | Signal (source) | What it detects | Proposed rule | Why this threshold | False-positive risk | Page or warn |
|---|---|---|---|---|---|---|
| C1 | `stuckCalling` (CS ops metrics) | a call in CALLING > 30 min with no terminal webhook: outcome may be lost, lead parked | **≥1 for 2 consecutive polls** | the 30 min age is already built into the metric; CS itself rates it critical | low: requires a genuinely lost outcome or a broken webhook path | **PAGE** |
| C2 | `reportsFailed` (CS) | final-status delivery to GB failing (GB never learns the outcome; may re-offer) | **warn ≥10**; **page ≥10 sustained 30 min** | 10 matches the CS internal rule; 30 min > one full retry backoff cycle | low/med: a short GB outage triggers the warn only | WARN → PAGE if sustained |
| C3 | `terminalsAwaitingReport` (CS) | terminal offers with no status enqueued (backfill behind or disabled) | **warn ≥5 for 15 min** | matches the CS internal rule; backfill runs every cycle | low | WARN |
| C4 | `eligibleBacklog` (CS) | dials not keeping up with offers | **warn ≥50 for 15 min**, only while calling is enabled | matches the CS rule; backlog is expected and harmless when calling is off | med (intentional pauses) | WARN |
| C5 | worker `consecutiveErrors` (`/health/worker`) | worker alive but failing every cycle (MON-6) | **warn ≥5; page ≥10** | at 30 s with backoff, ≥10 errors ≈ 10+ min of total failure | low | WARN → PAGE |
| C6 | GB queue read failure (Watchdog) | revoked key / GB down: the keystone signal is blind (MON-9) | **page if failing ≥15 consecutive polls (15 min)** | long enough to ride out GB blips; short enough to catch a revoked key the same hour | low | **PAGE** |
| C7 | ops-metrics 401/5xx | wrong `OPS_METRICS_KEY` / endpoint broken | **warn after 3 polls** | configuration drift, not an outage | low | WARN |
| C8 | Inbound issues needing review (`countIssuesNeedingReview`, today only logged) | uncertain or exhausted escalations a human must verify | **warn >0**; page if any is **urgent** and >30 min old | an unverified urgent escalation is a customer-safety risk | low | WARN / PAGE (urgent) |
| C9 | Inbound CRM delivery backlog (`findCrmDeliveryPending` count, not yet exposed) | end-of-call notes / records not reaching GB | **warn ≥10 for 15 min** | the sweep retries every 60 s, so 15 min ≫ normal | low | WARN |
| C10 | Flap control (all checks) | MON-7 | page when **≥3 of the last 5 polls are critical**; close only after **2 consecutive ok** polls | catches oscillation; prevents open/close storms | — | rule change |
| C11 | Queue depth (MON-5) | depth saturates at 20 | replace depth-crit with **depth ≥15 for 10 min + oldest-offer age** | age is the reliable signal once depth saturates | low | WARN (age stays PAGE at 60 min) |

C8/C9 need a small **Inbound ops-metrics endpoint** (key-protected, counts only), mirroring CallScheduler's,
before the Watchdog can read them.

## 5. Other operational recommendations

- **OPS-1:** set Render health checks: CS `/health/ready`, Inbound `/health/ready`, Watchdog `/health`.
- **MON-8:** persist open incidents (or accept and document a one-off re-page after restart).
- **Dead-man's switch:** it proves the loop ran, not that alerts were delivered. After MON-1, also alert on
  `failed to send alert email` log lines, or ping the switch only after a successful send-capability check.
