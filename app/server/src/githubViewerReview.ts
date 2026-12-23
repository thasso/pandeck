/**
 * The authenticated user's own reviews on one GitHub pull request, read from
 * the open-pull-request list query (`gitHosting.ts`) rather than per pull
 * request: `viewerLatestReview`, `latestReviews` and `latestOpinionatedReviews`
 * already sit on every listed node.
 *
 * Every part is proven or left unknown. A pending draft is never a review; a
 * page that may have dropped you proves nothing; a reviewed commit is GitHub's
 * `commit.oid`, never a local checkout's head.
 */
import type {
  PullRequestInventoryItem,
  PullRequestReviewVerdict,
  PullRequestViewerReview,
  PullRequestViewerReviewEntry,
} from "@assistant/shared";

/** The selection the parser below reads, beside the aggregate review fields. */
export const GITHUB_VIEWER_REVIEW_FIELDS = `viewerLatestReview { id state submittedAt commit { oid } }
latestReviews(first: 100) {
  totalCount
  nodes { id state submittedAt commit { oid } author { login } }
}`;

export interface GithubReviewNode {
  id?: string;
  state?: string;
  submittedAt?: string | null;
  commit?: { oid?: string | null } | null;
  author?: { __typename?: string; login?: string } | null;
}

export interface GithubReviewConnection {
  totalCount?: number;
  nodes?: Array<GithubReviewNode | null>;
}

export interface GithubViewerReviewFields {
  /** `null` = GitHub holds no review of yours, a draft included. */
  viewerLatestReview?: GithubReviewNode | null;
  latestReviews?: GithubReviewConnection;
  latestOpinionatedReviews?: GithubReviewConnection;
}

type Incomplete = NonNullable<PullRequestViewerReview["incomplete"]>;
type Standing = NonNullable<PullRequestViewerReview["standing"]>;

const VERDICTS: Record<string, PullRequestReviewVerdict> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

const GIT_OID = /^[0-9a-f]{40}$/i;

/**
 * A SUBMITTED review as wire evidence, or `null`: `PENDING` (a draft only its
 * author sees) and any state this app does not know never count, nor does a
 * review without an id or a submission time.
 */
function entryOf(
  node: GithubReviewNode | null | undefined,
): PullRequestViewerReviewEntry | null {
  const verdict = node?.state ? VERDICTS[node.state] : undefined;
  if (!node?.id || !verdict) return null;
  const submittedAt = node.submittedAt ? Date.parse(node.submittedAt) : NaN;
  if (!Number.isFinite(submittedAt)) return null;
  const oid = node.commit?.oid;
  return {
    id: node.id,
    verdict,
    submittedAt,
    ...(oid && GIT_OID.test(oid) ? { commitSha: oid.toLowerCase() } : {}),
  };
}

/** The connection's nodes, or `null` when the answer carries no node list. */
function nodesOf(
  connection: GithubReviewConnection | undefined,
): GithubReviewNode[] | null {
  return Array.isArray(connection?.nodes)
    ? connection.nodes.filter((node): node is GithubReviewNode => !!node)
    : null;
}

/** Did the page return every entry the connection holds? */
function complete(
  connection: GithubReviewConnection | undefined,
  nodes: GithubReviewNode[],
): boolean {
  return (
    typeof connection?.totalCount === "number" &&
    connection.totalCount <= nodes.length
  );
}

/**
 * Your evidence on one listed pull request. `login` is the list's `viewer`
 * login, `null` when GitHub did not name it: then only `viewerLatestReview`,
 * which needs no login, can prove anything.
 */
export function githubViewerReview(
  pull: GithubViewerReviewFields,
  login: string | null,
): PullRequestViewerReview {
  let incomplete: Incomplete | undefined;
  const unknown = (reason: Incomplete): undefined => {
    incomplete ??= reason;
    return undefined;
  };
  const me = login?.toLowerCase();
  const mine = (node: GithubReviewNode): boolean =>
    me !== undefined && node.author?.login?.toLowerCase() === me;

  // Latest submitted: GitHub's own pointer when it is not a draft, and your
  // entry among the per-reviewer latest (which leaves drafts out), whichever
  // is newer.
  const pointer = pull.viewerLatestReview;
  const listed = nodesOf(pull.latestReviews);
  const candidates = [
    entryOf(pointer),
    ...(listed ?? []).filter(mine).map(entryOf),
  ].filter((entry): entry is PullRequestViewerReviewEntry => entry !== null);
  candidates.sort((a, b) => b.submittedAt - a.submittedAt);
  let latest: PullRequestViewerReviewEntry | null | undefined = candidates[0];
  if (!latest) {
    // "None" needs both answers: no review of yours at all, and a complete
    // reviewer list without you. A draft may hide a submitted review.
    if (pointer?.state === "PENDING") latest = unknown("pending-draft");
    else if (me === undefined || listed === null || pointer === undefined)
      latest = unknown("unreadable");
    else if (!complete(pull.latestReviews, listed))
      latest = unknown("truncated");
    else if (pointer !== null) latest = unknown("unreadable");
    else latest = null;
  }

  // Standing: your entry among the latest OPINIONATED reviews, so a comment
  // after a change request leaves the change request standing.
  let standing: Standing | null | undefined;
  const opinionated = nodesOf(pull.latestOpinionatedReviews);
  if (me === undefined || opinionated === null)
    standing = unknown("unreadable");
  else {
    const node = opinionated.find(mine);
    const entry = entryOf(node);
    if (entry && entry.verdict !== "commented")
      standing = { ...entry, verdict: entry.verdict };
    else if (node) standing = unknown("unreadable");
    else if (complete(pull.latestOpinionatedReviews, opinionated))
      standing = null;
    else standing = unknown("truncated");
  }
  // A latest review that is itself opinionated is the standing one unless a
  // newer one is already known: the two reads come from one answer, so this
  // only fills what a truncated or odd page left out.
  if (
    latest &&
    latest.verdict !== "commented" &&
    !(standing && standing.submittedAt >= latest.submittedAt)
  )
    standing = { ...latest, verdict: latest.verdict };

  return {
    ...(login ? { login } : {}),
    ...(latest !== undefined ? { latest } : {}),
    ...(standing !== undefined ? { standing } : {}),
    ...(incomplete && (latest === undefined || standing === undefined)
      ? { incomplete }
      : {}),
  };
}

function githubLoginByRepository(
  loginFor: (owner: string, repo: string) => string | null,
): (repositoryKey: string) => string | null {
  const logins = new Map<string, string | null>();
  return (repositoryKey) => {
    if (!logins.has(repositoryKey)) {
      const [owner, repo] = repositoryKey.split("/");
      logins.set(
        repositoryKey,
        owner && repo ? loginFor(owner, repo)?.toLowerCase() || null : null,
      );
    }
    return logins.get(repositoryKey)!;
  };
}

/**
 * Serve list-derived selection flags only for the proven current GitHub
 * login. The open list's `viewerReview.login` names the reader; terminal rows
 * have no witness. Run after follow binding, which uses the raw flags for
 * membership and derives stale rows from the current account's follow record.
 */
export function bindGithubViewerSelection(
  items: PullRequestInventoryItem[],
  loginFor: (owner: string, repo: string) => string | null,
): PullRequestInventoryItem[] {
  const current = githubLoginByRepository(loginFor);
  let changed = false;
  const bound = items.map((item) => {
    if (item.provider !== "github" || item.stale) return item;
    if (
      !item.mine &&
      !item.reviewRequested &&
      !("assignedToMe" in item) &&
      !("teamReviewRequests" in item)
    )
      return item;
    const login =
      item.state === "open" && item.viewerReview?.login?.toLowerCase();
    if (login && login === current(item.repositoryKey)) return item;
    changed = true;
    const {
      assignedToMe: _assignee,
      teamReviewRequests: _teams,
      ...rest
    } = item;
    return { ...rest, mine: false, reviewRequested: false };
  });
  return changed ? bound : items;
}

/**
 * Serve your review evidence only against the GitHub identity it was read
 * under. `loginFor(owner, repo)` is who "you" are for that repository NOW
 * (`currentGithubViewerLogin`); evidence naming another login, or none, or
 * served while the current login is not yet proven, is dropped to unknown.
 * A replaced Settings PAT or a different gateway connection therefore never
 * shows the previous account's review as yours, even from a snapshot that
 * failed refreshes keep or a build that started under the old identity.
 * Items that need no change keep their identity.
 */
export function bindGithubViewerReviews(
  items: PullRequestInventoryItem[],
  loginFor: (owner: string, repo: string) => string | null,
): PullRequestInventoryItem[] {
  const current = githubLoginByRepository(loginFor);
  let changed = false;
  const bound = items.map((item) => {
    if (item.provider !== "github" || !item.viewerReview) return item;
    const login = item.viewerReview.login?.toLowerCase();
    if (login && login === current(item.repositoryKey)) return item;
    changed = true;
    const { viewerReview: _dropped, ...rest } = item;
    return rest;
  });
  return changed ? bound : items;
}
