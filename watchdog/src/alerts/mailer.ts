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

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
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
    const transport = createTransport({
      host: this.cfg.host,
      port: this.cfg.port,
      secure: this.cfg.secure,
      ...(this.cfg.user && this.cfg.password
        ? { auth: { user: this.cfg.user, pass: this.cfg.password } }
        : {}),
    });
    await transport.sendMail({
      to: email.to,
      from: email.from,
      subject: email.subject,
      text: email.text,
    });
    this.logger.info({ to: email.to, subject: email.subject }, 'alert email sent');
  }
}
