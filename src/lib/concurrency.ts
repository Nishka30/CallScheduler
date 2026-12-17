/**
 * Runs an async mapper over `items` with at most `limit` tasks in flight at once,
 * returning results in input order. A fixed pool of `limit` workers pulls from a
 * shared cursor, so no more than `limit` invocations of `fn` are ever active —
 * the control the caller uses to cap outbound dial concurrency without a queue
 * server. A `limit` below 1 is treated as 1 (never zero, which would stall).
 *
 * This mapper does not itself isolate failures: if `fn` rejects, the returned
 * promise rejects once in-flight tasks settle. Callers that must not abort the
 * batch on one failure (e.g. dialling) pass an `fn` that resolves with an outcome
 * instead of throwing.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) {
    return results;
  }
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index] as T, index);
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
