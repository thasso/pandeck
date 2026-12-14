import type { HostMetricsSample } from "@assistant/shared/hostMetrics";
import type { ServerMessage } from "@assistant/shared";
import type { HostMetricsSource } from "./source.ts";

type SnapshotMessage = Extract<ServerMessage, { type: "hostMetricsSnapshot" }>;
type Host = SnapshotMessage["host"];

export interface SamplerOptions {
  /** Resolved once, on the first subscribe; null on an unsupported platform. */
  createSource: () => Promise<HostMetricsSource | null>;
  /** The host reported when there is no source. */
  fallbackHost: () => Host;
  /** Delivers one new sample to every holder of the topic. */
  broadcast: (sample: HostMetricsSample) => void;
  intervalMs?: number;
  /** Samples retained for the tooltip's sparklines (100 × 3 s = 5 min). */
  capacity?: number;
  /** Delay from the priming read to the first real sample. */
  firstDelayMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The one sampling loop. It runs ONLY while at least one holder is
 * subscribed: the first `subscribe` starts it, the last `unsubscribe` stops
 * it, and a stopped loop holds no timer and reads nothing. The ring buffer
 * survives a stop so a page reload keeps its sparklines; samples older than
 * the buffer's span are dropped when the loop starts again.
 */
export class HostMetricsSampler {
  private readonly holders = new Set<object>();
  private readonly ring: HostMetricsSample[] = [];
  private readonly intervalMs: number;
  private readonly capacity: number;
  private readonly firstDelayMs: number;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private source: Promise<HostMetricsSource | null> | null = null;
  private timer: unknown = null;
  /** Bumped by every start and stop; a tick of an older run discards itself. */
  private generation = 0;
  private active = false;
  /** Samples are taken strictly one after another, never overlapping. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly options: SamplerOptions) {
    this.intervalMs = options.intervalMs ?? 3_000;
    this.capacity = options.capacity ?? 100;
    this.firstDelayMs = options.firstDelayMs ?? 1_000;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Whether the loop is running (a timer is pending or a read in flight). */
  get running(): boolean {
    return this.active;
  }

  /** Adds a holder, starting the loop for the first; answers the snapshot. */
  async subscribe(holder: object): Promise<SnapshotMessage> {
    this.holders.add(holder);
    const source = await this.resolveSource();
    // The holder may have left while the source was being created.
    if (source && this.holders.size > 0 && !this.active) this.start(source);
    return {
      type: "hostMetricsSnapshot",
      host: source?.host ?? this.options.fallbackHost(),
      supported: source !== null,
      intervalMs: this.intervalMs,
      samples: [...this.ring],
    };
  }

  unsubscribe(holder: object): void {
    if (!this.holders.delete(holder)) return;
    if (this.holders.size === 0) this.stop();
  }

  private resolveSource(): Promise<HostMetricsSource | null> {
    this.source ??= this.options.createSource().catch((err: unknown) => {
      console.warn(
        "[host-metrics] no sampler for this host:",
        err instanceof Error ? err.message : String(err),
      );
      return null;
    });
    return this.source;
  }

  private start(source: HostMetricsSource): void {
    this.active = true;
    const generation = ++this.generation;
    const horizon = this.now() - this.capacity * this.intervalMs;
    while (this.ring.length > 0 && this.ring[0]!.ts < horizon)
      this.ring.shift();
    this.tick(source, generation, true);
  }

  private stop(): void {
    this.active = false;
    this.generation++;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private tick(
    source: HostMetricsSource,
    generation: number,
    prime: boolean,
  ): void {
    this.chain = this.chain.then(async () => {
      if (generation !== this.generation) return;
      // A primed source has no previous counters: its first reading only
      // seeds the rates, and would otherwise show CPU and NET as missing.
      if (prime) source.reset();
      let sample: HostMetricsSample | null = null;
      try {
        sample = await source.sample(this.now());
      } catch (err) {
        console.warn(
          "[host-metrics] sample failed:",
          err instanceof Error ? err.message : String(err),
        );
      }
      if (generation !== this.generation) return;
      if (sample && !prime) {
        this.ring.push(sample);
        if (this.ring.length > this.capacity) this.ring.shift();
        this.options.broadcast(sample);
      }
      this.timer = this.setTimer(
        () => {
          this.timer = null;
          this.tick(source, generation, false);
        },
        prime ? this.firstDelayMs : this.intervalMs,
      );
    });
  }
}
