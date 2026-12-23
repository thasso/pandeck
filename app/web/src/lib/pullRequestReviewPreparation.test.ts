import { describe, expect, it } from "vitest";
import type {
  PullRequestInventoryItem,
  PullRequestViewCheckoutResponse,
} from "@assistant/shared";
import {
  checkoutAnswerOf,
  preparationBlocksSend,
  preparationOwnsDraft,
  preparing,
  retrying,
  reviewLock,
  reviewPress,
  settleReview,
  type ReadyCheckout,
  type ReviewDraftView,
  type ReviewPreparation,
} from "./pullRequestReviewPreparation.ts";

const item = {
  projectId: "pa",
  provider: "forgejo",
  repositoryKey: "acme/pa",
  number: 7,
  headBranch: "feature-7",
} as PullRequestInventoryItem;
const KEY = "forgejo#acme/pa#7";

const ready: ReadyCheckout = {
  status: "created",
  worktreeId: "wt-7",
  branch: "feature-7",
  path: "/checkouts/feature-7",
  head: "a".repeat(40),
  base: {
    branch: "main",
    pullRequestBase: "main",
    matchesPullRequestBase: true,
  },
  taskIds: [],
};

function view(patch: Partial<ReviewDraftView> = {}): ReviewDraftView {
  return {
    draftToken: 1,
    worktreeId: null,
    newWorktree: false,
    projectId: "pa",
    ...patch,
  };
}

const waiting: ReviewPreparation = preparing(item, KEY, {
  draftToken: 1,
  provisionalTaskId: null,
});
const bound: ReviewPreparation = {
  ...waiting,
  phase: { status: "ready", data: ready },
};
const failed: ReviewPreparation = {
  ...waiting,
  phase: { status: "error", error: "dirty" },
};

describe("checkoutAnswerOf", () => {
  it("reads a verified checkout, a refusal and a failure apart", () => {
    const response = (outcome: unknown) =>
      ({
        number: 7,
        headBranch: "feature-7",
        outcome,
      }) as PullRequestViewCheckoutResponse;
    expect(checkoutAnswerOf({ response: response(ready) }, 7)).toEqual({
      kind: "ready",
      outcome: ready,
    });
    expect(
      checkoutAnswerOf(
        {
          response: response({
            status: "refused",
            kind: "dirty",
            reason: "The checkout is dirty.",
          }),
        },
        7,
      ),
    ).toEqual({ kind: "refused", reason: "The checkout is dirty." });
    const thrown = checkoutAnswerOf({ error: new Error("network down.") }, 7);
    expect(thrown.kind).toBe("failed");
    expect(thrown.kind === "failed" && thrown.reason).toBe(
      "network down. Trying again picks up a checkout that was created.",
    );
  });

  it("never reads an answer without a checkout as one", () => {
    // Send unlocks on `ready` alone, so a malformed body must not reach it.
    const answer = checkoutAnswerOf(
      { response: {} as PullRequestViewCheckoutResponse },
      7,
    );
    expect(answer.kind).toBe("failed");
  });
});

describe("which draft a preparation speaks for", () => {
  it("owns the draft it staged while its worktree slot is untouched", () => {
    expect(preparationOwnsDraft(waiting, view())).toBe(true);
    expect(preparationOwnsDraft(bound, view({ worktreeId: "wt-7" }))).toBe(
      true,
    );
  });

  it("stands down for another draft or a first send", () => {
    // Another fresh draft, or the send that consumed this one.
    expect(preparationOwnsDraft(waiting, view({ draftToken: 2 }))).toBe(false);
    expect(preparationOwnsDraft(waiting, view({ draftToken: null }))).toBe(
      false,
    );
  });

  it("keeps the draft until ready, whatever its worktree slot shows", () => {
    // B1 final review, C1: a pick while the checkout prepared used to
    // release the draft, and Send with it.
    for (const preparation of [waiting, failed])
      for (const picked of [
        view({ worktreeId: "wt-other" }),
        view({ newWorktree: true }),
        view({ projectId: "other" }),
      ]) {
        expect(preparationOwnsDraft(preparation, picked)).toBe(true);
        expect(reviewLock(preparation, picked)).toBe(preparation);
        expect(preparationBlocksSend(preparation, picked)).toBe(true);
      }
  });

  it("is an ordinary draft once ready: it speaks only while the draft stands in the checkout", () => {
    expect(reviewLock(bound, view({ worktreeId: "wt-7" }))).toBeNull();
    expect(preparationOwnsDraft(bound, view({ worktreeId: "wt-other" }))).toBe(
      false,
    );
    expect(
      preparationOwnsDraft(
        bound,
        view({ worktreeId: "wt-7", newWorktree: true }),
      ),
    ).toBe(false);
  });

  it("blocks Send until the verified checkout is staged, and only then", () => {
    expect(preparationBlocksSend(waiting, view())).toBe(true);
    expect(preparationBlocksSend(failed, view())).toBe(true);
    expect(preparationBlocksSend(bound, view({ worktreeId: "wt-7" }))).toBe(
      false,
    );
    // A draft the preparation no longer speaks for is not its to block.
    expect(preparationBlocksSend(waiting, view({ draftToken: 2 }))).toBe(false);
    expect(preparationBlocksSend(null, view())).toBe(false);
  });
});

describe("a Review press", () => {
  it("returns to this pull request's draft rather than staging it twice", () => {
    expect(reviewPress(waiting, view(), KEY)).toBe("open");
    expect(reviewPress(bound, view({ worktreeId: "wt-7" }), KEY)).toBe("open");
    expect(reviewPress(failed, view(), KEY)).toBe("retry");
  });

  it("stages a fresh draft for another pull request or a draft that is gone", () => {
    expect(reviewPress(waiting, view(), "forgejo#acme/pa#9")).toBe("stage");
    expect(reviewPress(waiting, view({ draftToken: 2 }), KEY)).toBe("stage");
    expect(reviewPress(null, view(), KEY)).toBe("stage");
  });
});

describe("settling a checkout", () => {
  it("binds a verified checkout into the draft waiting on it", () => {
    expect(
      settleReview(waiting, view(), KEY, { kind: "ready", outcome: ready }),
    ).toEqual({ kind: "bind", outcome: ready, next: bound });
  });

  it("keeps a refusal or a failure on the draft, and retries from there", () => {
    const settled = settleReview(waiting, view(), KEY, {
      kind: "refused",
      reason: "dirty",
    });
    expect(settled).toEqual({ kind: "fail", next: failed });
    expect(retrying(failed)).toEqual(waiting);
  });

  it("binds the draft waiting on it whatever its worktree slot shows", () => {
    // B1 final review, C2: an answer that met a picked worktree used to be
    // a toast and left the preparation loading for good.
    expect(
      settleReview(waiting, view({ worktreeId: "wt-other" }), KEY, {
        kind: "ready",
        outcome: ready,
      }),
    ).toEqual({ kind: "bind", outcome: ready, next: bound });
  });

  it("is a toast for every draft that is no longer waiting on it, and retires what waited", () => {
    const answer = { kind: "ready", outcome: ready } as const;
    // Replaced or sent: the preparation that waited is done with.
    expect(settleReview(waiting, view({ draftToken: 2 }), KEY, answer)).toEqual(
      { kind: "left", next: null },
    );
    // Waiting on another pull request, which keeps waiting.
    expect(settleReview(waiting, view(), "forgejo#acme/pa#9", answer)).toEqual({
      kind: "left",
      next: waiting,
    });
    // Already settled: a second answer cannot rebind it.
    expect(
      settleReview(bound, view({ worktreeId: "wt-7" }), KEY, answer),
    ).toEqual({ kind: "left", next: bound });
    expect(settleReview(null, view(), KEY, answer)).toEqual({
      kind: "left",
      next: null,
    });
  });
});
