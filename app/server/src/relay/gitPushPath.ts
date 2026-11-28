/**
 * The relay's side of the edge's git push route (Task-1447): relay-local
 * copies of `gateway/gitPush.ts`'s constants, since the relay imports only
 * `node:` and itself (`workerBoundary.test.ts`). `gitCredential.test.ts` pins
 * every one to the edge's.
 *
 * - `git-credential` serves a push ticket for the route's loopback form,
 *   `http://127.0.0.1:<port>/github-git/<owner>/<repo>[.git]`.
 */

export const GIT_PUSH_PREFIX = "/github-git/";
