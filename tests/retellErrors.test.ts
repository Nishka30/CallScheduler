import { describe, expect, it } from 'vitest';
import {
  RetellApiError,
  describeRetellError,
  parseRetryAfterMs,
} from '../src/integrations/retell/errors.js';

const NOW = new Date('2026-12-17T12:00:00.000Z');

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds into milliseconds', () => {
    expect(parseRetryAfterMs('30', NOW)).toBe(30_000);
    expect(parseRetryAfterMs('0', NOW)).toBe(0);
  });

  it('parses an HTTP-date into the delay from now (clamped at 0)', () => {
    // 45 seconds in the future.
    expect(parseRetryAfterMs('Thu, 17 Dec 2026 12:00:45 GMT', NOW)).toBe(45_000);
    // A past date clamps to 0 (retry immediately), never negative.
    expect(parseRetryAfterMs('Thu, 17 Dec 2026 11:59:30 GMT', NOW)).toBe(0);
  });

  it('returns undefined for a missing or unparseable value', () => {
    expect(parseRetryAfterMs(null, NOW)).toBeUndefined();
    expect(parseRetryAfterMs('', NOW)).toBeUndefined();
    expect(parseRetryAfterMs('   ', NOW)).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date', NOW)).toBeUndefined();
  });

  it('treats a negative delta-seconds as 0, never negative', () => {
    expect(parseRetryAfterMs('-5', NOW)).toBe(0);
  });
});

describe('describeRetellError includes retryAfterMs when present', () => {
  it('surfaces the retry-after hint for a rate-limit error', () => {
    const err = new RetellApiError('rate_limited', 'Retell create-call returned 429', {
      status: 429,
      path: '/v2/create-phone-call',
      retryAfterMs: 30_000,
    });
    expect(err.retryAfterMs).toBe(30_000);
    expect(describeRetellError(err)).toMatchObject({ kind: 'rate_limited', retryAfterMs: 30_000 });
  });

  it('omits retryAfterMs when it was not provided', () => {
    const err = new RetellApiError('rate_limited', 'Retell create-call returned 429', {
      status: 429,
      path: '/v2/create-phone-call',
    });
    expect(err.retryAfterMs).toBeUndefined();
    expect(describeRetellError(err)).not.toHaveProperty('retryAfterMs');
  });
});
