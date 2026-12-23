import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  processBookingFunction,
  type BookingFunctionDeps,
} from '../src/services/retellBookingFunction.service.js';
import type { SlotOffer } from '../src/services/teamScheduling.service.js';
import type { BookingResult } from '../src/services/appointmentBooking.service.js';

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

/**
 * Phase 3 BOOK-1 — the outbound booking tool creates at most one appointment per lead.
 *
 * The upstream team-appointment POST is not idempotent and `appointment_records.leadId`
 * is not unique. Two concurrent book_consultation invocations (a Retell retry while the
 * first booking is still in flight, or a replay within the signature window), or a retry
 * after an UNCERTAIN unreconciled result, must never create a second appointment.
 */

const API_KEY = 'test-retell-key';
const LEAD_ID = 'lead-race';
const SLOT = '2026-10-25T09:00:00.000Z';

function sign(rawBody: string, now = Date.now()): string {
  const digest = createHmac('sha256', API_KEY).update(rawBody + String(now)).digest('hex');
  return `v=${now},d=${digest}`;
}
const raw = JSON.stringify({
  call: { call_id: 'call_race' },
  name: 'book_consultation',
  args: {
    confirmed: true,
    starts_at: SLOT,
    confirmed_destination: 'Everest Base Camp',
    timezone: 'Asia/Kolkata',
  },
});
const input = () => ({ rawBody: raw, signature: sign(raw), apiKey: API_KEY });

const offer = (): SlotOffer => ({
  mode: 'pool',
  fallback: false,
  slots: [{ startsAt: SLOT, local: 'Sun 25 Oct, 2:30 PM' }],
});
const booked: BookingResult = { outcome: 'booked', appointmentId: 'appt-1', agentName: 'Raine' };

/**
 * An in-process stand-in with the SAME semantics as `pg_try_advisory_xact_lock`:
 * non-blocking; a second claimant for the same key while it is held gets "not locked".
 * (The real Postgres lock is proven against a live server in the PG harness.)
 */
function tryLock() {
  const held = new Set<string>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (held.has(key)) return undefined;
    held.add(key);
    try {
      return await fn();
    } finally {
      held.delete(key);
    }
  };
}

/** Shared lead state: the persisted appointment and the uncertain-booking marker. */
function leadState() {
  let appointment: { appointmentId: string; startsAt: Date | null } | null = null;
  let uncertain = false;
  return {
    findExistingAppointment: () => Promise.resolve(appointment),
    findRecentUncertainBooking: () => Promise.resolve(uncertain),
    recordUncertainBooking: () => {
      uncertain = true;
      return Promise.resolve();
    },
    persist: (id: string) => {
      appointment = { appointmentId: id, startsAt: new Date(SLOT) };
    },
  };
}

function deps(overrides: Partial<BookingFunctionDeps> = {}): BookingFunctionDeps {
  return {
    verify: () => true,
    findCallByProviderId: () => Promise.resolve({ leadId: LEAD_ID }),
    offerSlots: () => Promise.resolve(offer()),
    persistTimezone: () => Promise.resolve(),
    ...overrides,
  };
}

const payload = (r: Awaited<ReturnType<typeof processBookingFunction>>) =>
  r.status === 'ok' ? r.payload : {};

describe('BOOK-1 — concurrent book_consultation for one lead', () => {
  it('two simultaneous invocations create exactly ONE appointment', async () => {
    const state = leadState();
    const book = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 150)); // the upstream POST takes time
      state.persist('appt-1');
      return booked;
    });
    const d = deps({ ...state, book, withBookingLock: tryLock() });

    const [a, b] = await Promise.all([
      processBookingFunction(input(), d),
      processBookingFunction(input(), d),
    ]);

    expect(book).toHaveBeenCalledTimes(1);
    const results = [payload(a), payload(b)];
    expect(results.filter((p) => p['booked'] === true && p['already_booked'] !== true)).toHaveLength(1);
    expect(results.some((p) => p['booking_in_progress'] === true)).toBe(true);
  });

  it('a retry AFTER the first completed returns the existing appointment (idempotent)', async () => {
    const state = leadState();
    const book = vi.fn(() => {
      state.persist('appt-1');
      return Promise.resolve(booked);
    });
    const d = deps({ ...state, book, withBookingLock: tryLock() });

    await processBookingFunction(input(), d);
    const again = payload(await processBookingFunction(input(), d));

    expect(book).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ booked: true, already_booked: true, appointment_id: 'appt-1' });
  });
});

describe('BOOK-1 — retry after an UNCERTAIN unreconciled booking', () => {
  it('records the uncertainty and refuses to book again (the appointment may exist)', async () => {
    const state = leadState();
    const recordUncertainBooking = vi.fn(state.recordUncertainBooking);
    const book = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'uncertain', reason: 'timeout' } satisfies BookingResult)
      .mockResolvedValue(booked);
    const d = deps({ ...state, recordUncertainBooking, book, withBookingLock: tryLock() });

    const first = payload(await processBookingFunction(input(), d));
    const retry = payload(await processBookingFunction(input(), d));

    expect(first['booked']).toBe(false);
    expect(recordUncertainBooking).toHaveBeenCalledWith(LEAD_ID);
    expect(book).toHaveBeenCalledTimes(1); // never a second appointment POST
    expect(retry['booked']).not.toBe(true);
    expect(retry['booking_in_progress']).toBe(true);
  });

  it('a later-reconciled booking wins over the uncertain marker (returns it as booked)', async () => {
    const state = leadState();
    await state.recordUncertainBooking();
    state.persist('appt-reconciled'); // reconciliation later persisted the real booking
    const book = vi.fn();

    const r = payload(
      await processBookingFunction(input(), deps({ ...state, book, withBookingLock: tryLock() })),
    );

    expect(book).not.toHaveBeenCalled();
    expect(r).toMatchObject({ booked: true, already_booked: true, appointment_id: 'appt-reconciled' });
  });
});

describe('BOOK-1 — preserved behaviour', () => {
  it('a DEFINITE upstream refusal (slot conflict) leaves no marker and may be retried', async () => {
    const state = leadState();
    const recordUncertainBooking = vi.fn(state.recordUncertainBooking);
    const book = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'slot_conflict', reason: '409' } satisfies BookingResult)
      .mockImplementation(() => {
        state.persist('appt-2');
        return Promise.resolve(booked);
      });
    const d = deps({ ...state, recordUncertainBooking, book, withBookingLock: tryLock() });

    await processBookingFunction(input(), d);
    const retry = payload(await processBookingFunction(input(), d));

    expect(recordUncertainBooking).not.toHaveBeenCalled();
    expect(retry['booked']).toBe(true);
    expect(book).toHaveBeenCalledTimes(2);
  });

  it('different leads are never serialised against each other', async () => {
    const lock = tryLock();
    const book = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return booked;
    });
    const mk = (leadId: string) =>
      deps({
        findCallByProviderId: () => Promise.resolve({ leadId }),
        findExistingAppointment: () => Promise.resolve(null),
        findRecentUncertainBooking: () => Promise.resolve(false),
        recordUncertainBooking: () => Promise.resolve(),
        book,
        withBookingLock: lock,
      });

    const [a, b] = await Promise.all([
      processBookingFunction(input(), mk('lead-A')),
      processBookingFunction(input(), mk('lead-B')),
    ]);

    expect(book).toHaveBeenCalledTimes(2);
    expect(payload(a)['booked']).toBe(true);
    expect(payload(b)['booked']).toBe(true);
  });
});
