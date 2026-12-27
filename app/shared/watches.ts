export interface JiraWatchSource {
  kind: "jiraComment";
  site: string;
  issueKey: string;
  issueId: string;
  authorAccountId?: string;
  start: { kind: "now" } | { kind: "afterComment"; commentId: string };
}

export interface SlackThreadWatchSource {
  kind: "slackThreadReply";
  channelId: string;
  threadTs: string;
  actorUserId?: string;
  start: { kind: "now" } | { kind: "afterRoot" };
}

/** Every source a Watch can have, as its detail and approval show it. */
export type WatchSource =
  | JiraWatchSource
  | SlackThreadWatchSource
  | GmailThreadReplyWatchSource
  | GithubPullRequestWatchSource
  | GithubCiWatchSource
  | GithubReviewWatchSource
  | GithubReviewThreadReplyWatchSource
  | GithubReviewThreadResolvedWatchSource
  | GithubPullRequestCommentWatchSource
  | GithubIssueWatchSource
  | GithubIssueCommentWatchSource
  | GithubReviewRequestWatchSource
  | GithubActionsRunWatchSource
  | GithubActionsWorkflowWatchSource;

/** A GitHub pull request's lifecycle change a Watch can wait for. */
export type GithubPullRequestLifecycleEvent = "merged" | "closed" | "reopened";

/**
 * A change an open GitHub pull request can show between checks
 * (`docs/watches.md`): `headChanged` is a check seeing another head commit
 * than the check before it; `conflict` is GitHub's test merge failing on two
 * consecutive checks at the same head and base branch, after the Watch saw
 * the pull request without a conflict.
 */
export type GithubPullRequestChangeEvent = "headChanged" | "conflict";

export type GithubPullRequestWatchEvent =
  GithubPullRequestLifecycleEvent | GithubPullRequestChangeEvent;

/**
 * One pull request on GitHub.com, by its exact base repository and number.
 * `closed` is closed without merging. `includeCurrent` lets a pull request
 * already merged or closed match at creation; no other event does
 * ({@link githubWatchStartAllowed}).
 */
export interface GithubPullRequestWatchSource {
  kind: "githubPullRequestState";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  number: number;
  event: GithubPullRequestWatchEvent;
  start: { kind: "now" } | { kind: "includeCurrent" };
}

const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GITHUB_REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/repo` with exactly one slash and no dot segment, else undefined. */
export function githubWatchRepo(
  value: unknown,
): { owner: string; repo: string } | undefined {
  if (typeof value !== "string") return;
  const parts = value.split("/");
  if (parts.length !== 2) return;
  const [owner, repo] = parts as [string, string];
  if (
    !GITHUB_OWNER.test(owner) ||
    !GITHUB_REPO_NAME.test(repo) ||
    repo === "." ||
    repo === ".."
  )
    return;
  return { owner, repo };
}

/** A pull request number GitHub can have: a positive safe integer. */
export function isGithubWatchNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export const GITHUB_WATCH_EVENTS: readonly GithubPullRequestWatchEvent[] = [
  "merged",
  "closed",
  "reopened",
  "headChanged",
  "conflict",
];

/** Whether `event` watches an open pull request's head or test merge. */
export function isGithubPullRequestChangeEvent(
  event: unknown,
): event is GithubPullRequestChangeEvent {
  return event === "headChanged" || event === "conflict";
}

/**
 * Whether a pull request Watch for `event` may start at `start`: `now`
 * always, `includeCurrent` only for a state that can already hold (merged,
 * closed).
 */
export function githubWatchStartAllowed(
  event: unknown,
  start: unknown,
): boolean {
  return (
    start === "now" ||
    (start === "includeCurrent" && (event === "merged" || event === "closed"))
  );
}

/** The pull request's page on GitHub.com, only for a valid locator. */
export function githubPullRequestHref(
  repo: unknown,
  number: unknown,
): string | undefined {
  const locator = githubWatchRepo(repo);
  if (!locator || !isGithubWatchNumber(number)) return;
  return `https://github.com/${locator.owner}/${locator.repo}/pull/${number}`;
}

/**
 * The one change a GitHub pull request Watch observed. For a lifecycle
 * event, `current` means the state already held when the Watch was created
 * (`includeCurrent`). A change event is never current and names the exact
 * commits, 40 lowercase hex: `headChanged` the head the previous check saw
 * and the one this check saw; `conflict` the head both conflicting checks
 * saw. Neither says who pushed or whether one commit descends from the
 * other.
 */
export type GithubPullRequestEventRef = {
  kind: "githubPullRequestState";
  repo: string;
  number: number;
} & (
  | {
      event: GithubPullRequestLifecycleEvent;
      current: boolean;
      headSha?: never;
      previousHeadSha?: never;
    }
  | {
      event: "headChanged";
      current: false;
      headSha: string;
      previousHeadSha: string;
    }
  | {
      event: "conflict";
      current: false;
      headSha: string;
      previousHeadSha?: never;
    }
);

/**
 * The CI outcome a GitHub CI Watch can wait for: `failed` is the first
 * visible failure, even while other checks still run; `completed` is every
 * visible check finished, passed or failed; `succeeded` is every visible
 * check finished and none failed.
 */
export type GithubCiWatchEvent = "completed" | "failed" | "succeeded";

export const GITHUB_CI_WATCH_EVENTS: readonly GithubCiWatchEvent[] = [
  "failed",
  "completed",
  "succeeded",
];

/**
 * What one check saw at one commit (`docs/watches.md`): `none` no check
 * at all, `pending` still running with nothing failed, `failing` failed
 * while something still runs, `failure` all finished with a failure,
 * `success` all finished with none.
 */
export type GithubCiOutcome =
  "none" | "pending" | "failing" | "failure" | "success";

/** Whether `outcome` is one the Watch's `event` matches. */
export function githubCiEventHolds(
  event: GithubCiWatchEvent,
  outcome: GithubCiOutcome,
): boolean {
  if (event === "failed") return outcome === "failing" || outcome === "failure";
  if (event === "succeeded") return outcome === "success";
  return outcome === "failure" || outcome === "success";
}

/**
 * Which commit a CI Watch reads: an open pull request's current head,
 * re-read at every check (`number`), or exactly one commit (`sha`), never
 * both and never neither.
 */
export type GithubCiWatchTarget =
  { number: number; sha?: never } | { sha: string; number?: never };

/**
 * A GitHub.com commit's CI outcome, on an open pull request's moving head
 * or one full commit. `sha` is 40 lowercase hex.
 */
export type GithubCiWatchSource = {
  kind: "githubCi";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  event: GithubCiWatchEvent;
  start: { kind: "now" } | { kind: "includeCurrent" };
} & GithubCiWatchTarget;

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** A full commit SHA, lowercased, or undefined for anything else. */
export function githubWatchSha(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{40}$/.test(value)) return;
  return value.toLowerCase();
}

/** The commit's page on GitHub.com, only for a valid locator and full SHA. */
export function githubCommitHref(
  repo: unknown,
  sha: unknown,
): string | undefined {
  const locator = githubWatchRepo(repo);
  if (!locator || typeof sha !== "string" || !COMMIT_SHA.test(sha)) return;
  return `https://github.com/${locator.owner}/${locator.repo}/commit/${sha}`;
}

/**
 * The one CI outcome a GitHub CI Watch observed: the exact commit and what
 * it showed then, never its current state. `number` is the followed pull
 * request; `current` means it already held when the Watch was created.
 */
export interface GithubCiEventRef {
  kind: "githubCi";
  repo: string;
  number?: number;
  sha: string;
  event: GithubCiWatchEvent;
  outcome: "failing" | "failure" | "success";
  current: boolean;
}

/**
 * The review a GitHub review Watch waits for (`docs/watches.md`), by another
 * account than the connected one: `submitted` is an approval, a change
 * request or a review with a written summary (an inline-only comment is not
 * one); `approved` and `changesRequested` are that verdict, with or without
 * text.
 */
export type GithubReviewWatchEvent =
  "submitted" | "approved" | "changesRequested";

export const GITHUB_REVIEW_WATCH_EVENTS: readonly GithubReviewWatchEvent[] = [
  "submitted",
  "approved",
  "changesRequested",
];

/**
 * New reviews on one open GitHub.com pull request, by its exact base
 * repository and number. Reviews already there when the Watch starts never
 * count, so the only start is `now`.
 */
export interface GithubReviewWatchSource {
  kind: "githubPullRequestReview";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  number: number;
  event: GithubReviewWatchEvent;
  start: { kind: "now" };
}

/** What a matched review showed when a check first saw it. */
export type GithubReviewVerdict = "approved" | "changesRequested" | "commented";

/** Whether a review with `verdict` is one a Watch for `event` matches. */
export function githubReviewEventHolds(
  event: GithubReviewWatchEvent,
  verdict: GithubReviewVerdict,
): boolean {
  return event === "submitted" || event === verdict;
}

/**
 * One review a GitHub review Watch matched, as a check first saw it: its
 * numeric ID, verdict and submission time. No reviewer, text or link; the
 * link is built locally ({@link githubReviewHref}).
 */
export interface GithubReviewEventRef {
  kind: "githubPullRequestReview";
  repo: string;
  number: number;
  reviewId: number;
  verdict: GithubReviewVerdict;
  submittedAtMs: number;
}

/** The review's anchor on the pull request page, only for valid IDs. */
export function githubReviewHref(
  repo: unknown,
  number: unknown,
  reviewId: unknown,
): string | undefined {
  const pull = githubPullRequestHref(repo, number);
  if (!pull || !isGithubWatchNumber(reviewId)) return;
  return `${pull}#pullrequestreview-${reviewId}`;
}

/**
 * The largest pull request number a review discussion Watch takes: the
 * gateway's review comment route accepts at most 12 digits.
 */
export const GITHUB_THREAD_PULL_NUMBER_MAX = 999_999_999_999;

/** A pull request number a review discussion Watch can read through any route. */
export function isGithubThreadPullNumber(value: unknown): value is number {
  return isGithubWatchNumber(value) && value <= GITHUB_THREAD_PULL_NUMBER_MAX;
}

/**
 * Replies to one inline review discussion on one open GitHub.com pull
 * request: the discussion's original (top-level) comment, by its numeric
 * ID. Only direct replies by another account than the connected one, first
 * seen after the Watch starts, count, so the only start is `now`.
 */
export interface GithubReviewThreadReplyWatchSource {
  kind: "githubReviewThreadReply";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  number: number;
  /** The original inline comment's ID, never a reply's. */
  rootCommentId: number;
  start: { kind: "now" };
}

/**
 * One reply a review discussion Watch matched, as a check first saw it: its
 * numeric ID and creation time under the original comment. No author, text
 * or link; the link is built locally ({@link githubReviewCommentHref}).
 */
export interface GithubReviewThreadReplyEventRef {
  kind: "githubReviewThreadReply";
  repo: string;
  number: number;
  rootCommentId: number;
  replyId: number;
  createdAtMs: number;
}

/** An inline review comment's anchor on the pull request page, only for valid IDs. */
export function githubReviewCommentHref(
  repo: unknown,
  number: unknown,
  commentId: unknown,
): string | undefined {
  const pull = githubPullRequestHref(repo, number);
  if (!pull || !isGithubWatchNumber(commentId)) return;
  return `${pull}#discussion_r${commentId}`;
}

/** A canonical positive decimal: no sign, no leading zero, safe. */
function canonicalId(text: string): number | undefined {
  if (!/^[1-9][0-9]{0,15}$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * The discussion an original inline comment link names, or undefined. Only
 * the exact literal shape GitHub shows,
 * `https://github.com/owner/repo/pull/7#discussion_r51`, with outside
 * whitespace trimmed: no other host, scheme, port, userinfo, query, escape,
 * dot segment, path or fragment. Parsed as text, never fetched.
 */
export function parseGithubReviewCommentLink(
  value: unknown,
):
  | Pick<
      GithubReviewThreadReplyWatchSource,
      "repo" | "number" | "rootCommentId"
    >
  | undefined {
  if (typeof value !== "string") return;
  const match =
    /^https:\/\/github\.com\/([^/#?%\s]+)\/([^/#?%\s]+)\/pull\/([0-9]+)#discussion_r([0-9]+)$/.exec(
      value.trim(),
    );
  if (!match) return;
  const [, owner, name, digits, rootDigits] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const repo = `${owner}/${name}`;
  const number = canonicalId(digits);
  const rootCommentId = canonicalId(rootDigits);
  if (
    !githubWatchRepo(repo) ||
    !isGithubThreadPullNumber(number) ||
    rootCommentId === undefined
  )
    return;
  return { repo, number, rootCommentId };
}

/**
 * The largest pull request number a review discussion resolution Watch
 * takes: GitHub's GraphQL reads it as an `Int`.
 */
export const GITHUB_GRAPHQL_INT_MAX = 2_147_483_647;

/** A pull request number a resolution Watch can read: also a GraphQL `Int`. */
export function isGithubThreadResolutionPullNumber(
  value: unknown,
): value is number {
  return isGithubThreadPullNumber(value) && value <= GITHUB_GRAPHQL_INT_MAX;
}

/**
 * The resolution of one inline review discussion on one open GitHub.com
 * pull request, named by its original (top-level) comment's numeric ID. Only
 * a check seeing it resolved after a check saw it unresolved counts, by
 * anyone; a discussion already resolved at creation stays quiet, so the only
 * start is `now`.
 */
export interface GithubReviewThreadResolvedWatchSource {
  kind: "githubReviewThreadResolved";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  /** The original inline comment's ID, never a reply's. */
  rootCommentId: number;
  start: { kind: "now" };
}

/**
 * The one resolution a review discussion resolution Watch observed: the
 * discussion by its original comment. The batch's `matchedAtMs` is when a
 * check saw it resolved; nothing says who resolved it or when. The link is
 * built locally ({@link githubReviewCommentHref}).
 */
export interface GithubReviewThreadResolutionEventRef {
  kind: "githubReviewThreadResolved";
  repo: string;
  number: number;
  rootCommentId: number;
}

/**
 * Whose new general comments a pull request comment Watch counts: `all`
 * (every author, the checking account and unknown authors included),
 * `bots` (only actors GitHub classifies as a Bot) or `user` (one GitHub
 * user, named at creation and followed by account ID).
 */
export type GithubPullRequestCommentAuthors = "all" | "bots" | "user";

export const GITHUB_COMMENT_AUTHORS: readonly GithubPullRequestCommentAuthors[] =
  ["all", "bots", "user"];

/**
 * A GitHub username as a Watch takes it: 1 to 39 ASCII letters, digits,
 * hyphens or underscores, starting and ending with a letter or digit. The
 * same grammar the gateway admits for the username read
 * (`githubGraphqlDocuments.ts`, `WATCH_USER_LOGIN`).
 */
export const GITHUB_WATCH_LOGIN =
  /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/;

export function isGithubWatchLogin(value: unknown): value is string {
  return typeof value === "string" && GITHUB_WATCH_LOGIN.test(value);
}

/**
 * New general comments (the conversation's comments, not inline review
 * comments) on one open GitHub.com pull request. Only comments a check
 * sees after the Watch starts count, so the only start is `now`.
 * `authorLogin` is the username as entered, only for `user`: shown on the
 * Watch's detail and approval, never in a summary, and never looked up
 * again after creation; the Watch follows the account it named then.
 */
export type GithubPullRequestCommentWatchSource = {
  kind: "githubPullRequestComment";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  start: { kind: "now" };
} & (
  | { authors: "all" | "bots"; authorLogin?: never }
  | { authors: "user"; authorLogin: string }
);

/**
 * One new general comment a pull request comment Watch matched: its numeric
 * ID and creation time. No author, text or link; the link is built locally
 * ({@link githubIssueCommentHref}).
 */
export interface GithubPullRequestCommentEventRef {
  kind: "githubPullRequestComment";
  repo: string;
  number: number;
  commentId: number;
  createdAtMs: number;
}

/** A general comment's anchor on the pull request page, only for valid IDs. */
export function githubIssueCommentHref(
  repo: unknown,
  number: unknown,
  commentId: unknown,
): string | undefined {
  const pull = githubPullRequestHref(repo, number);
  if (!pull || !isGithubWatchNumber(commentId)) return;
  return `${pull}#issuecomment-${commentId}`;
}

/**
 * The change a GitHub issue Watch waits for: `closed` is a check seeing the
 * issue closed after the Watch saw it open, `reopened` the reverse.
 */
export type GithubIssueWatchEvent = "closed" | "reopened";

export const GITHUB_ISSUE_WATCH_EVENTS: readonly GithubIssueWatchEvent[] = [
  "closed",
  "reopened",
];

/** An issue number an issue Watch can read: a positive GraphQL `Int`. */
export function isGithubIssueWatchNumber(value: unknown): value is number {
  return isGithubWatchNumber(value) && value <= GITHUB_GRAPHQL_INT_MAX;
}

/**
 * Whether an issue Watch for `event` may start at `start`: `now` always,
 * `includeCurrent` only for `closed`, so an issue already closed when the
 * Watch is created can match at once. An open issue never matches
 * `reopened` at creation: a reopen counts only after a check saw it closed.
 */
export function githubIssueWatchStartAllowed(
  event: unknown,
  start: unknown,
): boolean {
  return (
    (event === "closed" || event === "reopened") &&
    (start === "now" || (start === "includeCurrent" && event === "closed"))
  );
}

/**
 * One issue on GitHub.com, by its exact repository and number, never a pull
 * request: a check sees only whether it is open or closed, about every five
 * minutes, so a close and reopen between two checks is never seen.
 */
export interface GithubIssueWatchSource {
  kind: "githubIssueState";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  event: GithubIssueWatchEvent;
  start: { kind: "now" } | { kind: "includeCurrent" };
}

/**
 * The one change an issue Watch observed. `current` means the issue was
 * already closed when the Watch was created with `includeCurrent`; otherwise
 * a check saw the opposite state before this one. Nothing says who changed
 * it or when; the link is built locally ({@link githubIssueHref}).
 */
export interface GithubIssueEventRef {
  kind: "githubIssueState";
  repo: string;
  number: number;
  event: GithubIssueWatchEvent;
  current: boolean;
}

/** The issue's page on GitHub.com, only for a valid locator. */
export function githubIssueHref(
  repo: unknown,
  number: unknown,
): string | undefined {
  const locator = githubWatchRepo(repo);
  if (!locator || !isGithubIssueWatchNumber(number)) return;
  return `https://github.com/${locator.owner}/${locator.repo}/issues/${number}`;
}

/**
 * New comments on one GitHub.com issue, open or closed, by an explicit author
 * filter as for a pull request comment Watch
 * ({@link GithubPullRequestCommentWatchSource}). Only comments a check sees
 * after the Watch starts count, so the only start is `now`; closing or
 * reopening the issue neither matches nor ends it. `authorLogin` is the
 * username as entered, only for `user`: shown on the Watch's detail and
 * approval, never in a summary, and never looked up again after creation.
 */
export type GithubIssueCommentWatchSource = {
  kind: "githubIssueComment";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  start: { kind: "now" };
} & (
  | { authors: "all" | "bots"; authorLogin?: never }
  | { authors: "user"; authorLogin: string }
);

/**
 * One new comment an issue comment Watch matched: its numeric ID and
 * creation time. No author, text or link; the link is built locally
 * ({@link githubIssuePageCommentHref}).
 */
export interface GithubIssueCommentEventRef {
  kind: "githubIssueComment";
  repo: string;
  number: number;
  commentId: number;
  createdAtMs: number;
}

/**
 * A comment's anchor on the issue page, only for a valid locator and ID.
 * {@link githubIssueCommentHref} is a pull request page's anchor instead.
 */
export function githubIssuePageCommentHref(
  repo: unknown,
  number: unknown,
  commentId: unknown,
): string | undefined {
  const issue = githubIssueHref(repo, number);
  if (!issue || !isGithubWatchNumber(commentId)) return;
  return `${issue}#issuecomment-${commentId}`;
}

/**
 * Whose review requests a review request Watch counts: `me` (requests
 * naming the connected account), `teams` (requests naming a team GitHub
 * shows that account as a member of) or `both`.
 */
export type GithubReviewRequestRecipient = "me" | "teams" | "both";

export const GITHUB_REVIEW_REQUEST_RECIPIENTS: readonly GithubReviewRequestRecipient[] =
  ["me", "teams", "both"];

/** The most pull requests one review request match can name. */
export const GITHUB_REVIEW_REQUEST_NUMBERS_MAX = 1_000;

/**
 * Outstanding review requests on the open pull requests, drafts included,
 * of one GitHub.com repository, for the connected account (`docs/watches.md`).
 * The only start is `includeCurrent`: requests already pending when the
 * Watch is created count at once. A request counts again only after a
 * check saw it gone. Never a pull request number, a reviewer or a team:
 * the recipient choice alone says whose requests count.
 */
export interface GithubReviewRequestWatchSource {
  kind: "githubReviewRequest";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  recipient: GithubReviewRequestRecipient;
  start: { kind: "includeCurrent" };
}

/**
 * The pull requests one observation of a review request Watch matched:
 * each with at least one request that counts and no check saw before,
 * ascending and unique, at most {@link GITHUB_REVIEW_REQUEST_NUMBERS_MAX}.
 * A Once match names one, the lowest. `current` means the creation saw it.
 * Nothing says who asked, when, or whether the request still stands; links
 * are built locally ({@link githubPullRequestHref}).
 */
export interface GithubReviewRequestEventRef {
  kind: "githubReviewRequest";
  repo: string;
  recipient: GithubReviewRequestRecipient;
  numbers: number[];
  current: boolean;
}

/** Every exclusive ref key a match may carry ({@link WatchEventRefs}). */
const WATCH_REF_KEYS = [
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

const REVIEW_REQUEST_REF_KEYS = [
  "kind",
  "repo",
  "recipient",
  "numbers",
  "current",
] as const;

/**
 * A review request match's ref exactly as a check or create writes it, or
 * undefined: only `reviewRequests` among the ref kinds, a ref with exactly
 * its own keys, a valid repository and recipient, one to 1,000 pull
 * request numbers GraphQL reads as an `Int`, strictly ascending, and a
 * `count` equal to how many there are. A fresh copy, never the input.
 * Imported chat origins and restored rows may hold anything, so nothing
 * else names or links a pull request.
 */
export function githubReviewRequestMatchRef(
  match: unknown,
): GithubReviewRequestEventRef | undefined {
  if (!match || typeof match !== "object" || Array.isArray(match)) return;
  const fields = match as Record<string, unknown>;
  if (
    WATCH_REF_KEYS.some(
      (key) => key !== "reviewRequests" && fields[key] !== undefined,
    )
  )
    return;
  const ref = fields.reviewRequests;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
  const saved = ref as Record<string, unknown>;
  const keys = Object.keys(saved);
  const { repo, recipient, numbers, current } = saved;
  if (
    keys.length !== REVIEW_REQUEST_REF_KEYS.length ||
    !REVIEW_REQUEST_REF_KEYS.every((key) => keys.includes(key)) ||
    saved.kind !== "githubReviewRequest" ||
    typeof repo !== "string" ||
    !githubWatchRepo(repo) ||
    !GITHUB_REVIEW_REQUEST_RECIPIENTS.includes(
      recipient as GithubReviewRequestRecipient,
    ) ||
    typeof current !== "boolean" ||
    !Array.isArray(numbers) ||
    numbers.length < 1 ||
    numbers.length > GITHUB_REVIEW_REQUEST_NUMBERS_MAX ||
    fields.count !== numbers.length
  )
    return;
  const checked: number[] = [];
  for (const number of numbers as unknown[]) {
    if (
      !isGithubIssueWatchNumber(number) ||
      (checked.length > 0 && checked.at(-1)! >= number)
    )
      return;
    checked.push(number);
  }
  return {
    kind: "githubReviewRequest",
    repo,
    recipient: recipient as GithubReviewRequestRecipient,
    numbers: checked,
    current,
  };
}

/** The largest run ID an Actions run Watch takes: twelve decimal digits. */
export const GITHUB_ACTIONS_RUN_ID_MAX = 999_999_999_999;

/**
 * Whether `value` is a run ID an Actions run Watch takes: a safe integer
 * from 1 to {@link GITHUB_ACTIONS_RUN_ID_MAX}, so its decimal text is
 * canonical and within the twelve digits GitHub's run path is read with.
 */
export function isGithubActionsRunId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= GITHUB_ACTIONS_RUN_ID_MAX
  );
}

/** A run attempt a check can report: a positive safe integer. */
export function isGithubActionsRunAttempt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * A completed run's conclusion as a Watch shows it: GitHub's documented
 * values by their own labels, `other` for any later value GitHub may add
 * and `unavailable` when GitHub named none. Neither of the last two means
 * success. The server maps GitHub's answer to these and nothing else.
 */
export const GITHUB_ACTIONS_RUN_CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "other",
  "unavailable",
] as const;

export type GithubActionsRunConclusion =
  (typeof GITHUB_ACTIONS_RUN_CONCLUSIONS)[number];

export function isGithubActionsRunConclusion(
  value: unknown,
): value is GithubActionsRunConclusion {
  return GITHUB_ACTIONS_RUN_CONCLUSIONS.includes(
    value as GithubActionsRunConclusion,
  );
}

/**
 * One GitHub Actions workflow run on GitHub.com (`docs/watches.md`): the
 * repository as entered and the run's numeric ID. Always Once: the Watch
 * prompts once when a check sees the run completed, whatever its
 * conclusion, already completed at setup included. No start, event,
 * attempt, job or filter: those make no different run Watch.
 */
export interface GithubActionsRunWatchSource {
  kind: "githubActionsRun";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  runId: number;
}

/** A run ID as a link or form names it: canonical decimal, no leading zero. */
function canonicalRunId(text: string): number | undefined {
  if (!/^[1-9][0-9]{0,11}$/.test(text)) return;
  const value = Number(text);
  return isGithubActionsRunId(value) ? value : undefined;
}

/**
 * The run a link names, or undefined. Only the exact literal shape GitHub
 * shows, `https://github.com/owner/repo/actions/runs/123`, as typed: no
 * whitespace, other host, scheme, port, userinfo, query, fragment, escape,
 * dot segment, extra slash, attempt or job suffix, and a canonical run ID.
 * Parsed as text, never normalized or fetched.
 */
export function parseGithubActionsRunUrl(
  value: unknown,
): Pick<GithubActionsRunWatchSource, "repo" | "runId"> | undefined {
  if (typeof value !== "string") return;
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/actions\/runs\/([0-9]+)$/.exec(
      value,
    );
  if (!match) return;
  const [, owner, name, digits] = match as unknown as [
    string,
    string,
    string,
    string,
  ];
  const repo = `${owner}/${name}`;
  const runId = canonicalRunId(digits);
  if (!githubWatchRepo(repo) || runId === undefined) return;
  return { repo, runId };
}

/**
 * The run ID a form field holds, or undefined: canonical decimal text from
 * 1 to {@link GITHUB_ACTIONS_RUN_ID_MAX}, nothing else.
 */
export function parseGithubActionsRunId(value: unknown): number | undefined {
  return typeof value === "string" ? canonicalRunId(value) : undefined;
}

/**
 * The run a create names, or undefined: exactly one of its link, or its
 * repository and numeric run ID together, never both or a part of either.
 * Keys a create doesn't name must be absent, not empty.
 */
export function githubActionsRunLocator(fields: {
  url?: unknown;
  repo?: unknown;
  runId?: unknown;
}): Pick<GithubActionsRunWatchSource, "repo" | "runId"> | undefined {
  const { url, repo, runId } = fields;
  if (url !== undefined)
    return repo === undefined && runId === undefined
      ? parseGithubActionsRunUrl(url)
      : undefined;
  if (typeof repo !== "string" || !githubWatchRepo(repo)) return;
  return isGithubActionsRunId(runId) ? { repo, runId } : undefined;
}

/** A run's own page on GitHub.com, built locally from checked scalars. */
export function githubActionsRunHref(
  repo: unknown,
  runId: unknown,
): string | undefined {
  const parsed = githubWatchRepo(repo);
  if (!parsed || !isGithubActionsRunId(runId)) return;
  return `https://github.com/${parsed.owner}/${parsed.repo}/actions/runs/${runId}`;
}

/**
 * The one completion an Actions run Watch observed: the attempt a check saw
 * completed, its conclusion and whether the Watch's creation saw it
 * (`current`). Nothing GitHub wrote: no workflow, branch, commit or actor.
 * The batch's `count` is always 1. Links are built locally
 * ({@link githubActionsRunHref}).
 */
export interface GithubActionsRunEventRef {
  kind: "githubActionsRun";
  repo: string;
  runId: number;
  attempt: number;
  conclusion: GithubActionsRunConclusion;
  current: boolean;
}

const ACTIONS_RUN_REF_KEYS = [
  "kind",
  "repo",
  "runId",
  "attempt",
  "conclusion",
  "current",
] as const;

/**
 * An Actions run match's ref exactly as a check or create writes it, or
 * undefined: only `actionsRun` among the ref kinds, a ref with exactly its
 * own keys, a valid repository, run ID, attempt and conclusion, and a
 * `count` of 1. A fresh copy, never the input. Imported chat origins and
 * restored rows may hold anything, so nothing else names or links a run.
 */
export function githubActionsRunMatchRef(
  match: unknown,
): GithubActionsRunEventRef | undefined {
  if (!match || typeof match !== "object" || Array.isArray(match)) return;
  const fields = match as Record<string, unknown>;
  if (
    WATCH_REF_KEYS.some(
      (key) => key !== "actionsRun" && fields[key] !== undefined,
    )
  )
    return;
  const ref = fields.actionsRun;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
  const saved = ref as Record<string, unknown>;
  const keys = Object.keys(saved);
  const { repo, runId, attempt, conclusion, current } = saved;
  if (
    keys.length !== ACTIONS_RUN_REF_KEYS.length ||
    !ACTIONS_RUN_REF_KEYS.every((key) => keys.includes(key)) ||
    saved.kind !== "githubActionsRun" ||
    typeof repo !== "string" ||
    !githubWatchRepo(repo) ||
    !isGithubActionsRunId(runId) ||
    !isGithubActionsRunAttempt(attempt) ||
    !isGithubActionsRunConclusion(conclusion) ||
    typeof current !== "boolean" ||
    fields.count !== 1
  )
    return;
  return {
    kind: "githubActionsRun",
    repo,
    runId,
    attempt,
    conclusion,
    current,
  };
}

/**
 * Which completions a workflow Watch counts: `failures` (a conclusion of
 * `failure`, `timed_out` or `startup_failure`) or every `completed` one,
 * cancellations, skips and conclusions this app doesn't know included.
 */
export type GithubActionsWorkflowEvent = "failures" | "completed";

export const GITHUB_ACTIONS_WORKFLOW_EVENTS: readonly GithubActionsWorkflowEvent[] =
  ["failures", "completed"];

export function isGithubActionsWorkflowEvent(
  value: unknown,
): value is GithubActionsWorkflowEvent {
  return GITHUB_ACTIONS_WORKFLOW_EVENTS.includes(
    value as GithubActionsWorkflowEvent,
  );
}

/** Whether a completion's conclusion counts for a workflow Watch's `event`. */
export function githubActionsWorkflowEventHolds(
  event: GithubActionsWorkflowEvent,
  conclusion: GithubActionsRunConclusion,
): boolean {
  return (
    event === "completed" ||
    conclusion === "failure" ||
    conclusion === "timed_out" ||
    conclusion === "startup_failure"
  );
}

/**
 * A workflow file name as a Watch names one: one ASCII segment of 1 to 91
 * letters, digits, `_`, `-` or `.` that starts with no `.`, then `.yml` or
 * `.yaml`, case-sensitive, at most 96 characters. Never a path, display
 * name or URL. The gateway holds its own copy, which it may not import.
 */
const WORKFLOW_FILE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,90}\.ya?ml$/;

/** Whether `value` is exactly a workflow file name a Watch takes. */
export function isGithubActionsWorkflowFile(value: unknown): value is string {
  return typeof value === "string" && WORKFLOW_FILE.test(value);
}

/**
 * One workflow file of one GitHub.com repository (`docs/watches.md`): the
 * repository as entered, the file name and which completions count. Once
 * prompts for the lowest-numbered matching run of the first check that
 * finds any; Continuous for every check that does. Setup observes the
 * latest runs and owes nothing for them; immutable after creation.
 */
export interface GithubActionsWorkflowWatchSource {
  kind: "githubActionsWorkflow";
  /** `owner/repo` as entered: GitHub compares it ignoring case. */
  repo: string;
  workflowFile: string;
  event: GithubActionsWorkflowEvent;
}

/** A workflow's run list on GitHub.com, built locally from checked scalars. */
export function githubActionsWorkflowHref(
  repo: unknown,
  workflowFile: unknown,
): string | undefined {
  const parsed = githubWatchRepo(repo);
  if (!parsed || !isGithubActionsWorkflowFile(workflowFile)) return;
  return `https://github.com/${parsed.owner}/${parsed.repo}/actions/workflows/${workflowFile}`;
}

/** The most completions one workflow match counts. */
export const GITHUB_ACTIONS_WORKFLOW_MATCHES_MAX = 1_000;

/** The most runs one workflow match names. */
export const GITHUB_ACTIONS_WORKFLOW_EXAMPLES_MAX = 3;

/** A run's workflow-scoped number: a positive safe integer. */
export function isGithubActionsRunNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * One completion a workflow match names: the run's workflow-scoped
 * number, its ID, the attempt a check saw completed and its conclusion.
 * Nothing GitHub wrote: no branch, commit, title or actor.
 */
export interface GithubActionsWorkflowRunRef {
  runNumber: number;
  runId: number;
  attempt: number;
  conclusion: GithubActionsRunConclusion;
}

/**
 * One check's matching completions of a workflow Watch: the batch's
 * `count` is how many (1 to 1,000; always 1 on a Once Watch), and `runs`
 * names up to three, in descending run number, not finish order. Every
 * named conclusion counts for `event`. Links are built locally
 * ({@link githubActionsRunHref}).
 */
export interface GithubActionsWorkflowEventRef {
  kind: "githubActionsWorkflow";
  repo: string;
  workflowFile: string;
  event: GithubActionsWorkflowEvent;
  runs: GithubActionsWorkflowRunRef[];
}

const ACTIONS_WORKFLOW_REF_KEYS = [
  "kind",
  "repo",
  "workflowFile",
  "event",
  "runs",
] as const;

const ACTIONS_WORKFLOW_RUN_KEYS = [
  "runNumber",
  "runId",
  "attempt",
  "conclusion",
] as const;

function exactly(
  fields: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Object.keys(fields);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/**
 * A workflow match's ref exactly as a check writes it, or undefined: only
 * `actionsWorkflow` among the ref kinds, a ref with exactly its own keys,
 * a valid repository, file and event, a `count` from 1 to 1,000 and
 * exactly `min(count, 3)` runs, each with exactly its own keys, a valid
 * number, ID, attempt and a conclusion `event` counts, in strictly
 * descending run number with distinct run IDs. A fresh copy, never the
 * input. Imported chat origins and restored rows may hold anything, so
 * nothing else names or links a run of a workflow Watch.
 */
export function githubActionsWorkflowMatchRef(
  match: unknown,
): GithubActionsWorkflowEventRef | undefined {
  if (!match || typeof match !== "object" || Array.isArray(match)) return;
  const fields = match as Record<string, unknown>;
  if (
    WATCH_REF_KEYS.some(
      (key) => key !== "actionsWorkflow" && fields[key] !== undefined,
    )
  )
    return;
  const ref = fields.actionsWorkflow;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
  const saved = ref as Record<string, unknown>;
  const { repo, workflowFile, event, runs } = saved;
  const { count } = fields;
  if (
    !exactly(saved, ACTIONS_WORKFLOW_REF_KEYS) ||
    saved.kind !== "githubActionsWorkflow" ||
    typeof repo !== "string" ||
    !githubWatchRepo(repo) ||
    !isGithubActionsWorkflowFile(workflowFile) ||
    !isGithubActionsWorkflowEvent(event) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > GITHUB_ACTIONS_WORKFLOW_MATCHES_MAX ||
    !Array.isArray(runs) ||
    runs.length !== Math.min(count, GITHUB_ACTIONS_WORKFLOW_EXAMPLES_MAX)
  )
    return;
  const checked: GithubActionsWorkflowRunRef[] = [];
  for (const value of runs as unknown[]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const run = value as Record<string, unknown>;
    const { runNumber, runId, attempt, conclusion } = run;
    if (
      !exactly(run, ACTIONS_WORKFLOW_RUN_KEYS) ||
      !isGithubActionsRunNumber(runNumber) ||
      !isGithubActionsRunId(runId) ||
      !isGithubActionsRunAttempt(attempt) ||
      !isGithubActionsRunConclusion(conclusion) ||
      !githubActionsWorkflowEventHolds(event, conclusion) ||
      checked.some(
        (seen) => seen.runNumber <= runNumber || seen.runId === runId,
      )
    )
      return;
    checked.push({ runNumber, runId, attempt, conclusion });
  }
  return {
    kind: "githubActionsWorkflow",
    repo,
    workflowFile,
    event,
    runs: checked,
  };
}

/** Slack conversation, user and timestamp IDs exactly as Watches accept them. */
export const SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]{2,30}$/;
export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
export const SLACK_TS = /^(?:0|[1-9]\d{0,15})\.\d{6}$/;

export interface SlackReplyRef {
  kind: "slackThreadReply";
  channelId: string;
  threadTs: string;
  ts: string;
  userId: string;
}

/** Links use only validated locators, including for origins read from imported logs. */
export function slackThreadHref(
  channelId: unknown,
  threadTs: unknown,
  replyTs?: unknown,
): string | undefined {
  const ts = (v: unknown): v is string =>
    typeof v === "string" && SLACK_TS.test(v);
  if (
    typeof channelId !== "string" ||
    !SLACK_CHANNEL_ID.test(channelId) ||
    !ts(threadTs)
  )
    return;
  const path = `https://app.slack.com/archives/${channelId}/p`;
  if (replyTs === undefined) return path + threadTs.replace(".", "");
  if (
    !ts(replyTs) ||
    replyTs.length < threadTs.length ||
    (replyTs.length === threadTs.length && replyTs <= threadTs)
  )
    return;
  return `${path}${replyTs.replace(".", "")}?thread_ts=${threadTs}&cid=${channelId}`;
}

/**
 * A Gmail thread reply Watch (`docs/watches.md`): one exact Gmail API thread
 * ID on the connected Google account and, optionally, one From address a
 * qualifying message must carry. The filter matches a header, it never
 * proves who sent the message.
 */
export interface GmailThreadReplyWatchSource {
  kind: "gmailThreadReply";
  threadId: string;
  /** One canonical address, lowercase ({@link gmailWatchSender}). */
  senderEmail?: string;
}

/** A Gmail API thread or message ID exactly as Watches accept it. */
export const GMAIL_THREAD_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** At most this many distinct messages a Gmail Watch sees over its life. */
export const GMAIL_WATCH_SEEN_MAX = 1_000;

export function isGmailThreadId(value: unknown): value is string {
  return typeof value === "string" && GMAIL_THREAD_ID.test(value);
}

const GMAIL_LOCAL_ATOM = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const GMAIL_DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** Outer U+0020 spaces only, one scan from each end. */
function trimOuterSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) === 0x20) end--;
  return value.slice(start, end);
}

/**
 * A typed thread ID, or undefined: any control character refuses it before
 * outer spaces are trimmed, then it must be one exact Gmail API ID. Never a
 * link, a search or a message's web address.
 */
export function gmailWatchThreadId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 256) return;
  if (/\p{Cc}/u.test(value)) return;
  const id = trimOuterSpaces(value);
  return isGmailThreadId(id) ? id : undefined;
}

/**
 * A typed sender filter as its canonical address, or undefined: one ASCII
 * dot-atom address with one `@`, at most 64 local and 254 total characters
 * and at least two DNS labels, lowercased, plus tags and dots kept. Any
 * control character refuses it before outer spaces are trimmed. The server
 * applies the same rule (`gmailWatchContract.ts`); no name, list or alias.
 */
export function gmailWatchSender(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 320) return;
  if (/\p{Cc}/u.test(value)) return;
  const address = trimOuterSpaces(value);
  if (address.length > 254) return;
  const at = address.indexOf("@");
  if (at < 1 || at !== address.lastIndexOf("@")) return;
  const local = address.slice(0, at);
  const labels = address.slice(at + 1).split(".");
  if (
    local.length > 64 ||
    !local.split(".").every((part) => GMAIL_LOCAL_ATOM.test(part)) ||
    labels.length < 2 ||
    !labels.every((label) => GMAIL_DNS_LABEL.test(label))
  )
    return;
  return address.toLowerCase();
}

/** What a Gmail match names: its thread alone, never a message. */
export interface GmailThreadReplyEventRef {
  kind: "gmailThreadReply";
  threadId: string;
}

/**
 * A Gmail match's ref exactly as a check writes it, or undefined: only
 * `gmailThread` among the ref kinds, a ref with exactly `kind` and a valid
 * `threadId`, and a whole `count` from 1 to {@link GMAIL_WATCH_SEEN_MAX}. A
 * fresh copy, never the input: imported chat origins and restored rows may
 * hold anything.
 */
export function gmailThreadMatchRef(
  match: unknown,
): GmailThreadReplyEventRef | undefined {
  if (!match || typeof match !== "object" || Array.isArray(match)) return;
  const fields = match as Record<string, unknown>;
  if (
    WATCH_REF_KEYS.some(
      (key) => key !== "gmailThread" && fields[key] !== undefined,
    )
  )
    return;
  const ref = fields.gmailThread;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
  const saved = ref as Record<string, unknown>;
  const { count } = fields;
  if (
    !exactly(saved, ["kind", "threadId"]) ||
    saved.kind !== "gmailThreadReply" ||
    !isGmailThreadId(saved.threadId) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > GMAIL_WATCH_SEEN_MAX
  )
    return;
  return { kind: "gmailThreadReply", threadId: saved.threadId };
}

export interface JiraCommentRef {
  kind: "jiraComment";
  site: string;
  issueKey: string;
  issueId: string;
  commentId: string;
  createdAtMs: number;
}

export function jiraCommentHref(ref: JiraCommentRef): string | undefined {
  // Transcript origins can come from older logs or an imported session.
  if (!ref || ref.kind !== "jiraComment") return;
  const issue = jiraIssueHref(ref.site, ref.issueKey);
  if (!issue || !/^[1-9]\d{0,31}$/.test(ref.commentId)) return;
  return `${issue}?focusedCommentId=${ref.commentId}`;
}

/** Which item of which approval card posted the comment a Watch starts after. */
export interface WatchPostedComment {
  approvalId: string;
  /** Zero-based index in the approval card's original item order. */
  itemIndex: number;
}

/**
 * A configured Jira host as a Watch names its site: the bare HTTPS host,
 * with a port when it has one. Undefined for anything else.
 */
export function jiraSiteOf(host: string | undefined): string | undefined {
  if (!host) return;
  let url: URL;
  try {
    url = new URL(host.includes("://") ? host : `https://${host}`);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(url.host)
  )
    return;
  return url.host;
}

/** One person a Watch author search found: never an email or avatar. */
export interface JiraUserOption {
  accountId: string;
  displayName: string;
  active: boolean;
}

/** `GET /api/jira/users`: whom Jira found, on which site. */
export interface JiraUserSearchResponse {
  site: string;
  users: JiraUserOption[];
}

/** The issue's Jira page, only for a plain host and an ordinary issue key. */
export function jiraIssueHref(
  site: string,
  issueKey: string,
): string | undefined {
  if (!/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(site)) return;
  if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issueKey)) return;
  return `https://${site}/browse/${issueKey}`;
}

/** The Jira branch retains the format of persisted batches and app-log origins. */
export type WatchEventRefs =
  | {
      comments: JiraCommentRef[];
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      replies: SlackReplyRef[];
      comments?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      pullRequest: GithubPullRequestEventRef;
      comments?: never;
      replies?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      ci: GithubCiEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /**
       * Oldest first by submission time, then ID: the one match of a Once
       * Watch, or a Continuous batch's newest three; `count` is all of them.
       */
      reviews: GithubReviewEventRef[];
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /**
       * Oldest first by creation time, then ID: the one match of a Once
       * Watch, or a Continuous batch's newest three; `count` is all of them.
       */
      threadReplies: GithubReviewThreadReplyEventRef[];
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /** One observed resolution; its batch's `count` is always 1. */
      threadResolution: GithubReviewThreadResolutionEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /**
       * Oldest first by creation time, then ID: the one match of a Once
       * Watch, or a Continuous batch's newest three; `count` is all of them.
       */
      prComments: GithubPullRequestCommentEventRef[];
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /** One observed close or reopen; its batch's `count` is always 1. */
      issue: GithubIssueEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /**
       * Oldest first by creation time, then ID: the one match of a Once
       * Watch, or a Continuous batch's newest three; `count` is all of them.
       */
      issueComments: GithubIssueCommentEventRef[];
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
    }
  | {
      /** Every pull request one observation matched; `count` is how many. */
      reviewRequests: GithubReviewRequestEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
      gmailThread?: never;
    }
  | {
      /** The one completion observed; its batch's `count` is always 1. */
      actionsRun: GithubActionsRunEventRef;
      actionsWorkflow?: never;
      gmailThread?: never;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
    }
  | {
      /**
       * One check's matching completions of one workflow: `count` of them,
       * up to three named ({@link GithubActionsWorkflowEventRef}).
       */
      actionsWorkflow: GithubActionsWorkflowEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      gmailThread?: never;
    }
  | {
      /**
       * One check's new qualifying messages in one Gmail thread: the thread
       * alone, with how many on the batch. Never a message ID, sender,
       * subject or text.
       */
      gmailThread: GmailThreadReplyEventRef;
      comments?: never;
      replies?: never;
      pullRequest?: never;
      ci?: never;
      reviews?: never;
      threadReplies?: never;
      threadResolution?: never;
      prComments?: never;
      issue?: never;
      issueComments?: never;
      reviewRequests?: never;
      actionsRun?: never;
      actionsWorkflow?: never;
    };

export type WatchMatchBatch = WatchEventRefs & {
  id: string;
  count: number;
  matchedAtMs: number;
};

/** A batch's latest delivery outcome. */
export interface WatchDelivery {
  state:
    | "pending"
    | "delivering"
    | "delivered"
    | "interrupted"
    | "failed"
    | "uncertain"
    | "expired";
  atMs: number;
  detail?: string;
}

/**
 * The `watches` topic item (`docs/watches.md`): what the page, the inspector
 * and the session header read. It names the issue but carries no prompt,
 * author filter or start anchor; those are the detail read.
 */
export interface WatchSummary {
  id: string;
  sessionId: string;
  name: string;
  source:
    | Pick<JiraWatchSource, "kind" | "site" | "issueKey" | "issueId">
    | Pick<SlackThreadWatchSource, "kind" | "channelId" | "threadTs">
    | Pick<GmailThreadReplyWatchSource, "kind" | "threadId">
    | Pick<GithubPullRequestWatchSource, "kind" | "repo" | "number">
    | ({ kind: "githubCi"; repo: string } & GithubCiWatchTarget)
    | Pick<GithubReviewWatchSource, "kind" | "repo" | "number">
    | Pick<
        GithubReviewThreadReplyWatchSource,
        "kind" | "repo" | "number" | "rootCommentId"
      >
    | Pick<
        GithubReviewThreadResolvedWatchSource,
        "kind" | "repo" | "number" | "rootCommentId"
      >
    | Pick<GithubPullRequestCommentWatchSource, "kind" | "repo" | "number">
    | Pick<GithubIssueWatchSource, "kind" | "repo" | "number">
    | Pick<GithubIssueCommentWatchSource, "kind" | "repo" | "number">
    | Pick<GithubReviewRequestWatchSource, "kind" | "repo">
    | GithubActionsRunWatchSource
    | GithubActionsWorkflowWatchSource;
  frequency: "once" | "continuous";
  state: "active" | "paused" | "completed" | "expired";
  expiresAtMs?: number;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: WatchMatchBatch;
  delivery?: WatchDelivery;
  /**
   * A GitHub Watch whose pull request merged without being its event: it
   * completed without prompting, since nothing can change after a merge.
   * A CI Watch following a pull request, and a head change or conflict
   * Watch, also ends without its event at the check that saw it merged or
   * closed. A review, review discussion or discussion resolution Watch ends
   * this way when its final check after the merge or close found no match.
   */
  endedBy?: "pullRequestMerged" | "pullRequestClosed";
}

/** One match batch and the outcome it reached, newest first in a detail. */
export type WatchHistoryEntry = WatchMatchBatch & { delivery?: WatchDelivery };

/** One Watch's on-demand detail: its full definition and bounded history. */
export interface WatchDetail {
  id: string;
  /**
   * The definition edit this reflects; an update must name it. The settings
   * below are all as of this version, so an edit form builds on this read
   * alone, never on a summary that may be older or newer.
   */
  version: number;
  name: string;
  frequency: WatchSummary["frequency"];
  expiresAtMs?: number;
  source: WatchSource;
  prompt: string;
  history: WatchHistoryEntry[];
}

/** The fields an update may change. `null` clears the expiry. */
export interface WatchEdit {
  name?: string;
  prompt?: string;
  frequency?: WatchSummary["frequency"];
  expiresAtMs?: number | null;
}

/** What every create sets, whichever source it watches. */
interface WatchCreateSettings {
  kind: "create";
  sessionId: string;
  name: string;
  frequency: WatchSummary["frequency"];
  expiresAtMs?: number;
  prompt: string;
}

/** A Jira comment Watch. It names no `source`, unlike every other kind. */
export interface JiraWatchCreate extends WatchCreateSettings {
  source?: never;
  issueKey: string;
  authorAccountId?: string;
  afterCommentId?: string;
  /**
   * The Jira site the form's issue, author and starting point were chosen
   * on; the server refuses the create when Jira is now another site.
   */
  site?: string;
  /**
   * Start after a comment this session's Jira approval card confirmed
   * posting (`docs/watches.md`). The server reads the card itself and
   * binds its session, site, issue and comment; the issue key and
   * `afterCommentId` above must name the same.
   */
  postedComment?: WatchPostedComment;
}

/**
 * A Slack thread reply Watch on the connected personal account: exact IDs
 * only, never a link, a name or the connected account itself.
 */
export interface SlackWatchCreate extends WatchCreateSettings {
  source: "slackThreadReply";
  /** A channel, private channel or DM ID: `C…`, `G…` or `D…`. */
  channelId: string;
  /** The root message's `ts`, with Slack's six fractional digits. */
  threadTs: string;
  /** An exact Slack user ID: `U…` or `W…`. */
  actorUserId?: string;
  /** `afterRoot` includes replies already in the thread. */
  start: SlackThreadWatchSource["start"]["kind"];
}

/**
 * A GitHub.com pull request lifecycle Watch on the GitHub integration's own
 * route for the repository. The server proves the account and the pull
 * request; nothing here names either.
 */
export interface GithubPullRequestWatchCreate extends WatchCreateSettings {
  source: "githubPullRequestState";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  number: number;
  event: GithubPullRequestWatchEvent;
  /**
   * `includeCurrent` lets an already merged or closed pull request match
   * now; only `merged` and `closed` take it.
   */
  start: GithubPullRequestWatchSource["start"]["kind"];
}

/**
 * A GitHub.com CI outcome Watch on the GitHub integration's own route for
 * the repository: `number` follows an open pull request's head, `sha` pins
 * one full commit. The server proves the account, repository and target.
 */
export type GithubCiWatchCreate = WatchCreateSettings & {
  source: "githubCi";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  event: GithubCiWatchEvent;
  /** `includeCurrent` lets an outcome already showing match now. */
  start: GithubCiWatchSource["start"]["kind"];
} & GithubCiWatchTarget;

/**
 * A GitHub.com pull request review Watch on the GitHub integration's own
 * route for the repository. The pull request must be open; reviews already
 * on it never match. The server proves the account and the pull request.
 */
export interface GithubReviewWatchCreate extends WatchCreateSettings {
  source: "githubPullRequestReview";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  number: number;
  event: GithubReviewWatchEvent;
  start: GithubReviewWatchSource["start"]["kind"];
}

/**
 * Replies to one GitHub.com inline review discussion, named by its original
 * comment, on the GitHub integration's own route for the repository. The
 * pull request must be open and the comment must be a top-level one on it;
 * replies already there never match. The server proves the account, the
 * pull request and the comment.
 */
export interface GithubReviewThreadReplyWatchCreate extends WatchCreateSettings {
  source: "githubReviewThreadReply";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** At most 12 digits ({@link GITHUB_THREAD_PULL_NUMBER_MAX}). */
  number: number;
  rootCommentId: number;
  start: GithubReviewThreadReplyWatchSource["start"]["kind"];
}

/**
 * The resolution of one GitHub.com inline review discussion, named by its
 * original comment, on the GitHub integration's own route for the
 * repository. The pull request must be open and the comment must open a
 * discussion on it. The server proves the account, the pull request and the
 * discussion, and reads its state as the baseline.
 */
export interface GithubReviewThreadResolvedWatchCreate extends WatchCreateSettings {
  source: "githubReviewThreadResolved";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  rootCommentId: number;
  start: GithubReviewThreadResolvedWatchSource["start"]["kind"];
}

/**
 * New general comments on one GitHub.com pull request, on the GitHub
 * integration's own route for the repository, by an explicit author filter.
 * The pull request must be open; comments already on it never match. For
 * `user`, `authorLogin` is a bare username (no `@`, link or space): the
 * server resolves it once, before approval and again at execution, to an
 * account ID that must not be the checking account's.
 */
export type GithubPullRequestCommentWatchCreate = WatchCreateSettings & {
  source: "githubPullRequestComment";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  start: GithubPullRequestCommentWatchSource["start"]["kind"];
} & (
    | { authors: "all" | "bots"; authorLogin?: never }
    | { authors: "user"; authorLogin: string }
  );

/**
 * A GitHub.com issue close or reopen Watch on the GitHub integration's own
 * route for the repository. The server proves the account and that the
 * number names an issue, never a pull request, and reads its state as the
 * baseline when the Watch is created, never at a proposal.
 */
export interface GithubIssueWatchCreate extends WatchCreateSettings {
  source: "githubIssueState";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  event: GithubIssueWatchEvent;
  /**
   * `includeCurrent` lets an issue already closed match at once; only
   * `closed` takes it ({@link githubIssueWatchStartAllowed}).
   */
  start: GithubIssueWatchSource["start"]["kind"];
}

/**
 * New comments on one GitHub.com issue, open or closed, on the GitHub
 * integration's own route for the repository, by an explicit author filter
 * as for {@link GithubPullRequestCommentWatchCreate}: comments already on it
 * never match. The server proves the account and that the number names an
 * issue, never a pull request, and for `user` resolves the bare username
 * once before approval and again at execution, to an account ID that must
 * not be the checking account's. The comment baseline is read only when
 * the Watch is created, never at a proposal.
 */
export type GithubIssueCommentWatchCreate = WatchCreateSettings & {
  source: "githubIssueComment";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** At most {@link GITHUB_GRAPHQL_INT_MAX}. */
  number: number;
  start: GithubIssueCommentWatchSource["start"]["kind"];
} & (
    | { authors: "all" | "bots"; authorLogin?: never }
    | { authors: "user"; authorLogin: string }
  );

/**
 * A review request Watch: one repository on GitHub.com and whose requests
 * count. Its one start, `includeCurrent`, lets requests already pending at
 * creation match at once; there is no other.
 */
export type GithubReviewRequestWatchCreate = WatchCreateSettings & {
  source: "githubReviewRequest";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  recipient: GithubReviewRequestRecipient;
  start: GithubReviewRequestWatchSource["start"]["kind"];
};

/**
 * An Actions run Watch: one run on GitHub.com, named by exactly one of its
 * link (`url`, {@link parseGithubActionsRunUrl}) or its repository and run
 * ID. Always `once`: it prompts once when a check sees the run completed,
 * whatever its conclusion, already completed at setup included.
 */
export type GithubActionsRunWatchCreate = Omit<
  WatchCreateSettings,
  "frequency"
> & {
  source: "githubActionsRun";
  frequency: "once";
} & (
    | { url: string; repo?: never; runId?: never }
    | {
        /** Exactly `owner/repo`: no link, host or path. */
        repo: string;
        runId: number;
        url?: never;
      }
  );

/**
 * A workflow Watch: one workflow file of one GitHub.com repository and
 * which completions count, `once` or `continuous` like most Watches. No
 * start, run, branch, event filter or pin: setup observes the latest runs
 * and owes nothing for them.
 */
export type GithubActionsWorkflowWatchCreate = WatchCreateSettings & {
  source: "githubActionsWorkflow";
  /** Exactly `owner/repo`: no link, host or path. */
  repo: string;
  /** The file name alone ({@link isGithubActionsWorkflowFile}). */
  workflowFile: string;
  event: GithubActionsWorkflowEvent;
};

/**
 * A Gmail thread reply Watch on the connected Google account: one exact
 * Gmail API thread ID and an optional single From address. Never a link,
 * search, label or the account itself.
 */
export interface GmailThreadReplyWatchCreate extends WatchCreateSettings {
  source: "gmailThreadReply";
  threadId: string;
  /** Omitted for any sender; present, it must be one address. */
  senderEmail?: string;
}

export type WatchCreate =
  | JiraWatchCreate
  | SlackWatchCreate
  | GmailThreadReplyWatchCreate
  | GithubPullRequestWatchCreate
  | GithubCiWatchCreate
  | GithubReviewWatchCreate
  | GithubReviewThreadReplyWatchCreate
  | GithubReviewThreadResolvedWatchCreate
  | GithubPullRequestCommentWatchCreate
  | GithubIssueWatchCreate
  | GithubIssueCommentWatchCreate
  | GithubReviewRequestWatchCreate
  | GithubActionsRunWatchCreate
  | GithubActionsWorkflowWatchCreate;

/**
 * **Watch the resulting build** after a confirmed managed GitHub merge
 * (`docs/watches.md`): a first-failure CI Watch on the commit the merge
 * landed, including a failure already showing. Only the user's own
 * connection sends it, never an agent or an approval. The server reads the
 * session's merge card itself and asks GitHub which commit landed; `repo`
 * and `number` are what the form showed, checked against the card and never
 * used as the target.
 */
export interface GithubMergedBuildWatchCreate extends WatchCreateSettings {
  source: "githubMergedBuild";
  approvalId: string;
  repo: string;
  number: number;
}

export type WatchCommand =
  | WatchCreate
  | GithubMergedBuildWatchCreate
  | { kind: "update"; id: string; version: number; edit: WatchEdit }
  | { kind: "setPaused"; id: string; paused: boolean }
  | { kind: "delete"; id: string };

/** The approval card fields a merged-build Watch reads, untrusted. */
interface MergedBuildCard {
  id?: unknown;
  sessionId?: unknown;
  kind?: unknown;
  status?: unknown;
  decision?: unknown;
  body?: unknown;
}

/**
 * The pull request a confirmed managed GitHub merge card names, as recorded
 * when the merge was approved: the reviewed head (lowercase) and the default
 * branch it merged into.
 */
export interface MergedBuildWatchTarget {
  approvalId: string;
  sessionId: string;
  repo: string;
  number: number;
  headSha: string;
  baseBranch: string;
}

/**
 * The merge a card offers **Watch the resulting build** for, or undefined:
 * only an approved, executed managed GitHub default-branch merge whose
 * executor confirmed the merge landed (`resultMerged`), with a valid
 * repository, number, full head SHA and a usable base equal to the default
 * branch. A pending merge, a failed or rejected card, another provider and a
 * damaged card offer nothing. The web button and the server's create read
 * the same rule; neither trusts the card's text, link or result summary.
 */
export function mergedBuildWatchTarget(
  card: MergedBuildCard | null | undefined,
): MergedBuildWatchTarget | undefined {
  if (!card || typeof card !== "object") return;
  const { id, sessionId, kind, status, decision, body } = card;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    id.length > 200 ||
    typeof sessionId !== "string" ||
    !sessionId ||
    sessionId.length > 200 ||
    kind !== "managedPullRequestMerge" ||
    status !== "executed" ||
    decision !== "approved" ||
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  )
    return;
  const merge = body as Record<string, unknown>;
  const { repo, number, baseBranch } = merge;
  const headSha = githubWatchSha(merge.headSha);
  if (
    merge.kind !== "managedPullRequestMerge" ||
    merge.provider !== "github" ||
    merge.resultMerged !== true ||
    typeof repo !== "string" ||
    !githubWatchRepo(repo) ||
    !isGithubWatchNumber(number) ||
    !headSha ||
    // An all-zero head is a placeholder GitHub never answers with.
    /^0{40}$/.test(headSha) ||
    !usableBranchName(baseBranch) ||
    merge.defaultBranch !== baseBranch
  )
    return;
  return { approvalId: id, sessionId, repo, number, headSha, baseBranch };
}

/** A branch name as GitHub's `base.ref` writes it: bounded, no edge space or control. */
function usableBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    value.trim() === value &&
    ![...value].some((char) => char < " " || char === "\u007f")
  );
}

/** Whether a Watch can still check or deliver; ended ones can only be removed. */
export function watchEnded(watch: Pick<WatchSummary, "state">): boolean {
  return watch.state === "completed" || watch.state === "expired";
}

/** A match waits for, or is in, delivery under the current prompt. */
export function watchHasPendingMatch(
  watch: Pick<WatchSummary, "delivery">,
): boolean {
  return (
    watch.delivery?.state === "pending" ||
    watch.delivery?.state === "delivering"
  );
}
