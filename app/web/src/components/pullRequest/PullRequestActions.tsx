/**
 * @component PullRequestActionsProvider
 * @purpose ONE owner for the acts on the pull request the route shows — review,
 * create/update the worktree, merge & clean up, unfollow, mark replies read —
 * read by every surface that
 * offers them: the object panel's Actions list and the detail page's inline
 * buttons.
 * @useWhen Wrapping the app shell, so the page and the panel both sit under it.
 * @avoidWhen Acting on a pull request from a `/pr` card or a worktree page —
 * those are card- and worktree-bound and have their own flows.
 * @intent Two surfaces with their own hook instances would be two busy flags
 * and two merge dialogs for one pull request, and a refusal shown in one would
 * be invisible to the other. The flows are owned by a HOST keyed by the pull
 * request, exactly as the panel used to own them, so moving to another pull
 * request unmounts the old one mid-flight, and no consent-bearing refusal
 * survives into another pull request. Review alone is the App's — Start review
 * hands the pull request to a durable server job (`usePullRequestReviewJobs`),
 * Customize… opens the draft at once and prepares the checkout behind it
 * (`usePullRequestReviewPreparation`) — so its answer outlives this surface.
 * The host is a
 * SIBLING of the shell, never its parent, so that keying remounts nothing else.
 * @related PullRequestInspector, PullRequestDetailPage,
 * usePullRequestMergeCleanup, usePullRequestCheckout
 */
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { PullRequestInventoryItem } from "@assistant/shared";
import {
  pullRequestReviewJobInFlight,
  type PullRequestReviewJob,
} from "@assistant/shared/pullRequestReviewJobs";
import { pullRequestRowId } from "../../lib/pullRequestInbox.ts";
import { reviewJobFor } from "../../lib/pullRequestReviewJobs.ts";
import {
  usePullRequestWorktree,
  type PullRequestCheckoutAction,
} from "./usePullRequestCheckout.tsx";
import { usePullRequestMergeCleanup } from "./usePullRequestMergeCleanup.tsx";
import {
  usePullRequestUnfollow,
  type PullRequestUnfollowAction,
} from "./usePullRequestUnfollow.tsx";
import { usePullRequestRepliesSeen } from "./usePullRequestRepliesSeen.tsx";

export interface PullRequestActions {
  /** The pull request these acts are bound to (`pullRequestRowId`). */
  key: string;
  /**
   * Customize…: open the review draft now and prepare the checkout behind it.
   * Never busy: the press leaves this surface, and pressing it again returns
   * to the draft.
   */
  review: PullRequestCheckoutAction;
  /**
   * Start review: the one-click server job with the saved defaults (the
   * draft instead while none are saved). Busy while this pull request's job
   * for its current head is in flight.
   */
  startReview: PullRequestCheckoutAction;
  /** This pull request's newest Start review job, if any. */
  reviewJob: PullRequestReviewJob | undefined;
  retryReviewJob: (jobId: string) => void;
  /** Create or update the local worktree, without a session. */
  checkout: PullRequestCheckoutAction;
  /** Merge & clean up (Clean up for a terminal pull request). */
  merge: {
    open: () => void;
    busy: boolean;
    /** The last attempt's outcome is unknown: offer "Check again" instead. */
    suspended: boolean;
  };
  startSession: (worktreeId: string) => void;
  /** Stop following it (`docs/pull-requests.md#follows`). */
  unfollow: PullRequestUnfollowAction;
  /**
   * Mark exactly these replies read, plus the unlisted ones with `unlisted`
   * (`docs/pull-requests.md#replies-to-you`).
   */
  markRepliesRead: {
    start: (ids: readonly string[], options?: { unlisted?: boolean }) => void;
    busy: boolean;
  };
}

const PullRequestActionsContext = createContext<PullRequestActions | null>(
  null,
);

/**
 * The acts for THIS pull request, or `null` when no host serves it — which a
 * surface renders as no buttons rather than buttons that do nothing.
 */
export function usePullRequestActions(
  item: PullRequestInventoryItem | null,
): PullRequestActions | null {
  const actions = useContext(PullRequestActionsContext);
  if (!actions || !item) return null;
  return actions.key === pullRequestRowId(item) ? actions : null;
}

export function PullRequestActionsProvider({
  item,
  onReload,
  onStartSession,
  onReview,
  onStartReview,
  onRetryReviewJob,
  reviewJobs,
  children,
}: {
  /** The routed pull request; `null` off a pull request route. */
  item: PullRequestInventoryItem | null;
  /** Something changed on the server — refetch the inventory that shows it. */
  onReload: () => void;
  onStartSession: (worktreeId: string) => void;
  /** Review: open the draft and prepare its checkout (App-owned). */
  onReview: (item: PullRequestInventoryItem) => void;
  /** Start review: the one-click job (App-owned). */
  onStartReview: (item: PullRequestInventoryItem) => void;
  onRetryReviewJob: (jobId: string) => void;
  /** Every retained Start review job, from the topic's replica. */
  reviewJobs: readonly PullRequestReviewJob[];
  children: ReactNode;
}) {
  const [published, setPublished] = useState<PullRequestActions | null>(null);
  const key = item ? pullRequestRowId(item) : null;
  return (
    <PullRequestActionsContext.Provider
      value={published && published.key === key ? published : null}
    >
      {children}
      {item && key ? (
        <PullRequestActionsHost
          key={key}
          item={item}
          onReload={onReload}
          onStartSession={onStartSession}
          onReview={onReview}
          onStartReview={onStartReview}
          onRetryReviewJob={onRetryReviewJob}
          reviewJobs={reviewJobs}
          onPublish={setPublished}
        />
      ) : null}
    </PullRequestActionsContext.Provider>
  );
}

function PullRequestActionsHost({
  item,
  onReload,
  onStartSession,
  onReview,
  onStartReview,
  onRetryReviewJob,
  reviewJobs,
  onPublish,
}: {
  item: PullRequestInventoryItem;
  onReload: () => void;
  onStartSession: (worktreeId: string) => void;
  onReview: (item: PullRequestInventoryItem) => void;
  onStartReview: (item: PullRequestInventoryItem) => void;
  onRetryReviewJob: (jobId: string) => void;
  reviewJobs: readonly PullRequestReviewJob[];
  onPublish: (
    update: (current: PullRequestActions | null) => PullRequestActions | null,
  ) => void;
}) {
  const key = pullRequestRowId(item);
  const merge = usePullRequestMergeCleanup({ item, onDone: onReload });
  const customize = useCallback(() => onReview(item), [onReview, item]);
  const startReview = useCallback(
    () => onStartReview(item),
    [onStartReview, item],
  );
  const reviewJob = useMemo(
    () => reviewJobFor(reviewJobs, item),
    [reviewJobs, item],
  );
  const reviewJobBusy = Boolean(
    reviewJob &&
    item.headSha &&
    reviewJob.headSha === item.headSha.toLowerCase() &&
    pullRequestReviewJobInFlight(reviewJob.state),
  );
  const checkout = usePullRequestWorktree({
    item,
    onDone: onReload,
    onStartSession,
  });
  const unfollow = usePullRequestUnfollow({ item, onDone: onReload });
  const repliesSeen = usePullRequestRepliesSeen({ onDone: onReload });
  const markReplies = repliesSeen.mark;
  const markRepliesRead = useCallback(
    (ids: readonly string[], options?: { unlisted?: boolean }) =>
      markReplies(item, ids, options),
    [markReplies, item],
  );
  const markingReplies = repliesSeen.busyKey === key;
  const actions = useMemo<PullRequestActions>(
    () => ({
      key,
      review: { start: customize, busy: false },
      startReview: { start: startReview, busy: reviewJobBusy },
      reviewJob,
      retryReviewJob: onRetryReviewJob,
      checkout: { start: checkout.start, busy: checkout.busy },
      merge: {
        open: merge.open,
        busy: merge.busy,
        suspended: merge.suspended,
      },
      startSession: onStartSession,
      unfollow: { start: unfollow.start, busy: unfollow.busy },
      markRepliesRead: { start: markRepliesRead, busy: markingReplies },
    }),
    [
      key,
      customize,
      startReview,
      reviewJobBusy,
      reviewJob,
      onRetryReviewJob,
      checkout.start,
      checkout.busy,
      merge.open,
      merge.busy,
      merge.suspended,
      onStartSession,
      unfollow.start,
      unfollow.busy,
      markRepliesRead,
      markingReplies,
    ],
  );
  useLayoutEffect(() => {
    onPublish(() => actions);
  }, [actions, onPublish]);
  // Withdraw only what is OURS: the next pull request's host may already have
  // published by the time this one's cleanup runs.
  useLayoutEffect(
    () => () => onPublish((current) => (current?.key === key ? null : current)),
    [key, onPublish],
  );
  // The dialog renders here, once, whichever surface opened it.
  return <>{merge.dialog}</>;
}
