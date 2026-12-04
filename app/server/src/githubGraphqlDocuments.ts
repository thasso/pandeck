/**
 * The GitHub GraphQL mutations Pandeck sends and the gateway edge forwards
 * (Task-1448), and the one `node` read it forwards (Task-1450): one copy, so
 * the edge's `github.api` allowlist matches what `gitHosting.ts` sends by
 * exact document. A changed byte here changes both sides at once; a mutation
 * not named here is never forwarded, and no other `node` query is.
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

/** `resolveReviewThread`, variables exactly `{threadId}`. */
export const RESOLVE_REVIEW_THREAD =
  "mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";

/** `unresolveReviewThread`, variables exactly `{threadId}`. */
export const UNRESOLVE_REVIEW_THREAD =
  "mutation($threadId: ID!) { unresolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }";
