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

/**
 * Read-only operational counts from CallScheduler's `/ops/queue-metrics`
 * (fetched server-side with the shared secret). COUNTS ONLY — never any lead
 * field. Display-only: surfaced on the dashboard, NOT fed into the evaluator or
 * incident tracker, so existing alerting behaviour is unchanged.
 */
export interface OpsMetricsSignal {
  ok: boolean;
  eligibleBacklog?: number;
  inFlight?: number;
  stuckCalling?: number;
  reportsPending?: number;
  reportsFailed?: number;
  terminalsAwaitingReport?: number;
  error?: string;
}

/** A time window the historical metrics are bucketed into. */
export type HistoricalRangeKey = 'h24' | 'd7' | 'd30' | 'all';

/** One time-window's historical counts (non-PII). `avgCallDurationSec` is null when no connected call fell in it. */
export interface HistoricalRange {
  leadsReceived: number;
  callsAttempted: number;
  callsConnected: number;
  callsCompleted: number;
  noAnswer: number;
  busy: number;
  failed: number;
  bookingsConfirmed: number;
  crmNotesDelivered: number;
  statusReportsDelivered: number;
  avgCallDurationSec: number | null;
}

/** Point-in-time counts/ages that accompany the historical ranges. */
export interface HistoricalCurrent {
  eligibleNow: number;
  oldestEligibleAgeMs: number | null;
  needsReviewNow: number;
  oldestPendingReportAgeMs: number | null;
  crmFailuresNow: number;
}

/**
 * Read-only historical performance from CallScheduler's `/ops/historical-metrics`
 * (fetched server-side with the shared secret). COUNTS, AGES and one average
 * only — never any lead field. Display-only: surfaced on the dashboard, NOT fed
 * into the evaluator or incident tracker.
 */
export interface HistoricalSignal {
  ok: boolean;
  error?: string;
  generatedAt?: string;
  ranges?: Record<HistoricalRangeKey, HistoricalRange>;
  current?: HistoricalCurrent;
  unavailable?: { metric: string; reason: string }[];
}

/** One poll's raw observations. Optional fields are absent when not configured. */
export interface Signals {
  at: number;
  callScheduler: ProbeResult;
  inbound?: ProbeResult;
  queue?: QueueSignal;
  heartbeat?: HeartbeatSignal;
  ops?: OpsMetricsSignal;
  historical?: HistoricalSignal;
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
