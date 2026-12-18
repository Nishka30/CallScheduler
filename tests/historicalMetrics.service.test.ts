import { describe, it, expect } from 'vitest';
import {
  buildHistoricalMetrics,
  shapeHistoricalMetrics,
  UNAVAILABLE_METRICS,
  type RawHistorical,
} from '../src/services/historicalMetrics.service.js';

const NOW = new Date('2026-12-18T12:00:00.000Z');

function tuple(h24: number, d7: number, d30: number, all: number) {
  return { h24, d7, d30, all };
}

/** A fully-populated raw fixture with distinct per-range values so mapping is verifiable. */
function rawPopulated(): RawHistorical {
  return {
    leadsReceived: tuple(1, 2, 3, 4),
    statusReportsDelivered: tuple(5, 6, 7, 8),
    callsAttempted: tuple(13, 14, 15, 16),
    callsConnected: tuple(17, 18, 19, 20),
    callsCompleted: tuple(21, 22, 23, 24),
    noAnswer: tuple(25, 26, 27, 28),
    busy: tuple(29, 30, 31, 32),
    failed: tuple(33, 34, 35, 36),
    crmNotesDelivered: tuple(37, 38, 39, 40),
    bookingsConfirmed: tuple(41, 42, 43, 44),
    avgCallDurationSec: { h24: 12.7, d7: 100.4, d30: null, all: 88.5 },
    eligibleNow: 101,
    oldestEligibleAt: new Date(NOW.getTime() - 90_000),
    needsReviewNow: 246,
    oldestPendingReportAt: null,
    crmFailuresNow: 1,
  };
}

function rawEmpty(): RawHistorical {
  const z = tuple(0, 0, 0, 0);
  return {
    leadsReceived: z,
    statusReportsDelivered: z,
    callsAttempted: z,
    callsConnected: z,
    callsCompleted: z,
    noAnswer: z,
    busy: z,
    failed: z,
    crmNotesDelivered: z,
    bookingsConfirmed: z,
    avgCallDurationSec: { h24: null, d7: null, d30: null, all: null },
    eligibleNow: 0,
    oldestEligibleAt: null,
    needsReviewNow: 0,
    oldestPendingReportAt: null,
    crmFailuresNow: 0,
  };
}

describe('shapeHistoricalMetrics', () => {
  it('maps each range tuple onto the right range key', () => {
    const m = shapeHistoricalMetrics(rawPopulated(), NOW);
    expect(m.ranges.h24.leadsReceived).toBe(1);
    expect(m.ranges.d7.leadsReceived).toBe(2);
    expect(m.ranges.d30.leadsReceived).toBe(3);
    expect(m.ranges.all.leadsReceived).toBe(4);
    expect(m.ranges.all.bookingsConfirmed).toBe(44);
    expect(m.ranges.h24.callsConnected).toBe(17);
    expect(m.generatedAt).toBe(NOW.toISOString());
  });

  it('rounds average call duration and preserves null when there is no connected call', () => {
    const m = shapeHistoricalMetrics(rawPopulated(), NOW);
    expect(m.ranges.h24.avgCallDurationSec).toBe(13); // 12.7 -> 13
    expect(m.ranges.d7.avgCallDurationSec).toBe(100); // 100.4 -> 100
    expect(m.ranges.d30.avgCallDurationSec).toBeNull();
    expect(m.ranges.all.avgCallDurationSec).toBe(89); // 88.5 -> 89 (round half up)
  });

  it('computes current-state ages from now and clamps negatives to zero', () => {
    const m = shapeHistoricalMetrics(rawPopulated(), NOW);
    expect(m.current.oldestEligibleAgeMs).toBe(90_000);
    expect(m.current.oldestPendingReportAgeMs).toBeNull();
    expect(m.current.needsReviewNow).toBe(246);
    expect(m.current.crmFailuresNow).toBe(1);

    const future = { ...rawPopulated(), oldestEligibleAt: new Date(NOW.getTime() + 5_000) };
    expect(shapeHistoricalMetrics(future, NOW).current.oldestEligibleAgeMs).toBe(0);
  });

  it('renders an empty dataset as genuine zeros and nulls (never a misleading value)', () => {
    const m = shapeHistoricalMetrics(rawEmpty(), NOW);
    for (const key of ['h24', 'd7', 'd30', 'all'] as const) {
      expect(m.ranges[key].leadsReceived).toBe(0);
      expect(m.ranges[key].callsAttempted).toBe(0);
      expect(m.ranges[key].avgCallDurationSec).toBeNull();
    }
    expect(m.current.oldestEligibleAgeMs).toBeNull();
    expect(m.current.needsReviewNow).toBe(0);
  });

  it('always lists the unsupported metrics honestly', () => {
    const m = shapeHistoricalMetrics(rawEmpty(), NOW);
    expect(m.unavailable).toBe(UNAVAILABLE_METRICS);
    expect(m.unavailable.map((u) => u.metric)).toContain('Booking attempts');
    expect(m.unavailable.map((u) => u.metric)).toContain('Provider rate-limit events');
    for (const u of m.unavailable) expect(u.reason.length).toBeGreaterThan(10);
  });

  it('never contains a PII-shaped field', () => {
    const json = JSON.stringify(shapeHistoricalMetrics(rawPopulated(), NOW));
    for (const forbidden of ['phone', 'email', 'name', 'transcript', 'leadId', 'retellCallId']) {
      expect(json.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe('buildHistoricalMetrics', () => {
  it('uses the injected clock and fetchRaw (no database needed)', async () => {
    let seenNow: Date | null = null;
    const m = await buildHistoricalMetrics({
      now: () => NOW,
      fetchRaw: (now) => {
        seenNow = now;
        return Promise.resolve(rawPopulated());
      },
    });
    expect(seenNow).toEqual(NOW);
    expect(m.generatedAt).toBe(NOW.toISOString());
    expect(m.ranges.all.leadsReceived).toBe(4);
  });
});
