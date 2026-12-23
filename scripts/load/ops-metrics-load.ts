/**
 * Ops/historical-metrics query cost vs data volume (Phase 3 Stage D). LOCAL ONLY.
 *
 *   npx tsx scripts/load/ops-metrics-load.ts           # tiers 10k,100k,500k leads
 *   TIERS=10000 npx tsx scripts/load/ops-metrics-load.ts
 *
 * Throwaway PostgreSQL 17 (embedded-postgres, OS temp dir) + the REAL migration
 * sequence (`prisma migrate deploy`), seeded with synthetic NON-PII rows spread over two
 * years (≈3 call records and ≈6 lifecycle events per lead). Times the real
 * `buildHistoricalMetrics()` (polled by the Watchdog every 60s) and
 * `buildQueueHealthSnapshot()`, and captures EXPLAIN plans of the scans they run.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import EmbeddedPostgres from 'embedded-postgres';

const TIERS = (process.env['TIERS'] ?? '10000,100000,500000').split(',').map(Number);
const RUNS = Number(process.env['RUNS'] ?? 7);

const dataDir = mkdtempSync(join(tmpdir(), 'cs-opsload-'));
const port = 51_000 + Math.floor(Math.random() * 3_000);
const pgServer = new EmbeddedPostgres({
  databaseDir: join(dataDir, 'data'),
  user: 'postgres',
  password: 'local-load-only',
  port,
  persistent: false,
  onLog: () => {},
  onError: () => {},
});
await pgServer.initialise();
await pgServer.start();
await pgServer.createDatabase('cs_load');
const url = `postgresql://postgres:local-load-only@127.0.0.1:${String(port)}/cs_load?schema=public`;
Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: 'production', LOG_LEVEL: 'silent' });
execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
  env: { ...process.env },
  stdio: 'pipe',
});

const { prisma } = await import('../../src/lib/prisma.js');
const { buildHistoricalMetrics } = await import('../../src/services/historicalMetrics.service.js');
const { buildQueueHealthSnapshot } = await import('../../src/services/queueObservability.service.js');

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};

async function seedTo(leads: number, from: number): Promise<void> {
  // lead_processing: statuses/sources/report states spread realistically; 2-year window.
  await prisma.$executeRawUnsafe(`
    INSERT INTO lead_processing (id, "leadId", status, source, "attemptCount", version,
                                 "statusReportStatus", "createdAt", "updatedAt")
    SELECT gen_random_uuid(), 'lead-' || g,
           (ARRAY['COMPLETED','COMPLETED','COMPLETED','SKIPPED','FAILED','NEEDS_REVIEW','ELIGIBLE','RETRY_PENDING'])[1 + g % 8]::"ProcessingStatus",
           (CASE WHEN g % 3 = 0 THEN 'POLL' ELSE 'QUEUE' END)::"LeadSource",
           g % 4, 0,
           (ARRAY['sent','sent','sent','pending','failed',NULL])[1 + g % 6],
           now() - ((g % 730) || ' days')::interval,
           now() - ((g % 730) || ' days')::interval
      FROM generate_series(${String(from)}, ${String(leads - 1)}) AS g`);
  // call_records: ≈3 attempts per lead, terminal statuses/outcomes, with durations.
  await prisma.$executeRawUnsafe(`
    INSERT INTO call_records (id, "leadId", status, outcome, "startedAt", "endedAt",
                              "createdAt", "updatedAt")
    SELECT gen_random_uuid(), 'lead-' || g,
           (ARRAY['COMPLETED','NO_ANSWER','BUSY','FAILED','COMPLETED','CANCELED'])[1 + (g + a) % 6]::"CallStatus",
           (ARRAY['INTERESTED','NOT_INTERESTED','APPOINTMENT_BOOKED','NOT_REACHED','VOICEMAIL',NULL])[1 + (g * a) % 6]::"CallOutcome",
           now() - ((g % 730) || ' days')::interval,
           now() - ((g % 730) || ' days')::interval + ((60 + g % 240) || ' seconds')::interval,
           now() - ((g % 730) || ' days')::interval + (a || ' hours')::interval,
           now() - ((g % 730) || ' days')::interval + (a || ' hours')::interval
      FROM generate_series(${String(from)}, ${String(leads - 1)}) AS g, generate_series(1, 3) AS a`);
  // lead_lifecycle_events: ≈6 per lead.
  await prisma.$executeRawUnsafe(`
    INSERT INTO lead_lifecycle_events (id, "leadId", event, status, "createdAt")
    SELECT gen_random_uuid(), 'lead-' || g,
           (ARRAY['lead_received','crm_gate_checked','call_initiated','call_ended','crm_note_sent','status_reported'])[e],
           'passed',
           now() - ((g % 730) || ' days')::interval + (e || ' minutes')::interval
      FROM generate_series(${String(from)}, ${String(leads - 1)}) AS g, generate_series(1, 6) AS e`);
  await prisma.$executeRawUnsafe('ANALYZE');
}

async function time(fn: () => Promise<unknown>): Promise<{ p50: number; p95: number; max: number }> {
  await fn(); // warm-up (plan cache, buffers)
  const xs: number[] = [];
  for (let i = 0; i < RUNS; i += 1) {
    const t0 = performance.now();
    await fn();
    xs.push(performance.now() - t0);
  }
  return { p50: Math.round(pct(xs, 50)), p95: Math.round(pct(xs, 95)), max: Math.round(Math.max(...xs)) };
}

const results: unknown[] = [];
let seeded = 0;
for (const tier of TIERS) {
  const t0 = performance.now();
  await seedTo(tier, seeded);
  seeded = tier;
  const seedSec = ((performance.now() - t0) / 1000).toFixed(1);
  const counts = await prisma.$queryRaw<Array<{ calls: number; events: number }>>`
    SELECT (SELECT count(*)::int FROM call_records) AS calls,
           (SELECT count(*)::int FROM lead_lifecycle_events) AS events`;
  const historical = await time(() => buildHistoricalMetrics());
  const queue = await time(() => buildQueueHealthSnapshot(30 * 60_000, 15 * 60_000));
  const r = { leads: tier, ...counts[0], seedSec: Number(seedSec), historicalMs: historical, queueSnapshotMs: queue };
  results.push(r);
  process.stdout.write(
    `leads=${String(tier)} calls=${String(counts[0]!.calls)} events=${String(counts[0]!.events)} ` +
      `historical p50=${String(historical.p50)}ms p95=${String(historical.p95)}ms | ` +
      `queueSnapshot p50=${String(queue.p50)}ms p95=${String(queue.p95)}ms\n`,
  );
}

// Plans of the largest scans, at the final tier.
const plans = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
  `EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FILTER (WHERE "createdAt" >= now() - interval '1 day')::int,
                                      count(*)::int FROM call_records`,
);
const out = process.env['LOAD_OUT'];
if (out) {
  writeFileSync(out, JSON.stringify({ results, samplePlan: plans.map((p) => p['QUERY PLAN']) }, null, 2));
}

await prisma.$disconnect();
await pgServer.stop();
rmSync(dataDir, { recursive: true, force: true });
