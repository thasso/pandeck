import type {
  HostMetricsHost,
  HostMetricsSample,
} from "@assistant/shared/hostMetrics";

/**
 * The `hostMetrics` topic's live state, outside the `useAssistant` reducer.
 *
 * A sample lands every few seconds while the header shows the widget. Through
 * the reducer each one would re-render the whole app tree; held here, only the
 * widget that reads it (`useSyncExternalStore`) redraws. Like an
 * `appNotification`, it is routed from the one socket effect in `useAssistant`
 * and is never domain state (`docs/host-metrics.md`).
 */
export interface HostMetricsState {
  host: HostMetricsHost;
  /** False when the server's platform has no sampler. */
  supported: boolean;
  intervalMs: number;
  /** Oldest first, at most {@link HOST_METRICS_CAPACITY}. */
  samples: readonly HostMetricsSample[];
  /** Browser clock when the newest sample (or the snapshot) arrived. */
  receivedAt: number;
}

/** Matches the server's ring: 100 samples × 3 s ≈ 5 minutes. */
export const HOST_METRICS_CAPACITY = 100;

let state: HostMetricsState | null = null;
const listeners = new Set<() => void>();

function publish(next: HostMetricsState | null): void {
  state = next;
  for (const listener of listeners) listener();
}

export function subscribeHostMetrics(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hostMetricsState(): HostMetricsState | null {
  return state;
}

/** The subscribe answer replaces everything held. */
export function applyHostMetricsSnapshot(
  snapshot: Omit<HostMetricsState, "receivedAt">,
  receivedAt: number,
): void {
  publish({
    host: snapshot.host,
    supported: snapshot.supported,
    intervalMs: snapshot.intervalMs,
    samples: snapshot.samples.slice(-HOST_METRICS_CAPACITY),
    receivedAt,
  });
}

/** A broadcast sample; ignored before the snapshot it extends. */
export function applyHostMetricsSample(
  sample: HostMetricsSample,
  receivedAt: number,
): void {
  if (!state) return;
  const samples = [...state.samples, sample];
  if (samples.length > HOST_METRICS_CAPACITY) samples.shift();
  publish({ ...state, samples, receivedAt });
}
