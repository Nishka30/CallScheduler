import { describe, expect, it, beforeEach } from 'vitest';
import { Watchdog } from './loop.js';
import { loadEnv, type Env } from './config/env.js';
import type { FetchImpl } from './probes/http.js';
import type { Mailer, AlertEmail } from './alerts/mailer.js';

const T = Date.parse('2026-12-17T12:00:00Z');
const clock = (): number => T;

class FakeMailer implements Mailer {
  readonly sent: AlertEmail[] = [];
  send(email: AlertEmail): Promise<void> {
    this.sent.push(email);
    return Promise.resolve();
  }
}

interface Route {
  status: number;
  body?: unknown;
}

interface Routes {
  scheduler: Route;
  worker: Route;
  inbound: Route;
  queue: Route;
}

function freshWorker(): Route {
  return {
    status: 200,
    body: { enabled: true, running: true, lastPollFinishedAt: new Date(T - 30_000).toISOString() },
  };
}

function healthyRoutes(): Routes {
  return {
    scheduler: { status: 200, body: { status: 'ok' } },
    worker: freshWorker(),
    inbound: { status: 200, body: { status: 'ok' } },
    queue: { status: 200, body: { now: new Date(T).toISOString(), leads: [] } },
  };
}

function stalledQueueBody(): unknown {
  const leads = Array.from({ length: 20 }, (_, i) => ({
    id: `lead-${String(i)}`,
    offered_at: new Date(T - 3 * 3_600_000).toISOString(),
    call_before: new Date(T - 3_600_000).toISOString(), // all past deadline
  }));
  return { now: new Date(T).toISOString(), leads };
}

function router(routes: Routes, calls: string[]): FetchImpl {
  return ((url: string) => {
    calls.push(url);
    const pick = (r: Route): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify(r.body ?? {}), { status: r.status }));
    if (url.includes('/health/worker')) return pick(routes.worker);
    if (url.includes('/api/caller/queue')) return pick(routes.queue);
    if (url.includes('inbound')) return pick(routes.inbound);
    if (url.includes('dms') || url.includes('ping')) {
      return Promise.resolve(new Response('ok', { status: 200 }));
    }
    return pick(routes.scheduler);
  }) as unknown as FetchImpl;
}

function baseEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    CALLSCHEDULER_HEALTH_URL: 'https://scheduler.example/health/ready',
    CALLSCHEDULER_WORKER_URL: 'https://scheduler.example/health/worker',
    INBOUND_HEALTH_URL: 'https://inbound.example/health',
    GUIDED_BOOST_BASE_URL: 'https://gb.example',
    GUIDED_BOOST_API_KEY: 'key',
    CONSECUTIVE_FAILURES_CRIT: '1',
    DEAD_MANS_SWITCH_URL: 'https://dms.example/ping',
    ...overrides,
  });
}

describe('Watchdog — integration', () => {
  let calls: string[];
  let mailer: FakeMailer;

  beforeEach(() => {
    calls = [];
    mailer = new FakeMailer();
  });

  it('all healthy: no alerts, dead-man pinged, own health OK', async () => {
    const routes = healthyRoutes();
    const wd = new Watchdog({ env: baseEnv(), mailer, fetchImpl: router(routes, calls), clock });

    await wd.tick();

    expect(mailer.sent).toHaveLength(0);
    expect(calls.some((u) => u.includes('dms.example'))).toBe(true); // pinged on completed loop
    const health = wd.health();
    expect(health.status).toBe('HEALTHY');
    expect(health.lastLoopOk).toBe(true);
    expect(health.openIncidents).toBe(0);
  });

  it('own health is unhealthy before the first completed loop', () => {
    const wd = new Watchdog({ env: baseEnv(), mailer, fetchImpl: router(healthyRoutes(), calls), clock });
    const health = wd.health();
    expect(health.lastLoopAt).toBeNull();
    expect(health.lastLoopOk).toBe(false);
  });

  it('stall case: health 5xx + queue critical → ONE correlated email', async () => {
    const routes = healthyRoutes();
    routes.scheduler = { status: 500, body: { status: 'error' } };
    routes.queue = { status: 200, body: stalledQueueBody() };
    const wd = new Watchdog({ env: baseEnv(), mailer, fetchImpl: router(routes, calls), clock });

    const report = await wd.runOnce();

    expect(report.status).toBe('CRITICAL');
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.subject).toMatch(/stopped/i);
    // No PII (no phone/email/name) in the alert body.
    expect(mailer.sent[0]?.text).not.toMatch(/phone|email|@/i);
  });

  it('sends exactly one recovery email when the stall clears', async () => {
    const routes = healthyRoutes();
    routes.scheduler = { status: 500 };
    routes.queue = { status: 200, body: stalledQueueBody() };
    const wd = new Watchdog({ env: baseEnv(), mailer, fetchImpl: router(routes, calls), clock });

    await wd.runOnce(); // open (1 email)
    expect(mailer.sent).toHaveLength(1);

    // Recover: flip the shared routes object back to healthy.
    routes.scheduler = { status: 200, body: { status: 'ok' } };
    routes.queue = { status: 200, body: { now: new Date(T).toISOString(), leads: [] } };
    const report = await wd.runOnce();

    expect(report.status).toBe('HEALTHY');
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]?.subject).toMatch(/recovered/i);
  });

  it('retries a critical alert whose email send failed (not silently discarded)', async () => {
    const routes = healthyRoutes();
    routes.scheduler = { status: 500 };
    routes.queue = { status: 200, body: stalledQueueBody() };

    let sendCount = 0;
    const flaky: Mailer = {
      send: () => {
        sendCount += 1;
        return sendCount === 1 ? Promise.reject(new Error('smtp down')) : Promise.resolve();
      },
    };
    // A long re-alert interval would normally suppress any repeat — the retry must come
    // from the failed-send path, not the reminder cadence.
    const wd = new Watchdog({
      env: baseEnv({ RE_ALERT_INTERVAL_MS: '3600000' }),
      mailer: flaky,
      fetchImpl: router(routes, calls),
      clock,
    });

    await wd.runOnce(); // first send throws
    await wd.runOnce(); // must retry despite the re-alert interval not elapsing

    expect(sendCount).toBeGreaterThanOrEqual(2);
  });

  it('emits a deep-check digest when enabled', async () => {
    const wd = new Watchdog({
      env: baseEnv({ DEEP_REPORT_EMAIL: 'true', DEEP_CHECK_INTERVAL_MS: '60000' }),
      mailer,
      fetchImpl: router(healthyRoutes(), calls),
      clock,
    });

    await wd.runOnce();

    expect(mailer.sent.some((e) => /report/i.test(e.subject))).toBe(true);
  });
});

describe('Watchdog — MON-4 monitor robustness', () => {
  it('a cycle still running when the next tick fires is NOT overlapped (no concurrent cycles)', async () => {
    let release!: () => void;
    let inFlightFetches = 0;
    let maxConcurrentCycles = 0;
    let cycles = 0;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchImpl = (async (url: string) => {
      if (url.includes('scheduler.example/health/ready')) {
        cycles += 1;
        inFlightFetches += 1;
        maxConcurrentCycles = Math.max(maxConcurrentCycles, inFlightFetches);
        await gate; // the first cycle hangs (e.g. a slow probe / SMTP send)
        inFlightFetches -= 1;
      }
      return router(healthyRoutes(), [])(url, undefined);
    }) as unknown as FetchImpl;
    const wd = new Watchdog({ env: baseEnv(), mailer: new FakeMailer(), fetchImpl, clock });

    const first = wd.tick();
    const second = wd.tick(); // fires while the first is still in flight
    const third = wd.tick();
    release();
    await Promise.all([first, second, third]);

    expect(maxConcurrentCycles).toBe(1);
    expect(cycles).toBe(1); // overlapping ticks were skipped, not queued
  });

  it('own /health turns unhealthy when the loop stops completing (stale lastLoopAt)', async () => {
    let now = T;
    const wd = new Watchdog({
      env: baseEnv(),
      mailer: new FakeMailer(),
      fetchImpl: router(healthyRoutes(), []),
      clock: () => now,
    });
    await wd.tick();
    expect(wd.health().stale).toBe(false);

    now = T + 3 * 60_000 + 1; // > 3 check intervals without a completed cycle
    expect(wd.health().stale).toBe(true);
  });
});
