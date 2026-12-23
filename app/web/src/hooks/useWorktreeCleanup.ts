import { useCallback, useEffect, useMemo } from "react";
import type {
  WorktreeCleanupItem,
  WorktreeCleanupResponse,
} from "@assistant/shared";
import { useFetchState } from "./useFetchState.ts";
import { fetchWorktreeCleanup } from "../lib/worktrees.ts";
import { dataOf, mapData, type LoadState } from "../lib/loadState.ts";

/**
 * While the Pull Requests section is on screen, as its inventory polls. Each
 * read runs git status for the unblocked checkouts, so it never runs unseen.
 */
const CLEANUP_POLL_MS = 60_000;

const CLEANUP_KEY = "worktree-cleanup";

export interface WorktreeCleanup {
  state: LoadState<WorktreeCleanupItem[]>;
  /** When the server built the answer on screen: the rows' clock. */
  fetchedAt: number | undefined;
  /** Refetch now, keeping what is on screen (R2): a retry, or after a removal. */
  reload: () => void;
}

/**
 * The cleanup queue beside the pull-request inventory, gated the same way:
 * `active` is "the Pull Requests section is visible".
 */
export function useWorktreeCleanup(active: boolean): WorktreeCleanup {
  const { state, reload } = useFetchState<WorktreeCleanupResponse>(
    CLEANUP_KEY,
    useCallback(() => fetchWorktreeCleanup(), []),
    { enabled: active },
  );
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(reload, CLEANUP_POLL_MS);
    return () => clearInterval(timer);
  }, [active, reload]);
  // Once per state change: it travels into a memoized sidebar.
  const items = useMemo(
    () => mapData(state, (response) => response.items),
    [state],
  );
  return { state: items, fetchedAt: cleanupClock(state), reload };
}

/**
 * When the answer on screen was built — kept through a failed refresh, which
 * keeps its rows too: dropping the clock there would relabel every retained
 * row "0 min".
 */
export function cleanupClock(
  state: LoadState<WorktreeCleanupResponse>,
): number | undefined {
  return dataOf(state)?.fetchedAt;
}
