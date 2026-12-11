import { hostname, release } from "node:os";
import type { ServerMessage } from "@assistant/shared";
import { createDarwinSource } from "./darwinSource.ts";
import { createLinuxSource } from "./linuxSource.ts";
import { HostMetricsSampler } from "./sampler.ts";

let broadcast: ((message: ServerMessage) => void) | null = null;

/** The hub routes samples to the connections holding `hostMetrics`. */
export function setHostMetricsBroadcaster(
  next: (message: ServerMessage) => void,
): void {
  broadcast = next;
}

const sampler = new HostMetricsSampler({
  createSource: async () => {
    if (process.platform === "linux") return createLinuxSource();
    if (process.platform === "darwin") return createDarwinSource();
    return null;
  },
  fallbackHost: () => ({
    hostname: hostname(),
    platform: process.platform,
    osLabel: `${process.platform} ${release()}`,
    container: false,
  }),
  broadcast: (sample) => broadcast?.({ type: "hostMetricsSample", sample }),
});

/**
 * A connection took the `hostMetrics` topic: starts the sampler for the first
 * holder and answers the host plus the retained history.
 */
export function subscribeHostMetrics(
  holder: object,
): ReturnType<HostMetricsSampler["subscribe"]> {
  return sampler.subscribe(holder);
}

/** A connection released the topic or closed; the last one stops the sampler. */
export function unsubscribeHostMetrics(holder: object): void {
  sampler.unsubscribe(holder);
}
