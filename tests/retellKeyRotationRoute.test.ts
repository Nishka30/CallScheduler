import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type * as EnvModule from '../src/config/env.js';

/**
 * Controller wiring for key rotation: both Retell routes must hand the service
 * the ACTIVE previous key (expiry-filtered from env), not the raw variable.
 */

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));

const rotation = vi.hoisted(() => ({ until: '' }));
vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    env: {
      ...actual.env,
      RETELL_API_KEY: 'new-key',
      RETELL_API_KEY_PREVIOUS: 'old-key',
      get RETELL_API_KEY_PREVIOUS_UNTIL() {
        return rotation.until;
      },
    },
  };
});

const processRetellWebhook = vi.fn().mockResolvedValue({ status: 'ignored', event: 'x' });
vi.mock('../src/services/retellWebhook.service.js', () => ({
  processRetellWebhook: (...args: unknown[]) => processRetellWebhook(...args),
}));
const processBookingFunction = vi.fn().mockResolvedValue({ status: 'unauthorized', reason: 'x' });
vi.mock('../src/services/retellBookingFunction.service.js', () => ({
  processBookingFunction: (...args: unknown[]) => processBookingFunction(...args),
}));

const { createApp } = await import('../src/app.js');
const app = createApp();

afterEach(() => {
  processRetellWebhook.mockClear();
  processBookingFunction.mockClear();
});

async function hitBoth(): Promise<Array<{ apiKey: unknown; previousApiKey: unknown }>> {
  await request(app).post('/webhooks/retell').set('Content-Type', 'application/json').send('{}');
  await request(app)
    .post('/webhooks/retell/booking')
    .set('Content-Type', 'application/json')
    .send('{}');
  return [
    processRetellWebhook.mock.calls[0]![0] as { apiKey: unknown; previousApiKey: unknown },
    processBookingFunction.mock.calls[0]![0] as { apiKey: unknown; previousApiKey: unknown },
  ];
}

describe('Retell routes — previous-key wiring', () => {
  it('passes the previous key while the window is open', async () => {
    rotation.until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    for (const arg of await hitBoth()) {
      expect(arg.apiKey).toBe('new-key');
      expect(arg.previousApiKey).toBe('old-key');
    }
  });

  it('passes NO previous key once the window has expired', async () => {
    rotation.until = new Date(Date.now() - 1000).toISOString();
    for (const arg of await hitBoth()) {
      expect(arg.apiKey).toBe('new-key');
      expect(arg.previousApiKey).toBeUndefined();
    }
  });
});
