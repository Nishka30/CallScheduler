import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';

/**
 * PERF-4: the access log's completion line carries `dbQueries`/`dbMs` next to
 * pino-http's `responseTime`, through the REAL app wiring (createApp), and never
 * carries SQL, params or bodies.
 */

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../src/lib/logger.js', async () => {
  const { pino } = await import('pino');
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString('utf8'));
      done();
    },
  });
  return { logger: pino({ level: 'info' }, sink) };
});

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

// Stand-in for a DB-backed handler: two timed "queries" of ~30 ms each.
vi.mock('../src/services/retellWebhook.service.js', async () => {
  const { timeDbQuery } = await import('../src/lib/dbTiming.js');
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    processRetellWebhook: async () => {
      await timeDbQuery(() => sleep(30));
      await timeDbQuery(() => sleep(30));
      return { status: 'ignored', event: 'x' };
    },
  };
});

const { createApp } = await import('../src/app.js');

function completionLine(): Record<string, unknown> {
  const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const done = parsed.filter((l) => l['msg'] === 'request completed');
  expect(done).toHaveLength(1);
  return done[0]!;
}

describe('access log — per-request DB timing (createApp wiring)', () => {
  it('logs dbQueries and dbMs alongside responseTime', async () => {
    lines.length = 0;
    await request(createApp())
      .post('/webhooks/retell')
      .set('Content-Type', 'application/json')
      .send('{"secret":"must-not-be-logged"}')
      .expect(200);

    const line = completionLine();
    expect(line['dbQueries']).toBe(2);
    expect(line['dbMs']).toBeGreaterThanOrEqual(55);
    expect(line['responseTime']).toBeGreaterThanOrEqual(line['dbMs'] as number);
    const text = JSON.stringify(line);
    expect(text).not.toContain('must-not-be-logged');
  });

  it('logs dbQueries: 0 for a request that made no DB call', async () => {
    lines.length = 0;
    await request(createApp()).get('/definitely-not-a-route');
    const line = completionLine();
    expect(line['dbQueries']).toBe(0);
    expect(line['dbMs']).toBe(0);
  });
});
