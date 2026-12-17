/** Injectable clock so every time-dependent path is deterministic in tests. */
export type Clock = () => number;

/** The real wall clock (epoch milliseconds). */
export const systemClock: Clock = () => Date.now();

/** Formats a duration in ms as a short human string (e.g. "2m 05s", "3h 10m"). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${String(m)}m ${String(remS).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${String(h)}h ${String(remM).padStart(2, '0')}m`;
}
