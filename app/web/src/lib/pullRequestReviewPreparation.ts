/**
 * The Pull Requests view's Review, as a state machine.
 *
 * Review opens its editable new-session draft AT ONCE and prepares the checkout
 * behind it (`POST /api/pull-requests/checkout`). The draft says how that goes —
 * preparing, ready, or failed with the reason and a retry — and Send stays
 * disabled until the server has answered with a verified checkout, which is
 * then staged as the draft's worktree exactly as the old wait-then-stage path
 * staged it. A session therefore never starts outside the checkout it reviews.
 *
 * Two identities are kept apart:
 *
 *  - The REQUEST is per pull request (`pullRequestRowId`). One runs at a time
 *    per pull request, so a double click, or A → B → A, cannot race two
 *    checkouts of one pull request into the server's lock.
 *  - The DRAFT is per press, named by the staged draft's token. Any other
 *    fresh draft, and the first send, retire that token, and with it the claim
 *    of this preparation on the draft.
 *
 * When a request settles, the draft that is CURRENT and still waiting on this
 * pull request takes the answer. Otherwise the user has left, and the answer
 * goes on a toast naming the pull request. Nothing here ever navigates on a
 * late answer.
 *
 * Framework-free: the hook (`usePullRequestReviewPreparation`) owns the
 * request, the toasts and the React state; this owns every decision.
 */
import type {
  PullRequestCheckoutOutcome,
  PullRequestInventoryItem,
  PullRequestViewCheckoutResponse,
} from "@assistant/shared";
import { failed, loading, ready, type LoadState } from "./loadState.ts";

/** A checkout that exists and stands on the pull request's head. */
export type ReadyCheckout = Exclude<
  PullRequestCheckoutOutcome,
  { status: "refused" }
>;

/** One settled request, in the terms the draft and the toasts use. */
export type CheckoutAnswer =
  | { kind: "ready"; outcome: ReadyCheckout }
  /** The server answered, and refused: nothing was done. */
  | { kind: "refused"; reason: string }
  /** No usable answer: the outcome is unknown, and a retry converges. */
  | { kind: "failed"; reason: string };

/**
 * The checkout behind the draft, as the app's one async state: `loading` while
 * it prepares, `ready` with the verified checkout, `error` with the reason a
 * refusal or a failure gave.
 */
type ReviewPreparationPhase = LoadState<ReadyCheckout>;

export interface ReviewPreparation {
  /** The pull request, as `pullRequestRowId` writes it. */
  key: string;
  item: PullRequestInventoryItem;
  /** The staged draft this preparation belongs to. */
  draftToken: number;
  /**
   * The Task staged before the checkout answered, from the pull request's own
   * links. The checkout's answer may name a stronger one; it replaces this
   * only while the user has not changed the Task themselves.
   */
  provisionalTaskId: string | null;
  phase: ReviewPreparationPhase;
}

/** What the new-session draft holds now, as far as a preparation cares. */
export interface ReviewDraftView {
  /** The staged review draft's token; `null` once none is staged. */
  draftToken: number | null;
  worktreeId: string | null;
  newWorktree: boolean;
  projectId: string | null;
}

/** Turn the checkout endpoint's answer, or its throw, into one answer. */
export function checkoutAnswerOf(
  result: { response: PullRequestViewCheckoutResponse } | { error: unknown },
  number: number,
): CheckoutAnswer {
  if ("response" in result) {
    const outcome = result.response?.outcome;
    if (outcome?.status === "refused")
      return { kind: "refused", reason: outcome.reason };
    if (outcome && typeof outcome.worktreeId === "string")
      return { kind: "ready", outcome };
    return {
      kind: "failed",
      reason: `The server's answer for #${number} named no checkout. Trying again picks up a checkout that was created.`,
    };
  }
  const message =
    result.error instanceof Error ? result.error.message : String(result.error);
  // An answered refusal and a response that never came back are not told
  // apart here, deliberately: both leave a checkout the next attempt reads
  // for itself, and the sentence says so rather than claiming which it was.
  return {
    kind: "failed",
    reason: `${message} Trying again picks up a checkout that was created.`,
  };
}

/**
 * The preparation still speaks for the draft on screen: that draft is the one
 * it staged, and its worktree slot is still the one the preparation fills.
 * A worktree, "+ New worktree" or another project the user picked meanwhile
 * is their choice of where the session runs, and the preparation stands down
 * instead of overwriting it.
 */
export function preparationOwnsDraft(
  preparation: ReviewPreparation | null,
  view: ReviewDraftView,
): preparation is ReviewPreparation {
  if (!preparation || view.draftToken !== preparation.draftToken) return false;
  if (view.newWorktree) return false;
  if (view.projectId !== preparation.item.projectId) return false;
  const bound =
    preparation.phase.status === "ready"
      ? preparation.phase.data.worktreeId
      : null;
  return view.worktreeId === bound;
}

/** Send waits for the verified checkout of the draft it is about. */
export function preparationBlocksSend(
  preparation: ReviewPreparation | null,
  view: ReviewDraftView,
): boolean {
  return (
    preparationOwnsDraft(preparation, view) &&
    preparation.phase.status !== "ready"
  );
}

/**
 * A Review press.
 *
 * - `open`: this pull request's draft is already the one staged, preparing or
 *   ready. Show it, without touching what the user typed or starting a second
 *   checkout (a double click, or Review again from the pull request's page).
 * - `retry`: as `open`, after a failure. The press is the retry.
 * - `stage`: a fresh draft for this pull request.
 */
export function reviewPress(
  preparation: ReviewPreparation | null,
  view: ReviewDraftView,
  key: string,
): "open" | "retry" | "stage" {
  if (!preparationOwnsDraft(preparation, view) || preparation.key !== key)
    return "stage";
  return preparation.phase.status === "error" ? "retry" : "open";
}

/** A preparation that has just been staged, waiting on its checkout. */
export function preparing(
  item: PullRequestInventoryItem,
  key: string,
  draft: { draftToken: number; provisionalTaskId: string | null },
): ReviewPreparation {
  return { key, item, ...draft, phase: loading() };
}

export type ReviewSettlement =
  /** The draft takes the checkout: stage it, and Send unlocks. */
  | { kind: "bind"; next: ReviewPreparation; outcome: ReadyCheckout }
  /** The draft takes the failure: say it there, with Retry. */
  | { kind: "fail"; next: ReviewPreparation }
  /** No draft waits on this pull request any more: say it on a toast. */
  | { kind: "left" };

/** Where one settled request for pull request `key` lands. */
export function settleReview(
  preparation: ReviewPreparation | null,
  view: ReviewDraftView,
  key: string,
  answer: CheckoutAnswer,
): ReviewSettlement {
  if (
    !preparationOwnsDraft(preparation, view) ||
    preparation.key !== key ||
    preparation.phase.status !== "loading"
  )
    return { kind: "left" };
  if (answer.kind === "ready")
    return {
      kind: "bind",
      outcome: answer.outcome,
      next: {
        ...preparation,
        phase: ready(answer.outcome),
      },
    };
  return {
    kind: "fail",
    next: {
      ...preparation,
      phase: failed(answer.reason),
    },
  };
}

/** Back to preparing, for a retry of a failed preparation. */
export function retrying(preparation: ReviewPreparation): ReviewPreparation {
  return { ...preparation, phase: loading() };
}
