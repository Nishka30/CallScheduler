import { spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * B6 end to end: the REAL `sendTestEmail` command, run as a child process against a
 * local fake SMTP server on 127.0.0.1. Proves that for every operational-recipient
 * format the command exits 2 WITHOUT opening any SMTP connection, that the approved
 * case delivers exactly one message to the approved mailbox only, and that the
 * command's own output never contains a recipient address. No email leaves the machine.
 */

const ENTRY = fileURLToPath(new URL('../sendTestEmail.ts', import.meta.url));
const WATCHDOG_ROOT = fileURLToPath(new URL('../..', import.meta.url));

interface Fake {
  server: Server;
  port: number;
  connections: number;
  rcpt: string[];
  sockets: Set<Socket>;
}
let fake: Fake;

beforeAll(async () => {
  const state = { connections: 0, rcpt: [] as string[], sockets: new Set<Socket>() };
  const server = createServer((socket) => {
    state.connections += 1;
    state.sockets.add(socket);
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.write('220 fake ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let i: number;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 fake\r\n');
        else if (verb === 'RCPT') {
          state.rcpt.push(line.slice(line.indexOf(':') + 1).trim());
          socket.write('250 OK\r\n');
        } else if (verb === 'MAIL' || verb === 'RSET') socket.write('250 OK\r\n');
        else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('502 no\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake = Object.assign(state, { server, port: (server.address() as AddressInfo).port });
});

afterAll(async () => {
  for (const s of fake.sockets) s.destroy();
  await new Promise<void>((resolve) => fake.server.close(() => resolve()));
});

function run(
  operational: string | undefined,
  test: string,
): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    SystemRoot: process.env['SystemRoot'],
    LOG_LEVEL: 'info',
    NODE_ENV: 'production', // plain JSON logs (no pretty transport)
    CALLSCHEDULER_HEALTH_URL: 'https://example.invalid/health',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(fake.port),
    SMTP_SECURE: 'false',
    ALERT_EMAIL_FROM: 'watchdog@sender.test',
    ALERT_TEST_EMAIL_TO: test,
    ...(operational === undefined ? {} : { ALERT_EMAIL_TO: operational }),
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY, '--send'], {
      cwd: WATCHDOG_ROOT,
      env,
    });
    let output = '';
    child.stdout.on('data', (d: Buffer) => (output += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (output += d.toString('utf8')));
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('sendTestEmail CLI — operational recipients are never contacted', () => {
  it.each([
    ['ops@example.test', 'ops@example.test'],
    ['Ops Team <ops@example.test>', 'ops@example.test'],
    ['"Doe, Jane" <jane@x.test>; OPS <Ops@Example.Test>', 'Me <ops@example.test>'],
    ['a@x.test\nops+alerts@example.test', 'ops@example.test'],
    ['Ops <ops@example.test', 'approved@test.example'], // malformed list → fail closed
  ])('ALERT_EMAIL_TO=%j, ALERT_TEST_EMAIL_TO=%j → exit 2, zero SMTP connections', async (op, test) => {
    const before = fake.connections;
    const { code, output } = await run(op, test);
    expect(code).toBe(2);
    expect(fake.connections).toBe(before);
    expect(output).toContain('alert test refused');
    expect(output).not.toMatch(/ops@example\.test|jane@x\.test|approved@test\.example/i);
  }, 30_000);

  it('approved, distinct recipient → exactly one message, to that mailbox only; address not logged', async () => {
    const beforeConnections = fake.connections;
    const beforeRcpt = fake.rcpt.length;
    const { code, output } = await run('Ops Team <ops@example.test>, b@x.test', 'Tester <Approved@Test.Example>');
    expect(code).toBe(0);
    expect(fake.connections).toBe(beforeConnections + 1);
    expect(fake.rcpt.slice(beforeRcpt)).toEqual(['<approved@test.example>']);
    expect(output).toContain('test email accepted by the SMTP server');
    expect(output).not.toMatch(/approved@test\.example|ops@example\.test|b@x\.test/i);
  }, 30_000);
});
