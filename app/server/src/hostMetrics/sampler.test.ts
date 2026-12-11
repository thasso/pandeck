import { describe, expect, it } from "vitest";
import type { HostMetricsSample } from "@assistant/shared/hostMetrics";
import { HostMetricsSampler } from "./sampler.ts";
import type { HostMetricsSource } from "./source.ts";

const HOST = {
  hostname: "devbox",
  platform: "linux",
  osLabel: "Linux",
  container: false,
};

function harness(options: { capacity?: number } = {}) {
  let clock = 1_000_000;
  const timers = new Map<number, { run: () => void; ms: number }>();
  let nextTimer = 1;
  let reads = 0;
  let resets = 0;
  const broadcasts: HostMetricsSample[] = [];
  const source: HostMetricsSource = {
    host: HOST,
    reset: () => void resets++,
    sample: async (now) => {
      reads++;
      return { ts: now, cpu: null, mem: null, net: null, disk: null };
    },
  };
  const sampler = new HostMetricsSampler({
    createSource: async () => source,
    fallbackHost: () => HOST,
    broadcast: (sample) => broadcasts.push(sample),
    intervalMs: 3_000,
    firstDelayMs: 1_000,
    capacity: options.capacity ?? 100,
    now: () => clock,
    setTimer: (run, ms) => {
      const id = nextTimer++;
      timers.set(id, { run, ms });
      return id;
    },
    clearTimer: (handle) => timers.delete(handle as number),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Fires the one pending timer, as if its delay elapsed. */
  async function fire() {
    await settle();
    expect(timers.size).toBe(1);
    const [id, timer] = [...timers][0]!;
    timers.delete(id);
    clock += timer.ms;
    timer.run();
    await settle();
  }
  return {
    sampler,
    timers,
    broadcasts,
    fire,
    settle,
    reads: () => reads,
    resets: () => resets,
    advance: (ms: number) => void (clock += ms),
  };
}

describe("HostMetricsSampler", () => {
  it("runs only while someone holds the topic", async () => {
    const h = harness();
    expect(h.sampler.running).toBe(false);
    expect(h.reads()).toBe(0);

    const a = {};
    const b = {};
    const snapshot = await h.sampler.subscribe(a);
    expect(snapshot).toMatchObject({
      type: "hostMetricsSnapshot",
      host: HOST,
      supported: true,
      intervalMs: 3_000,
      samples: [],
    });
    expect(h.sampler.running).toBe(true);
    await h.settle();
    // The priming read seeds the rates and is not broadcast.
    expect(h.reads()).toBe(1);
    expect(h.broadcasts).toHaveLength(0);
    expect([...h.timers.values()][0]?.ms).toBe(1_000);

    await h.fire();
    expect(h.broadcasts).toHaveLength(1);
    expect([...h.timers.values()][0]?.ms).toBe(3_000);

    // A second holder joins the same loop.
    const second = await h.sampler.subscribe(b);
    expect(second.samples).toHaveLength(1);
    expect(h.timers.size).toBe(1);

    h.sampler.unsubscribe(a);
    expect(h.sampler.running).toBe(true);
    h.sampler.unsubscribe(b);
    expect(h.sampler.running).toBe(false);
    expect(h.timers.size).toBe(0);
    await h.settle();
    expect(h.reads()).toBe(2);
  });

  it("discards a read that was in flight when the last holder left", async () => {
    const h = harness();
    const holder = {};
    await h.sampler.subscribe(holder);
    h.sampler.unsubscribe(holder);
    await h.settle();
    expect(h.timers.size).toBe(0);
    expect(h.broadcasts).toHaveLength(0);
  });

  it("never starts for a holder that left before the source resolved", async () => {
    const h = harness();
    const holder = {};
    const pending = h.sampler.subscribe(holder);
    h.sampler.unsubscribe(holder);
    await pending;
    await h.settle();
    expect(h.sampler.running).toBe(false);
    expect(h.reads()).toBe(0);
  });

  it("keeps a bounded ring and re-primes when a reload restarts it", async () => {
    const h = harness({ capacity: 3 });
    const holder = {};
    await h.sampler.subscribe(holder);
    expect(h.resets()).toBe(1);
    for (let i = 0; i < 5; i++) await h.fire();
    h.sampler.unsubscribe(holder);
    await h.settle();

    // A reload a moment later: the history survives, the counters do not.
    h.advance(2_000);
    const again = {};
    const snapshot = await h.sampler.subscribe(again);
    expect(snapshot.samples.map((s) => s.ts)).toEqual(
      h.broadcasts.slice(-3).map((s) => s.ts),
    );
    await h.settle();
    expect(h.resets()).toBe(2);
    h.sampler.unsubscribe(again);
  });

  it("drops history older than the ring's span when it starts again", async () => {
    const h = harness({ capacity: 3 });
    const holder = {};
    await h.sampler.subscribe(holder);
    await h.fire();
    await h.fire();
    h.sampler.unsubscribe(holder);
    await h.settle();
    // 3 samples × 3 s = 9 s of history; an hour later none of it is shown.
    h.advance(3_600_000);
    const later = await h.sampler.subscribe({});
    expect(later.samples).toEqual([]);
  });

  it("answers unsupported platforms without starting anything", async () => {
    const sampler = new HostMetricsSampler({
      createSource: async () => null,
      fallbackHost: () => ({ ...HOST, platform: "win32" }),
      broadcast: () => {
        throw new Error("no samples expected");
      },
    });
    const snapshot = await sampler.subscribe({});
    expect(snapshot.supported).toBe(false);
    expect(snapshot.host.platform).toBe("win32");
    expect(sampler.running).toBe(false);
  });
});
