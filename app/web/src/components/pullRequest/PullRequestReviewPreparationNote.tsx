import { CircleCheck } from "lucide-react";
import type { ReviewPreparation } from "../../lib/pullRequestReviewPreparation.ts";
import { ErrorNote, Spinner } from "../common/load.tsx";
import { Item } from "../ui/item.tsx";

/**
 * @component PullRequestReviewPreparationNote
 * @purpose The review draft's one line about the checkout it waits for:
 * preparing, ready, or failed with the server's reason and a retry.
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
}: {
  preparation: ReviewPreparation;
  onRetry: () => void;
}) {
  const { item, phase } = preparation;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-2">
      {phase.status === "failed" ? (
        <ErrorNote
          message={
            <>
              <span className="font-medium">
                The checkout for #{item.number} failed
              </span>{" "}
              — {phase.reason}
            </>
          }
          onRetry={onRetry}
          retryLabel="Retry checkout"
        />
      ) : phase.status === "ready" ? (
        <Item variant="outline" size="sm" role="status">
          <CircleCheck className="size-4 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 flex-1">
            Checkout ready:{" "}
            <span className="font-medium">{phase.outcome.branch}</span> at{" "}
            <code className="font-mono">{phase.outcome.head.slice(0, 7)}</code>,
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
        </Item>
      )}
    </div>
  );
}
