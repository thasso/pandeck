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
 */
import {
  GITHUB_API_BASE,
  GithubAccountUnproven,
  GithubHttpError,
  GithubPrincipalChanged,
  githubAnswerIsFrom,
  githubGraphqlRateLimit,
  githubRateLimit,
  readAuthenticatedAccount,
  type GithubApiConfig,
} from "../githubClient.ts";
import {
  githubCommitCiEvidence,
  githubIssueComments,
  githubIssueState,
  githubPullRequestComments,
  githubPullRequestLifecycle,
  githubPullRequestReviewComments,
  githubPullRequestReviews,
  githubReviewThreadOfOriginal,
  githubReviewThreadResolved,
  githubUserAccountId,
} from "../gitHosting.ts";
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
   * identity read, its answer and failure included. Its `demand` is that of
   * every connect still waiting for it: at each send it leaves while any of
   * them needs it. Once none does, it stays unsent, each waiting connect
   * fails with its own demand's throw (or the first one seen), and it leaves
   * the batch at once, so a later connect proves the route anew.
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
   * Each connect still waiting for the identity answer, with its demand;
   * one without demand always needs it.
   */
  waiting: Set<{ demand: (() => void) | undefined }>;
  /** Refused unsent because no waiting connect still needed it. */
  abandoned: boolean;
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
  | "issueComments";

/** The GraphQL reads; every other read is REST core. */
const isGraphqlRead = (what: WatchGithubRead): boolean =>
  what === "threads" ||
  what === "thread" ||
  what === "prComments" ||
  what === "user" ||
  what === "issue" ||
  what === "issueComments";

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
  if (err instanceof GithubAccountUnproven)
    return new WatchGithubError("identity");
  if (err instanceof GithubPrincipalChanged)
    return new WatchGithubError("account");
  // The review comment route is newer than some edges; an edge refusing a
  // discussion read is answered the same way, never by another route.
  if ((what === "comments" || graphql) && isGithubGatewayNotAllowed(err))
    return new WatchGithubError("unsupported");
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
                      : "identity",
    );
  if (err instanceof GithubHttpError) {
    if (
      err.status === 429 ||
      (err.status === 403 &&
        (reset !== undefined ||
          err.retryAt !== undefined ||
          /rate limit/i.test(err.responseText ?? "")))
    )
      return throttled(err.retryAt);
    if (
      err.status === 404 &&
      (what === "pull" || what === "reviews" || what === "comments")
    )
      return new WatchGithubError("notFound");
    // GitHub answers an unknown commit with 422 ("No commit found").
    if ((err.status === 404 || err.status === 422) && what === "checks")
      return new WatchGithubError("commitNotFound");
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
   * The batch's proof for `config`'s route, started by `owner/repo`, with
   * `waiter` among those waiting for it.
   */
  const proofFor = (
    owner: string,
    repo: string,
    config: GithubApiConfig,
    route: WatchGithubRoute,
    waiter: { demand: (() => void) | undefined },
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
      accountChanged: false,
      loginChanged: false,
      ci: new Map(),
      pulls: new WeakMap(),
      issues: new WeakMap(),
    };
    const routeCurrent = routeFence(owner, repo, config);
    // Needed while any waiting connect needs it. Once none does, it leaves
    // the batch before its refusal settles: a connect from then on starts a
    // new proof instead of sharing the abandoned one.
    const needed = () => {
      let gone: unknown;
      for (const { demand } of proof.waiting) {
        if (!demand) return;
        try {
          demand();
          return;
        } catch (error) {
          gone ??= error;
        }
      }
      proof.abandoned = true;
      const at = proofs.indexOf(proof);
      if (at >= 0) proofs.splice(at, 1);
      throw gone;
    };
    // Listed before its first guard can run, so an abandonment unlists it.
    proofs.push(proof);
    proof.promise = dispatch(
      config,
      () => {
        if (signal?.aborted) throw new WatchGithubError("aborted");
        if (!routeCurrent()) throw new WatchGithubError("changed");
      },
      "identity",
      (guard) =>
        readAuthenticatedAccount(
          config,
          requestSignal(signal, IDENTITY_READ_MS),
          guard,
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
      const waiter = { demand: connectOptions.demand };
      const proof = proofFor(owner, repo, pinned, route, waiter);
      const routeCurrent = routeFence(owner, repo, pinned);
      let binding: WatchGithubBinding;
      try {
        binding = await proof.promise;
      } catch (err) {
        // Abandoned unsent: this connect's own reason when it has one.
        if (proof.abandoned) waiter.demand?.();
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
        what: "threads" | "thread" | "prComments" | "user" | "issueComments",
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
      };
    },
  };
}
