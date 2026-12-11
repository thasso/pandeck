/**
 * Host metrics: CPU, memory, network and disk of the machine the Pandeck
 * SERVER runs on (`docs/host-metrics.md`). A browser shows whatever the server
 * it is connected to reports, so the desktop app attached to a remote devbox
 * shows the devbox.
 *
 * Every metric is optional: a source that cannot read one reports `null`, and
 * the client hides that bar rather than drawing a fake 0.
 */

/** The machine a sampler reads, sent once per subscribe. */
export interface HostMetricsHost {
  /** `os.hostname()` as the server sees it. */
  hostname: string;
  /** `process.platform` of the server. */
  platform: string;
  /** Human OS line for the tooltip, e.g. `Ubuntu 24.04.1 LTS`. */
  osLabel: string;
  /** CPU limits are a cgroup's, not the machine's (`cpu.max`, `memory.max`). */
  container: boolean;
}

export interface HostCpuSample {
  /** Busy share of every core over the last interval, 0–100. */
  pct: number;
  /** 1-minute load average; null where the platform has none (Windows). */
  load1: number | null;
  /** Cores the percentage is relative to (a cgroup quota may be fractional). */
  cores: number;
}

export interface HostMemSample {
  usedBytes: number;
  totalBytes: number;
  /** Null when swap is unknown; 0/0 when the machine has none. */
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
  /** macOS memory pressure (`kern.memorystatus_vm_pressure_level`). */
  pressure: "normal" | "warn" | "critical" | null;
}

export interface HostNetSample {
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface HostDiskSample {
  /**
   * The filesystem's identity, stable across samples: a block device
   * (`254:0`), a ZFS pool or an APFS container. Several mounts of one
   * filesystem (bind mounts, subvolumes, APFS volumes) are one disk.
   */
  id: string;
  /** Its shortest mount point: `/`, `/mnt/bulk`, `/System/Volumes/Data`. */
  path: string;
  usedBytes: number;
  totalBytes: number;
  /** `used / (used + available)`, the share `df` prints. */
  pct: number;
  /** Share of the interval the backing device was busy; null when unknown. */
  busyPct: number | null;
}

export interface HostMetricsSample {
  /** Server clock, epoch ms. */
  ts: number;
  cpu: HostCpuSample | null;
  mem: HostMemSample | null;
  net: HostNetSample | null;
  /** Local disks, the system disk first; empty when none is readable. */
  disks: HostDiskSample[];
}

/** Bars turn amber from here… */
export const HOST_METRIC_WARN_PCT = 80;
/** …and red from here. */
export const HOST_METRIC_CRITICAL_PCT = 95;

/**
 * NET has no natural 100%: its bar is scaled against the busiest sample in the
 * retained history, never below this floor, so an idle link does not look
 * saturated by a 2 KB/s trickle.
 */
export const HOST_NET_SCALE_FLOOR_BYTES_PER_SEC = 10 * 1024 * 1024;

export type HostMetricLevel = "ok" | "warn" | "critical";

export function hostMetricLevel(pct: number): HostMetricLevel {
  if (pct >= HOST_METRIC_CRITICAL_PCT) return "critical";
  if (pct >= HOST_METRIC_WARN_PCT) return "warn";
  return "ok";
}

/** Memory in use as a share of the total; null without a usable total. */
export function hostMemPct(mem: HostMemSample): number | null {
  if (!(mem.totalBytes > 0)) return null;
  return clampPct((mem.usedBytes / mem.totalBytes) * 100);
}

/** Combined throughput, the quantity the NET bar draws. */
export function hostNetTotal(net: HostNetSample): number {
  return net.rxBytesPerSec + net.txBytesPerSec;
}

/** The NET bar's 100%: the rolling peak of the samples given, floored. */
export function hostNetScale(samples: readonly HostMetricsSample[]): number {
  let peak = HOST_NET_SCALE_FLOOR_BYTES_PER_SEC;
  for (const sample of samples)
    if (sample.net) peak = Math.max(peak, hostNetTotal(sample.net));
  return peak;
}

/** The disk closest to full: what a single disk bar shows. */
export function fullestDisk(
  disks: readonly HostDiskSample[],
): HostDiskSample | null {
  let fullest: HostDiskSample | null = null;
  for (const disk of disks)
    if (!fullest || disk.pct > fullest.pct) fullest = disk;
  return fullest;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}
