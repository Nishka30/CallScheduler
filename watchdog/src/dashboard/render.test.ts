import { describe, expect, it } from 'vitest';
import {
  buildStatusJson,
  monitoringState,
  renderDashboardHtml,
  DASHBOARD_REFRESH_SECONDS,
} from './render.js';
import type { DashboardSnapshot } from '../loop.js';
import type { CheckOutcome, Incident, OverallStatus } from '../core/types.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const INTERVAL = 60_000;

function check(key: CheckOutcome['key'], severity: CheckOutcome['severity'], reason: string, evidence: CheckOutcome['evidence'] = {}): CheckOutcome {
  return { key, severity, reason, evidence };
}

function incident(key: string, severity: Incident['severity'], title: string, reason: string): Incident {
  return {
    key,
    title,
    severity,
    checks: [],
    reason,
    evidence: {},
    openedAt: NOW - 120_000,
    updatedAt: NOW,
    lastAlertAt: NOW - 120_000,
  };
}

function snapshot(opts: {
  status?: OverallStatus;
  lastLoopAt?: number | null;
  lastLoopOk?: boolean;
  checks?: CheckOutcome[];
  incidents?: Incident[];
  ops?: DashboardSnapshot['ops'];
  generatedAt?: number;
  noReport?: boolean;
}): DashboardSnapshot {
  const status = opts.status ?? 'HEALTHY';
  const lastLoopAt = opts.lastLoopAt === undefined ? NOW : opts.lastLoopAt;
  return {
    generatedAt: opts.generatedAt ?? NOW,
    health: {
      status,
      lastLoopAt,
      lastLoopOk: opts.lastLoopOk ?? true,
      openIncidents: opts.incidents?.length ?? 0,
      checkIntervalMs: INTERVAL,
    },
    report: opts.noReport
      ? null
      : { at: lastLoopAt ?? NOW, status, checks: opts.checks ?? [], openIncidents: opts.incidents ?? [] },
    ops: opts.ops ?? null,
  };
}

describe('monitoringState', () => {
  it('is fresh when the last cycle is recent and succeeded', () => {
    const m = monitoringState(snapshot({ lastLoopAt: NOW - 5_000, generatedAt: NOW }));
    expect(m.stale).toBe(false);
    expect(m.ageMs).toBe(5_000);
  });

  it('is stale when there has been no cycle yet', () => {
    const m = monitoringState(snapshot({ lastLoopAt: null, noReport: true }));
    expect(m.stale).toBe(true);
    expect(m.ageMs).toBeNull();
  });

  it('is stale when the last cycle is older than two intervals', () => {
    const m = monitoringState(snapshot({ lastLoopAt: NOW - 3 * INTERVAL, generatedAt: NOW }));
    expect(m.stale).toBe(true);
  });

  it('is stale when the last cycle failed, even if recent', () => {
    const m = monitoringState(snapshot({ lastLoopAt: NOW - 1_000, lastLoopOk: false, generatedAt: NOW }));
    expect(m.stale).toBe(true);
  });
});

describe('buildStatusJson', () => {
  it('reports UNKNOWN overall and stale monitoring before the first cycle', () => {
    const json = buildStatusJson(snapshot({ lastLoopAt: null, noReport: true }));
    expect(json.overall).toBe('UNKNOWN');
    expect(json.monitoring.stale).toBe(true);
    expect(json.monitoring.lastCycleAt).toBeNull();
    expect(json.checks).toEqual([]);
    expect(json.incidents).toEqual([]);
    expect(json.ops).toEqual({ configured: false, ok: false });
  });

  it('maps checks, incidents and ops counts', () => {
    const json = buildStatusJson(
      snapshot({
        status: 'CRITICAL',
        checks: [check('callscheduler_health', 'critical', 'down', { status: 503 })],
        incidents: [incident('callscheduler_health', 'critical', 'CallScheduler health probe failing', 'down')],
        ops: { ok: true, eligibleBacklog: 7, stuckCalling: 1 },
      }),
    );
    expect(json.overall).toBe('CRITICAL');
    expect(json.checks[0]?.key).toBe('callscheduler_health');
    expect(json.incidents[0]?.title).toContain('CallScheduler');
    expect(json.ops).toEqual({ configured: true, ok: true, metrics: { eligibleBacklog: 7, stuckCalling: 1 } });
  });

  it('marks ops unavailable without leaking detail', () => {
    const json = buildStatusJson(snapshot({ ops: { ok: false, error: 'HTTP 503' } }));
    expect(json.ops).toEqual({ configured: true, ok: false, error: 'HTTP 503' });
  });
});

describe('renderDashboardHtml', () => {
  it('renders a healthy empty state with an auto-refresh and no stale banner', () => {
    const html = renderDashboardHtml(snapshot({ status: 'HEALTHY', checks: [check('callscheduler_health', 'ok', 'reachable', { status: 200, latency_ms: 12 })] }));
    expect(html).toContain('HEALTHY');
    expect(html).toContain('All monitored systems are healthy');
    expect(html).toContain(`content="${String(DASHBOARD_REFRESH_SECONDS)}"`);
    expect(html).not.toContain('Monitoring data is STALE');
  });

  it('renders a WARNING state', () => {
    const html = renderDashboardHtml(snapshot({ status: 'WARNING', checks: [check('gb_queue', 'warn', 'queue backing up', { depth: 12 })] }));
    expect(html).toContain('WARNING');
    expect(html).toContain('queue backing up');
  });

  it('renders a CRITICAL state with the open incident', () => {
    const html = renderDashboardHtml(
      snapshot({
        status: 'CRITICAL',
        checks: [check('callscheduler_health', 'critical', 'server error', { status: 503 })],
        incidents: [incident('callscheduler_health', 'critical', 'CallScheduler health probe failing', 'server error 503')],
      }),
    );
    expect(html).toContain('CRITICAL');
    expect(html).toContain('CallScheduler health probe failing');
    expect(html).not.toContain('No open incidents');
  });

  it('shows a waiting state before the first cycle', () => {
    const html = renderDashboardHtml(snapshot({ lastLoopAt: null, noReport: true }));
    expect(html).toContain('Waiting for the first monitoring cycle');
    expect(html).toContain('UNKNOWN');
  });

  it('shows a STALE banner when monitoring data is old', () => {
    const html = renderDashboardHtml(snapshot({ lastLoopAt: NOW - 5 * INTERVAL, generatedAt: NOW }));
    expect(html).toContain('Monitoring data is STALE');
  });

  it('escapes interpolated values (no HTML injection)', () => {
    const html = renderDashboardHtml(
      snapshot({ status: 'WARNING', checks: [check('gb_queue', 'warn', '<script>alert(1)</script>', {})] }),
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('shows ops metrics as display-only counts', () => {
    const html = renderDashboardHtml(snapshot({ ops: { ok: true, eligibleBacklog: 9, stuckCalling: 2, reportsFailed: 0 } }));
    expect(html).toContain('Eligible backlog');
    expect(html).toContain('display-only');
  });

  it('includes the plain-language queue-metrics guide for all six metrics', () => {
    const html = renderDashboardHtml(snapshot({ ops: { ok: true, eligibleBacklog: 0 } }));
    expect(html).toContain('Understanding queue metrics');
    expect(html).toContain('Why it matters:');
    expect(html).toContain('If high or persistent:');
    for (const label of ['Eligible backlog', 'In flight', 'Stuck calling', 'Reports pending', 'Reports failed', 'Terminals unreported']) {
      expect(html).toContain(label);
    }
    // In-flight must never be described as stuck.
    expect(html).toContain('not stuck');
  });

  it('includes the per-section dashboard guide with the worker-disabled and dead-man notes', () => {
    const html = renderDashboardHtml(snapshot({ status: 'HEALTHY', checks: [check('callscheduler_health', 'ok', 'reachable')] }));
    expect(html).toContain('Understanding this dashboard');
    expect(html).toContain('intentionally disabled is a healthy');
    expect(html).toContain('Dead-man');
    expect(html).toContain('What to do:');
  });

  it('shows live Guided Boost queue cards from the gb_queue signal', () => {
    const html = renderDashboardHtml(
      snapshot({
        checks: [check('gb_queue', 'ok', 'Guided Boost queue is draining normally', { depth: 3, oldest_offer_age: '5m 00s', oldest_offer_age_ms: 300_000, past_deadline: 0 })],
      }),
    );
    expect(html).toContain('Queue depth');
    expect(html).toContain('Oldest offer age');
    expect(html).toContain('Past deadline');
    expect(html).toContain('>3</div>');
    expect(html).toContain('5m 00s');
  });

  it('renders a genuine empty queue as 0, not "Not available"', () => {
    const html = renderDashboardHtml(
      snapshot({
        checks: [check('gb_queue', 'ok', 'Guided Boost queue is draining normally', { depth: 0, oldest_offer_age: '0s', past_deadline: 0 })],
      }),
    );
    expect(html).toContain('>0</div>');
    expect(html).not.toContain('Not available');
  });

  it('shows a Guided Boost read failure as unavailable, never as a zero', () => {
    const html = renderDashboardHtml(
      snapshot({
        status: 'WARNING',
        checks: [check('gb_queue', 'warn', 'Guided Boost queue read failed: HTTP 401', { read_ok: false, error: 'HTTP 401' })],
      }),
    );
    expect(html).toContain('Guided Boost queue read unavailable');
    expect(html).toContain('HTTP 401');
    expect(html).not.toContain('Queue depth');
  });

  it('shows the Guided Boost queue as not configured when the probe is off', () => {
    const html = renderDashboardHtml(snapshot({ checks: [check('callscheduler_health', 'ok', 'reachable')] }));
    expect(html).toContain('Guided Boost queue read is not configured');
  });

  it('never contains a configured secret (secrets are never passed to render)', () => {
    const html = renderDashboardHtml(snapshot({ status: 'HEALTHY', checks: [check('callscheduler_health', 'ok', 'reachable', { status: 200 })] }));
    const json = JSON.stringify(buildStatusJson(snapshot({ ops: { ok: true, eligibleBacklog: 1 } })));
    for (const forbidden of ['X-Ops-Metrics-Key', 'X-Lead-API-Key', 'password', 'DASHBOARD_PASSWORD']) {
      expect(html).not.toContain(forbidden);
      expect(json).not.toContain(forbidden);
    }
  });
});
