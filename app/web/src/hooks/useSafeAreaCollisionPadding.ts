import { useSyncExternalStore } from "react";
import {
  readSafeAreaCollisionPadding,
  type CollisionPadding,
} from "../lib/safeAreaCollisionPadding.ts";

let current: CollisionPadding | undefined;
const listeners = new Set<() => void>();

function snapshot(): CollisionPadding {
  current ??= readSafeAreaCollisionPadding();
  return current;
}

/** Re-measure after a resize or rotation; notify only when an inset moved. */
function remeasure() {
  const next = readSafeAreaCollisionPadding();
  const prev = current;
  if (
    prev &&
    prev.top === next.top &&
    prev.right === next.right &&
    prev.bottom === next.bottom &&
    prev.left === next.left
  )
    return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("resize", remeasure);
    // Nothing listened while every wrapper was unmounted: the cached value
    // may predate a rotation.
    remeasure();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("resize", remeasure);
  };
}

/**
 * The `collisionPadding` for a floating popup's positioner: Base UI's edge gap
 * plus the device's safe-area insets, so the popup (and its
 * `--available-height`) stays on the tappable part of the screen. The content
 * wrappers that call this stay mounted while their popup is closed, so the
 * value is one shared measurement, refreshed on resize (which a rotation
 * fires) rather than once per mount.
 */
export function useSafeAreaCollisionPadding(): CollisionPadding {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
