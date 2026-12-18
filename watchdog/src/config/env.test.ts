import { describe, expect, it } from 'vitest';
import {
  loadEnv,
  queueCheckEnabled,
  smtpConfigured,
  dashboardEnabled,
  opsMetricsEnabled,
} from './env.js';

const minimal = { CALLSCHEDULER_HEALTH_URL: 'https://scheduler.example/health/ready' };

describe('loadEnv', () => {
  it('requires CALLSCHEDULER_HEALTH_URL', () => {
    expect(() => loadEnv({})).toThrow(/CALLSCHEDULER_HEALTH_URL/);
  });

  it('applies defaults', () => {
    const env = loadEnv(minimal);
    expect(env.CHECK_INTERVAL_MS).toBe(60_000);
    expect(env.GUIDED_BOOST_BASE_URL).toBe('https://guided-boost.lovable.app');
    expect(env.WATCHDOG_PORT).toBe(3200);
  });

  it('rejects QUEUE_CRIT below QUEUE_WARN', () => {
    expect(() =>
      loadEnv({ ...minimal, QUEUE_WARN: '20', QUEUE_CRIT: '5' }),
    ).toThrow(/QUEUE_CRIT/);
  });

  it('rejects a non-https health URL', () => {
    expect(() =>
      loadEnv({ CALLSCHEDULER_HEALTH_URL: 'ftp://nope' }),
    ).toThrow();
  });

  it('allows http only for localhost', () => {
    const env = loadEnv({ CALLSCHEDULER_HEALTH_URL: 'http://localhost:3000/health' });
    expect(env.CALLSCHEDULER_HEALTH_URL).toContain('localhost');
  });

  it('gates the queue check on the GB API key', () => {
    expect(queueCheckEnabled(loadEnv(minimal))).toBe(false);
    const withKey = loadEnv({ ...minimal, GUIDED_BOOST_API_KEY: 'k' });
    expect(queueCheckEnabled(withKey)).toBe(true);
  });

  it('reports SMTP as configured only when host + to + from are all set', () => {
    expect(smtpConfigured(loadEnv(minimal))).toBe(false);
    const full = loadEnv({
      ...minimal,
      SMTP_HOST: 'smtp.example',
      ALERT_EMAIL_TO: 'ops@example',
      ALERT_EMAIL_FROM: 'wd@example',
    });
    expect(smtpConfigured(full)).toBe(true);
  });

  it('enables the dashboard only when both user and password are set', () => {
    expect(dashboardEnabled(loadEnv(minimal))).toBe(false);
    expect(dashboardEnabled(loadEnv({ ...minimal, DASHBOARD_USER: 'ops' }))).toBe(false);
    expect(
      dashboardEnabled(loadEnv({ ...minimal, DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'pw' })),
    ).toBe(true);
  });

  it('enables the ops-metrics check only when both URL and key are set', () => {
    expect(opsMetricsEnabled(loadEnv(minimal))).toBe(false);
    expect(
      opsMetricsEnabled(loadEnv({ ...minimal, CALLSCHEDULER_OPS_METRICS_URL: 'https://cs.example/ops/queue-metrics' })),
    ).toBe(false);
    expect(
      opsMetricsEnabled(
        loadEnv({
          ...minimal,
          CALLSCHEDULER_OPS_METRICS_URL: 'https://cs.example/ops/queue-metrics',
          CALLSCHEDULER_OPS_METRICS_KEY: 'k',
        }),
      ),
    ).toBe(true);
  });
});
