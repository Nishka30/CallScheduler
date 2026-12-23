import { afterAll, describe, expect, it } from 'vitest';

/**
 * PERF-4 instrumentation through the REAL Prisma client on a REAL PostgreSQL:
 * every operation (model, raw, and inside an interactive transaction) is counted
 * and timed for the request that issued it, and concurrent requests never bleed
 * into each other's totals.
 */

const { prisma } = await import('../../src/lib/prisma.js');
const { withDbTiming } = await import('../../src/lib/dbTiming.js');

afterAll(async () => {
  await prisma.$disconnect();
});

const fresh = () => ({ queries: 0, ms: 0 });

describe('DB timing via the Prisma extension (real PostgreSQL)', () => {
  it('counts model, raw and interactive-transaction operations', async () => {
    const t = fresh();
    await withDbTiming(t, async () => {
      await prisma.callRecord.count();
      await prisma.$queryRaw`SELECT 1`;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 2`;
        await tx.callRecord.count();
      });
    });
    // 2 top-level + 2 inside the transaction (+1 for the $transaction itself if
    // Prisma surfaces it as an operation) — never fewer than the 4 we issued.
    expect(t.queries).toBeGreaterThanOrEqual(4);
    expect(t.queries).toBeLessThanOrEqual(5);
    expect(t.ms).toBeGreaterThan(0);
  });

  it('keeps concurrent requests separate and measures real DB time', async () => {
    const slow = fresh();
    const fast = fresh();
    await Promise.all([
      withDbTiming(slow, async () => {
        await prisma.$queryRaw`SELECT pg_sleep(0.2)::text`;
        await prisma.$queryRaw`SELECT 1`;
      }),
      withDbTiming(fast, async () => {
        await prisma.$queryRaw`SELECT 1`;
      }),
    ]);
    expect(slow.queries).toBe(2);
    expect(fast.queries).toBe(1);
    expect(slow.ms).toBeGreaterThanOrEqual(190);
    expect(fast.ms).toBeLessThan(slow.ms);
  });

  it('does not count work outside a request', async () => {
    const t = fresh();
    await prisma.$queryRaw`SELECT 1`; // no store: ignored, still works
    await withDbTiming(t, () => Promise.resolve());
    expect(t.queries).toBe(0);
  });
});
