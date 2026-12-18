import {
  loadEnv,
  queueCheckEnabled,
  smtpConfigured,
  dashboardEnabled,
  opsMetricsEnabled,
  type Env,
} from './config/env.js';
import { Watchdog } from './loop.js';
import { startHealthServer } from './server.js';
import { LogMailer, SmtpMailer, type Mailer, type SmtpConfig } from './alerts/mailer.js';
import { logger } from './lib/logger.js';

/** Builds the SMTP mailer when fully configured, else the no-network LogMailer. */
function buildMailer(env: Env): Mailer {
  const host = env.SMTP_HOST;
  if (smtpConfigured(env) && host) {
    const cfg: SmtpConfig = {
      host,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ...(env.SMTP_USER ? { user: env.SMTP_USER } : {}),
      ...(env.SMTP_PASSWORD ? { password: env.SMTP_PASSWORD } : {}),
    };
    return new SmtpMailer(cfg, logger);
  }
  logger.warn('SMTP/email not fully configured; alerts will be LOGGED, not emailed');
  return new LogMailer(logger);
}

function main(): void {
  const env = loadEnv();
  const mailer = buildMailer(env);
  const watchdog = new Watchdog({ env, mailer });
  const server = startHealthServer(watchdog, env, logger);
  watchdog.start();

  logger.info(
    {
      checkIntervalMs: env.CHECK_INTERVAL_MS,
      queueCheck: queueCheckEnabled(env),
      inboundCheck: Boolean(env.INBOUND_HEALTH_URL),
      heartbeatCheck: Boolean(env.CALLSCHEDULER_WORKER_URL),
      opsMetricsCheck: opsMetricsEnabled(env),
      dashboard: dashboardEnabled(env),
      email: smtpConfigured(env),
      deadMansSwitch: Boolean(env.DEAD_MANS_SWITCH_URL),
    },
    'Calling Operations Watchdog started (read-only monitor)',
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    watchdog.stop();
    server.close(() => process.exit(0));
    // Hard stop if the server does not close promptly.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

try {
  main();
} catch (error) {
  logger.fatal(
    { err: error instanceof Error ? error.message : 'unknown error' },
    'watchdog failed to start',
  );
  process.exit(1);
}
