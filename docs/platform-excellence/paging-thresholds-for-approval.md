# F5 part C — Paging thresholds, for approval (NOT implemented)

> Presented separately as requested. **None of these rules exist in code or configuration.** Prerequisite:
> without a working alert channel (MON-1), "page" cannot reach anyone.
>
> **Evidence base:** production has had **no traffic** (4 days of queue snapshots are all zeros; 0 queue
> alerts), so the thresholds derive from:
> - the system's own time constants: stuck after 30 min; report retries 5 × 5 min; sweeps every 60 s; issue
>   redelivery cap 8 attempts / 24 h;
> - CallScheduler's existing internal alert rules: backlog ≥50 warn, stuck ≥1 critical, failed reports ≥10
>   warn, unreported terminals ≥5 warn.
>
> **Re-tune after two weeks of live calling.**

| # | Signal | Detects | Proposed rule | Why | False-positive risk | Page / warn |
|---|---|---|---|---|---|---|
| C1 | CS `stuckCalling` | a call in CALLING > 30 min with no terminal webhook (outcome may be lost) | ≥1 for 2 consecutive polls | the age is built into the metric; CS already rates it critical | low | **PAGE** |
| C2 | CS `reportsFailed` | final status not reaching Guided Boost | warn ≥10; page ≥10 sustained 30 min | matches the CS rule; 30 min > one retry cycle | low–med | warn → **PAGE** |
| C3 | CS `terminalsAwaitingReport` | backfill behind/disabled | warn ≥5 for 15 min | matches the CS rule | low | WARN |
| C4 | CS `eligibleBacklog` | dials not keeping up | warn ≥50 for 15 min, only while calling is enabled | matches the CS rule; harmless when calling is off | med | WARN |
| C5 | worker `consecutiveErrors` | worker alive but failing every cycle | warn ≥5; page ≥10 | ≈10+ min of total failure at 30 s + backoff | low | warn → **PAGE** |
| C6 | GB queue read failure | revoked key / GB down (keystone signal blind) | page after ≥15 consecutive failed polls | rides out blips; catches a revoked key within the hour | low | **PAGE** |
| C7 | ops-metrics 401/5xx | wrong `OPS_METRICS_KEY` / endpoint broken | warn after 3 polls | configuration drift, not an outage | low | WARN |
| C8 | Inbound issues needing review | uncertain/exhausted escalations a human must verify | warn >0; page if any is **urgent** and > 30 min old | an unverified urgent escalation is a customer-safety risk | low | warn / **PAGE** (urgent) |
| C9 | Inbound CRM delivery backlog | end-of-call notes/records not reaching GB | warn ≥10 for 15 min | the sweep retries every 60 s | low | WARN |
| C10 | Flap control (all checks) | oscillating check that never pages today | page when ≥3 of the last 5 polls are critical; close only after 2 consecutive ok | catches oscillation; prevents open/close storms | — | rule change |
| C11 | GB queue depth (saturates at 20) | depth-crit can't fire above 20 | depth ≥15 for 10 min + keep oldest-offer age ≥60 min as PAGE | age is the reliable signal once depth saturates | low | WARN (age: PAGE) |

**Implementation notes, once approved:**
- C8/C9 need a small key-protected Inbound ops-metrics endpoint (counts only), mirroring CallScheduler's.
- C1–C7 and C10–C11 are Watchdog `evaluate()` / incident-tracker changes behind config defaults, plus tests.
- Everything ships through the normal plan, with no production config change until approved.

**Please mark each row:** approve / adjust (new value) / reject.
