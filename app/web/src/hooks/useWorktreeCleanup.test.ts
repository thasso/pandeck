import { describe, expect, it } from "vitest";
import type { WorktreeCleanupResponse } from "@assistant/shared";
import { failed, idle, loading, ready, refreshing } from "../lib/loadState.ts";
import { cleanupClock } from "./useWorktreeCleanup.ts";

describe("cleanupClock", () => {
  const answer: WorktreeCleanupResponse = { items: [], fetchedAt: 864_000 };

  it("keeps the retained answer's clock through a refresh and a failed one", () => {
    expect(cleanupClock(ready(answer))).toBe(864_000);
    expect(cleanupClock(refreshing(answer))).toBe(864_000);
    expect(cleanupClock(failed("poll failed", answer))).toBe(864_000);
  });

  it("has no clock before anything answered", () => {
    expect(cleanupClock(idle())).toBeUndefined();
    expect(cleanupClock(loading())).toBeUndefined();
    expect(cleanupClock(failed("first read failed"))).toBeUndefined();
  });
});
