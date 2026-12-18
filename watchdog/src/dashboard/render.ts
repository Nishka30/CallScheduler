import { formatDuration } from '../lib/clock.js';
import type { DashboardSnapshot } from '../loop.js';
import type { CheckKey, CheckOutcome, OverallStatus, Severity } from '../core/types.js';

/**
 * Pure rendering of the Watchdog's in-memory monitoring snapshot into the
 * operations dashboard (HTML) and its JSON twin (`/api/status`). No I/O, no
 * clock of its own — everything derives from the snapshot, so it is fully
 * deterministic and unit-testable.
 *
 * Privacy: the snapshot carries COUNTS, statuses, timestamps and sanitized
 * reasons only (see the probes/evaluator). This module forwards exactly those
 * and escapes every interpolated string, so no PII or secret can appear and no
 * value can break out of the HTML.
 */

/** How often the browser reloads the dashboard. */
export const DASHBOARD_REFRESH_SECONDS = 30;

/** Monitoring-cycle freshness is independent of whether the targets are healthy. */
export interface MonitoringState {
  lastCycleAt: number | null;
  lastCycleOk: boolean;
  /** true before the first cycle, or when the last cycle is too old / failed. */
  stale: boolean;
  ageMs: number | null;
  checkIntervalMs: number;
}

export function monitoringState(snapshot: DashboardSnapshot): MonitoringState {
  const { lastLoopAt, lastLoopOk, checkIntervalMs } = snapshot.health;
  const ageMs = lastLoopAt === null ? null : Math.max(0, snapshot.generatedAt - lastLoopAt);
  // Stale: no cycle yet, the last cycle failed, or it is older than two intervals.
  const stale = ageMs === null || !lastLoopOk || ageMs > 2 * checkIntervalMs;
  return { lastCycleAt: lastLoopAt, lastCycleOk: lastLoopOk, stale, ageMs, checkIntervalMs };
}

function overallOf(snapshot: DashboardSnapshot): OverallStatus | 'UNKNOWN' {
  return snapshot.report ? snapshot.report.status : 'UNKNOWN';
}

function checkByKey(snapshot: DashboardSnapshot, key: CheckKey): CheckOutcome | undefined {
  return snapshot.report?.checks.find((c) => c.key === key);
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------
// JSON (machine twin of the dashboard)
// ---------------------------------------------------------------------------

export interface StatusJson {
  generatedAt: string;
  overall: OverallStatus | 'UNKNOWN';
  monitoring: {
    lastCycleAt: string | null;
    lastCycleOk: boolean;
    stale: boolean;
    ageMs: number | null;
    checkIntervalMs: number;
  };
  checks: {
    key: string;
    severity: Severity;
    reason: string;
    evidence: Record<string, string | number | boolean>;
  }[];
  incidents: {
    key: string;
    title: string;
    severity: Severity;
    openedAt: string;
    reason: string;
  }[];
  ops: {
    configured: boolean;
    ok: boolean;
    metrics?: Record<string, number>;
    error?: string;
  };
}

export function buildStatusJson(snapshot: DashboardSnapshot): StatusJson {
  const mon = monitoringState(snapshot);
  const report = snapshot.report;

  const ops: StatusJson['ops'] = snapshot.ops
    ? snapshot.ops.ok
      ? { configured: true, ok: true, metrics: opsCounts(snapshot.ops) }
      : { configured: true, ok: false, error: snapshot.ops.error ?? 'unavailable' }
    : { configured: false, ok: false };

  return {
    generatedAt: new Date(snapshot.generatedAt).toISOString(),
    overall: overallOf(snapshot),
    monitoring: {
      lastCycleAt: isoOrNull(mon.lastCycleAt),
      lastCycleOk: mon.lastCycleOk,
      stale: mon.stale,
      ageMs: mon.ageMs,
      checkIntervalMs: mon.checkIntervalMs,
    },
    checks: (report?.checks ?? []).map((c) => ({
      key: c.key,
      severity: c.severity,
      reason: c.reason,
      evidence: c.evidence,
    })),
    incidents: (report?.openIncidents ?? []).map((i) => ({
      key: i.key,
      title: i.title,
      severity: i.severity,
      openedAt: new Date(i.openedAt).toISOString(),
      reason: i.reason,
    })),
    ops,
  };
}

function opsCounts(ops: NonNullable<DashboardSnapshot['ops']>): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof ops.eligibleBacklog === 'number') out.eligibleBacklog = ops.eligibleBacklog;
  if (typeof ops.inFlight === 'number') out.inFlight = ops.inFlight;
  if (typeof ops.stuckCalling === 'number') out.stuckCalling = ops.stuckCalling;
  if (typeof ops.reportsPending === 'number') out.reportsPending = ops.reportsPending;
  if (typeof ops.reportsFailed === 'number') out.reportsFailed = ops.reportsFailed;
  if (typeof ops.terminalsAwaitingReport === 'number') {
    out.terminalsAwaitingReport = ops.terminalsAwaitingReport;
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SEVERITY_CLASS: Record<Severity, string> = { ok: 'ok', warn: 'warn', critical: 'crit' };

function statusClass(status: OverallStatus | 'UNKNOWN'): string {
  switch (status) {
    case 'HEALTHY':
      return 'ok';
    case 'WARNING':
      return 'warn';
    case 'CRITICAL':
      return 'crit';
    default:
      return 'unknown';
  }
}

function evidenceText(evidence: Record<string, string | number | boolean>): string {
  const parts = Object.entries(evidence)
    .filter(([k]) => !k.endsWith('_ms'))
    .map(([k, v]) => `${k}: ${String(v)}`);
  return parts.join(' · ');
}

function serviceRow(label: string, check: CheckOutcome | undefined): string {
  if (!check) {
    return row(label, 'unknown', 'not configured', '');
  }
  return row(
    label,
    SEVERITY_CLASS[check.severity],
    check.severity.toUpperCase(),
    `${check.reason}${Object.keys(check.evidence).length ? ` (${evidenceText(check.evidence)})` : ''}`,
  );
}

function row(label: string, cls: string, badge: string, detail: string): string {
  return `<tr>
    <td class="label">${escapeHtml(label)}</td>
    <td><span class="badge ${cls}">${escapeHtml(badge)}</span></td>
    <td class="detail">${escapeHtml(detail)}</td>
  </tr>`;
}

function opsSection(snapshot: DashboardSnapshot): string {
  const ops = snapshot.ops;
  if (!ops) {
    return `<p class="muted">CallScheduler ops-metrics endpoint not configured.</p>`;
  }
  if (!ops.ok) {
    return `<p class="muted">Ops metrics unavailable: ${escapeHtml(ops.error ?? 'unknown')}</p>`;
  }
  const cells = [
    ['Eligible backlog', ops.eligibleBacklog],
    ['In flight', ops.inFlight],
    ['Stuck calling', ops.stuckCalling],
    ['Reports pending', ops.reportsPending],
    ['Reports failed', ops.reportsFailed],
    ['Terminals unreported', ops.terminalsAwaitingReport],
  ]
    .map(
      ([label, value]) =>
        `<div class="metric"><div class="metric-value">${
          typeof value === 'number' ? String(value) : '—'
        }</div><div class="metric-label">${escapeHtml(String(label))}</div></div>`,
    )
    .join('');
  return `<div class="metrics">${cells}</div>
    <p class="muted">Internal CallScheduler queue counts (display-only; not part of the overall status or alerts).</p>`;
}

function incidentsSection(snapshot: DashboardSnapshot): string {
  const incidents = snapshot.report?.openIncidents ?? [];
  if (incidents.length === 0) {
    return `<p class="good">No open incidents.</p>`;
  }
  const items = incidents
    .map(
      (i) =>
        `<li><span class="badge ${SEVERITY_CLASS[i.severity]}">${escapeHtml(
          i.severity.toUpperCase(),
        )}</span> <strong>${escapeHtml(i.title)}</strong> — opened ${escapeHtml(
          new Date(i.openedAt).toISOString(),
        )}<br><span class="detail">${escapeHtml(i.reason)}</span></li>`,
    )
    .join('');
  return `<ul class="incidents">${items}</ul>`;
}

export function renderDashboardHtml(snapshot: DashboardSnapshot): string {
  const overall = overallOf(snapshot);
  const mon = monitoringState(snapshot);
  const hasData = snapshot.report !== null;

  const monBanner = !hasData
    ? `<div class="banner unknown">Waiting for the first monitoring cycle to complete…</div>`
    : mon.stale
      ? `<div class="banner warn">⚠ Monitoring data is STALE — the last successful cycle ${
          mon.ageMs === null ? 'has not happened' : `was ${escapeHtml(formatDuration(mon.ageMs))} ago`
        }. The numbers below may be out of date.</div>`
      : '';

  const lastCycle = mon.lastCycleAt === null ? 'never' : new Date(mon.lastCycleAt).toISOString();
  const healthyEmpty =
    hasData && overall === 'HEALTHY' && (snapshot.report?.openIncidents.length ?? 0) === 0
      ? `<p class="good">✓ All monitored systems are healthy.</p>`
      : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${String(DASHBOARD_REFRESH_SECONDS)}">
<title>Calling Operations Watchdog</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; margin: 0; padding: 1.5rem; background: #0f1419; color: #e6e6e6; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  h2 { font-size: .95rem; text-transform: uppercase; letter-spacing: .05em; color: #9aa4b2; margin: 1.5rem 0 .5rem; }
  .sub { color: #9aa4b2; font-size: .85rem; margin: 0 0 1rem; }
  .status-hero { display: inline-block; padding: .5rem 1rem; border-radius: .5rem; font-weight: 700; font-size: 1.1rem; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: .5rem .5rem; border-bottom: 1px solid #222b36; vertical-align: top; }
  td.label { font-weight: 600; width: 14rem; }
  td.detail, .detail { color: #9aa4b2; font-size: .85rem; }
  .badge { display: inline-block; padding: .15rem .5rem; border-radius: .35rem; font-size: .75rem; font-weight: 700; }
  .ok { background: #10391f; color: #4ade80; }
  .warn { background: #3a3410; color: #fbbf24; }
  .crit { background: #3a1212; color: #f87171; }
  .unknown { background: #26303b; color: #9aa4b2; }
  .status-hero.ok { background: #10391f; color: #4ade80; }
  .status-hero.warn { background: #3a3410; color: #fbbf24; }
  .status-hero.crit { background: #3a1212; color: #f87171; }
  .status-hero.unknown { background: #26303b; color: #9aa4b2; }
  .banner { padding: .6rem .9rem; border-radius: .4rem; margin: 1rem 0; font-weight: 600; }
  .banner.warn { background: #3a3410; color: #fbbf24; }
  .banner.unknown { background: #26303b; color: #9aa4b2; }
  .good { color: #4ade80; font-weight: 600; }
  .muted { color: #9aa4b2; font-size: .85rem; }
  .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)); gap: .75rem; }
  .metric { background: #1a222c; border-radius: .5rem; padding: .75rem; text-align: center; }
  .metric-value { font-size: 1.6rem; font-weight: 700; }
  .metric-label { color: #9aa4b2; font-size: .75rem; margin-top: .25rem; }
  ul.incidents { list-style: none; padding: 0; }
  ul.incidents li { background: #1a222c; border-radius: .5rem; padding: .75rem; margin-bottom: .5rem; }
  footer { margin-top: 2rem; color: #9aa4b2; font-size: .75rem; }
</style>
</head>
<body>
  <h1>Calling Operations Watchdog</h1>
  <p class="sub">Read-only external monitor · page auto-refreshes every ${String(
    DASHBOARD_REFRESH_SECONDS,
  )}s · generated ${escapeHtml(new Date(snapshot.generatedAt).toISOString())}</p>

  <div class="status-hero ${statusClass(overall)}">${escapeHtml(overall)}</div>
  ${monBanner}
  ${healthyEmpty}

  <h2>Monitoring cycle (is the watchdog itself working?)</h2>
  <table>
    ${row('Last completed cycle', mon.stale ? 'warn' : 'ok', mon.stale ? 'STALE' : 'FRESH', lastCycle)}
    ${row('Last cycle succeeded', mon.lastCycleOk ? 'ok' : 'crit', mon.lastCycleOk ? 'YES' : 'NO', `check interval ${formatDuration(mon.checkIntervalMs)}`)}
    ${row('Watchdog /health', snapshot.health.lastLoopOk && snapshot.health.lastLoopAt !== null ? 'ok' : 'crit', snapshot.health.lastLoopOk && snapshot.health.lastLoopAt !== null ? '200' : '503', 'machine-readable; drives the external uptime check')}
  </table>

  <h2>Monitored services</h2>
  <table>
    ${serviceRow('CallScheduler API', checkByKey(snapshot, 'callscheduler_health'))}
    ${serviceRow('Inbound service', checkByKey(snapshot, 'inbound_health'))}
    ${serviceRow('Outbound worker heartbeat', checkByKey(snapshot, 'worker_heartbeat'))}
    ${serviceRow('Guided Boost queue', checkByKey(snapshot, 'gb_queue'))}
  </table>

  <h2>Open incidents</h2>
  ${incidentsSection(snapshot)}

  <h2>CallScheduler queue metrics</h2>
  ${opsSection(snapshot)}

  <footer>Calling Operations Watchdog — this page shows counts and statuses only; it never displays customer data, and it never changes anything it observes.</footer>
</body>
</html>`;
}
