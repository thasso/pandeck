/**
 * The provider-neutral close sequence both hosting providers share, and the
 * merge paths' head-branch deletion rule. Edge-safe: it imports no provider
 * module, so the edge's GitHub close runs the same steps as Pandeck's.
 *
 * Every failure it embeds in its own text passes `describeError` first. The
 * default is the error's own message, which is what Pandeck, Forgejo and the
 * merge paths show; the edge passes its upstream-text mapper instead.
 */
import type { PullRequestCloseResult } from "@assistant/shared/githubMutation";
import { errorText } from "./errors.ts";
import {
  GithubMutationError,
  type GithubApplyHooks,
} from "./githubMutationErrors.ts";

/** The repository a close or a deletion acts in. */
interface RepoRef {
  owner: string;
  repo: string;
}

/** What a merge or a close reports about the head branch it was asked to delete. */
export interface BranchDeletionOutcome {
  branchDeleted: boolean;
  branchDeleteError?: string;
  branchKeptReason?: string;
}

/** Set as the kept reason when the caller's time ran out before the deletion. */
const OUT_OF_TIME_KEPT_REASON =
  "the call ran out of time before the branch could be deleted";

/**
 * Is this pull request's head branch really OURS? Both providers list pull
 * requests opened from FORKS beside their own, and a fork may carry a branch of
 * exactly the same name, so the head repository — not just the ref — decides.
 * A head repository that cannot be read (a deleted fork) proves nothing and is
 * therefore excluded rather than assumed to be this repository.
 */
export function headIsOwnBranch(
  pull: { head?: { ref?: string; repo?: { full_name?: string } | null } },
  headBranch: string,
  ref: RepoRef,
): boolean {
  if (pull.head?.ref !== headBranch) return false;
  const headRepo = pull.head?.repo?.full_name;
  return (
    typeof headRepo === "string" &&
    headRepo.toLowerCase() === `${ref.owner}/${ref.repo}`.toLowerCase()
  );
}

/**
 * Delete a MERGED or CLOSED pull request's head branch — unless another open
 * pull request still targets it as its base.
 *
 * That is what a stack looks like, native or not: the branch just merged is
 * the base of the pull request above it. A native stack's is retargeted by
 * the time the merge reports done, but a plain chain's is not retargeted at
 * all — deleting its base CLOSES it, for good. So any open dependent keeps
 * the branch, and so does a dependents read that failed: a kept branch costs
 * a later cleanup, a closed pull request costs the work on it.
 */
export async function deleteFinishedHeadBranch(
  headBranch: string,
  openPullsTargeting: (branch: string) => Promise<number[]>,
  remove: () => Promise<BranchDeletionOutcome>,
  describeError: (error: unknown) => string = errorText,
): Promise<BranchDeletionOutcome> {
  let dependents: number[];
  try {
    dependents = await openPullsTargeting(headBranch);
  } catch (err) {
    return {
      branchDeleted: false,
      branchKeptReason: `whether another open pull request targets it could not be checked (${describeError(err)})`,
    };
  }
  if (dependents.length > 0) {
    const list = dependents.map((number) => `#${number}`).join(", ");
    return {
      branchDeleted: false,
      branchKeptReason: `${list} still ${dependents.length === 1 ? "targets" : "target"} it as base, and deleting it could close ${dependents.length === 1 ? "that pull request" : "them"}; delete it once nothing targets it`,
    };
  }
  return remove();
}

/**
 * Refuse a close whose target is not the exact OPEN pull request at the exact
 * head the caller decided about. Both providers write the state transition
 * without a precondition of their own, so this pre-read IS the precondition.
 */
function requireClosablePull(
  prNumber: number,
  pull: { state?: string; merged?: boolean; head?: { sha?: string } } | null,
  expectedHeadSha: string,
): void {
  if (!pull)
    throw new GithubMutationError(
      `Pull request #${prNumber} could not be read.`,
    );
  if (pull.merged === true)
    throw new GithubMutationError(
      `Pull request #${prNumber} is already merged.`,
    );
  if (pull.state !== "open")
    throw new GithubMutationError(
      `Pull request #${prNumber} is ${pull.state || "not open"}; nothing was closed.`,
    );
  const headSha = pull.head?.sha ?? "";
  if (headSha.toLowerCase() !== expectedHeadSha.toLowerCase())
    throw new GithubMutationError(
      `Pull request #${prNumber} head moved from ${expectedHeadSha} to ${headSha || "an unreported commit"}; nothing was closed.`,
    );
}

/** Read the post-write state into an honest result, partials included. */
function closeResultFrom(
  prNumber: number,
  headSha: string,
  after: { state: string; merged: boolean; headSha: string },
): PullRequestCloseResult {
  if (after.merged)
    throw new GithubMutationError(
      `Pull request #${prNumber} merged while it was being closed; it was not closed.`,
    );
  if (after.headSha.toLowerCase() !== headSha.toLowerCase())
    return {
      number: prNumber,
      closed: false,
      headSha,
      unconfirmedReason: `the close was sent, but the pull request head moved from ${headSha} to ${after.headSha || "an unreported commit"} before closure could be confirmed.`,
    };
  if (after.state === "closed")
    return { number: prNumber, closed: true, headSha };
  return {
    number: prNumber,
    closed: false,
    headSha,
    unconfirmedReason: `the close was sent but the pull request still reports state ${after.state || "unknown"}.`,
  };
}

/** The provider steps {@link closePullRequestWith} orders for both backends. */
export interface CloseSteps<Pull> {
  read(): Promise<Pull | null>;
  postComment(body: string): Promise<{ url?: string }>;
  close(): Promise<void>;
  /** The post-write state, in the shape {@link closeResultFrom} reads. */
  state(pull: Pull | null): { state: string; merged: boolean; headSha: string };
  openPullsTargeting(branch: string): Promise<number[]>;
  /** Open pull requests whose head is this repository's `branch`. */
  openPullsHeadedBy(branch: string): Promise<number[]>;
  /** Delete `branch` only while it still points at `headSha`. */
  removeBranch(branch: string, headSha: string): Promise<BranchDeletionOutcome>;
}

/** What the caller decided: the exact head, the optional comment and deletion. */
export interface CloseOptions {
  expectedHeadSha: string;
  comment?: string;
  deleteBranch?: boolean;
}

/**
 * Close one pull request: prove the head, post the comment, prove the head
 * again, close, confirm, then delete the head branch when asked. Both
 * providers share this order; only the HTTP calls differ.
 *
 * `hooks.stopBefore`, when given, is asked after every awaited read and before
 * each write that read leads to: the comment, the close and the deletion.
 * Stopping before the comment or the close refuses (naming a comment that
 * already landed); stopping before the deletion keeps the branch of a close
 * that already landed. Without hooks the sequence is Pandeck's.
 */
export async function closePullRequestWith<
  Pull extends {
    state?: string;
    merged?: boolean;
    head?: {
      ref?: string;
      sha?: string;
      repo?: { full_name?: string } | null;
    };
  },
>(
  prNumber: number,
  options: CloseOptions,
  ref: RepoRef,
  steps: CloseSteps<Pull>,
  hooks: Partial<GithubApplyHooks> = {},
): Promise<PullRequestCloseResult> {
  const describe = hooks.describeError ?? errorText;
  let before = await steps.read();
  requireClosablePull(prNumber, before, options.expectedHeadSha);
  const comment = options.comment?.trim();
  let commentUrl: string | undefined;
  /** Appended to a refusal once the comment is already on the pull request. */
  let commentNote = "";
  if (comment) {
    const stop = hooks.stopBefore?.();
    if (stop) throw new GithubMutationError(stop);
    let postedUrl: string | undefined;
    try {
      postedUrl = (await steps.postComment(comment)).url;
    } catch (err) {
      throw new GithubMutationError(
        `The closing comment on pull request #${prNumber} could not be posted (${describe(err)}); nothing was closed.`,
      );
    }
    // "" still marks the comment as posted when its URL is absent or dropped.
    commentUrl =
      (postedUrl && hooks.projectUrl
        ? hooks.projectUrl(postedUrl)
        : postedUrl) ?? "";
    commentNote = ` The closing comment was already posted${commentUrl ? ` (${commentUrl})` : ""}.`;
    // Posting is a full round trip after the head check: prove the head again
    // so a push that landed meanwhile is refused, not closed unseen.
    try {
      before = await steps.read();
      requireClosablePull(prNumber, before, options.expectedHeadSha);
    } catch (err) {
      throw new GithubMutationError(`${describe(err)}${commentNote}`);
    }
  }
  // Outside the proof's `try`: a stop is not a failed read.
  const stop = hooks.stopBefore?.();
  if (stop) throw new GithubMutationError(`${stop}${commentNote}`);
  const commented = commentUrl !== undefined ? { commentUrl } : {};
  // A failed close request does not prove the close did not land (a reset
  // connection, an unreadable answer), so the read below decides.
  let closeError: unknown;
  try {
    await steps.close();
  } catch (err) {
    closeError = err;
  }
  let result: PullRequestCloseResult;
  try {
    const after = steps.state(await steps.read());
    if (closeError !== undefined && after.state !== "closed")
      throw new CloseRefused(
        `${describe(closeError)} Pull request #${prNumber} is still ${after.merged ? "merged" : after.state || "not closed"}.${commentNote}`,
      );
    result = {
      ...closeResultFrom(prNumber, options.expectedHeadSha, after),
      ...commented,
    };
  } catch (err) {
    if (err instanceof CloseRefused) throw new GithubMutationError(err.message);
    result = {
      number: prNumber,
      closed: false,
      headSha: options.expectedHeadSha,
      unconfirmedReason:
        closeError !== undefined
          ? `the close request failed (${describe(closeError)}) and whether it landed could not be confirmed (${describe(err)}).`
          : `the close was sent but its state could not be confirmed (${describe(err)}).`,
      ...commented,
    };
  }
  if (options.deleteBranch !== true) return result;
  return { ...result, ...(await deleteClosedHeadBranch()) };

  async function deleteClosedHeadBranch(): Promise<BranchDeletionOutcome> {
    const headBranch = before?.head?.ref ?? "";
    if (!result.closed)
      return {
        branchDeleted: false,
        branchKeptReason: "closure was not confirmed",
      };
    if (!headBranch || !headIsOwnBranch(before!, headBranch, ref))
      return {
        branchDeleted: false,
        branchKeptReason:
          "the head branch is not one of this repository's own branches (a fork, or unreported)",
      };
    // Deleting a branch closes every open pull request whose head it is, so
    // another one opened from the same branch keeps it, as a dependent does.
    let sharing: number[];
    try {
      sharing = (await steps.openPullsHeadedBy(headBranch)).filter(
        (number) => number !== prNumber,
      );
    } catch (err) {
      return {
        branchDeleted: false,
        branchKeptReason: `whether another open pull request uses it as head could not be checked (${describe(err)})`,
      };
    }
    if (sharing.length > 0) {
      const list = sharing.map((number) => `#${number}`).join(", ");
      return {
        branchDeleted: false,
        branchKeptReason: `${list} still ${sharing.length === 1 ? "uses" : "use"} it as head, and deleting it would close ${sharing.length === 1 ? "that pull request" : "them"}`,
      };
    }
    return deleteFinishedHeadBranch(
      headBranch,
      steps.openPullsTargeting,
      async () =>
        hooks.stopBefore?.()
          ? { branchDeleted: false, branchKeptReason: OUT_OF_TIME_KEPT_REASON }
          : steps.removeBranch(headBranch, options.expectedHeadSha),
      describe,
    );
  }
}

/** A close request that failed and whose pull request reads as still open. */
class CloseRefused extends Error {}
