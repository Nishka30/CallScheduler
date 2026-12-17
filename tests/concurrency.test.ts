import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from '../src/lib/concurrency.js';

/** A controllable deferred so a test can hold tasks open and observe overlap. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('mapWithConcurrency', () => {
  it('returns results in input order regardless of completion order', async () => {
    const out = await mapWithConcurrency([1, 2, 3, 4], 2, (n) =>
      Promise.resolve(n * 10),
    );
    expect(out).toEqual([10, 20, 30, 40]);
  });

  it('never runs more than `limit` tasks at once', async () => {
    let active = 0;
    let peak = 0;
    const gates = [deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>(), deferred<void>()];

    const run = mapWithConcurrency(gates, 2, async (g) => {
      active += 1;
      peak = Math.max(peak, active);
      await g.promise;
      active -= 1;
    });

    // Let the pool reach steady state, then release the gates one at a time.
    await Promise.resolve();
    expect(active).toBeLessThanOrEqual(2);
    for (const g of gates) {
      g.resolve();
      await Promise.resolve();
    }
    await run;
    expect(peak).toBe(2);
  });

  it('runs everything when the limit exceeds the item count', async () => {
    const out = await mapWithConcurrency(['a', 'b'], 10, (s) => Promise.resolve(s.toUpperCase()));
    expect(out).toEqual(['A', 'B']);
  });

  it('with a limit of 1 runs strictly sequentially', async () => {
    const order: number[] = [];
    await mapWithConcurrency([1, 2, 3], 1, async (n) => {
      order.push(n);
      await Promise.resolve();
      order.push(-n);
    });
    expect(order).toEqual([1, -1, 2, -2, 3, -3]);
  });

  it('handles an empty input', async () => {
    expect(await mapWithConcurrency([], 3, () => Promise.resolve(1))).toEqual([]);
  });

  it('treats a limit below 1 as 1 rather than stalling', async () => {
    const out = await mapWithConcurrency([1, 2], 0, (n) => Promise.resolve(n));
    expect(out).toEqual([1, 2]);
  });

  it('attempts every item even when one task rejects, then throws an AggregateError', async () => {
    const attempted: number[] = [];
    const run = mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      attempted.push(n);
      await Promise.resolve();
      if (n === 2) throw new Error('boom');
      return n * 10;
    });
    await expect(run).rejects.toBeInstanceOf(AggregateError);
    // The one failing task must NOT strand the rest of the batch: all four ran.
    expect(attempted.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  it('aggregates every failure when several tasks reject', async () => {
    const run = mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      await Promise.resolve();
      if (n % 2 === 0) throw new Error(`fail-${String(n)}`);
      return n;
    });
    await run.then(
      () => {
        throw new Error('expected rejection');
      },
      (err: unknown) => {
        expect(err).toBeInstanceOf(AggregateError);
        expect((err as AggregateError).errors).toHaveLength(2);
      },
    );
  });
});
