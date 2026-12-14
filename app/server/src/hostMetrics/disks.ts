import type { HostDiskSample } from "@assistant/shared/hostMetrics";
import { clampPct, parseDiskstatsIoTicks, type DiskMount } from "./parsers.ts";
import { diskSpace, type StatFsLike } from "./source.ts";

export interface DiskSamplerOptions {
  /** Lists the disks to measure; called at most once per `rescanMs`. */
  scan: () => Promise<DiskMount[]>;
  statfs: (path: string) => Promise<StatFsLike>;
  /** `/proc/diskstats` text for I/O busy; absent where there is none (macOS). */
  readDiskstats?: () => Promise<string>;
  rescanMs?: number;
  statfsTimeoutMs?: number;
  /** Reports a failed scan, once per distinct failure stream. */
  onScanError?: (err: unknown) => void;
}

/**
 * Space and I/O busy for every local disk. The mount table is re-read about
 * once a minute, not per sample: disks come and go rarely, and the read is
 * the expensive part.
 *
 * `statfs` runs on libuv's small thread pool, so one call that hangs (a
 * wedged USB disk) must not be stacked on every sample until the pool is
 * gone: a disk whose previous `statfs` has not answered is skipped, and an
 * answer slower than `statfsTimeoutMs` leaves that disk out of the sample.
 */
export class DiskSampler {
  private mounts: DiskMount[] | null = null;
  private scannedAt = -Infinity;
  private readonly pending = new Set<string>();
  private readonly prevTicks = new Map<string, number>();
  private readonly rescanMs: number;
  private readonly statfsTimeoutMs: number;

  constructor(private readonly options: DiskSamplerOptions) {
    this.rescanMs = options.rescanMs ?? 60_000;
    this.statfsTimeoutMs = options.statfsTimeoutMs ?? 1_000;
  }

  /** Forget the busy counters (the loop restarted); the mount list stays. */
  reset(): void {
    this.prevTicks.clear();
  }

  async sample(
    now: number,
    elapsedMs: number | null,
  ): Promise<HostDiskSample[]> {
    const mounts = await this.currentMounts(now);
    if (mounts.length === 0) return [];
    const [spaces, diskstats] = await Promise.all([
      Promise.all(mounts.map((mount) => this.space(mount.path))),
      this.options.readDiskstats?.().catch(() => null) ?? null,
    ]);
    // A failed diskstats read leaves no counter to diff against: the next
    // reading primes, rather than spreading two intervals' busy time over one.
    if (diskstats === null) this.prevTicks.clear();
    const disks: HostDiskSample[] = [];
    mounts.forEach((mount, index) => {
      const space = spaces[index];
      const busy = this.busy(mount, diskstats, elapsedMs);
      if (!space) return;
      const disk = diskSpace(mount.id, mount.path, space, busy);
      if (disk) disks.push(disk);
    });
    return disks;
  }

  private async currentMounts(now: number): Promise<DiskMount[]> {
    if (this.mounts && now - this.scannedAt < this.rescanMs) return this.mounts;
    this.scannedAt = now;
    try {
      this.mounts = await this.options.scan();
    } catch (err) {
      this.options.onScanError?.(err);
      this.mounts ??= [];
    }
    return this.mounts;
  }

  private async space(path: string): Promise<StatFsLike | null> {
    if (this.pending.has(path)) return null;
    this.pending.add(path);
    const call = this.options
      .statfs(path)
      .catch(() => null)
      .finally(() => this.pending.delete(path));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.statfsTimeoutMs);
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private busy(
    mount: DiskMount,
    diskstats: string | null,
    elapsedMs: number | null,
  ): number | null {
    if (!mount.device || diskstats === null) return null;
    const ticks = parseDiskstatsIoTicks(
      diskstats,
      mount.device.major,
      mount.device.minor,
    );
    const prev = this.prevTicks.get(mount.id);
    if (ticks === null) {
      this.prevTicks.delete(mount.id);
      return null;
    }
    this.prevTicks.set(mount.id, ticks);
    if (prev === undefined || !elapsedMs || ticks < prev) return null;
    return clampPct(((ticks - prev) / elapsedMs) * 100);
  }
}
