import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  matchRetellSignature,
  verifyRetellSignature,
} from '../src/integrations/retell/webhookVerify.js';
import {
  activePreviousRetellKey,
  parseEnv,
  RETELL_PREVIOUS_KEY_MAX_WINDOW_MS,
  retellKeyRotationIssues,
  retellKeyRotationStatus,
} from '../src/config/env.js';

/**
 * Zero-downtime Retell API-key rotation (dual-key signature verification).
 *
 * Retell signs webhooks AND custom-function calls with whichever API key holds
 * the webhook badge. During a rotation the badge moves from OLD to NEW while
 * calls are live, so for a bounded window both must verify — and outside that
 * window only the primary may.
 */

vi.mock('../src/lib/prisma.js', () => ({
  prisma: { $queryRaw: vi.fn() },
  disconnectPrisma: vi.fn(),
}));
const applyWebhookCallEvent = vi.fn();
vi.mock('../src/repositories/callRecord.repository.js', () => ({
  applyWebhookCallEvent: (...args: unknown[]) => applyWebhookCallEvent(...args),
}));
vi.mock('../src/repositories/leadProcessing.repository.js', () => ({
  completeCallingLead: vi.fn().mockResolvedValue(true),
  scheduleRetryOrComplete: vi.fn().mockResolvedValue('scheduled'),
  completeReconciledCall: vi.fn().mockResolvedValue(false),
}));
vi.mock('../src/services/callNoteDelivery.service.js', () => ({
  deliverCallNote: vi.fn().mockResolvedValue('sent'),
}));
vi.mock('../src/services/guidedBoostStatus.service.js', () => ({
  enqueueQueueFinalization: vi.fn().mockResolvedValue({ enqueued: false, skipped: 'not_queue' }),
}));

const { processRetellWebhook } = await import('../src/services/retellWebhook.service.js');
const { processBookingFunction } = await import('../src/services/retellBookingFunction.service.js');

const NEW_KEY = 'retell-new-key-never-real';
const OLD_KEY = 'retell-old-key-never-real';
const ROGUE_KEY = 'retell-unknown-key';
const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const DB = 'postgresql://u:p@localhost:5432/db';

function sign(body: string, key: string, ts: number = NOW): string {
  const digest = createHmac('sha256', key).update(body + String(ts)).digest('hex');
  return `v=${ts},d=${digest}`;
}

const BODY = JSON.stringify({ event: 'call_ended', call: { call_id: 'call_rot_1' } });

beforeEach(() => {
  vi.clearAllMocks();
  applyWebhookCallEvent.mockResolvedValue({ matched: false });
});

describe('matchRetellSignature', () => {
  const keys = { primary: NEW_KEY, previous: OLD_KEY };

  it('reproduction: the single-key verifier rejects an OLD-key signature (the outage dual-key prevents)', () => {
    expect(verifyRetellSignature(BODY, NEW_KEY, sign(BODY, OLD_KEY), { now: NOW })).toBe(false);
  });

  it('accepts the primary key and reports the primary slot', () => {
    expect(matchRetellSignature(BODY, sign(BODY, NEW_KEY), keys, { now: NOW })).toBe('primary');
  });

  it('accepts the previous key and reports the previous slot', () => {
    expect(matchRetellSignature(BODY, sign(BODY, OLD_KEY), keys, { now: NOW })).toBe('previous');
  });

  it('rejects a signature from neither key', () => {
    expect(matchRetellSignature(BODY, sign(BODY, ROGUE_KEY), keys, { now: NOW })).toBeNull();
  });

  it('rejects the old key when no previous key is configured', () => {
    expect(matchRetellSignature(BODY, sign(BODY, OLD_KEY), { primary: NEW_KEY }, { now: NOW })).toBeNull();
  });

  it('keeps the replay window for BOTH slots', () => {
    const stale = NOW - 6 * 60 * 1000;
    expect(matchRetellSignature(BODY, sign(BODY, NEW_KEY, stale), keys, { now: NOW })).toBeNull();
    expect(matchRetellSignature(BODY, sign(BODY, OLD_KEY, stale), keys, { now: NOW })).toBeNull();
  });

  it('rejects a tampered body for the previous slot too', () => {
    expect(matchRetellSignature(`${BODY} `, sign(BODY, OLD_KEY), keys, { now: NOW })).toBeNull();
  });

  it('does not re-run verification when previous equals primary, or is empty', () => {
    const verify = vi.fn(() => false);
    matchRetellSignature(BODY, 'v=1,d=00', { primary: NEW_KEY, previous: NEW_KEY }, {}, verify);
    matchRetellSignature(BODY, 'v=1,d=00', { primary: NEW_KEY, previous: '' }, {}, verify);
    expect(verify).toHaveBeenCalledTimes(2); // primary only, once per call
  });
});

describe('rotation configuration (boot validation)', () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  it('accepts a valid rotation window', () => {
    const env = parseEnv(
      {
        DATABASE_URL: DB,
        RETELL_API_KEY: NEW_KEY,
        RETELL_API_KEY_PREVIOUS: OLD_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + 3 * DAY),
      },
      NOW,
    );
    expect(activePreviousRetellKey(env, NOW)).toBe(OLD_KEY);
  });

  it('is a no-op when no previous key is set (the normal state)', () => {
    const env = parseEnv({ DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY }, NOW);
    expect(activePreviousRetellKey(env, NOW)).toBeUndefined();
  });

  it('treats an empty placeholder as unset', () => {
    const env = parseEnv(
      { DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: '' },
      NOW,
    );
    expect(env.RETELL_API_KEY_PREVIOUS).toBeUndefined();
  });

  it.each([
    ['missing expiry', { RETELL_API_KEY_PREVIOUS: OLD_KEY }, /PREVIOUS_UNTIL: required/],
    [
      'expiry without an explicit offset',
      { RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: '2025-10-10T00:00:00' },
      /PREVIOUS_UNTIL: required/,
    ],
    [
      'unparseable expiry',
      { RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: 'next tuesday' },
      /PREVIOUS_UNTIL: required/,
    ],
    [
      'expiry more than 14 days ahead',
      {
        RETELL_API_KEY_PREVIOUS: OLD_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: new Date(NOW + 15 * DAY).toISOString(),
      },
      /at most 14 days/,
    ],
    [
      'previous equal to primary',
      {
        RETELL_API_KEY_PREVIOUS: NEW_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: new Date(NOW + DAY).toISOString(),
      },
      /must differ/,
    ],
  ])('refuses to boot on %s', (_label, extra, message) => {
    expect(() => parseEnv({ DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY, ...extra }, NOW)).toThrow(
      message,
    );
  });

  it('refuses a previous key without a primary key', () => {
    expect(() =>
      parseEnv(
        {
          DATABASE_URL: DB,
          RETELL_API_KEY_PREVIOUS: OLD_KEY,
          RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY),
        },
        NOW,
      ),
    ).toThrow(/without RETELL_API_KEY/);
  });

  it('never echoes key material in the boot error', () => {
    let message = '';
    try {
      parseEnv({ DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: NEW_KEY }, NOW);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/RETELL_API_KEY_PREVIOUS/);
    expect(message).not.toContain(NEW_KEY);
  });

  it('boots after the window has EXPIRED (restart must not crash) but the old key is inactive', () => {
    const env = parseEnv(
      {
        DATABASE_URL: DB,
        RETELL_API_KEY: NEW_KEY,
        RETELL_API_KEY_PREVIOUS: OLD_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW - DAY),
      },
      NOW,
    );
    expect(retellKeyRotationIssues(env, NOW)).toEqual([]);
    expect(activePreviousRetellKey(env, NOW)).toBeUndefined();
  });

  it('the old key stops verifying AT the expiry instant, without a restart', () => {
    const until = NOW + DAY;
    const env = parseEnv(
      {
        DATABASE_URL: DB,
        RETELL_API_KEY: NEW_KEY,
        RETELL_API_KEY_PREVIOUS: OLD_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: iso(until),
      },
      NOW,
    );
    expect(activePreviousRetellKey(env, until - 1)).toBe(OLD_KEY);
    expect(activePreviousRetellKey(env, until)).toBeUndefined();
  });

  it('the 14-day cap is exactly 14 days', () => {
    expect(RETELL_PREVIOUS_KEY_MAX_WINDOW_MS).toBe(14 * DAY);
    expect(() =>
      parseEnv(
        {
          DATABASE_URL: DB,
          RETELL_API_KEY: NEW_KEY,
          RETELL_API_KEY_PREVIOUS: OLD_KEY,
          RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + 14 * DAY),
        },
        NOW,
      ),
    ).not.toThrow();
  });

  it('startup status is value-free', () => {
    const env = parseEnv(
      {
        DATABASE_URL: DB,
        RETELL_API_KEY: NEW_KEY,
        RETELL_API_KEY_PREVIOUS: OLD_KEY,
        RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY),
      },
      NOW,
    );
    const status = retellKeyRotationStatus(env, NOW);
    expect(status).toEqual({
      previousKeyConfigured: true,
      previousKeyActive: true,
      previousKeyUntil: iso(NOW + DAY),
    });
    expect(JSON.stringify(status)).not.toContain(OLD_KEY);
    expect(JSON.stringify(status)).not.toContain(NEW_KEY);
  });
});

describe('processRetellWebhook — dual key', () => {
  const run = (signKey: string, previousApiKey: string | undefined) =>
    processRetellWebhook({
      rawBody: BODY,
      signature: sign(BODY, signKey),
      apiKey: NEW_KEY,
      previousApiKey,
      now: NOW,
    });

  it('accepts a NEW-key signature', async () => {
    expect((await run(NEW_KEY, OLD_KEY)).status).not.toBe('unauthorized');
  });

  it('accepts an OLD-key signature while the previous key is active', async () => {
    expect((await run(OLD_KEY, OLD_KEY)).status).not.toBe('unauthorized');
    expect(applyWebhookCallEvent).toHaveBeenCalledTimes(1);
  });

  it('rejects an OLD-key signature once the previous key is gone/expired', async () => {
    expect((await run(OLD_KEY, undefined)).status).toBe('unauthorized');
    expect(applyWebhookCallEvent).not.toHaveBeenCalled();
  });

  it('rejects an unknown key', async () => {
    expect((await run(ROGUE_KEY, OLD_KEY)).status).toBe('unauthorized');
  });

  it('a previous key alone never satisfies the "configured" check (fail closed)', async () => {
    const result = await processRetellWebhook({
      rawBody: BODY,
      signature: sign(BODY, OLD_KEY),
      apiKey: undefined,
      previousApiKey: OLD_KEY,
      now: NOW,
    });
    expect(result.status).toBe('misconfigured');
  });
});

describe('processBookingFunction — dual key', () => {
  const toolBody = JSON.stringify({ name: 'get_slots', call: { call_id: 'call_rot_1' }, args: {} });
  const run = (signKey: string, previousApiKey: string | undefined) =>
    processBookingFunction(
      { rawBody: toolBody, signature: sign(toolBody, signKey), apiKey: NEW_KEY, previousApiKey, now: NOW },
      { findCallByProviderId: () => Promise.resolve(null) },
    );

  it('authenticates an OLD-key tool call while the previous key is active', async () => {
    // Past auth it reaches the server-side call binding (unknown call here).
    expect((await run(OLD_KEY, OLD_KEY)).status).toBe('unknown_call');
  });

  it('rejects an OLD-key tool call without an active previous key', async () => {
    expect((await run(OLD_KEY, undefined)).status).toBe('unauthorized');
  });

  it('authenticates a NEW-key tool call', async () => {
    expect((await run(NEW_KEY, OLD_KEY)).status).toBe('unknown_call');
  });
});

describe('key format (boot validation): no whitespace in key material', () => {
  it.each([
    ['trailing newline on the primary', { RETELL_API_KEY: `${NEW_KEY}\n` }, /RETELL_API_KEY: must not contain whitespace/],
    ['leading space on the primary', { RETELL_API_KEY: ` ${NEW_KEY}` }, /RETELL_API_KEY: must not contain whitespace/],
    ['inner tab on the primary', { RETELL_API_KEY: 'retell-new\tkey' }, /RETELL_API_KEY: must not contain whitespace/],
    [
      'CRLF on the previous key',
      {
        RETELL_API_KEY: NEW_KEY,
        RETELL_API_KEY_PREVIOUS: `${OLD_KEY}\r\n`,
        RETELL_API_KEY_PREVIOUS_UNTIL: new Date(NOW + DAY).toISOString(),
      },
      /RETELL_API_KEY_PREVIOUS: must not contain whitespace/,
    ],
  ])('refuses to boot on %s, naming the variable but never echoing the key', (_label, extra, rule) => {
    let message = '';
    try {
      parseEnv({ DATABASE_URL: DB, ...extra }, NOW);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(rule);
    expect(message).not.toContain(NEW_KEY);
    expect(message).not.toContain(OLD_KEY);
    expect(message).not.toContain('retell-new');
  });

  it('still boots with clean keys (primary only, and primary + previous)', () => {
    expect(() => parseEnv({ DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY }, NOW)).not.toThrow();
    expect(() =>
      parseEnv(
        {
          DATABASE_URL: DB,
          RETELL_API_KEY: NEW_KEY,
          RETELL_API_KEY_PREVIOUS: OLD_KEY,
          RETELL_API_KEY_PREVIOUS_UNTIL: new Date(NOW + DAY).toISOString(),
        },
        NOW,
      ),
    ).not.toThrow();
  });

  it('a whitespace-only value still means "unset" (unchanged behaviour)', () => {
    const env = parseEnv({ DATABASE_URL: DB, RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: '   ' }, NOW);
    expect(env.RETELL_API_KEY_PREVIOUS).toBeUndefined();
  });
});
