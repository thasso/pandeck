/**
 * Which review discussion of one GitHub pull request an original inline
 * comment opened, and whether that discussion is resolved, proven from
 * GitHub GraphQL answers and nothing else: the reads live in `gitHosting.ts`
 * (`githubReviewThreadOfOriginal`, `githubReviewThreadResolved`).
 *
 * The lookup reads the pull request's review threads, at most 100 per page
 * and ten pages, keeping per thread only its node ID and its first comment's
 * numeric ID. Every page must name the same repository, pull request number
 * and node ID, the same total, a page length that total predicts and a fresh
 * continuation; the whole list must be read before any mapping is trusted,
 * and both thread IDs and original comment IDs must be unique. A comment
 * that is not a thread's first comment is never adopted, nor a reply's
 * parent. The state read is the exact `REVIEW_THREAD_OF` node read: only that
 * thread, of that pull request, with a literal boolean counts.
 *
 * No comment text, author, login, path, diff, URL or GitHub error text is
 * kept or passed on; refusals carry fixed texts. Thread IDs and cursors stay
 * with the caller and are never shown.
 */

/** At most this many review threads are read to find one original. */
const GITHUB_REVIEW_THREADS_MAX = 1_000;
const THREAD_PAGE_SIZE = 100;
/** The cursor length a continuation may carry; longer is not GitHub's. */
const CURSOR_MAX_CHARS = 512;
/** The gateway's node ID grammar (`gateway/githubApi.ts` `NODE_ID_RE`). */
const NODE_ID = /^[A-Za-z0-9_=+/-]{1,256}$/;
/** A canonical positive decimal: no sign, no leading zero, no exponent. */
const DECIMAL_ID = /^[1-9][0-9]{0,15}$/;

/**
 * The lookup document: one page of a pull request's review threads, each
 * with only its node ID and its first comment's ID and parent. Variables
 * exactly `{owner, name, number, after}`; `after` is null for the first page.
 * The gateway forwards it as a `repository` read (`graphql.query`).
 */
export const REVIEW_THREAD_ORIGINALS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) { nameWithOwner pullRequest(number: $number) {
      id number reviewThreads(first: 100, after: $after) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { id comments(first: 1) { nodes { fullDatabaseId replyTo { id } } } }
      }
    } }
  }`;

/**
 * Why a discussion read was refused. `evidence`: an answer does not prove
 * the list or the thread; `account`: made as another account than the one
 * the caller proved; `size`: more threads than a lookup reads; `original`:
 * the comment opens no discussion of this pull request (a reply, or a
 * comment GitHub does not list); `unavailable`: GitHub shows no such
 * thread, deleted or not visible; `throttled`: GitHub rate limited the read,
 * with `retryAt` from a valid `Retry-After` when it sent one. Fixed texts;
 * never GitHub's.
 */
export class GithubThreadRefusal extends Error {
  constructor(
    readonly kind:
      | "evidence"
      | "account"
      | "size"
      | "original"
      | "unavailable"
      | "throttled",
    readonly retryAt?: number,
  ) {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent answer for this review discussion."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : kind === "size"
            ? "This pull request has more review discussions than a check reads."
            : kind === "original"
              ? "The comment doesn't open a review discussion on this pull request."
              : kind === "unavailable"
                ? "GitHub doesn't show this review discussion."
                : "GitHub rate limited the read.",
    );
    this.name = "GithubThreadRefusal";
  }
}

/** The pull request a discussion read is for, as its lifecycle read proved it. */
export interface GithubThreadTarget {
  owner: string;
  repo: string;
  number: number;
  /** The pull request's node ID, from the same proof. */
  nodeId: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A GraphQL node ID the gateway forwards as a variable. */
export function isGithubThreadId(value: unknown): value is string {
  return typeof value === "string" && NODE_ID.test(value);
}

/** A positive GraphQL `Int` (32-bit), what a pull request number must be. */
export function isGithubGraphqlNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
  );
}

function namesRepository(
  value: unknown,
  target: Pick<GithubThreadTarget, "owner" | "repo">,
): boolean {
  return (
    typeof value === "string" &&
    value.toLowerCase() === `${target.owner}/${target.repo}`.toLowerCase()
  );
}

const RATE_LIMIT_TEXT = /rate limit/i;

/**
 * Whether a GraphQL `errors` value names a rate limit: a list with an error
 * object whose own `type` is GitHub's `RATE_LIMITED` or whose own `message`
 * names a rate limit. No other field counts. The one rule for an answer of
 * any status.
 */
export function githubGraphqlRateLimitedErrors(errors: unknown): boolean {
  return (
    Array.isArray(errors) &&
    errors.some((item) => {
      const error = record(item);
      return (
        error !== undefined &&
        (error.type === "RATE_LIMITED" ||
          (typeof error.message === "string" &&
            RATE_LIMIT_TEXT.test(error.message)))
      );
    })
  );
}

/**
 * Whether a refused GraphQL answer's whole text (`githubRequest`'s
 * `rateLimitedRefusal`, before its diagnostic copy is cut) is a JSON object
 * whose `errors` name a rate limit, as an HTTP 200 answer's would
 * ({@link githubGraphqlRateLimitedErrors}): structured evidence only, never words found
 * elsewhere in the text, which is parsed and dropped.
 */
export function githubGraphqlRateLimitedText(text: string): boolean {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  return githubGraphqlRateLimitedErrors(record(body)?.errors);
}

/**
 * What a GraphQL evidence read's envelope alone decides: an answer from
 * another account, a throttle (with `retryAt` when GitHub named a valid
 * one), or an answer that proves nothing. Each read refuses with its own
 * error type.
 */
export type GithubGraphqlRefuse = (
  kind: "evidence" | "account" | "throttled",
  retryAt?: number,
) => Error;

const threadRefuse: GithubGraphqlRefuse = (kind, retryAt) =>
  new GithubThreadRefusal(kind, retryAt);

/**
 * The `data` of one whole GraphQL answer, refused with `refuse`. An answer
 * with `errors` counts for nothing, partial data included: it is
 * `throttled` when an error is GitHub's `RATE_LIMITED` type or names a rate
 * limit, or when the answer itself reported an exhausted budget
 * (`exhausted`); else `evidence`. An answer without an object `data` is
 * `evidence`. GitHub's texts are only matched, never kept.
 */
export function githubGraphqlDataOr(
  body: unknown,
  exhausted: boolean,
  retryAt: number | undefined,
  refuse: GithubGraphqlRefuse,
): Record<string, unknown> {
  const answer = record(body);
  if (!answer) throw refuse("evidence");
  if (Object.hasOwn(answer, "errors")) {
    const limited = exhausted || githubGraphqlRateLimitedErrors(answer.errors);
    throw limited ? refuse("throttled", retryAt) : refuse("evidence");
  }
  const data = record(answer.data);
  if (!data) throw refuse("evidence");
  return data;
}

/**
 * {@link githubGraphqlDataOr} for a review discussion read: its refusals
 * are `GithubThreadRefusal`s.
 */
export function githubGraphqlData(
  body: unknown,
  exhausted: boolean,
  retryAt: number | undefined,
): Record<string, unknown> {
  return githubGraphqlDataOr(body, exhausted, retryAt, threadRefuse);
}

/** One page of the lookup, as `readPage` returns its `data`. */
interface ThreadPage {
  total: number;
  hasNextPage: boolean;
  endCursor: unknown;
  threads: { id: string; original: string }[];
}

function pageOf(
  data: Record<string, unknown>,
  target: GithubThreadTarget,
): ThreadPage {
  const refuse = () => new GithubThreadRefusal("evidence");
  const repository = record(data.repository);
  if (!repository || !namesRepository(repository.nameWithOwner, target))
    throw refuse();
  const pull = record(repository.pullRequest);
  if (!pull || pull.id !== target.nodeId || pull.number !== target.number)
    throw refuse();
  const list = record(pull.reviewThreads);
  const info = list ? record(list.pageInfo) : undefined;
  if (!list || !info) throw refuse();
  const total = list.totalCount;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
    throw refuse();
  // Over the bound: refuse before reading anything of it.
  if (total > GITHUB_REVIEW_THREADS_MAX) throw new GithubThreadRefusal("size");
  if (typeof info.hasNextPage !== "boolean" || !Array.isArray(list.nodes))
    throw refuse();
  if (list.nodes.length > THREAD_PAGE_SIZE) throw refuse();
  const threads = list.nodes.map((value) => {
    const thread = record(value);
    const comments = thread ? record(thread.comments) : undefined;
    const first =
      comments && Array.isArray(comments.nodes) && comments.nodes.length === 1
        ? record(comments.nodes[0])
        : undefined;
    if (
      !thread ||
      !isGithubThreadId(thread.id) ||
      !first ||
      typeof first.fullDatabaseId !== "string" ||
      !DECIMAL_ID.test(first.fullDatabaseId) ||
      !Number.isSafeInteger(Number(first.fullDatabaseId)) ||
      // A thread's first comment replies to nothing, explicitly.
      !Object.hasOwn(first, "replyTo") ||
      first.replyTo !== null
    )
      throw refuse();
    return { id: thread.id, original: first.fullDatabaseId };
  });
  return {
    total,
    hasNextPage: info.hasNextPage,
    endCursor: info.endCursor,
    threads,
  };
}

/**
 * The node ID of the review thread `rootCommentId` opens on `target`, read
 * with `readPage` (its `after`: null, then each page's end cursor) one page
 * at a time, at most ten. A failure, refusal or throw of `readPage` leaves
 * every later page unsent and reaches the caller unchanged. The whole list
 * is read and checked before the answer counts, even when the comment was
 * on an early page; a page short of, or past, what the total predicts, a
 * changed total, a continuation that contradicts the count, a missing,
 * oversized or repeated cursor, a duplicate thread or original, or any
 * malformed thread refuses it (`evidence`), as does any page of another
 * repository or pull request. More than 1,000 threads refuse it on the
 * first page (`size`), an empty list or one without the comment as `original`.
 */
export async function findGithubReviewThreadOfOriginal(
  readPage: (after: string | null) => Promise<Record<string, unknown>>,
  target: GithubThreadTarget,
  rootCommentId: number,
): Promise<string> {
  const refuse = () => new GithubThreadRefusal("evidence");
  const root = String(rootCommentId);
  const threadIds = new Set<string>();
  const byOriginal = new Map<string, string>();
  const cursors = new Set<string>();
  let total: number | undefined;
  let after: string | null = null;
  const pagesMax = GITHUB_REVIEW_THREADS_MAX / THREAD_PAGE_SIZE;
  for (let read = 0; read < pagesMax; read++) {
    const page = pageOf(await readPage(after), target);
    if (total !== undefined && page.total !== total) throw refuse();
    total = page.total;
    const left = total - threadIds.size;
    if (page.threads.length !== Math.min(THREAD_PAGE_SIZE, left))
      throw refuse();
    for (const thread of page.threads) {
      if (threadIds.has(thread.id) || byOriginal.has(thread.original))
        throw refuse();
      threadIds.add(thread.id);
      byOriginal.set(thread.original, thread.id);
    }
    const more = threadIds.size < total;
    if (page.hasNextPage !== more) throw refuse();
    if (!more) {
      const threadId = byOriginal.get(root);
      if (threadId === undefined) throw new GithubThreadRefusal("original");
      return threadId;
    }
    const cursor = page.endCursor;
    if (
      typeof cursor !== "string" ||
      cursor.length === 0 ||
      cursor.length > CURSOR_MAX_CHARS ||
      cursors.has(cursor)
    )
      throw refuse();
    cursors.add(cursor);
    after = cursor;
  }
  // Ten full pages already cover the bound; a list still going on is no
  // list a total of at most 1,000 allows.
  throw refuse();
}

/**
 * Whether the review thread `threadId` of `target` is resolved, from the
 * `data` of one `REVIEW_THREAD_OF` answer: the node must be a
 * `PullRequestReviewThread` with exactly that ID (case-sensitive), of that
 * pull request number in that repository (ignoring case), with a literal
 * boolean `isResolved`. A null node is `unavailable`; anything else
 * missing, foreign or malformed is `evidence`. Never `false` by default.
 */
export function githubReviewThreadResolution(
  data: Record<string, unknown>,
  target: Pick<GithubThreadTarget, "owner" | "repo" | "number">,
  threadId: string,
): boolean {
  if (!Object.hasOwn(data, "node")) throw new GithubThreadRefusal("evidence");
  if (data.node === null) throw new GithubThreadRefusal("unavailable");
  const node = record(data.node);
  const pull = node ? record(node.pullRequest) : undefined;
  const repository = pull ? record(pull.repository) : undefined;
  if (
    !node ||
    node.__typename !== "PullRequestReviewThread" ||
    node.id !== threadId ||
    !pull ||
    pull.number !== target.number ||
    !repository ||
    !namesRepository(repository.nameWithOwner, target) ||
    typeof node.isResolved !== "boolean"
  )
    throw new GithubThreadRefusal("evidence");
  return node.isResolved;
}
