import { describe, expect, it } from "vitest";
import type { HostMetricsSample } from "@assistant/shared/hostMetrics";
import {
  formatGbPair,
  formatRate,
  hostMetricReadings,
  sparklineSegments,
} from "./hostMetricsDisplay.ts";

const GB = 1024 ** 3;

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
    disk: {
      path: "/",
      usedBytes: 212 * GB,
      totalBytes: 500 * GB,
      pct: 96,
      busyPct: 12,
    },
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
    expect(readings.disk).toEqual({ pct: 96, level: "critical" });
  });

  it("returns no reading for a metric the server could not read", () => {
    const readings = hostMetricReadings(
      sample({ cpu: null, net: null }),
      10 * 1024 ** 2,
    );
    expect(readings.cpu).toBeNull();
    expect(readings.net).toBeNull();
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
