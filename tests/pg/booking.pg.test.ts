import { createHmac } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CallScheduler on a REAL PostgreSQL server (disposable). Proves, through the real
 * Prisma client and real SQL, what the unit tests can only assert against mocks:
 *  - the full Prisma migration sequence deploys cleanly on an empty database;
 *  - BOOK-1: the per-lead booking advisory lock admits ONE booking per lead across
 *    concurrent requests (each interactive transaction is its own pooled connection),
 *    never serialises different leads, and is released on success and on error;
 *  - BOOK-1: an unreconciled UNCERTAIN booking persists a marker that blocks re-booking;
 *  - the double-dial partial unique index admits ONE active attempt per lead.
 */

const { prisma } = await import('../../src/lib/prisma.js');
const { processBookingFunction, BOOKING_UNCERTAIN_EVENT } = await import(
  '../../src/services/retellBookingFunction.service.js'
);
const { recordCallAttempt } = await import('../../src/repositories/callRecord.repository.js');

const BOOK_NS = 0x424f_4f4b; // must match BOOKING_LOCK_NAMESPACE in the service
const API_KEY = 'pg-test-key';
const SLOT = '2026-10-25T09:00:00.000Z';

function call(leadId: string) {
  const raw = JSON.stringify({
    call: { call_id: `call_${leadId}` },
    name: 'book_consultation',
    args: { confirmed: true, starts_at: SLOT, confirmed_destination: 'Everest', timezone: 'Asia/Kolkata' },
  });
  const now = Date.now();
  const sig = `v=${String(now)},d=${createHmac('sha256', API_KEY).update(raw + String(now)).digest('hex')}`;
  return { rawBody: raw, signature: sig, apiKey: API_KEY };
}

/** External edges injected; the booking LOCK and UNCERTAIN MARKER use their real DB defaults. */
function deps(leadId: string, book: (...a: never[]) => Promise<unknown>, existing: { id: string | null }) {
  return {
    verify: () => true,
    findCallByProviderId: () => Promise.resolve({ leadId }),
    findExistingAppointment: () =>
      Promise.resolve(existing.id ? { appointmentId: existing.id, startsAt: new Date(SLOT) } : null),
    offerSlots: () =>
      Promise.resolve({ mode: 'pool' as const, fallback: false, slots: [{ startsAt: SLOT, local: 'Sun' }] }),
    persistTimezone: () => Promise.resolve(),
    book: book as never,
  };
}

async function advisoryBookingLocks(): Promise<number> {
  const r = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = ${BOOK_NS}::oid`;
  return r[0]!.n;
}

beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    'TRUNCATE call_records, lead_lifecycle_events, appointment_records RESTART IDENTITY CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('migration sequence (real PostgreSQL, prisma migrate deploy)', () => {
  it('every migration applied, in order, none failed or rolled back', async () => {
    const dirs = readdirSync(new URL('../../prisma/migrations/', import.meta.url))
      .filter((d) => !d.endsWith('.toml'))
      .sort();
    const rows = await prisma.$queryRaw<Array<{ migration_name: string; ok: boolean }>>`
      SELECT migration_name, (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS ok
        FROM _prisma_migrations ORDER BY migration_name`;
    expect(rows.map((r) => r.migration_name)).toEqual(dirs);
    expect(rows.every((r) => r.ok)).toBe(true);
  });

  it('the double-dial partial unique index is live on a freshly migrated database', async () => {
    const r = await prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'call_records_active_leadId_key'`;
    expect(r).toHaveLength(1);
    expect(r[0]!.indexdef).toMatch(/UNIQUE/i);
  });
});

describe('BOOK-1 — per-lead booking lock on real PostgreSQL', () => {
  it('8 concurrent bookings for ONE lead → exactly one upstream booking', async () => {
    const existing = { id: null as string | null };
    let maxHeld = 0;
    const book = vi.fn(async () => {
      maxHeld = Math.max(maxHeld, await advisoryBookingLocks()); // observed from another connection
      await new Promise((r) => setTimeout(r, 300));
      existing.id = 'appt-1';
      return { outcome: 'booked', appointmentId: 'appt-1' };
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => processBookingFunction(call('lead-1'), deps('lead-1', book, existing))),
    );

    expect(book).toHaveBeenCalledTimes(1);
    expect(maxHeld).toBe(1); // the lock was genuinely held in Postgres during the booking
    const payloads = results.map((r) => (r.status === 'ok' ? r.payload : {}));
    expect(payloads.filter((p) => p['booked'] === true && p['already_booked'] !== true)).toHaveLength(1);
    expect(await advisoryBookingLocks()).toBe(0); // released after commit
  });

  it('different leads are never serialised against each other', async () => {
    const book = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { outcome: 'booked', appointmentId: 'x' };
    });
    await Promise.all(
      ['lead-a', 'lead-b', 'lead-c'].map((l) => processBookingFunction(call(l), deps(l, book, { id: null }))),
    );
    expect(book).toHaveBeenCalledTimes(3);
  });

  it('the lock is released when the booking throws (transaction rolled back)', async () => {
    const boom = vi.fn(() => Promise.reject(new Error('upstream exploded')));
    await processBookingFunction(call('lead-err'), deps('lead-err', boom, { id: null })).catch(() => undefined);
    expect(await advisoryBookingLocks()).toBe(0);
  });

  it('an UNCERTAIN unreconciled booking writes a real marker; a retry is refused (no 2nd POST)', async () => {
    const book = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'uncertain', reason: 'timeout' })
      .mockResolvedValue({ outcome: 'booked', appointmentId: 'appt-2' });

    const first = await processBookingFunction(call('lead-u'), deps('lead-u', book, { id: null }));
    const retry = await processBookingFunction(call('lead-u'), deps('lead-u', book, { id: null }));

    expect(book).toHaveBeenCalledTimes(1);
    expect(first.status === 'ok' && first.payload['booked']).toBe(false);
    expect(retry.status === 'ok' && retry.payload['booking_in_progress']).toBe(true);
    const marker = await prisma.leadLifecycleEvent.count({
      where: { leadId: 'lead-u', event: BOOKING_UNCERTAIN_EVENT },
    });
    expect(marker).toBe(1);
  });
});

describe('double-dial invariant on real PostgreSQL', () => {
  it('8 concurrent recordCallAttempt for one lead → exactly ONE active attempt', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => recordCallAttempt({ leadId: 'lead-dial' })),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const active = await prisma.callRecord.count({ where: { leadId: 'lead-dial' } });
    expect(active).toBe(1);
  });
});
