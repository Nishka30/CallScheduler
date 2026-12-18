import { z } from 'zod';
import { httpGet, type FetchImpl } from './http.js';
import type { HistoricalRange, HistoricalSignal } from '../core/types.js';

/**
 * Reads CallScheduler's read-only `/ops/historical-metrics` endpoint, server-side,
 * authenticated with the shared `/ops` secret in the `X-Ops-Metrics-Key` header.
 * The secret is attached to this request only and is NEVER logged or returned.
 * The response is COUNTS / AGES / one average ONLY (no lead data); this probe
 * parses those and forwards nothing else. A failure is an observation, not a throw.
 */

const count = z.coerce.number().int().min(0);
const ageOrNull = z.coerce.number().min(0).nullish();

const range = z
  .object({
    leadsReceived: count.default(0),
    callsAttempted: count.default(0),
    callsConnected: count.default(0),
    callsCompleted: count.default(0),
    noAnswer: count.default(0),
    busy: count.default(0),
    failed: count.default(0),
    bookingsConfirmed: count.default(0),
    crmNotesDelivered: count.default(0),
    statusReportsDelivered: count.default(0),
    avgCallDurationSec: z.coerce.number().min(0).nullable().default(null),
  })
  .passthrough();

const response = z
  .object({
    generatedAt: z.string().nullish(),
    ranges: z.object({ h24: range, d7: range, d30: range, all: range }),
    current: z
      .object({
        eligibleNow: count.default(0),
        oldestEligibleAgeMs: ageOrNull,
        needsReviewNow: count.default(0),
        oldestPendingReportAgeMs: ageOrNull,
        crmFailuresNow: count.default(0),
      })
      .passthrough(),
    unavailable: z
      .array(z.object({ metric: z.string(), reason: z.string() }).passthrough())
      .nullish(),
  })
  .passthrough();

export async function probeHistoricalMetrics(
  url: string,
  key: string,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  clock: () => number = Date.now,
): Promise<HistoricalSignal> {
  const opts = {
    timeoutMs: deps.timeoutMs,
    headers: { 'X-Ops-Metrics-Key': key },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  };
  const out = await httpGet(url, opts, clock);

  if (!out.ok) {
    return { ok: false, error: out.error ?? `HTTP ${String(out.status ?? 0)}` };
  }

  const parsed = response.safeParse(out.body);
  if (!parsed.success) {
    return { ok: false, error: 'unexpected historical response' };
  }

  const d = parsed.data;
  const ranges = {
    h24: d.ranges.h24 as HistoricalRange,
    d7: d.ranges.d7 as HistoricalRange,
    d30: d.ranges.d30 as HistoricalRange,
    all: d.ranges.all as HistoricalRange,
  };
  return {
    ok: true,
    ...(typeof d.generatedAt === 'string' ? { generatedAt: d.generatedAt } : {}),
    ranges,
    current: {
      eligibleNow: d.current.eligibleNow,
      oldestEligibleAgeMs: d.current.oldestEligibleAgeMs ?? null,
      needsReviewNow: d.current.needsReviewNow,
      oldestPendingReportAgeMs: d.current.oldestPendingReportAgeMs ?? null,
      crmFailuresNow: d.current.crmFailuresNow,
    },
    unavailable: d.unavailable ?? [],
  };
}
