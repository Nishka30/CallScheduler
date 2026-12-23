import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { SmtpMailer, type SmtpTimeouts } from './mailer.js';

/**
 * REAL nodemailer (v11) against an in-process fake SMTP server on 127.0.0.1 —
 * proves the upgraded library still delivers with our options and that every
 * bound actually fires. No email leaves the machine.
 */

type Mode = 'ok' | 'silent' | 'stall-after-data';

interface FakeSmtp {
  port: number;
  received: string[];
  server: Server;
  sockets: Set<Socket>;
}

const servers: FakeSmtp[] = [];

function startFakeSmtp(mode: Mode): Promise<FakeSmtp> {
  const received: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    if (mode === 'silent') return; // accept TCP, never send the 220 greeting
    socket.write('220 fake.smtp ESMTP\r\n');
    let inData = false;
    let data = '';
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(data);
            data = '';
            if (mode === 'stall-after-data') return; // never acknowledge the message
            socket.write('250 2.0.0 queued\r\n');
          } else {
            data += `${line}\n`;
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 fake.smtp\r\n');
        else if (verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET') socket.write('250 OK\r\n');
        else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('502 not implemented\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const fake = { port: (server.address() as AddressInfo).port, received, server, sockets };
      servers.push(fake);
      resolve(fake);
    });
  });
}

afterEach(async () => {
  for (const fake of servers.splice(0)) {
    for (const socket of fake.sockets) socket.destroy();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  }
});

const FAST: SmtpTimeouts = {
  connectionTimeoutMs: 500,
  greetingTimeoutMs: 300,
  socketTimeoutMs: 2_000,
  sendDeadlineMs: 800,
};

function mailer(port: number, timeouts: SmtpTimeouts = FAST): SmtpMailer {
  return new SmtpMailer(
    { host: '127.0.0.1', port, secure: false, timeouts },
    pino({ level: 'silent' }),
  );
}

const EMAIL = {
  to: 'approved-test@example.test',
  from: 'watchdog@example.test',
  subject: '[TEST] channel check',
  text: 'hello',
};

describe('SmtpMailer with REAL nodemailer v11 (local fake SMTP)', () => {
  it('delivers a message end to end', async () => {
    const fake = await startFakeSmtp('ok');
    await mailer(fake.port).send(EMAIL);
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0]).toContain('Subject: [TEST] channel check');
    expect(fake.received[0]).toContain('To: approved-test@example.test');
  });

  it('fails fast when the server never greets (greetingTimeout fires)', async () => {
    const fake = await startFakeSmtp('silent');
    const started = Date.now();
    await expect(mailer(fake.port).send(EMAIL)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('aborts at the overall send deadline when the server stalls mid-send', async () => {
    const fake = await startFakeSmtp('stall-after-data');
    const started = Date.now();
    await expect(
      mailer(fake.port, { ...FAST, socketTimeoutMs: 60_000, sendDeadlineMs: 600 }).send(EMAIL),
    ).rejects.toThrow();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('fails fast when nothing listens on the port', async () => {
    const fake = await startFakeSmtp('ok');
    const port = fake.port;
    for (const f of servers.splice(0)) await new Promise<void>((r) => f.server.close(() => r()));
    const started = Date.now();
    await expect(mailer(port).send(EMAIL)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
