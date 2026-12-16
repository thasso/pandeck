/**
 * V0 frozen baseline (Task-1630, W-PARITY) for the managed paths that share
 * the close sequence and the head-branch deletion the GitHub pull-request
 * writes extract, captured at aec5b0b70cd6 through the REAL providers with only
 * `fetch` stubbed:
 *
 * - the managed close (`closePullRequestAndProject`, behind
 *   `worktree_finish_pull_request` close): its message and provider result for
 *   a deleted, a kept and an unconfirmed branch;
 * - both providers' merge with `deleteBranch`: the deleted, dependents-kept
 *   and dependents-read-failed results.
 *
 * Request sequences and texts are literals. A failure means this behavior
 * changed; the code is what gets fixed, never a literal.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ForgejoApiConfig } from "./forgejoClient.ts";
import type { GithubApiConfig } from "./githubClient.ts";

vi.mock("./forgejoSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./forgejoSettings.ts")>()),
  getForgejoToolConfig: vi.fn(),
}));

const { getForgejoToolConfig } = await import("./forgejoSettings.ts");
const { hostingProviderFor } = await import("./gitHosting.ts");
const { closePullRequestAndProject } = await import("./pullRequestClose.ts");
const { resetPullRequestMutationsForTests } =
  await import("./pullRequestMerge.ts");
const { resetPullRequestCardsStoreForTests } =
  await import("./pullRequestCards.ts");
const { DEFAULT_WORKER_SIDE } = await import("./workers/placement.ts");

const githubConfig: GithubApiConfig = {
  token: "ghp_v0_finish",
  apiBaseUrl: "https://api.github.com",
};
const forgejoConfig: ForgejoApiConfig = {
  baseUrl: "https://git.example.com",
  token: "fj_v0_finish",
};
const originalFetch = globalThis.fetch;

type RecordedRequest = readonly [
  method: string,
  path: string,
  search: string,
  body: unknown,
];
type Exchange = readonly [request: RecordedRequest, response: () => Response];

/** Answer the exchanges in order, recording every request actually sent. */
function mockFetch(...exchanges: Exchange[]): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const exchange = exchanges[calls.length];
      calls.push([
        init?.method ?? "GET",
        url.pathname,
        url.search,
        init?.body == null ? undefined : JSON.parse(String(init.body)),
      ]);
      if (!exchange)
        throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
      return exchange[1]();
    },
  ) as typeof fetch;
  return calls;
}
const json =
  (value: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(value), { status });
const empty = (status: number) => () => new Response(null, { status });

/** Deep equality plus key order. */
function same(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetPullRequestCardsStoreForTests();
  resetPullRequestMutationsForTests();
  vi.clearAllMocks();
});

const githubPull = (over: Record<string, unknown> = {}) => ({
  number: 42,
  state: "open",
  merged: false,
  draft: false,
  title: "Add widget",
  html_url: "https://github.com/acme/app/pull/42",
  head: {
    ref: "feature",
    sha: "abc",
    repo: { full_name: "acme/app", node_id: "R_app" },
  },
  base: { ref: "main" },
  ...over,
});
const GITHUB_PULL_42: RecordedRequest = [
  "GET",
  "/repos/acme/app/pulls/42",
  "",
  undefined,
];
const GITHUB_HEADED_BY: RecordedRequest = [
  "GET",
  "/repos/acme/app/pulls",
  "?state=open&head=acme%3Afeature&per_page=10",
  undefined,
];
const GITHUB_TARGETING: RecordedRequest = [
  "GET",
  "/repos/acme/app/pulls",
  "?state=open&base=feature&per_page=10",
  undefined,
];
const GITHUB_CLOSE: RecordedRequest = [
  "PATCH",
  "/repos/acme/app/pulls/42",
  "",
  { state: "closed" },
];

describe("V0 managed close through the GitHub provider", () => {
  function repo(): string {
    const path = mkdtempSync(join(tmpdir(), "v0-managed-close-"));
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: path });
    return path;
  }
  async function close(
    exchanges: Exchange[],
    options: { comment?: string } = {},
  ) {
    const provider = hostingProviderFor(
      { service: "github", owner: "acme", repo: "app" },
      undefined,
      githubConfig,
    );
    const repoPath = repo();
    const calls = mockFetch(...exchanges);
    const projection = await closePullRequestAndProject(
      {
        provider,
        repoPath,
        side: DEFAULT_WORKER_SIDE,
        number: 42,
        headBranch: "feature",
        baseBranch: "main",
        expectedHeadSha: "abc",
        reason: "Superseded by #43.",
        deleteRemoteBranch: true,
        ...options,
      },
      {},
    );
    same(
      calls,
      exchanges.map(([request]) => request),
    );
    return projection;
  }

  test("a commented close that deletes the branch", async () => {
    const projection = await close(
      [
        [GITHUB_PULL_42, json(githubPull())],
        [GITHUB_PULL_42, json(githubPull())],
        [
          [
            "POST",
            "/repos/acme/app/issues/42/comments",
            "",
            { body: "Closing in favor of #43." },
          ],
          json(
            { html_url: "https://github.com/acme/app/pull/42#issuecomment-9" },
            201,
          ),
        ],
        [GITHUB_PULL_42, json(githubPull())],
        [GITHUB_CLOSE, json(githubPull({ state: "closed" }))],
        [GITHUB_PULL_42, json(githubPull({ state: "closed" }))],
        [GITHUB_HEADED_BY, json([])],
        [GITHUB_TARGETING, json([])],
        [
          [
            "POST",
            "/graphql",
            "",
            {
              query:
                "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
              variables: {
                input: {
                  repositoryId: "R_app",
                  refUpdates: [
                    {
                      name: "refs/heads/feature",
                      beforeOid: "abc",
                      afterOid: "0000000000000000000000000000000000000000",
                      force: true,
                    },
                  ],
                },
              },
            },
          ],
          json({ data: { updateRefs: { clientMutationId: null } } }),
        ],
      ],
      { comment: "Closing in favor of #43." },
    );
    same(projection, {
      result: {
        number: 42,
        closed: true,
        headSha: "abc",
        commentUrl: "https://github.com/acme/app/pull/42#issuecomment-9",
        branchDeleted: true,
      },
      message:
        "Closed #42 (feature → main) without merging: Superseded by #43. Posted the closing comment (https://github.com/acme/app/pull/42#issuecomment-9). Deleted the remote branch feature; the local worktree was kept.",
      cardIds: [],
    });
  });

  test("a branch an open pull request targets is kept and named", async () => {
    const projection = await close([
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_CLOSE, json(githubPull({ state: "closed" }))],
      [GITHUB_PULL_42, json(githubPull({ state: "closed" }))],
      [GITHUB_HEADED_BY, json([])],
      [GITHUB_TARGETING, json([{ number: 45 }])],
    ]);
    same(projection, {
      result: {
        number: 42,
        closed: true,
        headSha: "abc",
        branchDeleted: false,
        branchKeptReason:
          "#45 still targets it as base, and deleting it could close that pull request; delete it once nothing targets it",
      },
      message:
        "Closed #42 (feature → main) without merging: Superseded by #43. The remote branch feature and the local worktree were kept (deletion was not done: #45 still targets it as base, and deleting it could close that pull request; delete it once nothing targets it).",
      cardIds: [],
    });
  });

  test("a deletion updateRefs rejects is kept with its error", async () => {
    const projection = await close([
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_CLOSE, json(githubPull({ state: "closed" }))],
      [GITHUB_PULL_42, json(githubPull({ state: "closed" }))],
      [GITHUB_HEADED_BY, json([])],
      [GITHUB_TARGETING, json([])],
      [
        [
          "POST",
          "/graphql",
          "",
          {
            query:
              "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
            variables: {
              input: {
                repositoryId: "R_app",
                refUpdates: [
                  {
                    name: "refs/heads/feature",
                    beforeOid: "abc",
                    afterOid: "0000000000000000000000000000000000000000",
                    force: true,
                  },
                ],
              },
            },
          },
        ],
        json({
          errors: [{ message: "Expected refs/heads/feature to be at abc." }],
        }),
      ],
    ]);
    same(projection, {
      result: {
        number: 42,
        closed: true,
        headSha: "abc",
        branchDeleted: false,
        branchDeleteError:
          "GitHub GraphQL query failed: Expected refs/heads/feature to be at abc.",
      },
      message:
        "Closed #42 (feature → main) without merging: Superseded by #43. The remote branch feature and the local worktree were kept (deletion was not done: GitHub GraphQL query failed: Expected refs/heads/feature to be at abc).",
      cardIds: [],
    });
  });

  test("an unconfirmed close keeps the branch and says why", async () => {
    const projection = await close([
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_PULL_42, json(githubPull())],
      [GITHUB_CLOSE, json(githubPull())],
      [GITHUB_PULL_42, json(githubPull())],
    ]);
    same(projection, {
      result: {
        number: 42,
        closed: false,
        headSha: "abc",
        unconfirmedReason:
          "the close was sent but the pull request still reports state open.",
        branchDeleted: false,
        branchKeptReason: "closure was not confirmed",
      },
      message:
        "Sent a request to close #42 (feature → main) without merging, but closure is unconfirmed: Superseded by #43. The remote branch feature and the local worktree were kept (deletion was not done: closure was not confirmed). the close was sent but the pull request still reports state open.",
      cardIds: [],
    });
  });
});

describe("V0 merge-time head-branch deletion", () => {
  const MERGE_OPTIONS = {
    method: "squash" as const,
    deleteBranch: true,
    expectedHeadSha: "abc",
    headBranch: "feature",
  };
  const GITHUB_MERGE: RecordedRequest = [
    "PUT",
    "/repos/acme/app/pulls/42/merge-async",
    "",
    { merge_method: "squash", sha: "abc", merge_action: "direct_merge" },
  ];
  const FORGEJO_MERGE: RecordedRequest = [
    "POST",
    "/api/v1/repos/acme/app/pulls/42/merge",
    "",
    { Do: "squash", delete_branch_after_merge: false, head_commit_id: "abc" },
  ];
  const FORGEJO_OPEN_PULLS: RecordedRequest = [
    "GET",
    "/api/v1/repos/acme/app/pulls",
    "?state=open&limit=50&page=1",
    undefined,
  ];
  const githubMerge = async (exchanges: Exchange[]) => {
    const provider = hostingProviderFor(
      { service: "github", owner: "acme", repo: "app" },
      undefined,
      githubConfig,
    );
    const calls = mockFetch(...exchanges);
    const result = await provider.mergePullRequest(42, MERGE_OPTIONS);
    same(
      calls,
      exchanges.map(([request]) => request),
    );
    return result;
  };
  const forgejoMerge = async (exchanges: Exchange[]) => {
    vi.mocked(getForgejoToolConfig).mockReturnValue(forgejoConfig);
    const provider = hostingProviderFor({
      service: "forgejo",
      owner: "acme",
      repo: "app",
    });
    const calls = mockFetch(...exchanges);
    const result = await provider.mergePullRequest(42, MERGE_OPTIONS);
    same(
      calls,
      exchanges.map(([request]) => request),
    );
    return result;
  };

  test("GitHub deletes a merged head branch nothing targets", async () => {
    same(
      await githubMerge([
        [GITHUB_MERGE, json({ status: "merged" })],
        [GITHUB_TARGETING, json([])],
        [
          ["DELETE", "/repos/acme/app/git/refs/heads/feature", "", undefined],
          empty(204),
        ],
      ]),
      { outcome: "merged", number: 42, method: "squash", branchDeleted: true },
    );
  });

  test("GitHub keeps a merged head branch open pull requests target", async () => {
    same(
      await githubMerge([
        [GITHUB_MERGE, json({ status: "merged" })],
        [GITHUB_TARGETING, json([{ number: 8 }, { number: 9 }])],
      ]),
      {
        outcome: "merged",
        number: 42,
        method: "squash",
        branchDeleted: false,
        branchKeptReason:
          "#8, #9 still target it as base, and deleting it could close them; delete it once nothing targets it",
      },
    );
  });

  test("GitHub keeps a merged head branch whose dependents could not be read", async () => {
    same(
      await githubMerge([
        [GITHUB_MERGE, json({ status: "merged" })],
        [GITHUB_TARGETING, json({ message: "boom" }, 500)],
      ]),
      {
        outcome: "merged",
        number: 42,
        method: "squash",
        branchDeleted: false,
        branchKeptReason:
          'whether another open pull request targets it could not be checked (GitHub API returned HTTP 500 for GET /repos/acme/app/pulls: {"message":"boom"})',
      },
    );
  });

  test("Forgejo deletes a merged head branch nothing targets and confirms it", async () => {
    same(
      await forgejoMerge([
        [FORGEJO_MERGE, empty(200)],
        [
          FORGEJO_OPEN_PULLS,
          json([{ number: 8, base: { ref: "main" }, head: { ref: "other" } }]),
        ],
        [
          ["DELETE", "/api/v1/repos/acme/app/branches/feature", "", undefined],
          empty(204),
        ],
        [
          ["GET", "/api/v1/repos/acme/app/branches/feature", "", undefined],
          json({ message: "branch does not exist" }, 404),
        ],
      ]),
      { outcome: "merged", number: 42, method: "squash", branchDeleted: true },
    );
  });

  test("Forgejo keeps a merged head branch an open pull request targets", async () => {
    same(
      await forgejoMerge([
        [FORGEJO_MERGE, empty(200)],
        [
          FORGEJO_OPEN_PULLS,
          json([
            { number: 8, base: { ref: "feature" }, head: { ref: "child" } },
            { number: 9, base: { ref: "main" }, head: { ref: "other" } },
          ]),
        ],
      ]),
      {
        outcome: "merged",
        number: 42,
        method: "squash",
        branchDeleted: false,
        branchKeptReason:
          "#8 still targets it as base, and deleting it could close that pull request; delete it once nothing targets it",
      },
    );
  });

  test("Forgejo keeps a merged head branch whose dependents could not be read", async () => {
    same(
      await forgejoMerge([
        [FORGEJO_MERGE, empty(200)],
        [FORGEJO_OPEN_PULLS, json({ message: "boom" }, 500)],
      ]),
      {
        outcome: "merged",
        number: 42,
        method: "squash",
        branchDeleted: false,
        branchKeptReason:
          "whether another open pull request targets it could not be checked (Forgejo API returned HTTP 500 for GET /api/v1/repos/acme/app/pulls: boom)",
      },
    );
  });
});
