/**
 * Pure shaping for the cleanup queue (no React, no fetches): which rows a
 * filter shows and what each row says. The server classifies (`docs/worktree-ownership.md`, The cleanup
 * queue); nothing here decides a worktree is safe to remove.
 */
import type {
  WorktreeCleanupItem,
  WorktreeCleanupReason,
  WorktreeCleanupState,
} from "@assistant/shared";

/** The view's filter: every row, or one state. */
export type CleanupFilter = "all" | WorktreeCleanupState;

export const CLEANUP_FILTERS: readonly CleanupFilter[] = [
  "all",
  "ready",
  "inspect",
  "blocked",
];

const STATE_LABEL: Record<WorktreeCleanupState, string> = {
  ready: "Ready",
  inspect: "Needs inspection",
  blocked: "Blocked",
};

export function cleanupStateLabel(state: WorktreeCleanupState): string {
  return STATE_LABEL[state];
}

export function cleanupFilterLabel(filter: CleanupFilter): string {
  return filter === "all" ? "All" : STATE_LABEL[filter];
}

/** Rows per filter, for the filter bar. */
export function cleanupCounts(
  items: readonly WorktreeCleanupItem[],
): Record<CleanupFilter, number> {
  const counts = { all: items.length, ready: 0, inspect: 0, blocked: 0 };
  for (const item of items) counts[item.state] += 1;
  return counts;
}

/** The rows a filter and the search box show, in the server's order. */
export function cleanupRows(
  items: readonly WorktreeCleanupItem[],
  filter: CleanupFilter,
  query: string,
  projectLabel: (projectId: string) => string | undefined,
): WorktreeCleanupItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter(
    (item) =>
      (filter === "all" || item.state === filter) &&
      (!needle ||
        [
          item.worktree.branch,
          projectLabel(item.worktree.projectId) ?? "",
          cleanupSummary(item),
          cleanupStateLabel(item.state),
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle)),
  );
}

/**
 * The row's one line: why it is Ready, or its FIRST reason (the rest are in
 * its title and the report). Cached observations never prove preservation.
 */
export function cleanupSummary(item: WorktreeCleanupItem): string {
  const [first, ...rest] = item.reasons;
  if (first) {
    const text = cachedReason(first);
    return rest.length > 0 ? `${text} (+${rest.length})` : text;
  }
  switch (item.facts.preservedBy) {
    case "base":
      return `In local ${item.worktree.baseBranch} at last check`;
    case "remote-base":
      return `Contained in cached upstream ${item.worktree.baseBranch}`;
    case "merged-pull-request":
      return "Pull request last seen merged";
    case "remote-branch":
      return "Matches cached upstream; open to verify";
    default:
      return "No local changes flagged at last check";
  }
}

/** Every reason, one sentence each: the row's hover title. */
export function cleanupReasonsText(
  reasons: readonly WorktreeCleanupReason[],
): string {
  return reasons.map(cachedReason).join(" ");
}

function cachedReason(reason: WorktreeCleanupReason): string {
  switch (reason.code) {
    case "closed-unmerged":
      return "Pull request last seen closed without merging; matches cached upstream.";
    case "unmerged-pushed":
      return "Work outside the base matches cached upstream; open to verify.";
    case "diverged":
      return "Diverged from cached upstream; open to verify.";
    case "unpushed":
      return "No copy found in the cached comparison; open to verify.";
    case "pull-request-open":
      return "Pull request last seen open.";
    default:
      return reason.text;
  }
}

/** "3 d" since the latest activity of the worktree or anyone holding it. */
export function quietForLabel(lastActivityAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - lastActivityAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}
