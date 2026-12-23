import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { DashboardSnapshot, WatchdogHealth } from './loop.js';
import type { Env } from './config/env.js';
import { dashboardEnabled } from './config/env.js';
import { buildStatusJson, renderDashboardHtml } from './dashboard/render.js';
import type { Logger } from './lib/logger.js';

/** The read-only view the HTTP server needs; `Watchdog` satisfies it structurally. */
export interface WatchdogView {
  health(): WatchdogHealth;
  snapshot(): DashboardSnapshot;
}

/** Constant-time string compare; false (never throws) on a length mismatch. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Verifies an HTTP Basic credential against the configured user/password. */
function checkBasicAuth(header: string | undefined, user: string, password: string): boolean {
  if (!header || !header.startsWith('Basic ')) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  // Compare both halves in constant time; combine without short-circuiting.
  const okUser = constantTimeEqual(decoded.slice(0, sep), user);
  const okPass = constantTimeEqual(decoded.slice(sep + 1), password);
  return okUser && okPass;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * The Watchdog's HTTP surface:
 *   - GET /health (and /)  — machine-readable liveness, UNAUTHENTICATED. 200 only
 *     once a loop has completed successfully; 503 otherwise, so an external uptime
 *     check can tell the Watchdog itself has stopped. Unchanged behaviour.
 *   - GET /dashboard       — human operations dashboard (HTML), Basic-Auth.
 *   - GET /api/status      — the dashboard's JSON twin, Basic-Auth.
 *
 * The dashboard routes return 404 when no dashboard credentials are configured
 * (so they do not advertise themselves), and 401 on a missing/wrong credential.
 * Serving them only reads the in-memory snapshot, so a dashboard request never
 * blocks or perturbs the monitoring loop.
 */
export function startHealthServer(view: WatchdogView, env: Env, logger: Logger): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const url = (req.url ?? '/').split('?')[0];

    if (method === 'GET' && (url === '/health' || url === '/')) {
      const health = view.health();
      // A wedged loop (no completed cycle for several intervals) is unhealthy (MON-4).
      const healthy = health.lastLoopAt !== null && health.lastLoopOk && !health.stale;
      sendJson(res, healthy ? 200 : 503, health);
      return;
    }

    if (method === 'GET' && (url === '/dashboard' || url === '/api/status')) {
      // Fail closed: when unconfigured, do not reveal that these routes exist.
      if (!dashboardEnabled(env)) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const user = env.DASHBOARD_USER ?? '';
      const password = env.DASHBOARD_PASSWORD ?? '';
      if (!checkBasicAuth(req.headers.authorization, user, password)) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Basic realm="Watchdog", charset="UTF-8"',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const snapshot = view.snapshot();
      if (url === '/api/status') {
        sendJson(res, 200, buildStatusJson(snapshot));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml(snapshot));
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });

  server.listen(env.WATCHDOG_PORT, () => {
    logger.info(
      { port: env.WATCHDOG_PORT, dashboard: dashboardEnabled(env) },
      'watchdog HTTP endpoint listening',
    );
  });
  return server;
}
