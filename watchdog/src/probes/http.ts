/** The slice of `fetch` the Watchdog uses; injected so tests never hit the network. */
export type FetchImpl = typeof fetch;

export interface HttpOptions {
  fetchImpl?: FetchImpl;
  timeoutMs: number;
  /** Optional headers (e.g. the GB API key). Never logged. */
  headers?: Record<string, string>;
}

export interface HttpOutcome {
  ok: boolean;
  status?: number;
  latencyMs: number;
  /** Parsed JSON body when the response was JSON; otherwise undefined. */
  body?: unknown;
  /** Short, sanitized error; never includes request headers or secrets. */
  error?: string;
  now: number;
}

/**
 * A single GET with a hard timeout. Returns a structured outcome instead of
 * throwing, so a probe failure is itself an observation (a down target is the
 * thing we are watching for). Credentials, if any, are attached to this request
 * only and are never placed in the returned outcome.
 */
export async function httpGet(
  url: string,
  opts: HttpOptions,
  clock: () => number = Date.now,
): Promise<HttpOutcome> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const started = clock();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...(opts.headers ?? {}) },
      signal: AbortSignal.timeout(opts.timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return {
      ok: false,
      latencyMs: clock() - started,
      error: timedOut ? `timed out after ${String(opts.timeoutMs)}ms` : 'request failed to complete',
      now: clock(),
    };
  }

  const latencyMs = clock() - started;
  let body: unknown;
  try {
    const text = await response.text();
    body = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    body = undefined; // non-JSON body is fine for a liveness probe
  }

  return {
    ok: response.ok,
    status: response.status,
    latencyMs,
    ...(body !== undefined ? { body } : {}),
    ...(response.ok ? {} : { error: `HTTP ${String(response.status)}` }),
    now: clock(),
  };
}
