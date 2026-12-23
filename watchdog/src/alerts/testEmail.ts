import type { AlertEmail } from './mailer.js';
import { mailboxKey, parseRecipients } from './recipients.js';

/**
 * Alert-channel TEST email planning (MON-1). Pure: decides whether ONE clearly
 * labelled test email may be sent, and to whom, without touching the network.
 *
 * Safety rules (each refusal names the rule — never a credential or an address):
 *   - the recipient is ONLY `ALERT_TEST_EMAIL_TO` — the explicitly approved test
 *     address — never `ALERT_EMAIL_TO` (operational recipients);
 *   - `ALERT_TEST_EMAIL_TO` must resolve to exactly one address (bare or
 *     `Name <address>`); the email goes to that bare address only;
 *   - it must NOT be the same mailbox as ANY `ALERT_EMAIL_TO` entry, compared after
 *     extracting addresses from any format (`Name <a@b>`, quoted names with commas,
 *     `;`/`,`/newline lists, `mailto:`), case-insensitively and ignoring `+tags`;
 *   - FAIL CLOSED: if any `ALERT_EMAIL_TO` entry cannot be read as exactly one
 *     address, distinctness cannot be proven, so nothing is sent;
 *   - SMTP must be configured (host + from);
 *   - without `--send` it is a dry run: nothing is sent.
 */

export interface TestEmailEnv {
  SMTP_HOST?: string | undefined;
  SMTP_PORT: number;
  ALERT_EMAIL_FROM?: string | undefined;
  ALERT_EMAIL_TO?: string | undefined;
  ALERT_TEST_EMAIL_TO?: string | undefined;
}

export type TestEmailPlan =
  | { ok: false; reason: string }
  | { ok: true; send: boolean; email: AlertEmail };

export function planTestEmail(env: TestEmailEnv, argv: readonly string[], now: Date): TestEmailPlan {
  if (!env.ALERT_TEST_EMAIL_TO?.trim()) {
    return { ok: false, reason: 'ALERT_TEST_EMAIL_TO is not set (the approved test recipient)' };
  }
  const test = parseRecipients(env.ALERT_TEST_EMAIL_TO);
  const to = test.addresses[0];
  if (to === undefined || test.addresses.length !== 1 || test.malformed > 0) {
    return { ok: false, reason: 'ALERT_TEST_EMAIL_TO must be exactly one email address' };
  }
  const operational = parseRecipients(env.ALERT_EMAIL_TO);
  if (operational.malformed > 0) {
    return {
      ok: false,
      reason:
        'ALERT_EMAIL_TO contains an entry that is not a readable email address; cannot prove the test recipient is not operational, refusing',
    };
  }
  const testKey = mailboxKey(to);
  if (operational.addresses.some((address) => mailboxKey(address) === testKey)) {
    return {
      ok: false,
      reason: 'ALERT_TEST_EMAIL_TO is also an operational recipient (ALERT_EMAIL_TO); refusing',
    };
  }
  if (!env.SMTP_HOST || !env.ALERT_EMAIL_FROM) {
    return { ok: false, reason: 'SMTP is not configured (SMTP_HOST and ALERT_EMAIL_FROM required)' };
  }

  const stamp = now.toISOString();
  return {
    ok: true,
    send: argv.includes('--send'),
    email: {
      to,
      from: env.ALERT_EMAIL_FROM,
      subject: `[TEST] Calling Ops Watchdog alert-channel test ${stamp} — no action required`,
      text: [
        'This is a TEST of the Calling Operations Watchdog alert email channel.',
        'No incident is open and no action is required.',
        '',
        `Sent: ${stamp}`,
        `SMTP: ${env.SMTP_HOST}:${env.SMTP_PORT}`,
        '',
        'If you received this, alert delivery from the Watchdog works end to end.',
        'Record the receipt time in checklist-alert-channel.md.',
      ].join('\n'),
    },
  };
}
