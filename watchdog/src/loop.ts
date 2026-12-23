import { evaluate, worst, type Thresholds } from './core/evaluate.js';
import { IncidentTracker } from './core/incidents.js';
import { AlertDispatcher } from './alerts/dispatcher.js';
import { probeHealth } from './probes/healthProbe.js';
import { probeQueue } from './probes/queueProbe.js';
import { probeWorkerHeartbeat } from './probes/workerHeartbeatProbe.js';
import { probeOpsMetrics } from './probes/opsMetricsProbe.js';
import { probeHistoricalMetrics } from './probes/historicalMetricsProbe.js';
import { pingDeadMansSwitch } from './deadmanswitch.js';
import { queueCheckEnabled, historicalMetricsUrl, type Env } from './config/env.js';
import { systemClock, type Clock } from './lib/clock.js';
import { logger as defaultLogger, type Logger } from './lib/logger.js';
import type { FetchImpl } from './probes/http.js';
import type { Mailer } from './alerts/mailer.js';
import type {
  EvaluationReport,
  HistoricalSignal,
  Incident,
  OpsMetricsSignal,
  OverallStatus,
  Severity,
  Signals,
} from './core/types.js';

export interface WatchdogDeps {
  env: Env;
  mailer: Mailer;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: FetchImpl;
  clock?: Clock;
  logger?: Logger;
}

/** Snapshot of the Watchdog's own liveness, served from its /health endpoint. */
export interface WatchdogHealth {
  status: OverallStatus;
  lastLoopAt: number | null;
  lastLoopOk: boolean;
  openIncidents: number;
  checkIntervalMs: number;
  /**
   * True when the loop has completed before but not within the last
   * {@link STALE_LOOP_INTERVALS} check intervals — i.e. the monitor itself is wedged
   * (a hung probe or alert send). `/health` reports 503 when stale (Phase 3 MON-4).
   */
  stale: boolean;
}

/** How many check intervals without a completed cycle make the monitor "stale". */
export const STALE_LOOP_INTERVALS = 3;

/**
 * The most recent complete monitoring state, served to the operations dashboard
 * and /api/status. `report` is null until the first cycle has completed, so the
 * dashboard can show a clear "waiting for first cycle" state. `generatedAt` is
 * when the snapshot was taken (used to detect a stale monitoring loop).
 */
export interface DashboardSnapshot {
  generatedAt: number;
  health: WatchdogHealth;
  report: EvaluationReport | null;
  ops: OpsMetricsSignal | null;
  historical: HistoricalSignal | null;
}

const STATUS_FROM_SEVERITY: Record<Severity, OverallStatus> = {
  ok: 'HEALTHY',
  warn: 'WARNING',
  critical: 'CRITICAL',
};

/**
 * The monitoring loop: gather signals from the outside, evaluate them, manage
 * incidents/alerts, emit the periodic deep digest, and ping the dead-man's switch
 * when (and only when) a loop completes. It never mutates any observed system.
 */
export class Watchdog {
  private readonly env: Env;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchImpl | undefined;
  private readonly thresholds: Thresholds;
  private readonly tracker: IncidentTracker;
  private readonly dispatcher: AlertDispatcher;

  private timer: NodeJS.Timeout | undefined;
  /** A cycle is running; overlapping ticks are skipped, never run concurrently (MON-4). */
  private inFlight = false;
  private lastLoopAt: number | null = null;
  private lastLoopOk = false;
  private lastStatus: OverallStatus = 'HEALTHY';
  private lastDeepAt = 0;
  private openIncidents: Incident[] = [];
  private lastReport: EvaluationReport | null = null;
  private lastOps: OpsMetricsSignal | null = null;
  private lastHistorical: HistoricalSignal | null = null;

  constructor(deps: WatchdogDeps) {
    this.env = deps.env;
    this.clock = deps.clock ?? systemClock;
    this.logger = deps.logger ?? defaultLogger;
    this.fetchImpl = deps.fetchImpl;
    this.thresholds = {
      queueWarn: this.env.QUEUE_WARN,
      queueCrit: this.env.QUEUE_CRIT,
      offerAgeWarnMs: this.env.OFFER_AGE_WARN_MS,
      offerAgeCritMs: this.env.OFFER_AGE_CRIT_MS,
      pastDeadlineWarn: this.env.PAST_DEADLINE_WARN,
      pastDeadlineCrit: this.env.PAST_DEADLINE_CRIT,
      heartbeatWarnMs: this.env.HEARTBEAT_WARN_MS,
      heartbeatCritMs: this.env.HEARTBEAT_CRIT_MS,
    };
    this.tracker = new IncidentTracker({
      consecutiveFailuresCrit: this.env.CONSECUTIVE_FAILURES_CRIT,
      reAlertIntervalMs: this.env.RE_ALERT_INTERVAL_MS,
      alertOnWarn: this.env.ALERT_ON_WARN,
    });
    this.dispatcher = new AlertDispatcher(
      deps.mailer,
      {
        to: this.env.ALERT_EMAIL_TO ?? 'ops@unconfigured.local',
        from: this.env.ALERT_EMAIL_FROM ?? 'watchdog@unconfigured.local',
      },
      this.logger,
    );
  }

  private httpDeps(): { fetchImpl?: FetchImpl; timeoutMs: number } {
    return this.fetchImpl
      ? { fetchImpl: this.fetchImpl, timeoutMs: this.env.HTTP_TIMEOUT_MS }
      : { timeoutMs: this.env.HTTP_TIMEOUT_MS };
  }

  /** Observes every configured target once, in parallel. */
  async gather(): Promise<Signals> {
    const deps = this.httpDeps();
    const opsUrl = this.env.CALLSCHEDULER_OPS_METRICS_URL;
    const opsKey = this.env.CALLSCHEDULER_OPS_METRICS_KEY;
    const histUrl = historicalMetricsUrl(this.env);
    const [callScheduler, inbound, queue, heartbeat, ops, historical] = await Promise.all([
      probeHealth(this.env.CALLSCHEDULER_HEALTH_URL, deps, this.clock),
      this.env.INBOUND_HEALTH_URL
        ? probeHealth(this.env.INBOUND_HEALTH_URL, deps, this.clock)
        : Promise.resolve(undefined),
      queueCheckEnabled(this.env) && this.env.GUIDED_BOOST_API_KEY
        ? probeQueue(this.env.GUIDED_BOOST_BASE_URL, this.env.GUIDED_BOOST_API_KEY, deps, this.clock)
        : Promise.resolve(undefined),
      this.env.CALLSCHEDULER_WORKER_URL
        ? probeWorkerHeartbeat(this.env.CALLSCHEDULER_WORKER_URL, deps, this.clock)
        : Promise.resolve(undefined),
      opsUrl && opsKey ? probeOpsMetrics(opsUrl, opsKey, deps, this.clock) : Promise.resolve(undefined),
      histUrl && opsKey
        ? probeHistoricalMetrics(histUrl, opsKey, deps, this.clock)
        : Promise.resolve(undefined),
    ]);

    const signals: Signals = { at: this.clock(), callScheduler };
    if (inbound) signals.inbound = inbound;
    if (queue) signals.queue = queue;
    if (heartbeat) signals.heartbeat = heartbeat;
    if (ops) signals.ops = ops;
    if (historical) signals.historical = historical;
    return signals;
  }

  /** Runs exactly one evaluation cycle and returns the report. Does not throw on probe failure. */
  async runOnce(): Promise<EvaluationReport> {
    const now = this.clock();
    const signals = await this.gather();
    const checks = evaluate(signals, this.thresholds);
    const { actions, open } = this.tracker.step(checks, now);
    this.openIncidents = open;

    const severity = worst(
      ...checks.map((c) => c.severity),
      ...open.map((i) => i.severity),
    );
    const status = STATUS_FROM_SEVERITY[severity];
    this.lastStatus = status;

    const failedAlerts = await this.dispatcher.dispatch(actions, now);
    for (const action of failedAlerts) {
      // A failed send must not shelve a critical alert: keep the still-open incident
      // due so the next cycle re-sends it. (Recovery incidents are already closed.)
      if (action.type !== 'recovery') this.tracker.markAlertUndelivered(action.incident.key);
    }

    if (this.env.DEEP_REPORT_EMAIL && now - this.lastDeepAt >= this.env.DEEP_CHECK_INTERVAL_MS) {
      this.lastDeepAt = now;
      await this.dispatcher.sendDigest(status, checks, open, now);
    }

    this.logger.info(
      { status, checks: checks.map((c) => `${c.key}:${c.severity}`), openIncidents: open.length },
      'watchdog cycle complete',
    );

    const report: EvaluationReport = { at: now, status, checks, openIncidents: open };
    // Retain the most recent complete report + ops counts for the dashboard. This
    // is a plain in-memory assignment; reading it never touches the loop.
    this.lastReport = report;
    this.lastOps = signals.ops ?? null;
    this.lastHistorical = signals.historical ?? null;
    return report;
  }

  /** One scheduled tick: run the cycle, then ping the dead-man's switch iff it completed. */
  async tick(): Promise<void> {
    // Never run two cycles at once: they share the incident tracker, so an overlap
    // could open/escalate the same incident twice. A wedged cycle instead shows up as a
    // stale loop (/health 503) and an un-pinged dead-man's switch.
    if (this.inFlight) {
      this.logger.warn('previous watchdog cycle still running; skipping this tick');
      return;
    }
    this.inFlight = true;
    try {
      await this.runOnce();
      this.lastLoopAt = this.clock();
      this.lastLoopOk = true;
      await pingDeadMansSwitch(this.env.DEAD_MANS_SWITCH_URL, this.httpDeps(), this.logger);
    } catch (error) {
      // A completed loop pings; a failed one does NOT, so the external switch fires.
      this.lastLoopOk = false;
      this.logger.error(
        { err: error instanceof Error ? error.message : 'unknown' },
        'watchdog cycle failed (dead-mans switch NOT pinged)',
      );
    } finally {
      this.inFlight = false;
    }
  }

  /** Starts the periodic loop (runs one cycle immediately, then every CHECK_INTERVAL_MS). */
  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.env.CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  health(): WatchdogHealth {
    return {
      status: this.lastStatus,
      lastLoopAt: this.lastLoopAt,
      lastLoopOk: this.lastLoopOk,
      openIncidents: this.openIncidents.length,
      checkIntervalMs: this.env.CHECK_INTERVAL_MS,
      stale:
        this.lastLoopAt !== null &&
        this.clock() - this.lastLoopAt > STALE_LOOP_INTERVALS * this.env.CHECK_INTERVAL_MS,
    };
  }

  /**
   * The most recent complete monitoring state, for the dashboard and /api/status.
   * Synchronous and side-effect-free: it returns in-memory references only and
   * never blocks or perturbs the monitoring loop.
   */
  snapshot(): DashboardSnapshot {
    return {
      generatedAt: this.clock(),
      health: this.health(),
      report: this.lastReport,
      ops: this.lastOps,
      historical: this.lastHistorical,
    };
  }
}
