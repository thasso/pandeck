import {
  fullestDisk,
  hostMemPct,
  hostMetricLevel,
  hostNetTotal,
  type HostDiskSample,
  type HostMetricLevel,
  type HostMetricsSample,
} from "@assistant/shared/hostMetrics";

/** What one header bar draws: a fill share and the colour level. */
export interface HostMetricReading {
  pct: number;
  level: HostMetricLevel;
}

export type HostMetricKey = "cpu" | "mem" | "net" | "disk";

const LEVEL_RANK: Record<HostMetricLevel, number> = {
  ok: 0,
  warn: 1,
  critical: 2,
};

/**
 * The four bars of one sample; a metric the source could not read is null and
 * its bar is not drawn. NET is scaled against `netScale` and never coloured:
 * its 100% is the recent peak, not a capacity, so being AT it is no warning.
 * macOS memory pressure raises the MEM level, never lowers it.
 */
export function hostMetricReadings(
  sample: HostMetricsSample | undefined,
  netScale: number,
): Record<HostMetricKey, HostMetricReading | null> {
  const memPct = sample?.mem ? hostMemPct(sample.mem) : null;
  let memLevel = memPct === null ? null : hostMetricLevel(memPct);
  const pressure = sample?.mem?.pressure;
  if (memLevel && pressure && pressure !== "normal") {
    const fromPressure: HostMetricLevel =
      pressure === "critical" ? "critical" : "warn";
    if (LEVEL_RANK[fromPressure] > LEVEL_RANK[memLevel])
      memLevel = fromPressure;
  }
  return {
    cpu: sample?.cpu
      ? { pct: sample.cpu.pct, level: hostMetricLevel(sample.cpu.pct) }
      : null,
    mem: memPct === null ? null : { pct: memPct, level: memLevel ?? "ok" },
    net: sample?.net
      ? {
          pct: Math.min(100, (hostNetTotal(sample.net) / netScale) * 100),
          level: "ok",
        }
      : null,
    disk: diskReading(fullestDisk(sample?.disks ?? [])),
  };
}

function diskReading(disk: HostDiskSample | null): HostMetricReading | null {
  return disk ? { pct: disk.pct, level: hostMetricLevel(disk.pct) } : null;
}

/** How the header draws disks: the fullest one, or one segment per disk. */
export type HostDiskBarMode = "fullest" | "segments";

/** At most this many disk segments fit the header's bar. */
const HOST_DISK_SEGMENT_CAP = 4;

export interface HostDiskSegment extends HostMetricReading {
  /** The disk's mount point, or `+N` for the merged overflow segment. */
  label: string;
}

/**
 * The disk bar split per disk, in the server's order (system disk first).
 * Past the cap, the last segment stands for every remaining disk and shows
 * the fullest of them, so a disk filling up is never pushed out of view.
 */
export function diskSegments(
  disks: readonly HostDiskSample[],
  cap = HOST_DISK_SEGMENT_CAP,
): HostDiskSegment[] {
  const own = (disk: HostDiskSample): HostDiskSegment => ({
    ...diskReading(disk)!,
    label: disk.path,
  });
  if (disks.length <= cap) return disks.map(own);
  const rest = disks.slice(cap - 1);
  return [
    ...disks.slice(0, cap - 1).map(own),
    { ...diskReading(fullestDisk(rest))!, label: `+${rest.length}` },
  ];
}

const GB = 1024 ** 3;
const TB = 1024 ** 4;

/**
 * `11.2 / 32.0 GB`, `212 / 500 GB`, `1.5 / 1.8 TB`: one unit for both, whole
 * gigabytes from 100 GB up, terabytes from 1 TB up.
 */
export function formatGbPair(used: number, total: number): string {
  if (total >= TB)
    return `${(used / TB).toFixed(1)} / ${(total / TB).toFixed(1)} TB`;
  const digits = total >= 100 * GB ? 0 : 1;
  return `${(used / GB).toFixed(digits)} / ${(total / GB).toFixed(digits)} GB`;
}

export function formatGb(bytes: number): string {
  return `${(bytes / GB).toFixed(1)} GB`;
}

/** `4.1 MB/s`, `512 KB/s`, `0 B/s`. */
export function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 ** 3) return `${(bytesPerSec / GB).toFixed(1)} GB/s`;
  if (bytesPerSec >= 1024 ** 2)
    return `${(bytesPerSec / 1024 ** 2).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/**
 * Polyline point lists for a sparkline over the last `spanMs`, in a
 * `0 0 100 100` box (y grows down). A sample without the metric breaks the
 * line, so a gap is drawn as a gap rather than a fake 0.
 */
export function sparklineSegments(
  samples: readonly HostMetricsSample[],
  value: (sample: HostMetricsSample) => number | null,
  scale: number,
  spanMs: number,
): string[] {
  const last = samples.at(-1);
  if (!last || !(scale > 0) || !(spanMs > 0)) return [];
  const start = last.ts - spanMs;
  const segments: string[] = [];
  let current: string[] = [];
  for (const sample of samples) {
    const raw = sample.ts >= start ? value(sample) : null;
    if (raw === null) {
      if (current.length) segments.push(current.join(" "));
      current = [];
      continue;
    }
    const x = ((sample.ts - start) / spanMs) * 100;
    const y = 100 - Math.min(100, Math.max(0, (raw / scale) * 100));
    current.push(`${round(x)},${round(y)}`);
  }
  if (current.length) segments.push(current.join(" "));
  return segments;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
