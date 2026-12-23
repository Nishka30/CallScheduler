import { z } from 'zod';
import { httpGet, type FetchImpl } from './http.js';
import type { QueueSignal } from '../core/types.js';

/**
 * Reads the Guided Boost caller queue (`GET /api/caller/queue`) and derives the
 * three non-PII operational numbers the Watchdog needs: queue depth, oldest-offer
 * age, and past-deadline count. READ-ONLY — the exact same read CallScheduler's
 * `CallerQueueClient` performs; the Watchdog never claims, dials, or writes.
 *
 * Contract (verified against the Guided Boost source via CallScheduler's
 * `callerQueue.schemas.ts`, snapshot 2026-12-01): the response is
 *   { "now": "<iso>", "leads": [ { "id"|"lead_id", ..., "offered_at", "call_before" } ] }
 * `leads` is up to 20 offers, oldest `offered_at` first. Only `offered_at` and
 * `call_before` are consumed here, as timestamps; NO lead contents (phone, name,
 * email) are read or forwarded — only counts and ages leave this function.
 */

const iso = z.string().refine((v) => !Number.isNaN(Date.parse(v)));

const queueItem = z
  .object({
    offered_at: iso.nullish(),
    call_before: iso.nullish(),
  })
  .passthrough();

const queueResponse = z
  .object({
    now: iso.nullish(),
    leads: z.array(queueItem).nullish(),
  })
  .passthrough();

/**
 * Pulls the offers array from the confirmed `{leads: [...]}` shape or a bare array.
 * Returns `null` for ANY other body (Phase 3 MON-3): an error object served with a 200,
 * a renamed field, `leads: null` or a non-JSON body is a broken read, never an empty
 * queue — otherwise the monitor reports "drained" exactly when the integration breaks.
 */
function extractLeads(body: unknown): z.infer<typeof queueItem>[] | null {
  if (Array.isArray(body)) {
    return body.map((x) => queueItem.safeParse(x)).flatMap((r) => (r.success ? [r.data] : []));
  }
  const parsed = queueResponse.safeParse(body);
  if (parsed.success && Array.isArray(parsed.data.leads)) return parsed.data.leads;
  return null;
}

function serverNow(body: unknown, fallback: number): number {
  const parsed = queueResponse.safeParse(body);
  if (parsed.success && typeof parsed.data.now === 'string') {
    const t = Date.parse(parsed.data.now);
    if (!Number.isNaN(t)) return t;
  }
  return fallback;
}

export async function probeQueue(
  baseUrl: string,
  apiKey: string,
  deps: { fetchImpl?: FetchImpl; timeoutMs: number },
  clock: () => number = Date.now,
): Promise<QueueSignal> {
  const url = `${baseUrl}/api/caller/queue`;
  const opts = {
    timeoutMs: deps.timeoutMs,
    // The key is attached to this request only and never logged or returned.
    headers: { 'X-Lead-API-Key': apiKey },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  };
  const out = await httpGet(url, opts, clock);

  if (!out.ok) {
    return { ok: false, error: out.error ?? `HTTP ${String(out.status ?? 0)}` };
  }

  const leads = extractLeads(out.body);
  if (leads === null) {
    return { ok: false, error: 'unrecognised queue response shape' };
  }
  const now = serverNow(out.body, clock());

  let oldestOfferAgeMs = 0;
  let pastDeadlineCount = 0;
  for (const lead of leads) {
    if (typeof lead.offered_at === 'string') {
      const age = now - Date.parse(lead.offered_at);
      if (Number.isFinite(age) && age > oldestOfferAgeMs) oldestOfferAgeMs = age;
    }
    if (typeof lead.call_before === 'string' && Date.parse(lead.call_before) < now) {
      pastDeadlineCount += 1;
    }
  }

  return {
    ok: true,
    depth: leads.length,
    oldestOfferAgeMs,
    pastDeadlineCount,
  };
}
