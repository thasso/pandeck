/**
 * The cleanup queue in every state, worded as the server words it
 * (`app/server/src/worktrees/worktreeCleanup.ts`). No story reaches a server.
 */
import type {
  WorktreeCleanupFacts,
  WorktreeCleanupItem,
  WorktreeCleanupReasonCode,
  WorktreeCleanupState,
  WorktreeRecord,
} from "@assistant/shared";
import { featureWorktree, NOW } from "./worktree.ts";

const DAY = 86_400_000;

const BASE_FACTS: WorktreeCleanupFacts = {
  purpose: "feature",
  purposeRecorded: true,
  everHeld: true,
  liveSessions: [],
  liveCoordinators: [],
  openRun: false,
  mergeInFlight: false,
  checkout: "present",
  dirtyFiles: 0,
  ahead: 2,
  reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 0 },
  lastActivityAt: NOW - 6 * DAY,
};

function row(
  id: string,
  branch: string,
  state: WorktreeCleanupState,
  reasons: Array<[WorktreeCleanupReasonCode, string]>,
  facts: Partial<WorktreeCleanupFacts> = {},
  worktree: Partial<WorktreeRecord> = {},
): WorktreeCleanupItem {
  return {
    worktree: {
      ...featureWorktree,
      id,
      branch,
      path: `/work/worktrees/${id}`,
      sessionIds: [],
      taskIds: [],
      treeSessionIds: ["pd-coordinator"],
      ...worktree,
    },
    state,
    reasons: reasons.map(([code, text]) => ({ code, text })),
    facts: {
      ...BASE_FACTS,
      head: `${id.length.toString(16)}${"c0ffee".repeat(7)}`.slice(0, 40),
      ...facts,
    },
  };
}

/** Three Ready, four Needs inspection, three Blocked. */
export const cleanupQueue: WorktreeCleanupItem[] = [
  row(
    "pd-row-density",
    "row-density",
    "ready",
    [],
    { preservedBy: "base", pullRequest: { state: "merged", number: 312 } },
    { pullRequest: { status: "merged", number: 312 } },
  ),
  row("pd-review-418", "review/forgejo-418", "ready", [], {
    purpose: "review",
    reviewOnly: true,
    preservedBy: "remote-branch",
    pullRequest: { state: "closed", number: 418 },
    upstream: { name: "origin/fix-token-refresh", ahead: 0, behind: 0 },
    lastActivityAt: NOW - 11 * DAY,
  }),
  row("pd-scroll-anchor", "scroll-anchor", "ready", [], {
    preservedBy: "merged-pull-request",
    pullRequest: { state: "merged", number: 305 },
    lastActivityAt: NOW - 3 * DAY,
  }),
  row(
    "pd-local-config",
    "local-config",
    "inspect",
    [
      [
        "unaccounted-content",
        "Removal deletes what git status does not show (1 path): config/local.json (skip-worktree).",
      ],
    ],
    {
      preservedBy: "base",
      unaccountedContent: {
        count: 1,
        sample: ["config/local.json (skip-worktree)"],
      },
    },
  ),
  row(
    "pd-env-spike",
    "env-loader-spike",
    "inspect",
    [
      [
        "ignored-files",
        "Removal deletes 2 ignored paths: .env, data/local.db.",
      ],
    ],
    {
      preservedBy: "base",
      ignoredFiles: { count: 2, sample: [".env", "data/local.db"] },
    },
  ),
  row(
    "pd-cache-retry",
    "cache-retry",
    "inspect",
    [
      [
        "closed-unmerged",
        "#298 was closed without merging; its work is only on origin/cache-retry.",
      ],
    ],
    {
      preservedBy: "remote-branch",
      pullRequest: { state: "closed", number: 298 },
      upstream: { name: "origin/cache-retry", ahead: 0, behind: 0 },
    },
  ),
  row(
    "pd-old-checkout",
    "old-checkout",
    "inspect",
    [["unknown-provenance", "Nobody is known to have created or used it."]],
    {
      purpose: "unknown",
      purposeRecorded: false,
      everHeld: false,
      preservedBy: "base",
      lastActivityAt: NOW - 40 * DAY,
    },
    { treeSessionIds: [] },
  ),
  row(
    "pd-live-work",
    "retry-backoff",
    "blocked",
    [
      [
        "live-session",
        "A live session holds it: Record interrupted peer turns.",
      ],
    ],
    {
      liveSessions: ["Record interrupted peer turns"],
      lastActivityAt: NOW - 4 * 60_000,
    },
  ),
  row(
    "pd-drafts",
    "draft-notes",
    "blocked",
    [["dirty", "3 uncommitted files would be lost."]],
    { dirtyFiles: 3, preservedBy: "base" },
  ),
  row(
    "pd-local-only",
    "local-experiment",
    "blocked",
    [["unpushed", "4 commits exist only in this checkout."]],
    { ahead: 4, lastActivityAt: NOW - 9 * DAY },
  ),
];
