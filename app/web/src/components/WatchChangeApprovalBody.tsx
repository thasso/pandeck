import type { ReactNode } from "react";
import type { WatchChangeApprovalBody as WatchChangeBody } from "@assistant/shared";
import {
  githubActionsRunHref,
  githubActionsRunLocator,
  githubActionsWorkflowHref,
  githubCommitHref,
  githubWatchRepo,
  isGithubActionsWorkflowFile,
  githubIssueHref,
  githubPullRequestHref,
  githubReviewCommentHref,
  isGmailThreadId,
  jiraIssueHref,
  slackThreadHref,
} from "@assistant/shared/watches";
import {
  formatWatchTime,
  GITHUB_ACTIONS_WORKFLOW_EVENT_HELP,
  GITHUB_ACTIONS_WORKFLOW_RULES,
  githubActionsWorkflowEventLabel,
  GITHUB_CI_EVENT_LABEL,
  GITHUB_COMMENT_AUTHORS_HELP,
  GITHUB_ISSUE_COMMENT_RULES,
  GITHUB_ISSUE_EVENT_HELP,
  GITHUB_ISSUE_RULES,
  GITHUB_PULL_REQUEST_COMMENT_RULES,
  GITHUB_REVIEW_REQUEST_RECIPIENT_HELP,
  GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL,
  GITHUB_REVIEW_REQUEST_RULES,
  GITHUB_REVIEW_EVENT_HELP,
  GITHUB_REVIEW_EVENT_LABEL,
  GITHUB_REVIEW_RULES,
  GITHUB_THREAD_REPLY_RULES,
  GITHUB_THREAD_RESOLUTION_RULES,
  GITHUB_WATCH_EVENT_LABEL,
  githubCommentAuthorsLabel,
  githubIssueEventLabel,
  githubIssueLocator,
  githubPullRequestCommentLocator,
  githubThreadReplyLocator,
  githubThreadResolutionLocator,
  githubWatchLocator,
  GMAIL_THREAD_RULES,
  WATCH_FREQUENCY_LABEL,
  WATCH_STATE_LABEL,
} from "../lib/watches.ts";
import { Markdown } from "./Markdown.tsx";

const EFFECT: Partial<Record<WatchChangeBody["operation"], string>> = {
  pause:
    "Pausing stops checks and holds pending matches. It does not stop a turn already added to chat.",
  resume:
    "Resuming catches up from the existing checkpoint, including comments posted during the pause. It does not restore an archived session.",
  delete:
    "Removing this Watch drops its history and any pending match. It does not stop a turn already added to chat.",
};

const GITHUB_RESUME =
  "Resuming compares the pull request with the state the Watch last saw. A change made and undone during the pause isn't seen. It does not restore an archived session.";

const CI_RESUME =
  "Resuming compares the next check with the CI outcome the Watch last saw. An outcome that came and went during the pause isn't seen. It does not restore an archived session.";

const REVIEW_RESUME =
  "Resuming compares the next check with the reviews the Watch has already seen, so a review submitted during the pause still counts if it's still there. It does not restore an archived session.";

const THREAD_RESUME =
  "Resuming compares the next check with the replies the Watch has already seen, so a reply posted during the pause still counts if it's still there. It does not restore an archived session.";

const RESOLUTION_RESUME =
  "Resuming compares the next check with the resolution state the Watch last saw. A discussion resolved and reopened during the pause isn't seen. It does not restore an archived session.";

const COMMENT_RESUME =
  "Resuming compares the next check with the comments the Watch has already seen, so a comment posted during the pause still counts if it's still there. The username isn't looked up again. It does not restore an archived session.";

const ISSUE_RESUME =
  "Resuming compares the next check with the issue state the Watch last saw. An issue closed and reopened during the pause isn't seen. It does not restore an archived session.";

const REVIEW_REQUEST_RESUME =
  "Resuming compares the next check with the review requests the Watch last saw, so a request made during the pause still counts if it's still pending, and one already counted doesn't count again. It does not restore an archived session.";

const ACTIONS_RUN_RESUME =
  "Resuming checks the run again. If it finished during the pause, the next check prompts the session once. It does not restore an archived session.";

const ACTIONS_WORKFLOW_RESUME =
  "Resuming continues from where the Watch stopped. The next check, up to 1,000 runs deep, counts new runs that finished during the pause and the latest attempt of runs it was following, even beyond the newest 100. A rerun of a run it last saw finished is picked up only while that run is among the newest 100. A match already owed stays owed. It does not restore an archived session.";

const GMAIL_RESUME =
  "Resuming compares the next check with the messages the Watch has already seen, so a message that arrived during the pause still counts. It does not restore an archived session.";

const SLACK_RESUME =
  "Resuming catches up from the existing checkpoint, including replies posted during the pause. It does not restore an archived session.";

function change(before: string | undefined, after: string) {
  return before === undefined || before === after ? (
    after
  ) : (
    <>
      <s>{before}</s> → {after}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </div>
  );
}

/** Quote the actual prompt; markup in it isn't an instruction for this card. */
function Prompt({ text }: { text: string }) {
  const fence = "`".repeat(
    1 + Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length)),
  );
  return (
    <Markdown density="compact" text={`${fence}text\n${text}\n${fence}`} />
  );
}

/** The stored, read-only Watch settings that the user is being asked to approve. */
export function WatchChangeApprovalBody({ body }: { body: WatchChangeBody }) {
  const { operation, settings, target, before } = body;
  const { source } = settings;
  const slack = source.kind === "slackThreadReply";
  const github = source.kind === "githubPullRequestState";
  const ci = source.kind === "githubCi";
  const reviews = source.kind === "githubPullRequestReview";
  const thread = source.kind === "githubReviewThreadReply";
  const resolution = source.kind === "githubReviewThreadResolved";
  const comments = source.kind === "githubPullRequestComment";
  const issue = source.kind === "githubIssueState";
  const issueComments = source.kind === "githubIssueComment";
  const requests = source.kind === "githubReviewRequest";
  const run = source.kind === "githubActionsRun";
  const workflow = source.kind === "githubActionsWorkflow";
  const gmail = source.kind === "gmailThreadReply";
  // Only a saved repository and file a create could have written link.
  const workflowReadable =
    source.kind === "githubActionsWorkflow" &&
    !!githubWatchRepo(source.repo) &&
    isGithubActionsWorkflowFile(source.workflowFile);
  const pinned = ci && source.sha !== undefined;
  // A review request Watch names a repository, not one page to link.
  const sourceHref =
    source.kind === "githubReviewRequest" || source.kind === "gmailThreadReply"
      ? undefined
      : source.kind === "githubIssueState" ||
          source.kind === "githubIssueComment"
        ? githubIssueLocator(source) &&
          githubIssueHref(source.repo, source.number)
        : source.kind === "githubPullRequestComment"
          ? githubPullRequestCommentLocator(source) &&
            githubPullRequestHref(source.repo, source.number)
          : source.kind === "githubReviewThreadResolved"
            ? githubThreadResolutionLocator(source) &&
              githubReviewCommentHref(
                source.repo,
                source.number,
                source.rootCommentId,
              )
            : source.kind === "githubReviewThreadReply"
              ? githubReviewCommentHref(
                  source.repo,
                  source.number,
                  source.rootCommentId,
                )
              : source.kind === "githubCi"
                ? source.sha !== undefined
                  ? githubCommitHref(source.repo, source.sha)
                  : githubPullRequestHref(source.repo, source.number)
                : source.kind === "githubPullRequestState" ||
                    source.kind === "githubPullRequestReview"
                  ? githubPullRequestHref(source.repo, source.number)
                  : slack
                    ? slackThreadHref(source.channelId, source.threadTs)
                    : run
                      ? githubActionsRunHref(source.repo, source.runId)
                      : source.kind === "githubActionsWorkflow"
                        ? workflowReadable
                          ? githubActionsWorkflowHref(
                              source.repo,
                              source.workflowFile,
                            )
                          : undefined
                        : jiraIssueHref(source.site, source.issueKey);
  // A pinned commit shows its full SHA: the reviewed target is exact.
  const sourceText =
    source.kind === "gmailThreadReply"
      ? isGmailThreadId(source.threadId)
        ? source.threadId
        : "Unreadable saved thread"
      : source.kind === "githubReviewRequest"
        ? source.repo || "Unreadable saved repository"
        : source.kind === "githubIssueState" ||
            source.kind === "githubIssueComment"
          ? (githubIssueLocator(source) ?? "Unreadable saved locator")
          : source.kind === "githubPullRequestComment"
            ? (githubPullRequestCommentLocator(source) ??
              "Unreadable saved locator")
            : source.kind === "githubReviewThreadResolved"
              ? (githubThreadResolutionLocator(source) ??
                "Unreadable saved locator")
              : source.kind === "githubReviewThreadReply"
                ? (githubThreadReplyLocator(source) ??
                  "Unreadable saved locator")
                : source.kind === "githubCi"
                  ? source.sha !== undefined
                    ? `${source.repo}@${source.sha}`
                    : `${source.repo}#${source.number}, its head at each check`
                  : source.kind === "githubPullRequestState" ||
                      source.kind === "githubPullRequestReview"
                    ? githubWatchLocator(source)
                    : slack
                      ? `${source.channelId} / ${source.threadTs}`
                      : run
                        ? githubActionsRunLocator(source)
                          ? `${source.repo} run ${source.runId}`
                          : "Unreadable saved locator"
                        : source.kind === "githubActionsWorkflow"
                          ? workflowReadable
                            ? `${source.workflowFile} in ${source.repo}`
                            : "Unreadable saved locator"
                          : `${source.site} / ${source.issueKey}`;
  const filter =
    source.kind === "gmailThreadReply"
      ? (source.senderEmail ?? "Any sender")
      : source.kind === "githubReviewRequest"
        ? (GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL[source.recipient] ??
          "Unknown recipient")
        : source.kind === "githubIssueState"
          ? (githubIssueEventLabel(source.event) ?? "Unknown event")
          : source.kind === "githubPullRequestComment" ||
              source.kind === "githubIssueComment"
            ? githubCommentAuthorsLabel(source)
            : source.kind === "githubReviewThreadResolved"
              ? "Resolved, by anyone"
              : source.kind === "githubReviewThreadReply"
                ? "Direct replies by other accounts"
                : source.kind === "githubCi"
                  ? (GITHUB_CI_EVENT_LABEL[source.event] ?? "Unknown outcome")
                  : source.kind === "githubPullRequestState"
                    ? (GITHUB_WATCH_EVENT_LABEL[source.event] ??
                      "Unknown event")
                    : source.kind === "githubPullRequestReview"
                      ? (GITHUB_REVIEW_EVENT_LABEL[source.event] ??
                        "Unknown event")
                      : slack
                        ? (source.actorUserId ?? "Any other Slack user")
                        : run
                          ? "Finished, whatever the conclusion"
                          : source.kind === "githubActionsWorkflow"
                            ? (githubActionsWorkflowEventLabel(source.event) ??
                              "Unknown filter")
                            : (source.authorAccountId ??
                              "Any other Jira account");
  const start = gmail
    ? operation === "create"
      ? "Messages first seen after approval"
      : "From the original creation"
    : requests
      ? operation === "create"
        ? "Including requests already pending when approved"
        : "From the original creation"
      : reviews
        ? operation === "create"
          ? "Reviews first seen after approval"
          : "From the original creation"
        : thread
          ? operation === "create"
            ? "Replies first seen after approval"
            : "From the original creation"
          : resolution
            ? operation === "create"
              ? "Resolutions first seen after approval"
              : "From the original creation"
            : issue
              ? source.start.kind === "includeCurrent"
                ? operation === "create"
                  ? "Including an issue already closed when approved"
                  : "Included an issue already closed at creation"
                : operation === "create"
                  ? "Changes first seen after approval"
                  : "From the original creation"
              : comments || issueComments
                ? operation === "create"
                  ? "Comments first seen after approval"
                  : "From the original creation"
                : github || ci
                  ? source.start.kind === "includeCurrent"
                    ? ci
                      ? "Including the outcome when approved"
                      : "Including the state when approved"
                    : operation === "create"
                      ? "From approval"
                      : "From the original creation"
                  : slack
                    ? source.start.kind === "afterRoot"
                      ? "After the thread root, including existing replies"
                      : operation === "create"
                        ? "From approval"
                        : "From the original creation"
                    : run
                      ? operation === "create"
                        ? "Including a run already finished when approved"
                        : "From the original creation"
                      : workflow
                        ? operation === "create"
                          ? "Runs finished after approval"
                          : "From the original creation"
                        : source.start.kind === "afterComment"
                          ? `After comment ${source.start.commentId}`
                          : operation === "create"
                            ? "From creation"
                            : "From the original creation";
  const expiry = (ms: number | undefined) =>
    ms === undefined ? "No expiry" : formatWatchTime(ms);
  const effect =
    operation === "resume" && gmail
      ? GMAIL_RESUME
      : operation === "resume" && workflow
        ? ACTIONS_WORKFLOW_RESUME
        : operation === "resume" && run
          ? ACTIONS_RUN_RESUME
          : operation === "resume" && requests
            ? REVIEW_REQUEST_RESUME
            : operation === "resume" && reviews
              ? REVIEW_RESUME
              : operation === "resume" && thread
                ? THREAD_RESUME
                : operation === "resume" && resolution
                  ? RESOLUTION_RESUME
                  : operation === "resume" && (comments || issueComments)
                    ? COMMENT_RESUME
                    : operation === "resume" && issue
                      ? ISSUE_RESUME
                      : operation === "resume" && ci
                        ? CI_RESUME
                        : operation === "resume" && github
                          ? GITHUB_RESUME
                          : slack && operation === "resume"
                            ? SLACK_RESUME
                            : EFFECT[operation];
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Fact label="Watch">
          {change(before?.name, settings.name)}
          {body.watchId ? (
            <div className="text-xs text-muted-foreground">{body.watchId}</div>
          ) : null}
        </Fact>
        <Fact label="Target session">
          {target.title || "Untitled session"}
          {target.archived ? " (archived)" : ""}
          <div className="text-xs text-muted-foreground">
            {target.sessionId}
          </div>
        </Fact>
        <Fact
          label={
            gmail
              ? "Gmail thread"
              : requests
                ? "Repository"
                : thread || resolution
                  ? operation === "create"
                    ? "Original comment (requested)"
                    : "Original comment"
                  : ci
                    ? pinned
                      ? "Commit"
                      : "Followed pull request"
                    : issue || issueComments
                      ? "Issue"
                      : github || reviews || comments
                        ? "Pull request"
                        : slack
                          ? "Slack thread"
                          : run
                            ? "Actions run"
                            : workflow
                              ? "Workflow"
                              : "Jira issue"
          }
        >
          {sourceHref ? (
            <a
              href={sourceHref}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {sourceText}
            </a>
          ) : (
            sourceText
          )}
        </Fact>
        <Fact
          label={
            gmail
              ? "Sender filter"
              : requests
                ? "Requested from"
                : thread
                  ? "Replies"
                  : comments || issueComments
                    ? "Comment authors"
                    : ci
                      ? "Outcome"
                      : github || reviews || resolution || issue
                        ? "Event"
                        : slack
                          ? "Slack user filter"
                          : run
                            ? "Outcome"
                            : workflow
                              ? "Prompt on"
                              : "Author filter"
          }
        >
          {filter}
        </Fact>
        <Fact label="Start">{start}</Fact>
        <Fact label="Run">
          {change(
            before ? WATCH_FREQUENCY_LABEL[before.frequency] : undefined,
            WATCH_FREQUENCY_LABEL[settings.frequency],
          )}
        </Fact>
        <Fact label="Expiry">
          {change(
            before ? expiry(before.expiresAtMs) : undefined,
            expiry(settings.expiresAtMs),
          )}
        </Fact>
        <Fact label="State">
          {change(
            before ? WATCH_STATE_LABEL[before.state] : undefined,
            WATCH_STATE_LABEL[settings.state],
          )}
        </Fact>
      </dl>
      {effect ? <p>{effect}</p> : null}
      {operation === "create" && slack && source.start.kind === "afterRoot" ? (
        <p>
          Replies already in the thread count, so the first check can prompt the
          session right away.
        </p>
      ) : null}
      {operation === "create" && github ? (
        <p>
          {source.event === "headChanged"
            ? "Approving reads the pull request's head commit as the starting point; a later check seeing another head prompts the session. It can't tell who pushed. GitHub is checked about every five minutes, so a push undone between checks isn't seen. The pull request must be open; a merge or close ends the Watch."
            : source.event === "conflict"
              ? "Approving reads whether the pull request has a merge conflict as the starting point; one already showing must clear first. A conflict counts once two checks in a row see it on the same head and base branch, about every five minutes, so it arrives a few minutes late. The pull request must be open; a merge or close ends the Watch."
              : `${
                  source.start.kind === "includeCurrent"
                    ? "If the pull request is already in this state, approving prompts the session right away. "
                    : ""
                }GitHub is checked about every five minutes, so a change undone between checks isn't seen. A merge ends the Watch.`}
        </p>
      ) : null}
      {operation === "create" && source.kind === "githubPullRequestReview" ? (
        <p>
          {GITHUB_REVIEW_EVENT_HELP[source.event]} Approving reads the pull
          request&apos;s reviews as the starting point; the pull request must be
          open. {GITHUB_REVIEW_RULES} It grants no authority to merge or reply.
        </p>
      ) : null}
      {operation === "create" && gmail ? (
        <p>
          Approving reads the thread on the connected Google account; its
          existing messages become the starting point. Otherwise nothing is
          created. {GMAIL_THREAD_RULES} It grants no authority to read, send,
          label or archive mail.
        </p>
      ) : null}
      {operation === "create" && thread ? (
        <p>
          Approving reads the pull request&apos;s inline comments: the requested
          comment must be the discussion&apos;s original one on this open pull
          request, and its replies already there become the starting point.
          Otherwise nothing is created. {GITHUB_THREAD_REPLY_RULES} It grants no
          authority to reply, resolve or merge.
        </p>
      ) : null}
      {operation === "create" && resolution ? (
        <p>
          Approving reads the pull request&apos;s review discussions: the
          requested comment must be the discussion&apos;s original one on this
          open pull request, and whether it is resolved then becomes the
          starting point. Otherwise nothing is created.{" "}
          {GITHUB_THREAD_RESOLUTION_RULES} It grants no authority to reply,
          resolve, reopen or merge.
        </p>
      ) : null}
      {operation === "create" && comments ? (
        <p>
          {source.authors === "user"
            ? `Approving looks up the username, which must name the same account it named when the Watch was proposed and not the connected one. ${GITHUB_COMMENT_AUTHORS_HELP.user} `
            : `${GITHUB_COMMENT_AUTHORS_HELP[source.authors] ?? ""} `}
          Approving reads the pull request&apos;s comments as the starting
          point; the pull request must be open. Otherwise nothing is created.{" "}
          {GITHUB_PULL_REQUEST_COMMENT_RULES} It grants no authority to reply,
          review or merge.
        </p>
      ) : null}
      {operation === "create" && issueComments ? (
        <p>
          {source.authors === "user"
            ? `Approving looks up the username, which must name the same account it named when the Watch was proposed and not the connected one. ${GITHUB_COMMENT_AUTHORS_HELP.user} `
            : `${GITHUB_COMMENT_AUTHORS_HELP[source.authors] ?? ""} `}
          Approving reads the issue: the number must name this issue, not a pull
          request, and its comments become the starting point, whether it is
          open or closed. Otherwise nothing is created.{" "}
          {GITHUB_ISSUE_COMMENT_RULES} It grants no authority to comment, close
          or reopen.
        </p>
      ) : null}
      {operation === "create" && requests ? (
        <p>
          {GITHUB_REVIEW_REQUEST_RECIPIENT_HELP[source.recipient] ?? ""}{" "}
          Approving reads the repository&apos;s open pull requests
          {source.recipient === "me"
            ? ""
            : " and the teams the connected account visibly belongs to"}
          ; the repository must be the one proposed. Otherwise nothing is
          created. {GITHUB_REVIEW_REQUEST_RULES} It grants no authority to
          review, comment or merge.
        </p>
      ) : null}
      {operation === "create" && run ? (
        <p>
          Approving reads the run again: it must be the same run that was
          proposed, or nothing is created. If it has already finished then,
          approving prompts the session right away, once, whatever the
          conclusion. Otherwise a check about every five minutes prompts once
          when it sees the run finished, and the latest attempt counts. It
          grants no authority to rerun, cancel or approve the run.
        </p>
      ) : null}
      {operation === "create" && source.kind === "githubActionsWorkflow" ? (
        <p>
          {GITHUB_ACTIONS_WORKFLOW_EVENT_HELP[source.event] ?? ""} Approving
          reads the repository, the workflow and its newest runs again: the
          repository and workflow must be the ones proposed, or nothing is
          created. Attempts among them that already finished never prompt;
          unfinished runs are followed. {GITHUB_ACTIONS_WORKFLOW_RULES} It
          grants no authority to rerun, cancel or approve a run.
        </p>
      ) : null}
      {operation === "create" && issue ? (
        <p>
          {GITHUB_ISSUE_EVENT_HELP[source.event] ?? ""} Approving reads the
          issue: the number must name this issue, not a pull request, and its
          state becomes the starting point. Otherwise nothing is created.{" "}
          {source.start.kind === "includeCurrent"
            ? "If the issue is already closed, approving prompts the session right away, once. "
            : ""}
          {GITHUB_ISSUE_RULES} It grants no authority to comment, close or
          reopen.
        </p>
      ) : null}
      {operation === "create" && ci ? (
        <p>
          {source.start.kind === "includeCurrent"
            ? "If the commit already shows this outcome, approving prompts the session right away. "
            : ""}
          {pinned
            ? "The Watch stays on this commit, whatever is pushed later. "
            : "Each check reads the pull request's current head, including later pushes; a merge or close ends the Watch. "}
          GitHub is checked about every five minutes, so an outcome that comes
          and goes between checks isn't seen. It grants no authority to merge.
        </p>
      ) : null}
      {settings.pendingMatch ? (
        <p>A match is pending or being delivered.</p>
      ) : null}
      {before && before.prompt !== settings.prompt ? (
        <div>
          <p className="text-xs text-muted-foreground">Previous prompt</p>
          <Prompt text={before.prompt} />
        </div>
      ) : null}
      <div>
        <p className="text-xs text-muted-foreground">Prompt for the session</p>
        <Prompt text={settings.prompt} />
      </div>
    </div>
  );
}
