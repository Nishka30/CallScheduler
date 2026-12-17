import { createServer, type Server } from 'node:http';
import type { Watchdog } from './loop.js';
import type { Logger } from './lib/logger.js';

/**
 * The Watchdog's OWN health endpoint, for an external uptime check — the second
 * dead-man's safeguard. Returns 200 only once a loop has completed successfully;
 * 503 before the first loop or after a failed one, so an external monitor can tell
 * that the Watchdog itself has stopped working. Read-only, no auth, exposes no PII.
 */
export function startHealthServer(watchdog: Watchdog, port: number, logger: Logger): Server {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      const health = watchdog.health();
      const healthy = health.lastLoopAt !== null && health.lastLoopOk;
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(health));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.listen(port, () => {
    logger.info({ port }, 'watchdog health endpoint listening');
  });
  return server;
}
