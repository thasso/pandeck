import { statfs } from "node:fs/promises";
import { cpus, hostname, loadavg, release, totalmem } from "node:os";
import type {
  HostCpuSample,
  HostMemSample,
  HostMetricsSample,
  HostNetSample,
} from "@assistant/shared/hostMetrics";
import { brokerExecFile } from "../spawnBroker.ts";
import {
  counterRate,
  cpuBusyPct,
  cpuTimesFromCores,
  darwinUsedBytes,
  parseDarwinPressureLevel,
  parseDarwinMount,
  parseDarwinSwapUsage,
  parseNetstatIbn,
  parseVmStat,
  selectDarwinDisks,
  type CpuTimes,
  type DiskMount,
  type NetCounters,
} from "./parsers.ts";
import { DiskSampler } from "./disks.ts";
import {
  readMetric,
  warnOnce,
  type HostMetricsSource,
  type StatFsLike,
} from "./source.ts";

/** The calls a macOS sample makes; tests substitute fixtures. */
export interface DarwinIo {
  /** Run a fixed binary without a shell; resolves with its stdout. */
  run(file: string, args: string[]): Promise<string>;
  statfs(path: string): Promise<StatFsLike>;
  cpus(): ReturnType<typeof cpus>;
  totalmem(): number;
}

const COMMAND_TIMEOUT_MS = 2_000;

const nodeIo: DarwinIo = {
  // Through the spawn broker, like every server child: a direct fork of the
  // server would stall every connection (`docs/child-processes.md`).
  async run(file, args) {
    const result = await brokerExecFile({
      file,
      args,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
      encoding: "utf8",
      maxBuffer: 256 * 1024,
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    });
    // `sysctl` exits non-zero when one of several keys is unknown but still
    // prints the others, so output wins over the exit code.
    if (result.error && !result.stdout.trim())
      throw new Error(`${file}: ${result.error.message}`);
    return result.stdout;
  },
  statfs: (path) => statfs(path),
  cpus,
  totalmem,
};

/**
 * `/` is the sealed, read-only system volume on macOS 10.15+; the user's data
 * and its free space live on the Data volume.
 */
const DATA_VOLUME = "/System/Volumes/Data";

/** What is measured when the mount table cannot be read: the Data volume. */
const DATA_ONLY: DiskMount[] = [
  { id: "data", path: DATA_VOLUME, device: null, source: "", fsType: "apfs" },
];

/**
 * The Data volume plus local volumes under `/Volumes`, from `/sbin/mount`
 * (once a minute, not per sample). Its APFS containers count once each.
 */
async function scanDarwinDisks(
  io: DarwinIo,
  onError: (err: unknown) => void,
): Promise<DiskMount[]> {
  let mountText: string;
  try {
    mountText = await io.run("/sbin/mount", []);
  } catch (err) {
    onError(err);
    return DATA_ONLY;
  }
  const disks = selectDarwinDisks(parseDarwinMount(mountText));
  return disks.some((disk) => disk.path === DATA_VOLUME)
    ? disks
    : [...DATA_ONLY, ...disks];
}

/**
 * Pure Node for CPU and disk; `vm_stat`, one `sysctl` and `netstat -ibn` for
 * memory and network — three short-lived children per sample, only while a
 * client is subscribed. Never `os.freemem()`: it counts only completely unused
 * pages, so a healthy Mac reads ~95% full.
 */
export function createDarwinSource(io: DarwinIo = nodeIo): HostMetricsSource {
  const warned = new Set<string>();
  let prevTs: number | null = null;
  let prevCpu: CpuTimes | null = null;
  let prevNet: NetCounters | null = null;
  // I/O busy needs IOKit counters no stock command prints cheaply.
  const disks = new DiskSampler({
    scan: () =>
      scanDarwinDisks(io, (err) => warnOnce("disk-list", warned, err)),
    statfs: (path) => io.statfs(path),
    onScanError: (err) => warnOnce("disk-list", warned, err),
  });

  function cpu(): HostCpuSample | null {
    const cores = io.cpus();
    const times = cpuTimesFromCores(cores);
    const prev = prevCpu;
    prevCpu = times;
    const pct = times && prev ? cpuBusyPct(prev, times) : null;
    return pct === null
      ? null
      : { pct, load1: loadavg()[0] ?? null, cores: cores.length };
  }

  async function mem(): Promise<HostMemSample | null> {
    const [vmText, sysctlText] = await Promise.all([
      io.run("/usr/bin/vm_stat", []),
      io
        .run("/usr/sbin/sysctl", [
          "-n",
          "kern.memorystatus_vm_pressure_level",
          "vm.swapusage",
        ])
        .catch(() => ""),
    ]);
    const vm = parseVmStat(vmText);
    const usedBytes = vm ? darwinUsedBytes(vm) : null;
    const totalBytes = io.totalmem();
    if (usedBytes === null || !(totalBytes > 0)) return null;
    const [pressureLine = "", ...swapLines] = sysctlText.split("\n");
    const swap = parseDarwinSwapUsage(swapLines.join("\n"));
    return {
      usedBytes: Math.min(usedBytes, totalBytes),
      totalBytes,
      swapUsedBytes: swap?.usedBytes ?? null,
      swapTotalBytes: swap?.totalBytes ?? null,
      pressure: parseDarwinPressureLevel(pressureLine),
    };
  }

  async function net(elapsedMs: number | null): Promise<HostNetSample | null> {
    // Cleared before the read: a failed `netstat` leaves nothing to diff
    // against, so the next reading primes instead of spreading two intervals'
    // worth of bytes over one.
    const prev = prevNet;
    prevNet = null;
    const counters = parseNetstatIbn(
      await io.run("/usr/sbin/netstat", ["-ibn"]),
    );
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
      platform: "darwin",
      osLabel: `macOS · Darwin ${release()}`,
      container: false,
    },
    reset() {
      prevTs = null;
      prevCpu = null;
      prevNet = null;
      disks.reset();
    },
    async sample(now: number): Promise<HostMetricsSample> {
      const elapsedMs = prevTs === null ? null : now - prevTs;
      prevTs = now;
      const [cpuSample, memSample, netSample, diskSamples] = await Promise.all([
        readMetric("cpu", warned, async () => cpu()),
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
