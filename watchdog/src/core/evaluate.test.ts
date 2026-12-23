import { describe, expect, it } from 'vitest';
import { evaluate, worst, type Thresholds } from './evaluate.js';
import type { CheckKey, Severity, Signals } from './types.js';

const T: Thresholds = {
  queueWarn: 10,
  queueCrit: 20,
  offerAgeWarnMs: 1_800_000,
  offerAgeCritMs: 3_600_000,
  pastDeadlineWarn: 1,
  pastDeadlineCrit: 3,
  heartbeatWarnMs: 300_000,
  heartbeatCritMs: 900_000,
};

function sev(checks: ReturnType<typeof evaluate>, key: CheckKey): Severity | undefined {
  return checks.find((c) => c.key === key)?.severity;
}

const okProbe = { ok: true, status: 200, latencyMs: 5 };

describe('worst()', () => {
  it('returns the most severe', () => {
    expect(worst('ok', 'warn', 'ok')).toBe('warn');
    expect(worst('ok', 'warn', 'critical')).toBe('critical');
    expect(worst('ok', 'ok')).toBe('ok');
    expect(worst()).toBe('ok');
  });
});

describe('evaluate — health probes', () => {
  it('ok when reachable', () => {
    const s: Signals = { at: 0, callScheduler: okProbe };
    expect(sev(evaluate(s, T), 'callscheduler_health')).toBe('ok');
  });

  it('critical when unreachable / hard-down (no status) — a down service must page (debounced)', () => {
    // Regression for F5: a hard-down was previously only `warn` (non-paging), i.e. less
    // severe than a 5xx. An unreachable readiness probe is now critical; the incident
    // tracker's consecutive-failure debounce still holds a single blip at warn.
    const s: Signals = { at: 0, callScheduler: { ok: false, error: 'timed out' } };
    expect(sev(evaluate(s, T), 'callscheduler_health')).toBe('critical');
  });

  it('critical on a 5xx', () => {
    const s: Signals = { at: 0, callScheduler: { ok: false, status: 503 } };
    expect(sev(evaluate(s, T), 'callscheduler_health')).toBe('critical');
  });

  it('warn on a non-5xx status (e.g. 404) — a probe misconfig, not a down service', () => {
    const s: Signals = { at: 0, callScheduler: { ok: false, status: 404 } };
    expect(sev(evaluate(s, T), 'callscheduler_health')).toBe('warn');
  });

  it('omits the inbound check when not configured', () => {
    const s: Signals = { at: 0, callScheduler: okProbe };
    expect(sev(evaluate(s, T), 'inbound_health')).toBeUndefined();
  });
});

describe('evaluate — GB queue', () => {
  const base: Signals = { at: 0, callScheduler: okProbe };

  it('ok when draining', () => {
    const s: Signals = { ...base, queue: { ok: true, depth: 2, oldestOfferAgeMs: 1000, pastDeadlineCount: 0 } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('ok');
  });

  it('warn on depth at the warn threshold', () => {
    const s: Signals = { ...base, queue: { ok: true, depth: 10, oldestOfferAgeMs: 0, pastDeadlineCount: 0 } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('warn');
  });

  it('critical on depth at cap', () => {
    const s: Signals = { ...base, queue: { ok: true, depth: 20, oldestOfferAgeMs: 0, pastDeadlineCount: 0 } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('critical');
  });

  it('critical on oldest-offer age past crit', () => {
    const s: Signals = { ...base, queue: { ok: true, depth: 1, oldestOfferAgeMs: 3_600_000, pastDeadlineCount: 0 } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('critical');
  });

  it('critical on past-deadline count past crit', () => {
    const s: Signals = { ...base, queue: { ok: true, depth: 3, oldestOfferAgeMs: 0, pastDeadlineCount: 3 } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('critical');
  });

  it('warn (not critical) when the queue read itself fails', () => {
    const s: Signals = { ...base, queue: { ok: false, error: 'HTTP 500' } };
    expect(sev(evaluate(s, T), 'gb_queue')).toBe('warn');
  });
});

describe('evaluate — worker heartbeat', () => {
  const base: Signals = { at: 0, callScheduler: okProbe };

  it('ok when the worker is disabled (calling intentionally off)', () => {
    const s: Signals = { ...base, heartbeat: { ok: true, enabled: false } };
    expect(sev(evaluate(s, T), 'worker_heartbeat')).toBe('ok');
  });

  it('critical when enabled but not running', () => {
    const s: Signals = { ...base, heartbeat: { ok: true, enabled: true, running: false } };
    expect(sev(evaluate(s, T), 'worker_heartbeat')).toBe('critical');
  });

  it('warn when the poll is stale past warn but under crit', () => {
    const s: Signals = { ...base, heartbeat: { ok: true, enabled: true, running: true, staleMs: 600_000 } };
    expect(sev(evaluate(s, T), 'worker_heartbeat')).toBe('warn');
  });

  it('critical when the poll is stale past crit', () => {
    const s: Signals = { ...base, heartbeat: { ok: true, enabled: true, running: true, staleMs: 1_000_000 } };
    expect(sev(evaluate(s, T), 'worker_heartbeat')).toBe('critical');
  });

  it('ok when fresh', () => {
    const s: Signals = { ...base, heartbeat: { ok: true, enabled: true, running: true, staleMs: 1000 } };
    expect(sev(evaluate(s, T), 'worker_heartbeat')).toBe('ok');
  });
});
