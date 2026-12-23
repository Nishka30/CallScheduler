import { describe, expect, it } from 'vitest';
import { probeQueue } from './queueProbe.js';
import type { FetchImpl } from './http.js';

const NOW = '2026-12-17T12:00:00Z';
const clock = (): number => Date.parse(NOW);

function jsonFetch(status: number, body: unknown): FetchImpl {
  return () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
}

function throwingFetch(err: Error): FetchImpl {
  return () => Promise.reject(err);
}

describe('probeQueue', () => {
  it('derives depth, oldest-offer age and past-deadline count (non-PII only)', async () => {
    const body = {
      now: NOW,
      leads: [
        { id: 'a', offered_at: '2026-12-17T11:00:00Z', call_before: '2026-12-17T13:00:00Z' },
        { lead_id: 'b', offered_at: '2026-12-17T10:00:00Z', call_before: '2026-12-17T11:30:00Z' },
      ],
    };
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: jsonFetch(200, body), timeoutMs: 1000 }, clock);
    expect(signal.ok).toBe(true);
    expect(signal.depth).toBe(2);
    expect(signal.oldestOfferAgeMs).toBe(2 * 3_600_000); // 2h, from the 10:00 offer
    expect(signal.pastDeadlineCount).toBe(1); // the 11:30 deadline is past 12:00
  });

  it('reports an empty queue as healthy with zeroed metrics', async () => {
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: jsonFetch(200, { now: NOW, leads: [] }), timeoutMs: 1000 }, clock);
    expect(signal).toMatchObject({ ok: true, depth: 0, oldestOfferAgeMs: 0, pastDeadlineCount: 0 });
  });

  // Phase 3 MON-3: a 200 whose body is NOT the queue contract must never read as an
  // empty, healthy queue — that would report "drained" exactly when the integration broke.
  it.each([
    ['an error object served with 200', { error: 'internal' }],
    ['an empty object', {}],
    ['leads: null', { now: NOW, leads: null }],
    ['a renamed field', { now: NOW, data: [{ offered_at: '2026-12-17T11:00:00Z' }] }],
    ['a string body', 'OK'],
  ])('a 200 with %s is a read FAILURE, not an empty queue', async (_label, body) => {
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: jsonFetch(200, body), timeoutMs: 1000 }, clock);
    expect(signal.ok).toBe(false);
    expect(signal.depth).toBeUndefined();
  });

  it('accepts a bare-array payload shape', async () => {
    const body = [{ id: 'a', offered_at: '2026-12-17T11:30:00Z', call_before: '2026-12-17T13:00:00Z' }];
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: jsonFetch(200, body), timeoutMs: 1000 }, clock);
    expect(signal.depth).toBe(1);
    expect(signal.pastDeadlineCount).toBe(0);
  });

  it('surfaces a read failure as ok:false (not an exception)', async () => {
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: jsonFetch(500, {}), timeoutMs: 1000 }, clock);
    expect(signal.ok).toBe(false);
    expect(signal.error).toContain('500');
  });

  it('surfaces a network error as ok:false', async () => {
    const signal = await probeQueue('https://gb.example', 'key', { fetchImpl: throwingFetch(new Error('boom')), timeoutMs: 1000 }, clock);
    expect(signal.ok).toBe(false);
  });

  it('sends the GB API key as X-Lead-API-Key and nothing else leaks it', async () => {
    let seenHeaders: Record<string, string> = {};
    const spy: FetchImpl = ((_url: string, init?: RequestInit) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return Promise.resolve(new Response(JSON.stringify({ now: NOW, leads: [] }), { status: 200 }));
    }) as unknown as FetchImpl;
    const signal = await probeQueue('https://gb.example', 'secret-key', { fetchImpl: spy, timeoutMs: 1000 }, clock);
    expect(seenHeaders['X-Lead-API-Key']).toBe('secret-key');
    expect(signal.ok).toBe(true);
  });
});
