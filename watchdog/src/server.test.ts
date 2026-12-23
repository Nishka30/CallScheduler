import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { startHealthServer, type WatchdogView } from './server.js';
import { loadEnv } from './config/env.js';
import type { DashboardSnapshot } from './loop.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');

function healthySnapshot(): DashboardSnapshot {
  return {
    generatedAt: NOW,
    health: { status: 'HEALTHY', lastLoopAt: NOW, lastLoopOk: true, openIncidents: 0, checkIntervalMs: 60_000, stale: false },
    report: {
      at: NOW,
      status: 'HEALTHY',
      checks: [{ key: 'callscheduler_health', severity: 'ok', reason: 'reachable', evidence: { status: 200 } }],
      openIncidents: [],
    },
    ops: null,
    historical: null,
  };
}

function stubView(snap: DashboardSnapshot): WatchdogView {
  return { health: () => snap.health, snapshot: () => snap };
}

const BASE_ENV = { CALLSCHEDULER_HEALTH_URL: 'https://cs.example/health/ready' };
const silentLogger = { info() {}, warn() {}, error() {}, fatal() {}, debug() {} } as never;

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

function start(source: Record<string, string>): string {
  // Override the port to 0 so the OS assigns a free ephemeral port for the test.
  const env = { ...loadEnv({ ...BASE_ENV, ...source }), WATCHDOG_PORT: 0 };
  server = startHealthServer(stubView(healthySnapshot()), env, silentLogger);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}

const AUTH = (u: string, p: string): string => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

describe('watchdog HTTP server', () => {
  it('keeps /health unauthenticated and 200 when a loop has succeeded', async () => {
    const base = start({});
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lastLoopOk: boolean };
    expect(body.lastLoopOk).toBe(true);
  });

  it('returns 503 on /health when the loop is stale (wedged monitor) — MON-4', async () => {
    const env = { ...loadEnv(BASE_ENV), WATCHDOG_PORT: 0 };
    const snap = healthySnapshot();
    snap.health = { ...snap.health, stale: true };
    server = startHealthServer(stubView(snap), env, silentLogger);
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
    expect(res.status).toBe(503);
  });

  it('returns 404 for the dashboard routes when no credentials are configured', async () => {
    const base = start({});
    expect((await fetch(`${base}/dashboard`)).status).toBe(404);
    expect((await fetch(`${base}/api/status`)).status).toBe(404);
  });

  it('returns 401 with a WWW-Authenticate challenge when credentials are missing', async () => {
    const base = start({ DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'secretpw' });
    const res = await fetch(`${base}/dashboard`);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Basic');
  });

  it('returns 401 for a wrong credential', async () => {
    const base = start({ DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'secretpw' });
    const res = await fetch(`${base}/dashboard`, { headers: { authorization: AUTH('ops', 'wrong') } });
    expect(res.status).toBe(401);
  });

  it('serves the HTML dashboard for a correct credential', async () => {
    const base = start({ DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'secretpw' });
    const res = await fetch(`${base}/dashboard`, { headers: { authorization: AUTH('ops', 'secretpw') } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('Calling Operations Watchdog');
    expect(html).toContain('HEALTHY');
  });

  it('serves the JSON status for a correct credential', async () => {
    const base = start({ DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'secretpw' });
    const res = await fetch(`${base}/api/status`, { headers: { authorization: AUTH('ops', 'secretpw') } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { overall: string };
    expect(body.overall).toBe('HEALTHY');
  });

  it('does not leak the configured password in any response', async () => {
    const base = start({ DASHBOARD_USER: 'ops', DASHBOARD_PASSWORD: 'super-secret-pw' });
    const html = await (await fetch(`${base}/dashboard`, { headers: { authorization: AUTH('ops', 'super-secret-pw') } })).text();
    const json = await (await fetch(`${base}/api/status`, { headers: { authorization: AUTH('ops', 'super-secret-pw') } })).text();
    expect(html).not.toContain('super-secret-pw');
    expect(json).not.toContain('super-secret-pw');
  });

  it('404s an unknown path', async () => {
    const base = start({});
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
