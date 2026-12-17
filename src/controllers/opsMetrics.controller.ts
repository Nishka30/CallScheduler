import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { QueueHealthSnapshot } from '../services/queueObservability.service.js';

/**
 * Dependencies for the operational-metrics handler. Injected so the route can be
 * unit-tested without a database and without reading `process.env`.
 */
export interface QueueMetricsHandlerDeps {
  /** The configured shared secret. When undefined the endpoint is DISABLED (404). */
  key: string | undefined;
  /** Builds the counts-only queue-health snapshot (no PII). */
  getSnapshot: () => Promise<QueueHealthSnapshot>;
}

/** Constant-time string comparison; returns false (not throws) on a length mismatch. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * `GET /ops/queue-metrics` — a read-only, non-PII operational snapshot for an
 * external monitor (the Watchdog), so "pending/failed status reports" and "stuck
 * calling" become observable from outside the process.
 *
 * COUNTS ONLY: eligible backlog, in-flight, stuck-calling, status-report pending/
 * failed and unreported-terminal counts — never a phone number, name, email,
 * transcript or any lead field. Protected by a dedicated shared secret in the
 * `X-Ops-Metrics-Key` header (constant-time compare; never logged). Fails CLOSED:
 * when `OPS_METRICS_KEY` is unset the endpoint returns 404 and does not advertise
 * itself. A snapshot failure returns 503 with no detail leaked.
 */
export function makeQueueMetricsHandler(deps: QueueMetricsHandlerDeps) {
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
      const snapshot = await deps.getSnapshot();
      // The snapshot is counts + an ISO timestamp only — safe to return verbatim.
      res.status(200).json(snapshot);
    } catch {
      res.status(503).json({ error: 'metrics unavailable' });
    }
  };
}
