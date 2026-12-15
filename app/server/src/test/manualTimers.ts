import assert from "node:assert/strict";

interface Deadline {
  readonly handle: symbol;
  readonly ms: number;
  readonly due: number;
}

/** A timer clock for socket tests. Real I/O and performance stamps stay live. */
export function manualTimers() {
  let now = 0;
  const timers = new Map<unknown, { deadline: Deadline; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number): symbol {
      const handle = Symbol();
      timers.set(handle, { deadline: { handle, ms, due: now + ms }, fn });
      return handle;
    },
    clearTimeout(handle: unknown): void {
      timers.delete(handle);
    },
    pending(): Deadline[] {
      return [...timers.values()].map(({ deadline }) => deadline);
    },
    /** If given, `allowed` limits which callbacks may run during this advance. */
    advance(ms: number, allowed?: readonly symbol[]): void {
      const end = now + ms;
      for (;;) {
        let next: { deadline: Deadline; fn: () => void } | undefined;
        for (const timer of timers.values()) {
          if (
            timer.deadline.due <= end &&
            (!next || timer.deadline.due < next.deadline.due)
          )
            next = timer;
        }
        if (!next) break;
        const { handle, due, ms: delay } = next.deadline;
        assert.ok(
          !allowed || allowed.includes(handle),
          `unexpected timer due during advance: ${delay} ms`,
        );
        now = due;
        timers.delete(handle);
        next.fn();
      }
      now = end;
    },
  };
}
