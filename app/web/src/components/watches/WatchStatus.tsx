import { TriangleAlert } from "lucide-react";
import {
  jiraCommentHref,
  type JiraCommentRef,
  type WatchSummary,
} from "@assistant/shared/watches";
import {
  formatWatchTime,
  WATCH_DELIVERY_LABEL,
  watchCheckedLabel,
} from "../../lib/watches.ts";

/** Links to a batch's newest Jira comments. */
export function WatchCommentLinks({
  comments,
}: {
  comments: readonly JiraCommentRef[];
}) {
  return (
    <>
      {comments.map((ref) => {
        const href = jiraCommentHref(ref);
        return href ? (
          <a
            key={ref.commentId}
            className="text-primary underline"
            href={href}
            target="_blank"
            rel="noreferrer"
          >
            #{ref.commentId}
          </a>
        ) : null;
      })}
    </>
  );
}

/**
 * @component WatchStatus
 * @purpose A Watch's operational lines: last check, newest batch, delivery
 *   outcome and check error (`docs/watches.md`).
 * @useWhen Under a Watch's name in the session inspector and on the Watches
 *   page, so both say the same thing.
 */
export function WatchStatus({ watch }: { watch: WatchSummary }) {
  const { delivery, lastMatch } = watch;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
      <p>
        {watchCheckedLabel(watch)}
        {watch.expiresAtMs !== undefined
          ? ` · Expires ${formatWatchTime(watch.expiresAtMs)}`
          : ""}
      </p>
      {lastMatch ? (
        <div className="flex flex-wrap gap-x-2">
          <span>
            {lastMatch.count} {lastMatch.count === 1 ? "match" : "matches"}{" "}
            {formatWatchTime(lastMatch.matchedAtMs)}
          </span>
          <WatchCommentLinks comments={lastMatch.comments} />
        </div>
      ) : null}
      {delivery ? (
        <p title={formatWatchTime(delivery.atMs)}>
          {WATCH_DELIVERY_LABEL[delivery.state]}
          {delivery.detail ? `: ${delivery.detail}` : ""}
        </p>
      ) : null}
      {watch.checkError ? (
        <p className="flex items-start gap-1 text-destructive">
          <TriangleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 break-words">{watch.checkError}</span>
        </p>
      ) : null}
    </div>
  );
}
