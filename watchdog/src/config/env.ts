import { z } from 'zod';

/**
 * Environment configuration, validated ONCE at boot. Mirrors the env discipline of
 * CallScheduler and the Inbound service: fail fast on a bad config, keep secrets out
 * of logs, and gate optional capabilities (queue read, email, dead-man's switch)
 * behind a single presence check each.
 */

const bool = (def: boolean) =>
  z.preprocess((v) => {
    if (typeof v !== 'string') return v;
    const s = v.trim().toLowerCase();
    if (s === '') return def;
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  }, z.boolean().default(def));

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://') || u.startsWith('http://localhost') || u.startsWith('http://127.'), {
    message: 'must be https (http allowed only for localhost)',
  });

const optionalUrl = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  httpsUrl.optional(),
);

const optionalString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().min(1).optional(),
);

export const envSchema = z.object({
  CHECK_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  DEEP_CHECK_INTERVAL_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(28_800_000),
  DEEP_REPORT_EMAIL: bool(false),

  CALLSCHEDULER_HEALTH_URL: httpsUrl,
  CALLSCHEDULER_WORKER_URL: optionalUrl,
  INBOUND_HEALTH_URL: optionalUrl,

  GUIDED_BOOST_BASE_URL: httpsUrl.default('https://guided-boost.lovable.app'),
  GUIDED_BOOST_API_KEY: optionalString,
  HTTP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(8_000),

  // CallScheduler read-only ops-metrics endpoint (optional, display-only on the
  // dashboard). Both the URL and the shared secret must be set to enable it; the
  // secret is sent server-side in the X-Ops-Metrics-Key header and never exposed
  // to the browser.
  CALLSCHEDULER_OPS_METRICS_URL: optionalUrl,
  CALLSCHEDULER_OPS_METRICS_KEY: optionalString,

  // Operations dashboard (HTTP Basic Auth). Both must be set to enable
  // /dashboard and /api/status; when either is missing those routes return 404.
  DASHBOARD_USER: optionalString,
  DASHBOARD_PASSWORD: optionalString,

  QUEUE_WARN: z.coerce.number().int().min(1).default(10),
  QUEUE_CRIT: z.coerce.number().int().min(1).default(20),
  OFFER_AGE_WARN_MS: z.coerce.number().int().min(0).default(1_800_000),
  OFFER_AGE_CRIT_MS: z.coerce.number().int().min(0).default(3_600_000),
  PAST_DEADLINE_WARN: z.coerce.number().int().min(0).default(1),
  PAST_DEADLINE_CRIT: z.coerce.number().int().min(1).default(3),
  HEARTBEAT_WARN_MS: z.coerce.number().int().min(0).default(300_000),
  HEARTBEAT_CRIT_MS: z.coerce.number().int().min(0).default(900_000),
  CONSECUTIVE_FAILURES_CRIT: z.coerce.number().int().min(1).max(100).default(3),

  RE_ALERT_INTERVAL_MS: z.coerce.number().int().min(60_000).default(3_600_000),
  ALERT_ON_WARN: bool(false),
  ALERT_EMAIL_TO: optionalString,
  ALERT_EMAIL_FROM: optionalString,
  /**
   * The ONE explicitly approved recipient for `npm run alert:test` (a channel
   * test). Never used by the monitoring loop; must not be an operational recipient.
   */
  ALERT_TEST_EMAIL_TO: optionalString,
  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_SECURE: bool(false),
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,

  DEAD_MANS_SWITCH_URL: optionalUrl,
  WATCHDOG_PORT: z.coerce.number().int().min(1).max(65_535).default(3200),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

/** Parses and validates `process.env`. Throws a readable error on a bad config. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid Watchdog configuration:\n${issues}`);
  }
  const env = parsed.data;
  if (env.QUEUE_CRIT < env.QUEUE_WARN) {
    throw new Error('QUEUE_CRIT must be >= QUEUE_WARN');
  }
  if (env.OFFER_AGE_CRIT_MS < env.OFFER_AGE_WARN_MS) {
    throw new Error('OFFER_AGE_CRIT_MS must be >= OFFER_AGE_WARN_MS');
  }
  return env;
}

/** True when the GB caller-queue read is configured (the keystone signal). */
export function queueCheckEnabled(env: Env): boolean {
  return typeof env.GUIDED_BOOST_API_KEY === 'string';
}

/** True when the password-protected operations dashboard is configured. */
export function dashboardEnabled(env: Env): boolean {
  return typeof env.DASHBOARD_USER === 'string' && typeof env.DASHBOARD_PASSWORD === 'string';
}

/** True when the CallScheduler ops-metrics endpoint is configured (URL + secret). */
export function opsMetricsEnabled(env: Env): boolean {
  return (
    typeof env.CALLSCHEDULER_OPS_METRICS_URL === 'string' &&
    typeof env.CALLSCHEDULER_OPS_METRICS_KEY === 'string'
  );
}

/**
 * The historical-metrics URL, derived from the canonical ops-metrics URL
 * (`.../ops/queue-metrics` → `.../ops/historical-metrics`). It shares the same
 * `OPS_METRICS_KEY`, so configuring the ops endpoint lights this up too — no new
 * environment variable. Returns undefined when ops is unconfigured or the URL is
 * not the canonical `/queue-metrics` path (so we never guess a wrong endpoint).
 */
export function historicalMetricsUrl(env: Env): string | undefined {
  const base = env.CALLSCHEDULER_OPS_METRICS_URL;
  if (!base || !env.CALLSCHEDULER_OPS_METRICS_KEY) return undefined;
  if (!/\/queue-metrics\/?$/.test(base)) return undefined;
  return base.replace(/\/queue-metrics\/?$/, '/historical-metrics');
}

/** True when the historical-metrics endpoint can be derived and reached. */
export function historicalMetricsEnabled(env: Env): boolean {
  return historicalMetricsUrl(env) !== undefined;
}

/** True when email alerting via SMTP is configured; otherwise alerts are logged. */
export function smtpConfigured(env: Env): boolean {
  return (
    typeof env.SMTP_HOST === 'string' &&
    typeof env.ALERT_EMAIL_TO === 'string' &&
    typeof env.ALERT_EMAIL_FROM === 'string'
  );
}
