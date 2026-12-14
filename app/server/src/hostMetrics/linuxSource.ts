import { readFile, stat, statfs } from "node:fs/promises";
import {
  availableParallelism,
  cpus,
  hostname,
  loadavg,
  release,
} from "node:os";
import type {
  HostCpuSample,
  HostMemSample,
  HostMetricsSample,
  HostNetSample,
} from "@assistant/shared/hostMetrics";
import {
  clampPct,
  counterRate,
  cpuBusyPct,
  linuxDeviceNumbers,
  parseCgroupBytes,
  parseCgroupCpuMax,
  parseCgroupCpuUsageUsec,
  parseCgroupMemoryStat,
  parseMeminfo,
  parseMountinfo,
  parseNetDev,
  parseProcStat,
  selectLinuxDisks,
  type DiskMount,
  type CpuTimes,
  type NetCounters,
} from "./parsers.ts";
import { DiskSampler } from "./disks.ts";
import {
  readMetric,
  warnOnce,
  type HostMetricsSource,
  type StatFsLike,
} from "./source.ts";

/** The file system calls a Linux sample makes; tests substitute fixtures. */
export interface LinuxIo {
  readText(path: string): Promise<string>;
  statfs(path: string): Promise<StatFsLike>;
  /** `st_rdev` of a device node, as `stat(path, { bigint: true })` reports it. */
  rdevOf(path: string): Promise<bigint>;
}

const nodeIo: LinuxIo = {
  readText: (path) => readFile(path, "utf8"),
  statfs: (path) => statfs(path),
  rdevOf: async (path) => (await stat(path, { bigint: true })).rdev,
};

const CGROUP = "/sys/fs/cgroup";

/**
 * cgroup v2 limits on the cgroup this process sees as its root. A host's root
 * cgroup has neither file, so only a limited container lands here; the
 * container then reports ITS CPU and memory, not the machine's.
 */
interface CgroupLimits {
  cores: number | null;
  memoryMaxBytes: number | null;
}

async function cgroupLimits(io: LinuxIo): Promise<CgroupLimits | null> {
  const read = (file: string) =>
    io.readText(`${CGROUP}/${file}`).catch(() => null);
  const [cpuMax, memoryMax] = await Promise.all([
    read("cpu.max"),
    read("memory.max"),
  ]);
  const cores = cpuMax === null ? null : parseCgroupCpuMax(cpuMax);
  const memoryMaxBytes =
    memoryMax === null ? null : parseCgroupBytes(memoryMax);
  if (cores === null && memoryMaxBytes === null) return null;
  return { cores, memoryMaxBytes };
}

async function osLabel(io: LinuxIo): Promise<string> {
  const text = await io.readText("/etc/os-release").catch(() => "");
  const pretty = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(text)?.[1];
  return pretty ? `${pretty} · Linux ${release()}` : `Linux ${release()}`;
}

/**
 * The local disks in `/proc/self/mountinfo`. A btrfs mount reports an
 * anonymous `0:N`; its source device node names the real block device, whose
 * busy time `/proc/diskstats` keeps.
 */
async function scanLinuxDisks(io: LinuxIo): Promise<DiskMount[]> {
  const disks = selectLinuxDisks(
    parseMountinfo(await io.readText("/proc/self/mountinfo")),
  );
  return Promise.all(
    disks.map(async (disk) => {
      if (disk.device || !disk.source.startsWith("/dev/")) return disk;
      const device = await io
        .rdevOf(disk.source)
        .then(linuxDeviceNumbers)
        .catch(() => null);
      return device && device.major !== 0 ? { ...disk, device } : disk;
    }),
  );
}

/**
 * Reads `/proc`, `/sys/fs/cgroup` and `statfs` of each local disk; never
 * starts a process.
 */
export async function createLinuxSource(
  io: LinuxIo = nodeIo,
): Promise<HostMetricsSource> {
  const [limits, label] = await Promise.all([cgroupLimits(io), osLabel(io)]);
  const warned = new Set<string>();
  let prevTs: number | null = null;
  let prevCpu: CpuTimes | null = null;
  let prevCgroupUsec: number | null = null;
  let prevNet: NetCounters | null = null;
  const disks = new DiskSampler({
    scan: () => scanLinuxDisks(io),
    statfs: (path) => io.statfs(path),
    readDiskstats: () => io.readText("/proc/diskstats"),
    onScanError: (err) => warnOnce("disk", warned, err),
  });

  // `/proc/stat` covers every CPU, and so does the load average.
  const machineCores = cpus().length || availableParallelism();

  async function cpu(elapsedMs: number | null): Promise<HostCpuSample | null> {
    const load1 = loadavg()[0] ?? null;
    if (limits) {
      // Taken before the read: a failed read leaves nothing to diff against,
      // so the next reading primes instead of spreading two intervals' worth
      // of counter over one.
      const prev = prevCgroupUsec;
      prevCgroupUsec = null;
      const usec = parseCgroupCpuUsageUsec(
        await io.readText(`${CGROUP}/cpu.stat`),
      );
      prevCgroupUsec = usec;
      const cores = limits.cores ?? machineCores;
      if (usec === null || prev === null || !elapsedMs || usec < prev)
        return null;
      const pct = clampPct(((usec - prev) / 1000 / elapsedMs / cores) * 100);
      return { pct, load1, cores };
    }
    const prev = prevCpu;
    prevCpu = null;
    const times = parseProcStat(await io.readText("/proc/stat"));
    prevCpu = times;
    const pct = times && prev ? cpuBusyPct(prev, times) : null;
    return pct === null ? null : { pct, load1, cores: machineCores };
  }

  async function mem(): Promise<HostMemSample | null> {
    const info = parseMeminfo(await io.readText("/proc/meminfo"));
    if (limits) {
      const [current, stat] = await Promise.all([
        io.readText(`${CGROUP}/memory.current`),
        io.readText(`${CGROUP}/memory.stat`).catch(() => ""),
      ]);
      const usage = parseCgroupBytes(current);
      if (usage === null) return null;
      // Reclaimable page cache is not pressure, the same reading `docker
      // stats` shows.
      const inactiveFile = parseCgroupMemoryStat(stat, "inactive_file") ?? 0;
      const totalBytes = limits.memoryMaxBytes ?? info?.totalBytes;
      if (!totalBytes) return null;
      return {
        usedBytes: Math.max(0, usage - inactiveFile),
        totalBytes,
        swapUsedBytes: null,
        swapTotalBytes: null,
        pressure: null,
      };
    }
    if (!info) return null;
    const swapUsed =
      info.swapTotalBytes !== null && info.swapFreeBytes !== null
        ? info.swapTotalBytes - info.swapFreeBytes
        : null;
    return {
      usedBytes: info.totalBytes - info.availableBytes,
      totalBytes: info.totalBytes,
      swapUsedBytes: swapUsed,
      swapTotalBytes: info.swapTotalBytes,
      pressure: null,
    };
  }

  async function net(elapsedMs: number | null): Promise<HostNetSample | null> {
    // Cleared before the read, like the CPU counters (see `cpu`).
    const prev = prevNet;
    prevNet = null;
    const counters = parseNetDev(await io.readText("/proc/net/dev"));
    prevNet = counters;
    if (!counters || !prev || !elapsedMs) return null;
    const rx = counterRate(prev.rxBytes, counters.rxBytes, elapsedMs);
    const tx = counterRate(prev.txBytes, counters.txBytes, elapsedMs);
    if (rx === null || tx === null) return null;
    return { rxBytesPerSec: rx, txBytesPerSec: tx };
  }

  return {
    host: {
      hostname: hostname(),
      platform: "linux",
      osLabel: label,
      container: limits !== null,
    },
    reset() {
      prevTs = null;
      prevCpu = null;
      prevCgroupUsec = null;
      prevNet = null;
      disks.reset();
    },
    async sample(now: number): Promise<HostMetricsSample> {
      const elapsedMs = prevTs === null ? null : now - prevTs;
      prevTs = now;
      const [cpuSample, memSample, netSample, diskSamples] = await Promise.all([
        readMetric("cpu", warned, () => cpu(elapsedMs)),
        readMetric("mem", warned, mem),
        readMetric("net", warned, () => net(elapsedMs)),
        readMetric("disk", warned, () => disks.sample(now, elapsedMs)),
      ]);
      return {
        ts: now,
        cpu: cpuSample,
        mem: memSample,
        net: netSample,
        disks: diskSamples ?? [],
      };
    },
  };
}
