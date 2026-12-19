import { CircleCheck } from "lucide-react";
import type { ReviewPreparation } from "../../lib/pullRequestReviewPreparation.ts";
import { ErrorNote, Spinner } from "../common/load.tsx";
import { Button } from "../ui/button.tsx";
import { Item, ItemActions } from "../ui/item.tsx";

/**
 * @component PullRequestReviewPreparationNote
 * @purpose The review draft's one line about the checkout it waits for:
 * preparing, ready, or failed with the server's reason and a retry. While it
 * prepares or has failed it also offers "Cancel review checkout", the way out
 * of the worktree lock short of discarding the draft.
 * @useWhen The new-session draft a pull request's Review staged, before its
 * first send, in the dock above the composer (`SessionChat`'s `dockLead`).
 * @avoidWhen After the first send: the session's own bootstrap narration owns
 * that line then.
 * @intent The draft opens at once, so this line is how the user knows why Send
 * is disabled and when it will be enabled. A failure stays on the draft with
 * its Retry rather than in a toast, because the draft is the object it is
 * about (`docs/messaging.md`).
 */
export function PullRequestReviewPreparationNote({
  preparation,
  onRetry,
  onCancel,
  remember,
}: {
  preparation: ReviewPreparation;
  onRetry: () => void;
  /** Cancel review checkout: the draft goes on without the pull request. */
  onCancel: () => void;
  /**
   * "Remember these choices": save the draft's runtime, persona and agent as
   * Start review's defaults. Absent when the draft names nothing a review
   * could run on.
   */
  remember?: { remembered: boolean; onRemember: () => void } | undefined;
}) {
  const { item, phase } = preparation;
  const rememberLine = remember ? (
    <div className="mt-1 flex justify-end">
      {remember.remembered ? (
        <span className="text-xs text-muted-foreground" role="status">
          Start review uses these choices.
        </span>
      ) : (
        <Button size="xs" variant="ghost" onClick={remember.onRemember}>
          Remember these choices for Start review
        </Button>
      )}
    </div>
  ) : null;
  const cancel = (
    <Button size="xs" variant="ghost" onClick={onCancel}>
      Cancel review checkout
    </Button>
  );
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-2">
      {phase.status === "error" ? (
        <div className="flex flex-col items-end gap-1">
          <ErrorNote
            className="w-full"
            message={
              <>
                <span className="font-medium">
                  The checkout for #{item.number} failed
                </span>{" "}
                — {phase.error}
              </>
            }
            onRetry={onRetry}
            retryLabel="Retry checkout"
          />
          {cancel}
        </div>
      ) : phase.status === "ready" ? (
        <Item variant="outline" size="sm" role="status">
          <CircleCheck className="size-4 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 flex-1">
            Checkout ready:{" "}
            <span className="font-medium">{phase.data.branch}</span> at{" "}
            <code className="font-mono">{phase.data.head.slice(0, 7)}</code>,
            the head of #{item.number}.
          </span>
        </Item>
      ) : (
        <Item variant="outline" size="sm" role="status">
          <Spinner size="sm" />
          <span className="min-w-0 flex-1">
            Preparing the checkout of{" "}
            <span className="font-medium">{item.headBranch}</span> for #
            {item.number}… Send is enabled once it is ready.
          </span>
          <ItemActions>{cancel}</ItemActions>
        </Item>
      )}
      {rememberLine}
    </div>
  );
}
