import type { Socket } from "node:net";
import { vi } from "vitest";
import { httpsRequestSocketPrototype } from "./httpsRequestSocketPrototype.ts";
import { manualTimers } from "./manualTimers.ts";

/** Put selected server-side socket watchdogs on a clock without faking I/O. */
export async function manualSocketWatchdogs(
  port: number,
  tls: { serverKeyPem: string; serverCertPem: string; caCertPem: string },
  ...bounds: number[]
) {
  const clock = manualTimers();
  const watchdog = await socketWatchdogs(
    port,
    bounds.map((ms) => [ms, ms]),
    tls,
    (expire, ms) => {
      const handle = clock.setTimeout(expire, ms);
      return () => clock.clearTimeout(handle);
    },
  );
  return { ...watchdog, advance: clock.advance };
}

/** Short wall-clock watchdogs that the test's fake JS timers cannot advance. */
export function realSocketWatchdogs(
  port: number,
  bounds: readonly (readonly [ms: number, realMs: number])[],
  tls: { serverKeyPem: string; serverCertPem: string; caCertPem: string },
) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  return socketWatchdogs(port, bounds, tls, (expire, ms) => {
    const handle = realSetTimeout(expire, ms);
    return () => realClearTimeout(handle);
  });
}

async function socketWatchdogs(
  port: number,
  bounds: readonly (readonly [ms: number, delay: number])[],
  tls: { serverKeyPem: string; serverCertPem: string; caCertPem: string },
  schedule: (expire: () => void, delay: number) => () => void,
) {
  const fired: number[] = [];
  const armed = new Map(
    bounds.map(([ms, delay]) => {
      let mark!: () => void;
      const ready = new Promise<void>((resolve) => (mark = resolve));
      return [ms, { delay, ready, mark }] as const;
    }),
  );
  const pending = new Map<Socket, () => void>();
  const prototype = await httpsRequestSocketPrototype(tls);
  const setTimeout = prototype.setTimeout;
  vi.spyOn(prototype, "setTimeout").mockImplementation(function (
    this: Socket,
    ms: number,
    listener?: () => void,
  ) {
    if (this.localPort !== port) return setTimeout.call(this, ms, listener);
    // Restoring the baseline timeout cancels the extended watchdog, just as
    // resetting the real socket timeout would.
    pending.get(this)?.();
    const one = armed.get(ms);
    if (!one) return setTimeout.call(this, ms, listener);
    setTimeout.call(this, 0, listener);
    const cancelTimer = schedule(() => {
      cancel();
      if (this.destroyed) return;
      fired.push(ms);
      // Let the real HTTP listener handle expiry and close its own socket.
      this.emit("timeout");
    }, one.delay);
    const cancel = () => {
      cancelTimer();
      this.off("close", cancel);
      pending.delete(this);
    };
    pending.set(this, cancel);
    this.once("close", cancel);
    one.mark();
    return this;
  });
  return {
    armed: (ms: number) => armed.get(ms)!.ready,
    fired,
  };
}
