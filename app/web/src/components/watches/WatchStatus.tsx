import { TriangleAlert } from "lucide-react";
import {
  githubActionsRunHref,
  githubActionsRunMatchRef,
  githubActionsWorkflowMatchRef,
  githubCommitHref,
  githubIssueCommentHref,
  githubIssueHref,
  githubIssuePageCommentHref,
  githubPullRequestHref,
  githubReviewCommentHref,
  githubReviewHref,
  githubReviewRequestMatchRef,
  gmailThreadMatchRef,
  jiraCommentHref,
  slackThreadHref,
  type WatchEventRefs,
  type WatchSummary,
} from "@assistant/shared/watches";
import {
  formatWatchTime,
  githubActionsRunConclusionLabel,
  githubCiOutcomeLabel,
  githubIssueCommentMatchRefs,
  githubIssueEventLabel,
  githubIssueMatchRef,
  githubPullRequestCommentMatchRefs,
  githubReviewVerdictLabel,
  githubThreadReplyMatchRefs,
  githubThreadResolutionMatchRef,
  githubWatchEventLabel,
  githubWatchLocator,
  shortCommit,
  WATCH_DELIVERY_LABEL,
  watchCheckedLabel,
} from "../../lib/watches.ts";

/**
 * Up to three external locators, or with `allPulls` every pull request a
 * review request match names. Imported chat origins may be malformed.
 */
export function WatchMatchLinks({
  refs,
  includeIssue = false,
  allPulls = false,
}: {
  refs: WatchEventRefs;
  includeIssue?: boolean;
  allPulls?: boolean;
}) {
  if (refs.issue !== undefined) {
    // Checked first, so an issue ref mixed into any other kind links
    // nothing: only a match exactly as a check or create writes it links,
    // to the issue page built here from its checked repository and number.
    const ref = githubIssueMatchRef(refs);
    const href = ref && githubIssueHref(ref.repo, ref.number);
    if (!ref || !href) return null;
    return (
      <a
        className="text-primary underline"
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {includeIssue ? `${ref.repo}#${ref.number} ` : ""}
        {ref.current
          ? "Already closed when the Watch started"
          : githubIssueEventLabel(ref.event)}
      </a>
    );
  }
  if (refs.actionsRun !== undefined) {
    // Only a completion exactly as a check or create writes it links, mixed
    // with no other kind: the run page built here from its checked
    // repository and run ID.
    const ref = githubActionsRunMatchRef(refs);
    const href = ref && githubActionsRunHref(ref.repo, ref.runId);
    const label = ref && githubActionsRunConclusionLabel(ref.conclusion);
    if (!ref || !href || !label) return null;
    return (
      <a
        className="text-primary underline"
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {includeIssue ? `${ref.repo} run ${ref.runId} ` : ""}
        {label}
        {ref.attempt > 1 ? `, attempt ${ref.attempt}` : ""}
        {ref.current ? " (finished when the Watch started)" : ""}
      </a>
    );
  }
  if (refs.actionsWorkflow !== undefined) {
    // Only a batch exactly as a check writes it links, mixed with no other
    // kind: each run page built here from its checked repository and run
    // ID, at most three, highest run number first.
    const ref = githubActionsWorkflowMatchRef(refs);
    if (!ref) return null;
    const { count } = refs as { count?: number };
    const more = (count ?? ref.runs.length) - ref.runs.length;
    return (
      <>
        {includeIssue ? (
          <span>{`${ref.workflowFile} in ${ref.repo}`}</span>
        ) : null}
        {ref.runs.map((run) => {
          const href = githubActionsRunHref(ref.repo, run.runId);
          const label = githubActionsRunConclusionLabel(run.conclusion);
          return href && label ? (
            <a
              key={run.runId}
              className="text-primary underline"
              href={href}
              target="_blank"
              rel="noreferrer"
            >
              {`Run #${run.runNumber}: ${label}`}
              {run.attempt > 1 ? `, attempt ${run.attempt}` : ""}
            </a>
          ) : null;
        })}
        {more > 0 ? <span>and {more} more</span> : null}
      </>
    );
  }
  if (refs.gmailThread !== undefined) {
    // Only a match exactly as a check writes it shows, mixed with no other
    // kind: the thread ID and how many new messages, never a message or its
    // sender. Gmail has no page link the app can build for the account.
    const ref = gmailThreadMatchRef(refs);
    if (!ref) return null;
    const { count } = refs as { count?: number };
    return (
      <span>
        {includeIssue ? `Gmail thread ${ref.threadId}: ` : ""}
        {count === 1 ? "1 new message" : `${count ?? 0} new messages`}
      </span>
    );
  }
  if (refs.reviewRequests !== undefined) {
    // Only a match exactly as a check or create writes it links, mixed with
    // no other kind: each pull request page built here from its checked
    // repository and number.
    const ref = githubReviewRequestMatchRef(refs);
    if (!ref) return null;
    const shown = allPulls ? ref.numbers : ref.numbers.slice(0, 3);
    const more = ref.numbers.length - shown.length;
    return (
      <>
        {ref.current ? <span>Pending when the Watch started</span> : null}
        {shown.map((number) => {
          const href = githubPullRequestHref(ref.repo, number);
          return href ? (
            <a
              key={number}
              className="text-primary underline"
              href={href}
              target="_blank"
              rel="noreferrer"
            >
              {includeIssue ? `${ref.repo}#${number}` : `#${number}`}
            </a>
          ) : null;
        })}
        {more > 0 ? <span>and {more} more</span> : null}
      </>
    );
  }
  if (refs.threadResolution !== undefined) {
    // Only a batch exactly as a check writes it links: the original
    // comment's anchor, never a supplied URL.
    const ref = githubThreadResolutionMatchRef(refs);
    const href =
      ref && githubReviewCommentHref(ref.repo, ref.number, ref.rootCommentId);
    if (!ref || !href) return null;
    return (
      <a
        className="text-primary underline"
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {includeIssue ? `${ref.repo}#${ref.number} ` : ""}
        Discussion resolved
      </a>
    );
  }
  if (refs.prComments !== undefined) {
    // Only a batch exactly as a check writes it links: each comment's
    // anchor on the pull request page, built here from its checked IDs.
    const comments = githubPullRequestCommentMatchRefs(refs);
    if (!comments) return null;
    return comments.map((ref) => {
      const href = githubIssueCommentHref(ref.repo, ref.number, ref.commentId);
      if (!href) return null;
      const created = formatWatchTime(ref.createdAtMs);
      return (
        <a
          key={ref.commentId}
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={`Created ${created}`}
        >
          {includeIssue ? `${ref.repo}#${ref.number} ` : ""}
          {`Comment, ${created}`}
        </a>
      );
    });
  }
  if (refs.issueComments !== undefined) {
    // Only a batch exactly as a check writes it links: each comment's
    // anchor on the issue page, built here from its checked IDs.
    const comments = githubIssueCommentMatchRefs(refs);
    if (!comments) return null;
    return comments.map((ref) => {
      const href = githubIssuePageCommentHref(
        ref.repo,
        ref.number,
        ref.commentId,
      );
      if (!href) return null;
      const created = formatWatchTime(ref.createdAtMs);
      return (
        <a
          key={ref.commentId}
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={`Created ${created}`}
        >
          {includeIssue ? `${ref.repo}#${ref.number} ` : ""}
          {`Comment, ${created}`}
        </a>
      );
    });
  }
  if (refs.threadReplies !== undefined) {
    // Only a batch exactly as a check writes it links: each reply's anchor
    // on the pull request page, labeled with when it was created.
    const replies = githubThreadReplyMatchRefs(refs);
    if (!replies) return null;
    return replies.map((ref) => {
      const href = githubReviewCommentHref(ref.repo, ref.number, ref.replyId);
      if (!href) return null;
      const created = formatWatchTime(ref.createdAtMs);
      return (
        <a
          key={ref.replyId}
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={`Created ${created}`}
        >
          {includeIssue ? `${ref.repo}#${ref.number} ` : ""}
          {`Reply, ${created}`}
        </a>
      );
    });
  }
  if (refs.reviews !== undefined) {
    // Only validated anchors on the pull request page, by review ID.
    if (!Array.isArray(refs.reviews)) return null;
    return refs.reviews.slice(0, 3).map((review: unknown, i) => {
      const ref = review as Record<string, unknown> | null;
      if (
        !ref ||
        typeof ref !== "object" ||
        ref.kind !== "githubPullRequestReview"
      )
        return null;
      const href = githubReviewHref(ref.repo, ref.number, ref.reviewId);
      const label = githubReviewVerdictLabel(ref.verdict);
      if (!href || !label) return null;
      return (
        <a
          key={`${String(ref.reviewId)}:${i}`}
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          {...(typeof ref.submittedAtMs === "number" &&
          // An imported time outside the Date range would throw on format.
          Number.isFinite(new Date(ref.submittedAtMs).getTime())
            ? { title: `Submitted ${formatWatchTime(ref.submittedAtMs)}` }
            : {})}
        >
          {includeIssue ? `${String(ref.repo)}#${String(ref.number)} ` : ""}
          {label}
        </a>
      );
    });
  }
  const ci = refs.ci;
  if (ci !== undefined) {
    // Only validated GitHub.com links, to the commit the check observed.
    if (!ci || ci.kind !== "githubCi") return null;
    const href = githubCommitHref(ci.repo, ci.sha);
    const label = githubCiOutcomeLabel(ci.outcome);
    if (!href || !label) return null;
    const pullHref =
      ci.number === undefined
        ? undefined
        : githubPullRequestHref(ci.repo, ci.number);
    return (
      <>
        <a
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={ci.sha}
        >
          {includeIssue ? `${ci.repo} ` : ""}
          {label} at <span className="font-mono">{shortCommit(ci.sha)}</span>
          {ci.current === true ? " (when created)" : ""}
        </a>
        {pullHref ? (
          <a
            className="text-primary underline"
            href={pullHref}
            target="_blank"
            rel="noreferrer"
          >
            #{ci.number}
          </a>
        ) : null}
      </>
    );
  }
  const pull = refs.pullRequest;
  if (pull !== undefined) {
    if (!pull || pull.kind !== "githubPullRequestState") return null;
    const href = githubPullRequestHref(pull.repo, pull.number);
    const label = githubWatchEventLabel(pull.event);
    if (!href || !label) return null;
    // A head change or conflict names the exact commits checks saw.
    const commit = (sha: unknown) => {
      const commitHref = githubCommitHref(pull.repo, sha);
      return commitHref ? (
        <a
          className="text-primary underline"
          href={commitHref}
          target="_blank"
          rel="noreferrer"
          title={sha as string}
        >
          <span className="font-mono">{shortCommit(sha as string)}</span>
        </a>
      ) : null;
    };
    const head =
      pull.event === "headChanged" || pull.event === "conflict"
        ? commit(pull.headSha)
        : undefined;
    const previous =
      pull.event === "headChanged" ? commit(pull.previousHeadSha) : undefined;
    if (head === null || previous === null) return null;
    return (
      <>
        <a
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
        >
          {includeIssue ? `${githubWatchLocator(pull)} ` : ""}
          {label}
          {pull.current === true ? " (when created)" : ""}
        </a>
        {previous ? (
          <span>
            {previous} → {head}
          </span>
        ) : head ? (
          <span>at {head}</span>
        ) : null}
      </>
    );
  }
  if (Array.isArray(refs.replies))
    return refs.replies.slice(0, 3).map((reply, i) => {
      if (
        !reply ||
        reply.kind !== "slackThreadReply" ||
        typeof reply.ts !== "string"
      )
        return null;
      const href = slackThreadHref(reply.channelId, reply.threadTs, reply.ts);
      return href ? (
        <a
          key={`${reply.ts}:${i}`}
          className="text-primary underline"
          href={href}
          target="_blank"
          rel="noreferrer"
          title={reply.ts}
        >
          Reply {i + 1}
        </a>
      ) : null;
    });
  if (!Array.isArray(refs.comments)) return null;
  return refs.comments.slice(0, 3).map((ref) => {
    const href = jiraCommentHref(ref);
    return href ? (
      <a
        key={ref.commentId}
        className="text-primary underline"
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {includeIssue ? `${ref.issueKey} ` : ""}#{ref.commentId}
      </a>
    ) : null;
  });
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
          <WatchMatchLinks refs={lastMatch} />
        </div>
      ) : null}
      {delivery ? (
        <p title={formatWatchTime(delivery.atMs)}>
          {WATCH_DELIVERY_LABEL[delivery.state]}
          {delivery.detail ? `: ${delivery.detail}` : ""}
        </p>
      ) : null}
      {watch.endedBy && watch.source.kind === "githubPullRequestReview" ? (
        <p>
          The pull request{" "}
          {watch.endedBy === "pullRequestMerged"
            ? "merged"
            : "closed without merging"}{" "}
          and its final review check found no match, so this Watch ended.
        </p>
      ) : watch.endedBy && watch.source.kind === "githubReviewThreadReply" ? (
        <p>
          The pull request{" "}
          {watch.endedBy === "pullRequestMerged"
            ? "merged"
            : "closed without merging"}{" "}
          and its final check found no new reply, so this Watch ended.
        </p>
      ) : watch.endedBy &&
        watch.source.kind === "githubReviewThreadResolved" ? (
        <p>
          The pull request{" "}
          {watch.endedBy === "pullRequestMerged"
            ? "merged"
            : "closed without merging"}{" "}
          and its final check didn’t see the discussion become resolved, so this
          Watch ended.
        </p>
      ) : watch.endedBy && watch.source.kind === "githubPullRequestComment" ? (
        <p>
          The pull request{" "}
          {watch.endedBy === "pullRequestMerged"
            ? "merged"
            : "closed without merging"}{" "}
          and its final check found no new comment that counts, so this Watch
          ended.
        </p>
      ) : watch.endedBy === "pullRequestMerged" ? (
        <p>The pull request merged, so this Watch ended without a match.</p>
      ) : watch.endedBy === "pullRequestClosed" ? (
        <p>
          The pull request closed without merging, so this Watch ended without a
          match.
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
