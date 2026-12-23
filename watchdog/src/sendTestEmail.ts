import { loadEnv } from './config/env.js';
import { SmtpMailer, type SmtpConfig } from './alerts/mailer.js';
import { planTestEmail } from './alerts/testEmail.js';
import { maskAddress, redactAddresses } from './alerts/recipients.js';
import { logger } from './lib/logger.js';

/**
 * `npm run alert:test [-- --send]` — one-shot alert-channel test (MON-1).
 *
 * Sends at most ONE email, only to the explicitly approved `ALERT_TEST_EMAIL_TO`,
 * through the same bounded `SmtpMailer` the monitor uses. Without `--send` it is a
 * dry run (prints the plan, no network). Never sends to `ALERT_EMAIL_TO`. Exit
 * codes: 0 sent / dry-run ok, 2 refused by a safety rule, 1 send failed.
 */
async function main(): Promise<number> {
  const env = loadEnv();
  const plan = planTestEmail(env, process.argv.slice(2), new Date());
  if (!plan.ok) {
    logger.error({ reason: plan.reason }, 'alert test refused');
    return 2;
  }
  if (!plan.send) {
    // Masked: confirms which approved mailbox is configured without logging it.
    logger.info(
      { to: maskAddress(plan.email.to), subject: plan.email.subject },
      'DRY RUN: would send one test email (re-run with --send to send it)',
    );
    return 0;
  }
  const host = env.SMTP_HOST;
  if (!host) return 2; // unreachable: planTestEmail already required it
  const cfg: SmtpConfig = {
    host,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    ...(env.SMTP_USER ? { user: env.SMTP_USER } : {}),
    ...(env.SMTP_PASSWORD ? { password: env.SMTP_PASSWORD } : {}),
  };
  const started = Date.now();
  try {
    await new SmtpMailer(cfg, logger).send(plan.email);
    logger.info({ ms: Date.now() - started }, 'test email accepted by the SMTP server');
    return 0;
  } catch (error) {
    logger.error(
      {
        ms: Date.now() - started,
        code: (error as { code?: unknown }).code,
        // SMTP errors often quote the recipient ("550 <a@b>: rejected"); mask it.
        err: error instanceof Error ? redactAddresses(error.message) : 'unknown error',
      },
      'test email FAILED',
    );
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  () => process.exit(1),
);
