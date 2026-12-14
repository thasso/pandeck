import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

const visible = () => document.visibilityState !== "hidden";

/**
 * Whether this tab is on screen. A surface that keeps server work running
 * while held (the header's host metrics) lets go in a background tab.
 */
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribe, visible, () => true);
}
