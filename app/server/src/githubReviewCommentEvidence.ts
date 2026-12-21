/**
 * The complete inline review comment list of one GitHub pull request, proven
 * from GitHub's `GET /repos/{owner}/{repo}/pulls/{number}/comments` pages and
 * nothing else: the reads live in `gitHosting.ts`
 * (`githubPullRequestReviewComments`). The page rules are the review list's
 * (`collectGithubPages` in `githubReviewEvidence.ts`): every page a whole
 * `200` answer for exactly this pull request, the pages together proving
 * where the list ends; anything partial, contradictory or over the bound is
 * refused, never truncated.
 *
 * GitHub shows a pending (unsubmitted) review's comments only to their
 * author, and a reply always names a top-level comment as its parent. Each
 * comment keeps only its ID, the ID of the comment it replies to, its
 * creation time and whether another proven account wrote it: no body,
 * diff, path, author identity or link.
 */
import { githubTimestampMs } from "./githubPullRequestLifecycle.ts";
import {
  collectGithubPages,
  githubByOther,
  githubRecord,
  namesGithubPullRequest,
  type GithubReviewPage,
  type GithubReviewTarget,
} from "./githubReviewEvidence.ts";

/** One inline review comment's proven facts. */
export interface GithubReviewComment {
  /** GitHub's numeric comment ID, a positive safe integer. */
  id: number;
  /**
   * The comment this one replies to, a positive safe integer other than
   * `id`; absent for a top-level (original) comment.
   */
  inReplyTo?: number;
  /** When it was created (epoch ms); not when it was published. */
  createdAt: number;
  /**
   * Written by an account with a numeric ID other than the checking
   * account's. False for the checking account and for an unknown (missing)
   * author.
   */
  byOther: boolean;
}

/**
 * Why a list was refused: `evidence` when an answer does not prove the
 * complete list, `account` when it was not made as the account the caller
 * proved, `size` when the list is longer than a check reads. Fixed texts;
 * never GitHub's.
 */
export class GithubReviewCommentRefusal extends Error {
  constructor(readonly kind: "evidence" | "account" | "size") {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent review comment list."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : "GitHub lists more review comments on this pull request than a check reads.",
    );
    this.name = "GithubReviewCommentRefusal";
  }
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function commentOf(
  value: unknown,
  target: GithubReviewTarget,
): GithubReviewComment {
  const refuse = () => new GithubReviewCommentRefusal("evidence");
  const comment = githubRecord(value);
  if (!comment) throw refuse();
  const { id, user } = comment;
  if (!isId(id) || !namesGithubPullRequest(comment.pull_request_url, target))
    throw refuse();
  // Absent: a top-level comment. Present, null included: a real parent.
  let inReplyTo: number | undefined;
  if (Object.hasOwn(comment, "in_reply_to_id")) {
    const parent = comment.in_reply_to_id;
    if (!isId(parent) || parent === id) throw refuse();
    inReplyTo = parent;
  }
  const created = comment.created_at;
  const createdAt =
    typeof created === "string" ? githubTimestampMs(created) : NaN;
  if (!Number.isFinite(createdAt)) throw refuse();
  const byOther = githubByOther(user, target.accountId);
  if (byOther === null) throw refuse();
  return {
    id,
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    createdAt,
    byOther,
  };
}

/**
 * The complete review comment list of `target`, read with `readPage` under
 * `collectGithubPages`' rules (with `confirm`, each full page read once more
 * after the last). Every comment must be well formed and of exactly that
 * pull request. A comment replying to one the list shows as a reply itself
 * is a contradictory chain and refuses the list (`evidence`); a parent the
 * list does not show (a deleted original, say) is no contradiction.
 */
export async function collectGithubReviewComments(
  readPage: (page: number) => Promise<GithubReviewPage>,
  target: GithubReviewTarget,
  options: { confirm: boolean },
): Promise<GithubReviewComment[]> {
  const comments = await collectGithubPages(
    readPage,
    {
      entry: (value) => commentOf(value, target),
      same: (comment, other) =>
        comment.id === other.id &&
        comment.inReplyTo === other.inReplyTo &&
        comment.createdAt === other.createdAt &&
        comment.byOther === other.byOther,
      refuse: (kind) => new GithubReviewCommentRefusal(kind),
    },
    options,
  );
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  for (const { inReplyTo } of comments)
    if (inReplyTo !== undefined && byId.get(inReplyTo)?.inReplyTo !== undefined)
      throw new GithubReviewCommentRefusal("evidence");
  return comments;
}
