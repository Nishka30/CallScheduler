# Checklist — Render health-check configuration

> **DONE 2026-12-24 ~11:31 UTC (owner, Render Dashboard).** Verified via the Render API: CS `/health/ready`, Inbound
> `/health/ready`, Watchdog `/health`. Saving the setting redeployed each service (trigger `service_updated`, same
> commits). All three pass; no restarts since.
> **Observation (G8):** one CS readiness failure at 14:28:37 UTC — `Database check timed out after 2000ms` (single
> slow cross-region round trip, Singapore → us-east-2). No restart, no consecutive failures (Render needs 15 s of
> them to stop routing). If this recurs, consider raising the CS readiness DB timeout to 3–4 s (still under Render's
> 5 s) or moving the CS health check to `/health` (liveness) — both are code/config changes needing approval.
> (Before 2026-12-24 the API showed `healthCheckPath: ""` on all three services: TCP check only.)
> **Status 2026-12-23 19:00 UTC:** the Phase 3 code is live (step 1 done). Re-measured from outside Render, 10 samples
> each, all 200: CS `/health/ready` 0.38–1.27 s, Inbound `/health/ready` 0.53–1.06 s, Watchdog `/health` 0.35–0.52 s —
> all well inside the 5 s timeout. Both readiness endpoints fail **only** when the database is unreachable or slower
> than 2 s; Inbound's `guided_boost_api` / `retell_webhook_key` entries check configuration presence only (no network
> call), so a Guided Boost outage cannot take Inbound out of routing.

## Render's behaviour (from Render docs, checked 2026-12-23)

- The HTTP check **times out at 5 s**. Any 2xx or 3xx response passes.
- **New deploy.** Traffic moves to the new instance only once it passes. If it does not pass within 15 min, the deploy is
  cancelled and the **old instance stays live**.
- **Running instance.** After **15 s** of consecutive failures, Render stops routing to it. These services run a single instance,
  so that is a full outage. After **60 s**, Render **restarts** it.

## Exact settings

| Service (id) | Health Check Path | Production timing, measured 2026-12-23 | 200 means | 503 means |
|---|---|---|---|---|
| CallScheduler (`srv-dbfgs8q9lscs73a3q56g`) | **`/health/ready`** | 0.34–0.55 s (3/3 = 200) | process up **and** DB answered within 2 s | DB unreachable or slower than 2 s |
| InboundAICallAgent (`srv-dbutqmuk1f9s73alnqe0`) | **`/health/ready`** | 0.52–1.59 s, first hit cold (3/3 = 200) | process up, `RETELL_API_KEY` set, DB answered within 2 s | key missing, or DB down or slow |
| Watchdog (`srv-dcie864ipgvc738qbpsg`) | **`/health`** | 0.34–0.43 s (3/3 = 200) | a monitoring cycle completed recently | no completed cycle yet, or the loop is **stale** (> 3 intervals) |

Code prerequisites, all part of the Phase 3 release:

- **Inbound readiness DB ping bounded at 2 s.** This changed on 2026-12-23. Before it, the ping could wait for the pool's 10 s connect
  timeout, beyond Render's 5 s. Test: `src/services/healthReadiness.test.ts`. A mutant without the bound is caught.
- **Watchdog stale-loop detection (MON-4).** The Watchdog's `/health` depends **only** on its own loop. A probe failure is
  a check result, not a loop failure, so a CS or Inbound outage **cannot** restart-loop the monitor.
- Do **not** use CS `/health/worker`. A stopped worker should trigger an alert, not a restart loop of the web process.

## Steps (for each service: Render → Settings → Health Check Path)

1. [ ] Deploy the Phase 3 code first. The Inbound 2 s bound and the Watchdog's MON-4 path depend on it.
2. [ ] Set the path from the table and save.
3. [ ] Watch the service events for "health check passed".
4. [ ] Record the configuration in the release notes. Consider capturing it in `render.yaml` (OPS-2).

## Trade-off to accept explicitly (owner decision)

| Choice | Benefit | Cost |
|---|---|---|
| **Readiness** (recommended: `/health/ready` for CS and Inbound) | A deploy with a broken DB URL, a missing Retell key or a failing boot is **never** promoted; the old instance stays. | A DB outage of ≥ 15 s takes the single instance out of routing, and Render restarts it at 60 s. Requests during a DB outage fail anyway (both services fail closed), but Retell then gets Render 5xx responses instead of app 5xx. Webhooks are retried; **tool calls on a live call are not**. |
| Liveness (`/health` for CS and Inbound) | A DB blip never takes the process out of routing. | A deploy that boots but cannot reach the DB is promoted. |

Neon scale-to-zero is **not** affected in practice. The CS database is already queried every minute by the Watchdog's
`/ops` polls, and the Inbound database by its 60 s CRM sweep.

## Rollback

Clear the Health Check Path field and save. Render falls back to the TCP port check.
