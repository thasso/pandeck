import { describe, expect, it } from "vitest";
import {
  counterRate,
  cpuBusyPct,
  cpuTimesFromCores,
  darwinUsedBytes,
  linuxDeviceNumbers,
  parseCgroupBytes,
  parseCgroupCpuMax,
  parseCgroupCpuUsageUsec,
  parseCgroupMemoryStat,
  parseDarwinPressureLevel,
  parseDarwinSwapUsage,
  parseDiskstatsIoTicks,
  parseMeminfo,
  parseNetDev,
  parseNetstatIbn,
  parseProcStat,
  parseVmStat,
} from "./parsers.ts";

// Captured on a Linux devbox (kernel 6.18), trimmed.
const PROC_STAT = `cpu  1115614052 501076422 645970993 12554065674 42442405 37080740 28996164 0 0 0
cpu0 46347519 19836769 26633365 521028910 2001730 1491636 4582226 0 0 0
cpu1 46351407 19951159 26546997 524585108 1832567 1427881 1295919 0 0 0
intr 123 0 0
ctxt 987654321
btime 1765000000
`;

const MEMINFO = `MemTotal:       49271652 kB
MemFree:        27252908 kB
MemAvailable:   36521016 kB
Buffers:          419504 kB
Cached:          2139656 kB
SwapCached:            0 kB
SwapTotal:       8388604 kB
SwapFree:        7864316 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
`;

const NET_DEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 3365472758085 5902524974    0    0    0     0          0         0 3365472758085 5902524974    0    0    0     0       0          0
enp6s0: 2120842663997 5915911829    0    8    8     0          0   3116165 870262637527 4643296052    0    0    0     0       0          0
wlp5s0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
docker0: 33701035954 49813135    0    0    0     0          0         0 72010926675 51996941    0 2333    0     0       0          0
tailscale0: 285960978088 2497994785    0    0    0     0          0         0 258234018596 3094754205    0 8377774    0     0       0          0
   wt0: 296072292 1254527    0    0    0     0          0         0 5356176836 4206723    0    0    0     0       0          0
br-11073fe8bc79: 4755025   87187    0    0    0     0          0         0 3506602381   73165    0    2    0     0       0          0
vethd400bab: 5975643   87187    0    0    0     0          0         0 3506609179   73228    0    0    0     0       0          0
virbr0:    1000      10    0    0    0     0          0         0     2000      20    0    0    0     0       0          0
`;

const DISKSTATS = ` 259       0 nvme1n1 1117258388 343266302 22238251165 116026756 697242018 785174041 45224169392 3051850754 0 354345386 3287328303 0 0 0 0 36007121 119450791
 259       1 nvme1n1p1 1024674691 310871021 21238402077 98862806 622688529 689457622 43752888808 2829974327 0 373573420 2928837134 0 0 0 0 0 0
   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
 254       0 dm-0 1335545355 0 21238396082 245350276 1312146105 0 43752888808 311620472 0 405220272 556970748 0 0 0 0 0 0
`;

// macOS 14 on Apple Silicon (16 KB pages).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                3604.
Pages active:                            415134.
Pages inactive:                          410870.
Pages speculative:                         2950.
Pages throttled:                              0.
Pages wired down:                        188717.
Pages purgeable:                          11429.
"Translation faults":                1395405953.
Pages copy-on-write:                   58620218.
Pages zero filled:                    708617474.
Pages reactivated:                    233626655.
Pages purged:                          26624296.
File-backed pages:                       318125.
Anonymous pages:                         510829.
Pages stored in compressor:             1134213.
Pages occupied by compressor:            293424.
Decompressions:                       230474466.
Compressions:                         275373011.
Pageins:                               28553609.
Pageouts:                                467398.
Swapins:                                2337766.
Swapouts:                               2789929.
`;

const NETSTAT_IBN = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        2148325     0  714542245  2148325     0  714542245     0
lo0        16384 127           127.0.0.1         2148325     -  714542245  2148325     -  714542245     -
lo0        16384 ::1/128     ::1                 2148325     -  714542245  2148325     -  714542245     -
gif0*      1280  <Link#2>                              0     0          0        0     0          0     0
anpi0      1500  <Link#4>    6e:7e:67:aa:bb:01         0     0          0        0     0          0     0
en3        1500  <Link#7>    6e:7e:67:aa:bb:e1         0     0          0        0     0          0     0
en0        1500  <Link#11>   3c:a6:f6:11:22:33  41925066     0 52466359296 13719232     0 2938713094     0
en0        1500  fe80::1c7b: fe80:b::1c7b:7c4c: 41925066     - 52466359296 13719232     - 2938713094     -
en0        1500  192.168.178   192.168.178.37   41925066     - 52466359296 13719232     - 2938713094     -
en1        1500  <Link#8>    36:b0:4e:aa:bb:c0         0     0          0        0     0          0     0
bridge0    1500  <Link#10>   36:b0:4e:aa:bb:c0       900     0     900000      900     0     900000     0
utun0      1380  <Link#12>                            50     0       4400       88     0       9000     0
en5*       1500  <Link#20>   ac:de:48:00:11:22       100     0      20000       50     0       5000     0
en6        1500  <Link#21>                             7     0        700        3     0        300     0
`;

describe("Linux /proc parsers", () => {
  it("reads the aggregate cpu line, counting iowait as idle", () => {
    expect(parseProcStat(PROC_STAT)).toEqual({
      idle: 12554065674 + 42442405,
      total:
        1115614052 +
        501076422 +
        645970993 +
        12554065674 +
        42442405 +
        37080740 +
        28996164,
    });
    expect(parseProcStat("intr 1 2 3\n")).toBeNull();
  });

  it("derives busy share from two cpu readings", () => {
    expect(
      cpuBusyPct({ idle: 100, total: 200 }, { idle: 160, total: 400 }),
    ).toBe(70);
    expect(cpuBusyPct({ idle: 1, total: 2 }, { idle: 1, total: 2 })).toBeNull();
  });

  it("reads MemTotal, MemAvailable and swap in bytes", () => {
    expect(parseMeminfo(MEMINFO)).toEqual({
      totalBytes: 49271652 * 1024,
      availableBytes: 36521016 * 1024,
      swapTotalBytes: 8388604 * 1024,
      swapFreeBytes: 7864316 * 1024,
    });
    expect(parseMeminfo("MemTotal: 1 kB\nMemFree: 1 kB\n")).toBeNull();
  });

  it("sums physical interfaces only", () => {
    // lo, docker0, tailscale0, wt0, br-*, veth*, virbr0 are all skipped.
    expect(parseNetDev(NET_DEV)).toEqual({
      rxBytes: 2120842663997,
      txBytes: 870262637527,
    });
    expect(parseNetDev(NET_DEV.split("\n").slice(0, 3).join("\n"))).toBeNull();
  });

  it("reads io_ticks for the device backing / by major:minor", () => {
    expect(parseDiskstatsIoTicks(DISKSTATS, 254, 0)).toBe(405220272);
    expect(parseDiskstatsIoTicks(DISKSTATS, 259, 1)).toBe(373573420);
    expect(parseDiskstatsIoTicks(DISKSTATS, 8, 0)).toBeNull();
  });

  it("splits a dev_t the way glibc does", () => {
    // `stat -c %D /` printed fe00: device-mapper 254:0.
    expect(linuxDeviceNumbers(0xfe00n)).toEqual({ major: 254, minor: 0 });
    // nvme0n1p1, 259:1.
    expect(linuxDeviceNumbers(0x10301n)).toEqual({ major: 259, minor: 1 });
    // A minor above 255 spills into the high bits.
    expect(linuxDeviceNumbers(0x1000301n)).toEqual({
      major: 3,
      minor: 0x1001,
    });
  });
});

describe("cgroup v2 parsers", () => {
  it("reads cpu.stat usage and the cpu.max quota", () => {
    expect(
      parseCgroupCpuUsageUsec(
        "usage_usec 81234567\nuser_usec 60000000\nsystem_usec 21234567\n",
      ),
    ).toBe(81234567);
    expect(parseCgroupCpuMax("200000 100000\n")).toBe(2);
    expect(parseCgroupCpuMax("50000 100000")).toBe(0.5);
    expect(parseCgroupCpuMax("max 100000\n")).toBeNull();
  });

  it("reads byte limits and memory.stat counters", () => {
    expect(parseCgroupBytes("4294967296\n")).toBe(4294967296);
    expect(parseCgroupBytes("max\n")).toBeNull();
    expect(
      parseCgroupMemoryStat(
        "anon 1000\nfile 5000\nactive_file 2000\ninactive_file 3000\n",
        "inactive_file",
      ),
    ).toBe(3000);
    expect(parseCgroupMemoryStat("anon 1\n", "inactive_file")).toBeNull();
  });
});

describe("macOS parsers", () => {
  it("sums os.cpus() times over every core", () => {
    const core = (user: number, idle: number) => ({
      times: { user, nice: 0, sys: 10, idle, irq: 0 },
    });
    expect(cpuTimesFromCores([core(30, 60), core(20, 70)])).toEqual({
      idle: 130,
      total: 200,
    });
    expect(cpuTimesFromCores([])).toBeNull();
  });

  it("reads vm_stat's page size and counters", () => {
    const vm = parseVmStat(VM_STAT);
    expect(vm?.pageSize).toBe(16384);
    expect(vm?.pages.get("wired down")).toBe(188717);
    expect(vm?.pages.get("Anonymous pages")).toBe(510829);
    expect(vm?.pages.get("Translation faults")).toBe(1395405953);
    expect(parseVmStat("Pages free: 1.\n")).toBeNull();
  });

  it("counts used memory as app + wired + compressed, like Activity Monitor", () => {
    const vm = parseVmStat(VM_STAT)!;
    // app = anonymous − purgeable; free and file-backed cache are not used.
    const pages = 510829 - 11429 + 188717 + 293424;
    expect(darwinUsedBytes(vm)).toBe(pages * 16384);
  });

  it("falls back to active + inactive without the Anonymous pages line", () => {
    const vm = parseVmStat(VM_STAT.replace(/^Anonymous pages:.*\n/m, ""))!;
    const app = 415134 + 410870 + 2950 - 11429 - 318125;
    expect(darwinUsedBytes(vm)).toBe((app + 188717 + 293424) * 16384);
  });

  it("maps the memory pressure level", () => {
    expect(parseDarwinPressureLevel("1\n")).toBe("normal");
    expect(parseDarwinPressureLevel("2")).toBe("warn");
    expect(parseDarwinPressureLevel("4\n")).toBe("critical");
    expect(parseDarwinPressureLevel("")).toBeNull();
  });

  it("reads vm.swapusage with its unit suffixes", () => {
    expect(
      parseDarwinSwapUsage(
        "total = 2048.00M  used = 1035.25M  free = 1012.75M  (encrypted)\n",
      ),
    ).toEqual({
      totalBytes: 2048 * 1024 ** 2,
      usedBytes: 1035.25 * 1024 ** 2,
    });
    expect(
      parseDarwinSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M"),
    ).toEqual({ totalBytes: 0, usedBytes: 0 });
    expect(parseDarwinSwapUsage("")).toBeNull();
  });

  it("sums en* Link rows from netstat -ibn, once per interface", () => {
    // en0 counted once (not its address rows); en5* is down but counted; en6
    // has no address column; lo0, bridge0, utun0 are skipped.
    expect(parseNetstatIbn(NETSTAT_IBN)).toEqual({
      rxBytes: 52466359296 + 20000 + 700,
      txBytes: 2938713094 + 5000 + 300,
    });
    expect(parseNetstatIbn("garbage\n")).toBeNull();
  });
});

describe("counterRate", () => {
  it("turns counters into per-second rates and refuses resets", () => {
    expect(counterRate(1000, 4000, 3000)).toBe(1000);
    expect(counterRate(4000, 1000, 3000)).toBeNull();
    expect(counterRate(1, 2, 0)).toBeNull();
  });
});
