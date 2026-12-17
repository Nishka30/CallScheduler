import type { CheckKey, CheckOutcome, Incident, Severity } from './types.js';

const RANK: Record<Severity, number> = { ok: 0, warn: 1, critical: 2 };

export interface TrackerConfig {
  /** Consecutive bad polls required before a critical incident is confirmed. */
  consecutiveFailuresCrit: number;
  /** Minimum gap between reminder re-alerts for a still-open incident. */
  reAlertIntervalMs: number;
  /** Whether warn-level incidents page (otherwise they are tracked silently). */
  alertOnWarn: boolean;
}

export type AlertType = 'open' | 'escalate' | 'reminder' | 'recovery';

export interface AlertAction {
  type: AlertType;
  incident: Incident;
}

export interface StepResult {
  actions: AlertAction[];
  open: Incident[];
}

const TITLES: Record<string, string> = {
  calling_stopped: 'Calling operation appears STOPPED',
  callscheduler_health: 'CallScheduler health probe failing',
  inbound_health: 'Inbound health probe failing',
  gb_queue: 'Guided Boost queue not draining',
  worker_heartbeat: 'Calling worker heartbeat stale',
};

/**
 * Stateful alert manager: applies cross-poll debounce, correlates the "calling has
 * stopped" signature, opens/escalates/recovers incidents, and enforces one email
 * per incident (plus bounded reminders). Deterministic and I/O-free — it RETURNS
 * the alert actions; the dispatcher performs the sending. That keeps alert policy
 * fully unit-testable with no network.
 */
export class IncidentTracker {
  private readonly streak = new Map<CheckKey, number>();
  private readonly open = new Map<string, Incident>();

  constructor(private readonly cfg: TrackerConfig) {}

  /** Current open incidents (for the Watchdog's own /health and deep reports). */
  snapshot(): Incident[] {
    return [...this.open.values()].map((i) => ({ ...i }));
  }

  /**
   * Marks a still-open incident's last alert as NOT delivered, so the next `step`
   * re-sends it. Called when a send failed, so a transient mail outage cannot shelve
   * a critical alert until the re-alert interval. A no-op if the incident has since
   * closed (its recovery path already handles that).
   */
  markAlertUndelivered(key: string): void {
    const inc = this.open.get(key);
    if (inc) inc.lastAlertAt = -1;
  }

  step(checks: CheckOutcome[], now: number): StepResult {
    const debounced = this.debounce(checks);
    const desired = this.correlate(debounced, now);
    const actions: AlertAction[] = [];

    // Recoveries: an open incident no longer desired has cleared.
    for (const [key, inc] of [...this.open]) {
      if (!desired.has(key)) {
        this.open.delete(key);
        // Only announce recovery for incidents a human was actually paged about.
        if (inc.lastAlertAt >= 0) {
          actions.push({ type: 'recovery', incident: { ...inc, updatedAt: now } });
        }
      }
    }

    // Opens, escalations, reminders.
    for (const [key, want] of desired) {
      const existing = this.open.get(key);
      if (!existing) {
        const inc: Incident = { ...want };
        if (this.alertable(inc)) {
          inc.lastAlertAt = now;
          actions.push({ type: 'open', incident: { ...inc } });
        }
        this.open.set(key, inc);
        continue;
      }
      const escalated = RANK[want.severity] > RANK[existing.severity];
      existing.severity = want.severity;
      existing.reason = want.reason;
      existing.evidence = want.evidence;
      existing.checks = want.checks;
      existing.title = want.title;
      existing.updatedAt = now;
      // -1 is the "never alerted" sentinel, distinct from an alert sent at now=0.
      const neverAlerted = existing.lastAlertAt < 0;
      if (this.alertable(existing) && (escalated || neverAlerted)) {
        existing.lastAlertAt = now;
        actions.push({ type: neverAlerted ? 'open' : 'escalate', incident: { ...existing } });
      } else if (
        this.alertable(existing) &&
        now - existing.lastAlertAt >= this.cfg.reAlertIntervalMs
      ) {
        existing.lastAlertAt = now;
        actions.push({ type: 'reminder', incident: { ...existing } });
      }
    }

    return { actions, open: this.snapshot() };
  }

  private alertable(inc: Incident): boolean {
    return inc.severity === 'critical' || (inc.severity === 'warn' && this.cfg.alertOnWarn);
  }

  /** Applies the consecutive-failure debounce to each check's instantaneous severity. */
  private debounce(checks: CheckOutcome[]): Map<CheckKey, { check: CheckOutcome; sev: Severity }> {
    const out = new Map<CheckKey, { check: CheckOutcome; sev: Severity }>();
    for (const c of checks) {
      const prev = this.streak.get(c.key) ?? 0;
      const streak = c.severity === 'ok' ? 0 : prev + 1;
      this.streak.set(c.key, streak);
      let sev: Severity;
      if (c.severity === 'ok') sev = 'ok';
      else if (c.severity === 'critical' && streak >= this.cfg.consecutiveFailuresCrit) {
        sev = 'critical';
      } else sev = 'warn';
      out.set(c.key, { check: c, sev });
    }
    return out;
  }

  /** Maps debounced check verdicts to desired incidents, grouping the stall signature. */
  private correlate(
    debounced: Map<CheckKey, { check: CheckOutcome; sev: Severity }>,
    now: number,
  ): Map<string, Incident> {
    const desired = new Map<string, Incident>();
    const consumed = new Set<CheckKey>();

    const cs = debounced.get('callscheduler_health');
    const q = debounced.get('gb_queue');
    // The unambiguous "calling has stopped" signature: CallScheduler unhealthy AND
    // the GB queue is critically backed up/aging — one incident, not two emails.
    if (cs && q && cs.sev !== 'ok' && q.sev === 'critical') {
      desired.set(
        'calling_stopped',
        this.buildIncident('calling_stopped', 'critical', [cs.check, q.check], now),
      );
      consumed.add('callscheduler_health');
      consumed.add('gb_queue');
    }

    for (const [key, { check, sev }] of debounced) {
      if (consumed.has(key) || sev === 'ok') continue;
      desired.set(key, this.buildIncident(key, sev, [check], now));
    }
    return desired;
  }

  private buildIncident(
    key: string,
    severity: Severity,
    parts: CheckOutcome[],
    now: number,
  ): Incident {
    const evidence: Record<string, string | number | boolean> = {};
    for (const p of parts) {
      for (const [k, v] of Object.entries(p.evidence)) evidence[`${p.key}.${k}`] = v;
    }
    return {
      key,
      title: TITLES[key] ?? key,
      severity,
      checks: parts.map((p) => p.key),
      reason: parts.map((p) => p.reason).join('; '),
      evidence,
      openedAt: now,
      updatedAt: now,
      lastAlertAt: -1,
    };
  }
}
