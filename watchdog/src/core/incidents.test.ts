import { describe, expect, it } from 'vitest';
import { IncidentTracker, type TrackerConfig } from './incidents.js';
import type { CheckKey, CheckOutcome, Severity } from './types.js';

function check(key: CheckKey, severity: Severity): CheckOutcome {
  return { key, severity, reason: `${key} is ${severity}`, evidence: { k: 1 } };
}

const OK = (key: CheckKey): CheckOutcome => check(key, 'ok');

function tracker(overrides: Partial<TrackerConfig> = {}): IncidentTracker {
  return new IncidentTracker({
    consecutiveFailuresCrit: 3,
    reAlertIntervalMs: 1000,
    alertOnWarn: false,
    ...overrides,
  });
}

describe('IncidentTracker — debounce', () => {
  it('does not page on a transient critical blip before N consecutive polls', () => {
    const t = tracker({ consecutiveFailuresCrit: 3 });
    const bad = [check('callscheduler_health', 'critical')];

    expect(t.step(bad, 1).actions).toHaveLength(0); // streak 1 → warn (silent)
    expect(t.step(bad, 2).actions).toHaveLength(0); // streak 2 → warn (silent)
    const third = t.step(bad, 3); // streak 3 → critical → first page
    expect(third.actions).toHaveLength(1);
    expect(third.actions[0]?.type).toBe('open');
    expect(third.actions[0]?.incident.severity).toBe('critical');
  });

  it('resets the streak when the check recovers mid-way', () => {
    const t = tracker({ consecutiveFailuresCrit: 3 });
    const bad = [check('callscheduler_health', 'critical')];
    t.step(bad, 1);
    t.step([OK('callscheduler_health')], 2); // reset
    t.step(bad, 3);
    const r = t.step(bad, 4);
    // Only two consecutive bad since reset → still below N → no page yet.
    expect(r.actions).toHaveLength(0);
  });
});

describe('IncidentTracker — correlation', () => {
  it('groups health-down + queue-critical into ONE "calling stopped" incident', () => {
    const t = tracker({ consecutiveFailuresCrit: 1 });
    const r = t.step(
      [check('callscheduler_health', 'critical'), check('gb_queue', 'critical')],
      1,
    );
    expect(r.actions).toHaveLength(1);
    const inc = r.actions[0]?.incident;
    expect(inc?.key).toBe('calling_stopped');
    expect(inc?.checks).toEqual(['callscheduler_health', 'gb_queue']);
    expect(inc?.title).toMatch(/stopped/i);
  });

  it('does not correlate when the queue is only warn', () => {
    const t = tracker({ consecutiveFailuresCrit: 1, alertOnWarn: false });
    const r = t.step(
      [check('callscheduler_health', 'critical'), check('gb_queue', 'warn')],
      1,
    );
    // health critical → one page; queue warn → tracked silently; NOT merged.
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]?.incident.key).toBe('callscheduler_health');
    expect(r.open.map((i) => i.key).sort()).toEqual(['callscheduler_health', 'gb_queue']);
  });
});

describe('IncidentTracker — lifecycle', () => {
  it('sends exactly one open email, then a recovery email, per incident', () => {
    const t = tracker({ consecutiveFailuresCrit: 1 });
    const bad = [check('gb_queue', 'critical')];
    const open = t.step(bad, 1);
    expect(open.actions.map((a) => a.type)).toEqual(['open']);

    // Still bad, well within the re-alert interval → no duplicate page.
    const again = t.step(bad, 2);
    expect(again.actions).toHaveLength(0);

    // Recovers → one recovery email, incident closed.
    const rec = t.step([OK('gb_queue')], 3);
    expect(rec.actions.map((a) => a.type)).toEqual(['recovery']);
    expect(rec.open).toHaveLength(0);

    // Stays healthy → silence.
    expect(t.step([OK('gb_queue')], 4).actions).toHaveLength(0);
  });

  it('re-alerts (reminder) only after the re-alert interval elapses', () => {
    const t = tracker({ consecutiveFailuresCrit: 1, reAlertIntervalMs: 1000 });
    const bad = [check('gb_queue', 'critical')];
    t.step(bad, 0); // open (paged at t=0)
    expect(t.step(bad, 500).actions).toHaveLength(0); // too soon
    const reminder = t.step(bad, 1000); // interval elapsed
    expect(reminder.actions.map((a) => a.type)).toEqual(['reminder']);
  });

  it('escalates warn → critical with a page even when warn was silent', () => {
    const t = tracker({ consecutiveFailuresCrit: 1, alertOnWarn: false });
    // worker_heartbeat warn → tracked silently (no page).
    expect(t.step([check('worker_heartbeat', 'warn')], 1).actions).toHaveLength(0);
    // escalates to critical → first page, typed as 'open' (was never alerted).
    const esc = t.step([check('worker_heartbeat', 'critical')], 2);
    expect(esc.actions).toHaveLength(1);
    expect(esc.actions[0]?.incident.severity).toBe('critical');
  });

  it('pages warn incidents when alertOnWarn is enabled', () => {
    const t = tracker({ consecutiveFailuresCrit: 1, alertOnWarn: true });
    const r = t.step([check('inbound_health', 'warn')], 1);
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]?.incident.severity).toBe('warn');
  });

  it('re-sends an alert marked undelivered, even before the re-alert interval', () => {
    // A long re-alert interval would normally suppress any repeat for an hour.
    const t = tracker({ consecutiveFailuresCrit: 1, reAlertIntervalMs: 3_600_000 });
    const bad = [check('gb_queue', 'critical')];
    expect(t.step(bad, 0).actions.map((a) => a.type)).toEqual(['open']);

    // Send failed → the loop marks it undelivered.
    t.markAlertUndelivered('gb_queue');

    // Next cycle re-sends promptly despite the interval not elapsing (no lost alert).
    const retry = t.step(bad, 100);
    expect(retry.actions).toHaveLength(1);
    expect(retry.actions[0]?.incident.key).toBe('gb_queue');
  });
});
