/**
 * Pure parsers for the text the host-metrics sources read. Each takes the raw
 * file or command output and returns counters or null; rates and percentages
 * come from two readings in the sources. Kept free of I/O so the macOS ones
 * are covered by fixtures on Linux (`docs/host-metrics.md`).
 */

// ---------------------------------------------------------------- Linux /proc

export interface CpuTimes {
  /** Idle + iowait jiffies. */
  idle: number;
  /** Every jiffy counted, idle included. */
  total: number;
}

/** The aggregate `cpu` line of `/proc/stat`. */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split("\n").find((row) => /^cpu\s/.test(row));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 4 || fields.some((value) => !Number.isFinite(value)))
    return null;
  // user nice system idle iowait irq softirq steal guest guest_nice. Guest time
  // is already inside user/nice, so it is not added twice.
  const [
    user,
    nice,
    system,
    idle,
    iowait = 0,
    irq = 0,
    softirq = 0,
    steal = 0,
  ] = fields as [number, number, number, number, ...number[]];
  return {
    idle: idle + iowait,
    total: user + nice + system + idle + iowait + irq + softirq + steal,
  };
}

/** Busy share between two readings, 0–100; null when no time passed. */
export function cpuBusyPct(prev: CpuTimes, next: CpuTimes): number | null {
  const total = next.total - prev.total;
  if (!(total > 0)) return null;
  const idle = next.idle - prev.idle;
  return clampPct((1 - idle / total) * 100);
}

export interface MemInfo {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
}

/** `/proc/meminfo`; null without `MemTotal` and `MemAvailable` (kernel < 3.14). */
export function parseMeminfo(text: string): MemInfo | null {
  const kb = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)(?:\s+kB)?\s*$/.exec(line);
    if (match) kb.set(match[1]!, Number(match[2]) * 1024);
  }
  const total = kb.get("MemTotal");
  const available = kb.get("MemAvailable");
  if (total === undefined || available === undefined) return null;
  return {
    totalBytes: total,
    availableBytes: available,
    swapTotalBytes: kb.get("SwapTotal") ?? null,
    swapFreeBytes: kb.get("SwapFree") ?? null,
  };
}

export interface NetCounters {
  rxBytes: number;
  txBytes: number;
}

/**
 * Interfaces whose bytes are not the machine's own traffic: loopback, the
 * container bridges and veth pairs (counted again on the uplink), and tunnels,
 * whose payload the physical NIC already carried once, encrypted.
 */
const VIRTUAL_LINUX_INTERFACE =
  /^(lo|docker|veth|br-|virbr|cni|flannel|cali|vxlan|tailscale|wg|wt\d|tun|zt)/;

/** Summed rx/tx bytes over the physical interfaces in `/proc/net/dev`. */
export function parseNetDev(text: string): NetCounters | null {
  let rxBytes = 0;
  let txBytes = 0;
  let seen = false;
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (!name || name.includes("|") || VIRTUAL_LINUX_INTERFACE.test(name))
      continue;
    const fields = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
      .map(Number);
    // rx: bytes packets errs drop fifo frame compressed multicast; tx: bytes …
    const rx = fields[0];
    const tx = fields[8];
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    rxBytes += rx!;
    txBytes += tx!;
    seen = true;
  }
  return seen ? { rxBytes, txBytes } : null;
}

/**
 * Milliseconds the block device `major:minor` spent doing I/O (`io_ticks`, the
 * 10th statistic of `/proc/diskstats`); null when it is not listed.
 */
export function parseDiskstatsIoTicks(
  text: string,
  major: number,
  minor: number,
): number | null {
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 13) continue;
    if (Number(fields[0]) !== major || Number(fields[1]) !== minor) continue;
    const ticks = Number(fields[12]);
    return Number.isFinite(ticks) ? ticks : null;
  }
  return null;
}

/** Linux `dev_t` split the way glibc's `major()`/`minor()` do. */
export function linuxDeviceNumbers(dev: bigint): {
  major: number;
  minor: number;
} {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return { major: Number(major), minor: Number(minor) };
}

// ------------------------------------------------------------- disks

/** A disk to measure: where to `statfs`, and which block device to time. */
export interface DiskMount {
  /** Dedupe key and wire id (`HostDiskSample.id`). */
  id: string;
  /** The shortest mount point of this filesystem. */
  path: string;
  /** `major:minor` for `/proc/diskstats`; null when not a block device. */
  device: { major: number; minor: number } | null;
  /** The mount source, e.g. `/dev/mapper/cryptroot` or `pool/data`. */
  source: string;
  fsType: string;
}

export interface MountinfoEntry {
  major: number;
  minor: number;
  mountPoint: string;
  fsType: string;
  source: string;
}

/** `\040` and friends: mountinfo escapes space, tab, newline and backslash. */
function unescapeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(parseInt(octal, 8)),
  );
}

/** `/proc/self/mountinfo`, one entry per mount. */
export function parseMountinfo(text: string): MountinfoEntry[] {
  const entries: MountinfoEntry[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(" ");
    // id parent major:minor root mountpoint options [optional…] - type source super
    const dash = fields.indexOf("-", 6);
    if (dash < 0 || fields.length < dash + 3) continue;
    const [major, minor] = (fields[2] ?? "").split(":").map(Number);
    if (!Number.isInteger(major) || !Number.isInteger(minor)) continue;
    entries.push({
      major: major!,
      minor: minor!,
      mountPoint: unescapeMountPath(fields[4] ?? ""),
      fsType: fields[dash + 1]!,
      source: unescapeMountPath(fields[dash + 2]!),
    });
  }
  return entries;
}

/**
 * Filesystems that hold data on a local disk. Everything else — tmpfs,
 * overlay, squashfs, the kernel's virtual filesystems, FUSE helpers — is not a
 * disk, and network filesystems (nfs, cifs, sshfs) are left out because a hung
 * server can block `statfs` indefinitely.
 */
const LOCAL_DISK_FS = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "bcachefs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "hfsplus",
]);

/** Kernel and container plumbing that may carry a real filesystem's mount. */
const PLUMBING_PATH =
  /^\/(proc|sys|dev|run\/(user|credentials|containerd|docker|netns))(\/|$)/;

/**
 * The disks among Linux mounts: each filesystem once, at its shortest mount
 * point (bind mounts, Docker volumes and btrfs subvolumes repeat one
 * filesystem). btrfs subvolumes carry anonymous `0:N` numbers and ZFS datasets
 * share their pool's space, so those dedupe by source device and pool.
 */
export function selectLinuxDisks(
  entries: readonly MountinfoEntry[],
): DiskMount[] {
  const byId = new Map<string, DiskMount>();
  for (const entry of entries) {
    if (!LOCAL_DISK_FS.has(entry.fsType)) continue;
    if (PLUMBING_PATH.test(entry.mountPoint)) continue;
    const id =
      entry.fsType === "zfs"
        ? `zfs:${entry.source.split("/")[0]}`
        : entry.major === 0 && entry.source.startsWith("/dev/")
          ? entry.source
          : `${entry.major}:${entry.minor}`;
    const candidate: DiskMount = {
      id,
      path: entry.mountPoint,
      device:
        entry.major === 0 ? null : { major: entry.major, minor: entry.minor },
      source: entry.source,
      fsType: entry.fsType,
    };
    const kept = byId.get(id);
    if (!kept || shorterPath(candidate.path, kept.path))
      byId.set(
        id,
        kept?.device && !candidate.device
          ? { ...candidate, device: kept.device }
          : candidate,
      );
  }
  return orderDisks([...byId.values()], "/");
}

function shorterPath(a: string, b: string): boolean {
  return a.length !== b.length ? a.length < b.length : a < b;
}

/** The system disk first, then by mount point. */
function orderDisks(disks: DiskMount[], system: string): DiskMount[] {
  return disks.sort((a, b) =>
    a.path === system
      ? -1
      : b.path === system
        ? 1
        : a.path.localeCompare(b.path),
  );
}

export interface DarwinMountEntry {
  device: string;
  mountPoint: string;
  fsType: string;
  flags: string[];
}

/** `/sbin/mount`: `/dev/disk3s5 on /System/Volumes/Data (apfs, local, …)`. */
export function parseDarwinMount(text: string): DarwinMountEntry[] {
  const entries: DarwinMountEntry[] = [];
  for (const line of text.split("\n")) {
    const match = /^(.+?) on (.+) \(([^)]*)\)\s*$/.exec(line);
    if (!match) continue;
    const [fsType = "", ...flags] = match[3]!.split(",").map((f) => f.trim());
    entries.push({ device: match[1]!, mountPoint: match[2]!, fsType, flags });
  }
  return entries;
}

const DARWIN_DATA_VOLUME = "/System/Volumes/Data";
const DARWIN_DISK_FS = new Set([
  "apfs",
  "hfs",
  "msdos",
  "exfat",
  "ntfs",
  "ufsd_NTFS",
]);

/**
 * The disks among macOS mounts: the Data volume plus local volumes under
 * `/Volumes`. APFS volumes share their container's space, so a container is
 * one disk (`/dev/disk3s5` → `disk3`), shown at its Data volume or its
 * shortest mount point. System volumes (Preboot, VM, Update, Recovery), Time
 * Machine snapshots, hidden (`nobrowse`) and network mounts are left out.
 */
export function selectDarwinDisks(
  entries: readonly DarwinMountEntry[],
): DiskMount[] {
  const byId = new Map<string, DiskMount>();
  for (const entry of entries) {
    const isData = entry.mountPoint === DARWIN_DATA_VOLUME;
    if (!isData) {
      if (!entry.mountPoint.startsWith("/Volumes/")) continue;
      if (!entry.flags.includes("local") || entry.flags.includes("nobrowse"))
        continue;
      if (entry.mountPoint.includes("com.apple.")) continue;
    }
    if (!DARWIN_DISK_FS.has(entry.fsType)) continue;
    const disk = /^\/dev\/(disk\d+)(s\d+)*$/.exec(entry.device);
    if (!disk) continue;
    const id = entry.fsType === "apfs" ? `apfs:${disk[1]}` : entry.device;
    const candidate: DiskMount = {
      id,
      path: entry.mountPoint,
      device: null,
      source: entry.device,
      fsType: entry.fsType,
    };
    const kept = byId.get(id);
    if (
      !kept ||
      (kept.path !== DARWIN_DATA_VOLUME &&
        (isData || shorterPath(candidate.path, kept.path)))
    )
      byId.set(id, candidate);
  }
  return orderDisks([...byId.values()], DARWIN_DATA_VOLUME);
}

// -------------------------------------------------------------- cgroup v2

/** `usage_usec` from a cgroup v2 `cpu.stat`. */
export function parseCgroupCpuUsageUsec(text: string): number | null {
  const match = /^usage_usec\s+(\d+)\s*$/m.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * Cores a cgroup v2 `cpu.max` grants (`quota period`, or `max period`); null
 * when unlimited.
 */
export function parseCgroupCpuMax(text: string): number | null {
  const [quota, period] = text.trim().split(/\s+/);
  if (!quota || quota === "max") return null;
  const cores = Number(quota) / Number(period ?? 100_000);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
}

/** A cgroup v2 byte limit (`memory.max`); null when `max` or unreadable. */
export function parseCgroupBytes(text: string): number | null {
  const value = text.trim();
  if (!value || value === "max") return null;
  const bytes = Number(value);
  return Number.isFinite(bytes) ? bytes : null;
}

/** One counter from a cgroup v2 `memory.stat`. */
export function parseCgroupMemoryStat(
  text: string,
  key: string,
): number | null {
  for (const line of text.split("\n")) {
    const [name, value] = line.trim().split(/\s+/);
    if (name === key) {
      const bytes = Number(value);
      return Number.isFinite(bytes) ? bytes : null;
    }
  }
  return null;
}

// ------------------------------------------------------------------ macOS

/** `os.cpus()` times summed over every core, as the `/proc/stat` shape. */
export function cpuTimesFromCores(
  cores: readonly {
    times: {
      user: number;
      nice: number;
      sys: number;
      idle: number;
      irq: number;
    };
  }[],
): CpuTimes | null {
  if (cores.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

export interface VmStat {
  pageSize: number;
  /** Counters by label, in pages (`Pages wired down` → `wired down`). */
  pages: Map<string, number>;
}

/** `vm_stat`: the page size from its header plus every page counter. */
export function parseVmStat(text: string): VmStat | null {
  const header = /page size of (\d+) bytes/.exec(text);
  if (!header) return null;
  const pages = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (!match) continue;
    const label = match[1]!.trim().replace(/^Pages\s+/, "");
    pages.set(label, Number(match[2]));
  }
  return { pageSize: Number(header[1]), pages };
}

/**
 * Memory in use the way Activity Monitor counts it: app memory (anonymous
 * pages less purgeable) + wired + compressed. Free and file-backed cache are
 * not "used" — which is why `os.freemem()` (free pages only) reads ~95% full.
 */
export function darwinUsedBytes(vm: VmStat): number | null {
  const page = (label: string) => vm.pages.get(label);
  const wired = page("wired down");
  const compressed = page("occupied by compressor");
  if (wired === undefined || compressed === undefined) return null;
  const purgeable = page("purgeable") ?? 0;
  const anonymous = page("Anonymous pages");
  let app: number;
  if (anonymous !== undefined) app = anonymous - purgeable;
  else {
    // Before `Anonymous pages` existed: active + inactive + speculative less
    // the file-backed share.
    const active = page("active");
    const inactive = page("inactive");
    if (active === undefined || inactive === undefined) return null;
    app =
      active +
      inactive +
      (page("speculative") ?? 0) -
      purgeable -
      (page("File-backed pages") ?? 0);
  }
  return (Math.max(0, app) + wired + compressed) * vm.pageSize;
}

/** `sysctl -n kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical. */
export function parseDarwinPressureLevel(
  text: string,
): "normal" | "warn" | "critical" | null {
  const level = Number(text.trim());
  if (level === 1) return "normal";
  if (level === 2) return "warn";
  if (level === 4) return "critical";
  return null;
}

/** `sysctl -n vm.swapusage`: `total = 2048.00M  used = 1035.25M  free = …`. */
export function parseDarwinSwapUsage(
  text: string,
): { totalBytes: number; usedBytes: number } | null {
  const read = (key: string) => {
    const match = new RegExp(`${key}\\s*=\\s*([\\d.]+)([KMGT]?)`).exec(text);
    if (!match) return null;
    const scale = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[
      match[2] as "" | "K" | "M" | "G" | "T"
    ];
    return Number(match[1]) * scale;
  };
  const totalBytes = read("total");
  const usedBytes = read("used");
  if (totalBytes === null || usedBytes === null) return null;
  return { totalBytes, usedBytes };
}

/**
 * `netstat -ibn`: summed `Ibytes`/`Obytes` over the `en*` interfaces' Link
 * rows (one per interface; the address rows repeat the same counters). The
 * columns are found by header name, counted from the END: the Address column
 * is blank for some interfaces, which shifts everything left of the counters.
 */
export function parseNetstatIbn(text: string): NetCounters | null {
  const lines = text.split("\n").filter((line) => line.trim());
  const header = lines[0]?.trim().split(/\s+/) ?? [];
  const ibytes = header.indexOf("Ibytes") - header.length;
  const obytes = header.indexOf("Obytes") - header.length;
  if (ibytes >= 0 || obytes >= 0 || header[0] !== "Name") return null;
  let rxBytes = 0;
  let txBytes = 0;
  let seen = false;
  for (const line of lines.slice(1)) {
    const fields = line.trim().split(/\s+/);
    const name = fields[0]?.replace(/\*$/, "") ?? "";
    if (!/^en\d+$/.test(name) || !fields[2]?.startsWith("<Link#")) continue;
    const rx = Number(fields.at(ibytes));
    const tx = Number(fields.at(obytes));
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    rxBytes += rx;
    txBytes += tx;
    seen = true;
  }
  return seen ? { rxBytes, txBytes } : null;
}

// ------------------------------------------------------------------ shared

/** Bytes per second between two counters; null on a reset or no elapsed time. */
export function counterRate(
  prev: number,
  next: number,
  elapsedMs: number,
): number | null {
  if (!(elapsedMs > 0) || next < prev) return null;
  return ((next - prev) * 1000) / elapsedMs;
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}
