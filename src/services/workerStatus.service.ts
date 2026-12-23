import { getLeadWorkerStatus, type LeadWorkerStatus } from './leadWorker.service.js';
import {
  getCallerQueueWorkerStatus,
  type CallerQueueWorkerStatus,
} from './callerQueueWorker.service.js';

/** Which worker the public status describes. */
export type CallingWorker = 'lead' | 'caller_queue' | 'none';

/**
 * The public, unauthenticated worker status served at `GET /health/worker` and read by
 * the Watchdog's heartbeat probe (`enabled`, `running`, `lastPollFinishedAt` /
 * `lastPollStartedAt`). Deliberately carries NO `lastError` / `lastSummary`: the route
 * is unauthenticated and the error text is only regex-sanitised.
 */
export interface PublicWorkerStatus {
  worker: CallingWorker;
  enabled: boolean;
  running: boolean;
  polling: boolean;
  startedAt?: string;
  lastPollStartedAt?: string;
  lastPollFinishedAt?: string;
  lastPollOk?: boolean;
  consecutiveErrors: number;
  cyclesCompleted: number;
  intervalMs: number;
  workers: {
    lead: { enabled: boolean; running: boolean };
    caller_queue: { enabled: boolean; running: boolean };
  };
}

type AnyWorkerStatus = LeadWorkerStatus | CallerQueueWorkerStatus;

function toPublic(worker: CallingWorker, s: AnyWorkerStatus): Omit<PublicWorkerStatus, 'workers'> {
  return {
    worker,
    enabled: s.enabled,
    running: s.running,
    polling: s.polling,
    ...(s.startedAt === undefined ? {} : { startedAt: s.startedAt }),
    ...(s.lastPollStartedAt === undefined ? {} : { lastPollStartedAt: s.lastPollStartedAt }),
    ...(s.lastPollFinishedAt === undefined ? {} : { lastPollFinishedAt: s.lastPollFinishedAt }),
    ...(s.lastPollOk === undefined ? {} : { lastPollOk: s.lastPollOk }),
    consecutiveErrors: s.consecutiveErrors,
    cyclesCompleted: s.cyclesCompleted,
    intervalMs: s.intervalMs,
  };
}

/** Last-activity instant used to find the stalest worker (missing = oldest possible). */
function lastActivity(s: AnyWorkerStatus): number {
  const iso = s.lastPollFinishedAt ?? s.lastPollStartedAt;
  const t = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * Chooses which worker `/health/worker` reports (Phase 3 MON-2). Only ENABLED workers
 * are candidates. With none enabled it reports "intentionally disabled" (the Watchdog's
 * existing OK meaning). With one, that one. With both, a stopped worker wins, otherwise
 * the stalest — so a stall in EITHER calling path is visible to the heartbeat check.
 */
export function selectCallingWorkerStatus(
  lead: LeadWorkerStatus,
  queue: CallerQueueWorkerStatus,
): PublicWorkerStatus {
  const workers = {
    lead: { enabled: lead.enabled, running: lead.running },
    caller_queue: { enabled: queue.enabled, running: queue.running },
  };
  const candidates: Array<{ worker: CallingWorker; s: AnyWorkerStatus }> = [];
  if (lead.enabled) candidates.push({ worker: 'lead', s: lead });
  if (queue.enabled) candidates.push({ worker: 'caller_queue', s: queue });

  if (candidates.length === 0) return { ...toPublic('none', lead), workers };

  const pick = candidates.reduce((worst, c) => {
    if (!c.s.running && worst.s.running) return c;
    if (c.s.running && !worst.s.running) return worst;
    return lastActivity(c.s) < lastActivity(worst.s) ? c : worst;
  });
  return { ...toPublic(pick.worker, pick.s), workers };
}

/** The live public worker status for the health endpoint. */
export function getCallingWorkerStatus(): PublicWorkerStatus {
  return selectCallingWorkerStatus(getLeadWorkerStatus(), getCallerQueueWorkerStatus());
}
