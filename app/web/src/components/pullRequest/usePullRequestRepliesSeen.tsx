/**
 * Mark replies read (`docs/pull-requests.md#replies-to-you`): the row's "View
 * reply"/"View comment" and the detail page's "Mark as read".
 *
 * It marks EXACTLY the ids it is given, against the head the inventory showed,
 * so a reply that arrives later — or a new head — is unread again. With
 * `unlisted` it also marks the replies found over the cap on that head, whose
 * ids only the server holds (the detail page's "Mark as read"). The server
 * computes "seen" when it serves the inventory, so success is silent and only
 * a refetch (`onDone`) moves the row. A failure goes in a toast NAMING the pull
 * request: the row that asked may already have left the group it was in.
 */
import { useCallback, useState } from "react";
import type { PullRequestInventoryItem } from "@assistant/shared";
import { pullRequestRowId } from "../../lib/pullRequestInbox.ts";
import { markPullRequestRepliesSeen } from "../../lib/pullRequestsApi.ts";
import { showToast, TOAST_DWELL_MS } from "../../lib/toast.ts";

export interface PullRequestRepliesSeenAction {
  /** Mark these reply ids of this pull request read, and the unlisted ones. */
  mark: (
    item: PullRequestInventoryItem,
    ids: readonly string[],
    options?: { unlisted?: boolean },
  ) => void;
  /** The row id of the pull request being marked, if any. */
  busyKey: string | null;
}

export function usePullRequestRepliesSeen({
  onDone,
}: {
  /** The seen state changed on the server — refetch the inventory. */
  onDone: () => void;
}): PullRequestRepliesSeenAction {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const mark = useCallback(
    (
      item: PullRequestInventoryItem,
      ids: readonly string[],
      options: { unlisted?: boolean } = {},
    ) => {
      const name = `${item.repositoryKey}#${item.number}`;
      const fail = (why: string) =>
        showToast(`Replies on ${name} stay unread: ${why}`, {
          tone: "error",
          durationMs: TOAST_DWELL_MS,
        });
      if (ids.length === 0 && !options.unlisted) return;
      // Seen is stored against the head it was seen on; without one it cannot
      // be stored at all.
      const headSha = item.headSha;
      if (!headSha) {
        fail("its head commit is not known.");
        return;
      }
      const key = pullRequestRowId(item);
      setBusyKey(key);
      void (async () => {
        try {
          const answer = await markPullRequestRepliesSeen({
            projectId: item.projectId,
            provider: item.provider,
            repositoryKey: item.repositoryKey,
            number: item.number,
            headSha,
            ids: [...ids],
            ...(options.unlisted ? { unlisted: true as const } : {}),
          });
          if (answer.recorded) onDone();
          else fail("the server could not record it.");
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        } finally {
          setBusyKey((current) => (current === key ? null : current));
        }
      })();
    },
    [onDone],
  );

  return { mark, busyKey };
}
