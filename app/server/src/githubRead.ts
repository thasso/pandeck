/**
 * The GitHub read core (Task-1449): the one-shot reads behind both the local
 * `github_*` tools (`tools/github/githubTools.ts`, the Settings PAT) and the
 * gateway edge's (the user's own token, `stateless`). Each read takes the
 * config, the tool's arguments and what differs per side ({@link GithubReadDeps})
 * and returns the payload the tool answers as JSON text, byte for byte the
 * same as before the move (`githubTools.golden.test.ts`).
 *
 * The edge loads it, so it imports only what the edge's closed import fence
 * admits (`workerBoundary.test.ts`): the GitHub client, the search-type and
 * review-thread leaves, `@assistant/shared/zonedTime` and `node:`. Never
 * settings, `tools/`, `gitHosting.ts` or the session attachment store.
 *
 * Bad input throws {@link GithubReadRefusal} with a fixed text that holds no
 * request string; the local tools turn it back into their own texts.
 */
import {
  githubGraphql,
  GithubHttpError,
  githubPaginate,
  githubRequest,
  type GithubRefChecksSummary,
  type GithubTokenConfig,
} from "./githubClient.ts";
import {
  GITHUB_THREADS_QUERY,
  githubReviewThreadsOf,
  type GithubReviewThreadConnection,
} from "./githubReviewThreads.ts";
import { githubSearchType } from "./githubSearchType.ts";

/** What differs between the local tools and the edge's. */
export interface GithubReadDeps {
  signal?: AbortSignal;
  /**
   * The owner a bare repository name belongs to (Settings' default owner,
   * read when needed); absent on the edge, which refuses a bare name.
   */
  defaultOwner?: () => string;
}

/** Why a read refused its input before sending anything. */
export type GithubReadRefusalKind =
  "query" | "repo" | "ref" | "org" | "date" | "zone" | "search_type";

/**
 * Bad input, refused before any request: a fixed text that never holds a
 * request string, and its kind, by which the local tools give their own.
 */
export class GithubReadRefusal extends Error {
  readonly kind: GithubReadRefusalKind;
  constructor(kind: GithubReadRefusalKind, message: string) {
    super(message);
    this.name = "GithubReadRefusal";
    this.kind = kind;
  }
}

/** The D7 rule: an issue search names its type. */
export const GITHUB_SEARCH_TYPE_REFUSAL =
  "GitHub issue search through the gateway needs the type in the query: add is:issue or is:pr (one search per type), with any quotes balanced and no escaped quote.";

/** Shallow-drop null/undefined/empty-string/empty-array keys to keep payloads compact. */
export function dropNulls<T extends Record<string, unknown>>(
  obj: T,
): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out as Partial<T>;
}

export function clamp(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * `owner/repo` (or a github.com URL, or a bare `repo` with the default
 * owner) into its parts.
 */
export function githubRepoOf(
  repo: string,
  defaultOwner?: () => string,
): { owner: string; repo: string } {
  const trimmed = repo.trim().replace(/^https?:\/\/github\.com\//i, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length >= 2) return { owner: parts[0]!, repo: parts[1]! };
  const owner = defaultOwner?.();
  if (parts.length === 1 && owner) return { owner, repo: parts[0]! };
  throw new GithubReadRefusal(
    "repo",
    'Pass the repository as "owner/repo", e.g. acme/app.',
  );
}

export function compactUser(user: unknown): string | null {
  if (!user || typeof user !== "object") return null;
  const login = (user as { login?: unknown }).login;
  return typeof login === "string" ? login : null;
}

function signalOption(signal: AbortSignal | undefined) {
  return signal !== undefined ? { signal } : {};
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function labelNames(labels: unknown): string[] {
  return Array.isArray(labels)
    ? labels
        .map((l: any) => (typeof l === "string" ? l : l?.name))
        .filter(Boolean)
    : [];
}

function logins(users: unknown): string[] {
  return Array.isArray(users)
    ? (users.map(compactUser).filter(Boolean) as string[])
    : [];
}

/* ------------------------------ issue search ------------------------------ */

export type GithubSearchIssuesParams = {
  q: string;
  sort?: "comments" | "reactions" | "created" | "updated";
  order?: "asc" | "desc";
  maxResults?: number;
};

/**
 * An issue search's query, trimmed, or its refusal: empty, or (D7, with
 * `requireSearchType`) naming no type. Pure, so the edge runs it before it
 * reads a credential.
 */
export function githubIssueQueryOf(
  raw: string,
  requireSearchType: boolean,
): string {
  const q = raw.trim();
  if (!q)
    throw new GithubReadRefusal(
      "query",
      "q must be a non-empty GitHub search query.",
    );
  if (requireSearchType && githubSearchType(q) !== "typed")
    throw new GithubReadRefusal("search_type", GITHUB_SEARCH_TYPE_REFUSAL);
  return q;
}

export async function githubSearchIssues(
  config: GithubTokenConfig,
  params: GithubSearchIssuesParams,
  deps: GithubReadDeps & { requireSearchType?: boolean },
) {
  const q = githubIssueQueryOf(params.q, deps.requireSearchType === true);
  const maxResults = clamp(params.maxResults, 30, 1, 100);
  const res = await githubRequest<{
    total_count?: number;
    incomplete_results?: boolean;
    items?: Record<string, any>[];
  }>(config, "GET", "/search/issues", {
    query: {
      q,
      sort: params.sort,
      order: params.order,
      per_page: maxResults,
    },
    ...signalOption(deps.signal),
  });
  const items = (res.data.items ?? []).slice(0, maxResults).map((item) =>
    dropNulls({
      number: item.number ?? null,
      title: item.title ?? null,
      state: item.state ?? null,
      isPullRequest: Boolean(item.pull_request),
      draft: item.draft === true ? true : null,
      repo: repoFromIssueUrl(item.repository_url),
      url: item.html_url ?? null,
      author: compactUser(item.user),
      assignees: logins(item.assignees),
      labels: labelNames(item.labels),
      comments: typeof item.comments === "number" ? item.comments : null,
      createdAt: item.created_at ?? null,
      updatedAt: item.updated_at ?? null,
    }),
  );
  return {
    q,
    totalCount: res.data.total_count ?? items.length,
    incompleteResults: res.data.incomplete_results === true,
    returned: items.length,
    maxResults,
    items,
  };
}

/** Derive `owner/repo` from a REST `repository_url` (…/repos/owner/repo). */
function repoFromIssueUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const match = url.match(/\/repos\/([^/]+)\/([^/]+)$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

/* ------------------------------- issue reads ------------------------------ */

export type GithubGetIssueParams = {
  repo: string;
  number: number;
  includeBody?: boolean;
  includeComments?: boolean;
  maxComments?: number;
  includeDiff?: boolean;
  maxDiffChars?: number;
};

export async function githubGetIssue(
  config: GithubTokenConfig,
  params: GithubGetIssueParams,
  deps: GithubReadDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const number = clamp(params.number, 0, 1, Number.MAX_SAFE_INTEGER);
  const includeBody = params.includeBody !== false;
  const base = `${repoPath(owner, repo)}/issues/${number}`;

  const issueRes = await githubRequest<Record<string, any>>(
    config,
    "GET",
    base,
    { ...signalOption(deps.signal) },
  );
  const issue = issueRes.data;
  const isPr = Boolean(issue.pull_request);

  const comments =
    params.includeComments === true
      ? await fetchComments(
          config,
          owner,
          repo,
          number,
          clamp(params.maxComments, 10, 1, 50),
          deps.signal,
        )
      : null;

  const diff =
    isPr && params.includeDiff === true
      ? await fetchPrDiff(
          config,
          owner,
          repo,
          number,
          clamp(params.maxDiffChars, 20000, 1000, 100000),
          deps.signal,
        )
      : null;

  return {
    repo: `${owner}/${repo}`,
    issue: dropNulls({
      number: issue.number ?? number,
      title: issue.title ?? null,
      state: issue.state ?? null,
      isPullRequest: isPr,
      draft: issue.draft === true ? true : null,
      url: issue.html_url ?? null,
      author: compactUser(issue.user),
      assignees: logins(issue.assignees),
      labels: labelNames(issue.labels),
      milestone: issue.milestone?.title ?? null,
      comments: typeof issue.comments === "number" ? issue.comments : null,
      createdAt: issue.created_at ?? null,
      updatedAt: issue.updated_at ?? null,
      closedAt: issue.closed_at ?? null,
      ...(includeBody
        ? { body: typeof issue.body === "string" ? issue.body : null }
        : {}),
      ...(comments ? { commentList: comments } : {}),
      ...(diff ? { diff: diff.text, diffTruncated: diff.truncated } : {}),
    }),
  };
}

async function fetchComments(
  config: GithubTokenConfig,
  owner: string,
  repo: string,
  number: number,
  maxComments: number,
  signal?: AbortSignal,
) {
  const { items } = await githubPaginate<Record<string, any>>(
    config,
    `${repoPath(owner, repo)}/issues/${number}/comments`,
    {
      maxItems: maxComments,
      ...signalOption(signal),
    },
  );
  return items.map((comment) =>
    dropNulls({
      author: compactUser(comment.user),
      createdAt: comment.created_at ?? null,
      body: typeof comment.body === "string" ? comment.body : null,
      url: comment.html_url ?? null,
    }),
  );
}

async function fetchPrDiff(
  config: GithubTokenConfig,
  owner: string,
  repo: string,
  number: number,
  maxDiffChars: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  const res = await githubRequest<string>(
    config,
    "GET",
    `${repoPath(owner, repo)}/pulls/${number}`,
    {
      accept: "application/vnd.github.diff",
      ...signalOption(signal),
    },
  );
  const full = typeof res.data === "string" ? res.data : "";
  return {
    text: full.slice(0, maxDiffChars),
    truncated: full.length > maxDiffChars,
  };
}

/* ---------------------------- pull request reads --------------------------- */

export type GithubGetPullRequestParams = {
  repo: string;
  number: number;
  includeBody?: boolean;
  includeCommits?: boolean;
  includeFiles?: boolean;
  includePatch?: boolean;
  includeComments?: boolean;
  includeReviews?: boolean;
  includeReviewThreads?: boolean;
  maxCommits?: number;
  maxFiles?: number;
  maxComments?: number;
  maxReviews?: number;
  maxPatchChars?: number;
};

export async function githubGetPullRequest(
  config: GithubTokenConfig,
  params: GithubGetPullRequestParams,
  deps: GithubReadDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const number = clamp(params.number, 0, 1, Number.MAX_SAFE_INTEGER);
  const includeBody = params.includeBody !== false;
  const prBase = `${repoPath(owner, repo)}/pulls/${number}`;

  const prRes = await githubRequest<Record<string, any>>(
    config,
    "GET",
    prBase,
    { ...signalOption(deps.signal) },
  );
  const pr = prRes.data;

  const [commits, files, comments, reviews, reviewThreads] = await Promise.all([
    params.includeCommits === true
      ? fetchPrCommits(
          config,
          prBase,
          clamp(params.maxCommits, 30, 1, 100),
          deps.signal,
        )
      : Promise.resolve(null),
    params.includeFiles === true
      ? fetchPrFiles(
          config,
          prBase,
          clamp(params.maxFiles, 50, 1, 300),
          params.includePatch === true,
          clamp(params.maxPatchChars, 6000, 500, 40_000),
          deps.signal,
        )
      : Promise.resolve(null),
    params.includeComments === true
      ? fetchComments(
          config,
          owner,
          repo,
          number,
          clamp(params.maxComments, 20, 1, 100),
          deps.signal,
        )
      : Promise.resolve(null),
    params.includeReviews === true
      ? fetchPrReviews(
          config,
          owner,
          repo,
          number,
          clamp(params.maxReviews, 30, 1, 100),
          deps.signal,
        )
      : Promise.resolve(null),
    params.includeReviewThreads === true
      ? fetchPrReviewThreads(config, owner, repo, number, deps.signal)
      : Promise.resolve(null),
  ]);

  return {
    repo: `${owner}/${repo}`,
    pullRequest: dropNulls({
      number: pr.number ?? number,
      title: pr.title ?? null,
      state: pr.merged === true ? "merged" : (pr.state ?? null),
      draft: pr.draft === true ? true : null,
      merged: pr.merged === true ? true : null,
      mergeable: typeof pr.mergeable === "boolean" ? pr.mergeable : null,
      url: pr.html_url ?? null,
      author: compactUser(pr.user),
      head: dropNulls({
        ref: pr.head?.ref ?? null,
        sha: pr.head?.sha ?? null,
        repo: pr.head?.repo?.full_name ?? null,
      }),
      base: dropNulls({
        ref: pr.base?.ref ?? null,
        sha: pr.base?.sha ?? null,
        repo: pr.base?.repo?.full_name ?? null,
      }),
      requestedReviewers: logins(pr.requested_reviewers),
      assignees: logins(pr.assignees),
      labels: labelNames(pr.labels),
      milestone: pr.milestone?.title ?? null,
      commitCount: typeof pr.commits === "number" ? pr.commits : null,
      changedFiles:
        typeof pr.changed_files === "number" ? pr.changed_files : null,
      additions: typeof pr.additions === "number" ? pr.additions : null,
      deletions: typeof pr.deletions === "number" ? pr.deletions : null,
      createdAt: pr.created_at ?? null,
      updatedAt: pr.updated_at ?? null,
      closedAt: pr.closed_at ?? null,
      mergedAt: pr.merged_at ?? null,
      ...(includeBody
        ? { body: typeof pr.body === "string" ? pr.body : null }
        : {}),
      ...(commits ? { commits } : {}),
      ...(files ? { files } : {}),
      ...(comments ? { commentList: comments } : {}),
      ...(reviews ? { reviews } : {}),
      ...(reviewThreads
        ? {
            reviewThreads: reviewThreads.threads.slice(
              -clamp(params.maxReviews, 30, 1, 100),
            ),
            ...((reviewThreads.threadsTotal ?? reviewThreads.threads.length) >
              clamp(params.maxReviews, 30, 1, 100) ||
            reviewThreads.threadsTotal !== undefined
              ? { reviewThreadsTruncated: true }
              : {}),
          }
        : {}),
    }),
  };
}

async function fetchPrCommits(
  config: GithubTokenConfig,
  prBase: string,
  maxCommits: number,
  signal?: AbortSignal,
) {
  const { items } = await githubPaginate<Record<string, any>>(
    config,
    `${prBase}/commits`,
    { maxItems: maxCommits, ...signalOption(signal) },
  );
  return items.map((c) =>
    dropNulls({
      sha: typeof c.sha === "string" ? c.sha.slice(0, 12) : null,
      message:
        typeof c.commit?.message === "string"
          ? c.commit.message.split("\n", 1)[0]
          : null,
      author: c.author
        ? compactUser(c.author)
        : (c.commit?.author?.name ?? null),
    }),
  );
}

async function fetchPrFiles(
  config: GithubTokenConfig,
  prBase: string,
  maxFiles: number,
  includePatch: boolean,
  maxPatchChars: number,
  signal?: AbortSignal,
) {
  const { items } = await githubPaginate<Record<string, any>>(
    config,
    `${prBase}/files`,
    { maxItems: maxFiles, ...signalOption(signal) },
  );
  return items.map((f) =>
    dropNulls({
      filename: f.filename ?? null,
      status: f.status ?? null,
      additions: typeof f.additions === "number" ? f.additions : null,
      deletions: typeof f.deletions === "number" ? f.deletions : null,
      ...(includePatch && typeof f.patch === "string"
        ? {
            patch: f.patch.slice(0, maxPatchChars),
            patchTruncated: f.patch.length > maxPatchChars ? true : null,
          }
        : {}),
    }),
  );
}

/** The submitted-reviews document: one of the edge's two GraphQL reads. */
export const GITHUB_PR_REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      reviews(last: 100, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) { nodes { author { login } state body submittedAt url } }
    } }
  }`;

async function fetchPrReviews(
  config: GithubTokenConfig,
  owner: string,
  repo: string,
  number: number,
  maxReviews: number,
  signal?: AbortSignal,
) {
  const data = await githubGraphql<{
    repository?: {
      pullRequest?: { reviews?: { nodes?: Array<Record<string, any> | null> } };
    };
  }>(config, GITHUB_PR_REVIEWS_QUERY, { owner, name: repo, number }, signal);
  // GraphQL answers a missing pull request with null, as REST with a 404.
  if (!data.repository?.pullRequest)
    throw new GithubHttpError(404, `Pull request #${number} was not found.`);
  return (data.repository.pullRequest.reviews?.nodes ?? [])
    .filter(
      (r): r is Record<string, any> => r !== null && r.state !== "PENDING",
    )
    .slice(-maxReviews)
    .map((r) =>
      dropNulls({
        author: compactUser(r.author),
        state: r.state ?? null,
        body: typeof r.body === "string" && r.body ? r.body : null,
        submittedAt: r.submittedAt ?? null,
        url: r.url ?? null,
      }),
    );
}

/** The review threads, as the pull request conversation reads them. */
async function fetchPrReviewThreads(
  config: GithubTokenConfig,
  owner: string,
  repo: string,
  number: number,
  signal?: AbortSignal,
) {
  const data = await githubGraphql<{
    repository?: {
      pullRequest?: { reviewThreads?: GithubReviewThreadConnection } | null;
    } | null;
  }>(config, GITHUB_THREADS_QUERY, { owner, name: repo, number }, signal);
  const pull = data.repository?.pullRequest;
  if (!pull)
    throw new GithubHttpError(404, `Pull request #${number} was not found.`);
  return githubReviewThreadsOf(pull.reviewThreads);
}

/* ------------------------------ repositories ------------------------------ */

/** `/user/repos` affiliations that include private org/member/collaborator repos. */
export const DEFAULT_REPO_AFFILIATION =
  "owner,collaborator,organization_member";

/** Highest role the token holds on a repo (admin > maintain > push > triage > pull). */
function highestPermission(perms: unknown): string | null {
  if (!perms || typeof perms !== "object") return null;
  const p = perms as Record<string, unknown>;
  for (const role of ["admin", "maintain", "push", "triage", "pull"]) {
    if (p[role] === true) return role;
  }
  return null;
}

/** Compact, normalized repository metadata shared by list/search results. */
function compactRepo(r: Record<string, any>): Partial<Record<string, unknown>> {
  return dropNulls({
    fullName: r.full_name ?? null,
    owner: compactUser(r.owner),
    private: r.private === true ? true : null,
    visibility: r.visibility ?? null,
    fork: r.fork === true ? true : null,
    archived: r.archived === true ? true : null,
    description: r.description ?? null,
    url: r.html_url ?? null,
    defaultBranch: r.default_branch ?? null,
    language: r.language ?? null,
    topics: Array.isArray(r.topics) ? r.topics : [],
    permission: highestPermission(r.permissions),
    pushedAt: r.pushed_at ?? null,
    updatedAt: r.updated_at ?? null,
    sshUrl: r.ssh_url ?? null,
    cloneUrl: r.clone_url ?? null,
  });
}

export type GithubListRepositoriesParams = {
  org?: string;
  affiliation?: string;
  visibility?: "all" | "public" | "private";
  sort?: "created" | "updated" | "pushed" | "full_name";
  direction?: "asc" | "desc";
  maxResults?: number;
};

export async function githubListRepositories(
  config: GithubTokenConfig,
  params: GithubListRepositoriesParams,
  deps: GithubReadDeps,
) {
  const maxResults = clamp(params.maxResults, 50, 1, 200);
  const org = params.org?.trim();
  const path = org ? `/orgs/${encodeURIComponent(org)}/repos` : "/user/repos";
  const query = org
    ? {
        type: params.visibility,
        sort: params.sort,
        direction: params.direction,
      }
    : {
        affiliation: params.affiliation?.trim() || DEFAULT_REPO_AFFILIATION,
        visibility: params.visibility ?? "all",
        sort: params.sort,
        direction: params.direction,
      };
  const { items, pagesFetched, exhausted } = await githubPaginate<
    Record<string, any>
  >(config, path, {
    query,
    maxItems: maxResults,
    ...signalOption(deps.signal),
  });
  const repositories = items.map(compactRepo);
  return dropNulls({
    source: org ? `org:${org}` : "user",
    affiliation: org
      ? null
      : params.affiliation?.trim() || DEFAULT_REPO_AFFILIATION,
    visibility: params.visibility ?? null,
    returned: repositories.length,
    pagesFetched,
    exhausted,
    repositories,
  });
}

export type GithubSearchRepositoriesParams = {
  q: string;
  sort?: "stars" | "forks" | "help-wanted-issues" | "updated";
  order?: "asc" | "desc";
  maxResults?: number;
};

export async function githubSearchRepositories(
  config: GithubTokenConfig,
  params: GithubSearchRepositoriesParams,
  deps: GithubReadDeps,
) {
  const q = params.q.trim();
  if (!q)
    throw new GithubReadRefusal(
      "query",
      "q must be a non-empty GitHub repository search query.",
    );
  const maxResults = clamp(params.maxResults, 30, 1, 100);
  const res = await githubRequest<{
    total_count?: number;
    incomplete_results?: boolean;
    items?: Record<string, any>[];
  }>(config, "GET", "/search/repositories", {
    query: {
      q,
      sort: params.sort,
      order: params.order,
      per_page: maxResults,
    },
    ...signalOption(deps.signal),
  });
  const items = (res.data.items ?? []).slice(0, maxResults).map(compactRepo);
  return {
    q,
    totalCount: res.data.total_count ?? items.length,
    incompleteResults: res.data.incomplete_results === true,
    returned: items.length,
    maxResults,
    items,
  };
}

/* ---------------------------------- code ---------------------------------- */

export type GithubSearchCodeParams = {
  q: string;
  maxResults?: number;
};

export async function githubSearchCode(
  config: GithubTokenConfig,
  params: GithubSearchCodeParams,
  deps: GithubReadDeps,
) {
  const q = params.q.trim();
  if (!q)
    throw new GithubReadRefusal(
      "query",
      "q must be a non-empty GitHub code search query.",
    );
  const maxResults = clamp(params.maxResults, 20, 1, 50);
  const res = await githubRequest<{
    total_count?: number;
    incomplete_results?: boolean;
    items?: Record<string, any>[];
  }>(config, "GET", "/search/code", {
    query: { q, per_page: maxResults },
    accept: "application/vnd.github.text-match+json",
    ...signalOption(deps.signal),
  });
  const items = (res.data.items ?? []).slice(0, maxResults).map((item) =>
    dropNulls({
      repo: item.repository?.full_name ?? null,
      path: item.path ?? null,
      url: item.html_url ?? null,
      sha: item.sha ?? null,
      textMatches: Array.isArray(item.text_matches)
        ? item.text_matches.slice(0, 3).map((tm: any) =>
            dropNulls({
              fragment:
                typeof tm.fragment === "string"
                  ? tm.fragment.slice(0, 400)
                  : null,
              matches: Array.isArray(tm.matches)
                ? tm.matches
                    .map((m: any) => m?.text)
                    .filter(Boolean)
                    .slice(0, 5)
                : [],
            }),
          )
        : [],
    }),
  );
  return {
    q,
    totalCount: res.data.total_count ?? items.length,
    incompleteResults: res.data.incomplete_results === true,
    returned: items.length,
    maxResults,
    items,
    notes: [
      "GitHub REST code search indexes only the default branch and files under 384 KB, and is rate-limited to ~10 requests/minute.",
      "Only repositories the token can access are searched; results may be incomplete.",
    ],
  };
}

/* ------------------------------ notifications ----------------------------- */

export type GithubListNotificationsParams = {
  all?: boolean;
  participating?: boolean;
  maxResults?: number;
};

/** Best-effort convert a notification subject API URL into a github.com web URL. */
function subjectWebUrl(apiUrl: unknown, repoHtmlUrl: unknown): string | null {
  if (typeof apiUrl !== "string" || typeof repoHtmlUrl !== "string")
    return null;
  const issueMatch = apiUrl.match(/\/(issues|pulls)\/(\d+)$/);
  if (issueMatch) {
    const kind = issueMatch[1] === "pulls" ? "pull" : "issues";
    return `${repoHtmlUrl}/${kind}/${issueMatch[2]}`;
  }
  return null;
}

/**
 * The authenticated user's notifications (Task-1551 B1): the local tool's
 * request and compact rows, which the edge's `github_list_notifications`
 * answers too, on the gateway's personal access token only.
 */
export async function githubListNotifications(
  config: GithubTokenConfig,
  params: GithubListNotificationsParams,
  deps: Pick<GithubReadDeps, "signal">,
) {
  const maxResults = clamp(params.maxResults, 30, 1, 100);
  const { items } = await githubPaginate<Record<string, any>>(
    config,
    "/notifications",
    {
      query: {
        all: params.all === true,
        participating: params.participating === true,
      },
      maxItems: maxResults,
      ...signalOption(deps.signal),
    },
  );
  const notifications = items.map((n) =>
    dropNulls({
      id: n.id ?? null,
      unread: n.unread === true,
      reason: n.reason ?? null,
      updatedAt: n.updated_at ?? null,
      repo: n.repository?.full_name ?? null,
      repoUrl: n.repository?.html_url ?? null,
      subjectType: n.subject?.type ?? null,
      subjectTitle: n.subject?.title ?? null,
      subjectUrl:
        subjectWebUrl(n.subject?.url, n.repository?.html_url) ??
        n.subject?.url ??
        null,
    }),
  );
  return { returned: notifications.length, maxResults, notifications };
}

/* -------------------------------- ref checks ------------------------------ */

/** The ref a ref-checks read names, trimmed; refused when empty. */
export function githubRefOf(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed)
    throw new GithubReadRefusal(
      "ref",
      "ref must be a non-empty branch, tag, or commit SHA.",
    );
  return trimmed;
}

/**
 * At most `chars` UTF-16 units of `text`, never ending inside a surrogate
 * pair, or undefined when it is already that short.
 */
function cutAt(text: string, chars: number): string | undefined {
  if (text.length <= chars) return undefined;
  const code = text.charCodeAt(chars - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? chars - 1 : chars;
  return text.slice(0, end);
}

/**
 * A ref's checks as `github_get_ref_checks` answers them (Task-1551 B1):
 * Pandeck's local tool and the edge's `/mcp` form build the same payload.
 * `outputChars` caps each check run's `output` excerpt and marks a cut run
 * `outputTruncated` (the edge's bound); absent, excerpts are whole.
 */
export function githubRefChecksPayload(
  repo: string,
  ref: string,
  summary: GithubRefChecksSummary,
  options: { outputChars?: number } = {},
) {
  const limit = options.outputChars;
  return {
    repo,
    ref,
    state: summary.state,
    total: summary.total,
    ...(summary.truncated ? { truncated: true } : {}),
    url: summary.url,
    checkRuns: summary.checkRuns.map((run) => {
      const cut =
        limit !== undefined && run.output !== null
          ? cutAt(run.output, limit)
          : undefined;
      return dropNulls(
        cut === undefined
          ? run
          : { ...run, output: cut, outputTruncated: true as const },
      );
    }),
    statuses: summary.statuses.map((status) => dropNulls(status)),
  };
}
