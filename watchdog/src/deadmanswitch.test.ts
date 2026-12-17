import { describe, expect, it, vi } from 'vitest';
import { pingDeadMansSwitch } from './deadmanswitch.js';
import { logger } from './lib/logger.js';
import type { FetchImpl } from './probes/http.js';

describe('pingDeadMansSwitch', () => {
  it('does nothing (no network call) when no URL is configured', async () => {
    const fetchImpl = vi.fn() as unknown as FetchImpl;
    await pingDeadMansSwitch(undefined, { fetchImpl, timeoutMs: 500 }, logger);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('pings the configured URL', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('ok', { status: 200 }))) as unknown as FetchImpl;
    await pingDeadMansSwitch('https://dms.example/ping', { fetchImpl, timeoutMs: 500 }, logger);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('never throws when the ping fails', async () => {
    const fetchImpl = (() => Promise.reject(new Error('down'))) as unknown as FetchImpl;
    await expect(
      pingDeadMansSwitch('https://dms.example/ping', { fetchImpl, timeoutMs: 500 }, logger),
    ).resolves.toBeUndefined();
  });
});
