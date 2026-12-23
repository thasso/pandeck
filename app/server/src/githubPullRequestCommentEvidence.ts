/**
 * The general comments of one GitHub pull request, and the account one
 * GitHub username names, proven from GitHub GraphQL answers and nothing
 * else: the reads live in `gitHosting.ts` (`githubPullRequestComments`,
 * `githubUserAccountId`).
 *
 * A general comment is an entry of `PullRequest.comments`: the pull
 * request's conversation timeline, never an inline review comment, a review
 * or a reply's parent. The list is read at most 100 per page and ten pages,
 * keeping per comment only its numeric ID, its creation time and who wrote
 * it: a User's numeric account ID, a Bot, or neither. Every page must name
 * the same repository (ignoring case), pull request number and node ID, the
 * same total, a page length that total predicts and a fresh continuation;
 * the whole list must be read before any of it counts, and comment IDs must
 * be unique. More than 1,000 comments refuse the list on the first page.
 * The pages are separate reads, not one snapshot: a comment created, deleted
 * or hidden between two of them makes the pages disagree and refuses the
 * list, or is simply seen or not seen by this walk. An issue's comment list
 * (`githubIssueCommentEvidence.ts`) walks its connection by the same rules
 * (`collectGithubCommentConnection`), with its own owner checks and refusals.
 *
 * Only GitHub's own `Bot` type makes an author a bot, never a login pattern;
 * a User's automation is a User. A missing author (a deleted account) or a
 * User without an account ID is neither a User nor a Bot, as is any other
 * actor type.
 *
 * The username read takes GitHub's exact `user` answer: the same login
 * ignoring ASCII case and a positive account ID. GitHub naming no such user
 * is `noUser`; the checking account's own ID is `self`.
 *
 * No comment text, URL, login, node ID, cursor or GitHub error text is kept
 * or passed on; refusals carry fixed texts.
 */
import { WATCH_USER_LOGIN } from "./githubGraphqlDocuments.ts";
import { githubTimestampMs } from "./githubPullRequestLifecycle.ts";
import {
  githubGraphqlDataOr,
  githubGraphqlRateLimitedErrors,
  type GithubGraphqlRefuse,
  type GithubThreadTarget,
} from "./githubThreadResolutionEvidence.ts";

/** At most this many comments of one list are read. */
const GITHUB_COMMENTS_MAX = 1_000;
const COMMENT_PAGE_SIZE = 100;
/** The cursor length a continuation may carry; longer is not GitHub's. */
const CURSOR_MAX_CHARS = 512;
/** A canonical positive decimal: no sign, no leading zero, no exponent. */
const DECIMAL_ID = /^[1-9][0-9]{0,15}$/;
const MAX_SAFE_DECIMAL = String(Number.MAX_SAFE_INTEGER);
/** A GraphQL type name, as `__typename` writes one. */
const TYPE_NAME = /^[_A-Za-z][_0-9A-Za-z]{0,99}$/;

/**
 * The list document: one page of a pull request's general comments, each
 * with only its ID, creation time and author's type (and a User's account
 * ID). Variables exactly `{owner, name, number, after}`; `after` is null for
 * the first page. The gateway forwards it as a `repository` read
 * (`graphql.query`).
 */
export const PULL_REQUEST_COMMENTS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) { nameWithOwner pullRequest(number: $number) {
      id number comments(first: 100, after: $after) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { fullDatabaseId createdAt author { __typename ... on User { databaseId } } }
      }
    } }
  }`;

/**
 * Why a comment list or username read was refused. `evidence`: an answer
 * does not prove the list or the user; `account`: made as another account
 * than the one the caller proved; `size`: more comments than a read takes;
 * `throttled`: GitHub rate limited the read, with `retryAt` from a valid
 * `Retry-After` when it sent one; `noUser`: GitHub has no user by that name;
 * `self`: the name is the checking account's own. Fixed texts; never
 * GitHub's.
 */
export class GithubCommentRefusal extends Error {
  constructor(
    readonly kind:
      "evidence" | "account" | "size" | "throttled" | "noUser" | "self",
    readonly retryAt?: number,
  ) {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent answer for this pull request's comments or username."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : kind === "size"
            ? "This pull request has more comments than a check reads."
            : kind === "noUser"
              ? "GitHub has no user with this username."
              : kind === "self"
                ? "This username is the checking account's own."
                : "GitHub rate limited the read.",
    );
    this.name = "GithubCommentRefusal";
  }
}

/** The refusal of a comment list or username read's envelope. */
export const githubCommentRefuse: GithubGraphqlRefuse = (kind, retryAt) =>
  new GithubCommentRefusal(kind, retryAt);

/**
 * Who wrote a comment: a User with a numeric account ID, GitHub's `Bot`
 * type, or anything else (no author, a User without an ID, another actor).
 */
type GithubCommentAuthor =
  { kind: "user"; accountId: number } | { kind: "bot" } | { kind: "other" };

/** One general comment as a check keeps it, transiently. */
export interface GithubPullRequestComment {
  /** GitHub's numeric comment ID (`fullDatabaseId`), a positive safe integer. */
  id: number;
  /** Creation time, epoch ms. */
  createdAt: number;
  author: GithubCommentAuthor;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const positiveSafe = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * A comment ID as GitHub's `BigInt` scalar writes it: a canonical positive
 * decimal string within the safe integer range, checked as text before it
 * is parsed.
 */
function commentIdOf(value: unknown): number | undefined {
  if (typeof value !== "string" || !DECIMAL_ID.test(value)) return undefined;
  if (
    value.length === MAX_SAFE_DECIMAL.length
      ? value > MAX_SAFE_DECIMAL
      : value.length > MAX_SAFE_DECIMAL.length
  )
    return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

/**
 * The author of a comment node, which must carry `author` explicitly: null
 * is `other`; an actor needs a type name, and a User its selected
 * `databaseId`, a positive safe integer or null (`other`). Only a User has
 * that field: another type carrying it contradicts the query. Anything else
 * is `refuse("evidence")`.
 */
function authorOf(
  node: Record<string, unknown>,
  refuse: GithubCommentListRefuse,
): GithubCommentAuthor {
  if (!Object.hasOwn(node, "author")) throw refuse("evidence");
  if (node.author === null) return { kind: "other" };
  const author = record(node.author);
  const type = author?.__typename;
  if (!author || typeof type !== "string" || !TYPE_NAME.test(type))
    throw refuse("evidence");
  const hasId = Object.hasOwn(author, "databaseId");
  if (type !== "User") {
    if (hasId) throw refuse("evidence");
    return type === "Bot" ? { kind: "bot" } : { kind: "other" };
  }
  if (!hasId) throw refuse("evidence");
  if (author.databaseId === null) return { kind: "other" };
  if (!positiveSafe(author.databaseId)) throw refuse("evidence");
  return { kind: "user", accountId: author.databaseId };
}

function commentOf(
  value: unknown,
  refuse: GithubCommentListRefuse,
): GithubPullRequestComment {
  const node = record(value);
  if (!node) throw refuse("evidence");
  const id = commentIdOf(node.fullDatabaseId);
  const createdAt =
    typeof node.createdAt === "string"
      ? githubTimestampMs(node.createdAt)
      : NaN;
  if (id === undefined || !Number.isSafeInteger(createdAt) || createdAt < 0)
    throw refuse("evidence");
  return { id, createdAt, author: authorOf(node, refuse) };
}

/**
 * Who refuses a comment list's own evidence: a page that does not prove the
 * list (`evidence`) or a list longer than a read takes (`size`). Each list
 * refuses with its own error type.
 */
export type GithubCommentListRefuse = (kind: "evidence" | "size") => Error;

/** One page of the list, as `readPage` returns its `data`. */
interface CommentPage {
  total: number;
  hasNextPage: boolean;
  endCursor: unknown;
  nodes: unknown[];
}

/** One `comments` connection, its owner already proven by the caller. */
function connectionPageOf(
  connection: unknown,
  refuse: GithubCommentListRefuse,
): CommentPage {
  const list = record(connection);
  const info = list ? record(list.pageInfo) : undefined;
  if (!list || !info) throw refuse("evidence");
  const total = list.totalCount;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
    throw refuse("evidence");
  // Over the bound: refuse before reading anything of it.
  if (total > GITHUB_COMMENTS_MAX) throw refuse("size");
  if (typeof info.hasNextPage !== "boolean" || !Array.isArray(list.nodes))
    throw refuse("evidence");
  if (list.nodes.length > COMMENT_PAGE_SIZE) throw refuse("evidence");
  return {
    total,
    hasNextPage: info.hasNextPage,
    endCursor: info.endCursor,
    nodes: list.nodes,
  };
}

/**
 * Every comment of one `comments(first: 100, after: $after)` connection, in
 * GitHub's order, read with `readPage` (its `after`: null, then each page's
 * end cursor) one page at a time, at most ten. `connectionOf` proves each
 * page's owner (its repository, number and node) and returns the page's
 * connection, or throws: its throw, like a failure, refusal or throw of
 * `readPage`, leaves every later page unsent and reaches the caller
 * unchanged. Each page must carry the first page's total, exactly as many
 * comments as that total leaves (at most 100), a `hasNextPage` that says
 * whether any are left, and for a continuation a nonblank cursor of at most
 * 512 characters not seen before; a duplicate or malformed comment refuses
 * the list (`refuse("evidence")`), as does any other page. More than 1,000
 * comments refuse it on the first page (`refuse("size")`). The list ends
 * where the total does, a multiple of 100 included, so no eleventh page is
 * ever read.
 */
export async function collectGithubCommentConnection(
  readPage: (after: string | null) => Promise<Record<string, unknown>>,
  connectionOf: (data: Record<string, unknown>) => unknown,
  refuse: GithubCommentListRefuse,
): Promise<GithubPullRequestComment[]> {
  const comments: GithubPullRequestComment[] = [];
  const ids = new Set<number>();
  const cursors = new Set<string>();
  let total: number | undefined;
  let after: string | null = null;
  const pagesMax = GITHUB_COMMENTS_MAX / COMMENT_PAGE_SIZE;
  for (let read = 0; read < pagesMax; read++) {
    const page = connectionPageOf(connectionOf(await readPage(after)), refuse);
    if (total !== undefined && page.total !== total) throw refuse("evidence");
    total = page.total;
    const left = total - comments.length;
    if (page.nodes.length !== Math.min(COMMENT_PAGE_SIZE, left))
      throw refuse("evidence");
    for (const node of page.nodes) {
      const comment = commentOf(node, refuse);
      if (ids.has(comment.id)) throw refuse("evidence");
      ids.add(comment.id);
      comments.push(comment);
    }
    const more = comments.length < total;
    if (page.hasNextPage !== more) throw refuse("evidence");
    if (!more) return comments;
    const cursor = page.endCursor;
    if (
      typeof cursor !== "string" ||
      cursor.trim().length === 0 ||
      cursor.length > CURSOR_MAX_CHARS ||
      cursors.has(cursor)
    )
      throw refuse("evidence");
    cursors.add(cursor);
    after = cursor;
  }
  // Ten full pages already cover the bound; a list still going on is no
  // list a total of at most 1,000 allows.
  throw refuse("evidence");
}

const pullRequestListRefuse: GithubCommentListRefuse = (kind) =>
  new GithubCommentRefusal(kind);

/**
 * Every general comment of `target`, read and checked as
 * {@link collectGithubCommentConnection} reads one connection. Each page
 * must also name the repository (ignoring case), pull request number and
 * node ID of `target`; any other page refuses the list (`evidence`).
 */
export async function collectGithubPullRequestComments(
  readPage: (after: string | null) => Promise<Record<string, unknown>>,
  target: GithubThreadTarget,
): Promise<GithubPullRequestComment[]> {
  return collectGithubCommentConnection(
    readPage,
    (data) => {
      const refuse = () => new GithubCommentRefusal("evidence");
      const repository = record(data.repository);
      if (
        !repository ||
        typeof repository.nameWithOwner !== "string" ||
        repository.nameWithOwner.toLowerCase() !==
          `${target.owner}/${target.repo}`.toLowerCase()
      )
        throw refuse();
      const pull = record(repository.pullRequest);
      if (!pull || pull.id !== target.nodeId || pull.number !== target.number)
        throw refuse();
      return pull.comments;
    },
    pullRequestListRefuse,
  );
}

/**
 * GitHub's answer for a username it does not know: `user` null beside only
 * `NOT_FOUND` errors on the `user` field, nothing else.
 */
function namesNoUser(answer: Record<string, unknown>): boolean {
  const data = record(answer.data);
  const errors = answer.errors;
  return (
    data !== undefined &&
    Object.keys(data).length === 1 &&
    data.user === null &&
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((item) => {
      const error = record(item);
      return (
        error !== undefined &&
        error.type === "NOT_FOUND" &&
        Array.isArray(error.path) &&
        error.path.length === 1 &&
        error.path[0] === "user"
      );
    })
  );
}

/**
 * The account ID `login` names, from one whole `WATCH_USER` answer. A rate
 * limit (an error of GitHub's `RATE_LIMITED` type or naming a rate limit,
 * or an exhausted budget beside any error) is `throttled`; GitHub naming no
 * such user, by a null `user` alone or beside only `NOT_FOUND` errors on
 * that field, is `noUser`; any other error, partial data included, is
 * `evidence`. `login` and the user's login must both be of the
 * `WATCH_USER_LOGIN` grammar and equal ignoring ASCII case, the user's
 * `databaseId` a positive safe integer; anything else is `evidence`.
 * `selfAccountId`'s own ID is `self`.
 */
export function githubUserAccountOf(
  body: unknown,
  exhausted: boolean,
  retryAt: number | undefined,
  login: string,
  selfAccountId: number,
): number {
  const answer = record(body);
  if (answer && Object.hasOwn(answer, "errors")) {
    if (exhausted || githubGraphqlRateLimitedErrors(answer.errors))
      throw new GithubCommentRefusal("throttled", retryAt);
    if (namesNoUser(answer)) throw new GithubCommentRefusal("noUser");
  }
  const data = githubGraphqlDataOr(
    body,
    exhausted,
    retryAt,
    githubCommentRefuse,
  );
  if (!Object.hasOwn(data, "user")) throw new GithubCommentRefusal("evidence");
  if (data.user === null) throw new GithubCommentRefusal("noUser");
  const user = record(data.user);
  // Both logins of the ASCII grammar: `toLowerCase` then folds ASCII only.
  if (
    !WATCH_USER_LOGIN.test(login) ||
    !user ||
    typeof user.login !== "string" ||
    !WATCH_USER_LOGIN.test(user.login) ||
    user.login.toLowerCase() !== login.toLowerCase() ||
    !positiveSafe(user.databaseId)
  )
    throw new GithubCommentRefusal("evidence");
  if (user.databaseId === selfAccountId) throw new GithubCommentRefusal("self");
  return user.databaseId;
}
