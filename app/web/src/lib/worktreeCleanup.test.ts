import { describe, expect, it } from "vitest";
import type {
  WorktreeCleanupFacts,
  WorktreeCleanupItem,
  WorktreeCleanupState,
} from "@assistant/shared";
import {
  cleanupCounts,
  cleanupRows,
  cleanupSummary,
  quietForLabel,
} from "./worktreeCleanup.ts";

const FACTS: WorktreeCleanupFacts = {
  purpose: "feature",
  purposeRecorded: true,
  everHeld: true,
  liveSessions: [],
  liveCoordinators: [],
  openRun: false,
  mergeInFlight: false,
  checkout: "present",
  head: "a".repeat(40),
  dirtyFiles: 0,
  preservedBy: "base",
  reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 0 },
  lastActivityAt: 0,
};

function item(
  id: string,
  state: WorktreeCleanupState,
  reasons: string[] = [],
  facts: Partial<WorktreeCleanupFacts> = {},
): WorktreeCleanupItem {
  return {
    worktree: {
      id,
      projectId: "pa",
      mainRepoRoot: "/repo",
      path: `/repo-${id}`,
      branch: `branch-${id}`,
      baseBranch: "main",
      baseCommit: "abc",
      status: "active",
      sessionIds: [],
      taskIds: [],
      createdAt: 0,
      updatedAt: 0,
    },
    state,
    reasons: reasons.map((text) => ({ code: "dirty", text })),
    facts: { ...FACTS, ...facts },
  };
}

describe("worktree cleanup shaping", () => {
  const items = [
    item("a", "ready"),
    item("b", "inspect", ["Removal deletes 1 ignored path: .env."]),
    item("c", "blocked", ["2 uncommitted files would be lost.", "x"]),
  ];

  it("counts and filters by state and search", () => {
    expect(cleanupCounts(items)).toEqual({
      all: 3,
      ready: 1,
      inspect: 1,
      blocked: 1,
    });
    const label = () => "PA Pandeck";
    expect(
      cleanupRows(items, "inspect", "", label).map((row) => row.worktree.id),
    ).toEqual(["b"]);
    expect(
      cleanupRows(items, "all", ".env", label).map((row) => row.worktree.id),
    ).toEqual(["b"]);
    expect(
      cleanupRows(items, "all", "blocked", label).map((row) => row.worktree.id),
    ).toEqual(["c"]);
  });

  it("states the first reason and qualifies cached Ready evidence", () => {
    expect(cleanupSummary(items[0]!)).toBe("In local main at last check");
    expect(cleanupSummary(items[2]!)).toBe(
      "2 uncommitted files would be lost. (+1)",
    );
    expect(
      cleanupSummary(
        item("r", "ready", [], {
          purpose: "review",
          preservedBy: "remote-branch",
        }),
      ),
    ).toBe("Matches cached upstream; open to verify");
    expect(
      cleanupSummary(
        item("f", "ready", [], {
          preservedBy: "remote-branch",
          pullRequest: { state: "merged", number: 9 },
        }),
      ),
    ).toBe("Matches cached upstream; open to verify");
    expect(
      cleanupSummary({
        ...items[1]!,
        reasons: [
          { code: "closed-unmerged", text: "Its work is only on origin/old." },
        ],
      }),
    ).toBe(
      "Pull request last seen closed without merging; matches cached upstream.",
    );
  });

  it("states quiet time in minutes, hours, then days", () => {
    expect(quietForLabel(0, 5 * 60_000)).toBe("5 min");
    expect(quietForLabel(0, 3 * 3_600_000)).toBe("3 h");
    expect(quietForLabel(0, 3 * 86_400_000)).toBe("3 d");
  });
});
