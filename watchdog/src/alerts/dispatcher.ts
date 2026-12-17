import { renderAlertEmail, renderDigestEmail } from './format.js';
import type { AlertAction } from '../core/incidents.js';
import type { Mailer } from './mailer.js';
import type { Logger } from '../lib/logger.js';
import type { CheckOutcome, Incident, OverallStatus } from '../core/types.js';

export interface DispatcherConfig {
  to: string;
  from: string;
}

/**
 * Turns incident alert actions into emails and sends them through the injected
 * Mailer. A send failure for one alert is logged and does not stop the others, and
 * never throws into the check loop (a flaky mail server must not take the monitor
 * down — the dead-man's switch and own /health remain the backstops).
 */
export class AlertDispatcher {
  constructor(
    private readonly mailer: Mailer,
    private readonly cfg: DispatcherConfig,
    private readonly logger: Logger,
  ) {}

  async dispatch(actions: AlertAction[], now: number): Promise<void> {
    for (const action of actions) {
      const email = renderAlertEmail(action, this.cfg.to, this.cfg.from, now);
      try {
        await this.mailer.send(email);
      } catch (error) {
        this.logger.error(
          { incident: action.incident.key, type: action.type, err: toSafeError(error) },
          'failed to send alert email',
        );
      }
    }
  }

  /** Sends the periodic deep-check digest (all-clear or current state). */
  async sendDigest(
    status: OverallStatus,
    checks: CheckOutcome[],
    open: Incident[],
    now: number,
  ): Promise<void> {
    const email = renderDigestEmail(status, checks, open, this.cfg.to, this.cfg.from, now);
    try {
      await this.mailer.send(email);
    } catch (error) {
      this.logger.error({ err: toSafeError(error) }, 'failed to send digest email');
    }
  }
}

/** Reduces an error to a short, secret-free string for logging. */
function toSafeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'unknown error';
}
