/**
 * The comments of one GitHub issue, proven from GitHub GraphQL answers and
 * nothing else: the read lives in `gitHosting.ts` (`githubIssueComments`).
 *
 * The list is rooted at the repository and asks for the number through
 * `issueOrPullRequest`, as the issue state read does
 * (`githubIssueEvidence.ts`): every page must prove a literal `Issue` of
 * exactly that number in exactly that repository (ignoring ASCII case), with
 * a literal `OPEN` or `CLOSED` and exactly the caller's pinned node ID. A
 * pull request of that number, a missing or moved issue and any answer with
 * GraphQL `errors`, partial data included, prove nothing. The issue's state
 * may change between pages; it is never part of the list.
 *
 * The comment connection is walked by the pull request comment rules
 * (`collectGithubCommentConnection`): at most 100 per page and ten pages,
 * one total, exact page lengths, fresh continuations, unique canonical IDs
 * and valid creation times, the whole list before any of it counts, and
 * more than 1,000 comments refused on the first page. Per comment only its
 * numeric ID, creation time and author kind are kept: a User's numeric
 * account ID, GitHub's own `Bot` type, or neither.
 *
 * The first page's proven issue (number, node ID, state) may be handed to
 * the caller once, as soon as that page proves it and before its comments
 * are parsed: a later page's failure or the size bound never takes it back.
 *
 * No title, body, comment text, URL, login, cursor or GitHub error text is
 * asked for, kept or passed on; refusals carry fixed texts.
 */
import {
  githubIssueObservation,
  type GithubIssueObservation,
  type GithubIssueTarget,
} from "./githubIssueEvidence.ts";
import {
  collectGithubCommentConnection,
  type GithubCommentListRefuse,
  type GithubPullRequestComment,
} from "./githubPullRequestCommentEvidence.ts";
import type { GithubGraphqlRefuse } from "./githubThreadResolutionEvidence.ts";

/**
 * The list document: the issue's state proof and one page of its comments,
 * each with only its ID, creation time and author's type (and a User's
 * account ID). Variables exactly `{owner, name, number, after}`; `after` is
 * null for the first page. The gateway forwards it as a `repository` read
 * (`graphql.query`); a pull request's inline fragment selects nothing, so
 * only its type comes back.
 */
export const GITHUB_ISSUE_COMMENTS =
  "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){nameWithOwner issueOrPullRequest(number:$number){__typename ... on Issue{id number state repository{nameWithOwner} comments(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{fullDatabaseId createdAt author{__typename ... on User{databaseId}}}}}}}}";

/**
 * Why an issue comment list was refused beyond what the issue's own proof
 * refuses (`GithubIssueRefusal`). `evidence`: the pages do not prove the
 * list; `account`: made as another account than the one the caller proved;
 * `size`: more comments than a read takes; `throttled`: GitHub rate limited
 * the read, with `retryAt` from a valid `Retry-After` when it sent one;
 * `replaced`: the number names another issue node than the pinned one.
 * Fixed texts; never GitHub's.
 */
export class GithubIssueCommentRefusal extends Error {
  constructor(
    readonly kind: "evidence" | "account" | "size" | "throttled" | "replaced",
    readonly retryAt?: number,
  ) {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent list of this issue's comments."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : kind === "size"
            ? "This issue has more comments than a check reads."
            : kind === "replaced"
              ? "This issue number no longer names the pinned issue."
              : "GitHub rate limited the read.",
    );
    this.name = "GithubIssueCommentRefusal";
  }
}

/** The refusal of an issue comment page's envelope. */
export const githubIssueCommentRefuse: GithubGraphqlRefuse = (kind, retryAt) =>
  new GithubIssueCommentRefusal(kind, retryAt);

const listRefuse: GithubCommentListRefuse = (kind) =>
  new GithubIssueCommentRefusal(kind);

/** The issue a list read asks for, with its pinned node ID. */
export interface GithubIssueCommentTarget extends GithubIssueTarget {
  /** The issue's node ID a proof of this issue returned. */
  nodeId: string;
}

/** One issue comment as a check keeps it, transiently. */
export type GithubIssueComment = GithubPullRequestComment;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Every comment of `target`, in GitHub's order, read with `readPage` (the
 * `data` of one whole {@link GITHUB_ISSUE_COMMENTS} answer without `errors`)
 * one page at a time, at most ten. Each page must first prove the issue as
 * `githubIssueObservation` does (`GithubIssueRefusal` otherwise: `pullRequest`
 * for a pull request of that number, `evidence` for anything else) with
 * exactly `target.nodeId` (`replaced` otherwise); its comment connection is
 * then read by {@link collectGithubCommentConnection} (`evidence`, `size`).
 *
 * `observe` gets the first page's proven issue, a fresh copy, synchronously
 * and at most once, before that page's comments are parsed and without
 * waiting for any later page. Its throw, like a failure, refusal or throw of
 * `readPage`, leaves every later page unsent and reaches the caller
 * unchanged. Only a whole list is returned; never part of one.
 */
export async function collectGithubIssueComments(
  readPage: (after: string | null) => Promise<Record<string, unknown>>,
  target: GithubIssueCommentTarget,
  observe?: (issue: GithubIssueObservation) => void,
): Promise<GithubIssueComment[]> {
  let first = true;
  return collectGithubCommentConnection(
    readPage,
    (data) => {
      const issue = githubIssueObservation(data, target);
      if (issue.nodeId !== target.nodeId)
        throw new GithubIssueCommentRefusal("replaced");
      if (first) {
        first = false;
        observe?.({ ...issue });
      }
      // Proven an `Issue` node of this repository just above.
      return record(record(data.repository)?.issueOrPullRequest)?.comments;
    },
    listRefuse,
  );
}
