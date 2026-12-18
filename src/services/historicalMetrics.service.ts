import { prisma } from '../lib/prisma.js';

/**
 * Historical performance analytics (read-only, COUNTS ONLY) for the external
 * Watchdog dashboard. Everything here is aggregate counts, ages in milliseconds,
 * and an average call duration — never a phone number, name, transcript or any
 * lead field, so it is safe to return over the secret-gated /ops endpoint.
 *
 * Authoritative sources (chosen to avoid double-counting; see each metric):
 *   - lead_processing          one row per lead (unique leadId): leads received,
 *                              final-status reports delivered, current state.
 *   - call_records             one row per call ATTEMPT (unique retellCallId):
 *                              the outcome breakdown and CRM note delivery — the
 *                              clean, non-double-counting source (its `status` is
 *                              the final per-attempt status).
 *   - appointment_records      one row per confirmed booking (unique
 *                              appointmentId) — the authoritative booking source
 *                              (call_records.outcome is not reliably populated).
 *   - lead_lifecycle_events    append-only audit; used ONLY for "leads made
 *                              eligible", counted as DISTINCT leadId to avoid the
 *                              repeated-event over-count.
 *
 * Time windows are computed from `now`; "all" has no lower bound. A window with
 * no data returns genuine zeros (the caller renders "no activity"), which is
 * distinct from the endpoint being unreachable (the Watchdog renders that as
 * "unavailable", never as a zero).
 */

const DAY_MS = 86_400_000;

/** Lower-bound windows for the three bounded ranges. "all" is unbounded. */
export const HISTORICAL_RANGE_MS = { h24: DAY_MS, d7: 7 * DAY_MS, d30: 30 * DAY_MS } as const;

export type RangeKey = 'h24' | 'd7' | 'd30' | 'all';

/** Per-range metric set. Counts only; `avgCallDurationSec` is null when no connected call fell in the window. */
export interface RangeMetrics {
  leadsReceived: number;
  callsAttempted: number;
  callsConnected: number;
  callsCompleted: number;
  noAnswer: number;
  busy: number;
  failed: number;
  bookingsConfirmed: number;
  crmNotesDelivered: number;
  statusReportsDelivered: number;
  avgCallDurationSec: number | null;
}

/** Point-in-time state (not bucketed by window). Ages are ms; null when none apply. */
export interface CurrentState {
  eligibleNow: number;
  oldestEligibleAgeMs: number | null;
  needsReviewNow: number;
  oldestPendingReportAgeMs: number | null;
  crmFailuresNow: number;
}

/** A metric we deliberately do NOT compute, with the honest reason (surfaced in the UI). */
export interface UnavailableMetric {
  metric: string;
  reason: string;
}

export interface HistoricalMetrics {
  generatedAt: string;
  ranges: Record<RangeKey, RangeMetrics>;
  current: CurrentState;
  unavailable: UnavailableMetric[];
}

/** One metric's value across the four ranges, as read from the database. */
interface RangeTuple {
  h24: number;
  d7: number;
  d30: number;
  all: number;
}
interface NullableRangeTuple {
  h24: number | null;
  d7: number | null;
  d30: number | null;
  all: number | null;
}

/** Raw aggregates straight from SQL, before shaping. Injected in tests. */
export interface RawHistorical {
  leadsReceived: RangeTuple;
  statusReportsDelivered: RangeTuple;
  callsAttempted: RangeTuple;
  callsConnected: RangeTuple;
  callsCompleted: RangeTuple;
  noAnswer: RangeTuple;
  busy: RangeTuple;
  failed: RangeTuple;
  crmNotesDelivered: RangeTuple;
  bookingsConfirmed: RangeTuple;
  avgCallDurationSec: NullableRangeTuple;
  eligibleNow: number;
  oldestEligibleAt: Date | null;
  needsReviewNow: number;
  oldestPendingReportAt: Date | null;
  crmFailuresNow: number;
}

export interface HistoricalMetricsDeps {
  now?: () => Date;
  fetchRaw?: (now: Date) => Promise<RawHistorical>;
}

/** The metrics the database cannot support accurately, kept honest rather than faked as zero. */
export const UNAVAILABLE_METRICS: UnavailableMetric[] = [
  {
    metric: 'Booking attempts',
    reason:
      'Only confirmed bookings are recorded (appointment_records). Booking-tool attempts that failed are not counted.',
  },
  {
    metric: 'CRM delivery retries',
    reason:
      'Retry counters are cumulative per row and not timestamped per attempt, so they cannot be attributed to a time window.',
  },
  {
    metric: 'Provider rate-limit events',
    reason: 'Rate-limit (429) responses are not recorded as discrete, timestamped rows.',
  },
  {
    metric: 'Duplicate-prevention events',
    reason: 'Duplicate prevention is enforced by unique constraints and atomic claims, not counted as events.',
  },
  {
    metric: 'Retry / cooldown activity',
    reason: 'Retry and cooldown are point-in-time state, not a timestamped event series that can be bucketed.',
  },
  {
    metric: 'Leads made eligible (over time)',
    reason:
      'The eligibility decision log (lead_lifecycle_events) is incomplete for leads that predate it, so a windowed count would badly undercount. Current eligible backlog is shown instead.',
  },
];

function num(v: unknown): number {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function dateOrNull(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t);
  }
  return null;
}

/**
 * Reads every aggregate in a handful of indexed, single-pass queries. All counts
 * are bounded by the (small) number of lead/call rows; filters are on the
 * createdAt / *At columns that carry btree indexes.
 */
async function defaultFetchRaw(now: Date): Promise<RawHistorical> {
  const c24 = new Date(now.getTime() - HISTORICAL_RANGE_MS.h24);
  const c7 = new Date(now.getTime() - HISTORICAL_RANGE_MS.d7);
  const c30 = new Date(now.getTime() - HISTORICAL_RANGE_MS.d30);

  const [lp] = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT
      count(*) FILTER (WHERE "createdAt" >= ${c24})               AS recv_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7})                AS recv_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30})               AS recv_30,
      count(*)                                                    AS recv_all,
      count(*) FILTER (WHERE "statusReportedAt" >= ${c24})        AS rep_24,
      count(*) FILTER (WHERE "statusReportedAt" >= ${c7})         AS rep_7,
      count(*) FILTER (WHERE "statusReportedAt" >= ${c30})        AS rep_30,
      count(*) FILTER (WHERE "statusReportedAt" IS NOT NULL)      AS rep_all,
      count(*) FILTER (WHERE status = 'NEEDS_REVIEW')             AS needs_review_now,
      count(*) FILTER (WHERE status = 'ELIGIBLE')                 AS eligible_now,
      min("createdAt") FILTER (WHERE status = 'ELIGIBLE')         AS oldest_eligible_at,
      min("updatedAt") FILTER (WHERE "statusReportStatus" = 'pending') AS oldest_pending_report_at,
      count(*) FILTER (WHERE "statusReportStatus" = 'failed')     AS crm_failures_now
    FROM lead_processing`;

  const [cr] = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND status <> 'PENDING') AS att_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND status <> 'PENDING') AS att_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND status <> 'PENDING') AS att_30,
      count(*) FILTER (WHERE status <> 'PENDING')                          AS att_all,
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND "startedAt" IS NOT NULL) AS con_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND "startedAt" IS NOT NULL) AS con_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND "startedAt" IS NOT NULL) AS con_30,
      count(*) FILTER (WHERE "startedAt" IS NOT NULL)                          AS con_all,
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND status = 'COMPLETED')  AS cmp_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND status = 'COMPLETED')  AS cmp_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND status = 'COMPLETED')  AS cmp_30,
      count(*) FILTER (WHERE status = 'COMPLETED')                           AS cmp_all,
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND status = 'NO_ANSWER') AS na_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND status = 'NO_ANSWER') AS na_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND status = 'NO_ANSWER') AS na_30,
      count(*) FILTER (WHERE status = 'NO_ANSWER')                          AS na_all,
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND status = 'BUSY')     AS busy_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND status = 'BUSY')     AS busy_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND status = 'BUSY')     AS busy_30,
      count(*) FILTER (WHERE status = 'BUSY')                              AS busy_all,
      count(*) FILTER (WHERE "createdAt" >= ${c24} AND status = 'FAILED')   AS fail_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7}  AND status = 'FAILED')   AS fail_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30} AND status = 'FAILED')   AS fail_30,
      count(*) FILTER (WHERE status = 'FAILED')                            AS fail_all,
      count(*) FILTER (WHERE "noteDeliveredAt" >= ${c24})                   AS note_24,
      count(*) FILTER (WHERE "noteDeliveredAt" >= ${c7})                    AS note_7,
      count(*) FILTER (WHERE "noteDeliveredAt" >= ${c30})                   AS note_30,
      count(*) FILTER (WHERE "noteDeliveredAt" IS NOT NULL)                 AS note_all,
      avg(EXTRACT(EPOCH FROM ("endedAt" - "startedAt"))) FILTER (
        WHERE "createdAt" >= ${c24} AND "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL AND "endedAt" >= "startedAt") AS dur_24,
      avg(EXTRACT(EPOCH FROM ("endedAt" - "startedAt"))) FILTER (
        WHERE "createdAt" >= ${c7}  AND "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL AND "endedAt" >= "startedAt") AS dur_7,
      avg(EXTRACT(EPOCH FROM ("endedAt" - "startedAt"))) FILTER (
        WHERE "createdAt" >= ${c30} AND "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL AND "endedAt" >= "startedAt") AS dur_30,
      avg(EXTRACT(EPOCH FROM ("endedAt" - "startedAt"))) FILTER (
        WHERE "startedAt" IS NOT NULL AND "endedAt" IS NOT NULL AND "endedAt" >= "startedAt") AS dur_all
    FROM call_records`;

  const [ap] = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT
      count(*) FILTER (WHERE "createdAt" >= ${c24}) AS bk_24,
      count(*) FILTER (WHERE "createdAt" >= ${c7})  AS bk_7,
      count(*) FILTER (WHERE "createdAt" >= ${c30}) AS bk_30,
      count(*)                                      AS bk_all
    FROM appointment_records`;

  const tuple = (r: Record<string, unknown>, p: string): RangeTuple => ({
    h24: num(r[`${p}_24`]),
    d7: num(r[`${p}_7`]),
    d30: num(r[`${p}_30`]),
    all: num(r[`${p}_all`]),
  });

  return {
    leadsReceived: tuple(lp ?? {}, 'recv'),
    statusReportsDelivered: tuple(lp ?? {}, 'rep'),
    callsAttempted: tuple(cr ?? {}, 'att'),
    callsConnected: tuple(cr ?? {}, 'con'),
    callsCompleted: tuple(cr ?? {}, 'cmp'),
    noAnswer: tuple(cr ?? {}, 'na'),
    busy: tuple(cr ?? {}, 'busy'),
    failed: tuple(cr ?? {}, 'fail'),
    crmNotesDelivered: tuple(cr ?? {}, 'note'),
    bookingsConfirmed: tuple(ap ?? {}, 'bk'),
    avgCallDurationSec: {
      h24: numOrNull(cr?.['dur_24']),
      d7: numOrNull(cr?.['dur_7']),
      d30: numOrNull(cr?.['dur_30']),
      all: numOrNull(cr?.['dur_all']),
    },
    eligibleNow: num(lp?.['eligible_now']),
    oldestEligibleAt: dateOrNull(lp?.['oldest_eligible_at']),
    needsReviewNow: num(lp?.['needs_review_now']),
    oldestPendingReportAt: dateOrNull(lp?.['oldest_pending_report_at']),
    crmFailuresNow: num(lp?.['crm_failures_now']),
  };
}

function rangeFrom(raw: RawHistorical, key: RangeKey): RangeMetrics {
  const dur = raw.avgCallDurationSec[key];
  return {
    leadsReceived: raw.leadsReceived[key],
    callsAttempted: raw.callsAttempted[key],
    callsConnected: raw.callsConnected[key],
    callsCompleted: raw.callsCompleted[key],
    noAnswer: raw.noAnswer[key],
    busy: raw.busy[key],
    failed: raw.failed[key],
    bookingsConfirmed: raw.bookingsConfirmed[key],
    crmNotesDelivered: raw.crmNotesDelivered[key],
    statusReportsDelivered: raw.statusReportsDelivered[key],
    avgCallDurationSec: dur === null ? null : Math.round(dur),
  };
}

/** Shapes raw aggregates into the response. Pure: no I/O, so fully unit-testable. */
export function shapeHistoricalMetrics(raw: RawHistorical, now: Date): HistoricalMetrics {
  const ageMs = (d: Date | null): number | null =>
    d === null ? null : Math.max(0, now.getTime() - d.getTime());
  return {
    generatedAt: now.toISOString(),
    ranges: {
      h24: rangeFrom(raw, 'h24'),
      d7: rangeFrom(raw, 'd7'),
      d30: rangeFrom(raw, 'd30'),
      all: rangeFrom(raw, 'all'),
    },
    current: {
      eligibleNow: raw.eligibleNow,
      oldestEligibleAgeMs: ageMs(raw.oldestEligibleAt),
      needsReviewNow: raw.needsReviewNow,
      oldestPendingReportAgeMs: ageMs(raw.oldestPendingReportAt),
      crmFailuresNow: raw.crmFailuresNow,
    },
    unavailable: UNAVAILABLE_METRICS,
  };
}

/** Builds the historical-metrics snapshot. Never returns PII — counts, ages and one average only. */
export async function buildHistoricalMetrics(
  deps: HistoricalMetricsDeps = {},
): Promise<HistoricalMetrics> {
  const now = (deps.now ?? (() => new Date()))();
  const raw = await (deps.fetchRaw ?? defaultFetchRaw)(now);
  return shapeHistoricalMetrics(raw, now);
}
