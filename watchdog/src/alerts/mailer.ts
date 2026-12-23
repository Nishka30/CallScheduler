import type { Logger } from '../lib/logger.js';

/** A single outbound alert email. Bodies are plain text and contain NO PII. */
export interface AlertEmail {
  to: string;
  from: string;
  subject: string;
  text: string;
}

/**
 * Pluggable email transport. The rest of the Watchdog depends only on this
 * interface, so SMTP, a transactional-email API, or a no-network log sink are all
 * interchangeable and the alert path is unit-testable with a fake.
 */
export interface Mailer {
  send(email: AlertEmail): Promise<void>;
}

/**
 * Default transport when SMTP is not configured: it LOGS the alert instead of
 * sending it. Safe for local/dev and for running without email credentials — the
 * alert is still visible, just not delivered by email.
 */
export class LogMailer implements Mailer {
  constructor(private readonly logger: Logger) {}

  send(email: AlertEmail): Promise<void> {
    this.logger.warn(
      { to: email.to, subject: email.subject },
      `ALERT (email not configured; logged only)\n${email.text}`,
    );
    return Promise.resolve();
  }
}

/**
 * Bounded SMTP timing (MON-4). nodemailer's own defaults are 2 min connect, 30 s
 * greeting and 10 min socket idle, so an unresponsive SMTP server could otherwise
 * stall a 60 s monitoring cycle for 10+ minutes while /health still reported OK.
 * `sendDeadlineMs` is a hard upper bound on one whole send (AbortSignal, nodemailer
 * >= 11): a cancelled send is reported as a failure (the dispatcher re-alerts next
 * cycle), and because cancellation does not prove the server did not accept the
 * message, a rare DUPLICATE alert is possible — never a silently lost one.
 */
export interface SmtpTimeouts {
  connectionTimeoutMs: number;
  greetingTimeoutMs: number;
  socketTimeoutMs: number;
  sendDeadlineMs: number;
}

export const DEFAULT_SMTP_TIMEOUTS: Readonly<SmtpTimeouts> = Object.freeze({
  connectionTimeoutMs: 10_000,
  greetingTimeoutMs: 10_000,
  socketTimeoutMs: 20_000,
  sendDeadlineMs: 30_000,
});

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  /** Tests only: shrink the bounds. Production always uses DEFAULT_SMTP_TIMEOUTS. */
  timeouts?: SmtpTimeouts;
}

/**
 * SMTP transport backed by nodemailer, imported lazily so the dependency is only
 * loaded when email is actually configured (keeps the common dev path dependency-
 * light, per the design's minimal-surface goal). The password is held here only and
 * never logged.
 */
export class SmtpMailer implements Mailer {
  constructor(
    private readonly cfg: SmtpConfig,
    private readonly logger: Logger,
  ) {}

  async send(email: AlertEmail): Promise<void> {
    const { createTransport } = await import('nodemailer');
    const t = this.cfg.timeouts ?? DEFAULT_SMTP_TIMEOUTS;
    const transport = createTransport({
      host: this.cfg.host,
      port: this.cfg.port,
      secure: this.cfg.secure,
      connectionTimeout: t.connectionTimeoutMs,
      greetingTimeout: t.greetingTimeoutMs,
      socketTimeout: t.socketTimeoutMs,
      ...(this.cfg.user && this.cfg.password
        ? { auth: { user: this.cfg.user, pass: this.cfg.password } }
        : {}),
    });
    try {
      await transport.sendMail({
        to: email.to,
        from: email.from,
        subject: email.subject,
        text: email.text,
        signal: AbortSignal.timeout(t.sendDeadlineMs),
      });
    } finally {
      transport.close();
    }
    // Recipient COUNT only: addresses are configuration, not log data.
    this.logger.info(
      { recipientCount: email.to.split(',').filter((a) => a.trim() !== '').length, subject: email.subject },
      'alert email sent',
    );
  }
}
