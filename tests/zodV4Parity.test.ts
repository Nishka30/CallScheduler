import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { leadColumnsSchema, leadDetailSchema } from '../src/integrations/leadApi/schemas.js';
import { retellWebhookEventSchema } from '../src/integrations/retell/webhookSchemas.js';

/**
 * Zod 3 -> 4 migration parity (GHSA-mrhx-c7xc-m3w5: zod < 4.6.6 can exhaust memory
 * validating oversized constrained collections). These pin the behaviours Zod 4
 * changed so the upgrade cannot silently tighten or loosen validation.
 */
const DB = 'postgresql://u:p@localhost:5432/db';

describe('zod version', () => {
  it('resolves a zod release that contains the GHSA-mrhx-c7xc-m3w5 fix (>= 4.6.6)', () => {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve('zod/package.json');
    const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };
    const [major, minor, patch] = version.split('.').map((part) => Number.parseInt(part, 10));
    expect(major).toBe(4);
    expect((minor ?? 0) * 1000 + (patch ?? 0)).toBeGreaterThanOrEqual(6 * 1000 + 6);
  });
});

describe('Zod 4: unknown-typed object keys stay optional (v4.4 made bare z.unknown() keys required)', () => {
  it('a lead detail WITHOUT phone / emailVerification / registeredValue still parses', () => {
    const result = leadDetailSchema.safeParse({ personKey: 'pk-1', current: { first_name: 'Test' } });
    expect(result.success).toBe(true);
  });

  it('a lead detail WITH those keys keeps them unchanged', () => {
    const phone = { phone_e164: '+15005550006', valid: true };
    const result = leadDetailSchema.safeParse({ phone, emailVerification: null, registeredValue: 0 });
    expect(result.success).toBe(true);
    expect(result.data?.phone).toEqual(phone);
    expect(result.data?.emailVerification).toBeNull();
    expect(result.data?.registeredValue).toBe(0);
  });

  it('unknown extra keys are still preserved (passthrough)', () => {
    const result = leadDetailSchema.safeParse({ source: 'web', personUuid: 'u-1' });
    expect(result.data).toMatchObject({ source: 'web', personUuid: 'u-1' });
  });
});

describe('Zod 4: two-argument z.record keeps accepting string-keyed objects', () => {
  it('lead columns accept arbitrary values under string keys', () => {
    expect(leadColumnsSchema.safeParse({ a: 1, b: 'x', c: null, d: { nested: true } }).success).toBe(true);
  });

  it('lead columns still reject a non-object', () => {
    expect(leadColumnsSchema.safeParse('not-an-object').success).toBe(false);
    expect(leadColumnsSchema.safeParse([1, 2]).success).toBe(false);
  });

  it('a Retell webhook with record-typed analysis / cost / latency still parses', () => {
    const result = retellWebhookEventSchema.safeParse({
      event: 'call_analyzed',
      call: {
        call_id: 'call_1',
        call_analysis: { custom_analysis_data: { booked: true, score: 3 } },
        call_cost: { combined_cost: 12 },
        latency: { e2e: { p50: 800 } },
      },
    });
    expect(result.success).toBe(true);
  });
});

describe('Zod 4: transformed env defaults still go through the transform (.prefault)', () => {
  it('LEAD_BLOCKED_STATUSES defaults to the parsed three-status list', () => {
    const env = parseEnv({ DATABASE_URL: DB });
    expect(env.LEAD_BLOCKED_STATUSES).toEqual(['Unsubscribe', 'Closed', 'Post Trip']);
  });

  it('CORS_ALLOWED_ORIGINS defaults to an empty list and still rejects "*"', () => {
    expect(parseEnv({ DATABASE_URL: DB }).CORS_ALLOWED_ORIGINS).toEqual([]);
    expect(() => parseEnv({ DATABASE_URL: DB, CORS_ALLOWED_ORIGINS: 'https://a.test,*' })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
  });

  it('an explicit LEAD_BLOCKED_STATUSES is split and trimmed as before', () => {
    const env = parseEnv({ DATABASE_URL: DB, LEAD_BLOCKED_STATUSES: ' Closed , Dead Lead ,, ' });
    expect(env.LEAD_BLOCKED_STATUSES).toEqual(['Closed', 'Dead Lead']);
  });

  it('boolean flags keep their defaults and accepted spellings', () => {
    const defaults = parseEnv({ DATABASE_URL: DB });
    expect(defaults.RETELL_CALLING_ENABLED).toBe(false);
    expect(defaults.LEAD_ORPHAN_REAP_ENABLED).toBe(false);
    expect(parseEnv({ DATABASE_URL: DB, LEAD_ORPHAN_REAP_ENABLED: 'yes' }).LEAD_ORPHAN_REAP_ENABLED).toBe(true);
    expect(() => parseEnv({ DATABASE_URL: DB, RETELL_CALLING_ENABLED: 'TRUE' })).toThrow(/RETELL_CALLING_ENABLED/);
  });
});
