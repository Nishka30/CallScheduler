import { describe, expect, it } from 'vitest';
import { planTestEmail, type TestEmailEnv } from './testEmail.js';

const NOW = new Date('2026-12-23T10:00:00Z');
const base: TestEmailEnv = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: 587,
  ALERT_EMAIL_FROM: 'watchdog@example.test',
  ALERT_EMAIL_TO: 'oncall@example.test, ops@example.test',
  ALERT_TEST_EMAIL_TO: 'approved-test@example.test',
};

describe('planTestEmail — approved-recipient-only channel test', () => {
  it('is a DRY RUN unless --send is given', () => {
    const plan = planTestEmail(base, [], NOW);
    expect(plan).toMatchObject({ ok: true, send: false });
  });

  it('sends ONLY to ALERT_TEST_EMAIL_TO with a clearly labelled test subject', () => {
    const plan = planTestEmail(base, ['--send'], NOW);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.send).toBe(true);
    expect(plan.email.to).toBe('approved-test@example.test');
    expect(plan.email.to).not.toContain('oncall');
    expect(plan.email.subject).toMatch(/^\[TEST\] .*no action required$/);
    expect(plan.email.text).toContain('TEST');
  });

  it('refuses when no approved test recipient is configured', () => {
    const plan = planTestEmail({ ...base, ALERT_TEST_EMAIL_TO: undefined }, ['--send'], NOW);
    expect(plan).toEqual({ ok: false, reason: expect.stringMatching(/ALERT_TEST_EMAIL_TO is not set/) as unknown });
  });

  it.each(['a@x.test,b@x.test', 'a@x.test; b@x.test', 'not-an-address', 'Name <a@x.test'])(
    'refuses anything but exactly one readable address: %s',
    (value) => {
      expect(planTestEmail({ ...base, ALERT_TEST_EMAIL_TO: value }, ['--send'], NOW).ok).toBe(false);
    },
  );

  it('refuses when the test recipient is also an operational recipient (case-insensitive)', () => {
    const plan = planTestEmail({ ...base, ALERT_TEST_EMAIL_TO: 'OPS@example.test' }, ['--send'], NOW);
    expect(plan).toEqual({ ok: false, reason: expect.stringMatching(/operational recipient/) as unknown });
  });

  it('refuses when SMTP is not configured', () => {
    expect(planTestEmail({ ...base, SMTP_HOST: undefined }, ['--send'], NOW).ok).toBe(false);
    expect(planTestEmail({ ...base, ALERT_EMAIL_FROM: undefined }, ['--send'], NOW).ok).toBe(false);
  });
});
