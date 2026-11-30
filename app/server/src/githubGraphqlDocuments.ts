/**
 * The GitHub GraphQL mutations Pandeck sends and the gateway edge forwards
 * (Task-1448): one copy, so the edge's `github.api` allowlist matches what
 * `gitHosting.ts` sends by exact document. A changed byte here changes both
 * sides at once; a mutation not named here is never forwarded.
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
