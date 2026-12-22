/**
 * The outstanding review requests of one GitHub repository's open pull
 * requests, and the viewer's visible team memberships, proven from GitHub
 * answers and nothing else: the reads live in `gitHosting.ts`
 * (`githubReviewRequestRepository`, `githubReviewRequests`,
 * `githubTeamMembership`).
 *
 * The repository preview asks only the repository's node ID and name. The
 * scan is rooted at the repository: open pull requests oldest first, 100
 * per page and at most ten pages, each with its complete inline list of at
 * most 100 review requests. Every page must name exactly the requested
 * repository (ignoring ASCII case) with one bounded node ID, the pinned one
 * when the caller has a pin, proven before any later page is asked for.
 * Only a whole scan counts: one total, exact page lengths, fresh cursors,
 * literal `OPEN`, distinct pull request node IDs and numbers, distinct
 * request node IDs, and every inner list complete on its page. More than
 * 1,000 open pull requests are refused on the first page, a pull request
 * with more than 100 requests as soon as it is seen.
 *
 * A requested reviewer is a User or a Team by GitHub's type name and
 * positive numeric `databaseId`, never by login, slug or a number alone:
 * user 7 and team 7 are different reviewers. GitHub's `Bot` and `Mannequin`
 * are reviewers that never match; a missing reviewer or any other type
 * proves nothing.
 *
 * Team membership is one REST `/user/teams?per_page=100` page: a complete
 * array of distinct positive numeric team IDs. A next page in any form, or
 * 100 rows or more, is refused, since no second page is read. The result is
 * opaque: it answers whether one team ID is visible to the viewer and holds
 * no names, slugs, organizations or records.
 *
 * No title, author, body, URL, login, slug, cursor or GitHub error text is
 * asked for, kept or passed on; refusals carry fixed texts. Node IDs stay
 * with trusted internal callers and are never shown.
 */
import {
  isGithubGraphqlNumber,
  isGithubThreadId,
  type GithubGraphqlRefuse,
} from "./githubThreadResolutionEvidence.ts";

/**
 * The preview document: the repository's node ID and name, nothing else.
 * Variables exactly `{owner, name}`. The gateway forwards it as a
 * `repository` read (`graphql.query`).
 */
export const GITHUB_REVIEW_REQUEST_REPOSITORY =
  "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id nameWithOwner}}";

/**
 * The scan document: the repository's proof and one page of its open pull
 * requests, oldest first, each with its node ID, number, state and complete
 * review request list (request node ID and reviewer type, a User's or
 * Team's numeric ID). Variables exactly `{owner, name, after}`; `after` is
 * null for the first page. The gateway forwards it as a `repository` read
 * (`graphql.query`).
 */
export const GITHUB_REVIEW_REQUESTS =
  "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){id nameWithOwner pullRequests(states:[OPEN],first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id number state reviewRequests(first:100){totalCount pageInfo{hasNextPage} nodes{id requestedReviewer{__typename ... on User{databaseId} ... on Team{databaseId}}}}}}}}";

/** At most this many open pull requests are scanned. */
const GITHUB_REVIEW_REQUEST_PULLS_MAX = 1_000;
/** At most this many review requests of one pull request are read. */
const GITHUB_REVIEW_REQUESTS_PER_PULL_MAX = 100;
/** Fewer visible teams than this are read; this many or more are refused. */
const GITHUB_TEAMS_PAGE = 100;

const PULL_PAGE_SIZE = 100;
const PAGES_MAX = GITHUB_REVIEW_REQUEST_PULLS_MAX / PULL_PAGE_SIZE;
/** The cursor length a continuation may carry; longer is not GitHub's. */
const CURSOR_MAX_CHARS = 512;
/** A GraphQL type name, as `__typename` writes one. */
const TYPE_NAME = /^[_A-Za-z][_0-9A-Za-z]{0,99}$/;

/**
 * Why a repository preview or review request scan was refused.
 * `evidence`: the answers do not prove the repository or a whole scan
 * (missing, not visible, renamed, malformed, inconsistent or with GraphQL
 * errors); `account`: made as another account than the one the caller
 * proved; `throttled`: GitHub rate limited the read, with `retryAt` from a
 * valid `Retry-After` when it sent one; `repository`: the repository's node
 * ID is not the pinned one; `pullLimit`: more open pull requests than a scan
 * reads; `requestLimit`: a pull request with more review requests than a
 * scan reads. Fixed texts; never GitHub's.
 */
export class GithubReviewRequestRefusal extends Error {
  constructor(
    readonly kind:
      | "evidence"
      | "account"
      | "throttled"
      | "repository"
      | "pullLimit"
      | "requestLimit",
    readonly retryAt?: number,
  ) {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent answer for this repository's review requests."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : kind === "repository"
            ? "This repository isn't the one the check was pinned to."
            : kind === "pullLimit"
              ? "This repository has more open pull requests than a check reads."
              : kind === "requestLimit"
                ? "A pull request has more review requests than a check reads."
                : "GitHub rate limited the read.",
    );
    this.name = "GithubReviewRequestRefusal";
  }
}

/** The refusal of a preview or scan page's envelope. */
export const githubReviewRequestRefuse: GithubGraphqlRefuse = (kind, retryAt) =>
  new GithubReviewRequestRefusal(kind, retryAt);

/**
 * Why a team membership read was refused. `evidence`: the answer is not a
 * complete list of distinct positive team IDs; `account`: made as another
 * account than the one the caller proved; `size`: a next page, or a page
 * of 100 teams or more, which one read cannot prove complete. Fixed texts;
 * never GitHub's.
 */
export class GithubTeamMembershipRefusal extends Error {
  constructor(readonly kind: "evidence" | "account" | "size") {
    super(
      kind === "evidence"
        ? "GitHub didn't return a usable list of the connected account's teams."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : "The connected account belongs to more teams than a check reads.",
    );
    this.name = "GithubTeamMembershipRefusal";
  }
}

/** The repository a preview or scan reads, with an optional pin. */
export interface GithubReviewRequestTarget {
  owner: string;
  repo: string;
  /** The repository node ID an earlier proof returned. */
  repositoryNodeId?: string;
}

/**
 * Who a review request asks: a User or Team by numeric ID, or a reviewer
 * that never matches (GitHub's `Bot` or `Mannequin`).
 */
type GithubRequestedReviewer =
  | { kind: "user"; id: number }
  | { kind: "team"; id: number }
  | { kind: "other" };

/** One outstanding review request, transiently. */
interface GithubReviewRequest {
  /** GitHub's node ID of the request: opaque, never shown. */
  id: string;
  reviewer: GithubRequestedReviewer;
}

/** One open pull request's outstanding review requests, transiently. */
interface GithubReviewRequestPull {
  number: number;
  requests: GithubReviewRequest[];
}

/** One whole scan, transiently; never stored or shown as it is. */
export interface GithubReviewRequestScan {
  /** GitHub's node ID of the repository: an opaque pin, never shown. */
  repositoryNodeId: string;
  /** Every open pull request, in GitHub's order (oldest first). */
  pulls: GithubReviewRequestPull[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const positiveSafe = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const countOf = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Lowercases ASCII letters only: no other character folds into one. */
const asciiLower = (text: string): string =>
  text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The repository's node ID from one page's `data.repository`: exactly
 * `owner/repo` ignoring ASCII case, with a node ID of the gateway's grammar.
 * Anything else is `evidence`; the pin is the caller's to compare.
 */
function repositoryOf(
  data: Record<string, unknown>,
  target: GithubReviewRequestTarget,
): string {
  const repository = record(data.repository);
  if (
    !repository ||
    typeof repository.nameWithOwner !== "string" ||
    asciiLower(repository.nameWithOwner) !==
      asciiLower(`${target.owner}/${target.repo}`) ||
    !isGithubThreadId(repository.id)
  )
    throw new GithubReviewRequestRefusal("evidence");
  return repository.id;
}

/**
 * The repository's node ID from the `data` of one whole
 * {@link GITHUB_REVIEW_REQUEST_REPOSITORY} answer without `errors`
 * (`githubGraphqlDataOr`): exactly `target`'s repository, ignoring ASCII
 * case, with a node ID of the gateway's grammar; with a pin, only that node
 * (`repository`). A missing, renamed or malformed repository is `evidence`.
 */
export function githubReviewRequestRepositoryOf(
  data: Record<string, unknown>,
  target: GithubReviewRequestTarget,
): string {
  const id = repositoryOf(data, target);
  if (target.repositoryNodeId !== undefined && id !== target.repositoryNodeId)
    throw new GithubReviewRequestRefusal("repository");
  return id;
}

/**
 * A requested reviewer node, which must carry `requestedReviewer`
 * explicitly with a type name. A User or Team needs its selected
 * `databaseId`, a positive safe integer; `Bot` and `Mannequin` are `other`
 * and must not carry one. Null, any other type or a contradicting field is
 * `evidence`.
 */
function reviewerOf(node: Record<string, unknown>): GithubRequestedReviewer {
  const refuse = () => new GithubReviewRequestRefusal("evidence");
  if (!Object.hasOwn(node, "requestedReviewer")) throw refuse();
  const reviewer = record(node.requestedReviewer);
  const type = reviewer?.__typename;
  if (!reviewer || typeof type !== "string" || !TYPE_NAME.test(type))
    throw refuse();
  const hasId = Object.hasOwn(reviewer, "databaseId");
  if (type === "User" || type === "Team") {
    if (!hasId || !positiveSafe(reviewer.databaseId)) throw refuse();
    return { kind: type === "User" ? "user" : "team", id: reviewer.databaseId };
  }
  if ((type === "Bot" || type === "Mannequin") && !hasId)
    return { kind: "other" };
  throw refuse();
}

/**
 * One pull request node: a node ID of the gateway's grammar, a GraphQL
 * `Int` number, literal `OPEN`, and a complete `reviewRequests` list (its
 * total at most 100, `requestLimit` otherwise; exactly that many nodes and
 * no next page, `evidence` otherwise). Request node IDs must be new across
 * the whole scan (`requestIds`).
 */
function pullOf(
  value: unknown,
  requestIds: Set<string>,
): GithubReviewRequestPull & { nodeId: string } {
  const refuse = () => new GithubReviewRequestRefusal("evidence");
  const node = record(value);
  if (
    !node ||
    !isGithubThreadId(node.id) ||
    !isGithubGraphqlNumber(node.number) ||
    node.state !== "OPEN"
  )
    throw refuse();
  const list = record(node.reviewRequests);
  const info = list ? record(list.pageInfo) : undefined;
  if (!list || !info || !countOf(list.totalCount)) throw refuse();
  if (list.totalCount > GITHUB_REVIEW_REQUESTS_PER_PULL_MAX)
    throw new GithubReviewRequestRefusal("requestLimit");
  if (
    info.hasNextPage !== false ||
    !Array.isArray(list.nodes) ||
    list.nodes.length !== list.totalCount
  )
    throw refuse();
  const requests: GithubReviewRequest[] = [];
  for (const item of list.nodes) {
    const request = record(item);
    if (!request || !isGithubThreadId(request.id) || requestIds.has(request.id))
      throw refuse();
    requestIds.add(request.id);
    requests.push({ id: request.id, reviewer: reviewerOf(request) });
  }
  return { nodeId: node.id, number: node.number, requests };
}

/**
 * Every open pull request of `target` with its review requests, read with
 * `readPage` (the `data` of one whole {@link GITHUB_REVIEW_REQUESTS}
 * answer without `errors`; its `after`: null, then each page's end cursor)
 * one page at a time, at most ten.
 *
 * Each page must first name `target`'s repository with one node ID
 * (`evidence` otherwise): with a pin, exactly that node on every page
 * (`repository`); without one, the first page's node on every later page
 * (`evidence`). Its pull request connection must carry the first page's
 * total, at most 1,000 (`pullLimit`, on the first page before any pull
 * request is parsed), exactly as many pull requests as that total leaves
 * (at most 100), a `hasNextPage` that says whether any are left and, for a
 * continuation, a nonblank cursor of at most 512 characters not seen
 * before. Pull request node IDs, numbers and request node IDs are distinct
 * across the scan. Anything else refuses the scan.
 *
 * A failure, refusal or throw of `readPage`, or a refused page, leaves
 * every later page unsent and reaches the caller unchanged. Only a whole
 * scan is returned, never part of one; an empty repository is a whole
 * scan.
 */
export async function collectGithubReviewRequests(
  readPage: (after: string | null) => Promise<Record<string, unknown>>,
  target: GithubReviewRequestTarget,
): Promise<GithubReviewRequestScan> {
  const refuse = () => new GithubReviewRequestRefusal("evidence");
  const pulls: GithubReviewRequestPull[] = [];
  const pullIds = new Set<string>();
  const numbers = new Set<number>();
  const requestIds = new Set<string>();
  const cursors = new Set<string>();
  let repositoryNodeId = target.repositoryNodeId;
  let total: number | undefined;
  let after: string | null = null;
  for (let read = 0; read < PAGES_MAX; read++) {
    const data = await readPage(after);
    const id = repositoryOf(data, target);
    if (repositoryNodeId === undefined) repositoryNodeId = id;
    else if (id !== repositoryNodeId)
      throw target.repositoryNodeId !== undefined
        ? new GithubReviewRequestRefusal("repository")
        : refuse();
    const list = record(record(data.repository)?.pullRequests);
    const info = list ? record(list.pageInfo) : undefined;
    if (!list || !info || !countOf(list.totalCount)) throw refuse();
    // Over the bound: refuse before reading anything of it.
    if (list.totalCount > GITHUB_REVIEW_REQUEST_PULLS_MAX)
      throw new GithubReviewRequestRefusal("pullLimit");
    if (total !== undefined && list.totalCount !== total) throw refuse();
    total = list.totalCount;
    if (
      typeof info.hasNextPage !== "boolean" ||
      !Array.isArray(list.nodes) ||
      list.nodes.length !== Math.min(PULL_PAGE_SIZE, total - pulls.length)
    )
      throw refuse();
    for (const item of list.nodes) {
      const { nodeId, ...pull } = pullOf(item, requestIds);
      if (pullIds.has(nodeId) || numbers.has(pull.number)) throw refuse();
      pullIds.add(nodeId);
      numbers.add(pull.number);
      pulls.push(pull);
    }
    const more = pulls.length < total;
    if (info.hasNextPage !== more) throw refuse();
    if (!more) return { repositoryNodeId, pulls };
    const cursor = info.endCursor;
    if (
      typeof cursor !== "string" ||
      cursor.trim().length === 0 ||
      cursor.length > CURSOR_MAX_CHARS ||
      cursors.has(cursor)
    )
      throw refuse();
    cursors.add(cursor);
    after = cursor;
  }
  // Ten full pages already cover the bound; a scan still going on is no
  // scan a total of at most 1,000 allows.
  throw refuse();
}

/**
 * The viewer's visible team memberships: whether a numeric team ID is one
 * of them, and nothing else. Only {@link githubTeamMembershipOf} makes one;
 * it holds no names, slugs, organizations or records, serializes to `{}`
 * and is never kept past the check that read it.
 */
class TeamMembership {
  readonly #ids: ReadonlySet<number>;
  constructor(ids: ReadonlySet<number>) {
    this.#ids = ids;
  }
  /** Whether the viewer is visibly a member of team `teamId`. */
  has(teamId: number): boolean {
    return this.#ids.has(teamId);
  }
}

export type GithubTeamMembership = TeamMembership;

/**
 * The viewer's team memberships from one `GET /user/teams?per_page=100`
 * answer: a `200` (a same-account revalidation counts as one) whose body is
 * an array of fewer than 100 objects, each with a distinct positive safe
 * integer `id`, and no next page in any form. A next page or 100 rows or
 * more are `size`; anything else is `evidence`. An empty array is a whole,
 * empty membership. Only the IDs are read; every other field is ignored.
 */
export function githubTeamMembershipOf(
  status: number,
  data: unknown,
  advertisesNext: boolean,
): GithubTeamMembership {
  const refuse = () => new GithubTeamMembershipRefusal("evidence");
  if (status !== 200 || !Array.isArray(data)) throw refuse();
  if (advertisesNext || data.length >= GITHUB_TEAMS_PAGE)
    throw new GithubTeamMembershipRefusal("size");
  const ids = new Set<number>();
  for (const item of data) {
    const id = record(item)?.id;
    if (!positiveSafe(id) || ids.has(id)) throw refuse();
    ids.add(id);
  }
  return new TeamMembership(ids);
}

/** Whose review requests count: the viewer's own, their teams', or both. */
type GithubReviewRecipient = "me" | "teams" | "both";

/**
 * The viewer a scan is matched for: their proven numeric account ID and,
 * for a choice that includes teams, their proven team membership. Me needs
 * no membership.
 */
type GithubReviewRequestViewer =
  | { recipient: "me"; accountId: number }
  | {
      recipient: Exclude<GithubReviewRecipient, "me">;
      accountId: number;
      membership: GithubTeamMembership;
    };

/** One pull request's matching request IDs, sorted. */
interface GithubReviewRequestMatch {
  number: number;
  requestIds: string[];
}

/**
 * The review requests of `scan` that ask `viewer`: a User request by the
 * viewer's numeric account ID unless the choice is teams only, a Team
 * request by a team the membership holds unless the choice is me only;
 * never a Bot or Mannequin, never a User by a team's ID or a Team by the
 * viewer's. Pull requests with at least one match, ascending by number,
 * each with its matching request IDs in code unit order. A viewer without
 * a positive account ID, or a team choice without a membership this module
 * made, throws before anything is matched.
 */
export function githubReviewRequestMatches(
  scan: GithubReviewRequestScan,
  viewer: GithubReviewRequestViewer,
): GithubReviewRequestMatch[] {
  if (!positiveSafe(viewer.accountId))
    throw new TypeError("A review request viewer needs a numeric account ID.");
  const membership = viewer.recipient === "me" ? undefined : viewer.membership;
  if (viewer.recipient !== "me" && !(membership instanceof TeamMembership))
    throw new TypeError("A team review request choice needs its membership.");
  const qualifies = ({ reviewer }: GithubReviewRequest): boolean =>
    reviewer.kind === "user"
      ? viewer.recipient !== "teams" && reviewer.id === viewer.accountId
      : reviewer.kind === "team"
        ? membership !== undefined && membership.has(reviewer.id)
        : false;
  return scan.pulls
    .map((pull) => ({
      number: pull.number,
      requestIds: pull.requests
        .filter(qualifies)
        .map((request) => request.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    }))
    .filter((match) => match.requestIds.length > 0)
    .sort((a, b) => a.number - b.number);
}
