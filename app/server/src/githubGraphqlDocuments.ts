/**
 * The GitHub GraphQL mutations Pandeck sends and the gateway edge forwards
 * (Task-1448), the one `node` read it forwards (Task-1450) and the one `user`
 * read: one copy, so the edge's `github.api` allowlist matches what
 * `gitHosting.ts` sends by exact document. A changed byte here changes both
 * sides at once; a mutation not named here is never forwarded, and no other
 * `node` or `user` query is.
 *
 * Import-free on purpose: the gateway may import it (`workerBoundary.test.ts`
 * `GATEWAY_ALLOWED`), and its closure must stay `node:`-only.
 */

/** `markPullRequestReadyForReview`, variables exactly `{id}`. */
export const MARK_READY =
  "mutation MarkReady($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { title } } }";

/**
 * `updateRefs`, variables `{input: {repositoryId, refUpdates}}`. The edge
 * forwards it only as one branch deletion: a zero `afterOid` and `force`.
 */
export const DELETE_REF =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";

/**
 * One review thread's ownership fields by node id, variables exactly `{id}`:
 * what the resolve and reopen flows check before they write. The edge admits
 * this document instead of a general `node` root, which would read any object
 * by its global id.
 */
export const REVIEW_THREAD_OF = `query($id: ID!) {
    node(id: $id) { __typename ... on PullRequestReviewThread {
      id isResolved pullRequest { number repository { nameWithOwner } }
    } }
  }`;

/**
 * One GitHub user's login and numeric account ID by username, variables
 * exactly `{login}` matching {@link WATCH_USER_LOGIN}: how a comment Watch
 * pins the person it names. The edge admits this document by exact text
 * instead of a general `user` root, which would read any user's profile.
 */
export const WATCH_USER =
  "query($login:String!){user(login:$login){login databaseId}}";

/**
 * The username {@link WATCH_USER} takes, on both sides: 1 to 39 ASCII
 * letters, digits, hyphens or underscores, a letter or digit at each end.
 * No `@`, whitespace, other character or longer name.
 */
export const WATCH_USER_LOGIN =
  /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/;

/** `resolveReviewThread`, variables exactly `{threadId}`. */
export const RESOLVE_REVIEW_THREAD =
  "mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";

/** `unresolveReviewThread`, variables exactly `{threadId}`. */
export const UNRESOLVE_REVIEW_THREAD =
  "mutation($threadId: ID!) { unresolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";
