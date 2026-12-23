import { formatDuration } from '../lib/clock.js';
import type { CheckOutcome, Severity, Signals } from './types.js';

/** Threshold set the evaluator needs. Decoupled from `Env` for easy unit testing. */
export interface Thresholds {
  queueWarn: number;
  queueCrit: number;
  offerAgeWarnMs: number;
  offerAgeCritMs: number;
  pastDeadlineWarn: number;
  pastDeadlineCrit: number;
  heartbeatWarnMs: number;
  heartbeatCritMs: number;
}

const RANK: Record<Severity, number> = { ok: 0, warn: 1, critical: 2 };

/** Returns the most severe of the given severities. */
export function worst(...severities: Severity[]): Severity {
  return severities.reduce<Severity>((acc, s) => (RANK[s] > RANK[acc] ? s : acc), 'ok');
}

/**
 * Pure, instantaneous evaluation of ONE poll's signals into per-check verdicts.
 * It is deliberately stateless: cross-poll debounce, consecutive-failure counting,
 * correlation and alert dedup all live in the incident tracker, so this function is
 * trivially testable across the whole matrix.
 */
export function evaluate(signals: Signals, t: Thresholds): CheckOutcome[] {
  const checks: CheckOutcome[] = [];

  // --- A. CallScheduler health probe ---
  checks.push(healthOutcome('callscheduler_health', 'CallScheduler', signals.callScheduler));

  // --- A. Inbound health probe (only when configured) ---
  if (signals.inbound) {
    checks.push(healthOutcome('inbound_health', 'Inbound', signals.inbound));
  }

  // --- B. Guided Boost queue drain (keystone; only when configured) ---
  if (signals.queue) {
    const q = signals.queue;
    if (!q.ok) {
      checks.push({
        key: 'gb_queue',
        severity: 'warn',
        reason: `Guided Boost queue read failed: ${q.error ?? 'unknown error'}`,
        evidence: { read_ok: false, error: q.error ?? 'unknown' },
      });
    } else {
      const depth = q.depth ?? 0;
      const ageMs = q.oldestOfferAgeMs ?? 0;
      const past = q.pastDeadlineCount ?? 0;
      const depthSev: Severity =
        depth >= t.queueCrit ? 'critical' : depth >= t.queueWarn ? 'warn' : 'ok';
      const ageSev: Severity =
        ageMs >= t.offerAgeCritMs ? 'critical' : ageMs >= t.offerAgeWarnMs ? 'warn' : 'ok';
      const pastSev: Severity =
        past >= t.pastDeadlineCrit ? 'critical' : past >= t.pastDeadlineWarn ? 'warn' : 'ok';
      const severity = worst(depthSev, ageSev, pastSev);
      checks.push({
        key: 'gb_queue',
        severity,
        reason:
          severity === 'ok'
            ? 'Guided Boost queue is draining normally'
            : `Guided Boost queue not draining (depth ${String(depth)}, oldest ${formatDuration(ageMs)}, ${String(past)} past deadline)`,
        evidence: {
          depth,
          oldest_offer_age: formatDuration(ageMs),
          oldest_offer_age_ms: ageMs,
          past_deadline: past,
        },
      });
    }
  }

  // --- C. Worker heartbeat freshness (only when configured) ---
  if (signals.heartbeat) {
    const h = signals.heartbeat;
    if (!h.ok) {
      checks.push({
        key: 'worker_heartbeat',
        severity: 'warn',
        reason: `Worker status unreadable: ${h.error ?? 'unknown error'}`,
        evidence: { read_ok: false, error: h.error ?? 'unknown' },
      });
    } else if (h.enabled === false) {
      checks.push({
        key: 'worker_heartbeat',
        severity: 'ok',
        reason: 'Calling worker is intentionally disabled',
        evidence: { enabled: false },
      });
    } else if (h.running === false) {
      checks.push({
        key: 'worker_heartbeat',
        severity: 'critical',
        reason: 'Calling worker is enabled but its poll loop is NOT running',
        evidence: { enabled: true, running: false },
      });
    } else {
      const stale = h.staleMs ?? 0;
      const severity: Severity =
        stale >= t.heartbeatCritMs ? 'critical' : stale >= t.heartbeatWarnMs ? 'warn' : 'ok';
      checks.push({
        key: 'worker_heartbeat',
        severity,
        reason:
          severity === 'ok'
            ? 'Calling worker poll loop is fresh'
            : `Calling worker last polled ${formatDuration(stale)} ago`,
        evidence: {
          stale: formatDuration(stale),
          stale_ms: stale,
          ...(h.lastPollFinishedAt ? { last_poll_finished_at: h.lastPollFinishedAt } : {}),
        },
      });
    }
  }

  return checks;
}

function healthOutcome(
  key: 'callscheduler_health' | 'inbound_health',
  label: string,
  probe: Signals['callScheduler'],
): CheckOutcome {
  if (probe.ok) {
    return {
      key,
      severity: 'ok',
      reason: `${label} is reachable and ready`,
      evidence: {
        ...(probe.status !== undefined ? { status: probe.status } : {}),
        ...(probe.latencyMs !== undefined ? { latency_ms: probe.latencyMs } : {}),
      },
    };
  }
  // A failed readiness probe is CRITICAL when the service is unreachable (no response:
  // connection refused / timeout / DNS) OR returns a 5xx — in both cases the service is
  // not serving. Previously a hard-down (no status) was only `warn`, i.e. *less* severe
  // than a 503, so a completely-down service never paged (warn is non-paging unless
  // ALERT_ON_WARN). That is backwards; a hard-down is at least as serious as a 5xx.
  // Flapping is still prevented by the incident tracker's consecutive-failure debounce:
  // a single transient blip is held at `warn` and only a SUSTAINED failure escalates to
  // a paging critical. A non-5xx response (e.g. 4xx — a probe misconfiguration or auth
  // issue, not a down service) stays `warn` for investigation without paging.
  const unreachable = probe.status === undefined;
  const isServerError = typeof probe.status === 'number' && probe.status >= 500;
  const severity: Severity = unreachable || isServerError ? 'critical' : 'warn';
  let reason: string;
  if (unreachable) reason = `${label} is unreachable: ${probe.error ?? 'no response'}`;
  else if (isServerError) {
    reason = `${label} health probe returned a server error (${String(probe.status)})`;
  } else reason = `${label} health probe failed: ${probe.error ?? `status ${String(probe.status)}`}`;
  return {
    key,
    severity,
    reason,
    evidence: {
      ...(probe.status !== undefined ? { status: probe.status } : {}),
      ...(probe.error !== undefined ? { error: probe.error } : {}),
    },
  };
}
