/** Shared domain types for the Watchdog's observe → evaluate → alert pipeline. */

export type Severity = 'ok' | 'warn' | 'critical';

export type CheckKey =
  | 'callscheduler_health'
  | 'inbound_health'
  | 'gb_queue'
  | 'worker_heartbeat';

/** Result of a single HTTP liveness/readiness probe. */
export interface ProbeResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  /** Short, sanitized failure reason; never contains secrets or PII. */
  error?: string;
}

/** Derived, non-PII facts about the Guided Boost caller queue. */
export interface QueueSignal {
  ok: boolean;
  depth?: number;
  oldestOfferAgeMs?: number;
  pastDeadlineCount?: number;
  error?: string;
}

/** Freshness of CallScheduler's background poll loop (from /health/worker). */
export interface HeartbeatSignal {
  ok: boolean;
  enabled?: boolean;
  running?: boolean;
  lastPollFinishedAt?: string;
  staleMs?: number;
  error?: string;
}

/** One poll's raw observations. Optional fields are absent when not configured. */
export interface Signals {
  at: number;
  callScheduler: ProbeResult;
  inbound?: ProbeResult;
  queue?: QueueSignal;
  heartbeat?: HeartbeatSignal;
}

/** Instantaneous per-check verdict for one poll (pre-debounce). */
export interface CheckOutcome {
  key: CheckKey;
  severity: Severity;
  reason: string;
  /** Non-PII evidence rendered into reports/alerts. */
  evidence: Record<string, string | number | boolean>;
}

/** An open problem being tracked for alert dedup/recovery. */
export interface Incident {
  key: string;
  title: string;
  severity: Severity;
  checks: CheckKey[];
  reason: string;
  evidence: Record<string, string | number | boolean>;
  openedAt: number;
  updatedAt: number;
  lastAlertAt: number;
}

export type OverallStatus = 'HEALTHY' | 'WARNING' | 'CRITICAL';

/** The outcome of one evaluation step: the current report plus alert actions. */
export interface EvaluationReport {
  at: number;
  status: OverallStatus;
  checks: CheckOutcome[];
  openIncidents: Incident[];
}
