/**
 * Runs an async mapper over `items` with at most `limit` tasks in flight at once,
 * returning results in input order. A fixed pool of `limit` workers pulls from a
 * shared cursor, so no more than `limit` invocations of `fn` are ever active —
 * the control the caller uses to cap outbound dial concurrency without a queue
 * server. A `limit` below 1 is treated as 1 (never zero, which would stall).
 *
 * A single failing task never strands the rest of the batch. Every item is
 * attempted; if one or more invocations of `fn` reject, the pool still drains
 * completely and only then does the returned promise reject, with an
 * `AggregateError` carrying every failure (in completion order). On full success
 * it resolves with the results in input order. Callers that must observe each
 * item's outcome individually (e.g. dialling) should still pass an `fn` that
 * resolves with an outcome rather than throwing — the aggregate reject is a
 * safety net, not the primary error channel.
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
  const errors: unknown[] = [];

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (error) {
        // Capture and keep draining: one rejecting task must never abandon the
        // items behind it or deadlock the shared cursor.
        errors.push(error);
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (errors.length > 0) {
    throw new AggregateError(errors, `mapWithConcurrency: ${String(errors.length)} task(s) failed`);
  }
  return results;
}
