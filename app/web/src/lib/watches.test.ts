/**
 * The pure reads the Watch surfaces share (`docs/watches.md`, Web): control
 * keys, the Current/Ended filter with attention first, the header chip's set
 * and the edit form's settings and update (the form's model is
 * `watchEdit.test.ts`).
 *   cd app/web && pnpm exec vitest run src/lib/watches.test.ts
 */
import { describe, expect, it } from "vitest";
import type { WatchSummary } from "@assistant/shared/watches";
import {
  activeWatchesForSession,
  localDateTimeValue,
  visibleWatches,
  watchControlKey,
  watchEditOf,
  watchNeedsAttention,
  watchSettings,
} from "./watches.ts";

function summary(
  partial: Partial<WatchSummary> & { id: string },
): WatchSummary {
  return {
    sessionId: "s1",
    name: `Watch ${partial.id}`,
    source: {
      kind: "jiraComment",
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
    },
    frequency: "once",
    state: "active",
    ...partial,
  };
}

describe("Watch control keys", () => {
  it("keeps creation per session, edits apart from pause and remove", () => {
    expect(
      watchControlKey({
        kind: "create",
        sessionId: "s1",
        name: "n",
        issueKey: "TEST-1",
        frequency: "once",
        prompt: "p",
      }),
    ).toBe("create:s1");
    expect(
      watchControlKey({ kind: "update", id: "w1", version: 0, edit: {} }),
    ).toBe("edit:w1");
    expect(watchControlKey({ kind: "setPaused", id: "w1", paused: true })).toBe(
      "w1",
    );
    expect(watchControlKey({ kind: "delete", id: "w1" })).toBe("w1");
  });
});

describe("the Watches page rows", () => {
  it("splits Current from Ended and lists attention first, then by name", () => {
    const watches = [
      summary({ id: "b", name: "Bravo" }),
      summary({ id: "a", name: "Alpha", state: "paused" }),
      summary({ id: "c", name: "Charlie", checkError: "Jira is off." }),
      summary({ id: "d", name: "Delta", state: "completed" }),
      summary({ id: "e", name: "Echo", state: "expired", checkError: "x" }),
    ];
    expect(visibleWatches(watches, "current").map((w) => w.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(visibleWatches(watches, "ended").map((w) => w.id)).toEqual([
      "d",
      "e",
    ]);
  });

  it("flags a failing check or stuck delivery, never an ended Watch", () => {
    expect(watchNeedsAttention(summary({ id: "a" }))).toBe(false);
    expect(
      watchNeedsAttention(
        summary({ id: "a", delivery: { state: "failed", atMs: 1 } }),
      ),
    ).toBe(true);
    expect(
      watchNeedsAttention(
        summary({ id: "a", delivery: { state: "pending", atMs: 1 } }),
      ),
    ).toBe(false);
    expect(
      watchNeedsAttention(
        summary({
          id: "a",
          delivery: { state: "pending", atMs: 1, detail: "Session busy." },
        }),
      ),
    ).toBe(true);
    expect(
      watchNeedsAttention(
        summary({ id: "a", state: "completed", checkError: "x" }),
      ),
    ).toBe(false);
  });

  it("gives the header chip only the session's active Watches", () => {
    const watches = [
      summary({ id: "a" }),
      summary({ id: "b", state: "paused" }),
      summary({ id: "c", sessionId: "s2" }),
    ];
    expect(activeWatchesForSession(watches, "s1").map((w) => w.id)).toEqual([
      "a",
    ]);
  });
});

describe("the edit form", () => {
  const detail = {
    id: "w1",
    version: 3,
    name: "QA",
    frequency: "once" as const,
    source: {
      kind: "jiraComment" as const,
      site: "fake.atlassian.net",
      issueKey: "TEST-1",
      issueId: "1",
      start: { kind: "now" as const },
    },
    prompt: "Assess it.",
    history: [],
  };

  it("asks for exactly the fields a patch holds", () => {
    expect(
      watchEditOf({
        name: "QA reply",
        prompt: "Summarize it.",
        frequency: "continuous",
      }),
    ).toEqual({
      name: "QA reply",
      prompt: "Summarize it.",
      frequency: "continuous",
    });
  });

  it("reads the expiry from the detail and clears one with null", () => {
    const at = new Date(2027, 0, 2, 3, 4).getTime();
    expect(watchSettings(detail).expiry).toBe("");
    expect(watchEditOf({ expiry: localDateTimeValue(at) })).toEqual({
      expiresAtMs: at,
    });
    expect(watchSettings({ ...detail, expiresAtMs: at }).expiry).toBe(
      "2027-01-02T03:04",
    );
    expect(watchEditOf({ expiry: "" })).toEqual({ expiresAtMs: null });
  });
});
