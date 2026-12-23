import type { InstanceActivityReasons } from "@assistant/shared";
import { backgroundWorkStore } from "./db/backgroundWorkStore.ts";
import { watchStore } from "./db/watchStore.ts";

/** A fresh, read-only sample of work on this instance, independent of Coder. */
export function readInstanceActivity({
  now,
  runningTurns,
}: {
  now: number;
  runningTurns: () => number;
}): { busy: boolean; reasons: InstanceActivityReasons } {
  const reasons = {
    turns: runningTurns(),
    ...backgroundWorkStore.activeWorkCounts(),
    watches: watchStore.activeUnexpiredCount(now),
  };
  return { busy: Object.values(reasons).some((count) => count > 0), reasons };
}
