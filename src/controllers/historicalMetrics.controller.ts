import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { HistoricalMetrics } from '../services/historicalMetrics.service.js';

/**
 * Dependencies for the historical-metrics handler. Injected so the route can be
 * unit-tested without a database and without reading `process.env`.
 */
export interface HistoricalMetricsHandlerDeps {
  /** The configured shared secret. When undefined the endpoint is DISABLED (404). */
  key: string | undefined;
  /** Builds the counts-only historical snapshot (no PII). */
  getMetrics: () => Promise<HistoricalMetrics>;
}

/** Constant-time string comparison; returns false (not throws) on a length mismatch. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * `GET /ops/historical-metrics` — a read-only, non-PII historical performance
 * snapshot for the external monitor (the Watchdog). Shares the `/ops` secret
 * (`X-Ops-Metrics-Key`, constant-time compare, never logged) and the same
 * fail-closed contract as /ops/queue-metrics: 404 when the secret is unset, 401
 * on a missing/wrong key, 503 (no detail) on a build failure. COUNTS, ages and a
 * single average call duration only — never any lead field.
 */
export function makeHistoricalMetricsHandler(deps: HistoricalMetricsHandlerDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    if (!deps.key) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const presented = req.header('x-ops-metrics-key') ?? '';
    if (presented.length === 0 || !constantTimeEqual(presented, deps.key)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    try {
      const metrics = await deps.getMetrics();
      res.status(200).json(metrics);
    } catch {
      res.status(503).json({ error: 'metrics unavailable' });
    }
  };
}
