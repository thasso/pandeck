/**
 * Review on a pull request: open the editable new-session draft now, prepare
 * the checkout behind it, and stage that checkout into the draft when the
 * server answers. Every decision is in `lib/pullRequestReviewPreparation.ts`;
 * this owns the request, the React state and the toasts.
 *
 * It lives in the App rather than on the pull request's surface. The press
 * navigates to the draft, which unmounts that surface, and the answer still has
 * to land somewhere.
 *
 * While the checkout is preparing or has failed, `lock` holds the draft's
 * worktree and project for it; the App refuses every other pick while it is
 * set. `cancel` releases the draft as an ordinary one.
 *
 * Progress lives in this browser only: a reload loses an in-flight
 * preparation. The server finishes the checkout anyway, and pressing Review
 * again finds it and brings it up to date.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { PullRequestInventoryItem } from "@assistant/shared";
import { ready } from "../../lib/loadState.ts";
import { pullRequestRowId } from "../../lib/pullRequestInbox.ts";
import {
  checkoutAnswerOf,
  preparationBlocksSend,
  preparationOwnsDraft,
  preparing,
  retrying,
  reviewLock,
  reviewPress,
  settleReview,
  type CheckoutAnswer,
  type ReadyCheckout,
  type ReviewDraftView,
  type ReviewPreparation,
} from "../../lib/pullRequestReviewPreparation.ts";
import { checkoutPullRequestFromView } from "../../lib/pullRequestsApi.ts";
import { showToast, TOAST_DWELL_MS } from "../../lib/toast.ts";

/** What the App does for a preparation; read at the moment it is needed. */
export interface ReviewPreparationHost {
  view: ReviewDraftView;
  /** The user is looking at the new-session draft right now. */
  onDraftRoute: boolean;
  /**
   * Stage a fresh editable draft for this pull request, with no worktree yet,
   * navigate to it, and say what it staged.
   */
  stage: (item: PullRequestInventoryItem) => {
    draftToken: number;
    provisionalTaskId: string | null;
  };
  /** Stage the verified checkout into the draft `stage` made. */
  bind: (
    item: PullRequestInventoryItem,
    outcome: ReadyCheckout,
    provisionalTaskId: string | null,
  ) => void;
  /** Show the staged draft, as it is. */
  openDraft: () => void;
  /** A checkout landed: refetch the inventory that joins it. */
  inventoryChanged: () => void;
  /**
   * "Cancel review checkout": drop the pull request's review context from the
   * draft, leaving its text editable and its worktree for the user to pick.
   */
  release: () => void;
}

export interface PullRequestReviewPreparation {
  /** The preparation the draft on screen shows, or `null`. */
  preparation: ReviewPreparation | null;
  /** Send waits for the checkout. */
  blocksSend: boolean;
  /**
   * The preparation the draft's worktree and project are locked to, while it
   * is preparing or failed; `null` when the draft picks freely.
   */
  lock: ReviewPreparation | null;
  /** The Review press. */
  review: (item: PullRequestInventoryItem) => void;
  /** Retry the draft's failed checkout. */
  retry: () => void;
  /** Cancel review checkout: the draft goes on as an ordinary one. */
  cancel: () => void;
}

export function usePullRequestReviewPreparation(
  host: ReviewPreparationHost,
): PullRequestReviewPreparation {
  const [state, setState] = useState<ReviewPreparation | null>(null);
  // The ref is what an answer arriving between renders reads; `commit` keeps
  // it and the state in step.
  const current = useRef<ReviewPreparation | null>(null);
  const commit = useCallback((next: ReviewPreparation | null) => {
    current.current = next;
    setState(next);
  }, []);
  const hostRef = useRef(host);
  useLayoutEffect(() => {
    hostRef.current = host;
  });
  /** One request per pull request, whichever draft is waiting on it. */
  const inFlight = useRef(new Set<string>());
  /**
   * Requests whose draft the user cancelled: their answer is no news to
   * anyone, so it lands silently. A new Review of that pull request wants it
   * again.
   */
  const cancelled = useRef(new Set<string>());

  /** The toast's "Review it": a fresh draft, already holding its checkout. */
  const adopt = useCallback(
    (item: PullRequestInventoryItem, outcome: ReadyCheckout) => {
      const live = hostRef.current;
      const draft = live.stage(item);
      live.bind(item, outcome, draft.provisionalTaskId);
      commit({
        ...preparing(item, pullRequestRowId(item), draft),
        phase: ready(outcome),
      });
    },
    [commit],
  );

  const settle = useCallback(
    (item: PullRequestInventoryItem, key: string, answer: CheckoutAnswer) => {
      const live = hostRef.current;
      if (answer.kind === "ready") live.inventoryChanged();
      if (cancelled.current.delete(key)) return;
      const settlement = settleReview(current.current, live.view, key, answer);
      switch (settlement.kind) {
        case "bind": {
          const { next, outcome } = settlement;
          live.bind(next.item, outcome, next.provisionalTaskId);
          commit(next);
          // The draft holds the answer, but the user is elsewhere: say so,
          // and offer the way back. Never navigate there.
          if (!live.onDraftRoute)
            showToast(
              `#${next.item.number}: the checkout of ${outcome.branch} is ready.`,
              {
                tone: "success",
                durationMs: TOAST_DWELL_MS,
                action: {
                  label: "Open draft",
                  onClick: () => hostRef.current.openDraft(),
                },
              },
            );
          return;
        }
        case "fail": {
          const { next } = settlement;
          commit(next);
          if (!live.onDraftRoute && next.phase.status === "error")
            showToast(
              `The checkout for #${next.item.number} failed: ${next.phase.error}`,
              {
                tone: "error",
                durationMs: TOAST_DWELL_MS,
                action: {
                  label: "Open draft",
                  onClick: () => hostRef.current.openDraft(),
                },
              },
            );
          return;
        }
        case "left":
          commit(settlement.next);
          if (answer.kind === "ready") {
            const { outcome } = answer;
            showToast(
              `#${item.number}: the checkout of ${outcome.branch} is ready.`,
              {
                tone: "success",
                durationMs: TOAST_DWELL_MS,
                action: {
                  label: "Review it",
                  onClick: () => adopt(item, outcome),
                },
              },
            );
            return;
          }
          showToast(
            answer.kind === "refused"
              ? `#${item.number}: ${answer.reason}`
              : `The checkout for #${item.number} did not complete: ${answer.reason}`,
            { tone: "error", durationMs: TOAST_DWELL_MS },
          );
          return;
      }
    },
    [commit, adopt],
  );

  const request = useCallback(
    (item: PullRequestInventoryItem) => {
      const key = pullRequestRowId(item);
      if (inFlight.current.has(key)) return;
      inFlight.current.add(key);
      void checkoutPullRequestFromView({
        projectId: item.projectId,
        provider: item.provider,
        repositoryKey: item.repositoryKey,
        number: item.number,
      })
        .then(
          (response) => checkoutAnswerOf({ response }, item.number),
          (error: unknown) => checkoutAnswerOf({ error }, item.number),
        )
        .then((answer) => {
          inFlight.current.delete(key);
          settle(item, key, answer);
        });
    },
    [settle],
  );

  const review = useCallback(
    (item: PullRequestInventoryItem) => {
      const live = hostRef.current;
      const key = pullRequestRowId(item);
      cancelled.current.delete(key);
      const press = reviewPress(current.current, live.view, key);
      if (press !== "stage") {
        live.openDraft();
        if (press === "retry" && current.current) {
          commit(retrying(current.current));
          request(current.current.item);
        }
        return;
      }
      commit(preparing(item, key, live.stage(item)));
      request(item);
    },
    [commit, request],
  );

  const retry = useCallback(() => {
    const preparation = current.current;
    if (
      !preparationOwnsDraft(preparation, hostRef.current.view) ||
      preparation.phase.status !== "error"
    )
      return;
    commit(retrying(preparation));
    request(preparation.item);
  }, [commit, request]);

  const cancel = useCallback(() => {
    const live = hostRef.current;
    const preparation = reviewLock(current.current, live.view);
    if (!preparation) return;
    if (inFlight.current.has(preparation.key))
      cancelled.current.add(preparation.key);
    commit(null);
    live.release();
  }, [commit]);

  return {
    preparation: preparationOwnsDraft(state, host.view) ? state : null,
    blocksSend: preparationBlocksSend(state, host.view),
    lock: reviewLock(state, host.view),
    review,
    retry,
    cancel,
  };
}
