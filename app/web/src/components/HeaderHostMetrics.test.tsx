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
    disks: [
      {
        id: "254:0",
        path: "/",
        usedBytes: 250 * GB,
        totalBytes: 500 * GB,
        pct: 50,
        busyPct: 3,
      },
      {
        id: "254:3",
        path: "/mnt/bulk",
        usedBytes: 450 * GB,
        totalBytes: 500 * GB,
        pct: 90,
        busyPct: null,
      },
    ],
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
    // The hostname is only in the card and the accessible name.
    expect(html).not.toContain(">devbox<");
    expect(html).toContain("width:42%");
    expect(html).toContain("width:25%");
    // One disk bar: the fullest disk, amber at 90%; nothing is red.
    expect(html).toContain("width:90%");
    expect(html).not.toContain("width:50%");
    expect(html).toContain("bg-warning");
    expect(html).not.toContain("bg-destructive");
    // NET is null: no network meter, no "network" in the name, no fake 0.
    expect(html).not.toContain("lucide-arrow-down-up");
    expect(html).toContain(
      "Server load on devbox.example.com: CPU 42%, memory 25%, disk / 50%, disk /mnt/bulk 90%.",
    );
    expect(html).not.toContain("width:0%");
  });

  it("splits the disk bar per disk when asked", () => {
    snapshot([sample(1, 42)]);
    const html = renderToStaticMarkup(<HeaderHostMetrics diskBar="segments" />);
    expect(html).toContain("width:50%");
    expect(html).toContain("width:90%");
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
