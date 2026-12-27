/**
 * @module watches
 * @purpose The pure reads behind the Watch surfaces (`docs/watches.md`): the
 *   control key a write is tracked under, the labels the inspector, page and
 *   detail share, the Current/Ended filter, the header chip's set and the
 *   edit form's changed fields.
 * @intent Framework-free, so the three surfaces say the same thing and the
 *   rules are tested without a DOM.
 */
import type { ApprovalCard } from "@assistant/shared";
import {
  confirmedJiraComment,
  isJiraMutationItemIndex,
} from "@assistant/shared/jiraMutation";
import {
  GITHUB_ACTIONS_RUN_CONCLUSIONS,
  githubActionsRunLocator,
  GITHUB_ACTIONS_WORKFLOW_EVENTS,
  isGithubActionsWorkflowFile,
  githubIssueWatchStartAllowed,
  parseGithubActionsRunId,
  githubWatchRepo,
  githubWatchSha,
  githubWatchStartAllowed,
  gmailWatchSender,
  gmailWatchThreadId,
  isGmailThreadId,
  isGithubIssueWatchNumber,
  isGithubThreadPullNumber,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  jiraSiteOf,
  mergedBuildWatchTarget,
  parseGithubReviewCommentLink,
  SLACK_CHANNEL_ID,
  SLACK_TS,
  SLACK_USER_ID,
  watchEnded,
  type GithubActionsRunConclusion,
  type GithubActionsRunWatchCreate,
  type GithubActionsWorkflowEvent,
  type GithubActionsWorkflowWatchCreate,
  type GmailThreadReplyWatchCreate,
  type GithubCiEventRef,
  type GithubCiWatchCreate,
  type GithubCiWatchEvent,
  type GithubCiWatchTarget,
  type GithubIssueCommentEventRef,
  type GithubIssueCommentWatchCreate,
  type GithubIssueEventRef,
  type GithubIssueWatchCreate,
  type GithubIssueWatchEvent,
  type GithubIssueWatchSource,
  type GithubPullRequestCommentAuthors,
  type GithubPullRequestCommentEventRef,
  type GithubPullRequestCommentWatchCreate,
  type GithubPullRequestCommentWatchSource,
  type GithubPullRequestWatchCreate,
  type GithubPullRequestWatchEvent,
  type GithubPullRequestWatchSource,
  type GithubReviewRequestRecipient,
  type GithubReviewRequestWatchCreate,
  type GithubReviewThreadReplyEventRef,
  type GithubReviewThreadReplyWatchCreate,
  type GithubReviewThreadReplyWatchSource,
  type GithubReviewThreadResolutionEventRef,
  type GithubReviewThreadResolvedWatchCreate,
  type GithubReviewVerdict,
  type GithubReviewWatchCreate,
  type GithubReviewWatchEvent,
  type SlackWatchCreate,
  type WatchCommand,
  type WatchDelivery,
  type WatchDetail,
  type WatchEdit,
  type WatchPostedComment,
  type WatchSummary,
} from "@assistant/shared/watches";

/** The key a write's pending, failed and settled state is tracked under. */
export function watchControlKey(command: WatchCommand): string {
  if (command.kind === "create") return `create:${command.sessionId}`;
  if (command.kind === "update") return `edit:${command.id}`;
  return command.id;
}

export const WATCH_STATE_LABEL: Record<WatchSummary["state"], string> = {
  active: "Active",
  paused: "Paused",
  completed: "Completed",
  expired: "Expired",
};

export const WATCH_DELIVERY_LABEL: Record<WatchDelivery["state"], string> = {
  pending: "Waiting to prompt the session",
  delivering: "Turn in progress",
  delivered: "Turn completed",
  interrupted: "Delivery interrupted",
  failed: "Turn did not complete",
  uncertain: "Admission uncertain",
  expired: "Expired before delivery",
};

export const WATCH_FREQUENCY_LABEL: Record<WatchSummary["frequency"], string> =
  {
    once: "On the first match",
    continuous: "On new matches",
  };

const stamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatWatchTime(ms: number): string {
  return stamp.format(ms);
}

export const GITHUB_WATCH_EVENT_LABEL: Record<
  GithubPullRequestWatchEvent,
  string
> = {
  merged: "Merged",
  closed: "Closed without merging",
  reopened: "Reopened",
  headChanged: "Head commit changed",
  conflict: "Merge conflict",
};

/** `owner/repo#number`, as the Watch surfaces name a pull request. */
export function githubWatchLocator(
  source: Pick<GithubPullRequestWatchSource, "repo" | "number">,
): string {
  return `${source.repo}#${source.number}`;
}

export const GITHUB_CI_EVENT_LABEL: Record<GithubCiWatchEvent, string> = {
  failed: "First failure",
  completed: "All checks finished",
  succeeded: "All checks passed",
};

const CI_OUTCOME_LABEL: Record<GithubCiEventRef["outcome"], string> = {
  failing: "Failed while other checks still ran",
  failure: "Finished with a failure",
  success: "All checks passed",
};

export const GITHUB_REVIEW_EVENT_LABEL: Record<GithubReviewWatchEvent, string> =
  {
    submitted: "Review submitted",
    approved: "Approval received",
    changesRequested: "Changes requested",
  };

/** What each review event is for, as the create form and approval say. */
export const GITHUB_REVIEW_EVENT_HELP: Record<GithubReviewWatchEvent, string> =
  {
    submitted:
      "Continue when a reviewer submits their review: an approval, a change request or a review with a written summary.",
    approved: "Prepare the next step once approved.",
    changesRequested: "Address requested changes when they arrive.",
  };

/**
 * The rules every review Watch surface states (`docs/watches.md`): other
 * accounts only, new reviews only, inline comments excluded, final check.
 */
export const GITHUB_REVIEW_RULES =
  "Only reviews by other accounts than the connected one count, each the first time a check sees it; reviews already on the pull request don’t. An inline-only comment isn’t a review: watch its thread separately. GitHub is checked about every five minutes. After a merge or close, one final check still counts a review it finds, then the Watch ends.";

const REVIEW_VERDICT_LABEL: Record<GithubReviewVerdict, string> = {
  approved: "Approved",
  changesRequested: "Changes requested",
  commented: "Reviewed",
};

/** A review event's label, only for the event string itself. */
export function githubReviewEventLabel(event: unknown): string | undefined {
  return typeof event === "string" &&
    Object.hasOwn(GITHUB_REVIEW_EVENT_LABEL, event)
    ? GITHUB_REVIEW_EVENT_LABEL[event as GithubReviewWatchEvent]
    : undefined;
}

/** What a matched review showed when first seen, only for a known verdict. */
export function githubReviewVerdictLabel(verdict: unknown): string | undefined {
  return typeof verdict === "string" &&
    Object.hasOwn(REVIEW_VERDICT_LABEL, verdict)
    ? REVIEW_VERDICT_LABEL[verdict as GithubReviewVerdict]
    : undefined;
}

/**
 * A pull request event's label, only for the event string itself: an
 * imported origin's event is never coerced to a property key.
 */
export function githubWatchEventLabel(event: unknown): string | undefined {
  return typeof event === "string" &&
    Object.hasOwn(GITHUB_WATCH_EVENT_LABEL, event)
    ? GITHUB_WATCH_EVENT_LABEL[event as GithubPullRequestWatchEvent]
    : undefined;
}

/** What a CI match saw, saying whether every check had finished. */
export function githubCiOutcomeLabel(outcome: unknown): string | undefined {
  return typeof outcome === "string" && Object.hasOwn(CI_OUTCOME_LABEL, outcome)
    ? CI_OUTCOME_LABEL[outcome as GithubCiEventRef["outcome"]]
    : undefined;
}

/** A commit as the surfaces name it: its first 12 hex digits. */
export function shortCommit(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * `owner/repo#number` for a followed pull request, `owner/repo@sha` for a
 * pinned commit. The short form is a label only; detail and review show the
 * full SHA.
 */
export function githubCiLocator(
  source: { repo: string } & GithubCiWatchTarget,
): string {
  return source.sha !== undefined
    ? `${source.repo}@${shortCommit(source.sha)}`
    : `${source.repo}#${source.number}`;
}

export function watchSourceLabel(source: WatchSummary["source"]): string {
  if (source.kind === "githubPullRequestState")
    return githubWatchLocator(source);
  if (source.kind === "githubCi") return `CI ${githubCiLocator(source)}`;
  if (source.kind === "githubPullRequestReview")
    return `Reviews ${githubWatchLocator(source)}`;
  if (source.kind === "githubReviewThreadReply") {
    const locator = githubThreadReplyLocator(source);
    return locator
      ? `Discussion ${locator}`
      : "Discussion with an unreadable saved locator";
  }
  if (source.kind === "githubReviewThreadResolved") {
    const locator = githubThreadResolutionLocator(source);
    return locator
      ? `Resolution of ${locator}`
      : "Discussion resolution with an unreadable saved locator";
  }
  if (source.kind === "githubIssueState") {
    const locator = githubIssueLocator(source);
    return locator
      ? `Issue ${locator}`
      : "Issue with an unreadable saved locator";
  }
  if (source.kind === "githubPullRequestComment") {
    const locator = githubPullRequestCommentLocator(source);
    return locator
      ? `Comments on ${locator}`
      : "Pull request comments with an unreadable saved locator";
  }
  if (source.kind === "githubIssueComment") {
    const locator = githubIssueLocator(source);
    return locator
      ? `Comments on issue ${locator}`
      : "Issue comments with an unreadable saved locator";
  }
  if (source.kind === "githubReviewRequest")
    return githubWatchRepo(source.repo)
      ? `Review requests in ${source.repo}`
      : "Review requests with an unreadable saved repository";
  if (source.kind === "githubActionsRun")
    return githubActionsRunLocator(source)
      ? `Actions run ${source.runId} in ${source.repo}`
      : "Actions run with an unreadable saved locator";
  if (source.kind === "githubActionsWorkflow")
    return githubWatchRepo(source.repo) &&
      isGithubActionsWorkflowFile(source.workflowFile)
      ? `Workflow ${source.workflowFile} in ${source.repo}`
      : "Workflow with an unreadable saved locator";
  if (source.kind === "gmailThreadReply")
    return isGmailThreadId(source.threadId)
      ? `Gmail thread ${source.threadId}`
      : "Gmail thread with an unreadable saved ID";
  return source.kind === "jiraComment" ? source.issueKey : "Slack thread";
}

export function watchCheckedLabel(watch: WatchSummary): string {
  return watch.lastCheckedAtMs === undefined
    ? "Not checked yet"
    : `Checked ${formatWatchTime(watch.lastCheckedAtMs)}`;
}

/** Something the user should look at: a failing check or a stuck delivery. */
export function watchNeedsAttention(watch: WatchSummary): boolean {
  if (watchEnded(watch)) return false;
  const delivery = watch.delivery?.state;
  return (
    Boolean(watch.checkError) ||
    delivery === "failed" ||
    delivery === "uncertain" ||
    (delivery === "pending" && Boolean(watch.delivery?.detail))
  );
}

export type WatchFilter = "current" | "ended";

/** The page's rows: Current (active and paused) or Ended, attention first. */
export function visibleWatches(
  watches: readonly WatchSummary[],
  filter: WatchFilter,
): WatchSummary[] {
  return watches
    .filter((watch) => watchEnded(watch) === (filter === "ended"))
    .sort(
      (a, b) =>
        Number(watchNeedsAttention(b)) - Number(watchNeedsAttention(a)) ||
        a.name.localeCompare(b.name),
    );
}

/** The active Watches of one session, for its header chip. */
export function activeWatchesForSession(
  watches: readonly WatchSummary[],
  sessionId: string,
): WatchSummary[] {
  return watches.filter(
    (watch) => watch.sessionId === sessionId && watch.state === "active",
  );
}

export interface WatchDraft {
  name: string;
  prompt: string;
  frequency: WatchSummary["frequency"];
  /** `datetime-local` text in the browser's zone; empty for none. */
  expiry: string;
}

/** The fields a form changed, each as the user entered it. */
export type WatchPatch = Partial<WatchDraft>;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** An instant as a `datetime-local` value in the browser's zone. */
export function localDateTimeValue(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * The saved settings as of one detail read. Never mixed with the summary:
 * that may be older or newer than the version an edit has to name.
 */
export function watchSettings(detail: WatchDetail): WatchDraft {
  return {
    name: detail.name,
    prompt: detail.prompt,
    frequency: detail.frequency,
    expiry:
      detail.expiresAtMs === undefined
        ? ""
        : localDateTimeValue(detail.expiresAtMs),
  };
}

/** The update a patch asks for. */
export function watchEditOf(patch: WatchPatch): WatchEdit {
  const edit: WatchEdit = {};
  if (patch.name !== undefined) edit.name = patch.name;
  if (patch.prompt !== undefined) edit.prompt = patch.prompt;
  if (patch.frequency !== undefined) edit.frequency = patch.frequency;
  if (patch.expiry !== undefined)
    edit.expiresAtMs = patch.expiry ? new Date(patch.expiry).getTime() : null;
  return edit;
}

/**
 * A Watch for replies after one comment a session's Jira card confirmed
 * posting: where the shortcut's create form starts. The server reads the
 * card again and refuses a create that names anything else.
 */
export interface WatchReplySeed extends WatchPostedComment {
  sessionId: string;
  site: string;
  issueKey: string;
  commentId: string;
}

/**
 * The seed a card item offers, only for an approved card's comment that Jira
 * confirmed with its own ID, on a plain HTTPS site.
 */
export function watchReplySeed(
  card: ApprovalCard,
  itemIndex: number,
): WatchReplySeed | undefined {
  if (
    !isJiraMutationItemIndex(itemIndex) ||
    card.body.kind !== "jiraIssue" ||
    card.decision !== "approved" ||
    (card.status !== "executed" && card.status !== "failed")
  )
    return undefined;
  const item = card.body.items[itemIndex];
  const posted = item && confirmedJiraComment(item);
  const site = jiraSiteOf(card.body.jiraHost);
  if (!posted || !site) return undefined;
  return {
    sessionId: card.sessionId,
    approvalId: card.id,
    itemIndex,
    site,
    ...posted,
  };
}

/** Who a Watch matches, as the create form's author field holds it. */
export type WatchAuthorChoice =
  /** Anyone; `query` is search text typed but not chosen from. */
  | { kind: "any"; query: string }
  | { kind: "person"; accountId: string; displayName: string; site: string }
  | { kind: "id"; accountId: string };

/**
 * The create fields an author choice gives, or why it can't be sent. Typed
 * search text that wasn't chosen never widens the Watch to any author, and a
 * person found on another site than the posted comment's never goes out.
 */
export function watchAuthorFields(
  choice: WatchAuthorChoice,
  originSite?: string,
): { authorAccountId?: string; site?: string } | { error: string } {
  if (choice.kind === "any")
    return choice.query.trim()
      ? {
          error:
            "Choose a person from the results, or clear the search to match any author.",
        }
      : {};
  if (choice.kind === "id") {
    const accountId = choice.accountId.trim();
    return accountId ? { authorAccountId: accountId } : {};
  }
  if (originSite !== undefined && choice.site !== originSite)
    return {
      error: `That person was found on ${choice.site}, not ${originSite} where the comment was posted. Choose the author again.`,
    };
  return { authorAccountId: choice.accountId, site: choice.site };
}

/**
 * **Watch the resulting build** on a confirmed managed GitHub merge card:
 * the pull request the form shows. The server reads the card again and asks
 * GitHub which commit landed; nothing here names a commit.
 */
export interface WatchMergedBuildSeed {
  kind: "githubMergedBuild";
  sessionId: string;
  approvalId: string;
  repo: string;
  number: number;
}

/** The seed a merge card offers, by the same rule the server applies. */
export function watchMergedBuildSeed(
  card: ApprovalCard,
): WatchMergedBuildSeed | undefined {
  const target = mergedBuildWatchTarget(card);
  if (!target) return undefined;
  return {
    kind: "githubMergedBuild",
    sessionId: target.sessionId,
    approvalId: target.approvalId,
    repo: target.repo,
    number: target.number,
  };
}

/** The merged-build form's default expiry: a day after it opens. */
export const MERGED_BUILD_EXPIRY_MS = 24 * 60 * 60_000;

/** What a Watch shortcut on a card opens its create form with. */
export type WatchShortcutSeed = WatchReplySeed | WatchMergedBuildSeed;

/**
 * A chat that can create Watches for its session: the only place a Jira
 * card's **Watch for replies** and a merge card's **Watch the resulting
 * build** appear, and only on that session's cards.
 */
export interface WatchRepliesOffer {
  sessionId: string;
  open: (seed: WatchReplySeed) => void;
  openMergedBuild: (seed: WatchMergedBuildSeed) => void;
}

/** The Slack fields of the create form, as typed. */
export interface SlackWatchDraft {
  channelId: string;
  threadTs: string;
  actorUserId: string;
  start: SlackWatchCreate["start"];
}

/**
 * The Slack create fields a draft gives, or the first field that can't be
 * sent and why. Exact IDs only: a link, a name or a rounded timestamp is
 * refused rather than guessed from, and an empty user filter means anyone
 * but the connected account.
 */
export function slackWatchFields(
  draft: SlackWatchDraft,
):
  | Pick<
      SlackWatchCreate,
      "source" | "channelId" | "threadTs" | "actorUserId" | "start"
    >
  | { error: string; field: "channel" | "thread" | "actor" } {
  const channelId = draft.channelId.trim();
  const threadTs = draft.threadTs.trim();
  const actorUserId = draft.actorUserId.trim();
  if (!SLACK_CHANNEL_ID.test(channelId))
    return {
      field: "channel",
      error:
        "Enter the conversation ID: C, G or D followed by capital letters and digits.",
    };
  if (!SLACK_TS.test(threadTs))
    return {
      field: "thread",
      error:
        "Enter the root timestamp with a dot and six digits after it, like 1717426730.000100.",
    };
  if (actorUserId && !SLACK_USER_ID.test(actorUserId))
    return {
      field: "actor",
      error:
        "Enter a member ID: U or W followed by capital letters and digits.",
    };
  return {
    source: "slackThreadReply",
    channelId,
    threadTs,
    ...(actorUserId ? { actorUserId } : {}),
    start: draft.start,
  };
}

/** The GitHub fields of the create form, as typed. */
export interface GithubWatchDraft {
  repo: string;
  number: string;
  event: GithubPullRequestWatchEvent;
  start: GithubPullRequestWatchCreate["start"];
}

/**
 * The GitHub create fields a draft gives, or the first field that can't be
 * sent and why. Exactly `owner/repo` and a number: a link is refused rather
 * than taken apart.
 */
export function githubWatchFields(
  draft: GithubWatchDraft,
):
  | Pick<
      GithubPullRequestWatchCreate,
      "source" | "repo" | "number" | "event" | "start"
    >
  | { error: string; field: "repo" | "number" | "start" } {
  const repo = draft.repo.trim();
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,15}$/.test(digits) ? Number(digits) : NaN;
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!isGithubWatchNumber(number))
    return { field: "number", error: "Enter the pull request number." };
  if (!githubWatchStartAllowed(draft.event, draft.start))
    return {
      field: "start",
      error:
        draft.event === "reopened"
          ? "A reopen only counts after the Watch sees the pull request closed."
          : "A head change or conflict only counts once a later check sees it.",
    };
  return {
    source: "githubPullRequestState",
    repo,
    number,
    event: draft.event,
    start: draft.start,
  };
}

/** The GitHub CI fields of the create form, as typed. */
export interface GithubCiWatchDraft {
  repo: string;
  target: "pullRequest" | "commit";
  number: string;
  sha: string;
  event: GithubCiWatchEvent;
  start: GithubCiWatchCreate["start"];
}

/**
 * The GitHub CI create fields a draft gives, or the first field that can't
 * be sent and why. Only the chosen target's field is sent, so a number or
 * SHA typed before switching never travels hidden.
 */
export function githubCiWatchFields(
  draft: GithubCiWatchDraft,
):
  | (GithubCiWatchCreate extends infer C
      ? C extends GithubCiWatchCreate
        ? Pick<C, "source" | "repo" | "number" | "sha" | "event" | "start">
        : never
      : never)
  | { error: string; field: "repo" | "number" | "sha" } {
  const repo = draft.repo.trim();
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  const settings = {
    source: "githubCi" as const,
    repo,
    event: draft.event,
    start: draft.start,
  };
  if (draft.target === "commit") {
    const sha = githubWatchSha(draft.sha.trim());
    if (!sha)
      return {
        field: "sha",
        error:
          "Enter the full 40-character commit SHA, not a branch, tag or short SHA.",
      };
    return { ...settings, sha };
  }
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,15}$/.test(digits) ? Number(digits) : NaN;
  if (!isGithubWatchNumber(number))
    return { field: "number", error: "Enter the pull request number." };
  return { ...settings, number };
}

/** The GitHub review fields of the create form, as typed. */
export interface GithubReviewWatchDraft {
  repo: string;
  number: string;
  event: GithubReviewWatchEvent;
}

/**
 * The review create fields a draft gives, or the first field that can't be
 * sent and why. Exactly `owner/repo` and a number; the start is always now.
 */
export function githubReviewWatchFields(
  draft: GithubReviewWatchDraft,
):
  | Pick<
      GithubReviewWatchCreate,
      "source" | "repo" | "number" | "event" | "start"
    >
  | { error: string; field: "repo" | "number" } {
  const repo = draft.repo.trim();
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,15}$/.test(digits) ? Number(digits) : NaN;
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!isGithubWatchNumber(number))
    return { field: "number", error: "Enter the pull request number." };
  return {
    source: "githubPullRequestReview",
    repo,
    number,
    event: draft.event,
    start: "now",
  };
}

/**
 * The rules every review discussion Watch surface states
 * (`docs/watches.md`): direct replies by other accounts only, new replies
 * only, final check.
 */
export const GITHUB_THREAD_REPLY_RULES =
  "Only direct replies to the original comment by other accounts than the connected one count, each the first time a check sees it; replies already in the discussion, your own, edits and resolving it don’t. GitHub is checked about every five minutes. After a merge or close, one final check still counts a reply it finds, then the Watch ends.";

/** The review discussion field of the create form, as typed. */
export interface GithubThreadReplyWatchDraft {
  link: string;
}

/**
 * The review discussion create fields a draft gives, or why the link can't
 * be sent. Only the original inline comment's canonical link on GitHub.com
 * (`parseGithubReviewCommentLink`): parsed here, never fetched; the server
 * proves the comment is the discussion's original one.
 */
export function githubThreadReplyWatchFields(
  draft: GithubThreadReplyWatchDraft,
):
  | Pick<
      GithubReviewThreadReplyWatchCreate,
      "source" | "repo" | "number" | "rootCommentId" | "start"
    >
  | { error: string; field: "link" } {
  const parsed = parseGithubReviewCommentLink(draft.link);
  if (!parsed)
    return {
      field: "link",
      error:
        "Paste the original comment’s link, like https://github.com/octo-org/web/pull/7#discussion_r51.",
    };
  return { source: "githubReviewThreadReply", ...parsed, start: "now" };
}

/**
 * A review discussion's `owner/repo#N, comment ID`, or undefined when a
 * field isn't valid: the server sends a damaged saved locator as empty
 * scalars (`""`, `0`), which must name nothing.
 */
export function githubThreadReplyLocator(
  source: Pick<
    GithubReviewThreadReplyWatchSource,
    "repo" | "number" | "rootCommentId"
  >,
): string | undefined {
  const { repo, number, rootCommentId } = source;
  if (
    !githubWatchRepo(repo) ||
    !isGithubThreadPullNumber(number) ||
    !isGithubWatchNumber(rootCommentId)
  )
    return;
  return `${repo}#${number}, comment ${rootCommentId}`;
}

/** The latest instant a `Date` can hold, in ms. */
const MAX_DATE_MS = 8.64e15;
const REPLY_REF_KEYS = [
  "kind",
  "repo",
  "number",
  "rootCommentId",
  "replyId",
  "createdAtMs",
];

/**
 * A review discussion match's reply refs exactly as a check writes them,
 * or undefined: only `threadReplies` among the ref kinds, one to three refs
 * with exactly their own keys for one discussion (same repository, pull
 * request and original comment), valid IDs other than the original's,
 * whole creation times a `Date` can show, unique and oldest first by
 * creation time then ID, and a count of 1 to 999 that they cover (the
 * newest three of a larger count). Imported chat origins may be anything.
 */
export function githubThreadReplyMatchRefs(
  match: unknown,
): GithubReviewThreadReplyEventRef[] | undefined {
  if (!match || typeof match !== "object") return;
  const {
    comments,
    replies,
    pullRequest,
    ci,
    reviews,
    threadReplies,
    threadResolution,
    prComments,
    issue,
    issueComments,
    reviewRequests,
    actionsRun,
    actionsWorkflow,
    gmailThread,
    count,
  } = match as Record<string, unknown>;
  if (
    issue !== undefined ||
    issueComments !== undefined ||
    reviewRequests !== undefined ||
    actionsRun !== undefined ||
    actionsWorkflow !== undefined ||
    gmailThread !== undefined ||
    comments !== undefined ||
    replies !== undefined ||
    pullRequest !== undefined ||
    ci !== undefined ||
    reviews !== undefined ||
    threadResolution !== undefined ||
    prComments !== undefined ||
    !Array.isArray(threadReplies) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 999 ||
    threadReplies.length !== Math.min(count, 3)
  )
    return;
  const refs: GithubReviewThreadReplyEventRef[] = [];
  for (const value of threadReplies as unknown[]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const ref = value as Record<string, unknown>;
    const keys = Object.keys(ref);
    const first = refs[0];
    const before = refs.at(-1);
    if (
      keys.length !== REPLY_REF_KEYS.length ||
      !REPLY_REF_KEYS.every((key) => keys.includes(key)) ||
      ref.kind !== "githubReviewThreadReply" ||
      !githubWatchRepo(ref.repo) ||
      !isGithubThreadPullNumber(ref.number) ||
      !isGithubWatchNumber(ref.rootCommentId) ||
      !isGithubWatchNumber(ref.replyId) ||
      ref.replyId === ref.rootCommentId ||
      typeof ref.createdAtMs !== "number" ||
      !Number.isSafeInteger(ref.createdAtMs) ||
      ref.createdAtMs < 0 ||
      ref.createdAtMs > MAX_DATE_MS
    )
      return;
    const checked = ref as unknown as GithubReviewThreadReplyEventRef;
    if (
      (first &&
        (checked.repo !== first.repo ||
          checked.number !== first.number ||
          checked.rootCommentId !== first.rootCommentId)) ||
      refs.some((kept) => kept.replyId === checked.replyId) ||
      (before &&
        (before.createdAtMs > checked.createdAtMs ||
          (before.createdAtMs === checked.createdAtMs &&
            before.replyId >= checked.replyId)))
    )
      return;
    refs.push(checked);
  }
  return refs;
}

/**
 * The rules every discussion resolution Watch surface states
 * (`docs/watches.md`): an observed change to resolved, by anyone, sampled,
 * rearmed by a reopen, final check.
 */
export const GITHUB_THREAD_RESOLUTION_RULES =
  "Matches when a check sees the discussion resolved after a check saw it unresolved, whoever resolved it. A discussion already resolved when the Watch starts doesn’t count. GitHub is checked about every five minutes, so a discussion resolved and reopened in between can be missed, and nothing says who resolved it or when. Continuous matches again after a check sees it reopened. After a merge or close, one final check still counts a resolution, then the Watch ends.";

/** The discussion resolution field of the create form, as typed. */
export interface GithubThreadResolutionWatchDraft {
  link: string;
}

/**
 * The discussion resolution create fields a draft gives, or why the link
 * can't be sent: the original inline comment's canonical link on GitHub.com,
 * as for a review discussion Watch, on a pull request whose number GitHub's
 * GraphQL reads as an `Int`. Parsed here, never fetched; the server proves
 * the comment opens a discussion on that pull request.
 */
export function githubThreadResolutionWatchFields(
  draft: GithubThreadResolutionWatchDraft,
):
  | Pick<
      GithubReviewThreadResolvedWatchCreate,
      "source" | "repo" | "number" | "rootCommentId" | "start"
    >
  | { error: string; field: "link" } {
  const parsed = parseGithubReviewCommentLink(draft.link);
  if (!parsed || !isGithubThreadResolutionPullNumber(parsed.number))
    return {
      field: "link",
      error:
        "Paste the original comment’s link, like https://github.com/octo-org/web/pull/7#discussion_r51.",
    };
  return { source: "githubReviewThreadResolved", ...parsed, start: "now" };
}

/**
 * A discussion resolution Watch's `owner/repo#N, comment ID`, or undefined
 * when a field isn't valid: a damaged saved locator arrives as empty
 * scalars (`""`, `0`), which must name nothing.
 */
export function githubThreadResolutionLocator(
  source: Pick<
    GithubReviewThreadResolutionEventRef,
    "repo" | "number" | "rootCommentId"
  >,
): string | undefined {
  const { repo, number, rootCommentId } = source;
  if (
    !githubWatchRepo(repo) ||
    !isGithubThreadResolutionPullNumber(number) ||
    !isGithubWatchNumber(rootCommentId)
  )
    return;
  return `${repo}#${number}, comment ${rootCommentId}`;
}

const RESOLUTION_REF_KEYS = ["kind", "repo", "number", "rootCommentId"];

/**
 * A discussion resolution match's ref exactly as a check writes it, or
 * undefined: only `threadResolution` among the ref kinds, a count of exactly
 * 1, and one ref with exactly its own keys and a valid repository, pull
 * request and original comment. Imported chat origins may be anything, so
 * nothing else links.
 */
export function githubThreadResolutionMatchRef(
  match: unknown,
): GithubReviewThreadResolutionEventRef | undefined {
  if (!match || typeof match !== "object") return;
  const {
    comments,
    replies,
    pullRequest,
    ci,
    reviews,
    threadReplies,
    threadResolution,
    prComments,
    issue,
    issueComments,
    reviewRequests,
    actionsRun,
    actionsWorkflow,
    gmailThread,
    count,
  } = match as Record<string, unknown>;
  if (
    issue !== undefined ||
    issueComments !== undefined ||
    reviewRequests !== undefined ||
    actionsRun !== undefined ||
    actionsWorkflow !== undefined ||
    gmailThread !== undefined ||
    comments !== undefined ||
    replies !== undefined ||
    pullRequest !== undefined ||
    ci !== undefined ||
    reviews !== undefined ||
    threadReplies !== undefined ||
    prComments !== undefined ||
    count !== 1 ||
    !threadResolution ||
    typeof threadResolution !== "object" ||
    Array.isArray(threadResolution)
  )
    return;
  const ref = threadResolution as Record<string, unknown>;
  const keys = Object.keys(ref);
  if (
    keys.length !== RESOLUTION_REF_KEYS.length ||
    !RESOLUTION_REF_KEYS.every((key) => keys.includes(key)) ||
    ref.kind !== "githubReviewThreadResolved" ||
    !githubThreadResolutionLocator(
      ref as unknown as GithubReviewThreadResolutionEventRef,
    )
  )
    return;
  const { repo, number, rootCommentId } =
    ref as unknown as GithubReviewThreadResolutionEventRef;
  return { kind: "githubReviewThreadResolved", repo, number, rootCommentId };
}

/**
 * The rules every pull request comment Watch surface states
 * (`docs/watches.md`): general comments only, new ones only, the filter's
 * meaning, the username fixed at setup, final check.
 */
export const GITHUB_PULL_REQUEST_COMMENT_RULES =
  "Only general comments on the pull request’s conversation count, never inline review comments or review summaries, each the first time a check sees it; comments already there and edits don’t. GitHub is checked about every five minutes. After a merge or close, one final check still counts a comment it finds, then the Watch ends.";

/** What each author filter counts, as every surface explains it. */
export const GITHUB_COMMENT_AUTHORS_HELP: Record<
  GithubPullRequestCommentAuthors,
  string
> = {
  all: "Everyone’s comments, your own included: a reply posted for this Watch, by you or an agent, makes a Continuous Watch match again.",
  bots: "Only authors GitHub itself classifies as bots (GitHub Apps and similar), never accounts that merely have “bot” in their name.",
  user: "Only the account this username names when the Watch is created. It is looked up once: a later rename still matches that account, and a new owner of the name doesn’t.",
};

export const GITHUB_COMMENT_AUTHORS_LABEL: Record<
  GithubPullRequestCommentAuthors,
  string
> = {
  all: "Everyone",
  bots: "Bots",
  user: "One user",
};

/**
 * The filter a detail or approval card shows: `@username` for one user as
 * entered, or the filter's label. A damaged filter arrives as a user with an
 * empty username, which names nobody.
 */
export function githubCommentAuthorsLabel(
  source: Pick<GithubPullRequestCommentWatchSource, "authors" | "authorLogin">,
): string {
  if (source.authors !== "user")
    return GITHUB_COMMENT_AUTHORS_LABEL[source.authors] ?? "Unreadable filter";
  return isGithubWatchLogin(source.authorLogin)
    ? `@${source.authorLogin}`
    : "A user whose saved username is unreadable";
}

/** The pull request comment fields of the create form, as typed. */
export interface GithubPullRequestCommentWatchDraft {
  repo: string;
  number: string;
  /** Empty until the user picks one: no filter is assumed. */
  authors: GithubPullRequestCommentAuthors | "";
  authorLogin: string;
}

/**
 * The pull request comment create fields a draft gives, or the first field
 * that can't be sent and why. Exactly `owner/repo`, a number GitHub's
 * GraphQL reads as an `Int`, and an explicit author filter. The username is
 * trimmed and one leading `@` dropped, its case kept, and sent only with
 * the one-user filter, so a name typed before switching never travels
 * hidden.
 */
export function githubPullRequestCommentWatchFields(
  draft: GithubPullRequestCommentWatchDraft,
):
  | (GithubPullRequestCommentWatchCreate extends infer C
      ? C extends GithubPullRequestCommentWatchCreate
        ? Pick<
            C,
            "source" | "repo" | "number" | "authors" | "authorLogin" | "start"
          >
        : never
      : never)
  | { error: string; field: "repo" | "number" | "authors" | "authorLogin" } {
  const repo = draft.repo.trim();
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,9}$/.test(digits) ? Number(digits) : NaN;
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!isGithubThreadResolutionPullNumber(number))
    return { field: "number", error: "Enter the pull request number." };
  const settings = {
    source: "githubPullRequestComment" as const,
    repo,
    number,
    start: "now" as const,
  };
  if (draft.authors === "all" || draft.authors === "bots")
    return { ...settings, authors: draft.authors };
  if (draft.authors !== "user")
    return { field: "authors", error: "Choose whose comments count." };
  const login = draft.authorLogin.trim().replace(/^@/, "");
  if (!isGithubWatchLogin(login))
    return {
      field: "authorLogin",
      error:
        "Enter a GitHub username, like octocat: letters, digits, hyphens or underscores.",
    };
  return { ...settings, authors: "user", authorLogin: login };
}

/**
 * A pull request comment Watch's `owner/repo#N`, or undefined when a field
 * isn't valid: a damaged saved locator arrives as empty scalars (`""`, `0`),
 * which must name nothing.
 */
export function githubPullRequestCommentLocator(
  source: Pick<GithubPullRequestCommentWatchSource, "repo" | "number">,
): string | undefined {
  const { repo, number } = source;
  if (!githubWatchRepo(repo) || !isGithubThreadResolutionPullNumber(number))
    return;
  return `${repo}#${number}`;
}

const COMMENT_REF_KEYS = ["kind", "repo", "number", "commentId", "createdAtMs"];

/** Every exclusive ref key a match may carry (`WatchEventRefs`). */
const MATCH_REF_KEYS = [
  "comments",
  "replies",
  "pullRequest",
  "ci",
  "reviews",
  "threadReplies",
  "threadResolution",
  "prComments",
  "issue",
  "issueComments",
  "reviewRequests",
  "actionsRun",
  "actionsWorkflow",
  "gmailThread",
] as const;

/**
 * A comment match's refs under `key` exactly as a check writes them, or
 * undefined: no other ref kind, one to three refs with exactly their own
 * keys for one pull request or issue, valid comment IDs, whole creation
 * times a `Date` can show, unique and oldest first by creation time then ID,
 * and a count of 1 to 1,000 that they cover (the newest three of a larger
 * count).
 */
function commentMatchRefs<
  K extends "githubPullRequestComment" | "githubIssueComment",
>(
  match: unknown,
  key: "prComments" | "issueComments",
  kind: K,
  validNumber: (value: unknown) => boolean,
):
  | {
      kind: K;
      repo: string;
      number: number;
      commentId: number;
      createdAtMs: number;
    }[]
  | undefined {
  if (!match || typeof match !== "object") return;
  const fields = match as Record<string, unknown>;
  const listed = fields[key];
  const { count } = fields;
  if (
    MATCH_REF_KEYS.some(
      (other) => other !== key && fields[other] !== undefined,
    ) ||
    !Array.isArray(listed) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 1000 ||
    listed.length !== Math.min(count, 3)
  )
    return;
  const refs: {
    kind: K;
    repo: string;
    number: number;
    commentId: number;
    createdAtMs: number;
  }[] = [];
  for (const value of listed as unknown[]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const ref = value as Record<string, unknown>;
    const keys = Object.keys(ref);
    const first = refs[0];
    const before = refs.at(-1);
    if (
      keys.length !== COMMENT_REF_KEYS.length ||
      !COMMENT_REF_KEYS.every((name) => keys.includes(name)) ||
      ref.kind !== kind ||
      !githubWatchRepo(ref.repo) ||
      !validNumber(ref.number) ||
      !isGithubWatchNumber(ref.commentId) ||
      typeof ref.createdAtMs !== "number" ||
      !Number.isSafeInteger(ref.createdAtMs) ||
      ref.createdAtMs < 0 ||
      ref.createdAtMs > MAX_DATE_MS
    )
      return;
    const checked = ref as {
      repo: string;
      number: number;
      commentId: number;
      createdAtMs: number;
    };
    if (
      (first &&
        (checked.repo !== first.repo || checked.number !== first.number)) ||
      refs.some((kept) => kept.commentId === checked.commentId) ||
      (before &&
        (before.createdAtMs > checked.createdAtMs ||
          (before.createdAtMs === checked.createdAtMs &&
            before.commentId >= checked.commentId)))
    )
      return;
    refs.push({
      kind,
      repo: checked.repo,
      number: checked.number,
      commentId: checked.commentId,
      createdAtMs: checked.createdAtMs,
    });
  }
  return refs;
}

/**
 * A pull request comment match's refs exactly as a check writes them, or
 * undefined: only `prComments` among the ref kinds ({@link
 * commentMatchRefs}). Imported chat origins may be anything, so nothing
 * else links.
 */
export function githubPullRequestCommentMatchRefs(
  match: unknown,
): GithubPullRequestCommentEventRef[] | undefined {
  return commentMatchRefs(
    match,
    "prComments",
    "githubPullRequestComment",
    isGithubThreadResolutionPullNumber,
  );
}

export const GITHUB_ISSUE_EVENT_LABEL: Record<GithubIssueWatchEvent, string> = {
  closed: "Closed",
  reopened: "Reopened",
};

/** What each issue event counts, as every surface explains it. */
export const GITHUB_ISSUE_EVENT_HELP: Record<GithubIssueWatchEvent, string> = {
  closed:
    "Matches when a check sees the issue closed after a check saw it open, whoever closed it and for whatever reason.",
  reopened:
    "Matches when a check sees the issue open after a check saw it closed, whoever reopened it.",
};

/**
 * The rules every issue Watch surface states (`docs/watches.md`): a change
 * between two checks, the observation gap, no comments, no pull requests.
 */
export const GITHUB_ISSUE_RULES =
  "GitHub is checked about every five minutes, so an issue closed and reopened in between, or reopened and closed again, can be missed, and nothing says who changed it or exactly when. Comments on the issue never count, and a pull request’s number is refused. Continuous matches each change a check sees.";

/** The issue event label, or undefined for a value no Watch writes. */
export function githubIssueEventLabel(event: unknown): string | undefined {
  return event === "closed" || event === "reopened"
    ? GITHUB_ISSUE_EVENT_LABEL[event]
    : undefined;
}

/** The issue fields of the create form, as typed. */
export interface GithubIssueWatchDraft {
  repo: string;
  number: string;
  event: GithubIssueWatchEvent;
  /** includeCurrent only for closed: an issue already closed matches once. */
  start: GithubIssueWatchCreate["start"];
}

/**
 * The issue create fields a draft gives, or the first field that can't be
 * sent and why. Exactly `owner/repo` and a number GitHub's GraphQL reads as
 * an `Int`; a link is refused rather than taken apart. `includeCurrent`
 * only with closed: a reopen needs the Watch to see the issue closed first.
 */
export function githubIssueWatchFields(
  draft: GithubIssueWatchDraft,
):
  | Pick<
      GithubIssueWatchCreate,
      "source" | "repo" | "number" | "event" | "start"
    >
  | { error: string; field: "repo" | "number" | "start" } {
  const repo = draft.repo.trim();
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,9}$/.test(digits) ? Number(digits) : NaN;
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!isGithubIssueWatchNumber(number))
    return { field: "number", error: "Enter the issue number." };
  if (!githubIssueWatchStartAllowed(draft.event, draft.start))
    return {
      field: "start",
      error: "A reopen only counts after the Watch sees the issue closed.",
    };
  return {
    source: "githubIssueState",
    repo,
    number,
    event: draft.event,
    start: draft.start,
  };
}

/**
 * An issue Watch's `owner/repo#N`, or undefined when a field isn't valid: a
 * damaged saved locator arrives as empty scalars (`""`, `0`), which must
 * name nothing.
 */
export function githubIssueLocator(
  source: Pick<GithubIssueWatchSource, "repo" | "number">,
): string | undefined {
  const { repo, number } = source;
  if (!githubWatchRepo(repo) || !isGithubIssueWatchNumber(number)) return;
  return `${repo}#${number}`;
}

const ISSUE_REF_KEYS = ["kind", "repo", "number", "event", "current"];

/**
 * An issue match's ref exactly as a check or create writes it, or
 * undefined: only `issue` among the ref kinds, a count of exactly 1, and one
 * ref with exactly its own keys, a valid repository and issue, an event,
 * and `current` true only for closed. Imported chat origins may be
 * anything, so nothing else links.
 */
export function githubIssueMatchRef(
  match: unknown,
): GithubIssueEventRef | undefined {
  if (!match || typeof match !== "object") return;
  const {
    comments,
    replies,
    pullRequest,
    ci,
    reviews,
    threadReplies,
    threadResolution,
    prComments,
    issue,
    issueComments,
    reviewRequests,
    actionsRun,
    actionsWorkflow,
    gmailThread,
    count,
  } = match as Record<string, unknown>;
  if (
    comments !== undefined ||
    replies !== undefined ||
    pullRequest !== undefined ||
    ci !== undefined ||
    reviews !== undefined ||
    threadReplies !== undefined ||
    threadResolution !== undefined ||
    prComments !== undefined ||
    issueComments !== undefined ||
    reviewRequests !== undefined ||
    actionsRun !== undefined ||
    actionsWorkflow !== undefined ||
    gmailThread !== undefined ||
    count !== 1 ||
    !issue ||
    typeof issue !== "object" ||
    Array.isArray(issue)
  )
    return;
  const ref = issue as Record<string, unknown>;
  const keys = Object.keys(ref);
  if (
    keys.length !== ISSUE_REF_KEYS.length ||
    !ISSUE_REF_KEYS.every((key) => keys.includes(key)) ||
    ref.kind !== "githubIssueState" ||
    !githubWatchRepo(ref.repo) ||
    !isGithubIssueWatchNumber(ref.number) ||
    typeof ref.current !== "boolean" ||
    !githubIssueWatchStartAllowed(
      ref.event,
      ref.current ? "includeCurrent" : "now",
    )
  )
    return;
  const { repo, number, event, current } =
    ref as unknown as GithubIssueEventRef;
  return { kind: "githubIssueState", repo, number, event, current };
}

/**
 * The rules every issue comment Watch surface states (`docs/watches.md`):
 * every comment on the issue, new ones only, closed issues stay watched,
 * closing and reopening never count.
 */
export const GITHUB_ISSUE_COMMENT_RULES =
  "Only new comments by the chosen authors count, each the first time a check sees it; comments already there and edits don’t. A closed issue stays watched, so comments after it closes still count, and closing or reopening it never matches. GitHub is checked about every five minutes. Checks fail while the issue shows more than 1,000 comments, and a Watch tracks at most 1,000 comments over its life, every author’s and deleted ones included; after that, create a new Watch. A pull request’s number is refused.";

/** The issue comment fields of the create form, as typed. */
export type GithubIssueCommentWatchDraft = GithubPullRequestCommentWatchDraft;

/**
 * The issue comment create fields a draft gives, or the first field that
 * can't be sent and why, by the pull request comment form's rules
 * ({@link githubPullRequestCommentWatchFields}) with an issue number.
 */
export function githubIssueCommentWatchFields(
  draft: GithubIssueCommentWatchDraft,
):
  | (GithubIssueCommentWatchCreate extends infer C
      ? C extends GithubIssueCommentWatchCreate
        ? Pick<
            C,
            "source" | "repo" | "number" | "authors" | "authorLogin" | "start"
          >
        : never
      : never)
  | { error: string; field: "repo" | "number" | "authors" | "authorLogin" } {
  const repo = draft.repo.trim();
  const digits = draft.number.trim();
  const number = /^[1-9]\d{0,9}$/.test(digits) ? Number(digits) : NaN;
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!isGithubIssueWatchNumber(number))
    return { field: "number", error: "Enter the issue number." };
  const settings = {
    source: "githubIssueComment" as const,
    repo,
    number,
    start: "now" as const,
  };
  if (draft.authors === "all" || draft.authors === "bots")
    return { ...settings, authors: draft.authors };
  if (draft.authors !== "user")
    return { field: "authors", error: "Choose whose comments count." };
  const login = draft.authorLogin.trim().replace(/^@/, "");
  if (!isGithubWatchLogin(login))
    return {
      field: "authorLogin",
      error:
        "Enter a GitHub username, like octocat: letters, digits, hyphens or underscores.",
    };
  return { ...settings, authors: "user", authorLogin: login };
}

/**
 * An issue comment match's refs exactly as a check writes them, or
 * undefined: only `issueComments` among the ref kinds ({@link
 * commentMatchRefs}). Imported chat origins may be anything, so nothing
 * else links.
 */
export function githubIssueCommentMatchRefs(
  match: unknown,
): GithubIssueCommentEventRef[] | undefined {
  return commentMatchRefs(
    match,
    "issueComments",
    "githubIssueComment",
    isGithubIssueWatchNumber,
  );
}

/** Whose review requests count, as the create form and detail name it. */
export const GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL: Record<
  GithubReviewRequestRecipient,
  string
> = {
  me: "Me",
  teams: "My teams",
  both: "Me and my teams",
};

/**
 * The team-read conditions, said once for every choice that reads teams:
 * GitHub must show which team each request is for and which teams the
 * account visibly belongs to (at most 99), and otherwise checks fail rather
 * than narrow, with Me as the way out.
 */
const TEAM_READ_LIMITS =
  "GitHub must show which team each request is for, and only teams it shows you visibly belong to count, at most 99 of them. If GitHub hides that, won't list your teams or you belong to more, checks fail instead of counting fewer requests; choosing Me works instead.";

/** What each recipient choice counts and needs (`docs/watches.md`). */
export const GITHUB_REVIEW_REQUEST_RECIPIENT_HELP: Record<
  GithubReviewRequestRecipient,
  string
> = {
  me: "Requests that name you. Only requests GitHub shows are for you count, with no extra GitHub access.",
  teams: `Requests that name a team you visibly belong to. ${TEAM_READ_LIMITS}`,
  both: `Requests that name you or a team you visibly belong to. ${TEAM_READ_LIMITS}`,
};

/**
 * The rules every review request Watch surface states (`docs/watches.md`):
 * pending requests count at once, every open pull request including drafts,
 * the observation gap and the scan limits.
 */
export const GITHUB_REVIEW_REQUEST_RULES =
  "Review requests already pending count as soon as the Watch is created, so it can wake the session right away. After that, a request counts the first time a check sees it, and one that a check saw gone counts again when it returns; new requests on one pull request in a check count as that pull request once. Every open pull request counts, drafts included; reviews, comments and closed pull requests don’t. GitHub is checked about every five minutes, so a request made and removed in between can be missed, and nothing says who asked or when. Checks fail while the repository has more than 1,000 open pull requests or one has more than 100 pending requests, and a Watch tracks at most 1,000 requests at once.";

/** The review request fields of the create form, as typed. */
export interface GithubReviewRequestWatchDraft {
  repo: string;
  recipient: GithubReviewRequestRecipient;
}

/**
 * The review request create fields a draft gives, or the first field that
 * can't be sent and why: exactly `owner/repo`, a link refused rather than
 * taken apart, and one of the recipients. Pending requests always count.
 */
export function githubReviewRequestWatchFields(
  draft: GithubReviewRequestWatchDraft,
):
  | Pick<
      GithubReviewRequestWatchCreate,
      "source" | "repo" | "recipient" | "start"
    >
  | { error: string; field: "repo" | "recipient" } {
  const repo = draft.repo.trim();
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  if (!Object.hasOwn(GITHUB_REVIEW_REQUEST_RECIPIENT_LABEL, draft.recipient))
    return { field: "recipient", error: "Choose whose review requests count." };
  return {
    source: "githubReviewRequest",
    repo,
    recipient: draft.recipient,
    start: "includeCurrent",
  };
}

/** A completed run's conclusion as every Watch surface names it. */
export const GITHUB_ACTIONS_RUN_CONCLUSION_LABEL: Record<
  GithubActionsRunConclusion,
  string
> = {
  success: "Succeeded",
  failure: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
  action_required: "Action required",
  neutral: "Neutral",
  skipped: "Skipped",
  stale: "Stale",
  startup_failure: "Startup failure",
  other: "Finished with another conclusion",
  unavailable: "Finished with no conclusion",
};

/** A conclusion's label, or undefined for anything else. */
export function githubActionsRunConclusionLabel(
  value: unknown,
): string | undefined {
  return GITHUB_ACTIONS_RUN_CONCLUSIONS.includes(
    value as GithubActionsRunConclusion,
  )
    ? GITHUB_ACTIONS_RUN_CONCLUSION_LABEL[value as GithubActionsRunConclusion]
    : undefined;
}

/**
 * The rules every Actions run Watch surface states (`docs/watches.md`):
 * one prompt whatever the outcome, an already finished run wakes the
 * session right away, the latest attempt counts and the observation gap.
 */
export const GITHUB_ACTIONS_RUN_RULES =
  "Prompts once, the first time a check sees the run finished, whatever its conclusion, then ends. A run already finished when the Watch is created wakes the session right away. GitHub is checked about every five minutes, and the latest attempt counts: a rerun started before a check saw the run finish is waited for instead.";

/** The Actions run fields of the create form, as typed. */
export interface GithubActionsRunWatchDraft {
  /** Whether the run is named by its link or by repository and run ID. */
  mode: "url" | "id";
  url: string;
  repo: string;
  runId: string;
}

/**
 * The Actions run create fields a draft gives, or the first field that
 * can't be sent and why: in link mode only the exact run link GitHub shows,
 * otherwise `owner/repo` and a run ID in canonical decimal. Always Once.
 */
export function githubActionsRunWatchFields(
  draft: GithubActionsRunWatchDraft,
):
  | Pick<GithubActionsRunWatchCreate, "source" | "frequency" | "url">
  | Pick<GithubActionsRunWatchCreate, "source" | "frequency" | "repo" | "runId">
  | { error: string; field: "url" | "repo" | "runId" } {
  if (draft.mode === "url") {
    const url = draft.url.trim();
    if (!githubActionsRunLocator({ url }))
      return {
        field: "url",
        error:
          "Paste the run link as GitHub shows it, like https://github.com/octo-org/web/actions/runs/123456789, without an attempt or job.",
      };
    return { source: "githubActionsRun", frequency: "once", url };
  }
  const repo = draft.repo.trim();
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  const runId = parseGithubActionsRunId(draft.runId.trim());
  if (runId === undefined)
    return {
      field: "runId",
      error:
        "Enter the run ID as digits, like 123456789, without leading zeros.",
    };
  return { source: "githubActionsRun", frequency: "once", repo, runId };
}

/** Which completed runs count, as every workflow Watch surface names it. */
export const GITHUB_ACTIONS_WORKFLOW_EVENT_LABEL: Record<
  GithubActionsWorkflowEvent,
  string
> = {
  failures: "Failures",
  completed: "Every completion",
};

/** What each filter counts, as the create form explains it. */
export const GITHUB_ACTIONS_WORKFLOW_EVENT_HELP: Record<
  GithubActionsWorkflowEvent,
  string
> = {
  failures:
    "Counts a run that failed, timed out or couldn’t start. Cancelled and skipped runs don’t count.",
  completed:
    "Counts every finished run, whatever its conclusion, cancelled and skipped included.",
};

/** A filter's label, or undefined for anything else. */
export function githubActionsWorkflowEventLabel(
  value: unknown,
): string | undefined {
  return GITHUB_ACTIONS_WORKFLOW_EVENTS.includes(
    value as GithubActionsWorkflowEvent,
  )
    ? GITHUB_ACTIONS_WORKFLOW_EVENT_LABEL[value as GithubActionsWorkflowEvent]
    : undefined;
}

/**
 * The rules every workflow Watch surface states (`docs/watches.md`): a
 * silent setup that still follows unfinished runs, catch-up to the last
 * checkpoint, a rerun picked up only among the newest 100 but followed
 * deeper once seen, and the limits.
 */
export const GITHUB_ACTIONS_WORKFLOW_RULES =
  "Creating the Watch prompts nothing: attempts that already finished never count, and runs among the newest 100 that are still unfinished are followed and count when they finish. GitHub is checked about every five minutes. Each check reads the newest 100 runs, and older pages for new runs back to where the last check stopped and for unfinished runs it follows, at most 1,000 runs deep; a check that can’t reach that far or prove what changed fails instead of guessing. A rerun of a run the Watch last saw finished is picked up only while that run is among the newest 100. Once the Watch follows an unfinished run, a rerun included, its latest attempt counts when it finishes, even beyond the newest 100 and even if a newer attempt replaced the one it saw. GitHub can replace attempts between checks, so the Watch may not see every attempt. A paused Watch isn’t checked; after you resume it, the next check catches up from where it stopped.";

/** The workflow fields of the create form, as typed. */
export interface GithubActionsWorkflowWatchDraft {
  repo: string;
  workflowFile: string;
  event: GithubActionsWorkflowEvent;
}

/**
 * The workflow create fields a draft gives, or the first field that can't
 * be sent and why: exactly `owner/repo`, a link refused rather than taken
 * apart, the workflow's file name as it is in `.github/workflows`, never a
 * path or display name, and one of the filters. Only outer whitespace is
 * trimmed.
 */
export function githubActionsWorkflowWatchFields(
  draft: GithubActionsWorkflowWatchDraft,
):
  | Pick<
      GithubActionsWorkflowWatchCreate,
      "source" | "repo" | "workflowFile" | "event"
    >
  | { error: string; field: "repo" | "workflowFile" | "event" } {
  const repo = draft.repo.trim();
  if (!githubWatchRepo(repo))
    return {
      field: "repo",
      error:
        "Enter the repository as owner/repo, like octo-org/web, not a link.",
    };
  const workflowFile = draft.workflowFile.trim();
  if (!isGithubActionsWorkflowFile(workflowFile))
    return {
      field: "workflowFile",
      error:
        "Enter the file name from .github/workflows, like deploy.yml, without a folder or link.",
    };
  if (!GITHUB_ACTIONS_WORKFLOW_EVENTS.includes(draft.event))
    return { field: "event", error: "Choose which finished runs count." };
  return {
    source: "githubActionsWorkflow",
    repo,
    workflowFile,
    event: draft.event,
  };
}

/**
 * The rules every Gmail Watch surface states (`docs/watches.md`): a silent
 * setup, what counts, the From filter's limits, the 1,000-message bound and
 * the check interval.
 */
export const GMAIL_THREAD_RULES =
  "Creating the Watch prompts nothing: messages already in the thread never count. Gmail is checked about every three minutes on the connected Google account. A new message counts once, including an archived reply; drafts, sent mail, spam and trash never count, and a message seen once never counts later, even if its labels change. A sender filter matches the From header’s address exactly, which doesn’t prove who sent the message; a From header the app can’t read doesn’t count for it. The Watch follows at most 1,000 messages over its life; after that its checks fail and you can create a new Watch. A paused Watch isn’t checked; after you resume it, the next check catches up. The prompt never includes the subject, text or sender.";

/** The Gmail fields of the create form, exactly as typed or pasted. */
export interface GmailThreadWatchDraft {
  threadId: string;
  senderEmail: string;
}

/**
 * The Gmail create fields a draft gives, or the first field that can't be
 * sent and why: one exact Gmail API thread ID, never a link or search, and
 * an optional single sender address, left out when blank. Only outer
 * spaces are trimmed; a control character refuses the field. The server
 * applies the same rules again.
 */
export function gmailThreadWatchFields(
  draft: GmailThreadWatchDraft,
):
  | Pick<GmailThreadReplyWatchCreate, "source" | "threadId" | "senderEmail">
  | { error: string; field: "threadId" | "senderEmail" } {
  const threadId = gmailWatchThreadId(draft.threadId);
  if (!threadId)
    return {
      field: "threadId",
      error:
        "Enter the Gmail thread ID exactly: letters, digits, - or _, like 18c2f0a1b2c3d4e5. Not a link or search.",
    };
  if (!/[^ ]/.test(draft.senderEmail))
    return { source: "gmailThreadReply", threadId };
  const senderEmail = gmailWatchSender(draft.senderEmail);
  if (!senderEmail)
    return {
      field: "senderEmail",
      error:
        "Enter one email address, like name@example.com, or leave the sender empty.",
    };
  return { source: "gmailThreadReply", threadId, senderEmail };
}
