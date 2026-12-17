import { pino } from 'pino';

/**
 * Process logger. Secrets (the GB API key, SMTP password) are NEVER passed to it;
 * the HTTP/SMTP clients attach credentials to the request/transport only. Pretty
 * output in a TTY for local dev, structured JSON otherwise.
 */
const level = process.env['LOG_LEVEL'] ?? 'info';

export const logger = pino(
  process.stdout.isTTY
    ? {
        level,
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
        },
      }
    : { level },
);

export type Logger = typeof logger;
