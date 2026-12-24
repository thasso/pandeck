/**
 * The account authority and lifecycle reads of a GitHub pull-request Watch.
 *
 * A check uses the enabled GitHub integration's existing per-repository route
 * (`githubConfigForRepo`): this server's Settings PAT, the gateway's App user
 * config for a repository the gateway covers, or the gateway's PAT-request
 * config for any other. The last is a REQUEST LANE, not an attestation of the
 * credential the edge then used: with no PAT stored, or its switch off, the
 * edge answers it with the user's connection (`docs/github.md`). No route is
 * ever tried after another fails.
 *
 * Before any pull-request read the route's account is proven with a fresh
 * `GET /user` (numeric ID and login), once per route per batch. Every later
 * answer must come from that route under that login. A check is current only
 * while GitHub stays enabled, the repository resolves to the same route (the
 * same gateway transport and lane, or the same local token, compared in
 * memory only) and no answer showed another account. Nothing here stores,
 * logs or returns a token or a principal; errors are fixed texts.
 *
 * A commit's CI (`commitChecks`) is read the same way, guarded at each send
 * and checked against the proven login on each answer. Within one batch, the
 * check-runs and status pair for one route, account, repository (ignoring
 * case) and full SHA is sent at most once and shared by every caller, its
 * failure included; each caller then checks its own currency and repository
 * ID. Nothing is shared across batches or with the ordinary observation reads
 * (`githubCheckObservations.ts`).
 *
 * A pull request's reviews (`reviews`) and inline review comments
 * (`reviewComments`) are read only for a pull request this batch proved on
 * the same route and account in the same repository, page by page, each page
 * guarded at its send and checked against the proven login on its answer.
 * Nothing is shared or kept: each call reads the list again. A gateway too
 * old to forward the review comment route fails as `unsupported`, never as an
 * empty list or through another route.
 *
 * A review discussion's thread (`reviewThreadOf`, creation only) and its
 * resolution (`reviewThreadResolved`) are GraphQL reads under the same
 * rules, for a pull request this batch proved the same way: guarded at each
 * send with the route's GraphQL budget, never its REST one, and throttled
 * by GitHub's GraphQL rate answers, HTTP 200 ones included. So are a pull
 * request's general comments (`pullRequestComments`) and the account a
 * username names (`userAccountId`); a gateway too old to forward the
 * username read fails it as `unsupported`, never through a broader read.
 *
 * An issue's state (`issue`) is one GraphQL read under the same rules,
 * needing no pull request: guarded at its send with the GraphQL budget,
 * checked against the proven login, answered only by a literal issue of
 * exactly that number in exactly that repository, and, with a pin, only by
 * that same issue node. A number naming a pull request is refused as such;
 * no pull request is read for it and nothing is shared or kept.
 *
 * An issue's comments (`issueComments`) are read the same way by the
 * validated number and the exact pinned issue node, every page proving that
 * issue again: no pull request, no separate issue read. The first page's
 * proven state may be handed to the caller once, after that page's whole
 * envelope, its account, the batch's currency and the pin are proven,
 * without waiting for later pages and kept whatever they bring. An issue
 * this batch proved (`issue`) is also what authorizes a username read
 * (`userAccountId`) for an issue Watch's creation, as a proven pull request
 * does for a pull request Watch.
 *
 * A repository's open pull requests and their outstanding review requests
 * (`reviewRequests`) are GraphQL reads under the same rules, needing no
 * pull request proof: at most ten pages, each guarded at its send with the
 * GraphQL budget and the caller's demand, each answer checked against the
 * proven login and proving the repository (and its pinned node, with a pin)
 * before the next page leaves. Only a whole scan counts. A preview proves
 * the repository's node alone (`reviewRequestRepository`), listing nothing.
 * The viewer's team membership (`teamMembership`) is one REST core read,
 * shared within the batch by every check on the same proof (route and
 * account) that still needs it, never across batches or proofs; a waiter
 * that no longer needs it or is no longer current neither keeps it going
 * nor ends it for a waiter that does. A review request check that needs no
 * teams never reads it.
 *
 * A GitHub Actions workflow run (`actionsRun`) is one REST core read under
 * the same rules, needing no pull request: guarded at each send with the
 * core budget and the caller's demand, checked against the proven login,
 * answered only by that run in that repository and, with pins, only by that
 * exact run and repository node. Nothing is shared or kept; grouping
 * consumers of one run is the caller's.
 *
 * A GitHub Actions workflow and its runs (`actionsWorkflow`) are REST core
 * reads under the same rules: the workflow by its file name, then its run
 * pages by the proven numeric workflow ID, one at a time and only while the
 * caller asks for the next, each guarded at its send (and busy retry) with
 * the core budget and the caller's demand for that page, checked against
 * the proven login and proven whole before the next leaves. Without pins
 * the repository's IDs are read first (`repo.get`); with pins every run
 * must name them, and an empty first page is proven by that repository read
 * instead. The workflow must stay the pinned one. Each proven prefix is
 * handed to the caller as it grows, so a deeper page's failure never takes
 * back a shorter one. A gateway too old for the workflow routes fails as
 * `unsupported`. Nothing is shared or kept between calls; grouping
 * consumers of one workflow, and judging prefixes, is the caller's.
 */
import {
  GITHUB_API_BASE,
  GithubAccountUnproven,
  GithubHttpError,
  GithubPrincipalChanged,
  GithubResponseTooLarge,
  githubAnswerIsFrom,
  githubGraphqlRateLimit,
  githubRateLimit,
  readAuthenticatedAccount,
  type GithubApiConfig,
} from "../githubClient.ts";
import {
  githubActionsRun,
  githubActionsWorkflow,
  githubActionsWorkflowRunsPage,
  githubCommitCiEvidence,
  githubIssueComments,
  githubIssueState,
  githubPullRequestComments,
  githubPullRequestLifecycle,
  githubPullRequestReviewComments,
  githubPullRequestReviews,
  githubReviewThreadOfOriginal,
  githubReviewRequestRepository,
  githubReviewRequests,
  githubReviewThreadResolved,
  githubTeamMembership,
  githubUserAccountId,
  githubWorkflowRepository,
} from "../gitHosting.ts";
import {
  GithubActionsRunRefusal,
  isGithubActionsRunId,
  isGithubActionsRunPins,
  isSameGithubActionsRun,
  type GithubActionsRunEvidence,
  type GithubActionsRunPins,
} from "../githubActionsRunEvidence.ts";
import {
  GithubWorkflowRefusal,
  GITHUB_WORKFLOW_MAX_PAGES,
  extendGithubWorkflowRunPrefix,
  isGithubWorkflowFile,
  isGithubWorkflowPins,
  type GithubWorkflowPins,
  type GithubWorkflowRunPrefix,
} from "../githubActionsWorkflowEvidence.ts";
import { GithubCiRefusal, type GithubCiEvidence } from "../githubCiEvidence.ts";
import {
  GithubIssueRefusal,
  type GithubIssueObservation,
} from "../githubIssueEvidence.ts";
import {
  GithubIssueCommentRefusal,
  type GithubIssueComment,
} from "../githubIssueCommentEvidence.ts";
import {
  GithubReviewRefusal,
  type GithubReview,
} from "../githubReviewEvidence.ts";
import {
  GithubReviewRequestRefusal,
  GithubTeamMembershipRefusal,
  type GithubReviewRequestScan,
  type GithubTeamMembership,
} from "../githubReviewRequestEvidence.ts";
import {
  GithubReviewCommentRefusal,
  type GithubReviewComment,
} from "../githubReviewCommentEvidence.ts";
import {
  GithubThreadRefusal,
  isGithubGraphqlNumber,
  isGithubThreadId,
} from "../githubThreadResolutionEvidence.ts";
import {
  GithubCommentRefusal,
  type GithubPullRequestComment,
} from "../githubPullRequestCommentEvidence.ts";
import { WATCH_USER_LOGIN } from "../githubGraphqlDocuments.ts";
import {
  GithubLifecycleRefusal,
  type GithubPullRequestLifecycle,
} from "../githubPullRequestLifecycle.ts";
import { githubConfigForRepo, isGithubEnabled } from "../githubSettings.ts";
import { requestSignal } from "../hostingRequests.ts";
import { isGithubGatewayNotAllowed } from "../remoteGithub.ts";

/** How long one identity read may take, its gateway queue wait included. */
const IDENTITY_READ_MS = 15_000;
const COMMIT_SHA = /^[0-9a-fA-F]{40}$/;

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** The route a check took: the requested lane, not the credential kind. */
type WatchGithubRoute = "local-pat" | "gateway-app" | "gateway-pat";

/** The proven account of a route. `login` is lowercase. */
export interface WatchGithubBinding {
  route: WatchGithubRoute;
  accountId: number;
  login: string;
}

/** A login as a `/user` proof writes it: GitHub's login grammar, lowercased. */
const PROVEN_LOGIN = /^[a-z0-9-]{1,39}$/;

/**
 * A restored binding in the shape a proof writes: a known route, a positive
 * numeric account ID and a proven lowercase login, nothing else. Identity
 * still compares only the route and account ID, so a renamed login passes.
 */
export function isWatchGithubBinding(
  value: unknown,
): value is WatchGithubBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { route, accountId, login, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    (route === "local-pat" ||
      route === "gateway-app" ||
      route === "gateway-pat") &&
    typeof accountId === "number" &&
    Number.isSafeInteger(accountId) &&
    accountId > 0 &&
    typeof login === "string" &&
    PROVEN_LOGIN.test(login)
  );
}

const MESSAGES = {
  invalid: "The GitHub pull request locator isn't valid.",
  disabled: "Enable GitHub in Settings to use this Watch.",
  unavailable:
    "No GitHub connection serves this repository. Add a token in Settings → GitHub, or connect GitHub on the gateway page.",
  changed:
    "The GitHub connection for this repository changed during the check.",
  account:
    "GitHub answered as another account than the one this Watch uses. Restore that account's connection, or create a new Watch.",
  identity: "GitHub didn't identify the connected account.",
  evidence:
    "GitHub returned an incomplete or inconsistent answer for this pull request.",
  conflictEvidence:
    "GitHub's answer didn't show whether this pull request has a merge conflict.",
  progress: "This Watch's saved progress can't be read. Create a new Watch.",
  notFound:
    "GitHub couldn't find the pull request, or it isn't visible to the connected account.",
  denied:
    "GitHub denied access. Check the connection and repository permissions.",
  invalidCommit: "The commit must be a full 40-character SHA.",
  ciEvidence:
    "GitHub returned an incomplete or inconsistent CI answer for this commit.",
  commitNotFound:
    "GitHub couldn't find the commit, or it isn't visible to the connected account.",
  repository:
    "This repository isn't the one the Watch was created for. Create a new Watch.",
  reviewLimit:
    "This pull request has more reviews than a Watch can check (at most 999).",
  commentLimit:
    "This pull request has more review comments than a Watch can check (at most 999).",
  replyLimit:
    "This discussion has more replies than a Watch can track (at most 999).",
  threadEvidence:
    "GitHub no longer shows this discussion the way the Watch saw it: its original comment or a reply moved. Create a new Watch.",
  threadListEvidence:
    "GitHub returned an incomplete or inconsistent list of this pull request's review discussions.",
  threadLimit:
    "This pull request has more review discussions than a Watch can search (at most 1,000).",
  threadOriginal:
    "This comment doesn't open a review discussion on this pull request. Copy the link of the discussion's first comment, not of a reply.",
  threadStateEvidence:
    "GitHub returned an incomplete or inconsistent answer for this review discussion.",
  threadUnavailable:
    "GitHub doesn't show this review discussion. It may have been deleted, or the connected account can't see it.",
  prCommentEvidence:
    "GitHub returned an incomplete or inconsistent list of this pull request's comments.",
  prCommentLimit:
    "This pull request has more comments than a Watch can check (at most 1,000).",
  prCommentTracked:
    "This pull request has had more comments than a Watch can track (at most 1,000). Create a new Watch.",
  invalidUser:
    "The GitHub username isn't valid: use 1 to 39 letters, digits, hyphens or underscores.",
  userEvidence:
    "GitHub returned an incomplete or inconsistent answer for this username.",
  userNotFound:
    "GitHub has no user with this username, or the connected account can't see it.",
  userSelf:
    "This username is the GitHub account the Watch checks with. Name another user, or watch all comments.",
  invalidIssue: "The GitHub issue number isn't valid.",
  issueEvidence:
    "GitHub didn't show this issue's state. Check the repository and number, and that the connected account can see the issue.",
  issuePullRequest:
    "This number is a pull request, not an issue. Watch it as a pull request instead.",
  issueReplaced:
    "This issue number no longer names the issue the Watch was created for. Create a new Watch.",
  issueCommentEvidence:
    "GitHub returned an incomplete or inconsistent list of this issue's comments.",
  issueCommentLimit:
    "This issue has more comments than a Watch can check (at most 1,000).",
  issueCommentTracked:
    "This issue has had more comments than a Watch can track (at most 1,000). Create a new Watch.",
  repositoryEvidence:
    "GitHub didn't show this repository. Check the owner and name, and that the connected account can see it.",
  reviewRequestEvidence:
    "GitHub returned an incomplete or inconsistent list of this repository's open pull requests and review requests.",
  reviewRequestPullLimit:
    "This repository has more open pull requests than a Watch can check (at most 1,000).",
  reviewRequestLimit:
    "A pull request in this repository has more review requests than a Watch can check (at most 100).",
  reviewRequestTracked:
    "More review requests in this repository count for this Watch than it can track (at most 1,000).",
  teamDetail:
    "GitHub didn't show which teams this repository's review requests are for. Choose Me to watch only requests for you.",
  teamEvidence:
    "GitHub didn't return a usable list of your teams. Choose Me to watch only requests for you.",
  teamLimit:
    "Your account belongs to more teams than a Watch can check (at most 99). Choose Me to watch only requests for you.",
  teamDenied:
    "GitHub didn't let the connected account list its teams. Choose Me to watch only requests for you.",
  invalidRun: "The GitHub Actions run locator isn't valid.",
  runEvidence:
    "GitHub returned an incomplete or inconsistent answer for this workflow run.",
  runNotFound:
    "GitHub couldn't find the workflow run, or it isn't visible to the connected account.",
  runReplaced:
    "This run ID no longer names the workflow run the Watch was created for. Create a new Watch.",
  invalidWorkflow:
    "The GitHub workflow file isn't valid. Use its file name in .github/workflows, such as deploy.yml.",
  workflowEvidence:
    "GitHub returned an incomplete or inconsistent answer for this workflow or its runs.",
  workflowNotFound:
    "GitHub couldn't find this workflow file in the repository, or it isn't visible to the connected account.",
  workflowReplaced:
    "This workflow file no longer names the workflow the Watch was created for. Create a new Watch.",
  workflowGap:
    "GitHub's run list no longer connects to where this Watch left off: a run it last saw or was following is missing. The Watch kept its place. If this persists, create a new Watch.",
  workflowLimit:
    "This workflow had more runs since the last check than a Watch can catch up on (at most 1,000). The Watch kept its place. If this persists, create a new Watch.",
  unsupported:
    "The gateway doesn't support this check yet. Update the gateway, then try again.",
  throttled: "GitHub rate limited the check. It will retry later.",
  failed: "Couldn't read GitHub. Check the connection and try again.",
  aborted: "The GitHub check was cancelled.",
} as const;

export type WatchGithubErrorKind = keyof typeof MESSAGES;

const FIXED_TEXTS: ReadonlySet<string> = new Set(Object.values(MESSAGES));

/**
 * Whether `text` is exactly the fixed text of a {@link WatchGithubError}:
 * server-owned, naming no account, pull request or provider answer, so it
 * may be shown and recorded whatever a Watch's private facts are.
 */
export function isWatchGithubText(text: unknown): text is string {
  return typeof text === "string" && FIXED_TEXTS.has(text);
}

/**
 * A check that failed, by kind, with a fixed text. `throttled` carries
 * `retryAt` (epoch ms), the latest of the exhausted window's reset and a
 * valid local `Retry-After`, when GitHub named either; otherwise the caller
 * picks its own backoff.
 */
export class WatchGithubError extends Error {
  readonly kind: WatchGithubErrorKind;
  readonly retryAt: number | undefined;
  constructor(kind: WatchGithubErrorKind, retryAt?: number) {
    super(MESSAGES[kind]);
    this.name = "WatchGithubError";
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

/**
 * A route's budget as of its latest answer: REST core (`githubRateLimit`) or
 * GraphQL (`githubGraphqlRateLimit`), never one for the other.
 */
type WatchGithubBudget = { remaining: number; resetAt: number } | null;

/** Which of a route's budgets a request draws from. */
type WatchGithubResource = "core" | "graphql";

export interface WatchGithubOptions {
  /** Cancels every read of the batch; an abort fails as `aborted`. */
  signal?: AbortSignal;
  /**
   * Runs synchronously right before each request actually leaves (after a
   * gateway queue wait, before every busy retry), identity reads included,
   * with the route's known budget for the request's `resource`. A throw
   * leaves that request unsent and reaches the caller unchanged: the place
   * for cooldown and reserve checks. It is not rerun on an answer already in
   * flight.
   */
  beforeDispatch?: (
    budget: WatchGithubBudget,
    resource: WatchGithubResource,
  ) => void;
}

/** One repository's proven route, for one batch of checks. */
interface WatchGithub {
  readonly binding: WatchGithubBinding;
  /** Synchronous: still enabled, same route, no other account seen. */
  isCurrent(): boolean;
  /** Throws `changed` (or `account`) unless {@link isCurrent}. */
  assertCurrent(): void;
  budget(): WatchGithubBudget;
  /**
   * The pull request's proven lifecycle state; with `nodeId`, only when
   * GitHub's answer is that same pull request.
   */
  pullRequest(
    number: number,
    nodeId?: string,
    options?: WatchGithubReadOptions,
  ): Promise<GithubPullRequestLifecycle>;
  /**
   * The proven CI outcome at `sha` (40 hex, any case) in this repository,
   * read once per batch for this route, account, repository and commit and
   * shared, a failure included. With `repositoryId`, only when the answer's
   * repository is that one (`repository` otherwise). Current when it
   * resolves; assert again synchronously before any effect.
   */
  commitChecks(sha: string, repositoryId?: number): Promise<GithubCiEvidence>;
  /**
   * The complete review list of `pull`, a lifecycle this batch's
   * {@link pullRequest} returned on the same route and account for this
   * repository (`invalid` otherwise, before any send). `byOther` compares
   * numeric account IDs with this binding's. Read anew on every call, one
   * page at a time (`githubPullRequestReviews`), nothing shared or kept.
   * Current when it resolves; assert again synchronously before any effect.
   */
  reviews(
    pull: GithubPullRequestLifecycle,
    options?: WatchGithubReviewOptions,
  ): Promise<GithubReview[]>;
  /**
   * The complete inline review comment list of `pull`, under the same rules
   * and options as {@link reviews} (`githubPullRequestReviewComments`): only
   * a lifecycle this batch proved here, `byOther` by numeric account ID,
   * read anew on every call, nothing shared or kept. An edge too old for the
   * route fails as `unsupported`.
   */
  reviewComments(
    pull: GithubPullRequestLifecycle,
    options?: WatchGithubReviewOptions,
  ): Promise<GithubReviewComment[]>;
  /**
   * For a Watch's creation only: the private node ID of the review thread
   * whose first comment is `rootCommentId` (a positive safe integer) on
   * `pull`, a lifecycle this batch's {@link pullRequest} returned on the same
   * route and account for this repository, its number a GraphQL `Int`
   * (`invalid` otherwise, before any send). Reads every review thread of the
   * pull request, at most 1,000 in ten pages, by the proven number and node
   * ID (`githubReviewThreadOfOriginal`), each page guarded at its send. A
   * reply or an unlisted comment fails as `threadOriginal`, a longer list as
   * `threadLimit`, contradictory pages as `threadListEvidence`. Never shown;
   * current when it resolves, assert again synchronously before any effect.
   */
  reviewThreadOf(
    pull: GithubPullRequestLifecycle,
    rootCommentId: number,
    options?: WatchGithubThreadOptions,
  ): Promise<string>;
  /**
   * Whether the review thread `threadId` of `pull` (proven as for
   * {@link reviewThreadOf}) is resolved, from one exact node read
   * (`githubReviewThreadResolved`) guarded at its send. A thread GitHub does
   * not show fails as `threadUnavailable`, any other answer that is not that
   * thread of that pull request with a literal boolean as
   * `threadStateEvidence`: never `false`. Current when it resolves; assert
   * again synchronously before any effect.
   */
  reviewThreadResolved(
    pull: GithubPullRequestLifecycle,
    threadId: string,
    options?: WatchGithubThreadOptions,
  ): Promise<boolean>;
  /**
   * Every general comment of `pull` (proven as for {@link reviewThreadOf}),
   * at most 1,000 in ten pages, by the proven number and node ID
   * (`githubPullRequestComments`), each page guarded at its send: its ID,
   * creation time and author kind, a User's account ID included. Read anew
   * on every call, nothing shared or kept. A longer list fails as
   * `prCommentLimit`, contradictory or partial pages as
   * `prCommentEvidence`. Never shown; current when it resolves, assert
   * again synchronously before any effect.
   */
  pullRequestComments(
    pull: GithubPullRequestLifecycle,
    options?: WatchGithubThreadOptions,
  ): Promise<GithubPullRequestComment[]>;
  /**
   * The numeric account ID of the GitHub user `login` (`WATCH_USER_LOGIN`,
   * `invalidUser` otherwise, before any send), for a Watch on `subject`:
   * a pull request proven as for {@link reviewThreadOf}, or an issue this
   * batch's {@link issue} returned on the same route and account for this
   * repository, by that very object (`invalid` otherwise, before any send;
   * a copy or a caller's edit proves nothing new). One exact username read
   * (`githubUserAccountId`) guarded at its send, never cached. No such user
   * fails as `userNotFound`, this binding's own account as `userSelf`, any
   * other answer that is not that login (ignoring ASCII case) with a
   * positive ID as `userEvidence`; an edge too old for the read as
   * `unsupported`. Never shown; current when it resolves, assert again
   * synchronously before any effect.
   */
  userAccountId(
    subject: GithubPullRequestLifecycle | GithubIssueObservation,
    login: string,
    options?: WatchGithubThreadOptions,
  ): Promise<number>;
  /**
   * Whether issue `number` (a GraphQL `Int`) of this repository is open or
   * closed, from one `GITHUB_ISSUE_STATE` read (`githubIssueState`) guarded
   * at each send with the GraphQL budget and `demand`; no pull request is
   * read or needed. With `nodeId` (the gateway's node ID grammar), only
   * that exact issue node counts (`issueReplaced` otherwise). A malformed
   * number or pin is `invalidIssue` before any send. A pull request of that
   * number fails as `issuePullRequest`, any answer that does not prove that
   * issue's state (missing, not visible, moved, malformed, GraphQL errors)
   * as `issueEvidence`: never closed by default. A fresh copy, never shown,
   * that {@link userAccountId} accepts for this repository; current when it
   * resolves, assert again synchronously before any effect.
   */
  issue(
    number: number,
    nodeId?: string,
    options?: WatchGithubReadOptions,
  ): Promise<GithubIssueObservation>;
  /**
   * Every comment of issue `number` (a GraphQL `Int`) of this repository,
   * whose node ID must be exactly `nodeId` (the gateway's node ID grammar,
   * from an earlier proof of this issue): at most 1,000 in ten pages of
   * `GITHUB_ISSUE_COMMENTS` (`githubIssueComments`), each page guarded at
   * its send with the GraphQL budget and `demand`, each answer checked
   * against the proven login and proving that issue again. A malformed
   * number or pin is `invalidIssue` before any send. A pull request of that
   * number fails as `issuePullRequest`, another node as `issueReplaced`, a
   * page that does not prove the issue as `issueEvidence`, a longer list as
   * `issueCommentLimit`, contradictory, partial or malformed pages as
   * `issueCommentEvidence`. Only the whole list, never part of one; read
   * anew on every call, nothing shared or kept. Never shown; current when it
   * resolves, assert again synchronously before any effect.
   */
  issueComments(
    number: number,
    nodeId: string,
    options?: WatchGithubIssueCommentOptions,
  ): Promise<GithubIssueComment[]>;
  /**
   * For a review request Watch's preview: the private node ID of this
   * repository, from one `GITHUB_REVIEW_REQUEST_REPOSITORY` read
   * (`githubReviewRequestRepository`) guarded at its send with the GraphQL
   * budget and `demand`. Lists no pull request and reads no team. An answer
   * that is not exactly this repository (ignoring ASCII case) with a valid
   * node ID fails as `repositoryEvidence`. Never shown; current when it
   * resolves, assert again synchronously before any effect.
   */
  reviewRequestRepository(options?: WatchGithubReadOptions): Promise<string>;
  /**
   * Every open pull request of this repository with its outstanding review
   * requests: at most 1,000 in ten pages (`githubReviewRequests`), of
   * `GITHUB_REVIEW_REQUESTS` while `options.teams` holds, else of
   * `GITHUB_REVIEW_REQUESTS_DIRECT`, each page guarded at its send with the
   * GraphQL budget and `demand`, each answer checked against the proven
   * login and proving the repository before the next page leaves. GitHub
   * refusing the Team fields or hiding a reviewer is `teamDetail`, handed
   * to `options.teamsUnavailable` when given (the refused page is asked
   * once more without Team fields if it returns), else the failure. With
   * `repositoryNodeId` (the gateway's node ID grammar, `invalid` otherwise
   * before any send), every page must name that node (`repository`
   * otherwise, from the first page on). More open pull requests fail as
   * `reviewRequestPullLimit` on the first page, a pull request with more
   * than 100 requests as `reviewRequestLimit`, any partial, contradictory
   * or malformed page as `reviewRequestEvidence`. Only a whole scan, a
   * fresh copy, never part of one; read anew on every call, nothing shared
   * or kept. Never shown; current when it resolves, assert again
   * synchronously before any effect.
   */
  reviewRequests(
    repositoryNodeId?: string,
    options?: WatchGithubReviewRequestOptions,
  ): Promise<GithubReviewRequestScan>;
  /**
   * The proven account's visible team memberships, opaque
   * (`githubTeamMembership`): one REST `GET /user/teams?per_page=100`,
   * guarded at each send with the core budget, never a second page. Shared
   * by every check of this batch on the same proof (route and account),
   * whatever its repository, its answer and failure included: it leaves,
   * and is retried after a busy answer, only while at least one waiting
   * check is current and its `demand` holds, so a waiter that has gone
   * neither keeps it going nor fails it for one that still needs it. Once
   * none does it stays unsent, each waiter fails with its own reason and
   * it leaves the batch, so a later check reads anew; so does a read that
   * a guard refused before anything was sent. Never shared across batches
   * or proofs. A next page or 100 teams or more fail as `teamLimit`, a
   * malformed list as `teamEvidence`, a denial as `teamDenied`. Current when
   * it resolves; assert again synchronously before any effect.
   */
  teamMembership(
    options?: WatchGithubReadOptions,
  ): Promise<GithubTeamMembership>;
  /**
   * One GitHub Actions workflow run of this repository by `runId`
   * (`isGithubActionsRunId`): a single REST core
   * `GET /repos/{owner}/{repo}/actions/runs/{run_id}` (`githubActionsRun`),
   * refused before any send once the batch is not current or `demand`
   * throws, and guarded at each send (and busy retry) with the core budget
   * and `demand`. Never shared or kept: each call reads anew. With `pins`
   * (`isGithubActionsRunPins`), only that exact run node in that exact
   * repository counts (`runReplaced` otherwise); a malformed ID or pins is
   * `invalidRun` before any send. A run GitHub does not show fails as
   * `runNotFound`; any answer that does not prove this run's identity and
   * completion, an unknown status included, as `runEvidence`: it never
   * advances or retargets anything. A fresh copy, never shown as is;
   * current when it resolves, assert again synchronously before any effect.
   */
  actionsRun(
    runId: number,
    pins?: GithubActionsRunPins,
    options?: WatchGithubReadOptions,
  ): Promise<GithubActionsRunEvidence>;
  /**
   * One GitHub Actions workflow of this repository by its file name
   * (`isGithubWorkflowFile`) and a prefix of its runs, newest first. Without
   * `pins`, first the repository's IDs (`githubWorkflowRepository`, the
   * existing `repo.get`), then the workflow (`githubActionsWorkflow`), then
   * run page 1; with `pins` (`isGithubWorkflowPins`), the workflow, which
   * must be that pinned workflow (`workflowReplaced` otherwise), then page
   * 1, whose every run must name the pinned repository (`repository`
   * otherwise) and which, when empty, is proven by the repository read
   * instead. With `pins` and `options.proveRepository`, the repository is
   * read first as without pins and must be the pinned one (`repository`
   * otherwise) before the workflow is read: setup that stores a baseline
   * proves account, repository, workflow and page 1 in that order. After each proven page `options.more` gets the scan so far and
   * decides whether page `n + 1` is read; none is past the list's end or
   * page ten, though `more` still hears of that last prefix. A malformed file or pins is `invalidWorkflow` before any send.
   * Each read is refused before any send once the batch is not current or
   * `options.demand` throws, and guarded at each send (and busy retry) with
   * the core budget and `demand`. A file GitHub does not show fails as
   * `workflowNotFound`, a repository as `repositoryEvidence`; any answer
   * that does not prove its part, an oversize or torn page included, as
   * `workflowEvidence` (`repositoryEvidence` for the repository read); an
   * edge without the routes as `unsupported`. Never retargets anything; a
   * fresh copy, never shown as is; current when it resolves, assert again
   * synchronously before any effect.
   */
  actionsWorkflow(
    file: string,
    pins: GithubWorkflowPins | undefined,
    options?: WatchGithubWorkflowOptions,
  ): Promise<WatchGithubWorkflowScan>;
}

/**
 * A workflow and the prefix of its runs one scan proved: the pins it was
 * proven against (the caller's, or the repository and workflow IDs it read
 * first) and every run of pages 1 to `prefix.pages`.
 */
export interface WatchGithubWorkflowScan {
  pins: GithubWorkflowPins;
  prefix: GithubWorkflowRunPrefix;
}

/** How one workflow scan is guarded and how deep it reads. */
interface WatchGithubWorkflowOptions {
  /**
   * Runs synchronously before the scan, before each read and right before
   * each read actually leaves (after a gateway queue wait, before every
   * busy retry), after the currency check and before `beforeDispatch`,
   * told the run page that read is (undefined for the repository and
   * workflow reads). A throw leaves that read and every later one unsent
   * and reaches the caller unchanged: the place to stop once no Watch still
   * needs the scan, or that page.
   */
  demand?: (page: number | undefined) => void;
  /**
   * Gets the scan so far, a fresh copy, synchronously after each run page
   * is proven whole, together with every earlier page, and the batch is
   * still current; returns whether page `n + 1` is wanted. Whatever later
   * pages bring, their failure included, this prefix was proven. A throw
   * leaves every later page unsent and reaches the caller unchanged.
   * Without it, page 1 alone is read.
   */
  more?: (scan: WatchGithubWorkflowScan) => boolean;
  /**
   * With pins, read the repository first and require the pinned one
   * before any dependent read, as a scan without pins does. Polling leaves
   * it unset: its pins were proven at setup and page 1 names them.
   */
  proveRepository?: boolean;
}

/** How one issue comment list is guarded and what it reports on the way. */
interface WatchGithubIssueCommentOptions {
  /**
   * Runs synchronously before the first page and right before each page
   * actually leaves (after a gateway queue wait, before every busy retry),
   * after the currency check and before `beforeDispatch`. A throw leaves
   * that page and every later one unsent and reaches the caller unchanged:
   * the place to stop once no Watch still needs the list.
   */
  demand?: () => void;
  /**
   * Gets the issue the first page proved (number, pinned node ID, state), a
   * fresh copy, synchronously and at most once: after that page's whole
   * GraphQL envelope (no `errors`), its account, the batch's currency
   * (cancellation, route, login) and the pin are proven, before its
   * comments are parsed and without waiting for any later page. Whatever
   * the list then brings, its own failure or size included, this state was
   * proven. Never called for a page that proves less, so never from partial
   * data. Not a handle for {@link WatchGithub.userAccountId}. A throw leaves
   * every later page unsent and reaches the caller unchanged.
   */
  observe?: (issue: GithubIssueObservation) => void;
}

/** How an automatic pull request or issue read or account proof is guarded. */
interface WatchGithubReadOptions {
  /**
   * Runs synchronously before the read and right before it actually leaves
   * (after a gateway queue wait, before every busy retry), after the currency
   * check and before `beforeDispatch`. A throw leaves it unsent and reaches
   * the caller unchanged: the place to stop once no Watch still needs it.
   * Without it, the read is always needed.
   */
  demand?: () => void;
}

/** How a review request scan is read. */
interface WatchGithubReviewRequestOptions extends WatchGithubReadOptions {
  /**
   * Whether a team choice still needs the scan's Team fields: asked before
   * each page and again at its send. Without it, or once false, pages go
   * without them (Me alone, never a team match).
   */
  teams?: () => boolean;
  /**
   * Called once GitHub refused the Team fields or hid a reviewer, with the
   * fixed `teamDetail` error, after the currency check. Returning reads the
   * rest of the scan without Team fields, the refused page again first; a
   * throw ends the scan and arrives unchanged. Without it, the scan fails
   * with that error.
   */
  teamsUnavailable?: (error: WatchGithubError) => void;
}

/** How one review discussion read is guarded. */
interface WatchGithubThreadOptions {
  /** As for {@link WatchGithubReviewOptions.demand}, before every page. */
  demand?: () => void;
}

/** How one review or review comment list is read. */
interface WatchGithubReviewOptions {
  /**
   * Read each full page again once after the last, refusing a list whose
   * pages moved meanwhile (`evidence`): for an execution baseline and a
   * closed or merged pull request's final scan. A one-page list reads once
   * either way; `p` pages cost at most `2p - 1` reads instead of `p`.
   */
  confirm?: boolean;
  /**
   * Runs synchronously before the first page and right before each page
   * actually leaves (after a gateway queue wait, before every busy retry),
   * after the currency check and before `beforeDispatch`. A throw leaves that
   * page and every later one unsent and reaches the caller unchanged: the
   * place to stop once no Watch still needs the list.
   */
  demand?: () => void;
}

export interface WatchGithubBatch {
  /**
   * Prove the route serving `owner/repo` and its account. With `expected`,
   * refuses (`account`) unless the proof is that route and account ID; no
   * pull request is read then. Compatible connects of one batch share one
   * identity read, its answer and failure included. At each send (and busy
   * retry) it leaves while any connect still waiting for it is both current
   * (its own repository still on that route) and needs it by its `demand`;
   * whichever connect started it has no special role. Once none does, it
   * stays unsent, each waiting connect fails with its own reason (or the
   * first one seen), and it leaves the batch at once, so a later connect
   * proves the route anew. A connect whose own repository left the route
   * fails as `changed`, whatever the shared answer.
   */
  connect(
    locator: { owner: string; repo: string },
    expected?: WatchGithubBinding,
    options?: WatchGithubReadOptions,
  ): Promise<WatchGithub>;
}

interface Proof {
  config: GithubApiConfig;
  promise: Promise<WatchGithubBinding>;
  /**
   * Each connect still waiting for the identity answer: its own currency
   * assertion (its repository's sticky route fence) and demand; one without
   * demand needs it while it is current.
   */
  waiting: Set<{ assertCurrent: () => void; demand: (() => void) | undefined }>;
  /** Refused unsent because no waiting connect was current and needed it. */
  abandoned: boolean;
  /**
   * A guard's throw (cancellation or the caller's `beforeDispatch`) that
   * left a send of the identity read unsent: it reaches every waiting
   * connect unchanged.
   */
  refusal: { error: unknown } | undefined;
  /** An answer came from another account: nothing of this route is current. */
  accountChanged: boolean;
  /**
   * A check saw the gateway transport's latest login differ from the proven
   * one: nothing of this route is current for the batch, even once that
   * login returns. A new batch proves again.
   */
  loginChanged: boolean;
  /** This batch's CI pairs on the route, by `owner/repo@sha` (lowercase). */
  ci: Map<string, Promise<GithubCiEvidence>>;
  /**
   * Each lifecycle this route's checks returned, with its repository
   * (`owner/repo`, lowercase), number and node ID as proven, so a caller's
   * later edit of the object proves nothing.
   */
  pulls: WeakMap<
    GithubPullRequestLifecycle,
    { repo: string; number: number; nodeId: string }
  >;
  /**
   * Each issue observation this route's `issue` reads returned, with its
   * repository (`owner/repo`, lowercase), number and node ID as proven.
   */
  issues: WeakMap<
    GithubIssueObservation,
    { repo: string; number: number; nodeId: string }
  >;
  /** This batch's team membership read on the route, while shared. */
  teams: SharedTeams | undefined;
}

/** One team membership read shared by the checks waiting for it. */
interface SharedTeams {
  promise: Promise<GithubTeamMembership>;
  /**
   * Each check still waiting for the answer: its own currency assertion
   * and demand; one without demand needs it while it is current.
   */
  waiting: Set<{ assertCurrent: () => void; demand: (() => void) | undefined }>;
  /** Refused unsent because no waiting check was current and needed it. */
  abandoned: boolean;
}

function routeOf(config: GithubApiConfig): WatchGithubRoute | null {
  if (config.apiBaseUrl.replace(/\/$/, "") !== GITHUB_API_BASE) return null;
  if ("gateway" in config)
    return config.credential === "pat" ? "gateway-pat" : "gateway-app";
  return config.stateless ? null : "local-pat";
}

/**
 * The same route: the same installed gateway config (its transport and lane),
 * or the same local token and API root.
 */
function sameRoute(a: GithubApiConfig, b: GithubApiConfig): boolean {
  if ("gateway" in a) return a === b;
  return (
    "token" in b &&
    !a.stateless &&
    !b.stateless &&
    a.token === b.token &&
    a.apiBaseUrl === b.apiBaseUrl
  );
}

function currentConfig(owner: string, repo: string): GithubApiConfig | null {
  return isGithubEnabled() ? githubConfigForRepo(owner, repo) : null;
}

/** What a read was, for its failure's kind. */
type WatchGithubRead =
  | "identity"
  | "pull"
  | "checks"
  | "reviews"
  | "comments"
  | "threads"
  | "thread"
  | "prComments"
  | "user"
  | "issue"
  | "issueComments"
  | "repository"
  | "reviewRequests"
  | "teams"
  | "run"
  | "workflowRepository"
  | "workflow";

/** The GraphQL reads; every other read is REST core. */
const isGraphqlRead = (what: WatchGithubRead): boolean =>
  what === "threads" ||
  what === "thread" ||
  what === "prComments" ||
  what === "user" ||
  what === "issue" ||
  what === "issueComments" ||
  what === "repository" ||
  what === "reviewRequests";

function classify(
  err: unknown,
  config: GithubApiConfig,
  signal: AbortSignal | undefined,
  what: WatchGithubRead,
): WatchGithubError {
  if (err instanceof WatchGithubError) return err;
  if (signal?.aborted) return new WatchGithubError("aborted");
  if (err instanceof GithubLifecycleRefusal)
    return new WatchGithubError(err.kind);
  if (err instanceof GithubActionsRunRefusal)
    return new WatchGithubError(
      err.kind === "account"
        ? "account"
        : err.kind === "locator"
          ? "invalidRun"
          : "runEvidence",
    );
  if (err instanceof GithubWorkflowRefusal)
    return new WatchGithubError(
      err.kind === "account"
        ? "account"
        : err.kind === "locator"
          ? "invalidWorkflow"
          : err.kind === "repository"
            ? "repository"
            : err.kind === "replaced"
              ? "workflowReplaced"
              : what === "workflowRepository"
                ? "repositoryEvidence"
                : "workflowEvidence",
    );
  if (err instanceof GithubCiRefusal)
    return new WatchGithubError(
      err.kind === "account" ? "account" : "ciEvidence",
    );
  if (err instanceof GithubReviewRefusal)
    return new WatchGithubError(err.kind === "size" ? "reviewLimit" : err.kind);
  if (err instanceof GithubReviewCommentRefusal)
    return new WatchGithubError(
      err.kind === "size" ? "commentLimit" : err.kind,
    );
  const graphql = isGraphqlRead(what);
  // The budget of the read's own resource: a GraphQL throttle never takes
  // the REST reset, nor a REST one the GraphQL reset.
  const budget = graphql
    ? githubGraphqlRateLimit(config)
    : githubRateLimit(config);
  const reset =
    budget !== null && budget.remaining === 0 ? budget.resetAt : undefined;
  /** Throttled, never earlier than any deadline GitHub named. */
  const throttled = (retryAt: number | undefined) => {
    const deadlines = [reset, retryAt].filter(
      (at): at is number => at !== undefined,
    );
    return new WatchGithubError(
      "throttled",
      deadlines.length > 0 ? Math.max(...deadlines) : undefined,
    );
  };
  if (err instanceof GithubThreadRefusal)
    switch (err.kind) {
      case "throttled":
        return throttled(err.retryAt);
      case "account":
        return new WatchGithubError("account");
      case "size":
        return new WatchGithubError("threadLimit");
      case "original":
        return new WatchGithubError("threadOriginal");
      case "unavailable":
        return new WatchGithubError("threadUnavailable");
      default:
        return new WatchGithubError(
          what === "threads" ? "threadListEvidence" : "threadStateEvidence",
        );
    }
  if (err instanceof GithubCommentRefusal)
    switch (err.kind) {
      case "throttled":
        return throttled(err.retryAt);
      case "account":
        return new WatchGithubError("account");
      case "size":
        return new WatchGithubError("prCommentLimit");
      case "noUser":
        return new WatchGithubError("userNotFound");
      case "self":
        return new WatchGithubError("userSelf");
      default:
        return new WatchGithubError(
          what === "user" ? "userEvidence" : "prCommentEvidence",
        );
    }
  if (err instanceof GithubIssueCommentRefusal)
    switch (err.kind) {
      case "throttled":
        return throttled(err.retryAt);
      case "account":
        return new WatchGithubError("account");
      case "size":
        return new WatchGithubError("issueCommentLimit");
      case "replaced":
        return new WatchGithubError("issueReplaced");
      default:
        return new WatchGithubError("issueCommentEvidence");
    }
  if (err instanceof GithubIssueRefusal)
    switch (err.kind) {
      case "throttled":
        return throttled(err.retryAt);
      case "account":
        return new WatchGithubError("account");
      case "pullRequest":
        return new WatchGithubError("issuePullRequest");
      default:
        return new WatchGithubError("issueEvidence");
    }
  if (err instanceof GithubReviewRequestRefusal)
    switch (err.kind) {
      case "throttled":
        return throttled(err.retryAt);
      case "account":
        return new WatchGithubError("account");
      case "repository":
        return new WatchGithubError("repository");
      case "pullLimit":
        return new WatchGithubError("reviewRequestPullLimit");
      case "requestLimit":
        return new WatchGithubError("reviewRequestLimit");
      default:
        return new WatchGithubError(
          what === "repository"
            ? "repositoryEvidence"
            : "reviewRequestEvidence",
        );
    }
  if (err instanceof GithubTeamMembershipRefusal)
    return new WatchGithubError(
      err.kind === "account"
        ? "account"
        : err.kind === "size"
          ? "teamLimit"
          : "teamEvidence",
    );
  if (err instanceof GithubAccountUnproven)
    return new WatchGithubError("identity");
  if (err instanceof GithubPrincipalChanged)
    return new WatchGithubError("account");
  // The review comment route is newer than some edges; an edge refusing a
  // discussion or workflow run read is answered the same way, never by
  // another route.
  if (
    (what === "comments" ||
      what === "run" ||
      what === "workflow" ||
      what === "workflowRepository" ||
      graphql) &&
    isGithubGatewayNotAllowed(err)
  )
    return new WatchGithubError("unsupported");
  if (
    (what === "workflow" || what === "workflowRepository") &&
    (err instanceof SyntaxError || err instanceof GithubResponseTooLarge)
  )
    return new WatchGithubError(
      what === "workflow" ? "workflowEvidence" : "repositoryEvidence",
    );
  if (err instanceof SyntaxError)
    return new WatchGithubError(
      what === "pull" || what === "reviews" || what === "comments"
        ? "evidence"
        : what === "checks"
          ? "ciEvidence"
          : what === "threads"
            ? "threadListEvidence"
            : what === "thread"
              ? "threadStateEvidence"
              : what === "prComments"
                ? "prCommentEvidence"
                : what === "user"
                  ? "userEvidence"
                  : what === "issue"
                    ? "issueEvidence"
                    : what === "issueComments"
                      ? "issueCommentEvidence"
                      : what === "repository"
                        ? "repositoryEvidence"
                        : what === "reviewRequests"
                          ? "reviewRequestEvidence"
                          : what === "teams"
                            ? "teamEvidence"
                            : what === "run"
                              ? "runEvidence"
                              : "identity",
    );
  if (err instanceof GithubHttpError) {
    // The answer's own whole-zero remainder is a throttle even with no usable
    // reset: without a deadline the caller's cooldown fallback applies.
    if (
      err.status === 429 ||
      (err.status === 403 &&
        (err.rateExhausted ||
          reset !== undefined ||
          err.retryAt !== undefined ||
          /rate limit/i.test(err.responseText ?? "")))
    )
      return throttled(err.retryAt);
    if (
      err.status === 404 &&
      (what === "pull" || what === "reviews" || what === "comments")
    )
      return new WatchGithubError("notFound");
    if (err.status === 404 && what === "run")
      return new WatchGithubError("runNotFound");
    if (err.status === 404 && what === "workflow")
      return new WatchGithubError("workflowNotFound");
    if (err.status === 404 && what === "workflowRepository")
      return new WatchGithubError("repositoryEvidence");
    // GitHub answers an unknown commit with 422 ("No commit found").
    if ((err.status === 404 || err.status === 422) && what === "checks")
      return new WatchGithubError("commitNotFound");
    if (
      what === "teams" &&
      (err.status === 401 || err.status === 403 || err.status === 404)
    )
      return new WatchGithubError("teamDenied");
    if (err.status === 401 || err.status === 403)
      return new WatchGithubError("denied");
  }
  return new WatchGithubError("failed");
}

/** A batch of checks sharing one identity proof per compatible route. */
export function watchGithubBatch(
  options: WatchGithubOptions = {},
): WatchGithubBatch {
  const { signal, beforeDispatch } = options;
  const proofs: Proof[] = [];

  /**
   * One read. `assertCurrent`, then the read's own `demand` and the caller's
   * `beforeDispatch`, run at each actual send (after any gateway queue wait,
   * before every busy retry), once per send; a throw of either reaches the
   * caller unchanged and the request stays unsent. An answer that arrives
   * once the batch is cancelled is refused. A guard is not rerun on the
   * answer: a cooldown that starts while it is in flight does not discard it.
   * A throw `own` claims (the caller's own callback's) also arrives unchanged.
   */
  const dispatch = async <T>(
    config: GithubApiConfig,
    assertCurrent: () => void,
    what: WatchGithubRead,
    send: (guard: () => void) => Promise<T>,
    demand?: () => void,
    own?: (error: unknown) => boolean,
  ): Promise<T> => {
    let refused: { error: unknown } | undefined;
    const guard = () => {
      assertCurrent();
      try {
        demand?.();
        if (isGraphqlRead(what))
          beforeDispatch?.(githubGraphqlRateLimit(config), "graphql");
        else beforeDispatch?.(githubRateLimit(config), "core");
      } catch (error) {
        refused = { error };
        throw error;
      }
    };
    let result: T;
    try {
      result = await send(guard);
    } catch (err) {
      if ((refused && err === refused.error) || own?.(err)) throw err;
      const error = classify(err, config, signal, what);
      // A failure of a check that is no longer current reports why it is not.
      if (error.kind !== "account" && error.kind !== "aborted") assertCurrent();
      throw error;
    }
    if (signal?.aborted) throw new WatchGithubError("aborted");
    return result;
  };

  /**
   * `owner/repo` still resolves to `config` with GitHub enabled. Once false,
   * it stays false.
   */
  const routeFence = (
    owner: string,
    repo: string,
    config: GithubApiConfig,
  ): (() => boolean) => {
    let changed = false;
    return () => {
      if (changed) return false;
      try {
        const current = currentConfig(owner, repo);
        changed = current === null || !sameRoute(config, current);
      } catch {
        changed = true;
      }
      return !changed;
    };
  };

  /**
   * The batch's proof for `config`'s route, with `waiter` among those
   * waiting for it.
   */
  const proofFor = (
    config: GithubApiConfig,
    route: WatchGithubRoute,
    waiter: { assertCurrent: () => void; demand: (() => void) | undefined },
  ): Proof => {
    const shared = proofs.find((proof) => sameRoute(proof.config, config));
    if (shared) {
      shared.waiting.add(waiter);
      return shared;
    }
    const proof: Proof = {
      config,
      promise: undefined as unknown as Promise<WatchGithubBinding>,
      waiting: new Set([waiter]),
      abandoned: false,
      refusal: undefined,
      accountChanged: false,
      loginChanged: false,
      ci: new Map(),
      pulls: new WeakMap(),
      issues: new WeakMap(),
      teams: undefined,
    };
    // Needed while any waiting connect is current and needs it: the starter's
    // own route or demand never fails a peer that still needs it, nor does a
    // stale peer keep it going. Once none does, it leaves the batch before
    // its refusal settles: a connect from then on starts a new proof instead
    // of sharing the abandoned one.
    const needed = () => {
      // The first waiter's own refusal, kept as thrown, boxed so its type
      // stays `unknown`; a nullish throw names none, as before.
      let gone: { error: unknown } | undefined;
      for (const waiting of proof.waiting) {
        try {
          waiting.assertCurrent();
          waiting.demand?.();
          return;
        } catch (error) {
          if (!gone && error != null) gone = { error };
        }
      }
      proof.abandoned = true;
      const at = proofs.indexOf(proof);
      if (at >= 0) proofs.splice(at, 1);
      if (gone) throw gone.error;
      throw new WatchGithubError("changed");
    };
    // Listed before its first guard can run, so an abandonment unlists it.
    proofs.push(proof);
    proof.promise = dispatch(
      config,
      () => {
        if (signal?.aborted) throw new WatchGithubError("aborted");
      },
      "identity",
      (guard) =>
        readAuthenticatedAccount(
          config,
          requestSignal(signal, IDENTITY_READ_MS),
          () => {
            try {
              guard();
            } catch (error) {
              proof.refusal = { error };
              throw error;
            }
          },
        ),
      needed,
    ).then((account) => ({
      route,
      accountId: account.id,
      login: account.login.toLowerCase(),
    }));
    return proof;
  };

  return {
    async connect(locator, expected, connectOptions = {}) {
      const { owner, repo } = locator;
      if (
        !OWNER.test(owner) ||
        !REPO.test(repo) ||
        repo === "." ||
        repo === ".."
      )
        throw new WatchGithubError("invalid");
      if (signal?.aborted) throw new WatchGithubError("aborted");
      let config: GithubApiConfig | null;
      try {
        if (!isGithubEnabled()) throw new WatchGithubError("disabled");
        config = githubConfigForRepo(owner, repo);
      } catch (err) {
        throw err instanceof WatchGithubError
          ? err
          : new WatchGithubError("failed");
      }
      const route = config ? routeOf(config) : null;
      if (!config || !route) throw new WatchGithubError("unavailable");
      const pinned = config;
      // This connect's own fence, from before it joins until it ends.
      const routeCurrent = routeFence(owner, repo, pinned);
      const waiter = {
        assertCurrent: () => {
          if (signal?.aborted) throw new WatchGithubError("aborted");
          if (!routeCurrent()) throw new WatchGithubError("changed");
        },
        demand: connectOptions.demand,
      };
      const proof = proofFor(pinned, route, waiter);
      let binding: WatchGithubBinding;
      try {
        binding = await proof.promise;
      } catch (err) {
        // Abandoned unsent: this connect's own reason when it has one.
        if (proof.abandoned) {
          waiter.assertCurrent();
          waiter.demand?.();
        } else if (
          err !== proof.refusal?.error &&
          !(
            err instanceof WatchGithubError &&
            (err.kind === "account" || err.kind === "aborted")
          )
        )
          // A sent failure of a connect that is no longer current reports why.
          waiter.assertCurrent();
        throw err;
      } finally {
        proof.waiting.delete(waiter);
      }
      /**
       * Not cancelled, the same route with GitHub enabled, and no other
       * login seen: neither on an answer of this batch nor as the gateway
       * transport's latest login. Once false, it stays false; a login change
       * seen here ends the proof for every check of the batch sharing it.
       */
      const isCurrent = () => {
        if (
          signal?.aborted ||
          proof.accountChanged ||
          proof.loginChanged ||
          !routeCurrent()
        )
          return false;
        const login = "gateway" in pinned ? pinned.gateway.login : null;
        if (login !== null && login.toLowerCase() !== binding.login) {
          proof.loginChanged = true;
          return false;
        }
        return true;
      };
      const assertCurrent = () => {
        if (signal?.aborted) throw new WatchGithubError("aborted");
        if (proof.accountChanged) throw new WatchGithubError("account");
        if (!isCurrent()) throw new WatchGithubError("changed");
      };
      /**
       * Whether an answer came from the proven account. Told every answer's
       * principal the moment it arrives, whatever its status or body, so
       * another account's answer ends the proof for the whole batch before
       * any later guard can admit a send, even if the lane's latest login
       * is restored right after.
       */
      const answeredBy = (principal: string): boolean => {
        if (githubAnswerIsFrom(pinned, principal, binding.login)) return true;
        proof.accountChanged = true;
        return false;
      };
      const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
      /**
       * One paged list of a pull request this route's checks proved for this
       * repository, read by its proven number; refused before any send for
       * anything else, an ended proof included.
       */
      const provenList = async <T>(
        pull: GithubPullRequestLifecycle,
        what: "reviews" | "comments",
        read: (
          ...args: Parameters<typeof githubPullRequestReviews>
        ) => Promise<T[]>,
        listOptions: WatchGithubReviewOptions = {},
      ): Promise<T[]> => {
        // Undefined for anything this route's checks did not return.
        const proven = proof.pulls.get(pull);
        if (proven?.repo !== repoKey) throw new WatchGithubError("invalid");
        const { confirm = false, demand } = listOptions;
        // Refuse before any send, as for a pull request read.
        assertCurrent();
        demand?.();
        try {
          const list = await dispatch(
            pinned,
            assertCurrent,
            what,
            (guard) =>
              read(pinned, { owner, repo }, proven.number, {
                accountId: binding.accountId,
                confirm,
                ...(signal !== undefined ? { signal } : {}),
                answeredBy,
                dispatchGuard: guard,
              }),
            demand,
          );
          assertCurrent();
          return list;
        } catch (err) {
          if (err instanceof WatchGithubError && err.kind === "account")
            proof.accountChanged = true;
          throw err;
        }
      };
      /**
       * One discussion read of a pull request this route's checks proved for
       * this repository, by its proven number and node ID; refused before
       * any send for anything else, an ended proof included.
       */
      const provenThreadRead = async <T>(
        pull: GithubPullRequestLifecycle,
        what: "threads" | "thread" | "prComments",
        valid: boolean,
        read: (
          proven: { number: number; nodeId: string },
          guard: () => void,
        ) => Promise<T>,
        threadOptions: WatchGithubThreadOptions = {},
      ): Promise<T> => {
        const proven = proof.pulls.get(pull);
        if (
          !valid ||
          proven?.repo !== repoKey ||
          !isGithubGraphqlNumber(proven.number)
        )
          throw new WatchGithubError("invalid");
        return guardedRead(
          what,
          (guard) => read(proven, guard),
          threadOptions.demand,
        );
      };
      /**
       * One GraphQL read of this route, refused before any send once the
       * batch is not current or `demand` throws, guarded at each send and
       * current when it resolves; another account's answer ends the proof.
       */
      const guardedRead = async <T>(
        what:
          | "threads"
          | "thread"
          | "prComments"
          | "user"
          | "issueComments"
          | "repository"
          | "reviewRequests"
          | "workflowRepository"
          | "workflow",
        read: (guard: () => void) => Promise<T>,
        demand: (() => void) | undefined,
        own?: (error: unknown) => boolean,
      ): Promise<T> => {
        assertCurrent();
        demand?.();
        try {
          const result = await dispatch(
            pinned,
            assertCurrent,
            what,
            read,
            demand,
            own,
          );
          assertCurrent();
          return result;
        } catch (err) {
          if (err instanceof WatchGithubError && err.kind === "account")
            proof.accountChanged = true;
          throw err;
        }
      };
      const threadReadOptions = (guard: () => void) => ({
        ...(signal !== undefined ? { signal } : {}),
        answeredBy,
        dispatchGuard: guard,
      });
      /**
       * The proof's shared team membership read, started for `first`. Each
       * send (and busy retry) leaves only while the batch is not cancelled,
       * no other account answered and at least one waiting check is current
       * with its demand holding: the starter's own currency or demand never
       * fails a peer that still needs it. Once none does, it stays unsent and
       * leaves the proof at once; so does one a guard refused before any
       * send, so a later check reads anew instead of inheriting it.
       */
      const startTeams = (first: {
        assertCurrent: () => void;
        demand: (() => void) | undefined;
      }): SharedTeams => {
        const shared: SharedTeams = {
          promise: undefined as unknown as Promise<GithubTeamMembership>,
          waiting: new Set([first]),
          abandoned: false,
        };
        let sent = false;
        const leave = () => {
          if (proof.teams === shared) proof.teams = undefined;
        };
        const needed = () => {
          // The first waiter's own refusal, kept as thrown (see `proofFor`).
          let gone: { error: unknown } | undefined;
          for (const waiting of shared.waiting) {
            try {
              waiting.assertCurrent();
              waiting.demand?.();
              return;
            } catch (error) {
              if (!gone && error != null) gone = { error };
            }
          }
          shared.abandoned = true;
          leave();
          if (gone) throw gone.error;
          throw new WatchGithubError("changed");
        };
        // Listed before its first guard can run, so an abandonment unlists it.
        proof.teams = shared;
        shared.promise = dispatch(
          pinned,
          () => {
            if (signal?.aborted) throw new WatchGithubError("aborted");
            if (proof.accountChanged) throw new WatchGithubError("account");
          },
          "teams",
          (guard) =>
            githubTeamMembership(
              pinned,
              threadReadOptions(() => {
                guard();
                sent = true;
              }),
            ),
          needed,
        ).catch((err: unknown) => {
          if (err instanceof WatchGithubError && err.kind === "account")
            proof.accountChanged = true;
          if (!sent) leave();
          throw err;
        });
        return shared;
      };
      assertCurrent();
      if (
        expected &&
        (expected.route !== binding.route ||
          expected.accountId !== binding.accountId)
      )
        throw new WatchGithubError("account");
      return {
        binding: { ...binding },
        isCurrent,
        assertCurrent,
        budget: () => githubRateLimit(pinned),
        async pullRequest(number, nodeId, readOptions = {}) {
          if (!Number.isSafeInteger(number) || number <= 0)
            throw new WatchGithubError("invalid");
          const { demand } = readOptions;
          // Refuse before any send: a transport's own guard call is not
          // relied on to stop a check of an ended proof.
          assertCurrent();
          demand?.();
          let pull: GithubPullRequestLifecycle;
          try {
            pull = await dispatch(
              pinned,
              assertCurrent,
              "pull",
              (guard) =>
                githubPullRequestLifecycle(pinned, { owner, repo }, number, {
                  ...(signal !== undefined ? { signal } : {}),
                  answeredBy,
                  dispatchGuard: guard,
                }),
              demand,
            );
          } catch (err) {
            if (err instanceof WatchGithubError && err.kind === "account")
              proof.accountChanged = true;
            throw err;
          }
          assertCurrent();
          if (nodeId !== undefined && pull.nodeId !== nodeId)
            throw new WatchGithubError("evidence");
          proof.pulls.set(pull, {
            repo: repoKey,
            number: pull.number,
            nodeId: pull.nodeId,
          });
          return pull;
        },
        async commitChecks(sha, repositoryId) {
          if (
            typeof sha !== "string" ||
            !COMMIT_SHA.test(sha) ||
            (repositoryId !== undefined &&
              (!Number.isSafeInteger(repositoryId) || repositoryId <= 0))
          )
            throw new WatchGithubError("invalidCommit");
          assertCurrent();
          const commit = sha.toLowerCase();
          const key = `${owner.toLowerCase()}/${repo.toLowerCase()}@${commit}`;
          let shared = proof.ci.get(key);
          if (!shared) {
            // Guarded by the caller that starts it; every caller checks its
            // own currency once it is answered.
            shared = dispatch(pinned, assertCurrent, "checks", (guard) =>
              githubCommitCiEvidence(pinned, { owner, repo }, commit, {
                ...(signal !== undefined ? { signal } : {}),
                answeredBy,
                dispatchGuard: guard,
              }),
            ).catch((err: unknown) => {
              if (err instanceof WatchGithubError && err.kind === "account")
                proof.accountChanged = true;
              throw err;
            });
            proof.ci.set(key, shared);
          }
          const evidence = await shared;
          assertCurrent();
          if (
            repositoryId !== undefined &&
            evidence.repositoryId !== repositoryId
          )
            throw new WatchGithubError("repository");
          return { ...evidence };
        },
        reviews: (pull, listOptions) =>
          provenList(pull, "reviews", githubPullRequestReviews, listOptions),
        reviewComments: (pull, listOptions) =>
          provenList(
            pull,
            "comments",
            githubPullRequestReviewComments,
            listOptions,
          ),
        reviewThreadOf: (pull, rootCommentId, threadOptions) =>
          provenThreadRead(
            pull,
            "threads",
            typeof rootCommentId === "number" &&
              Number.isSafeInteger(rootCommentId) &&
              rootCommentId > 0,
            (proven, guard) =>
              githubReviewThreadOfOriginal(
                pinned,
                { owner, repo, number: proven.number, nodeId: proven.nodeId },
                rootCommentId,
                threadReadOptions(guard),
              ),
            threadOptions,
          ),
        reviewThreadResolved: (pull, threadId, threadOptions) =>
          provenThreadRead(
            pull,
            "thread",
            isGithubThreadId(threadId),
            (proven, guard) =>
              githubReviewThreadResolved(
                pinned,
                { owner, repo, number: proven.number },
                threadId,
                threadReadOptions(guard),
              ),
            threadOptions,
          ),
        pullRequestComments: (pull, commentOptions) =>
          provenThreadRead(
            pull,
            "prComments",
            true,
            (proven, guard) =>
              githubPullRequestComments(
                pinned,
                { owner, repo, number: proven.number, nodeId: proven.nodeId },
                threadReadOptions(guard),
              ),
            commentOptions,
          ),
        userAccountId: async (subject, login, userOptions = {}) => {
          // A pull request or an issue this route's checks proved, by the
          // very object they returned: never a copy or a caller's fields.
          const proven =
            proof.pulls.get(subject as GithubPullRequestLifecycle) ??
            proof.issues.get(subject as GithubIssueObservation);
          // A malformed name is the caller's, refused before any send; a
          // subject this batch did not prove stays `invalid`.
          if (
            proven?.repo === repoKey &&
            (typeof login !== "string" || !WATCH_USER_LOGIN.test(login))
          )
            throw new WatchGithubError("invalidUser");
          if (proven?.repo !== repoKey || !isGithubGraphqlNumber(proven.number))
            throw new WatchGithubError("invalid");
          return guardedRead(
            "user",
            (guard) =>
              githubUserAccountId(
                pinned,
                login,
                binding.accountId,
                threadReadOptions(guard),
              ),
            userOptions.demand,
          );
        },
        async issue(number, nodeId, readOptions = {}) {
          if (
            !isGithubGraphqlNumber(number) ||
            (nodeId !== undefined && !isGithubThreadId(nodeId))
          )
            throw new WatchGithubError("invalidIssue");
          const { demand } = readOptions;
          // Refuse before any send, as for a pull request read.
          assertCurrent();
          demand?.();
          let observed: GithubIssueObservation;
          try {
            observed = await dispatch(
              pinned,
              assertCurrent,
              "issue",
              (guard) =>
                githubIssueState(
                  pinned,
                  { owner, repo, number },
                  threadReadOptions(guard),
                ),
              demand,
            );
          } catch (err) {
            if (err instanceof WatchGithubError && err.kind === "account")
              proof.accountChanged = true;
            throw err;
          }
          assertCurrent();
          if (nodeId !== undefined && observed.nodeId !== nodeId)
            throw new WatchGithubError("issueReplaced");
          const issue: GithubIssueObservation = {
            number: observed.number,
            nodeId: observed.nodeId,
            state: observed.state,
          };
          proof.issues.set(issue, {
            repo: repoKey,
            number: issue.number,
            nodeId: issue.nodeId,
          });
          return issue;
        },
        async issueComments(number, nodeId, listOptions = {}) {
          if (!isGithubGraphqlNumber(number) || !isGithubThreadId(nodeId))
            throw new WatchGithubError("invalidIssue");
          const { demand, observe } = listOptions;
          let observed = false;
          let observerThrew: { error: unknown } | undefined;
          // The collector calls this once, for the first page, after its
          // envelope, account and pin are proven; the batch must still be
          // current before the caller hears of it.
          const onFirstIssue = (issue: GithubIssueObservation) => {
            assertCurrent();
            if (!observe || observed) return;
            observed = true;
            try {
              observe({
                number: issue.number,
                nodeId: issue.nodeId,
                state: issue.state,
              });
            } catch (error) {
              observerThrew = { error };
              throw error;
            }
          };
          return guardedRead(
            "issueComments",
            (guard) =>
              githubIssueComments(
                pinned,
                { owner, repo, number, nodeId },
                threadReadOptions(guard),
                onFirstIssue,
              ),
            demand,
            (error) =>
              observerThrew !== undefined && error === observerThrew.error,
          );
        },
        reviewRequestRepository: (readOptions = {}) =>
          guardedRead(
            "repository",
            (guard) =>
              githubReviewRequestRepository(
                pinned,
                { owner, repo },
                threadReadOptions(guard),
              ),
            readOptions.demand,
          ),
        async reviewRequests(repositoryNodeId, readOptions = {}) {
          if (
            repositoryNodeId !== undefined &&
            !isGithubThreadId(repositoryNodeId)
          )
            throw new WatchGithubError("invalid");
          const { teams, teamsUnavailable } = readOptions;
          // What the caller's callback (or this check's currency) threw:
          // it arrives unchanged, never classified.
          const owned = new Set<unknown>();
          const selection = {
            teams: () => teams?.() ?? false,
            unavailable: () => {
              try {
                assertCurrent();
                const error = new WatchGithubError("teamDetail");
                if (!teamsUnavailable) throw error;
                teamsUnavailable(error);
              } catch (error) {
                owned.add(error);
                throw error;
              }
            },
          };
          return guardedRead(
            "reviewRequests",
            (guard) =>
              githubReviewRequests(
                pinned,
                {
                  owner,
                  repo,
                  ...(repositoryNodeId !== undefined
                    ? { repositoryNodeId }
                    : {}),
                },
                threadReadOptions(guard),
                selection,
              ),
            readOptions.demand,
            (error) => owned.has(error),
          );
        },
        async teamMembership(readOptions = {}) {
          const { demand } = readOptions;
          // Refuse before joining or starting anything.
          assertCurrent();
          demand?.();
          const waiter = { assertCurrent, demand };
          let shared = proof.teams;
          if (shared) shared.waiting.add(waiter);
          else shared = startTeams(waiter);
          let membership: GithubTeamMembership;
          try {
            membership = await shared.promise;
          } catch (err) {
            // Abandoned unsent: this check's own reason when it has one.
            if (shared.abandoned) {
              assertCurrent();
              demand?.();
            }
            throw err;
          } finally {
            shared.waiting.delete(waiter);
          }
          assertCurrent();
          return membership;
        },
        async actionsRun(runId, pins, readOptions = {}) {
          if (
            !isGithubActionsRunId(runId) ||
            (pins !== undefined && !isGithubActionsRunPins(pins))
          )
            throw new WatchGithubError("invalidRun");
          const { demand } = readOptions;
          // Refuse before any send, as for a pull request read.
          assertCurrent();
          demand?.();
          let run: GithubActionsRunEvidence;
          try {
            run = await dispatch(
              pinned,
              assertCurrent,
              "run",
              (guard) =>
                githubActionsRun(
                  pinned,
                  { owner, repo },
                  runId,
                  threadReadOptions(guard),
                ),
              demand,
            );
          } catch (err) {
            if (err instanceof WatchGithubError && err.kind === "account")
              proof.accountChanged = true;
            throw err;
          }
          assertCurrent();
          if (pins !== undefined && !isSameGithubActionsRun(run, pins))
            throw new WatchGithubError("runReplaced");
          return { ...run };
        },
        async actionsWorkflow(file, pins, scanOptions = {}) {
          if (
            !isGithubWorkflowFile(file) ||
            (pins !== undefined && !isGithubWorkflowPins(pins))
          )
            throw new WatchGithubError("invalidWorkflow");
          const { demand, more, proveRepository } = scanOptions;
          const locator = { owner, repo, file };
          const pageDemand = (page: number | undefined) =>
            demand && (() => demand(page));
          const repository = () =>
            guardedRead(
              "workflowRepository",
              (guard) =>
                githubWorkflowRepository(
                  pinned,
                  { owner, repo },
                  threadReadOptions(guard),
                ),
              pageDemand(undefined),
            );
          const proven =
            pins === undefined || proveRepository
              ? await repository()
              : undefined;
          if (
            pins !== undefined &&
            proven !== undefined &&
            (proven.repositoryId !== pins.repositoryId ||
              proven.repositoryNodeId !== pins.repositoryNodeId)
          )
            throw new WatchGithubError("repository");
          const workflow = await guardedRead(
            "workflow",
            (guard) =>
              githubActionsWorkflow(pinned, locator, threadReadOptions(guard)),
            pageDemand(undefined),
          );
          if (
            pins !== undefined &&
            (workflow.workflowId !== pins.workflowId ||
              workflow.workflowNodeId !== pins.workflowNodeId)
          )
            throw new WatchGithubError("workflowReplaced");
          const scanPins: GithubWorkflowPins = pins
            ? { ...pins }
            : { ...proven!, ...workflow };
          let prefix: GithubWorkflowRunPrefix | undefined;
          for (let page = 1; ; page++) {
            const before = prefix;
            prefix = await guardedRead(
              "workflow",
              async (guard) =>
                extendGithubWorkflowRunPrefix(
                  before,
                  await githubActionsWorkflowRunsPage(
                    pinned,
                    locator,
                    scanPins,
                    page,
                    threadReadOptions(guard),
                  ),
                ),
              pageDemand(page),
            );
            // An empty list names no repository: prove the pins apart.
            if (
              page === 1 &&
              prefix.runs.length === 0 &&
              proven === undefined
            ) {
              const again = await repository();
              if (
                again.repositoryId !== scanPins.repositoryId ||
                again.repositoryNodeId !== scanPins.repositoryNodeId
              )
                throw new WatchGithubError("repository");
            }
            const scan = (): WatchGithubWorkflowScan => ({
              pins: { ...scanPins },
              prefix: {
                ...prefix!,
                runs: prefix!.runs.map((run) => ({ ...run })),
              },
            });
            // The caller hears of every proven prefix, the last included.
            const wanted = more?.(scan()) ?? false;
            if (!wanted || prefix.end || page >= GITHUB_WORKFLOW_MAX_PAGES)
              return scan();
          }
        },
      };
    },
  };
}
