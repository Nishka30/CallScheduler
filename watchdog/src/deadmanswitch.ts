import { httpGet, type FetchImpl } from './probes/http.js';
import type { Logger } from './lib/logger.js';

/**
 * Pings an external dead-man's-switch (e.g. a healthchecks.io-style cron URL) at the
 * end of every check loop that COMPLETES. If the Watchdog crashes, hangs, or is
 * stopped, the pings stop and that independent third party raises the alarm — the
 * final link in the chain CallScheduler <- Watchdog <- external switch, each watched
 * by something it cannot take down. Best-effort: a failed ping is logged, never
 * thrown (it must not disturb the monitoring loop).
 */
export async function pingDeadMansSwitch(
  url: string | undefined,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  logger: Logger,
): Promise<void> {
  if (!url) return;
  try {
    const opts = deps.fetchImpl
      ? { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs }
      : { timeoutMs: deps.timeoutMs };
    const out = await httpGet(url, opts);
    if (!out.ok) logger.warn({ status: out.status }, 'dead-mans-switch ping returned non-2xx');
  } catch {
    logger.warn('dead-mans-switch ping failed');
  }
}
