import { Socket } from "node:net";
import { vi } from "vitest";
import { manualTimers } from "./manualTimers.ts";

/** Put selected server-side socket watchdogs on a clock without faking I/O. */
export function manualSocketWatchdogs(port: number, ...bounds: number[]) {
  const clock = manualTimers();
  const fired: number[] = [];
  const armed = new Map(
    bounds.map((ms) => {
      let mark!: () => void;
      const ready = new Promise<void>((resolve) => (mark = resolve));
      return [ms, { ready, mark }] as const;
    }),
  );
  const pending = new Map<Socket, symbol>();
  const setTimeout = Socket.prototype.setTimeout;
  vi.spyOn(Socket.prototype, "setTimeout").mockImplementation(function (
    this: Socket,
    ms: number,
    listener?: () => void,
  ) {
    if (this.localPort !== port) return setTimeout.call(this, ms, listener);
    // Restoring the baseline timeout cancels the extended watchdog, just as
    // resetting the real socket timeout would.
    clock.clearTimeout(pending.get(this));
    pending.delete(this);
    const one = armed.get(ms);
    if (!one) return setTimeout.call(this, ms, listener);
    setTimeout.call(this, 0, listener);
    pending.set(
      this,
      clock.setTimeout(() => {
        pending.delete(this);
        if (this.destroyed) return;
        fired.push(ms);
        // Let the real HTTP listener handle expiry and close its own socket.
        this.emit("timeout");
      }, ms),
    );
    one.mark();
    return this;
  });
  return {
    armed: (ms: number) => armed.get(ms)!.ready,
    advance: clock.advance,
    fired,
  };
}
