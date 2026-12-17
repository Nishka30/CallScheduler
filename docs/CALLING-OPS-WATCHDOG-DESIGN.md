# Calling Operations Watchdog — Design (independent external monitor)

> **Status:** IMPLEMENTED in [`../watchdog/`](../watchdog/) (standalone package, its
> own toolchain, zero code dependency on CallScheduler). This document is the design
> it was built from; see [`../watchdog/README.md`](../watchdog/README.md) for setup,
> deployment, and the staging-validation checklist. It is a **read-only** monitor: it
> never places a call, never writes to Guided Boost or any CRM, never changes
> CallScheduler or Inbound state, and never touches Retell. Nothing has been deployed
> or connected to production, and no live email credentials are configured.

## 1. Why this exists (and why it must be independent)

CallScheduler already has **in-process** observability — the Phase E queue-health
sweep (`src/services/queueObservability.service.ts`: `buildQueueHealthSnapshot`,
`evaluateQueueAlerts`, `reportQueueHealth`) and the health endpoints
(`src/services/health.service.ts`). That is necessary but **not sufficient**: it
runs *inside* CallScheduler, so it dies exactly when CallScheduler dies. A crashed,
hung, or stopped CallScheduler cannot report that it has stopped. The single most
important outage — "calling has silently stopped" — is the one the in-process
monitor structurally cannot catch.

The Watchdog closes that gap. It is a **separate, tiny service, on separate infra**,
that observes the calling operation **from the outside** and alerts a human when it
looks unhealthy — and keeps working when CallScheduler (or Inbound) is down. The two
layers are defense in depth:

| Layer | Runs where | Catches | Blind spot |
|---|---|---|---|
| Phase E in-process observability | inside CallScheduler | queue backlog, stuck CALLING, failing status reports, unreported terminals — with rich internal detail | dies with the process; can't report its own outage |
| **Watchdog (this doc)** | separate service/host | CallScheduler down/stalled, queue not draining, health endpoints failing — from the outside | less internal detail than the in-process view |

## 2. What "unhealthy" means — failure modes to detect

1. **CallScheduler is down or unreachable** (crashed, OOM, stopped, network-partitioned, deploy stuck).
2. **CallScheduler is up but not draining the queue** (poller wedged, claims failing, Retell/GB auth broken) — offers accumulate and age past their `callBeforeAt` while nothing dials them. This is the 48-undialled class of failure, observed from the outside.
3. **Guided Boost caller queue backlog is growing** past a threshold, or the **oldest open offer** is older than it should ever be if calling were healthy.
4. **Inbound service is down or unreachable** (separate process, port 3100).
5. **The Watchdog itself has stopped** (dead-man's-switch — see §7).

Deliberately **out of scope** (belongs to the in-process layer or needs internals
the Watchdog can't see read-only): per-lead retry/cooldown correctness, exact
stuck-CALLING counts, webhook idempotency. The Watchdog answers one question well:
*"is the calling operation alive and making progress?"*

## 3. Signals — observable WITHOUT depending on CallScheduler

The Watchdog must not rely on CallScheduler self-reporting (a down service reports
nothing). It combines an **external liveness probe** with an **authoritative
business signal read straight from Guided Boost**:

| Signal | Source | Independent of CallScheduler? | What it tells us |
|---|---|---|---|
| **A. Health probe** | `GET {CALLSCHEDULER_HEALTH_URL}` (and the Inbound health URL) | yes — the Watchdog makes the request | process is up and its readiness check passes |
| **B. Queue drain** | `GET /api/caller/queue` on Guided Boost (same `X-Lead-API-Key`, read-only) | **yes — read straight from GB** | are open offers piling up / aging past `callBeforeAt` while nothing dials them |
| **C. Heartbeat freshness** *(optional, needs a tiny CallScheduler addition)* | a `last_cycle_at` field on CallScheduler's health/metrics endpoint | partly — stale value still readable if the process is up but wedged | the poll loop is actually running, not just the HTTP server |

**B is the keystone.** It is the only signal that distinguishes "CallScheduler is
healthily idle (queue genuinely empty)" from "CallScheduler is dead (queue full and
aging)" **without trusting CallScheduler at all** — because it is read from Guided
Boost. `GET /api/caller/queue` returns up to 20 oldest-first open offers with their
`callBeforeAt`; the Watchdog derives:
- **queue depth** (is it at/near the 20 cap repeatedly?),
- **oldest-offer age**, and
- **past-deadline count** (offers whose `callBeforeAt` is already in the past — these should never exist if calling is keeping up).

A persistently full queue with past-deadline offers, especially alongside a failing
health probe, is an unambiguous "calling has stalled" alarm — exactly David's
48-undialled scenario, caught from outside.

> Contract note: `GET /api/caller/queue` is the same read CallScheduler's
> `CallerQueueClient` already uses (confirmed against the live host). The Watchdog
> reuses that read **only** — it never claims, dials, or reports status. If Guided
> Boost later exposes a lightweight queue-metrics/count endpoint, prefer it (cheaper
> than listing), but it is not required.

## 4. Architecture

A small standalone Node + TypeScript service (the decided option), deliberately
minimal and boring:

```
            ┌─────────────────────────────────────────────┐
            │  Calling Operations Watchdog (separate infra)│
            │                                              │
   timer ──▶│  check loop (every CHECK_INTERVAL_MS)        │
            │    ├─ probe CallScheduler health   (A)        │──GET──▶ CallScheduler /health
            │    ├─ probe Inbound health         (A)        │──GET──▶ Inbound /health
            │    ├─ read GB caller queue         (B)        │──GET──▶ Guided Boost /api/caller/queue
            │    └─ (optional) read heartbeat    (C)        │
            │  evaluate(thresholds) ─▶ incidents            │
            │  alert dispatcher (email) with dedup/recovery │──SMTP─▶ ops inbox
            │  own health endpoint + dead-man's-switch ping │
            └─────────────────────────────────────────────┘
```

- **Language/stack:** Node 22 + TypeScript, ESM, strict — same discipline as the two
  existing services (shared patterns, zero shared runtime). Vitest for tests.
- **No database.** The Watchdog is stateless across restarts except for a small
  in-memory incident table (open incidents + last-alert timestamps) used for alert
  dedup. Losing it on restart is acceptable (at worst one duplicate alert).
- **Pluggable check + alert interfaces**, so checks and the email transport are
  dependency-injected and unit-testable with a fake `fetch`/SMTP — mirroring the
  `GuidedBoostClient` DI-`fetch` pattern.
- **Independence requirements (hard):**
  - Deploy on **different infrastructure** from CallScheduler (different host/VM/
    region/project) so a host or zone failure can't take both down.
  - **No code or runtime dependency** on CallScheduler or Inbound — it only makes
    outbound HTTP/SMTP calls. It is not in either repo's process.
  - Minimal dependencies (ideally just an HTTP client, a mail client, zod, pino) to
    minimize its own failure surface.

## 5. Checks, thresholds, and incident lifecycle

Each check yields `ok` / `warn` / `critical` with a short reason. Thresholds are
config, with sane defaults:

| Check | warn | critical |
|---|---|---|
| CallScheduler health probe | 1 failed probe | `N` consecutive failures (default 3) or 5xx |
| Inbound health probe | 1 failed probe | `N` consecutive failures |
| GB queue depth | depth ≥ `QUEUE_WARN` (e.g. 10) for ≥ `M` consecutive polls | depth at cap (20) for ≥ `M` polls |
| Oldest-offer age | ≥ `AGE_WARN_MS` | ≥ `AGE_CRIT_MS` |
| Past-deadline offers | ≥ 1 | ≥ `DEADLINE_CRIT` (e.g. 3) |
| Heartbeat freshness (if enabled) | stale > `HEARTBEAT_WARN_MS` | stale > `HEARTBEAT_CRIT_MS` |

**Debounce + dedup (no alert storms):**
- A critical fires only after `N` consecutive bad polls (configurable), so a single
  transient blip doesn't page anyone.
- One email per **incident**, not per poll. An incident opens on first critical and
  is remembered; re-alert only on escalation or after a `RE_ALERT_INTERVAL` (e.g.
  hourly reminder while still open).
- A **recovery email** is sent when a check returns to `ok`, closing the incident.
- Correlated signals are grouped: "health probe failing AND queue full + aging" is
  one incident ("calling operation appears stopped"), not three emails.

## 6. Alerting (email)

- Transport: SMTP (or a transactional-email API) via a small injected `Mailer`
  interface. Config: `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`, SMTP credentials.
- Email content: severity, which checks fired, the derived numbers (queue depth,
  oldest-offer age, past-deadline count, probe status), the time window, and a
  one-line "what this likely means" — **never** any PII (no phone numbers, no lead
  contents; the queue read exposes offer ids/deadlines, which the Watchdog treats as
  non-PII operational data and does not forward verbatim beyond counts/ages).
- Secrets (the `X-Lead-API-Key`, SMTP password) live in the Watchdog's own env, are
  attached only to the relevant request/transport, and are never logged — same rule
  as the existing services.

## 7. Who watches the watchdog? (dead-man's-switch)

A monitor that dies silently is worthless. Two cheap, independent safeguards:
1. The Watchdog **pings an external dead-man's-switch** (e.g. a healthchecks.io-style
   cron-ping URL) at the end of every successful check loop. If the Watchdog stops
   pinging, that third party alerts — independent of both the Watchdog and
   CallScheduler.
2. The Watchdog exposes its **own** `/health` endpoint for an external uptime check.

This keeps the trust chain honest: CallScheduler ← Watchdog ← external dead-man's
switch, each layer watched by something it cannot take down.

## 8. Configuration (env, validated once at boot)

```
CHECK_INTERVAL_MS                default 60000
CALLSCHEDULER_HEALTH_URL         required
INBOUND_HEALTH_URL               optional
GUIDED_BOOST_BASE_URL            default https://guided-boost.lovable.app
GUIDED_BOOST_API_KEY             required (read-only caller key; never logged)
QUEUE_WARN / QUEUE_CRIT          default 10 / 20
OFFER_AGE_WARN_MS / _CRIT_MS     defaults tuned to callBeforeAt norms
CONSECUTIVE_FAILURES_CRIT        default 3
RE_ALERT_INTERVAL_MS             default 3600000
ALERT_EMAIL_TO / _FROM + SMTP_*  required for alerting
DEAD_MANS_SWITCH_URL             optional but recommended
```

Secrets optional at boot with single `require*` enforcement points, mirroring both
existing services' env discipline.

## 9. Testing strategy

- Pure evaluator (`evaluateHealth(signals, thresholds) -> incidents`) unit-tested
  across the matrix: all-ok; queue full + aging + probe down (the stall case);
  transient single blip (must NOT alert before `N`); recovery; debounce; re-alert
  timing.
- Clients (`fetch`, SMTP) injected and faked — no network in tests, exactly like
  `GuidedBoostClient`'s tests.
- A couple of integration-style tests wiring the loop with fakes to prove: one email
  per incident, recovery email on return to ok, dead-man's-switch pinged only on a
  completed loop.

## 10. Phased build plan (when implemented)

1. Scaffold: env, logger, DI `fetch`, health endpoint, the check loop skeleton.
2. Check A (health probes) + the pure evaluator + alert dedup/recovery + email — this
   alone catches "service down".
3. Check B (GB queue read + depth/age/past-deadline derivation) — catches "up but not
   draining", the David 48-undialled class.
4. Dead-man's-switch ping + the Watchdog's own `/health`.
5. (Optional) Check C: add a tiny `last_cycle_at` to CallScheduler's health payload
   and consume it — the only change that would touch CallScheduler, done separately
   and only if wanted.

## 11. Constraints honored

Read-only throughout; no calls placed; no Guided Boost / CRM writes; no Retell
contact; no changes to CallScheduler or Inbound (step 5 is optional and separate); no
deploy; no secrets in logs or alert bodies; independent infra and lifecycle so it
survives a CallScheduler outage. Nothing in this document has been implemented.
