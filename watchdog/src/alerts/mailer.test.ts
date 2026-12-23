import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';

const sendMail = vi.fn().mockResolvedValue({ messageId: 'm1' });
const close = vi.fn();
const createTransport = vi.fn(() => ({ sendMail, close }));
vi.mock('nodemailer', () => ({ createTransport }));

const { SmtpMailer } = await import('./mailer.js');

/**
 * Phase 3 MON-4 — an alert send can never hang the monitoring loop for long.
 * nodemailer's defaults are connectionTimeout 2 min, greetingTimeout 30 s and
 * socketTimeout 10 min, so an unresponsive SMTP server could stall a 60 s monitoring
 * cycle for 10+ minutes (while /health still reported OK).
 */
describe('SmtpMailer — bounded SMTP timeouts (MON-4)', () => {
  it('creates the transport with explicit, short connection/greeting/socket timeouts', async () => {
    const mailer = new SmtpMailer(
      { host: 'smtp.example', port: 587, secure: false },
      pino({ level: 'silent' }),
    );

    await mailer.send({ to: 'ops@example', from: 'wd@example', subject: 's', text: 't' });

    const opts = (createTransport.mock.calls[0] as unknown[])[0] as Record<string, number>;
    expect(opts['connectionTimeout']).toBeLessThanOrEqual(15_000);
    expect(opts['greetingTimeout']).toBeLessThanOrEqual(15_000);
    expect(opts['socketTimeout']).toBeLessThanOrEqual(30_000);
    expect(sendMail).toHaveBeenCalledTimes(1);
    // Hard overall deadline for the whole send (nodemailer >= 11 AbortSignal).
    const mail = (sendMail.mock.calls[0] as unknown[])[0] as { signal?: unknown };
    expect(mail.signal).toBeInstanceOf(AbortSignal);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the transport even when the send fails', async () => {
    sendMail.mockRejectedValueOnce(new Error('boom'));
    close.mockClear();
    const mailer = new SmtpMailer(
      { host: 'smtp.example', port: 587, secure: false },
      pino({ level: 'silent' }),
    );
    await expect(
      mailer.send({ to: 'ops@example', from: 'wd@example', subject: 's', text: 't' }),
    ).rejects.toThrow('boom');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
