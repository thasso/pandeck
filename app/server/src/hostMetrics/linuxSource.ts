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
  parseDiskstatsIoTicks,
  parseMeminfo,
  parseNetDev,
  parseProcStat,
  type CpuTimes,
  type NetCounters,
} from "./parsers.ts";
import {
  diskSpace,
  readMetric,
  type HostMetricsSource,
  type StatFsLike,
} from "./source.ts";

/** The file system calls a Linux sample makes; tests substitute fixtures. */
export interface LinuxIo {
  readText(path: string): Promise<string>;
  statfs(path: string): Promise<StatFsLike>;
  /** `st_dev` of a path, as `stat(path, { bigint: true })` reports it. */
  deviceOf(path: string): Promise<bigint>;
}

const nodeIo: LinuxIo = {
  readText: (path) => readFile(path, "utf8"),
  statfs: (path) => statfs(path),
  deviceOf: async (path) => (await stat(path, { bigint: true })).dev,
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

/** Reads `/proc`, `/sys/fs/cgroup` and `statfs('/')`; never starts a process. */
export async function createLinuxSource(
  io: LinuxIo = nodeIo,
): Promise<HostMetricsSource> {
  const [limits, label, rootDevice] = await Promise.all([
    cgroupLimits(io),
    osLabel(io),
    io
      .deviceOf("/")
      .then(linuxDeviceNumbers)
      .catch(() => null),
  ]);
  const warned = new Set<string>();
  let prevTs: number | null = null;
  let prevCpu: CpuTimes | null = null;
  let prevCgroupUsec: number | null = null;
  let prevNet: NetCounters | null = null;
  let prevIoTicks: number | null = null;

  // `/proc/stat` covers every CPU, and so does the load average.
  const machineCores = cpus().length || availableParallelism();

  async function cpu(elapsedMs: number | null): Promise<HostCpuSample | null> {
    const load1 = loadavg()[0] ?? null;
    if (limits) {
      const usec = parseCgroupCpuUsageUsec(
        await io.readText(`${CGROUP}/cpu.stat`),
      );
      const prev = prevCgroupUsec;
      prevCgroupUsec = usec;
      const cores = limits.cores ?? machineCores;
      if (usec === null || prev === null || !elapsedMs || usec < prev)
        return null;
      const pct = clampPct(((usec - prev) / 1000 / elapsedMs / cores) * 100);
      return { pct, load1, cores };
    }
    const times = parseProcStat(await io.readText("/proc/stat"));
    const prev = prevCpu;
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
    const counters = parseNetDev(await io.readText("/proc/net/dev"));
    const prev = prevNet;
    prevNet = counters;
    if (!counters || !prev || !elapsedMs) return null;
    const rx = counterRate(prev.rxBytes, counters.rxBytes, elapsedMs);
    const tx = counterRate(prev.txBytes, counters.txBytes, elapsedMs);
    if (rx === null || tx === null) return null;
    return { rxBytesPerSec: rx, txBytesPerSec: tx };
  }

  async function diskBusy(elapsedMs: number | null): Promise<number | null> {
    if (!rootDevice) return null;
    const ticks = parseDiskstatsIoTicks(
      await io.readText("/proc/diskstats"),
      rootDevice.major,
      rootDevice.minor,
    );
    const prev = prevIoTicks;
    prevIoTicks = ticks;
    if (ticks === null || prev === null || !elapsedMs || ticks < prev)
      return null;
    return clampPct(((ticks - prev) / elapsedMs) * 100);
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
      prevIoTicks = null;
    },
    async sample(now: number): Promise<HostMetricsSample> {
      const elapsedMs = prevTs === null ? null : now - prevTs;
      prevTs = now;
      const [cpuSample, memSample, netSample, busy, space] = await Promise.all([
        readMetric("cpu", warned, () => cpu(elapsedMs)),
        readMetric("mem", warned, mem),
        readMetric("net", warned, () => net(elapsedMs)),
        readMetric("disk-busy", warned, () => diskBusy(elapsedMs)),
        readMetric("disk", warned, () => io.statfs("/")),
      ]);
      return {
        ts: now,
        cpu: cpuSample,
        mem: memSample,
        net: netSample,
        disk: space ? diskSpace("/", space, busy) : null,
      };
    },
  };
}
