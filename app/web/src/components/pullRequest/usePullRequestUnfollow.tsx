/**
 * Unfollow: stop following the routed pull request
 * (`docs/pull-requests.md#follows`).
 *
 * Local to the server — no provider is asked — and it can take the pull
 * request out of the inventory altogether when only the follow kept it, which
 * empties the page the button was on. The outcome therefore travels as a toast
 * NAMING the pull request, success included, the way the checkout's does: the
 * surface that asked may be gone by the time the answer is visible.
 */
import { useCallback, useState } from "react";
import type { PullRequestInventoryItem } from "@assistant/shared";
import { pullRequestRowId } from "../../lib/pullRequestInbox.ts";
import { unfollowPullRequestFromView } from "../../lib/pullRequestsApi.ts";
import { showToast, TOAST_DWELL_MS } from "../../lib/toast.ts";

export interface PullRequestUnfollowAction {
  start: () => void;
  busy: boolean;
}

export function usePullRequestUnfollow({
  item,
  onDone,
}: {
  item: PullRequestInventoryItem | null;
  /** The inventory changed on the server — refetch it. */
  onDone: () => void;
}): PullRequestUnfollowAction {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const key = item ? pullRequestRowId(item) : undefined;

  const start = useCallback(() => {
    if (!item || !key) return;
    setBusyKey(key);
    const name = `${item.repositoryKey}#${item.number}`;
    void (async () => {
      try {
        const answer = await unfollowPullRequestFromView({
          projectId: item.projectId,
          provider: item.provider,
          repositoryKey: item.repositoryKey,
          number: item.number,
        });
        showToast(
          answer.unfollowed
            ? `No longer following ${name}.`
            : `${name} was not followed.`,
          { tone: "success" },
        );
        onDone();
      } catch (err) {
        showToast(
          `Could not stop following ${name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { tone: "error", durationMs: TOAST_DWELL_MS },
        );
      } finally {
        setBusyKey((current) => (current === key ? null : current));
      }
    })();
  }, [item, key, onDone]);

  return { start, busy: key !== undefined && busyKey === key };
}
