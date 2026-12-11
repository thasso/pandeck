import { describe, expect, it } from "vitest";
import { createDarwinSource, type DarwinIo } from "./darwinSource.ts";
import { createLinuxSource, type LinuxIo } from "./linuxSource.ts";

const NET_HEADER = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
`;
const netDev = (rx: number, tx: number) =>
  `${NET_HEADER}    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: ${rx} 1 0 0 0 0 0 0 ${tx} 1 0 0 0 0 0 0\n`;
const diskstats = (ticks: number) =>
  ` 254       0 dm-0 1 0 1 1 1 0 1 1 0 ${ticks} 1 0 0 0 0 0 0\n`;
const procStat = (busy: number, idle: number) =>
  `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\n`;
const MEMINFO = `MemTotal:       16000000 kB
MemAvailable:    4000000 kB
SwapTotal:       2000000 kB
SwapFree:        1500000 kB
`;
const ROOT_FS = { bsize: 4096, blocks: 1000, bfree: 300, bavail: 250 };

const MOUNTINFO = `65 1 254:0 / / rw,relatime shared:1 - ext4 /dev/mapper/cryptroot rw
68 65 0:25 / /run rw,nosuid,nodev shared:2 - tmpfs tmpfs rw,size=12317916k
`;

/** A queue entry that makes that read fail. */
const FAIL = "<read fails>";

/** Each path answers its queue in order, repeating the last entry. */
function linuxIo(files: Record<string, string[]>): LinuxIo {
  const queues = new Map(
    Object.entries({ "/proc/self/mountinfo": [MOUNTINFO], ...files }).map(
      ([path, list]) => [path, [...list]],
    ),
  );
  return {
    async readText(path) {
      const queue = queues.get(path);
      if (!queue) throw new Error(`ENOENT: ${path}`);
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next === FAIL) throw new Error(`EIO: ${path}`);
      return next;
    },
    statfs: async () => ROOT_FS,
    rdevOf: async () => {
      throw new Error("not a device node");
    },
  };
}

describe("createLinuxSource", () => {
  it("reports rates from the second sample on, and memory and disk at once", async () => {
    const source = await createLinuxSource(
      linuxIo({
        "/proc/stat": [procStat(100, 900), procStat(400, 1600)],
        "/proc/meminfo": [MEMINFO],
        "/proc/net/dev": [netDev(1_000, 500), netDev(31_000, 3_500)],
        "/proc/diskstats": [diskstats(10_000), diskstats(10_750)],
        "/etc/os-release": ['PRETTY_NAME="Ubuntu 24.04.1 LTS"\n'],
      }),
    );
    expect(source.host.platform).toBe("linux");
    expect(source.host.osLabel).toMatch(/^Ubuntu 24\.04\.1 LTS · Linux /);
    expect(source.host.container).toBe(false);

    const first = await source.sample(10_000);
    // No previous counters: never a fake 0.
    expect(first.cpu).toBeNull();
    expect(first.net).toBeNull();
    expect(first.disks.map((disk) => disk.busyPct)).toEqual([null]);
    expect(first.mem).toEqual({
      usedBytes: 12_000_000 * 1024,
      totalBytes: 16_000_000 * 1024,
      swapUsedBytes: 500_000 * 1024,
      swapTotalBytes: 2_000_000 * 1024,
      pressure: null,
    });

    const second = await source.sample(13_000);
    expect(second.cpu?.pct).toBeCloseTo(30);
    expect(second.net).toEqual({ rxBytesPerSec: 10_000, txBytesPerSec: 1_000 });
    expect(second.disks).toHaveLength(1);
    expect(second.disks[0]).toEqual({
      id: "254:0",
      path: "/",
      usedBytes: 700 * 4096,
      totalBytes: 1000 * 4096,
      pct: (700 / 950) * 100,
      busyPct: 25,
    });
  });

  it("forgets its counters on reset", async () => {
    const source = await createLinuxSource(
      linuxIo({
        "/proc/stat": [procStat(100, 900), procStat(400, 1600)],
        "/proc/meminfo": [MEMINFO],
        "/proc/net/dev": [netDev(1, 1)],
        "/proc/diskstats": [diskstats(1)],
      }),
    );
    await source.sample(0);
    source.reset();
    expect((await source.sample(3_000)).cpu).toBeNull();
  });

  it("hides only the metric whose file fails", async () => {
    const source = await createLinuxSource(
      linuxIo({
        "/proc/stat": [procStat(100, 900), procStat(400, 1600)],
        "/proc/meminfo": [MEMINFO],
      }),
    );
    await source.sample(0);
    const sample = await source.sample(3_000);
    expect(sample.cpu?.pct).toBeCloseTo(30);
    expect(sample.mem).not.toBeNull();
    expect(sample.net).toBeNull();
    expect(sample.disks[0]?.busyPct).toBeNull();
    expect(sample.disks[0]?.pct).toBeCloseTo((700 / 950) * 100);
  });

  it("reports a limited container's own CPU and memory", async () => {
    const source = await createLinuxSource(
      linuxIo({
        "/sys/fs/cgroup/cpu.max": ["200000 100000\n"],
        "/sys/fs/cgroup/memory.max": ["4294967296\n"],
        "/sys/fs/cgroup/cpu.stat": [
          "usage_usec 1000000\n",
          "usage_usec 4000000\n",
        ],
        "/sys/fs/cgroup/memory.current": ["2147483648\n"],
        "/sys/fs/cgroup/memory.stat": ["inactive_file 1073741824\n"],
        "/proc/meminfo": [MEMINFO],
      }),
    );
    expect(source.host.container).toBe(true);
    await source.sample(0);
    const sample = await source.sample(3_000);
    // 3 s of CPU over 3 s on a 2-core quota.
    expect(sample.cpu).toMatchObject({ pct: 50, cores: 2 });
    expect(sample.mem).toEqual({
      usedBytes: 1073741824,
      totalBytes: 4294967296,
      swapUsedBytes: null,
      swapTotalBytes: null,
      pressure: null,
    });
  });
});

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                3604.
Pages active:                            415134.
Pages inactive:                          410870.
Pages wired down:                        188717.
Pages purgeable:                          11429.
File-backed pages:                       318125.
Anonymous pages:                         510829.
Pages occupied by compressor:            293424.
`;
const MOUNT = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
/dev/disk5s1 on /Volumes/Backup (apfs, local, nodev, nosuid, journaled, noowners)
`;
const netstat = (rx: number, tx: number) =>
  `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        2148325     0  714542245  2148325     0  714542245     0
en0        1500  <Link#11>   3c:a6:f6:11:22:33  41925066     0 ${rx} 13719232     0 ${tx}     0
`;
const core = (user: number, idle: number) => ({
  model: "Apple M3",
  speed: 0,
  times: { user, nice: 0, sys: 0, idle, irq: 0 },
});

describe("rates after a failed read", () => {
  it("primes again instead of spreading two intervals over one", async () => {
    const source = await createLinuxSource(
      linuxIo({
        "/sys/fs/cgroup/cpu.max": ["200000 100000\n"],
        "/sys/fs/cgroup/memory.max": ["4294967296\n"],
        "/sys/fs/cgroup/memory.current": ["1\n"],
        "/sys/fs/cgroup/cpu.stat": [
          "usage_usec 0\n",
          FAIL,
          "usage_usec 6000000\n",
          "usage_usec 9000000\n",
        ],
        "/proc/meminfo": [MEMINFO],
        "/proc/net/dev": [
          netDev(0, 0),
          FAIL,
          netDev(60_000, 6_000),
          netDev(90_000, 9_000),
        ],
      }),
    );
    await source.sample(0);
    const failed = await source.sample(3_000);
    expect(failed.cpu).toBeNull();
    expect(failed.net).toBeNull();
    // Counters moved over 6 s; dividing that by the last 3 s would double it.
    const recovered = await source.sample(6_000);
    expect(recovered.cpu).toBeNull();
    expect(recovered.net).toBeNull();
    const steady = await source.sample(9_000);
    expect(steady.cpu?.pct).toBeCloseTo(50);
    expect(steady.net).toEqual({ rxBytesPerSec: 10_000, txBytesPerSec: 1_000 });
  });
});

describe("createDarwinSource", () => {
  it("samples with vm_stat, sysctl and netstat, never os.freemem", async () => {
    const calls: string[] = [];
    const cpuReadings = [
      [core(100, 900), core(100, 900)],
      [core(250, 1050), core(250, 1050)],
    ];
    const netReadings = [netstat(1_000, 2_000), netstat(7_000, 2_600)];
    const io: DarwinIo = {
      async run(file, args) {
        calls.push([file, ...args].join(" "));
        if (file === "/usr/bin/vm_stat") return VM_STAT;
        if (file === "/usr/sbin/sysctl")
          return "2\ntotal = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)\n";
        if (file === "/usr/sbin/netstat") return netReadings.shift()!;
        if (file === "/sbin/mount") return MOUNT;
        throw new Error(`unexpected ${file}`);
      },
      statfs: async (path) => {
        expect(["/System/Volumes/Data", "/Volumes/Backup"]).toContain(path);
        return { bsize: 4096, blocks: 1000, bfree: 500, bavail: 500 };
      },
      cpus: () => cpuReadings.shift()!,
      totalmem: () => 32 * 1024 ** 3,
    };
    const source = createDarwinSource(io);
    expect(source.host.platform).toBe("darwin");

    const first = await source.sample(0);
    expect(first.cpu).toBeNull();
    expect(first.net).toBeNull();
    const second = await source.sample(3_000);

    expect(second.cpu).toMatchObject({ pct: 50, cores: 2 });
    expect(second.mem).toEqual({
      usedBytes: (510829 - 11429 + 188717 + 293424) * 16384,
      totalBytes: 32 * 1024 ** 3,
      swapUsedBytes: 1024 ** 3,
      swapTotalBytes: 2 * 1024 ** 3,
      pressure: "warn",
    });
    expect(second.net).toEqual({ rxBytesPerSec: 2_000, txBytesPerSec: 200 });
    expect(second.disks).toEqual([
      expect.objectContaining({
        id: "apfs:disk3",
        path: "/System/Volumes/Data",
        pct: 50,
        busyPct: null,
      }),
      expect.objectContaining({ id: "apfs:disk5", path: "/Volumes/Backup" }),
    ]);
    expect(calls).toContain(
      "/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level vm.swapusage",
    );
    expect(calls).toContain("/usr/sbin/netstat -ibn");
    // The volume list is read once, not per sample.
    expect(calls.filter((call) => call === "/sbin/mount")).toHaveLength(1);
  });

  it("measures the Data volume when the mount table cannot be read", async () => {
    const io: DarwinIo = {
      async run(file) {
        if (file === "/usr/bin/vm_stat") return VM_STAT;
        throw new Error(`${file}: not permitted`);
      },
      statfs: async (path) => {
        expect(path).toBe("/System/Volumes/Data");
        return { bsize: 4096, blocks: 1000, bfree: 500, bavail: 500 };
      },
      cpus: () => [core(1, 1)],
      totalmem: () => 32 * 1024 ** 3,
    };
    const sample = await createDarwinSource(io).sample(0);
    expect(sample.disks).toEqual([
      expect.objectContaining({ path: "/System/Volumes/Data", pct: 50 }),
    ]);
  });

  it("primes network again after a failed netstat", async () => {
    const readings = [
      netstat(0, 0),
      null,
      netstat(60_000, 6_000),
      netstat(90_000, 9_000),
    ];
    const io: DarwinIo = {
      async run(file) {
        if (file !== "/usr/sbin/netstat") throw new Error("unused");
        const next = readings.shift();
        if (!next) throw new Error("netstat: timed out");
        return next;
      },
      statfs: async () => {
        throw new Error("ENOENT");
      },
      cpus: () => [core(1, 1)],
      totalmem: () => 32 * 1024 ** 3,
    };
    const source = createDarwinSource(io);
    await source.sample(0);
    expect((await source.sample(3_000)).net).toBeNull();
    expect((await source.sample(6_000)).net).toBeNull();
    expect((await source.sample(9_000)).net).toEqual({
      rxBytesPerSec: 10_000,
      txBytesPerSec: 1_000,
    });
  });

  it("keeps memory without the sysctl extras", async () => {
    const io: DarwinIo = {
      async run(file) {
        if (file === "/usr/bin/vm_stat") return VM_STAT;
        throw new Error("sysctl: unknown oid");
      },
      statfs: async () => {
        throw new Error("ENOENT");
      },
      cpus: () => [core(1, 1)],
      totalmem: () => 32 * 1024 ** 3,
    };
    const sample = await createDarwinSource(io).sample(0);
    expect(sample.mem).toMatchObject({
      swapUsedBytes: null,
      pressure: null,
    });
    expect(sample.net).toBeNull();
    expect(sample.disks).toEqual([]);
  });
});
