import { httpGet, type FetchImpl } from './http.js';
import type { ProbeResult } from '../core/types.js';

/**
 * Probes a health/readiness endpoint. A non-2xx or an unreachable target is a
 * `ok: false` result — that IS the signal (the target is down), not an exception.
 */
export async function probeHealth(
  url: string,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  clock: () => number = Date.now,
): Promise<ProbeResult> {
  const timeoutOpt = deps.fetchImpl ? { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs } : { timeoutMs: deps.timeoutMs };
  const out = await httpGet(url, timeoutOpt, clock);
  return {
    ok: out.ok,
    ...(out.status !== undefined ? { status: out.status } : {}),
    latencyMs: out.latencyMs,
    ...(out.error !== undefined ? { error: out.error } : {}),
  };
}
