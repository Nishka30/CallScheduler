import { z } from 'zod';
import { httpGet, type FetchImpl } from './http.js';
import type { OpsMetricsSignal } from '../core/types.js';

/**
 * Reads CallScheduler's read-only `/ops/queue-metrics` endpoint, server-side,
 * authenticated with the shared secret in the `X-Ops-Metrics-Key` header. The
 * secret is attached to this request only and is NEVER logged or returned. The
 * response is COUNTS ONLY (no lead data); this probe parses those counts and
 * forwards nothing else. A failure is an observation, not a throw.
 */

const count = z.coerce.number().int().min(0);

const metricsResponse = z
  .object({
    eligibleBacklog: count.nullish(),
    inFlight: count.nullish(),
    stuckCalling: count.nullish(),
    reportsPending: count.nullish(),
    reportsFailed: count.nullish(),
    terminalsAwaitingReport: count.nullish(),
  })
  .passthrough();

export async function probeOpsMetrics(
  url: string,
  key: string,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  clock: () => number = Date.now,
): Promise<OpsMetricsSignal> {
  const opts = {
    timeoutMs: deps.timeoutMs,
    headers: { 'X-Ops-Metrics-Key': key },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  };
  const out = await httpGet(url, opts, clock);

  if (!out.ok) {
    return { ok: false, error: out.error ?? `HTTP ${String(out.status ?? 0)}` };
  }

  const parsed = metricsResponse.safeParse(out.body);
  if (!parsed.success) {
    return { ok: false, error: 'unexpected metrics response' };
  }

  const d = parsed.data;
  const signal: OpsMetricsSignal = { ok: true };
  if (typeof d.eligibleBacklog === 'number') signal.eligibleBacklog = d.eligibleBacklog;
  if (typeof d.inFlight === 'number') signal.inFlight = d.inFlight;
  if (typeof d.stuckCalling === 'number') signal.stuckCalling = d.stuckCalling;
  if (typeof d.reportsPending === 'number') signal.reportsPending = d.reportsPending;
  if (typeof d.reportsFailed === 'number') signal.reportsFailed = d.reportsFailed;
  if (typeof d.terminalsAwaitingReport === 'number') {
    signal.terminalsAwaitingReport = d.terminalsAwaitingReport;
  }
  return signal;
}
