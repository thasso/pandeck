import { describe, expect, it } from "vitest";
import type { HostMetricsSample } from "@assistant/shared/hostMetrics";
import {
  diskSegments,
  formatGbPair,
  formatRate,
  hostMetricReadings,
  sparklineSegments,
} from "./hostMetricsDisplay.ts";

const GB = 1024 ** 3;

function disk(id: string, path: string, pct: number) {
  return {
    id,
    path,
    usedBytes: pct * GB,
    totalBytes: 100 * GB,
    pct,
    busyPct: null,
  };
}

function sample(overrides: Partial<HostMetricsSample> = {}): HostMetricsSample {
  return {
    ts: 0,
    cpu: { pct: 37, load1: 2.1, cores: 8 },
    mem: {
      usedBytes: 24 * GB,
      totalBytes: 32 * GB,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressure: null,
    },
    net: { rxBytesPerSec: 4 * 1024 ** 2, txBytesPerSec: 1024 ** 2 },
    disks: [disk("254:0", "/", 40), disk("254:3", "/mnt/bulk", 96)],
    ...overrides,
  };
}

describe("hostMetricReadings", () => {
  it("colours by the 80/95 thresholds and never colours NET", () => {
    const readings = hostMetricReadings(sample(), 5 * 1024 ** 2);
    expect(readings.cpu).toEqual({ pct: 37, level: "ok" });
    expect(readings.mem).toEqual({ pct: 75, level: "ok" });
    // At its own rolling peak: full, but not a warning.
    expect(readings.net).toEqual({ pct: 100, level: "ok" });
    // One disk bar: the fullest disk, coloured by it.
    expect(readings.disk).toEqual({ pct: 96, level: "critical" });
  });

  it("returns no reading for a metric the server could not read", () => {
    const readings = hostMetricReadings(
      sample({ cpu: null, net: null, disks: [] }),
      10 * 1024 ** 2,
    );
    expect(readings.cpu).toBeNull();
    expect(readings.net).toBeNull();
    expect(readings.disk).toBeNull();
    expect(hostMetricReadings(undefined, 1)).toEqual({
      cpu: null,
      mem: null,
      net: null,
      disk: null,
    });
  });

  it("lets macOS memory pressure raise the MEM level", () => {
    const mem = sample().mem!;
    expect(
      hostMetricReadings(sample({ mem: { ...mem, pressure: "warn" } }), 1).mem
        ?.level,
    ).toBe("warn");
    expect(
      hostMetricReadings(sample({ mem: { ...mem, pressure: "critical" } }), 1)
        .mem?.level,
    ).toBe("critical");
    const full = { ...mem, usedBytes: 31 * GB, pressure: "normal" as const };
    expect(hostMetricReadings(sample({ mem: full }), 1).mem?.level).toBe(
      "critical",
    );
  });
});

describe("formatting", () => {
  it("prints sizes and rates the tooltip shows", () => {
    expect(formatGbPair(11.2 * GB, 32 * GB)).toBe("11.2 / 32.0 GB");
    expect(formatGbPair(212 * GB, 500 * GB)).toBe("212 / 500 GB");
    expect(formatGbPair(1.5 * 1024 * GB, 1.8 * 1024 * GB)).toBe("1.5 / 1.8 TB");
    expect(formatRate(4.1 * 1024 ** 2)).toBe("4.1 MB/s");
    expect(formatRate(300 * 1024)).toBe("300 KB/s");
    expect(formatRate(12)).toBe("12 B/s");
  });
});

describe("sparklineSegments", () => {
  const at = (ts: number, pct: number | null): HostMetricsSample =>
    sample({ ts, cpu: pct === null ? null : { pct, load1: 0, cores: 1 } });

  it("places samples in the trailing window and breaks the line at gaps", () => {
    const samples = [at(0, 10), at(3_000, 50), at(6_000, null), at(9_000, 100)];
    expect(
      sparklineSegments(samples, (s) => s.cpu?.pct ?? null, 100, 9_000),
    ).toEqual(["0,90 33.3,50", "100,0"]);
  });

  it("drops samples older than the window", () => {
    const samples = [at(0, 10), at(10_000, 20), at(13_000, 30)];
    expect(
      sparklineSegments(samples, (s) => s.cpu?.pct ?? null, 100, 3_000),
    ).toEqual(["0,80 100,70"]);
  });
});

describe("diskSegments", () => {
  it("gives each disk its own segment and colour, in the server's order", () => {
    expect(
      diskSegments([disk("a", "/", 54), disk("b", "/mnt/bulk", 86)]),
    ).toEqual([
      { label: "/", pct: 54, level: "ok" },
      { label: "/mnt/bulk", pct: 86, level: "warn" },
    ]);
  });

  it("merges the overflow past the cap into one segment showing its fullest disk", () => {
    const disks = [
      disk("a", "/", 50),
      disk("b", "/b", 10),
      disk("c", "/c", 20),
      disk("d", "/d", 97),
      disk("e", "/e", 30),
    ];
    expect(diskSegments(disks, 4)).toEqual([
      { label: "/", pct: 50, level: "ok" },
      { label: "/b", pct: 10, level: "ok" },
      { label: "/c", pct: 20, level: "ok" },
      { label: "+2", pct: 97, level: "critical" },
    ]);
  });
});
