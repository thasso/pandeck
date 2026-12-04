/**
 * The relay's side of the edge's git push route (Task-1447): relay-local
 * copies of `gateway/gitPush.ts`'s constants, since the relay imports only
 * `node:` and itself (`workerBoundary.test.ts`). `gitCredential.test.ts` pins
 * the prefix and `pushFraming.test.ts` the ALPN and shown paths to the
 * edge's.
 *
 * - `git-credential` serves a push ticket for the route's loopback form,
 *   `http://127.0.0.1:<port>/github-git/<owner>/<repo>[.git]`.
 * - The push tunnel offers the edge's ALPN and records each push under one
 *   of the edge's fixed shown paths, never the owner, repository or query.
 */

export const GIT_PUSH_PREFIX = "/github-git/";
/** The edge's ALPN protocol for a push connection. */
export const PUSH_ALPN = "pandeck-push/1";
export const GIT_PUSH_SHOWN_PATHS = {
  infoRefs: "/github-git/info-refs",
  receivePack: "/github-git/receive-pack",
  uploadPack: "/github-git/upload-pack",
  other: "/github-git/other",
} as const;

/** The fixed path a push target is recorded under, else undefined. */
export function gitPushShownPath(url: string): string | undefined {
  if (!url.startsWith(GIT_PUSH_PREFIX)) return undefined;
  const path = url.split("?")[0]!;
  if (path.endsWith("/info/refs")) return GIT_PUSH_SHOWN_PATHS.infoRefs;
  if (path.endsWith("/git-receive-pack"))
    return GIT_PUSH_SHOWN_PATHS.receivePack;
  if (path.endsWith("/git-upload-pack")) return GIT_PUSH_SHOWN_PATHS.uploadPack;
  return GIT_PUSH_SHOWN_PATHS.other;
}
