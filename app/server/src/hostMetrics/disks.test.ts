import { describe, expect, it } from "vitest";
import { DiskSampler } from "./disks.ts";
import type { DiskMount } from "./parsers.ts";

const mount = (id: string, path: string, minor: number): DiskMount => ({
  id,
  path,
  device: { major: 254, minor },
  source: `/dev/mapper/${id}`,
  fsType: "ext4",
});
const SPACE = { bsize: 4096, blocks: 1000, bfree: 500, bavail: 400 };
const diskstats = (root: number, bulk: number) =>
  ` 254 0 dm-0 1 0 1 1 1 0 1 1 0 ${root} 1 0 0 0 0 0 0\n 254 3 dm-3 1 0 1 1 1 0 1 1 0 ${bulk} 1 0 0 0 0 0 0\n`;

describe("DiskSampler", () => {
  it("rescans the mount table at most once a minute", async () => {
    let scans = 0;
    const sampler = new DiskSampler({
      scan: async () => {
        scans++;
        return [mount("root", "/", 0)];
      },
      statfs: async () => SPACE,
    });
    await sampler.sample(0, null);
    await sampler.sample(3_000, 3_000);
    await sampler.sample(59_000, 3_000);
    expect(scans).toBe(1);
    await sampler.sample(60_000, 3_000);
    expect(scans).toBe(2);
  });

  it("times I/O busy per device", async () => {
    const stats = [diskstats(100, 1_000), diskstats(400, 1_000)];
    const sampler = new DiskSampler({
      scan: async () => [mount("root", "/", 0), mount("bulk", "/mnt/bulk", 3)],
      statfs: async () => SPACE,
      readDiskstats: async () => stats.shift()!,
    });
    const first = await sampler.sample(0, null);
    expect(first.map((disk) => disk.busyPct)).toEqual([null, null]);
    const second = await sampler.sample(3_000, 3_000);
    expect(second.map((disk) => [disk.path, disk.busyPct])).toEqual([
      ["/", 10],
      ["/mnt/bulk", 0],
    ]);
  });

  it("drops a disk whose statfs hangs and never stacks a second call on it", async () => {
    const calls = new Map<string, number>();
    const sampler = new DiskSampler({
      scan: async () => [mount("root", "/", 0), mount("usb", "/mnt/usb", 9)],
      statfs: (path) => {
        calls.set(path, (calls.get(path) ?? 0) + 1);
        return path === "/mnt/usb"
          ? new Promise(() => {}) // a wedged device: never answers
          : Promise.resolve(SPACE);
      },
      statfsTimeoutMs: 10,
    });
    const first = await sampler.sample(0, null);
    expect(first.map((disk) => disk.path)).toEqual(["/"]);
    const second = await sampler.sample(3_000, 3_000);
    expect(second.map((disk) => disk.path)).toEqual(["/"]);
    expect(calls.get("/mnt/usb")).toBe(1);
    expect(calls.get("/")).toBe(2);
  });

  it("keeps the last disk list when a rescan fails", async () => {
    let fail = false;
    const errors: unknown[] = [];
    const sampler = new DiskSampler({
      scan: async () => {
        if (fail) throw new Error("mountinfo unreadable");
        return [mount("root", "/", 0)];
      },
      statfs: async () => SPACE,
      onScanError: (err) => errors.push(err),
    });
    await sampler.sample(0, null);
    fail = true;
    const later = await sampler.sample(120_000, 3_000);
    expect(later.map((disk) => disk.path)).toEqual(["/"]);
    expect(errors).toHaveLength(1);
  });

  it("primes busy time again after a failed diskstats read", async () => {
    const stats: (string | null)[] = [
      diskstats(0, 0),
      null,
      diskstats(600, 0),
      diskstats(900, 0),
    ];
    const sampler = new DiskSampler({
      scan: async () => [mount("root", "/", 0)],
      statfs: async () => SPACE,
      readDiskstats: async () => {
        const next = stats.shift();
        if (!next) throw new Error("EIO");
        return next;
      },
    });
    await sampler.sample(0, null);
    expect((await sampler.sample(3_000, 3_000))[0]?.busyPct).toBeNull();
    // 600 ms busy over 6 s, not over the last 3 s.
    expect((await sampler.sample(6_000, 3_000))[0]?.busyPct).toBeNull();
    expect((await sampler.sample(9_000, 3_000))[0]?.busyPct).toBe(10);
  });
});
