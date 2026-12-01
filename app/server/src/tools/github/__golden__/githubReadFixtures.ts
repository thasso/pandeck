/**
 * GitHub read fixtures (Task-1449 M1a) for the golden baseline of the eleven
 * one-shot GitHub reads (`githubTools.golden.test.ts`), shared with the edge's
 * parity tests: each case names a tool, its arguments and the answers GitHub
 * gives to the requests it sends, keyed by method and exact URL. Every value
 * is fake; no case names a real repository or carries a real token.
 *
 * The golden texts next to this file were captured from these answers on the
 * unchanged tools (`a4237857`); changing an answer here changes what a golden
 * means. Add a case instead of editing one.
 */

const API = "https://api.github.com";
const WEB = "https://github.com";

/** One fixture answer. Without `status` it is a 200. */
export interface GithubFixtureAnswer {
  status?: number;
  /** A JSON body. */
  json?: unknown;
  /** A text body. */
  text?: string;
  /** A text body built from `text` repeated `count` times. */
  repeat?: { text: string; count: number };
  headers?: Record<string, string>;
  /** A redirect's target, sent as `Location` with a 3xx `status`. */
  location?: string;
}

/** The eleven one-shot reads the gateway serves (Task-1449). */
export type GithubReadToolName =
  | "github_search_issues"
  | "github_get_issue"
  | "github_get_pull_request"
  | "github_org_activity"
  | "github_list_repositories"
  | "github_search_repositories"
  | "github_search_code"
  | "github_get_content"
  | "github_list_actions_runs"
  | "github_get_actions_run"
  | "github_get_actions_job_log";

export interface GithubReadCase {
  /** The golden files' stem under `__golden__/`. */
  name: string;
  tool: GithubReadToolName;
  params: Record<string, unknown>;
  /**
   * GitHub's answers by `METHOD URL`; a GraphQL request by
   * `POST https://api.github.com/graphql <document>`, its document being
   * `reviews` or `threads` ({@link githubFixtureDocument}).
   */
  routes: Record<string, GithubFixtureAnswer>;
  /** Settings' default owner on the local side; `acme` when absent. */
  defaultOwner?: string;
  /** The tool throws; the golden text is the error message. */
  throws?: true;
}

/** An API URL with its query in the order the client sets it. */
function api(path: string, query: Record<string, string | number> = {}) {
  const url = new URL(`${API}${path}`);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, String(value));
  return url.href;
}

function get(path: string, query: Record<string, string | number> = {}) {
  return `GET ${api(path, query)}`;
}

const GRAPHQL_REVIEWS = `POST ${API}/graphql reviews`;
const GRAPHQL_THREADS = `POST ${API}/graphql threads`;

function next(url: string): Record<string, string> {
  return { link: `<${url}>; rel="next"` };
}

const ALICE = { login: "alice" };
const BOB = { login: "bob" };
const CAROL = { login: "carol" };

const PLAYER_DOCS = {
  full_name: "acme/player-docs",
  owner: { login: "acme" },
  private: true,
  visibility: "private",
  fork: false,
  archived: false,
  description: "Player documentation",
  html_url: `${WEB}/acme/player-docs`,
  default_branch: "main",
  language: "MDX",
  topics: ["docs", "player"],
  permissions: {
    admin: false,
    maintain: false,
    push: true,
    triage: true,
    pull: true,
  },
  pushed_at: "2026-07-10T10:00:00Z",
  updated_at: "2026-07-11T10:00:00Z",
  ssh_url: "git@github.com:acme/player-docs.git",
  clone_url: `${WEB}/acme/player-docs.git`,
};

function repoRow(name: string, extra: Record<string, unknown> = {}) {
  return {
    full_name: `acme/${name}`,
    owner: { login: "acme" },
    private: false,
    fork: false,
    archived: false,
    description: null,
    html_url: `${WEB}/acme/${name}`,
    default_branch: "main",
    language: null,
    topics: [],
    pushed_at: "2026-07-01T08:00:00Z",
    ...extra,
  };
}

/* ------------------------------ issue search ------------------------------ */

const SEARCH_ISSUES: GithubReadCase[] = [
  {
    name: "search-issues-typed",
    tool: "github_search_issues",
    params: {
      q: "  repo:acme/app is:pr is:open  ",
      sort: "updated",
      order: "desc",
      maxResults: 2,
    },
    routes: {
      [get("/search/issues", {
        q: "repo:acme/app is:pr is:open",
        sort: "updated",
        order: "desc",
        per_page: 2,
      })]: {
        json: {
          total_count: 3,
          incomplete_results: false,
          items: [
            {
              number: 42,
              title: "Add widget",
              state: "open",
              draft: true,
              pull_request: { url: `${API}/repos/acme/app/pulls/42` },
              repository_url: `${API}/repos/acme/app`,
              html_url: `${WEB}/acme/app/pull/42`,
              user: ALICE,
              assignees: [BOB, null, { name: "no login" }],
              labels: [{ name: "feature" }, "urgent", { color: "fff" }],
              comments: 4,
              created_at: "2026-07-01T09:00:00Z",
              updated_at: "2026-07-12T09:00:00Z",
            },
            {
              number: 41,
              title: "Fix crash",
              state: "open",
              draft: false,
              pull_request: { url: `${API}/repos/acme/app/pulls/41` },
              repository_url: `${API}/repos/acme/app`,
              html_url: `${WEB}/acme/app/pull/41`,
              user: CAROL,
              labels: [],
              comments: 0,
              created_at: "2026-06-30T09:00:00Z",
              updated_at: "2026-07-11T09:00:00Z",
            },
            {
              number: 40,
              title: "Beyond maxResults",
              state: "open",
              pull_request: {},
              repository_url: `${API}/repos/acme/app`,
            },
          ],
        },
      },
    },
  },
  {
    name: "search-issues-untyped",
    tool: "github_search_issues",
    params: { q: "widget crash" },
    routes: {
      [get("/search/issues", { q: "widget crash", per_page: 30 })]: {
        json: {
          total_count: 1,
          incomplete_results: true,
          items: [
            {
              number: 7,
              title: "Widget crashes on start",
              state: "closed",
              repository_url: `${API}/repos/acme/lib`,
              html_url: `${WEB}/acme/lib/issues/7`,
              user: BOB,
              assignees: [],
              labels: ["bug"],
              comments: "many",
              created_at: "2026-05-01T09:00:00Z",
              updated_at: null,
            },
          ],
        },
      },
    },
  },
  {
    name: "search-issues-paginated",
    tool: "github_search_issues",
    params: { q: "org:acme is:issue is:open", maxResults: 250 },
    routes: {
      [get("/search/issues", {
        q: "org:acme is:issue is:open",
        per_page: 100,
      })]: {
        headers: next(
          api("/search/issues", {
            q: "org:acme is:issue is:open",
            per_page: 100,
            page: 2,
          }),
        ),
        json: {
          total_count: 250,
          items: [
            {
              number: 1,
              title: "First",
              state: "open",
              repository_url: `${API}/repos/acme/app`,
              html_url: `${WEB}/acme/app/issues/1`,
              user: ALICE,
            },
            {
              number: 2,
              title: "Second",
              state: "open",
              repository_url: "not a repository URL",
              html_url: `${WEB}/acme/app/issues/2`,
            },
          ],
        },
      },
    },
  },
];

/* ------------------------------- issue reads ------------------------------ */

const DIFF_42 = Array.from(
  { length: 40 },
  (_, i) => `+line ${String(i).padStart(2, "0")} of the widget change`,
).join("\n");

const GET_ISSUE: GithubReadCase[] = [
  {
    name: "get-issue-comments-diff",
    tool: "github_get_issue",
    params: {
      repo: "acme/app",
      number: 42,
      includeComments: true,
      maxComments: 2,
      includeDiff: true,
      maxDiffChars: 1000,
    },
    routes: {
      [get("/repos/acme/app/issues/42")]: {
        json: {
          number: 42,
          title: "Add widget",
          state: "open",
          draft: false,
          pull_request: { url: `${API}/repos/acme/app/pulls/42` },
          html_url: `${WEB}/acme/app/pull/42`,
          user: ALICE,
          assignees: [BOB],
          labels: [{ name: "feature" }],
          milestone: { title: "v2" },
          comments: 3,
          created_at: "2026-07-01T09:00:00Z",
          updated_at: "2026-07-12T09:00:00Z",
          closed_at: null,
          body: "Adds the widget.\n\nCloses #7.",
        },
      },
      [get("/repos/acme/app/issues/42/comments", { per_page: 2 })]: {
        headers: next(
          api("/repos/acme/app/issues/42/comments", { per_page: 2, page: 2 }),
        ),
        json: [
          {
            user: BOB,
            created_at: "2026-07-02T09:00:00Z",
            body: "Looks good.",
            html_url: `${WEB}/acme/app/pull/42#issuecomment-1`,
          },
          {
            user: null,
            created_at: "2026-07-03T09:00:00Z",
            body: null,
            html_url: `${WEB}/acme/app/pull/42#issuecomment-2`,
          },
        ],
      },
      [get("/repos/acme/app/pulls/42")]: { text: DIFF_42 },
    },
  },
  {
    name: "get-issue-bare-name-default-owner",
    tool: "github_get_issue",
    params: { repo: "app", number: 7.9, includeBody: false, includeDiff: true },
    routes: {
      [get("/repos/acme/app/issues/7")]: {
        json: {
          number: 7,
          title: "Widget crashes on start",
          state: "closed",
          html_url: `${WEB}/acme/app/issues/7`,
          user: BOB,
          labels: ["bug"],
          comments: 0,
          created_at: "2026-05-01T09:00:00Z",
          closed_at: "2026-05-02T09:00:00Z",
          body: "Not returned.",
        },
      },
    },
  },
  {
    name: "get-issue-url-form",
    tool: "github_get_issue",
    params: { repo: "https://github.com/acme/app/issues", number: 8 },
    routes: {
      [get("/repos/acme/app/issues/8")]: {
        json: { title: "No number in the answer", body: "" },
      },
    },
  },
  {
    name: "get-issue-http-404",
    tool: "github_get_issue",
    params: { repo: "acme/app", number: 404 },
    throws: true,
    routes: {
      [get("/repos/acme/app/issues/404")]: {
        status: 404,
        json: {
          message: "Not Found",
          documentation_url: "https://docs.github.com/rest",
          status: "404",
        },
      },
    },
  },
];

/* ---------------------------- pull request reads --------------------------- */

const LONG_PATCH = `@@ -1,3 +1,40 @@\n${Array.from(
  { length: 40 },
  (_, i) => `+const value${i} = ${i};`,
).join("\n")}`;
const LONG_HUNK = `@@ -10,5 +10,30 @@\n${Array.from(
  { length: 30 },
  (_, i) => ` context line ${i} of the hunk`,
).join("\n")}`;
const LONG_COMMENT = `${"A long review comment. ".repeat(1000)}End.`;

const GET_PULL_REQUEST: GithubReadCase[] = [
  {
    name: "get-pull-request-full",
    tool: "github_get_pull_request",
    params: {
      repo: "acme/app",
      number: 42,
      includeCommits: true,
      includeFiles: true,
      includePatch: true,
      includeComments: true,
      includeReviews: true,
      includeReviewThreads: true,
      maxCommits: 2,
      maxFiles: 2,
      maxComments: 1,
      maxReviews: 2,
      maxPatchChars: 500,
    },
    routes: {
      [get("/repos/acme/app/pulls/42")]: {
        json: {
          number: 42,
          title: "Add widget",
          state: "closed",
          draft: false,
          merged: true,
          mergeable: null,
          html_url: `${WEB}/acme/app/pull/42`,
          user: ALICE,
          head: {
            ref: "feature/widget",
            sha: "1111111111111111111111111111111111111111",
            repo: { full_name: "alice/app" },
          },
          base: {
            ref: "main",
            sha: "2222222222222222222222222222222222222222",
            repo: { full_name: "acme/app" },
          },
          requested_reviewers: [BOB, CAROL],
          assignees: [ALICE],
          labels: [{ name: "feature" }],
          milestone: { title: "v2" },
          commits: 3,
          changed_files: 2,
          additions: 45,
          deletions: 3,
          created_at: "2026-07-01T09:00:00Z",
          updated_at: "2026-07-12T09:00:00Z",
          closed_at: "2026-07-12T09:00:00Z",
          merged_at: "2026-07-12T09:00:00Z",
          body: "Adds the widget.",
        },
      },
      [get("/repos/acme/app/pulls/42/commits", { per_page: 2 })]: {
        headers: next(
          api("/repos/acme/app/pulls/42/commits", { per_page: 2, page: 2 }),
        ),
        json: [
          {
            sha: "abcdef1234567890abcdef1234567890abcdef12",
            commit: { message: "Add widget\n\nWith details." },
            author: ALICE,
          },
          {
            sha: "fedcba0987654321fedcba0987654321fedcba09",
            commit: {
              message: "Fix lint",
              author: { name: "Unlinked Author" },
            },
            author: null,
          },
        ],
      },
      [get("/repos/acme/app/pulls/42/files", { per_page: 2 })]: {
        json: [
          {
            filename: "src/widget.ts",
            status: "added",
            additions: 40,
            deletions: 0,
            patch: LONG_PATCH,
          },
          {
            filename: "assets/icon.png",
            status: "modified",
            additions: 0,
            deletions: 0,
          },
          {
            filename: "beyond/maxFiles.ts",
            status: "removed",
          },
        ],
      },
      [get("/repos/acme/app/issues/42/comments", { per_page: 1 })]: {
        json: [
          {
            user: CAROL,
            created_at: "2026-07-05T09:00:00Z",
            body: "Ship it.",
            html_url: `${WEB}/acme/app/pull/42#issuecomment-5`,
          },
        ],
      },
      [GRAPHQL_REVIEWS]: {
        json: {
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  nodes: [
                    null,
                    {
                      author: BOB,
                      state: "APPROVED",
                      body: "LGTM",
                      submittedAt: "2026-07-06T09:00:00Z",
                      url: `${WEB}/acme/app/pull/42#pullrequestreview-1`,
                    },
                    { author: { login: "dave" }, state: "PENDING" },
                    {
                      author: CAROL,
                      state: "CHANGES_REQUESTED",
                      body: "Please rename.",
                      submittedAt: "2026-07-07T09:00:00Z",
                      url: `${WEB}/acme/app/pull/42#pullrequestreview-2`,
                    },
                    {
                      author: BOB,
                      state: "COMMENTED",
                      body: "",
                      submittedAt: "2026-07-08T09:00:00Z",
                    },
                  ],
                },
              },
            },
          },
        },
      },
      [GRAPHQL_THREADS]: {
        json: {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  totalCount: 3,
                  nodes: [
                    {
                      id: "PRRT_one",
                      isResolved: true,
                      isOutdated: true,
                      path: "src/widget.ts",
                      line: null,
                      originalLine: 12,
                      comments: {
                        totalCount: 21,
                        nodes: [
                          {
                            databaseId: 101,
                            author: BOB,
                            body: "Rename this.",
                            createdAt: "2026-07-06T09:00:00Z",
                            url: `${WEB}/acme/app/pull/42#discussion_r101`,
                            diffHunk: LONG_HUNK,
                          },
                          null,
                          {
                            databaseId: 102,
                            author: ALICE,
                            body: LONG_COMMENT,
                            createdAt: "not a time",
                          },
                        ],
                      },
                    },
                    { id: "", path: "skipped/without-id.ts" },
                    {
                      id: "PRRT_two",
                      path: null,
                      line: 3,
                      comments: {
                        totalCount: 1,
                        nodes: [
                          {
                            databaseId: null,
                            author: null,
                            body: null,
                            createdAt: "2026-07-07T10:00:00Z",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "get-pull-request-plain",
    tool: "github_get_pull_request",
    params: { repo: "acme/app", number: 43, includeBody: false },
    routes: {
      [get("/repos/acme/app/pulls/43")]: {
        json: {
          number: 43,
          title: "Draft change",
          state: "open",
          draft: true,
          merged: false,
          mergeable: false,
          html_url: `${WEB}/acme/app/pull/43`,
          user: BOB,
          head: {
            ref: "draft",
            sha: "3333333333333333333333333333333333333333",
          },
          base: { ref: "main" },
          body: "Not returned.",
        },
      },
    },
  },
  {
    name: "get-pull-request-threads-few",
    tool: "github_get_pull_request",
    params: { repo: "acme/app", number: 44, includeReviewThreads: true },
    routes: {
      [get("/repos/acme/app/pulls/44")]: { json: { number: 44 } },
      [GRAPHQL_THREADS]: {
        json: {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  totalCount: 1,
                  nodes: [
                    {
                      id: "PRRT_three",
                      isResolved: false,
                      path: "README.md",
                      line: 1,
                      comments: {
                        totalCount: 1,
                        nodes: [
                          {
                            databaseId: 301,
                            author: CAROL,
                            body: "Typo.",
                            createdAt: "2026-07-09T09:00:00Z",
                            url: `${WEB}/acme/app/pull/44#discussion_r301`,
                            diffHunk: "@@ -1 +1 @@",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  },
  {
    name: "get-pull-request-reviews-missing",
    tool: "github_get_pull_request",
    params: { repo: "acme/app", number: 45, includeReviews: true },
    throws: true,
    routes: {
      [get("/repos/acme/app/pulls/45")]: { json: { number: 45 } },
      [GRAPHQL_REVIEWS]: { json: { data: { repository: null } } },
    },
  },
  {
    name: "get-pull-request-threads-graphql-error",
    tool: "github_get_pull_request",
    params: { repo: "acme/app", number: 46, includeReviewThreads: true },
    throws: true,
    routes: {
      [get("/repos/acme/app/pulls/46")]: { json: { number: 46 } },
      [GRAPHQL_THREADS]: {
        json: {
          data: null,
          errors: [{ message: "Something went wrong" }, {}],
        },
      },
    },
  },
];

/* ------------------------------ org activity ------------------------------ */

function event(
  id: string,
  type: string,
  createdAt: string | undefined,
  repo: string | undefined,
  actor: string | undefined,
  payload: Record<string, unknown> = {},
) {
  return {
    id,
    type,
    ...(actor ? { actor: { login: actor } } : {}),
    ...(repo ? { repo: { name: repo } } : {}),
    payload,
    ...(createdAt ? { created_at: createdAt } : {}),
  };
}

/** Berlin's 2026-07-13 is [2026-07-12T22:00Z, 2026-07-13T22:00Z). */
const DASHBOARD_PAGE_1 = [
  event("e01", "PushEvent", "2026-07-13T22:30:00Z", "acme/app", "alice", {
    ref: "refs/heads/main",
    size: 9,
  }),
  event(
    "e02",
    "PullRequestEvent",
    "2026-07-13T21:00:00Z",
    "acme/app",
    "alice",
    {
      action: "closed",
      number: 42,
      pull_request: {
        number: 42,
        merged: true,
        title: "Add widget",
        html_url: `${WEB}/acme/app/pull/42`,
      },
    },
  ),
  event("e03", "PushEvent", "2026-07-13T20:00:00Z", "acme/app", "bob", {
    ref: "refs/heads/main",
    size: 3,
  }),
  event(
    "e04",
    "PullRequestEvent",
    "2026-07-13T19:00:00Z",
    "acme/lib",
    "carol",
    {
      action: "opened",
      pull_request: { number: 5, title: "Lib change" },
    },
  ),
  event(
    "e05",
    "PullRequestEvent",
    "2026-07-13T18:00:00Z",
    "acme/lib",
    "carol",
    {
      action: "closed",
      number: 6,
      pull_request: { merged: false },
    },
  ),
  event(
    "e06",
    "PullRequestReviewEvent",
    "2026-07-13T17:00:00Z",
    "acme/app",
    "bob",
    {
      review: {
        state: "approved",
        html_url: `${WEB}/acme/app/pull/42#pullrequestreview-1`,
      },
      pull_request: { number: 42, html_url: `${WEB}/acme/app/pull/42` },
    },
  ),
  event("e07", "IssueCommentEvent", "2026-07-13T16:00:00Z", "acme/app", "bob"),
  event(
    "e08",
    "PullRequestReviewCommentEvent",
    "2026-07-13T15:00:00Z",
    "acme/lib",
    "alice",
  ),
  event("e09", "IssuesEvent", "2026-07-13T14:00:00Z", "acme/app", "carol", {
    action: "opened",
    issue: { number: 7, title: "Crash", html_url: `${WEB}/acme/app/issues/7` },
  }),
  event("e10", "IssuesEvent", "2026-07-13T13:00:00Z", "acme/app", "carol", {
    action: "closed",
    issue: { number: 8 },
  }),
  event("e11", "ReleaseEvent", "2026-07-13T12:00:00Z", "acme/app", "alice", {
    action: "published",
    release: {
      tag_name: "v1.0",
      name: "One",
      html_url: `${WEB}/acme/app/releases/tag/v1.0`,
    },
  }),
  event("e12", "CreateEvent", "2026-07-13T11:00:00Z", "acme/app", "alice", {
    ref_type: "tag",
    ref: "v1.0",
  }),
  event("e13", "CreateEvent", "2026-07-13T10:00:00Z", "acme/new", "dave", {
    ref_type: "repository",
  }),
  event("e14", "WatchEvent", "2026-07-13T09:00:00Z", "acme/app", "erin"),
  event("e15", "ForkEvent", "2026-07-13T08:00:00Z", undefined, "frank"),
  event("e16", "PushEvent", "2026-07-13T07:00:00Z", "acme/lib", undefined, {
    ref: "refs/tags/x",
    commits: [{}, {}],
  }),
  event("e17", "PushEvent", undefined, "acme/app", "alice"),
];

const DASHBOARD_PAGE_2 = [
  ...Array.from({ length: 21 }, (_, i) =>
    event(
      `b${String(i).padStart(2, "0")}`,
      "CreateEvent",
      `2026-07-13T05:${String(59 - i).padStart(2, "0")}:00Z`,
      "acme/busy",
      i % 2 ? "alice" : "bob",
      { ref_type: "branch", ref: `topic-${i}` },
    ),
  ),
  event("e18", "UnknownishEvent", "2026-07-12T22:00:00Z", "acme/app", "alice"),
  event("e19", "PushEvent", "2026-07-12T21:59:59Z", "acme/app", "alice", {
    size: 1,
  }),
  event("e20", "PushEvent", "2026-07-12T21:00:00Z", "acme/app", "alice"),
];

const ORG_ACTIVITY: GithubReadCase[] = [
  {
    name: "org-activity-user-dashboard",
    tool: "github_org_activity",
    params: { org: " acme ", date: "2026-07-13" },
    routes: {
      [get("/user")]: { json: { login: "alice" } },
      [get("/users/alice/events/orgs/acme", { per_page: 100 })]: {
        headers: next(
          api("/users/alice/events/orgs/acme", { per_page: 100, page: 2 }),
        ),
        json: DASHBOARD_PAGE_1,
      },
      [get("/users/alice/events/orgs/acme", { per_page: 100, page: 2 })]: {
        headers: next(
          api("/users/alice/events/orgs/acme", { per_page: 100, page: 3 }),
        ),
        json: DASHBOARD_PAGE_2,
      },
    },
  },
  {
    name: "org-activity-public-fallback",
    tool: "github_org_activity",
    params: { org: "other", date: "2026-07-13", maxEvents: 2 },
    routes: {
      [get("/user")]: { json: { login: "alice" } },
      [get("/users/alice/events/orgs/other", { per_page: 100 })]: {
        status: 404,
        json: { message: "Not Found" },
      },
      [get("/orgs/other/events", { per_page: 100 })]: {
        headers: next(api("/orgs/other/events", { per_page: 100, page: 2 })),
        json: [
          event(
            "p1",
            "PushEvent",
            "2026-07-13T12:00:00Z",
            "other/site",
            "zed",
            {
              ref: "refs/heads/gh-pages",
              size: 1,
            },
          ),
          event(
            "p2",
            "IssuesEvent",
            "2026-07-13T11:00:00Z",
            "other/site",
            "zed",
            {
              action: "reopened",
              issue: { number: 3, title: "Again" },
            },
          ),
          event("p3", "PushEvent", "2026-07-13T10:00:00Z", "other/site", "zed"),
        ],
      },
    },
  },
  {
    name: "org-activity-no-login-today-default-owner",
    tool: "github_org_activity",
    params: {},
    routes: {
      [get("/user")]: { status: 401, json: { message: "Bad credentials" } },
      [get("/orgs/acme/events", { per_page: 100 })]: { json: [] },
    },
  },
  {
    name: "org-activity-no-org",
    tool: "github_org_activity",
    params: { org: "  " },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
  {
    name: "org-activity-bad-date",
    tool: "github_org_activity",
    params: { org: "acme", date: "13/07/2026" },
    throws: true,
    routes: {},
  },
];

/* ------------------------------ repositories ------------------------------ */

const REPOSITORIES: GithubReadCase[] = [
  {
    name: "list-repositories-user",
    tool: "github_list_repositories",
    params: { sort: "pushed", direction: "desc", maxResults: 3 },
    routes: {
      [get("/user/repos", {
        per_page: 3,
        affiliation: "owner,collaborator,organization_member",
        visibility: "all",
        sort: "pushed",
        direction: "desc",
      })]: {
        headers: next(api("/user/repos", { per_page: 3, page: 2 })),
        json: [PLAYER_DOCS, repoRow("app", { language: "TypeScript" })],
      },
      [get("/user/repos", { per_page: 3, page: 2 })]: {
        headers: next(api("/user/repos", { per_page: 3, page: 3 })),
        json: [
          repoRow("lib", { fork: true, archived: true, topics: ["x"] }),
          repoRow("beyond-max"),
        ],
      },
    },
  },
  {
    name: "list-repositories-org",
    tool: "github_list_repositories",
    params: { org: "acme", visibility: "private", affiliation: "owner" },
    routes: {
      [get("/orgs/acme/repos", { per_page: 50, type: "private" })]: {
        json: [
          PLAYER_DOCS,
          { full_name: "acme/bare", permissions: { pull: true } },
        ],
      },
    },
  },
  {
    name: "search-repositories",
    tool: "github_search_repositories",
    params: { q: "org:acme in:name player", sort: "stars", maxResults: 1 },
    routes: {
      [get("/search/repositories", {
        q: "org:acme in:name player",
        sort: "stars",
        per_page: 1,
      })]: {
        json: {
          total_count: 2,
          incomplete_results: false,
          items: [PLAYER_DOCS, repoRow("player")],
        },
      },
    },
  },
];

/* ---------------------------------- code ---------------------------------- */

const SEARCH_CODE: GithubReadCase[] = [
  {
    name: "search-code",
    tool: "github_search_code",
    params: { q: "repo:acme/app createWidget", maxResults: 2 },
    routes: {
      [get("/search/code", { q: "repo:acme/app createWidget", per_page: 2 })]: {
        json: {
          total_count: 3,
          incomplete_results: true,
          items: [
            {
              repository: { full_name: "acme/app" },
              path: "src/widget.ts",
              html_url: `${WEB}/acme/app/blob/main/src/widget.ts`,
              sha: "4444444444444444444444444444444444444444",
              text_matches: [
                {
                  fragment: `export function createWidget() {${" x".repeat(250)}}`,
                  matches: [
                    { text: "createWidget" },
                    {},
                    { text: "a" },
                    { text: "b" },
                    { text: "c" },
                    { text: "d" },
                    { text: "e" },
                  ],
                },
                { fragment: 7 },
                { fragment: "second" },
                { fragment: "fourth, beyond three" },
              ],
            },
            {
              repository: { full_name: "acme/app" },
              path: "test/widget.test.ts",
            },
            { path: "beyond/maxResults.ts" },
          ],
        },
      },
    },
  },
];

/* --------------------------------- content -------------------------------- */

const ROOT_ENTRIES = Array.from({ length: 302 }, (_, i) => ({
  name: `entry-${String(i).padStart(3, "0")}`,
  path: `entry-${String(i).padStart(3, "0")}`,
  type: i % 3 === 0 ? "dir" : "file",
  size: i % 3 === 0 ? 0 : i * 10,
  sha: `sha${i}`,
  html_url: `${WEB}/acme/app/blob/main/entry-${String(i).padStart(3, "0")}`,
}));

const README_TEXT = "# Read me\n\nHällo wörld.\n";
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const GET_CONTENT: GithubReadCase[] = [
  {
    name: "get-content-directory",
    tool: "github_get_content",
    params: { repo: "acme/app" },
    routes: {
      [get("/repos/acme/app/contents/")]: { json: ROOT_ENTRIES },
    },
  },
  {
    name: "get-content-text",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "/docs/READ ME.md", ref: " v1.2 " },
    routes: {
      [get("/repos/acme/app/contents/docs/READ%20ME.md", { ref: "v1.2" })]: {
        json: {
          type: "file",
          path: "docs/READ ME.md",
          size: Buffer.byteLength(README_TEXT),
          sha: "5555555555555555555555555555555555555555",
          html_url: `${WEB}/acme/app/blob/v1.2/docs/READ%20ME.md`,
          encoding: "base64",
          content: Buffer.from(README_TEXT).toString("base64"),
        },
      },
    },
  },
  {
    name: "get-content-truncated-download-redirect",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "docs/big.md", maxChars: 12 },
    routes: {
      [get("/repos/acme/app/contents/docs/big.md")]: {
        json: {
          type: "file",
          path: "docs/big.md",
          size: 64,
          sha: "6666666666666666666666666666666666666666",
          html_url: `${WEB}/acme/app/blob/main/docs/big.md`,
          download_url:
            "https://raw.githubusercontent.com/acme/app/main/docs/big.md?token=FAKE-RAW-QUERY-VALUE",
        },
      },
      "GET https://raw.githubusercontent.com/acme/app/main/docs/big.md?token=FAKE-RAW-QUERY-VALUE":
        {
          status: 302,
          location: "https://objects.raw-storage.test/acme/app/big.md?sig=FAKE",
        },
      "GET https://objects.raw-storage.test/acme/app/big.md?sig=FAKE": {
        text: "Line one of the big file.\nLine two of the big file.\n",
      },
    },
  },
  {
    name: "get-content-download-capped",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "data/notes.txt", maxDownloadBytes: 16 },
    routes: {
      [get("/repos/acme/app/contents/data/notes.txt")]: {
        json: {
          type: "file",
          path: "data/notes.txt",
          size: 12,
          sha: "7777777777777777777777777777777777777777",
          download_url:
            "https://raw.githubusercontent.com/acme/app/main/data/notes.txt",
        },
      },
      "GET https://raw.githubusercontent.com/acme/app/main/data/notes.txt": {
        text: "0123456789abcdefghijklmnopqrstuvwxyz0123",
      },
    },
  },
  {
    name: "get-content-binary-staged",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "assets/logo.png" },
    routes: {
      [get("/repos/acme/app/contents/assets/logo.png")]: {
        json: {
          type: "file",
          path: "assets/logo.png",
          size: PNG_BYTES.byteLength,
          sha: "8888888888888888888888888888888888888888",
          html_url: `${WEB}/acme/app/blob/main/assets/logo.png`,
          encoding: "base64",
          content: PNG_BYTES.toString("base64"),
        },
      },
    },
  },
  {
    name: "get-content-too-large",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "big.bin", maxDownloadBytes: 1024 },
    routes: {
      [get("/repos/acme/app/contents/big.bin")]: {
        json: {
          type: "file",
          path: "big.bin",
          size: 5_000_000,
          sha: "9999999999999999999999999999999999999999",
          html_url: `${WEB}/acme/app/blob/main/big.bin`,
          download_url:
            "https://raw.githubusercontent.com/acme/app/main/big.bin",
        },
      },
    },
  },
  {
    name: "get-content-submodule",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "vendor/lib", ref: "main" },
    routes: {
      [get("/repos/acme/app/contents/vendor/lib", { ref: "main" })]: {
        json: {
          type: "submodule",
          path: "vendor/lib",
          size: 0,
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          html_url: `${WEB}/acme/lib/tree/aaaaaaa`,
          submodule_git_url: "https://github.com/acme/lib.git",
        },
      },
    },
  },
  {
    name: "get-content-unavailable",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "empty.dat" },
    routes: {
      [get("/repos/acme/app/contents/empty.dat")]: {
        json: {
          type: "file",
          path: "empty.dat",
          size: 3,
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          encoding: "none",
          content: "",
          download_url: null,
        },
      },
    },
  },
  {
    name: "get-content-download-failed",
    tool: "github_get_content",
    params: { repo: "acme/app", path: "gone.txt" },
    throws: true,
    routes: {
      [get("/repos/acme/app/contents/gone.txt")]: {
        json: {
          type: "file",
          path: "gone.txt",
          size: 5,
          download_url:
            "https://raw.githubusercontent.com/acme/app/main/gone.txt",
        },
      },
      "GET https://raw.githubusercontent.com/acme/app/main/gone.txt": {
        status: 404,
        text: "404: Not Found",
      },
    },
  },
];

/* --------------------------------- Actions -------------------------------- */

const ACTIONS: GithubReadCase[] = [
  {
    name: "list-actions-runs-filters",
    tool: "github_list_actions_runs",
    params: {
      repo: "https://github.com/acme/app",
      branch: "main",
      headSha: "cccccccccccccccccccccccccccccccccccccccc",
      event: "push",
      status: "failure",
      created: ">=2026-07-01",
      maxResults: 2,
    },
    routes: {
      [get("/repos/acme/app/actions/runs", {
        branch: "main",
        head_sha: "cccccccccccccccccccccccccccccccccccccccc",
        event: "push",
        status: "failure",
        created: ">=2026-07-01",
        per_page: 2,
      })]: {
        json: {
          total_count: 5,
          workflow_runs: [
            {
              id: 7,
              name: "check",
              head_branch: "main",
              head_sha: "cccccccccccccccccccccccccccccccccccccccc",
              event: "push",
              status: "completed",
              conclusion: "failure",
              run_number: 12,
              actor: ALICE,
              html_url: `${WEB}/acme/app/actions/runs/7`,
              created_at: "2026-07-02T09:00:00Z",
              updated_at: "2026-07-02T09:10:00Z",
            },
            {
              id: 6,
              name: null,
              display_title: "Nightly",
              head_branch: "main",
              head_sha: 12,
              event: "push",
              status: "completed",
              conclusion: "failure",
            },
            { id: 5, name: "beyond maxResults" },
          ],
        },
      },
    },
  },
  {
    name: "get-actions-run-jobs-annotations",
    tool: "github_get_actions_run",
    params: {
      repo: "acme/app",
      runId: 7,
      includeAnnotations: true,
      maxJobs: 3,
    },
    routes: {
      [get("/repos/acme/app/actions/runs/7")]: {
        json: {
          id: 7,
          name: "check",
          head_branch: "main",
          head_sha: "cccccccccccccccccccccccccccccccccccccccc",
          event: "push",
          status: "completed",
          conclusion: "failure",
          run_number: 12,
          run_attempt: 2,
          html_url: `${WEB}/acme/app/actions/runs/7`,
          created_at: "2026-07-02T09:00:00Z",
          updated_at: "2026-07-02T09:10:00Z",
        },
      },
      [get("/repos/acme/app/actions/runs/7/jobs", { per_page: 3 })]: {
        headers: next(
          api("/repos/acme/app/actions/runs/7/jobs", { per_page: 3, page: 2 }),
        ),
        json: {
          total_count: 4,
          jobs: [
            {
              id: 901,
              name: "lint",
              status: "completed",
              conclusion: "success",
              started_at: "2026-07-02T09:01:00Z",
              completed_at: "2026-07-02T09:02:00Z",
              html_url: `${WEB}/acme/app/actions/runs/7/job/901`,
              steps: [
                {
                  name: "Set up job",
                  status: "completed",
                  conclusion: "success",
                  number: 1,
                },
                {
                  name: "Lint",
                  status: "completed",
                  conclusion: "success",
                  number: 2,
                },
              ],
            },
            {
              id: 902,
              name: "test",
              status: "completed",
              conclusion: "failure",
              html_url: `${WEB}/acme/app/actions/runs/7/job/902`,
              steps: Array.from({ length: 42 }, (_, i) => ({
                name: `step ${i + 1}`,
                status: "completed",
                conclusion: i === 41 ? "failure" : "success",
                number: i + 1,
              })),
            },
          ],
        },
      },
      [get("/repos/acme/app/actions/runs/7/jobs", { per_page: 3, page: 2 })]: {
        json: {
          total_count: 4,
          jobs: [
            {
              id: 903,
              name: "e2e",
              status: "completed",
              conclusion: "cancelled",
            },
            { id: 904, name: "beyond maxJobs", conclusion: "failure" },
          ],
        },
      },
      [get("/repos/acme/app/check-runs/902/annotations", { per_page: 20 })]: {
        json: Array.from({ length: 21 }, (_, i) => ({
          path: i === 0 ? "src/widget.test.ts" : null,
          start_line: i === 0 ? 14 : "x",
          annotation_level: "failure",
          title: i === 0 ? "Assertion failed" : null,
          message: i === 0 ? `expected 1 to be 2 ${"…".repeat(600)}` : `m${i}`,
        })),
      },
      [get("/repos/acme/app/check-runs/903/annotations", { per_page: 20 })]: {
        status: 500,
        json: { message: "Server Error" },
      },
    },
  },
  {
    name: "get-actions-run-without-jobs",
    tool: "github_get_actions_run",
    params: { repo: "acme/app", runId: 8, includeJobs: false },
    routes: {
      [get("/repos/acme/app/actions/runs/8")]: {
        json: { name: null, display_title: "Release", run_attempt: 1 },
      },
    },
  },
  {
    name: "get-actions-job-log-tail-redirect",
    tool: "github_get_actions_job_log",
    params: { repo: "acme/app", jobId: 91, maxChars: 30 },
    routes: {
      [get("/repos/acme/app/actions/jobs/91/logs")]: {
        status: 302,
        location:
          "https://pipelines.actions-storage.test/logs/91.txt?sig=FAKE-SIGNATURE-VALUE",
      },
      "GET https://pipelines.actions-storage.test/logs/91.txt?sig=FAKE-SIGNATURE-VALUE":
        {
          text: "2026-07-02T09:01:00Z setup\n2026-07-02T09:02:00Z run tests\n2026-07-02T09:03:00Z FAILED: widget\n",
        },
    },
  },
  {
    name: "get-actions-job-log-from-start",
    tool: "github_get_actions_job_log",
    params: { repo: "acme/app", jobId: 92, fromEnd: false, maxChars: 1000 },
    routes: {
      [get("/repos/acme/app/actions/jobs/92/logs")]: {
        text: "short log\nall good\n",
      },
    },
  },
  {
    name: "get-actions-job-log-ceiling",
    tool: "github_get_actions_job_log",
    params: { repo: "acme/app", jobId: 93, maxChars: 64 },
    routes: {
      [get("/repos/acme/app/actions/jobs/93/logs")]: {
        repeat: { text: "0123456789abcdef", count: 5 * 64 * 1024 + 1 },
      },
    },
  },
  {
    name: "get-actions-job-log-http-404",
    tool: "github_get_actions_job_log",
    params: { repo: "acme/app", jobId: 94 },
    throws: true,
    routes: {
      [get("/repos/acme/app/actions/jobs/94/logs")]: {
        status: 404,
        json: { message: "Not Found" },
      },
    },
  },
];

/* -------------------------------- refusals -------------------------------- */

const REFUSALS: GithubReadCase[] = [
  {
    name: "refusal-search-issues-empty-query",
    tool: "github_search_issues",
    params: { q: "   " },
    throws: true,
    routes: {},
  },
  {
    name: "refusal-search-repositories-empty-query",
    tool: "github_search_repositories",
    params: { q: "" },
    throws: true,
    routes: {},
  },
  {
    name: "refusal-search-code-empty-query",
    tool: "github_search_code",
    params: { q: " \n " },
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-issue-bad-repo",
    tool: "github_get_issue",
    params: { repo: " / ", number: 1 },
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-issue-bare-name-without-owner",
    tool: "github_get_issue",
    params: { repo: "app", number: 1 },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-pull-request-bare-name-without-owner",
    tool: "github_get_pull_request",
    params: { repo: "app", number: 1 },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-content-bare-name-without-owner",
    tool: "github_get_content",
    params: { repo: "app", path: "x" },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
  {
    name: "refusal-list-actions-runs-bad-repo",
    tool: "github_list_actions_runs",
    params: { repo: "" },
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-actions-run-bare-name-without-owner",
    tool: "github_get_actions_run",
    params: { repo: "app", runId: 1 },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
  {
    name: "refusal-get-actions-job-log-bare-name-without-owner",
    tool: "github_get_actions_job_log",
    params: { repo: "app", jobId: 1 },
    defaultOwner: "",
    throws: true,
    routes: {},
  },
];

/** Every golden case, in run order. */
export const GITHUB_READ_CASES: readonly GithubReadCase[] = [
  ...SEARCH_ISSUES,
  ...GET_ISSUE,
  ...GET_PULL_REQUEST,
  ...ORG_ACTIVITY,
  ...REPOSITORIES,
  ...SEARCH_CODE,
  ...GET_CONTENT,
  ...ACTIONS,
  ...REFUSALS,
];

/** The bytes `get-content-binary-staged` carries. */
export const GITHUB_FIXTURE_PNG_BYTES: Uint8Array = PNG_BYTES;

/** Which of the two read documents a GraphQL body carries. */
function githubFixtureDocument(body: unknown): string {
  if (typeof body !== "string") return "none";
  let query: unknown;
  try {
    query = (JSON.parse(body) as { query?: unknown }).query;
  } catch {
    return "unparsed";
  }
  if (typeof query !== "string") return "none";
  if (query.includes("reviewThreads")) return "threads";
  if (query.includes("reviews(")) return "reviews";
  return "other";
}

/**
 * A `fetch` answering one case's routes, recording every request as one line
 * (method, URL, GraphQL document, Accept and whether it carried exactly the
 * case's bearer token) in `requests`, and every unknown one in `unknown`.
 *
 * A redirect is answered as `fetch` would: returned as is when the request
 * asks for `redirect: "manual"`, otherwise followed here, dropping
 * `Authorization` when the target's origin differs, as the Fetch standard
 * does.
 */
export function githubFixtureFetch(
  routes: Record<string, GithubFixtureAnswer>,
  token: string,
  requests: string[],
  unknown: string[],
): typeof fetch {
  const answer = async (
    method: string,
    url: string,
    headers: Headers,
    body: unknown,
    redirect: RequestRedirect,
    hops: number,
  ): Promise<Response> => {
    const document =
      url === `${API}/graphql` ? githubFixtureDocument(body) : "";
    const key = `${method} ${url}${document ? ` ${document}` : ""}`;
    const authorization = headers.get("authorization");
    const auth =
      authorization === null
        ? "none"
        : authorization === `Bearer ${token}`
          ? "token"
          : "other";
    requests.push(`${key} accept=${headers.get("accept") ?? "-"} auth=${auth}`);
    const route = routes[key];
    if (!route) {
      unknown.push(key);
      throw new Error(`no fixture answers ${key}`);
    }
    const status = route.status ?? 200;
    if (route.location !== undefined) {
      if (redirect === "manual")
        return new Response(null, {
          status,
          headers: { location: route.location },
        });
      if (hops >= 20) throw new Error("too many redirects");
      const target = new URL(route.location, url);
      const nextHeaders = new Headers(headers);
      if (target.origin !== new URL(url).origin)
        nextHeaders.delete("authorization");
      return answer(
        "GET",
        target.href,
        nextHeaders,
        undefined,
        redirect,
        hops + 1,
      );
    }
    const payload =
      route.json !== undefined
        ? JSON.stringify(route.json)
        : route.repeat !== undefined
          ? route.repeat.text.repeat(route.repeat.count)
          : (route.text ?? "");
    return new Response(payload, { status, headers: route.headers ?? {} });
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return answer(
      (init?.method ?? "GET").toUpperCase(),
      url,
      new Headers(init?.headers),
      init?.body,
      init?.redirect ?? "follow",
      0,
    );
  }) as typeof fetch;
}
