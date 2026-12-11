import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import type { HostMetricsSample } from "@assistant/shared/hostMetrics";
import {
  applyHostMetricsSample,
  applyHostMetricsSnapshot,
  hostMetricsState,
} from "../lib/hostMetricsStore.ts";
import { HeaderHostMetrics } from "./HeaderHostMetrics.tsx";

const GB = 1024 ** 3;
const HOST = {
  hostname: "devbox.example.com",
  platform: "linux",
  osLabel: "NixOS · Linux 6.18",
  container: false,
};

function sample(ts: number, cpuPct: number): HostMetricsSample {
  return {
    ts,
    cpu: { pct: cpuPct, load1: 1, cores: 8 },
    mem: {
      usedBytes: 8 * GB,
      totalBytes: 32 * GB,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressure: null,
    },
    net: null,
    disk: {
      path: "/",
      usedBytes: 450 * GB,
      totalBytes: 500 * GB,
      pct: 90,
      busyPct: null,
    },
  };
}

const snapshot = (samples: HostMetricsSample[], supported = true) =>
  applyHostMetricsSnapshot(
    { host: HOST, supported, intervalMs: 3_000, samples },
    Date.now(),
  );

describe("HeaderHostMetrics", () => {
  beforeEach(() => snapshot([]));

  it("draws a bar per readable metric, hiding the unreadable one", () => {
    snapshot([sample(1, 42)]);
    const html = renderToStaticMarkup(<HeaderHostMetrics />);
    expect(html).toContain(">devbox<");
    expect(html).toContain("width:42%");
    expect(html).toContain("width:25%");
    expect(html).toContain("width:90%");
    // Disk at 90% is amber; nothing is red.
    expect(html).toContain("bg-warning");
    expect(html).not.toContain("bg-destructive");
    // NET is null: no "network" in the accessible name, and no fake 0 fill.
    expect(html).toContain(
      "Server load on devbox: CPU 42%, memory 25%, disk 90%.",
    );
    expect(html).not.toContain("width:0%");
  });

  it("goes red from 95%", () => {
    snapshot([sample(1, 97)]);
    expect(renderToStaticMarkup(<HeaderHostMetrics />)).toContain(
      "bg-destructive",
    );
  });

  it("shimmers until the first sample and draws nothing on an unsupported server", () => {
    expect(renderToStaticMarkup(<HeaderHostMetrics />)).toContain(
      "waiting for samples",
    );
    snapshot([], false);
    expect(renderToStaticMarkup(<HeaderHostMetrics />)).toBe("");
  });
});

describe("hostMetricsStore", () => {
  it("appends broadcast samples to the snapshot, bounded to the server's ring", () => {
    snapshot([sample(0, 1)]);
    for (let i = 1; i <= 120; i++) applyHostMetricsSample(sample(i, 1), i);
    const state = hostMetricsState()!;
    expect(state.samples).toHaveLength(100);
    expect(state.samples.at(-1)?.ts).toBe(120);
    expect(state.receivedAt).toBe(120);
  });
});
