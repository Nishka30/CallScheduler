import { formatDuration } from '../lib/clock.js';
import type { DashboardSnapshot } from '../loop.js';
import type {
  CheckKey,
  CheckOutcome,
  HistoricalRange,
  HistoricalSignal,
  OverallStatus,
  Severity,
} from '../core/types.js';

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
  historical: {
    configured: boolean;
    ok: boolean;
    ranges?: HistoricalSignal['ranges'];
    current?: HistoricalSignal['current'];
    unavailable?: { metric: string; reason: string }[];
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

  const h = snapshot.historical;
  const historical: StatusJson['historical'] = h
    ? h.ok
      ? {
          configured: true,
          ok: true,
          ranges: h.ranges,
          current: h.current,
          unavailable: h.unavailable ?? [],
        }
      : { configured: true, ok: false, error: h.error ?? 'unavailable' }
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
    historical,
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

// ---------------------------------------------------------------------------
// Guided Boost queue (live, non-PII) — reads the already-gathered gb_queue check
// evidence; no new network call or DB query on a dashboard refresh.
// ---------------------------------------------------------------------------

function gbQueueSection(snapshot: DashboardSnapshot): string {
  const check = checkByKey(snapshot, 'gb_queue');
  if (!check) {
    return `<p class="muted">Guided Boost queue read is not configured.</p>`;
  }
  // A failed read must never be shown as a genuine zero.
  if (check.evidence.read_ok === false) {
    const detail = check.evidence.error ? `: ${escapeHtml(String(check.evidence.error))}` : '';
    return `<p class="muted">Guided Boost queue read unavailable this cycle${detail}. Live numbers are not available.</p>`;
  }
  const ev = check.evidence;
  const depth = typeof ev.depth === 'number' ? String(ev.depth) : 'Not available';
  const oldest =
    typeof ev.oldest_offer_age === 'string'
      ? ev.oldest_offer_age
      : typeof ev.oldest_offer_age_ms === 'number'
        ? formatDuration(ev.oldest_offer_age_ms)
        : 'Not available';
  const past = typeof ev.past_deadline === 'number' ? String(ev.past_deadline) : 'Not available';
  const cells = [
    ['Queue depth', depth],
    ['Oldest offer age', oldest],
    ['Past deadline', past],
  ]
    .map(
      ([label, value]) =>
        `<div class="metric"><div class="metric-value">${escapeHtml(
          String(value),
        )}</div><div class="metric-label">${escapeHtml(String(label))}</div></div>`,
    )
    .join('');
  return `<div class="metrics">${cells}</div>
    <p class="muted">Live read of the Guided Boost caller queue — counts and ages only, never lead data. This signal feeds the overall status.</p>`;
}

// ---------------------------------------------------------------------------
// Operator guidance (static, plain-language; no data, no I/O)
// ---------------------------------------------------------------------------

interface MetricExplainer {
  label: string;
  meaning: string;
  matters: string;
  high: string;
}

/**
 * Plain-language guide to the six CallScheduler queue metrics. Wording verified
 * against `buildQueueHealthSnapshot` in CallScheduler's
 * `queueObservability.service.ts` (ELIGIBLE backlog, CALLING in-flight, stuck
 * CALLING, status-report pending/failed, and terminal rows with no report
 * enqueued).
 */
const QUEUE_METRIC_GUIDE: MetricExplainer[] = [
  {
    label: 'Eligible backlog',
    meaning: 'Leads accepted and eligible for calling that are still waiting to be picked up by the calling worker.',
    matters: 'Shows how much accepted work is queued but not yet started.',
    high: 'A high or growing number means the worker is not keeping up — or the worker is intentionally disabled, in which case a backlog is expected and harmless.',
  },
  {
    label: 'In flight',
    meaning: 'Calls that are currently being processed by the calling workflow right now.',
    matters: 'Shows live calling activity. These are actively being processed, not stuck.',
    high: 'A high number simply means many calls are being handled at once. It is not a problem on its own.',
  },
  {
    label: 'Stuck calling',
    meaning: 'Calls that have stayed in the calling state longer than expected without a final outcome being received.',
    matters: 'These may have lost their result and need reconciliation or investigation.',
    high: 'Any persistent value is worth investigating — a call outcome may have been missed. This metric is surfaced here for investigation; it is not on its own a paging signal (the overall status is driven by the health, queue-drain and worker-heartbeat checks).',
  },
  {
    label: 'Reports pending',
    meaning: 'Completed call outcomes waiting to be delivered to the CRM (Guided Boost).',
    matters: 'Shows the CRM delivery backlog.',
    high: 'A high or persistent value means CRM delivery is lagging or paused.',
  },
  {
    label: 'Reports failed',
    meaning: 'Call reports whose delivery to the CRM has failed and are awaiting retry.',
    matters: 'Shows CRM deliveries that did not go through.',
    high: 'A rising value points to a CRM or API problem (errors or authentication) that needs investigation.',
  },
  {
    label: 'Terminals unreported',
    meaning: 'Calls that reached a final outcome — completed, failed or not answered — but whose final status has not yet been enqueued for the CRM.',
    matters: 'Shows the backfill backlog for final-status reporting.',
    high: 'A high or persistent value suggests the status-report backfill is behind or disabled.',
  },
];

function queueMetricsGuide(): string {
  const items = QUEUE_METRIC_GUIDE.map(
    (m) => `<div class="legend-item">
      <h3>${escapeHtml(m.label)}</h3>
      <p>${escapeHtml(m.meaning)}</p>
      <p class="why"><strong>Why it matters:</strong> ${escapeHtml(m.matters)}</p>
      <p class="high"><strong>If high or persistent:</strong> ${escapeHtml(m.high)}</p>
    </div>`,
  ).join('');
  return `<div class="legend">${items}</div>`;
}

interface SectionExplainer {
  title: string;
  what: string;
  action: string;
}

const DASHBOARD_GUIDE: SectionExplainer[] = [
  {
    title: 'Overall health status',
    what: 'The single HEALTHY / WARNING / CRITICAL badge at the top rolls up every check and open incident below it.',
    action: 'CRITICAL: act now — a monitored system is down or a call is stuck. WARNING: investigate soon. HEALTHY: nothing to do.',
  },
  {
    title: 'Monitoring cycle',
    what: 'Whether the watchdog itself ran recently (every 60 seconds) and its last cycle succeeded — separate from whether the monitored services are healthy.',
    action: 'If it shows STALE or NO, trust the numbers below less and check the Watchdog service itself; the monitor may not be running.',
  },
  {
    title: 'CallScheduler API',
    what: 'Health and readiness of the outbound calling service.',
    action: 'WARNING or CRITICAL means the API is unreachable or returning errors — check the CallScheduler service and its database.',
  },
  {
    title: 'Inbound service',
    what: 'Health of the inbound AI calling service (shown when configured).',
    action: 'WARNING or CRITICAL means the inbound service is unreachable or erroring.',
  },
  {
    title: 'Outbound worker heartbeat',
    what: 'Whether the calling worker’s poll loop is running and fresh.',
    action: 'A worker shown OK while intentionally disabled is a healthy, expected state — not a fault. CRITICAL means the worker is enabled but its loop is not running.',
  },
  {
    title: 'Guided Boost queue',
    what: 'A read-only view of the Guided Boost caller queue: how many offers are waiting, the age of the oldest, and how many are past their call-by deadline.',
    action: 'WARNING or CRITICAL means the queue is not draining (too deep, too old, or past deadline) — dials may not be keeping up. A failed read also shows a warning.',
  },
  {
    title: 'Open incidents',
    what: 'Active problems the monitor is tracking, de-duplicated, with severity and when each one opened.',
    action: 'Empty is good. Each entry names what is wrong; address CRITICAL items first.',
  },
  {
    title: 'Dead-man’s switch',
    what: 'An external uptime monitor that the watchdog pings only after a fully completed cycle. It is a backstop that watches the watchdog, not a panel on this page.',
    action: 'If the watchdog stops or crashes, the pings stop and the external monitor raises the alarm. Nothing to do here while cycles keep completing.',
  },
];

function dashboardGuide(): string {
  const cards = DASHBOARD_GUIDE.map(
    (s) => `<div class="guide-card">
      <h3>${escapeHtml(s.title)}</h3>
      <p>${escapeHtml(s.what)}</p>
      <p class="do"><strong>What to do:</strong> ${escapeHtml(s.action)}</p>
    </div>`,
  ).join('');
  return `<details class="guide">
    <summary>Understanding this dashboard — what each section means</summary>
    <div class="guide-grid">${cards}</div>
  </details>`;
}

// ---------------------------------------------------------------------------
// Historical performance (display-only; counts/ages/avg from the 60s snapshot).
// A pure-CSS radio tab switches ranges with no JS and no per-refresh request.
// ---------------------------------------------------------------------------

const HISTORICAL_RANGE_LABELS: { key: 'h24' | 'd7' | 'd30' | 'all'; label: string }[] = [
  { key: 'h24', label: '24 hours' },
  { key: 'd7', label: '7 days' },
  { key: 'd30', label: '30 days' },
  { key: 'all', label: 'All time' },
];

function metricCards(cells: [string, string | number][]): string {
  return `<div class="metrics">${cells
    .map(
      ([label, value]) =>
        `<div class="metric"><div class="metric-value">${escapeHtml(
          String(value),
        )}</div><div class="metric-label">${escapeHtml(String(label))}</div></div>`,
    )
    .join('')}</div>`;
}

function formatHistDuration(sec: number | null): string {
  return sec === null ? 'n/a' : formatDuration(Math.round(sec) * 1000);
}

function historicalRangePanel(range: HistoricalRange, key: string): string {
  const total =
    range.leadsReceived +
    range.callsAttempted +
    range.bookingsConfirmed +
    range.crmNotesDelivered +
    range.statusReportsDelivered;
  const emptyNote =
    total === 0 ? `<p class="empty-window">No recorded activity in this window.</p>` : '';
  const cards = metricCards([
    ['Leads received', range.leadsReceived],
    ['Calls attempted', range.callsAttempted],
    ['Connected', range.callsConnected],
    ['Completed', range.callsCompleted],
    ['No answer', range.noAnswer],
    ['Busy', range.busy],
    ['Failed', range.failed],
    ['Confirmed bookings', range.bookingsConfirmed],
    ['CRM notes delivered', range.crmNotesDelivered],
    ['Status reports delivered', range.statusReportsDelivered],
    ['Avg call duration', formatHistDuration(range.avgCallDurationSec)],
  ]);
  return `<div class="hr-panel hp-${escapeHtml(key)}">${emptyNote}${cards}</div>`;
}

function historicalSection(snapshot: DashboardSnapshot): string {
  const h = snapshot.historical;
  if (!h) {
    return `<p class="muted">Historical metrics are not configured.</p>`;
  }
  if (!h.ok || !h.ranges || !h.current) {
    return `<p class="muted">Historical metrics unavailable${
      h.error ? `: ${escapeHtml(h.error)}` : ''
    }. (Shown as unavailable, never as zero.)</p>`;
  }
  const ranges = h.ranges;
  const radios = HISTORICAL_RANGE_LABELS.map(
    (r) => `<input class="hr" type="radio" name="hr" id="hr-${r.key}"${r.key === 'd7' ? ' checked' : ''}>`,
  ).join('');
  const tabs = HISTORICAL_RANGE_LABELS.map(
    (r) => `<label for="hr-${r.key}">${escapeHtml(r.label)}</label>`,
  ).join('');
  const panels = HISTORICAL_RANGE_LABELS.map((r) => historicalRangePanel(ranges[r.key], r.key)).join('');

  const c = h.current;
  const currentCards = metricCards([
    ['Eligible now', c.eligibleNow],
    ['Oldest eligible', c.oldestEligibleAgeMs === null ? 'none' : formatDuration(c.oldestEligibleAgeMs)],
    ['Needs review now', c.needsReviewNow],
    [
      'Oldest pending report',
      c.oldestPendingReportAgeMs === null ? 'none' : formatDuration(c.oldestPendingReportAgeMs),
    ],
    ['CRM failures now', c.crmFailuresNow],
  ]);

  const unavailable =
    h.unavailable && h.unavailable.length > 0
      ? `<details class="guide"><summary>Metrics not shown over time (and why)</summary><div class="guide-grid">${h.unavailable
          .map(
            (u) =>
              `<div class="guide-card"><h3>${escapeHtml(u.metric)}</h3><p>${escapeHtml(u.reason)}</p></div>`,
          )
          .join('')}</div></details>`
      : '';

  return `${radios}
    <div class="hr-tabs">${tabs}</div>
    <div class="hr-panels">${panels}</div>
    <p class="muted">What actually happened in the selected window (counts of unique leads and call attempts — retries are never double-counted). The page resets to 7 days on each refresh.</p>
    <h2>Current state (point-in-time)</h2>
    ${currentCards}
    ${unavailable}`;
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
  .section-hint { color: #7c8695; font-size: .8rem; margin: .15rem 0 .7rem; max-width: 60rem; line-height: 1.4; }
  .legend { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: .6rem; }
  .legend-item { background: #141b24; border: 1px solid #222b36; border-radius: .5rem; padding: .7rem .8rem; }
  .legend-item h3 { font-size: .85rem; margin: 0 0 .35rem; color: #e6e6e6; }
  .legend-item p { margin: .2rem 0; font-size: .8rem; color: #9aa4b2; line-height: 1.4; }
  .legend-item .why strong, .legend-item .high strong { color: #cbd5e1; font-weight: 600; }
  details.guide { margin-top: 1.75rem; background: #141b24; border: 1px solid #222b36; border-radius: .5rem; padding: 0 .9rem; }
  details.guide summary { cursor: pointer; font-size: .9rem; font-weight: 600; color: #cbd5e1; padding: .7rem 0; list-style-position: inside; }
  details.guide[open] summary { border-bottom: 1px solid #222b36; margin-bottom: .7rem; }
  .guide-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); gap: .6rem; margin-bottom: 1rem; }
  .guide-card { background: #0f1620; border: 1px solid #1d2630; border-radius: .5rem; padding: .7rem .8rem; }
  .guide-card h3 { font-size: .82rem; margin: 0 0 .35rem; color: #e6e6e6; }
  .guide-card p { margin: .2rem 0; font-size: .78rem; color: #9aa4b2; line-height: 1.4; }
  .guide-card .do strong { color: #cbd5e1; font-weight: 600; }
  .section-title { font-size: 1.05rem; text-transform: none; letter-spacing: 0; color: #e6e6e6; border-bottom: 2px solid #2a3a2f; padding-bottom: .4rem; margin: 2.25rem 0 .3rem; }
  .hr { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .hr-tabs { display: flex; flex-wrap: wrap; gap: .4rem; margin: .4rem 0 .8rem; }
  .hr-tabs label { cursor: pointer; padding: .35rem .8rem; border-radius: .4rem; background: #141b24; border: 1px solid #222b36; color: #9aa4b2; font-size: .8rem; font-weight: 600; }
  #hr-h24:checked ~ .hr-tabs label[for="hr-h24"],
  #hr-d7:checked ~ .hr-tabs label[for="hr-d7"],
  #hr-d30:checked ~ .hr-tabs label[for="hr-d30"],
  #hr-all:checked ~ .hr-tabs label[for="hr-all"] { background: #10391f; color: #4ade80; border-color: #1c5b34; }
  .hr-panel { display: none; }
  #hr-h24:checked ~ .hr-panels .hp-h24,
  #hr-d7:checked ~ .hr-panels .hp-d7,
  #hr-d30:checked ~ .hr-panels .hp-d30,
  #hr-all:checked ~ .hr-panels .hp-all { display: block; }
  .empty-window { color: #fbbf24; font-size: .85rem; margin: .2rem 0 .6rem; }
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

  <h2 class="section-title">Current operational status</h2>
  <p class="section-hint">Live state right now — service health, the queue, and anything that needs attention.</p>

  <h2>Monitoring cycle (is the watchdog itself working?)</h2>
  <p class="section-hint">Is the monitor itself running? These rows track the watchdog's own 60-second cycle, separately from the health of the systems it watches.</p>
  <table>
    ${row('Last completed cycle', mon.stale ? 'warn' : 'ok', mon.stale ? 'STALE' : 'FRESH', lastCycle)}
    ${row('Last cycle succeeded', mon.lastCycleOk ? 'ok' : 'crit', mon.lastCycleOk ? 'YES' : 'NO', `check interval ${formatDuration(mon.checkIntervalMs)}`)}
    ${row('Watchdog /health', snapshot.health.lastLoopOk && snapshot.health.lastLoopAt !== null ? 'ok' : 'crit', snapshot.health.lastLoopOk && snapshot.health.lastLoopAt !== null ? '200' : '503', 'machine-readable; drives the external dead-man\'s switch / uptime check')}
  </table>

  <h2>Monitored services</h2>
  <p class="section-hint">Live status of each system the watchdog checks. A worker shown OK while calling is intentionally disabled is a healthy, expected state.</p>
  <table>
    ${serviceRow('CallScheduler API', checkByKey(snapshot, 'callscheduler_health'))}
    ${serviceRow('Inbound service', checkByKey(snapshot, 'inbound_health'))}
    ${serviceRow('Outbound worker heartbeat', checkByKey(snapshot, 'worker_heartbeat'))}
    ${serviceRow('Guided Boost queue', checkByKey(snapshot, 'gb_queue'))}
  </table>

  <h2>Guided Boost queue (live)</h2>
  <p class="section-hint">How many offers are waiting in the Guided Boost caller queue and how old the oldest is. An unavailable read is shown as such, never as a zero.</p>
  ${gbQueueSection(snapshot)}

  <h2>Open incidents</h2>
  <p class="section-hint">Active problems the monitor is tracking, de-duplicated by cause. Empty is good.</p>
  ${incidentsSection(snapshot)}

  <h2>CallScheduler queue metrics</h2>
  <p class="section-hint">Internal counts from CallScheduler's own queue (display-only; not part of the overall status or alerts).</p>
  ${opsSection(snapshot)}

  <h2>Understanding queue metrics</h2>
  <p class="section-hint">What each number above means, why it matters, and what an unusually high or persistent value can indicate.</p>
  ${queueMetricsGuide()}

  <h2 class="section-title">Historical performance</h2>
  <p class="section-hint">How the system has performed over a chosen time window. Separate from the live status above; refreshed once a minute, never queried on a page refresh.</p>
  ${historicalSection(snapshot)}

  ${dashboardGuide()}

  <footer>Calling Operations Watchdog — this page shows counts and statuses only; it never displays customer data, and it never changes anything it observes.</footer>
</body>
</html>`;
}
