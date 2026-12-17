import { Router } from 'express';
import { env } from '../config/env.js';
import { makeQueueMetricsHandler } from '../controllers/opsMetrics.controller.js';
import { buildQueueHealthSnapshot } from '../services/queueObservability.service.js';

/**
 * Read-only operational metrics for an external monitor (the Watchdog). Counts
 * only; protected by the `OPS_METRICS_KEY` shared secret and disabled (404) when
 * that secret is unset. Reuses the same stuck/terminal staleness windows the
 * queue worker already uses for its internal health snapshot.
 */
export const opsRouter: Router = Router();

opsRouter.get(
  '/queue-metrics',
  makeQueueMetricsHandler({
    key: env.OPS_METRICS_KEY,
    getSnapshot: () =>
      buildQueueHealthSnapshot(env.LEAD_STUCK_CALLING_MS, env.CALLER_STATUS_RETRY_BACKOFF_MS),
  }),
);
