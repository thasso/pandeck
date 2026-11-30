/**
 * Where a chain of product timers may be observed to fire (D40, D41),
 * measured with `performance.now()` from the stamp taken where the first
 * was armed (the product's timer-start stamp).
 *
 * Ceiling: the scheduled sum plus 25 ms of scheduler lateness, on every
 * runtime. Floor: the scheduled sum on Bun. On Node, less 1 ms per timer:
 * Node arms and fires `setTimeout` on libuv's loop clock, whole
 * milliseconds cached at the start of each loop iteration, while the stamp
 * reads the continuous clock, so each timer can be seen firing up to 1 ms
 * early (a 40-run probe of 2000 + 500 ms: minimum 2499.28 ms on Node, none
 * early on Bun 1.4.2). One helper for every such oracle; no per-test
 * allowance.
 */
const LATE_MS = 25;
const NODE_EARLY_PER_TIMER_MS = 1;

export function timerWindow(scheduledMs: readonly number[]): {
  floor: number;
  ceiling: number;
} {
  const sum = scheduledMs.reduce((total, ms) => total + ms, 0);
  const early =
    "bun" in process.versions
      ? 0
      : NODE_EARLY_PER_TIMER_MS * scheduledMs.length;
  return { floor: sum - early, ceiling: sum + LATE_MS };
}
