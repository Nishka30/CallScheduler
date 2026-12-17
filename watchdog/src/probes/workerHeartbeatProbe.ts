import { z } from 'zod';
import { httpGet, type FetchImpl } from './http.js';
import type { HeartbeatSignal } from '../core/types.js';

/**
 * Reads CallScheduler's `GET /health/worker` to judge whether the background poll
 * loop is actually running — a stronger signal than liveness, because the HTTP
 * server can answer 200 while the poll loop is wedged. No CallScheduler change is
 * required: the endpoint already reports `lastPollFinishedAt`.
 *
 * Shape (CallScheduler `LeadWorkerStatus`): { enabled, running, lastPollStartedAt?,
 * lastPollFinishedAt?, lastPollOk? }. The endpoint returns 503 when enabled but not
 * running, so the body is parsed regardless of status. No PII is present or read.
 */

const iso = z.string().refine((v) => !Number.isNaN(Date.parse(v)));

const workerStatus = z
  .object({
    enabled: z.boolean().nullish(),
    running: z.boolean().nullish(),
    lastPollFinishedAt: iso.nullish(),
    lastPollStartedAt: iso.nullish(),
  })
  .passthrough();

export async function probeWorkerHeartbeat(
  url: string,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  clock: () => number = Date.now,
): Promise<HeartbeatSignal> {
  const opts = deps.fetchImpl
    ? { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs }
    : { timeoutMs: deps.timeoutMs };
  const out = await httpGet(url, opts, clock);

  // Unreachable → we could not read the heartbeat at all.
  if (out.body === undefined && !out.ok) {
    return { ok: false, error: out.error ?? 'unreachable' };
  }

  const parsed = workerStatus.safeParse(out.body);
  if (!parsed.success) {
    return { ok: false, error: 'worker status body did not match the expected shape' };
  }

  const data = parsed.data;
  const last = data.lastPollFinishedAt ?? data.lastPollStartedAt;
  const signal: HeartbeatSignal = { ok: true };
  if (typeof data.enabled === 'boolean') signal.enabled = data.enabled;
  if (typeof data.running === 'boolean') signal.running = data.running;
  if (typeof last === 'string') {
    signal.lastPollFinishedAt = last;
    signal.staleMs = Math.max(0, clock() - Date.parse(last));
  }
  return signal;
}
