import { formatDuration } from '../lib/clock.js';
import type { AlertAction } from '../core/incidents.js';
import type { AlertEmail } from './mailer.js';
import type { Incident, OverallStatus, CheckOutcome } from '../core/types.js';

/** One-line "what this likely means" hint per incident key. No PII. */
const MEANING: Record<string, string> = {
  calling_stopped:
    'CallScheduler is unreachable/unhealthy AND the Guided Boost queue is backing up and aging — leads are very likely NOT being dialed. Check CallScheduler process/deploy, Retell/GB auth, and the poll loop.',
  callscheduler_health:
    'The CallScheduler health endpoint is failing. The outbound caller may be down or mid-deploy.',
  inbound_health: 'The Inbound service health endpoint is failing. Inbound calls may not be handled.',
  gb_queue:
    'Open call offers are accumulating/aging in Guided Boost while the queue is not draining — calling may have stalled even if the process looks up.',
  worker_heartbeat:
    'CallScheduler is up but its background poll loop has not run recently — it may be wedged (HTTP alive, worker stuck).',
};

const ACTION_VERB: Record<AlertAction['type'], string> = {
  open: 'OPENED',
  escalate: 'ESCALATED',
  reminder: 'STILL OPEN',
  recovery: 'RECOVERED',
};

function evidenceLines(evidence: Record<string, string | number | boolean>): string {
  const keys = Object.keys(evidence).filter((k) => !k.endsWith('_ms'));
  if (keys.length === 0) return '  (no evidence)';
  return keys.map((k) => `  - ${k}: ${String(evidence[k])}`).join('\n');
}

/** Renders one alert action into an email. Deterministic; never includes secrets/PII. */
export function renderAlertEmail(
  action: AlertAction,
  to: string,
  from: string,
  now: number,
): AlertEmail {
  const inc = action.incident;
  const verb = ACTION_VERB[action.type];
  const sev = inc.severity.toUpperCase();
  const subject =
    action.type === 'recovery'
      ? `[Watchdog] RECOVERED: ${inc.title}`
      : `[Watchdog] ${sev} ${verb}: ${inc.title}`;

  const lines: string[] = [];
  lines.push(`Incident: ${inc.title}`);
  lines.push(`Status:   ${verb} (${sev})`);
  lines.push(`Checks:   ${inc.checks.join(', ')}`);
  lines.push(`Opened:   ${new Date(inc.openedAt).toISOString()} (${formatDuration(now - inc.openedAt)} ago)`);
  lines.push(`As of:    ${new Date(now).toISOString()}`);
  lines.push('');
  lines.push(`Reason:   ${inc.reason}`);
  lines.push('');
  lines.push('Evidence:');
  lines.push(evidenceLines(inc.evidence));
  if (action.type !== 'recovery') {
    lines.push('');
    lines.push(`What this likely means:`);
    lines.push(`  ${MEANING[inc.key] ?? 'Investigate the failing check above.'}`);
  }
  lines.push('');
  lines.push('— Calling Operations Watchdog (read-only monitor; it did not change anything).');
  return { to, from, subject, text: lines.join('\n') };
}

/** Renders a periodic deep-check digest email (all-clear or current state). */
export function renderDigestEmail(
  status: OverallStatus,
  checks: CheckOutcome[],
  open: Incident[],
  to: string,
  from: string,
  now: number,
): AlertEmail {
  const lines: string[] = [];
  lines.push(`Calling Operations Watchdog — periodic report`);
  lines.push(`As of: ${new Date(now).toISOString()}`);
  lines.push(`Overall: ${status}`);
  lines.push('');
  lines.push('Checks:');
  for (const c of checks) {
    lines.push(`  - [${c.severity.toUpperCase()}] ${c.key}: ${c.reason}`);
  }
  lines.push('');
  lines.push(open.length === 0 ? 'Open incidents: none.' : `Open incidents: ${String(open.length)}`);
  for (const inc of open) {
    lines.push(`  - [${inc.severity.toUpperCase()}] ${inc.title}`);
  }
  lines.push('');
  lines.push('— Calling Operations Watchdog (read-only).');
  return { to, from, subject: `[Watchdog] Report: ${status}`, text: lines.join('\n') };
}
