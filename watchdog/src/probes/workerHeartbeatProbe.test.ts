import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { probeWorkerHeartbeat } from './workerHeartbeatProbe.js';
import type { FetchImpl } from './http.js';

/**
 * Cross-service CONTRACT (Phase 3 MON-2): the Watchdog's heartbeat probe must parse
 * exactly what CallScheduler's GET /health/worker serves. The shared fixture lives in
 * CallScheduler/contracts/ and CallScheduler's own tests assert its real output matches
 * it — so a change on either side fails CI instead of silently blinding the monitor.
 */
const contract = JSON.parse(
  readFileSync(new URL('../../../contracts/health-worker.v1.json', import.meta.url), 'utf8'),
) as Record<'running' | 'stopped' | 'disabled', Record<string, unknown>>;

const NOW = Date.parse('2026-12-23T10:06:01.000Z');
const serve = (status: number, body: unknown): FetchImpl =>
  () => Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('probeWorkerHeartbeat ⇄ CallScheduler /health/worker contract', () => {
  it('parses the production (caller-queue) running status and measures staleness', async () => {
    const s = await probeWorkerHeartbeat(
      'https://cs.example/health/worker',
      { fetchImpl: serve(200, contract.running), timeoutMs: 1000 },
      () => NOW,
    );
    expect(s).toMatchObject({ ok: true, enabled: true, running: true });
    expect(s.staleMs).toBe(60_000); // 10:05:01 → 10:06:01
  });

  it('parses a STOPPED caller-queue worker served with 503 (so the existing check can page)', async () => {
    const s = await probeWorkerHeartbeat(
      'https://cs.example/health/worker',
      { fetchImpl: serve(503, contract.stopped), timeoutMs: 1000 },
      () => NOW,
    );
    expect(s).toMatchObject({ ok: true, enabled: true, running: false });
  });

  it('parses the all-disabled status as intentionally disabled', async () => {
    const s = await probeWorkerHeartbeat(
      'https://cs.example/health/worker',
      { fetchImpl: serve(200, contract.disabled), timeoutMs: 1000 },
      () => NOW,
    );
    expect(s).toMatchObject({ ok: true, enabled: false, running: false });
  });

  it('a body that breaks the contract is a read failure, never a healthy worker', async () => {
    const s = await probeWorkerHeartbeat(
      'https://cs.example/health/worker',
      { fetchImpl: serve(200, { enabled: 'yes', lastPollFinishedAt: 'not-a-date' }), timeoutMs: 1000 },
      () => NOW,
    );
    expect(s.ok).toBe(false);
  });
});
