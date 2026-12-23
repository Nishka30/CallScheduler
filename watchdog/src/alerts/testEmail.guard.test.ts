import { describe, expect, it } from 'vitest';
import { planTestEmail, type TestEmailEnv } from './testEmail.js';

/**
 * B6 regression: the alert-channel test must NEVER target an operational recipient,
 * whatever format ALERT_EMAIL_TO / ALERT_TEST_EMAIL_TO use, and must fail closed when
 * ALERT_EMAIL_TO cannot be read with certainty.
 */

const NOW = new Date('2026-12-23T10:00:00Z');
const base: Omit<TestEmailEnv, 'ALERT_EMAIL_TO' | 'ALERT_TEST_EMAIL_TO'> = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: 587,
  ALERT_EMAIL_FROM: 'watchdog@example.test',
};
const plan = (operational: string | undefined, test: string) =>
  planTestEmail({ ...base, ALERT_EMAIL_TO: operational, ALERT_TEST_EMAIL_TO: test }, ['--send'], NOW);

describe('planTestEmail — refuses any operational recipient, regardless of formatting', () => {
  const OPERATIONAL_FORMS = [
    'ops@example.test',
    'OPS@EXAMPLE.TEST',
    '  ops@example.test  ',
    'Ops Team <ops@example.test>',
    '"Ops Team" <ops@example.test>',
    '"Doe, Jane" <jane@x.test>, Ops <ops@example.test>',
    'a@x.test; ops@example.test',
    'a@x.test\nops@example.test',
    'mailto:ops@example.test',
    'Ops <Ops@Example.Test>',
    'ops+alerts@example.test',
    'ops@example.test.',
  ];
  const TEST_FORMS = [
    'ops@example.test',
    'OPS@example.test',
    ' ops@example.test ',
    'Me <ops@example.test>',
    'ops+test@example.test',
    'mailto:ops@example.test',
  ];

  for (const operational of OPERATIONAL_FORMS) {
    for (const test of TEST_FORMS) {
      it(`refuses ALERT_EMAIL_TO=${JSON.stringify(operational)} vs ALERT_TEST_EMAIL_TO=${JSON.stringify(test)}`, () => {
        const result = plan(operational, test);
        expect(result.ok).toBe(false);
      });
    }
  }
});

describe('planTestEmail — fails closed on unreadable operational lists', () => {
  it.each([
    'Ops Team',
    'Ops <ops@example.test',
    '"Unclosed <a@x.test>, b@x.test',
    'a@x.test, garbage',
    '<a@x.test> <b@x.test>',
  ])('refuses when ALERT_EMAIL_TO=%j has a malformed entry', (operational) => {
    const result = plan(operational, 'approved@test.example');
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/not a readable email address/) as unknown });
  });
});

describe('planTestEmail — approved recipient handling', () => {
  it('accepts Name <address> for the test recipient and sends to the bare address only', () => {
    const result = plan('Ops <ops@example.test>, b@x.test', 'Approved Tester <Approved@Test.Example>');
    if (!result.ok) throw new Error(result.reason);
    expect(result.email.to).toBe('approved@test.example');
  });

  it.each(['a@x.test, b@x.test', 'a@x.test; b@x.test', 'a@x.test\nb@x.test', 'Me', 'Me <a@x.test'])(
    'refuses a test recipient that is not exactly one readable address: %j',
    (test) => {
      expect(plan(undefined, test)).toEqual({
        ok: false,
        reason: expect.stringMatching(/exactly one email address/) as unknown,
      });
    },
  );

  it('never puts an address into a refusal reason', () => {
    for (const result of [
      plan('ops@example.test', 'ops@example.test'),
      plan('Ops <ops@example.test', 'x@y.test'),
      plan(undefined, 'a@x.test, b@x.test'),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).not.toMatch(/@/);
    }
  });
});
