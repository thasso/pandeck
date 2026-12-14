import { describe, expect, it } from "vitest";
import {
  HOST_NET_SCALE_FLOOR_BYTES_PER_SEC,
  hostMemPct,
  hostMetricLevel,
  hostNetScale,
  fullestDisk,
  type HostMetricsSample,
} from "./hostMetrics.ts";

const sample = (net: { rx: number; tx: number } | null): HostMetricsSample => ({
  ts: 0,
  cpu: null,
  mem: null,
  net: net ? { rxBytesPerSec: net.rx, txBytesPerSec: net.tx } : null,
  disks: [],
});

describe("host metrics model", () => {
  it("is neutral below 80%, amber from 80%, red from 95%", () => {
    expect(hostMetricLevel(79.9)).toBe("ok");
    expect(hostMetricLevel(80)).toBe("warn");
    expect(hostMetricLevel(94.9)).toBe("warn");
    expect(hostMetricLevel(95)).toBe("critical");
  });

  it("scales NET against the rolling peak, never below the floor", () => {
    expect(hostNetScale([])).toBe(HOST_NET_SCALE_FLOOR_BYTES_PER_SEC);
    expect(hostNetScale([sample({ rx: 1024, tx: 0 }), sample(null)])).toBe(
      HOST_NET_SCALE_FLOOR_BYTES_PER_SEC,
    );
    const busy = 40 * 1024 * 1024;
    expect(
      hostNetScale([sample({ rx: busy, tx: 1024 }), sample({ rx: 5, tx: 5 })]),
    ).toBe(busy + 1024);
  });

  it("derives memory share only from a usable total", () => {
    const mem = {
      usedBytes: 8,
      totalBytes: 32,
      swapUsedBytes: null,
      swapTotalBytes: null,
      pressure: null,
    };
    expect(hostMemPct(mem)).toBe(25);
    expect(hostMemPct({ ...mem, totalBytes: 0 })).toBeNull();
  });

  it("picks the fullest disk for the single disk bar", () => {
    const disk = (id: string, pct: number) => ({
      id,
      path: `/${id}`,
      usedBytes: pct,
      totalBytes: 100,
      pct,
      busyPct: null,
    });
    expect(fullestDisk([])).toBeNull();
    expect(fullestDisk([disk("a", 40), disk("b", 91), disk("c", 12)])?.id).toBe(
      "b",
    );
  });
});
