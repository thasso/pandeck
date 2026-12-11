import type {
  HostDiskSample,
  HostMetricsHost,
  HostMetricsSample,
} from "@assistant/shared/hostMetrics";

/**
 * One platform's way of reading the machine. A source keeps the previous
 * counters itself, so CPU, NET and disk busy are rates over the time since the
 * last `sample()`; the first sample after `reset()` has no rates (null), and
 * the sampler discards it.
 */
export interface HostMetricsSource {
  readonly host: HostMetricsHost;
  /** Forget previous counters (the loop was stopped and restarted). */
  reset(): void;
  sample(now: number): Promise<HostMetricsSample>;
}

/** What `fs.promises.statfs` answers, narrowed to what a sample reads. */
export interface StatFsLike {
  bsize: number | bigint;
  blocks: number | bigint;
  bfree: number | bigint;
  bavail: number | bigint;
}

/** Space on one mount, `df`'s way: used / (used + available). */
export function diskSpace(
  id: string,
  path: string,
  stats: StatFsLike,
  busyPct: number | null,
): HostDiskSample | null {
  const bsize = Number(stats.bsize);
  const totalBytes = Number(stats.blocks) * bsize;
  const usedBytes = (Number(stats.blocks) - Number(stats.bfree)) * bsize;
  const availBytes = Number(stats.bavail) * bsize;
  if (!(totalBytes > 0) || !(usedBytes + availBytes > 0)) return null;
  return {
    id,
    path,
    usedBytes,
    totalBytes,
    pct: Math.min(100, (usedBytes / (usedBytes + availBytes)) * 100),
    busyPct,
  };
}

/** Logs a metric's failure the first time it happens. */
export function warnOnce(
  name: string,
  warned: Set<string>,
  err: unknown,
): void {
  if (warned.has(name)) return;
  warned.add(name);
  console.warn(
    `[host-metrics] ${name} is unavailable:`,
    err instanceof Error ? err.message : String(err),
  );
}

/** Runs one metric's read; a failure is that metric's null, logged once. */
export async function readMetric<T>(
  name: string,
  warned: Set<string>,
  read: () => Promise<T | null>,
): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    warnOnce(name, warned, err);
    return null;
  }
}
