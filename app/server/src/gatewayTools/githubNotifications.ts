/**
 * The edge's `github_list_notifications` (Task-1551 B1, Task-1615): Pandeck's
 * local tool's schema, request and rows (`githubListNotifications` in
 * `githubRead.ts`), on both channels, run with the personal access token on
 * the gateway page only. GitHub lets neither the GitHub App nor a
 * fine-grained token read notifications, so the route never falls back to
 * the user's App token (`githubPatRoute`): without a usable, proven token
 * the call answers a fixed text and sends nothing.
 */
import {
  githubListNotifications,
  type GithubListNotificationsParams,
} from "../githubRead.ts";
import {
  GITHUB_LIST_NOTIFICATIONS_DESCRIPTION,
  githubListNotificationsParamsSchema,
} from "../githubReadSchemas.ts";
import type { GithubToolDescriptor } from "./descriptor.ts";
import { runEdgeGithubRead } from "./githubEdgeRead.ts";

/** T-N3: GitHub refused the token for notifications. */
const NOTIFICATIONS_REFUSED_TEXT =
  "GitHub refused to list notifications with the gateway's personal access token: it needs a classic token with the notifications scope (fine-grained tokens cannot read notifications), or the rate limit is spent.";

export const githubListNotificationsEdge: GithubToolDescriptor = {
  name: "github_list_notifications",
  integration: "github",
  effect: "read",
  actionKey: "github:read",
  description: `${GITHUB_LIST_NOTIFICATIONS_DESCRIPTION} Uses the personal access token on the gateway page.`,
  inputSchema: githubListNotificationsParamsSchema,
  // 100 rows of long, escape-heavy titles and URLs (`githubNotifications.test.ts`).
  maxResultChars: 250_000,
  execute: (params, ctx) =>
    runEdgeGithubRead(
      ctx,
      (config) =>
        githubListNotifications(
          config,
          params as GithubListNotificationsParams,
          { signal: ctx.signal },
        ),
      { patOnly: true, statusTexts: { 403: NOTIFICATIONS_REFUSED_TEXT } },
    ),
};
