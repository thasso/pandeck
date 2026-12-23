/**
 * The fixed reasons a Watch delivery records as its status detail
 * (`watchDelivery.ts`). Server-owned text naming no account, pull request,
 * session or provider answer, so a source whose status must not show
 * restored text keeps exactly these (`watchGithubPullRequestComments.ts`).
 */
export const WATCH_DELIVERY_REASONS = {
  interrupted:
    "Added to chat before delivery status was recorded. This event won't be sent again.",
  uncertain:
    "Couldn't verify admission in the session log. This event won't be replayed automatically.",
  targetUnavailable: "Waiting for the target session to become available.",
  githubConnection:
    "Couldn't check the Watch's GitHub connection. It will retry later.",
  turnStopped: "Added to chat, but the turn stopped.",
  turnFailed:
    "Added to chat, but the turn did not complete successfully. See the session for details.",
  turnNotStarted:
    "The session couldn't start the Watch turn. It will retry later.",
} as const;

const REASONS: ReadonlySet<string> = new Set(
  Object.values(WATCH_DELIVERY_REASONS),
);

/** Whether `text` is exactly one of {@link WATCH_DELIVERY_REASONS}. */
export function isWatchDeliveryReason(text: unknown): text is string {
  return typeof text === "string" && REASONS.has(text);
}
