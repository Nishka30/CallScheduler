import { describe, expect, it } from 'vitest';
import { parseQueueBatch } from '../src/integrations/guidedBoost/callerQueue.schemas.js';

/**
 * Batch ingestion (Phase 1): Guided Boost's `GET /api/caller/queue` returns up to
 * 20 open offers, oldest first. `parseQueueBatch` must retain EVERY valid offer,
 * drop only the individually malformed ones, and never throw on a partial batch.
 */

function item(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `lead-${Math.random().toString(16).slice(2, 8)}`,
    phone: '+447700900123',
    offered_at: '2026-11-16T14:21:54Z',
    call_before: '2026-11-16T14:32:00Z',
    ...over,
  };
}

describe('parseQueueBatch', () => {
  it('returns every valid offer from a multi-lead response', () => {
    const leads = parseQueueBatch({
      now: '2026-11-16T14:22:23Z',
      leads: [item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })],
    });
    expect(leads.map((l) => l.leadId)).toEqual(['a', 'b', 'c']);
  });

  it('retains all twenty offers of a full batch', () => {
    const leads = parseQueueBatch({
      leads: Array.from({ length: 20 }, (_, i) => item({ id: `lead-${i}` })),
    });
    expect(leads).toHaveLength(20);
  });

  it('drops only the malformed offer and keeps the rest (one bad item never voids the batch)', () => {
    const leads = parseQueueBatch({
      leads: [item({ id: 'good-1' }), { phone: '+447700900999' }, item({ id: 'good-2' })],
    });
    expect(leads.map((l) => l.leadId)).toEqual(['good-1', 'good-2']);
  });

  it('returns an empty array for an empty queue', () => {
    expect(parseQueueBatch({ leads: [] })).toEqual([]);
    expect(parseQueueBatch(null)).toEqual([]);
  });

  it('preserves each offer’s id, phone and deadline', () => {
    const [lead] = parseQueueBatch({
      leads: [item({ id: 'keep', phone: '+4915112345678', call_before: '2026-11-16T14:32:00Z' })],
    });
    expect(lead?.leadId).toBe('keep');
    expect(lead?.phone).toBe('+4915112345678');
    expect(lead?.callBeforeAt?.toISOString()).toBe('2026-11-16T14:32:00.000Z');
  });
});
