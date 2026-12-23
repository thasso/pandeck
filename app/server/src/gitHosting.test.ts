/**
 * The git hosting provider seam: remote-URL parsing (ssh/scp-like/https remotes
 * must all resolve to host + owner + repo, and non-repo remotes must resolve to
 * null so no provider is offered), standing review state, and the per-provider
 * merge call — whose two shapes (GitHub merges then deletes the ref; Forgejo
 * does both in one request) are exactly what the seam exists to hide.
 */
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import type { GithubTokenConfig } from "./githubClient.ts";
import type {
  ForgejoApiConfig,
  ForgejoGatewayRequest,
} from "./forgejoClient.ts";
import * as gitExec from "./gitExec.ts";
import { installRemoteForgejo } from "./remoteForgejo.ts";
import { getGithubToolConfig } from "./githubSettings.ts";
import {
  getForgejoToolConfig,
  rememberGatewayForgejoInstance,
  forgetGatewayForgejoInstance,
  updateForgejoSettings,
} from "./forgejoSettings.ts";
import { GIT_PUSH_PREFIX } from "./gateway/gitPush.ts";

vi.mock("./githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
}));
vi.mock("./forgejoSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./forgejoSettings.ts")>()),
  getForgejoToolConfig: vi.fn(),
}));
import type {
  PullRequestCloseResult,
  PullRequestDetail,
  PullRequestMergeResult,
  PullRequestRepositoryCapabilities,
  WorktreePullRequestInfo,
} from "@assistant/shared";
import {
  PullRequestStateUnknownError,
  changesRequestedFromReviews,
  ciBesideReviewGates,
  forgejoPullRequestTitle,
  forgejoReadyPullRequestTitle,
  canonicalGithubPushUrl,
  hostingProviderFor,
  hostingProviderForRepo,
  type RemoteRepoRef,
  invalidateRepositoryCapabilities,
  parseRemoteUrl,
  pickBranchPull,
  repositoryCapabilitiesFor,
  setGithubMergeWaitForTests,
  type GitHostingProvider,
  type PullRequestStackMembers,
} from "./gitHosting.ts";

// Local builders retain each fixture's config while exercising the public factory.
function githubProvider(
  ref: RemoteRepoRef,
  config: GithubTokenConfig,
  signal?: AbortSignal,
) {
  vi.mocked(getGithubToolConfig).mockReturnValue(config);
  return hostingProviderFor(
    { service: "github", owner: ref.owner, repo: ref.repo },
    signal,
  );
}
function forgejoProvider(
  ref: RemoteRepoRef,
  config: ForgejoApiConfig,
  signal?: AbortSignal,
) {
  vi.mocked(getForgejoToolConfig).mockReturnValue(config);
  return hostingProviderFor(
    { service: "forgejo", owner: ref.owner, repo: ref.repo },
    signal,
  );
}

test("the remembered Forgejo instance selects the provider and names the gateway request", async () => {
  updateForgejoSettings({ enabled: true, baseUrl: "https://old.test" });
  const checkout = gitExec.checkoutGitOn("server");
  const gitOptional = vi.fn(async () => ({
    code: 0,
    stdout: "git@g.test:o/r.git\n",
    stderr: "",
  }));
  const git = vi
    .spyOn(gitExec, "checkoutGitOn")
    .mockReturnValue({ ...checkout, gitOptional });
  const requests: ForgejoGatewayRequest[] = [];
  const handle = installRemoteForgejo({
    call: async (request) => {
      requests.push(request);
      return {
        ok: true,
        answer: {
          status: 200,
          totalCount: null,
          location: null,
          body: Buffer.from('{"number":1,"state":"open"}'),
          truncated: false,
          login: "alice",
        },
      };
    },
  });
  handle.connected(true);
  try {
    rememberGatewayForgejoInstance("https://g.test");
    const provider = await hostingProviderForRepo("server", "/fake/repo");
    assert.deepEqual(gitOptional.mock.calls, [
      [["remote", "get-url", "--push", "origin"], "/fake/repo", undefined],
    ]);
    assert.equal(provider?.kind, "forgejo");
    assert.equal(provider.repoWebUrl, "https://g.test/o/r");
    await provider.pullRequestDetail(1);
    assert.deepEqual(
      requests.map(({ instance, path }) => [instance, path]),
      [["https://g.test", "/repos/o/r/pulls/1"]],
    );
  } finally {
    git.mockRestore();
    forgetGatewayForgejoInstance();
    handle.uninstall();
    updateForgejoSettings({ enabled: false, baseUrl: "" });
  }
});

test("parses ssh remotes with ports", () => {
  assert.deepEqual(
    parseRemoteUrl(
      "ssh://git@git.example.com:2222/acme/personal-assistant.git",
    ),
    {
      host: "git.example.com",
      owner: "acme",
      repo: "personal-assistant",
    },
  );
});

test("parses scp-like remotes", () => {
  assert.deepEqual(parseRemoteUrl("git@github.com:acme/dashboard.git"), {
    host: "github.com",
    owner: "acme",
    repo: "dashboard",
  });
  assert.deepEqual(parseRemoteUrl("github.com:owner/repo"), {
    host: "github.com",
    owner: "owner",
    repo: "repo",
  });
});

test("parses https remotes with and without .git", () => {
  assert.deepEqual(parseRemoteUrl("https://git.example.com/team/project.git"), {
    host: "git.example.com",
    owner: "team",
    repo: "project",
  });
  assert.deepEqual(parseRemoteUrl("https://git.example.com/team/project/"), {
    host: "git.example.com",
    owner: "team",
    repo: "project",
  });
});

test("Forgejo draft titles use the WIP convention exactly once", () => {
  assert.equal(
    forgejoPullRequestTitle("Add workflow", true),
    "WIP: Add workflow",
  );
  assert.equal(
    forgejoPullRequestTitle("WIP: Add workflow", true),
    "WIP: Add workflow",
  );
  assert.equal(forgejoPullRequestTitle("Add workflow", false), "Add workflow");
  assert.equal(
    forgejoReadyPullRequestTitle("WIP: Add workflow"),
    "Add workflow",
  );
  assert.equal(forgejoReadyPullRequestTitle("Add workflow"), "Add workflow");
  assert.equal(
    forgejoPullRequestTitle("[WIP] Add workflow", true),
    "[WIP] Add workflow",
  );
  assert.equal(
    forgejoReadyPullRequestTitle("[WIP] Add workflow"),
    "Add workflow",
  );
  assert.equal(forgejoPullRequestTitle("WIP:Feature", true), "WIP:Feature");
  assert.equal(forgejoReadyPullRequestTitle("WIP:Feature"), "Feature");
});

test("local paths and junk resolve to null", () => {
  assert.equal(parseRemoteUrl("/tmp/somewhere/bare.git"), null);
  assert.equal(parseRemoteUrl("../relative/repo"), null);
  assert.equal(parseRemoteUrl(""), null);
  assert.equal(parseRemoteUrl("https://host-only.example.org/"), null);
});

test("Task-1447: the relay's push-route URL parses as its github.com repository; nothing else loopback does", () => {
  const github = (owner: string, repo: string) => ({
    host: "github.com",
    owner,
    repo,
  });
  for (const url of [
    "http://127.0.0.1:1234/github-git/castlabs/x.git",
    "http://127.0.0.1:1234/github-git/castlabs/x",
    "http://127.0.0.1:1234/github-git/castlabs/x.git/",
    " http://127.0.0.1:65535/github-git/castlabs/x.git\n",
  ]) {
    assert.deepEqual(parseRemoteUrl(url), github("castlabs", "x"), url);
    assert.equal(
      canonicalGithubPushUrl(url),
      "https://github.com/castlabs/x.git",
      url,
    );
  }
  assert.deepEqual(
    parseRemoteUrl("http://127.0.0.1:1/github-git/Other_Owner/my.repo-2.git"),
    github("Other_Owner", "my.repo-2"),
  );
  // Not the exact form: today's generic result, and no canonical URL.
  for (const [url, generic] of [
    [
      "http://127.0.0.1/github-git/castlabs/x.git",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "https://127.0.0.1:1234/github-git/castlabs/x.git",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://localhost:1234/github-git/castlabs/x.git",
      { host: "localhost", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://127.0.0.1:1234/github-git/castlabs/x/extra",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://user:secret@127.0.0.1:1234/github-git/castlabs/x.git",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://127.0.0.1:1234/github-git/castlabs/x.git?q=1",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://127.0.0.1:1234/github-git/castlabs/x.git#f",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    [
      "http://127.0.0.1:0/github-git/castlabs/x.git",
      { host: "127.0.0.1", owner: "github-git", repo: "castlabs" },
    ],
    ["http://127.0.0.1:99999/github-git/castlabs/x.git", null],
    [
      "http://127.0.0.1:1234/other/castlabs/x.git",
      { host: "127.0.0.1", owner: "other", repo: "castlabs" },
    ],
  ] as const) {
    assert.deepEqual(parseRemoteUrl(url), generic, url);
    assert.equal(canonicalGithubPushUrl(url), url, url);
  }
  // Every other form is unchanged by the canonical URL.
  for (const url of [
    "git@github.com:castlabs/x.git",
    "https://github.com/castlabs/x.git",
    "ssh://git@github.com/castlabs/x.git",
    "/tmp/somewhere/bare.git",
  ])
    assert.equal(canonicalGithubPushUrl(url), url, url);
});

test("Task-1447: the resolver's route prefix is the gateway's", () => {
  assert.equal(GIT_PUSH_PREFIX, "/github-git/");
  // `gitHosting.ts`'s copy is module-private; the parse above proves it.
  assert.deepEqual(
    parseRemoteUrl(`http://127.0.0.1:1${GIT_PUSH_PREFIX}o/r.git`),
    { host: "github.com", owner: "o", repo: "r" },
  );
});

/* --------------------------- standing review state -------------------------- */

test("reports changes requested from a standing review", () => {
  assert.equal(
    changesRequestedFromReviews([
      {
        state: "REQUEST_CHANGES",
        user: { login: "ana" },
        submitted_at: "2026-01-01T00:00:00Z",
      },
    ]),
    true,
  );
  assert.equal(
    changesRequestedFromReviews([
      { state: "CHANGES_REQUESTED", user: { login: "ana" } },
    ]),
    true,
  );
});

// A reviewer who asked for changes and then approved has withdrawn the
// objection; only their LATEST review counts.
test("a later approval from the same reviewer withdraws the objection", () => {
  assert.equal(
    changesRequestedFromReviews([
      {
        state: "CHANGES_REQUESTED",
        user: { login: "ana" },
        submitted_at: "2026-01-01T00:00:00Z",
      },
      {
        state: "APPROVED",
        user: { login: "ana" },
        submitted_at: "2026-01-02T00:00:00Z",
      },
    ]),
    false,
  );
});

test("another reviewer's objection still stands", () => {
  assert.equal(
    changesRequestedFromReviews([
      {
        state: "CHANGES_REQUESTED",
        user: { login: "ana" },
        submitted_at: "2026-01-01T00:00:00Z",
      },
      {
        state: "APPROVED",
        user: { login: "ana" },
        submitted_at: "2026-01-02T00:00:00Z",
      },
      {
        state: "REQUEST_CHANGES",
        user: { login: "bo" },
        submitted_at: "2026-01-03T00:00:00Z",
      },
    ]),
    true,
  );
});

test("stale, dismissed, pending and comment-only reviews never object", () => {
  assert.equal(
    changesRequestedFromReviews([
      { state: "CHANGES_REQUESTED", user: { login: "ana" }, stale: true },
    ]),
    false,
  );
  assert.equal(
    changesRequestedFromReviews([
      { state: "CHANGES_REQUESTED", user: { login: "ana" }, dismissed: true },
    ]),
    false,
  );
  assert.equal(
    changesRequestedFromReviews([
      { state: "DISMISSED", user: { login: "ana" } },
    ]),
    false,
  );
  assert.equal(
    changesRequestedFromReviews([{ state: "PENDING", user: { login: "ana" } }]),
    false,
  );
  assert.equal(
    changesRequestedFromReviews([
      { state: "COMMENTED", user: { login: "ana" } },
    ]),
    false,
  );
  assert.equal(changesRequestedFromReviews([]), false);
});

/* ------------------------- which PR belongs to a branch ------------------------ */

// A branch can carry several pull requests over its life. An open one is the
// current one; otherwise the most recently updated, which is how a MERGED PR —
// the only signal that ends a branch — becomes reachable at all.
test("prefers the first open pull request, else the most recent terminal one", () => {
  assert.equal(
    pickBranchPull([{ state: "closed" }, { state: "open" }])?.state,
    "open",
  );
  assert.deepEqual(
    pickBranchPull([
      { state: "open", number: 1 },
      { state: "open", number: 2 },
    ]),
    { state: "open", number: 1 },
  );
  // Callers pass newest-first, so the head is the most recently updated.
  assert.deepEqual(
    pickBranchPull([{ state: "closed", merged: true }, { state: "closed" }]),
    {
      state: "closed",
      merged: true,
    },
  );
  assert.equal(pickBranchPull([]), undefined);
});

/* ------------------------------ description edit ----------------------------- */

test.each([
  {
    name: "GitHub",
    make: () =>
      githubProvider(
        { host: "github.com", owner: "acme", repo: "repo" },
        { token: "t", apiBaseUrl: "https://api.github.com" },
      ),
    path: "/repos/acme/repo/pulls/7",
  },
  {
    name: "Forgejo",
    make: () =>
      forgejoProvider(
        { host: "git.example.com", owner: "acme", repo: "repo" },
        { baseUrl: "https://git.example.com", token: "t" },
      ),
    path: "/api/v1/repos/acme/repo/pulls/7",
  },
])(
  "$name reads and replaces only the pull request's body",
  async ({ make, path }) => {
    const provider = make();
    const calls = await withRecordedFetch(
      (req) => (req.method === "GET" ? { number: 7, body: null } : {}),
      async () => {
        assert.equal(await provider.pullRequestBody(7), "");
        await provider.editPullRequestBody(7, "## Notes for Percy");
      },
    );
    assert.deepEqual(
      calls.map((call) => `${call.method} ${call.path}`),
      [`GET ${path}`, `PATCH ${path}`],
    );
    assert.deepEqual(calls[1]!.body, { body: "## Notes for Percy" });
  },
);

/* -------------------------- draft → ready lifecycle ------------------------- */

test("GitHub marks a draft ready through GraphQL", async () => {
  const provider = githubProvider(
    { host: "github.com", owner: "acme", repo: "repo" },
    { token: "t", apiBaseUrl: "https://api.github.com" },
  );
  const calls = await withRecordedFetch(
    (req) =>
      req.method === "GET"
        ? { number: 7, title: "Task-509", node_id: "PR_node", draft: true }
        : {
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { title: "Task-509" },
              },
            },
          },
    async () => {
      assert.deepEqual(await provider.markPullRequestReady?.(7), {
        title: "Task-509",
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    ["GET /repos/acme/repo/pulls/7", "POST /graphql"],
  );
  assert.match(JSON.stringify(calls[1]!.body), /markPullRequestReadyForReview/);
});

test("GitHub refuses a missing GraphQL mutation confirmation", async () => {
  const provider = githubProvider(
    { host: "github.com", owner: "acme", repo: "repo" },
    { token: "t", apiBaseUrl: "https://api.github.com" },
  );
  await withRecordedFetch(
    (req) =>
      req.method === "GET"
        ? { number: 7, node_id: "PR_node", draft: true }
        : { data: {} },
    async () => {
      await assert.rejects(provider.markPullRequestReady(7), /did not confirm/);
    },
  );
});

test("Forgejo marks a WIP pull request ready by patching the issue title once", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const calls = await withRecordedFetch(
    () => ({ number: 7, title: "WIP: Task-509" }),
    async () => {
      assert.deepEqual(await provider.markPullRequestReady?.(7), {
        title: "Task-509",
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /api/v1/repos/acme/repo/pulls/7",
      "PATCH /api/v1/repos/acme/repo/issues/7",
    ],
  );
  assert.deepEqual(calls[1]!.body, { title: "Task-509" });
});

test("Forgejo recognizes and removes the bracketed WIP marker", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const calls = await withRecordedFetch(
    () => ({ number: 7, title: "[WIP] Feature", state: "open", merged: false }),
    async () => {
      assert.equal((await provider.pullRequestDetail(7))?.draft, true);
      assert.deepEqual(await provider.markPullRequestReady(7), {
        title: "Feature",
      });
    },
  );
  assert.deepEqual(calls.at(-1)?.body, { title: "Feature" });
});

test("Forgejo refuses a draft without a removable WIP marker", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const calls = await withRecordedFetch(
    () => ({ number: 7, title: "Feature", draft: true }),
    async () => {
      await assert.rejects(
        provider.markPullRequestReady(7),
        /without a removable WIP/,
      );
    },
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET"],
  );
});

/* ------------------------------- CI rollups -------------------------------- */

test("an observed Forgejo failure stays red when the bounded result is truncated", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        statuses: [{ context: "test", status: "failure" }],
      }),
      { status: 200, headers: { "x-total-count": "150" } },
    )) as typeof fetch;
  try {
    assert.equal((await provider.refChecks("abc")).state, "failure");
    assert.equal((await provider.ciStatus("abc"))?.state, "failure");
  } finally {
    globalThis.fetch = original;
  }
});

test("an observed GitHub failure stays red when the bounded result is truncated", async () => {
  const provider = githubProvider(
    { host: "github.com", owner: "acme", repo: "repo" },
    { token: "t", apiBaseUrl: "https://api.github.com" },
  );
  await withRecordedFetch(
    (request) =>
      request.path.endsWith("/check-runs")
        ? {
            total_count: 150,
            check_runs: [
              {
                name: "test",
                status: "completed",
                conclusion: "failure",
              },
            ],
          }
        : { total_count: 0, statuses: [] },
    async () => {
      assert.equal((await provider.refChecks("abc")).state, "failure");
      assert.equal((await provider.ciStatus("abc"))?.state, "failure");
    },
  );
});

/* ------------------------------ review gates ------------------------------ */

// A review bot such as Percival fails its own check while its findings are
// open. With its "changes requested" review standing, that is a review, and
// reading it as CI painted the pull request red instead of "Review".
const percivalReview = {
  changesRequested: true,
  changesRequestedByApps: ["cl-percy"],
};

function gatedCi(failedApps: Array<string | null>) {
  return {
    state: "failure" as const,
    url: "https://github.com/acme/repo/runs/1",
    total: 3,
    failedApps,
    besideFailures: {
      state: "success" as const,
      url: "https://github.com/acme/repo/runs/2",
    },
  };
}

test("a failing check from an app requesting changes is review, not CI", () => {
  assert.deepEqual(ciBesideReviewGates(gatedCi(["cl-percy"]), percivalReview), {
    state: "success",
    url: "https://github.com/acme/repo/runs/2",
    total: 3,
  });
});

test("any other failure keeps the whole state red", () => {
  // A failing build beside the review check, a legacy status, and a failing
  // check from an app without a standing objection are all CI.
  for (const failedApps of [
    ["cl-percy", "github-actions"],
    ["cl-percy", null],
    ["other-bot"],
  ])
    assert.deepEqual(ciBesideReviewGates(gatedCi(failedApps), percivalReview), {
      state: "failure",
      url: "https://github.com/acme/repo/runs/1",
      total: 3,
    });
});

test("without a standing change request the app's failure stays CI", () => {
  for (const review of [
    null,
    undefined,
    { changesRequested: false, changesRequestedByApps: ["cl-percy"] },
    // A person objects; the app's failing check is still unexplained.
    { changesRequested: true },
  ])
    assert.equal(
      ciBesideReviewGates(gatedCi(["cl-percy"]), review)?.state,
      "failure",
    );
});

test("a gated failure beside a running check is pending", () => {
  assert.equal(
    ciBesideReviewGates(
      {
        ...gatedCi(["cl-percy"]),
        besideFailures: { state: "pending" },
      },
      percivalReview,
    )?.state,
    "pending",
  );
});

test("GitHub reads the app behind failed checks and change requests", async () => {
  const provider = githubProvider(
    { host: "github.com", owner: "acme", repo: "repo" },
    { token: "t", apiBaseUrl: "https://api.github.com" },
  );
  await withRecordedFetch(
    (request) =>
      request.path.endsWith("/check-runs")
        ? {
            total_count: 2,
            check_runs: [
              {
                name: "Percival",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/acme/repo/runs/1",
                app: { name: "cl-percy", slug: "cl-percy" },
              },
              {
                name: "test",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/acme/repo/runs/2",
                app: { name: "GitHub Actions", slug: "github-actions" },
              },
            ],
          }
        : request.path.endsWith("/status")
          ? { total_count: 0, statuses: [] }
          : [
              {
                state: "CHANGES_REQUESTED",
                user: { login: "cl-percy[bot]" },
                submitted_at: "2026-10-12T18:05:23Z",
              },
              {
                state: "CHANGES_REQUESTED",
                user: { login: "ana" },
                submitted_at: "2026-10-12T18:06:00Z",
              },
            ],
    async () => {
      const review = await provider.pullRequestReview(19);
      assert.deepEqual(review, {
        changesRequested: true,
        changesRequestedByApps: ["cl-percy"],
      });
      assert.deepEqual(
        ciBesideReviewGates(await provider.ciStatus("abc"), review),
        {
          state: "success",
          url: "https://github.com/acme/repo/runs/2",
          total: 2,
        },
      );
    },
  );
});

/** Answers review pages from `pages`, linking each to the next like GitHub. */
async function withPagedReviews(
  pages: (page: number) => unknown[],
  lastPage: number,
  run: (provider: GitHostingProvider) => Promise<void>,
): Promise<number[]> {
  const provider = githubProvider(
    { host: "github.com", owner: "acme", repo: "repo" },
    { token: "t", apiBaseUrl: "https://api.github.com" },
  );
  const requested: number[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get("page") ?? "1");
    requested.push(page);
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    return new Response(JSON.stringify(pages(page)), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(page < lastPage ? { link: `<${next}>; rel="next"` } : {}),
      },
    });
  }) as typeof fetch;
  try {
    await run(provider);
  } finally {
    globalThis.fetch = original;
  }
  return requested;
}

// Reviews come oldest first: an app's objection on page 1 may have been
// withdrawn on page 2, and only the whole history can say it still stands.
test("an app's later approval on another page withdraws its objection", async () => {
  const requested = await withPagedReviews(
    (page) =>
      page === 1
        ? [
            {
              state: "CHANGES_REQUESTED",
              user: { login: "cl-percy[bot]" },
              submitted_at: "2026-10-12T18:05:23Z",
            },
            {
              state: "CHANGES_REQUESTED",
              user: { login: "ana" },
              submitted_at: "2026-10-12T18:06:00Z",
            },
          ]
        : [
            {
              state: "APPROVED",
              user: { login: "cl-percy[bot]" },
              submitted_at: "2026-10-12T18:13:22Z",
            },
          ],
    2,
    async (provider) => {
      const review = await provider.pullRequestReview(19);
      assert.deepEqual(review, { changesRequested: true });
      assert.equal(
        ciBesideReviewGates(gatedCi(["cl-percy"]), review)?.state,
        "failure",
      );
    },
  );
  assert.deepEqual(requested, [1, 2]);
});

test("a review history past the page cap is unknown", async () => {
  await withPagedReviews(
    () => [{ state: "CHANGES_REQUESTED", user: { login: "cl-percy[bot]" } }],
    Number.POSITIVE_INFINITY,
    async (provider) => {
      assert.equal(await provider.pullRequestReview(19), null);
    },
  );
});

test("Forgejo reviews name no apps", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  await withRecordedFetch(
    () => [{ state: "REQUEST_CHANGES", user: { login: "percy[bot]" } }],
    async () => {
      assert.deepEqual(await provider.pullRequestReview(3), {
        changesRequested: true,
      });
    },
  );
});

/* ---------------------------- mergeability detail --------------------------- */

// Forgejo has no "still computing" value: it answers `mergeable: false` for
// every work-in-progress pull request, whatever its base looks like. Reading a
// draft's `false` as a conflict paused a Workflow Run on a phantom base
// conflict (Task 535), so it travels as the unknown `null` instead.
test("a Forgejo draft's mergeability is unknown, not conflicting", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const pull = {
    number: 7,
    state: "open",
    merged: false,
    mergeable: false,
    head: { ref: "feature", sha: "a".repeat(40) },
    base: { ref: "main" },
  };

  await withRecordedFetch(
    () => ({ ...pull, title: "WIP: Task-509" }),
    async () => {
      const detail = await provider.pullRequestDetail(7);
      assert.equal(detail?.draft, true);
      assert.equal(detail?.mergeable, null);
    },
  );
  await withRecordedFetch(
    () => ({ ...pull, title: "Task-509", draft: true }),
    async () => {
      assert.equal((await provider.pullRequestDetail(7))?.mergeable, null);
    },
  );
  // Once it is reviewable the same answer is the provider's real one.
  await withRecordedFetch(
    () => ({ ...pull, title: "Task-509" }),
    async () => {
      const detail = await provider.pullRequestDetail(7);
      assert.equal(detail?.draft, false);
      assert.equal(detail?.mergeable, false);
    },
  );
});

/* ------------------------------ merging a PR -------------------------------- */

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
  /** Flattened query string; paging tests read `page`/`state` off it. */
  query: Record<string, string>;
}

/** Drive a real provider against a stubbed hosting API, recording every call. */
async function withRecordedFetch(
  respond: (req: RecordedRequest) => unknown,
  run: () => Promise<void>,
): Promise<RecordedRequest[]> {
  const calls: RecordedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const call: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      query: Object.fromEntries(url.searchParams),
    };
    calls.push(call);
    return new Response(JSON.stringify(respond(call) ?? {}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

/**
 * Like {@link withRecordedFetch}, with the STATUS in the script's hands too:
 * `respond` answers `[status, body]`, and `undefined` is `[200, {}]`.
 */
async function withScriptedFetch(
  respond: (req: RecordedRequest) => [number, unknown] | undefined,
  run: () => Promise<void>,
): Promise<RecordedRequest[]> {
  const calls: RecordedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    const call: RecordedRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      query: Object.fromEntries(url.searchParams),
    };
    calls.push(call);
    const [status, body] = respond(call) ?? [200, {}];
    return new Response(JSON.stringify(body ?? {}), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

/**
 * The merge wait on a fake clock: every wait advances it, and `advance` lets a
 * slow request do the same, so the absolute budget counts polls exactly.
 */
function fakeMergeWait(budgetMs = 10_000, delayMs = 1_000) {
  let clock = 0;
  setGithubMergeWaitForTests({
    budgetMs,
    delaysMs: [delayMs],
    now: () => clock,
    pause: async (ms, signal) => {
      if (signal?.aborted) return false;
      clock += ms;
      return true;
    },
  });
  return {
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const GITHUB_PULL_7 = {
  number: 7,
  state: "open",
  head: { ref: "feature", sha: "head-1" },
  base: { ref: "main" },
};

/**
 * A GitHub that merges #7 the way `merges` scripts it — the PUT's answer, then
 * one per poll — with nothing open on `feature`, the branch it deletes.
 */
function githubMergeScript(
  merges: Array<[number, unknown]>,
  overrides: (req: RecordedRequest) => [number, unknown] | undefined = () =>
    undefined,
): (req: RecordedRequest) => [number, unknown] | undefined {
  return (req) => {
    const override = overrides(req);
    if (override) return override;
    if (req.path.includes("/merge-async")) return merges.shift() ?? [200, {}];
    if (req.method === "GET" && req.path === "/repos/acme/repo/pulls")
      return [200, []];
    if (req.method === "GET") return [200, GITHUB_PULL_7];
    return [200, {}];
  };
}

function mergeCalls(calls: RecordedRequest[]): string[] {
  return calls.map(
    (call) =>
      `${call.method} ${call.path}${call.query.base ? `?base=${call.query.base}` : ""}`,
  );
}

// Deleting the remote branch is part of MERGING, not a second step callers
// orchestrate — so each provider must do both from one seam call, in the way
// its own API expects. GitHub merges asynchronously: the PUT is accepted, the
// request is followed, and only a CONFIRMED merge deletes anything.
test("GitHub merges through merge-async, follows the request, then deletes the head ref", async () => {
  fakeMergeWait();
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  try {
    const calls = await withScriptedFetch(
      githubMergeScript([
        // The MESSAGE says "enqueued" for a direct merge too; only `status`
        // decides.
        [
          202,
          {
            status: "pending",
            details: { uuid: "req-1", message: "Merge request enqueued." },
          },
        ],
        [200, { status: "pending", details: { uuid: "req-1" } }],
        [200, { status: "merged", details: { uuid: "req-1", sha: "landed" } }],
      ]),
      async () => {
        result = await provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: true,
          expectedHeadSha: "reviewed-head",
        });
      },
    );

    assert.deepEqual(mergeCalls(calls), [
      "GET /repos/acme/repo/pulls/7",
      "PUT /repos/acme/repo/pulls/7/merge-async",
      "GET /repos/acme/repo/pulls/7/merge-async/req-1",
      "GET /repos/acme/repo/pulls/7/merge-async/req-1",
      "GET /repos/acme/repo/pulls?base=feature",
      "DELETE /repos/acme/repo/git/refs/heads/feature",
    ]);
    // "Merge now", on exactly this head, by the repository's own rules: the
    // default action would ENQUEUE on a merge-queue base, and the rules are
    // never bypassed.
    assert.deepEqual(calls[1]!.body, {
      merge_method: "squash",
      sha: "reviewed-head",
      merge_action: "direct_merge",
    });
    assert.equal(calls[4]!.query.state, "open");
    assert.equal(result?.outcome, "merged");
    assert.equal(result?.outcome === "merged" && result.branchDeleted, true);
  } finally {
    setGithubMergeWaitForTests();
  }
});

test("a GitHub merge answered merged at once is not polled", async () => {
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    githubMergeScript([
      [200, { status: "merged", details: { uuid: "req-1" } }],
    ]),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "merge",
        deleteBranch: false,
        expectedHeadSha: "head-1",
      });
    },
  );
  assert.deepEqual(mergeCalls(calls), [
    "PUT /repos/acme/repo/pulls/7/merge-async",
  ]);
  assert.deepEqual(result, {
    outcome: "merged",
    number: 7,
    method: "merge",
    branchDeleted: false,
  });
});

// A 409 names the merge request ALREADY running for this pull request — a
// retry after a lost answer, say. Following it is what makes retrying safe,
// but only when it is THIS merge: same head, method and action.
const DUPLICATE = {
  status: "pending",
  details: {
    message: "A merge request already exists for this pull request.",
    uuid: "req-0",
    merge_method: "squash",
    merge_action: "direct_merge",
    expected_head_sha: "HEAD-1",
  },
};

test("a GitHub 409 adopts the request already running when it is this merge", async () => {
  fakeMergeWait();
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  try {
    const calls = await withScriptedFetch(
      githubMergeScript([
        [409, DUPLICATE],
        [200, { status: "merged", details: { uuid: "req-0" } }],
      ]),
      async () => {
        result = await provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: false,
          expectedHeadSha: "head-1",
        });
      },
    );
    assert.deepEqual(mergeCalls(calls), [
      "PUT /repos/acme/repo/pulls/7/merge-async",
      "GET /repos/acme/repo/pulls/7/merge-async/req-0",
    ]);
    assert.equal(result?.outcome, "merged");
  } finally {
    setGithubMergeWaitForTests();
  }
});

test("a GitHub 409 for someone else's merge request is refused, not adopted", async () => {
  const provider = githubTestProvider();
  for (const mismatch of [
    { expected_head_sha: "other-head" },
    { merge_method: "rebase" },
    { merge_action: "default" },
  ]) {
    const calls = await withScriptedFetch(
      githubMergeScript([
        [409, { ...DUPLICATE, details: { ...DUPLICATE.details, ...mismatch } }],
      ]),
      async () => {
        await assert.rejects(
          provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch: false,
            expectedHeadSha: "head-1",
          }),
          /already running another merge request for pull request #7/,
        );
      },
    );
    assert.deepEqual(mergeCalls(calls), [
      "PUT /repos/acme/repo/pulls/7/merge-async",
    ]);
  }
});

// Every refusal body is JSON with `status`/`details`, and GitHub's own words
// are what the user reads — which the seam's refusal classification then
// reads the pull request about.
test("a GitHub refusal to merge throws with GitHub's message", async () => {
  const provider = githubTestProvider();
  for (const [status, body, pattern] of [
    [
      400,
      {
        status: "failed",
        details: { message: "Pull request head branch was modified." },
      },
      /#7 head moved since it was checked \(GitHub: Pull request head branch was modified\.\); nothing was merged/,
    ],
    [
      400,
      { status: "failed", details: { message: "Pull request is closed." } },
      /GitHub refused to merge pull request #7: Pull request is closed\./,
    ],
    [
      409,
      { message: "Conflict" },
      /refused to merge pull request #7: Conflict/,
    ],
    [
      403,
      { message: "Resource not accessible by integration" },
      /Resource not accessible by integration/,
    ],
  ] as const)
    await withScriptedFetch(githubMergeScript([[status, body]]), async () => {
      await assert.rejects(
        provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: true,
          expectedHeadSha: "head-1",
          headBranch: "feature",
        }),
        pattern,
      );
    });
});

// A draft BELOW the target is accepted and only fails on the poll; the
// failure's own words are what the user needs.
test("a GitHub merge request that failed throws with its details", async () => {
  fakeMergeWait();
  const provider = githubTestProvider();
  try {
    const calls = await withScriptedFetch(
      githubMergeScript([
        [202, { status: "pending", details: { uuid: "req-1" } }],
        [
          200,
          {
            status: "failed",
            details: {
              uuid: "req-1",
              message:
                "Pull request must be open and not in draft mode in order to be merged.",
            },
          },
        ],
      ]),
      async () => {
        await assert.rejects(
          provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch: true,
            expectedHeadSha: "head-1",
            headBranch: "feature",
          }),
          /refused to merge pull request #7: Pull request must be open and not in draft mode/,
        );
      },
    );
    assert.ok(!calls.some((call) => call.method === "DELETE"));
  } finally {
    setGithubMergeWaitForTests();
  }
});

// Everything between "accepted" and "merged" is PENDING: never a merge, never
// a refusal, and nothing that follows a merge — the branch above all.
for (const [name, merges, reason] of [
  [
    "queued instead of merged",
    [[200, { status: "enqueued", details: { uuid: "req-1" } }]],
    /merge queue/,
  ],
  [
    "still running when the wait ends",
    [
      [202, { status: "pending", details: { uuid: "req-1" } }],
      [200, { status: "pending", details: { uuid: "req-1" } }],
      [200, { status: "pending", details: { uuid: "req-1" } }],
    ],
    /had not finished merging it/,
  ],
  [
    "whose status cannot be read",
    [
      [202, { status: "pending", details: { uuid: "req-1" } }],
      [500, { message: "boom" }],
    ],
    /status could not be read/,
  ],
  ["answered with no request to follow", [[202, {}]], /no request to follow/],
] as const)
  test(`a GitHub merge ${name} comes back pending and deletes nothing`, async () => {
    fakeMergeWait();
    const provider = githubTestProvider();
    let result: PullRequestMergeResult | undefined;
    try {
      const calls = await withScriptedFetch(
        githubMergeScript(merges.map(([status, body]) => [status, body])),
        async () => {
          result = await provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch: true,
            expectedHeadSha: "head-1",
            headBranch: "feature",
          });
        },
      );
      assert.equal(result?.outcome, "pending");
      assert.match(
        result?.outcome === "pending" ? result.pendingReason : "",
        reason,
      );
      assert.ok(
        !calls.some(
          (call) =>
            call.method === "DELETE" || call.path === "/repos/acme/repo/pulls",
        ),
      );
    } finally {
      setGithubMergeWaitForTests();
    }
  });

// The bound is absolute: each poll's own request time counts, so slow answers
// cannot hold the pull request's lock for eleven request timeouts.
test("a GitHub merge wait counts slow polls against its absolute budget", async () => {
  const clock = fakeMergeWait(10_000, 1_000);
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  try {
    const calls = await withScriptedFetch(
      (req) => {
        if (req.method === "PUT")
          return [202, { status: "pending", details: { uuid: "req-1" } }];
        if (req.path.includes("/merge-async/")) {
          clock.advance(4_000);
          return [200, { status: "pending", details: { uuid: "req-1" } }];
        }
        return [200, GITHUB_PULL_7];
      },
      async () => {
        result = await provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: false,
          expectedHeadSha: "head-1",
        });
      },
    );
    // 1 s wait + 4 s poll, twice, is the whole 10 s budget.
    assert.equal(
      calls.filter((call) => call.path.includes("/merge-async/")).length,
      2,
    );
    assert.equal(result?.outcome, "pending");
    assert.match(
      result?.outcome === "pending" ? result.pendingReason : "",
      /had not finished merging it/,
    );
  } finally {
    setGithubMergeWaitForTests();
  }
});

// A read before the merge happens only for a caller that could not prove the
// pull request. It must not pass a stack the caller did not bind: one created
// around the pull request after the caller looked would merge the ones below.
test("a GitHub fallback pre-merge read refuses a stack the caller did not bind", async () => {
  const provider = githubTestProvider();
  const stacked = {
    ...GITHUB_PULL_7,
    stack: { number: 3, size: 2, position: 2, base: { ref: "main" } },
  };
  for (const expectedStack of [undefined, null]) {
    const calls = await withScriptedFetch(
      () => [200, stacked],
      async () => {
        await assert.rejects(
          provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch: true,
            expectedBaseBranch: "main",
            ...(expectedStack === null ? { expectedStack } : {}),
          }),
          /is in stack 3 \(2 of 2 on main\), which is not what this merge was decided for; nothing was merged/,
        );
      },
    );
    assert.deepEqual(mergeCalls(calls), ["GET /repos/acme/repo/pulls/7"]);
  }
  // The stack the caller bound passes.
  const calls = await withScriptedFetch(
    (req) =>
      req.method === "GET"
        ? [200, stacked]
        : [200, { status: "merged", details: {} }],
    async () => {
      await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: false,
        expectedBaseBranch: "main",
        expectedStack: { number: 3, size: 2, position: 2, baseBranch: "main" },
      });
    },
  );
  assert.deepEqual(mergeCalls(calls), [
    "GET /repos/acme/repo/pulls/7",
    "PUT /repos/acme/repo/pulls/7/merge-async",
  ]);
});

// The watcher follows a request that came back pending; GitHub forgets one
// 24 h after its last update, which is an answer of its own.
test("GitHub reports where an accepted merge request stands", async () => {
  const provider = githubTestProvider();
  const answers: Array<[number, unknown]> = [
    [200, { status: "pending", details: { uuid: "req-1" } }],
    [200, { status: "enqueued", details: { uuid: "req-1" } }],
    [200, { status: "merged", details: { uuid: "req-1", sha: "landed" } }],
    [
      200,
      {
        status: "failed",
        details: { uuid: "req-1", message: "Pull request is closed." },
      },
    ],
    [404, { message: "Not Found" }],
  ];
  const seen: unknown[] = [];
  const calls = await withScriptedFetch(
    () => answers.shift(),
    async () => {
      for (let i = 0; i < 5; i += 1)
        seen.push(await provider.mergeRequestStatus!(7, "req-1"));
    },
  );
  assert.deepEqual(seen, [
    { status: "pending" },
    { status: "pending" },
    { status: "merged" },
    { status: "failed", message: "Pull request is closed." },
    { status: "expired" },
  ]);
  assert.equal(calls[0]!.path, "/repos/acme/repo/pulls/7/merge-async/req-1");
});

test("a cancelled wait comes back pending with the request id", async () => {
  const controller = new AbortController();
  const provider = githubProvider(
    GITHUB_REF,
    { token: "t", apiBaseUrl: "https://api.github.com" },
    controller.signal,
  );
  let result: PullRequestMergeResult | undefined;
  await withScriptedFetch(
    githubMergeScript([], (req) => {
      if (req.method !== "PUT") return undefined;
      controller.abort();
      return [202, { status: "pending", details: { uuid: "req-1" } }];
    }),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "head-1",
        headBranch: "feature",
      });
    },
  );
  assert.deepEqual(result, {
    outcome: "pending",
    number: 7,
    method: "squash",
    requestId: "req-1",
    pendingReason: "waiting for GitHub's answer was cancelled",
  });
});

// The merged head is the base of the pull request stacked on it. On a PLAIN
// chain of pull requests (a Pandeck-managed stack, not a native one) GitHub
// does not retarget that child: deleting the base CLOSES it at once (seen live
// 2026-10-13, and it stays closed). So a branch something still targets is
// kept, and so is one whose dependents could not be read.
test("GitHub keeps a merged head branch an open pull request targets, since deleting it closes that pull request", async () => {
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    githubMergeScript([[200, { status: "merged" }]], (req) =>
      req.method === "GET" && req.path === "/repos/acme/repo/pulls"
        ? [200, [{ number: 8 }, { number: 9 }]]
        : undefined,
    ),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "head-1",
        headBranch: "feature",
      });
    },
  );
  assert.ok(!calls.some((call) => call.method === "DELETE"));
  assert.equal(result?.outcome, "merged");
  if (result?.outcome !== "merged") return;
  assert.equal(result.branchDeleted, false);
  assert.match(result.branchKeptReason ?? "", /#8, #9 still target it as base/);
});

test("GitHub keeps a merged head branch whose dependents could not be read", async () => {
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    githubMergeScript([[200, { status: "merged" }]], (req) =>
      req.method === "GET" && req.path === "/repos/acme/repo/pulls"
        ? [200, { message: "not a list" }]
        : undefined,
    ),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "head-1",
        headBranch: "feature",
      });
    },
  );
  assert.ok(!calls.some((call) => call.method === "DELETE"));
  assert.match(
    result?.outcome === "merged" ? (result.branchKeptReason ?? "") : "",
    /could not be checked/,
  );
});

// The merge already landed by the time the ref is deleted, so a refused
// deletion (protected branch, someone else got there first) must not be
// reported as a failed merge.
test("a GitHub branch deletion that fails still reports a merged pull request", async () => {
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  await withScriptedFetch(
    githubMergeScript([[200, { status: "merged" }]], (req) =>
      req.method === "DELETE" ? [422, { message: "protected" }] : undefined,
    ),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "merge",
        deleteBranch: true,
      });
    },
  );
  assert.equal(result?.outcome, "merged");
  if (result?.outcome !== "merged") return;
  assert.equal(result.branchDeleted, false);
  assert.match(result.branchDeleteError ?? "", /422/);
});

/** A Forgejo that merges #7 and lists `open` as its open pull requests. */
function forgejoMergeScript(
  open: unknown,
  branchAfter: [number, unknown],
): (req: RecordedRequest) => [number, unknown] | undefined {
  return (req) => {
    if (req.method === "GET" && req.path === "/api/v1/repos/acme/repo/pulls")
      return [200, open];
    if (req.method === "GET" && req.path.includes("/branches/"))
      return branchAfter;
    if (req.method === "GET")
      return [200, { number: 7, head: { ref: "feature", sha: "head-1" } }];
    return [200, {}];
  };
}

// Forgejo could delete the branch inside the merge request, but only blindly;
// the same dependents guard needs the merge to come first.
test("Forgejo merges, then deletes the branch nothing targets and confirms it", async () => {
  const provider = forgejoTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    forgejoMergeScript(
      [{ number: 8, base: { ref: "main" } }],
      [404, { message: "not found" }],
    ),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "rebase",
        deleteBranch: true,
        expectedHeadSha: "reviewed-head",
      });
    },
  );

  // The caller named no branch, so the pull request is read ONCE — before the
  // merge, where it also binds the target — and the branch it reported is what
  // is deleted and confirmed afterwards.
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /api/v1/repos/acme/repo/pulls/7",
      "POST /api/v1/repos/acme/repo/pulls/7/merge",
      "GET /api/v1/repos/acme/repo/pulls",
      "DELETE /api/v1/repos/acme/repo/branches/feature",
      "GET /api/v1/repos/acme/repo/branches/feature",
    ],
  );
  assert.deepEqual(calls[1]!.body, {
    Do: "rebase",
    delete_branch_after_merge: false,
    head_commit_id: "reviewed-head",
  });
  assert.equal(result?.outcome === "merged" && result.branchDeleted, true);
});

test("Forgejo keeps a merged head branch another open pull request targets", async () => {
  const provider = forgejoTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    forgejoMergeScript(
      [{ number: 8, base: { ref: "feature" } }],
      [404, { message: "not found" }],
    ),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "head-1",
        headBranch: "feature",
      });
    },
  );
  assert.ok(!calls.some((call) => call.method === "DELETE"));
  assert.match(
    result?.outcome === "merged" ? (result.branchKeptReason ?? "") : "",
    /#8 still targets it as base/,
  );
});

// Forgejo answers a deletion the same way whether or not a protected branch
// survived it, so a surviving branch must not be reported as deleted.
test("a Forgejo head branch that survived the deletion is not reported as deleted", async () => {
  const provider = forgejoTestProvider();
  let result: PullRequestMergeResult | undefined;
  await withScriptedFetch(
    forgejoMergeScript([], [200, { name: "feature" }]),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
      });
    },
  );
  assert.equal(result?.outcome, "merged");
  if (result?.outcome !== "merged") return;
  assert.equal(result.branchDeleted, false);
  assert.match(result.branchDeleteError ?? "", /still exists/);
});

// A check that could not be COMPLETED is not evidence that the branch is gone:
// only a 404 is. An unauthorized/500/timeout answer must report the deletion as
// unconfirmed rather than inventing the outcome it was asked for.
test("an unreadable Forgejo branch check reports the deletion as unconfirmed", async () => {
  const provider = forgejoTestProvider();
  let result: PullRequestMergeResult | undefined;
  await withScriptedFetch(
    forgejoMergeScript([], [500, { message: "boom" }]),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
      });
    },
  );
  assert.equal(result?.outcome, "merged");
  if (result?.outcome !== "merged") return;
  assert.equal(result.branchDeleted, false);
  assert.match(result.branchDeleteError ?? "", /could not be confirmed/);
  assert.match(result.branchDeleteError ?? "", /500/);
});

/* ------------------------------ native stacks ------------------------------ */

test("GitHub's stack object maps onto the pull request detail", async () => {
  const provider = githubTestProvider();
  const answers: unknown[] = [
    {
      ...GITHUB_PULL_7,
      stack: { number: 3, size: 3, position: 2, base: { ref: "main" } },
    },
    { ...GITHUB_PULL_7, stack: null },
    GITHUB_PULL_7,
    { ...GITHUB_PULL_7, stack: { number: 3, size: 3 } },
  ];
  const details: Array<PullRequestDetail | null> = [];
  await withScriptedFetch(
    () => [200, answers.shift()],
    async () => {
      for (let i = 0; i < 4; i += 1)
        details.push(await provider.pullRequestDetail(7));
    },
  );
  assert.deepEqual(details[0]?.stack, {
    number: 3,
    size: 3,
    position: 2,
    baseBranch: "main",
  });
  assert.equal(details[1]?.stack, undefined);
  assert.equal(details[1]?.stackUnknownReason, undefined);
  assert.equal(details[2]?.stack, undefined);
  // A stack this app cannot read is UNKNOWN, never "not stacked".
  assert.equal(details[3]?.stack, undefined);
  assert.match(details[3]?.stackUnknownReason ?? "", /does not understand/);
});

test("GitHub stack members are read bottom to top and validated", async () => {
  const provider = githubTestProvider();
  let members: PullRequestStackMembers | undefined;
  const calls = await withScriptedFetch(
    () => [
      200,
      {
        pull_requests: [
          {
            number: 6,
            state: "closed",
            draft: false,
            merged_at: "2026-10-01T00:00:00Z",
            head: { ref: "a", sha: "a1" },
          },
          {
            number: 7,
            state: "open",
            draft: true,
            merged_at: null,
            head: { ref: "b", sha: "b1" },
          },
          {
            number: 8,
            state: "closed",
            merged_at: null,
            head: { ref: "c", sha: "c1" },
          },
        ],
      },
    ],
    async () => {
      members = await provider.stackMembers!(3);
    },
  );
  assert.deepEqual(mergeCalls(calls), ["GET /repos/acme/repo/stacks/3"]);
  // Merged members stay listed; `merged_at` is what tells them from closed.
  assert.deepEqual(members, {
    number: 3,
    members: [
      { number: 6, state: "merged" },
      { number: 7, state: "open" },
      { number: 8, state: "closed" },
    ],
  });

  for (const state of [undefined, "future-state"])
    await withScriptedFetch(
      () => [200, { pull_requests: [{ number: 6, state }] }],
      async () => {
        await assert.rejects(
          provider.stackMembers!(3),
          PullRequestStateUnknownError,
        );
      },
    );
  for (const body of [
    { pull_requests: { not: "a list" } },
    { pull_requests: [{}] },
    { members: [] },
  ])
    await withScriptedFetch(
      () => [200, body],
      async () => {
        await assert.rejects(provider.stackMembers!(3));
      },
    );
});

// Same rule one step earlier, and stricter than it used to be: a caller that
// proved nothing needs this read to state the head the merge is conditioned on
// and the base it decided for, so a pull request that cannot be read now
// refuses the merge rather than merging blind and reporting the deletion as
// unconfirmed afterwards.
test("an unreadable Forgejo pull request refuses the merge", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) =>
    (init?.method ?? "GET") === "POST"
      ? new Response("{}", { status: 200 })
      : new Response(JSON.stringify({ message: "nope" }), {
          status: 401,
        })) as typeof fetch;
  try {
    await assert.rejects(
      provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedBaseBranch: "main",
      }),
      /401/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

// A provider refusal is the authority on whether a merge is allowed; it must
// reach the caller as an error rather than as a quiet "not merged".
test("a provider refusal to merge throws with its own message", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "t" },
  );
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: "Please resolve the conflicts" }), {
      status: 405,
    })) as typeof fetch;
  try {
    await assert.rejects(
      provider.mergePullRequest(7, { method: "squash", deleteBranch: true }),
      /resolve the conflicts/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("Forgejo refuses to merge without a configured token", async () => {
  const provider = forgejoProvider(
    { host: "git.example.com", owner: "acme", repo: "repo" },
    { baseUrl: "https://git.example.com", token: "" },
  );
  await assert.rejects(
    provider.mergePullRequest(7, { method: "squash" }),
    /access token/i,
  );
});

/* ------------------------ repository capabilities --------------------------- */

const GITHUB_REF = {
  host: "github.com",
  owner: "acme",
  repo: "repo",
} as const;
const FORGEJO_REF = {
  host: "git.example.com",
  owner: "acme",
  repo: "repo",
} as const;

function githubTestProvider() {
  return githubProvider(GITHUB_REF, {
    token: "t",
    apiBaseUrl: "https://api.github.com",
  });
}

function forgejoTestProvider(token = "t") {
  return forgejoProvider(FORGEJO_REF, {
    baseUrl: "https://git.example.com",
    token,
  });
}

// The methods are the REPOSITORY's, never a global assumption: a repository
// that turned squashing off must not be offered a squash merge.
test("GitHub capabilities come from repository merge settings", async () => {
  const provider = githubTestProvider();
  let capabilities;
  await withRecordedFetch(
    () => ({
      default_branch: "trunk",
      allow_squash_merge: false,
      allow_merge_commit: true,
      allow_rebase_merge: true,
      delete_branch_on_merge: true,
    }),
    async () => {
      capabilities = await provider.repositoryCapabilities();
    },
  );
  assert.deepEqual(capabilities, {
    defaultBranch: "trunk",
    mergeMethods: ["merge", "rebase"],
    canClose: true,
    canDeleteBranchOnMerge: true,
    deleteBranchOnMergeDefault: true,
  });
});

// Forgejo spells every flag differently and names its own default style; the
// mapping is verified against the configured API, not GitHub's field names.
test("Forgejo capabilities use its own repository flags and default style", async () => {
  const provider = forgejoTestProvider();
  let capabilities;
  await withRecordedFetch(
    () => ({
      default_branch: "main",
      allow_merge_commits: true,
      allow_squash_merge: true,
      // Forgejo's rebase-then-merge-commit style has no word in the shared
      // three-method vocabulary and must not enable `rebase`.
      allow_rebase: false,
      allow_rebase_explicit: true,
      default_merge_style: "squash",
      default_delete_branch_after_merge: true,
    }),
    async () => {
      capabilities = await provider.repositoryCapabilities();
    },
  );
  assert.deepEqual(capabilities, {
    defaultBranch: "main",
    mergeMethods: ["squash", "merge"],
    defaultMergeMethod: "squash",
    canClose: true,
    canDeleteBranchOnMerge: true,
    deleteBranchOnMergeDefault: true,
  });
});

// A style outside the shared vocabulary is reported as no default at all,
// rather than being rounded to a method the caller did not ask for.
test("a Forgejo default merge style outside the vocabulary reports none", async () => {
  const provider = forgejoTestProvider();
  let capabilities;
  await withRecordedFetch(
    () => ({
      default_branch: "main",
      allow_merge_commits: true,
      allow_squash_merge: false,
      allow_rebase: false,
      default_merge_style: "fast-forward-only",
    }),
    async () => {
      capabilities = await provider.repositoryCapabilities();
    },
  );
  assert.deepEqual(capabilities, {
    defaultBranch: "main",
    mergeMethods: ["merge"],
    canClose: true,
    canDeleteBranchOnMerge: true,
  });
});

// An absent allow-flag is metadata we could not read, so it may neither enable
// nor silently disable a method: the whole set is unknown and merge fails
// closed on it, while closing and the default branch stay usable.
test("a merge flag the repository omitted leaves the methods unknown", async () => {
  let capabilities: PullRequestRepositoryCapabilities | undefined;
  for (const [providerName, build, payload] of [
    [
      "GitHub",
      githubTestProvider,
      { default_branch: "main", allow_squash_merge: true },
    ],
    [
      "Forgejo",
      forgejoTestProvider,
      { default_branch: "main", allow_squash_merge: true },
    ],
  ] as const) {
    await withRecordedFetch(
      () => payload,
      async () => {
        capabilities = await build().repositoryCapabilities();
      },
    );
    assert.equal(
      capabilities?.mergeMethods,
      undefined,
      `${providerName} must not report a method set from partial metadata`,
    );
    assert.match(capabilities?.unknownReason ?? "", /did not report/);
    assert.equal(capabilities?.defaultBranch, "main");
    assert.equal(capabilities?.canClose, true);
  }
});

// A repository whose default branch cannot be read is UNKNOWN, never `main`.
test("a repository without a reported default branch throws", async () => {
  const provider = githubTestProvider();
  await assert.rejects(
    withRecordedFetch(
      () => ({ allow_squash_merge: true }),
      async () => {
        await provider.repositoryCapabilities();
      },
    ),
    /default branch/i,
  );
});

/* ------------------------- standalone / close comments ---------------------- */

for (const service of ["github", "forgejo"] as const) {
  test.each([
    {},
    { html_url: "" },
    { html_url: "https://returned.invalid/comment" },
    null,
  ])(
    `${service} shares comment transport but not standalone/close response policy: %j`,
    async (response) => {
      const provider =
        service === "github" ? githubTestProvider() : forgejoTestProvider();
      const posts: Array<{
        url: string;
        body: unknown;
        authorization: string | null;
      }> = [];
      let closed = false;
      const original = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        if (init?.method === "POST") {
          posts.push({
            url: String(input),
            body: JSON.parse(String(init.body)),
            authorization: new Headers(init.headers).get("authorization"),
          });
          return new Response(JSON.stringify(response));
        }
        if (init?.method === "PATCH") {
          closed = true;
          return new Response("{}");
        }
        return new Response(
          JSON.stringify({
            number: 7,
            state: closed ? "closed" : "open",
            head: { sha: "h" },
          }),
        );
      }) as typeof fetch;
      try {
        if (response === null)
          await assert.rejects(provider.commentPullRequest(7, "hello"));
        else
          assert.deepEqual(
            await provider.commentPullRequest(7, "hello"),
            "html_url" in response ? { url: response.html_url } : {},
          );
        const result = await provider.closePullRequest(7, {
          expectedHeadSha: "h",
          comment: "hello",
        });
        assert.equal(result.closed, true);
        assert.equal(result.commentUrl, response?.html_url || "");
        assert.deepEqual(
          posts,
          Array.from({ length: 2 }, () => ({
            url:
              service === "github"
                ? "https://api.github.com/repos/acme/repo/issues/7/comments"
                : "https://git.example.com/api/v1/repos/acme/repo/issues/7/comments",
            body: { body: "hello" },
            authorization: service === "github" ? "Bearer t" : "token t",
          })),
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  );
}

/* -------------------------------- closing ----------------------------------- */

test("GitHub closes an open pull request at the exact head", async () => {
  const provider = githubTestProvider();
  let result;
  let reads = 0;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.method === "PATCH") return { number: 7, state: "closed" };
      reads += 1;
      return {
        number: 7,
        state: reads === 1 ? "open" : "closed",
        head: { sha: "head-1" },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "head-1",
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /repos/acme/repo/pulls/7",
      "PATCH /repos/acme/repo/pulls/7",
      "GET /repos/acme/repo/pulls/7",
    ],
  );
  assert.deepEqual(calls[1]!.body, { state: "closed" });
  assert.deepEqual(result, { number: 7, closed: true, headSha: "head-1" });
});

// The pre-read IS the head precondition: neither backend offers one, so a head
// that moved must refuse BEFORE the write.
test("a moved head refuses the close without writing", async () => {
  const provider = githubTestProvider();
  const calls = await withRecordedFetch(
    () => ({ number: 7, state: "open", head: { sha: "head-2" } }),
    async () => {
      await assert.rejects(
        provider.closePullRequest(7, { expectedHeadSha: "head-1" }),
        /head moved from head-1 to head-2/,
      );
    },
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET"],
  );
});

test("a head move between close write and confirmation is an honest partial", async () => {
  const provider = githubTestProvider();
  let reads = 0;
  let result: PullRequestCloseResult | undefined;
  await withRecordedFetch(
    (req) => {
      if (req.method === "PATCH") return { number: 7, state: "closed" };
      reads += 1;
      return {
        number: 7,
        state: reads === 1 ? "open" : "closed",
        head: { sha: reads === 1 ? "head-1" : "head-2" },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "head-1",
      });
    },
  );
  assert.equal(result?.closed, false);
  assert.match(
    result?.unconfirmedReason ?? "",
    /head moved from head-1 to head-2/,
  );
});

test("a merged pull request is never closed", async () => {
  const provider = githubTestProvider();
  await withRecordedFetch(
    () => ({ number: 7, state: "closed", merged: true, head: { sha: "h" } }),
    async () => {
      await assert.rejects(
        provider.closePullRequest(7, { expectedHeadSha: "h" }),
        /already merged/,
      );
    },
  );
});

// A landed write whose confirmation failed is a PARTIAL, not a success claim.
test("Forgejo reports an unconfirmed close honestly", async () => {
  const provider = forgejoTestProvider();
  let seen = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const method = init?.method ?? "GET";
    if (method === "PATCH")
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    seen += 1;
    if (seen > 1) return new Response("nope", { status: 500 });
    return new Response(
      JSON.stringify({ number: 7, state: "open", head: { sha: "h" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const result = await provider.closePullRequest(7, { expectedHeadSha: "h" });
    assert.equal(result.closed, false);
    assert.match(result.unconfirmedReason ?? "", /could not be confirmed/);
  } finally {
    globalThis.fetch = original;
  }
});

test("GitHub posts the comment before closing and deletes the closed head", async () => {
  const provider = githubTestProvider();
  let closed = false;
  let result: PullRequestCloseResult | undefined;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.path === "/graphql")
        return { data: { updateRefs: { clientMutationId: null } } };
      if (req.method === "POST")
        return { html_url: "https://github.com/acme/repo/pull/7#c1" };
      if (req.method === "PATCH") {
        closed = true;
        return { number: 7, state: "closed" };
      }
      if (req.path === "/repos/acme/repo/pulls") return [];
      return {
        number: 7,
        state: closed ? "closed" : "open",
        head: {
          ref: "feature",
          sha: "head-1",
          repo: { full_name: "acme/repo", node_id: "R_1" },
        },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "head-1",
        comment: "Superseded by #8.",
        deleteBranch: true,
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /repos/acme/repo/pulls/7",
      "POST /repos/acme/repo/issues/7/comments",
      "GET /repos/acme/repo/pulls/7",
      "PATCH /repos/acme/repo/pulls/7",
      "GET /repos/acme/repo/pulls/7",
      "GET /repos/acme/repo/pulls",
      "GET /repos/acme/repo/pulls",
      "POST /graphql",
    ],
  );
  assert.deepEqual(calls[1]!.body, { body: "Superseded by #8." });
  assert.equal(calls[5]!.query.head, "acme:feature");
  assert.equal(calls[6]!.query.base, "feature");
  const update = (
    calls[7]!.body as {
      variables: {
        input: {
          repositoryId: string;
          refUpdates: Array<Record<string, unknown>>;
        };
      };
    }
  ).variables.input;
  assert.equal(update.repositoryId, "R_1");
  assert.deepEqual(update.refUpdates[0], {
    name: "refs/heads/feature",
    beforeOid: "head-1",
    afterOid: "0".repeat(40),
    force: true,
  });
  assert.deepEqual(result, {
    number: 7,
    closed: true,
    headSha: "head-1",
    commentUrl: "https://github.com/acme/repo/pull/7#c1",
    branchDeleted: true,
  });
});

// A fork may carry a same-named branch; deleting `feature` here would delete
// THIS repository's branch, not the fork's.
test("a fork's head branch is never deleted on close", async () => {
  const provider = githubTestProvider();
  let reads = 0;
  let result: PullRequestCloseResult | undefined;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.method === "PATCH") return { number: 7, state: "closed" };
      reads += 1;
      return {
        number: 7,
        state: reads === 1 ? "open" : "closed",
        head: {
          ref: "feature",
          sha: "h",
          repo: { full_name: "someone/repo", node_id: "R_2" },
        },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "h",
        deleteBranch: true,
      });
    },
  );
  assert.ok(!calls.some((call) => call.path === "/graphql"));
  assert.equal(result?.closed, true);
  assert.equal(result?.branchDeleted, false);
  assert.match(result?.branchKeptReason ?? "", /fork/);
});

test("a comment that cannot be posted refuses the close", async () => {
  const provider = githubTestProvider();
  const calls = await withScriptedFetch(
    (req) =>
      req.method === "POST"
        ? [403, { message: "Resource not accessible" }]
        : [200, { number: 7, state: "open", head: { sha: "h" } }],
    async () => {
      await assert.rejects(
        provider.closePullRequest(7, { expectedHeadSha: "h", comment: "x" }),
        /could not be posted.*nothing was closed/,
      );
    },
  );
  assert.ok(!calls.some((call) => call.method === "PATCH"));
});

test("an unconfirmed close keeps the head branch", async () => {
  const provider = githubTestProvider();
  let reads = 0;
  let result: PullRequestCloseResult | undefined;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.method === "PATCH") return {};
      reads += 1;
      return {
        number: 7,
        state: "open",
        head: { ref: "feature", sha: "h", repo: { full_name: "acme/repo" } },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "h",
        deleteBranch: true,
      });
    },
  );
  assert.equal(reads, 2);
  assert.equal(result?.closed, false);
  assert.equal(result?.branchDeleted, false);
  assert.match(result?.branchKeptReason ?? "", /not confirmed/);
  assert.ok(!calls.some((call) => call.path === "/graphql"));
});

test("Forgejo deletes the closed head branch and confirms it is gone", async () => {
  const provider = forgejoTestProvider();
  let closed = false;
  let branchReads = 0;
  let result: PullRequestCloseResult | undefined;
  const calls = await withScriptedFetch(
    (req) => {
      if (req.path.endsWith("/issues/7/comments"))
        return [
          201,
          { html_url: "https://git.example.com/acme/repo/pulls/7#c" },
        ];
      if (req.method === "PATCH") {
        closed = true;
        return [201, {}];
      }
      if (req.method === "DELETE") return [200, {}];
      if (req.path.endsWith("/branches/team/feature")) {
        branchReads += 1;
        return branchReads === 1
          ? [200, { commit: { id: "h" } }]
          : [404, { message: "not found" }];
      }
      if (req.path === "/api/v1/repos/acme/repo/pulls") return [200, []];
      return [
        200,
        {
          number: 7,
          state: closed ? "closed" : "open",
          merged: false,
          head: {
            ref: "team/feature",
            sha: "h",
            repo: { full_name: "acme/repo" },
          },
        },
      ];
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "h",
        comment: "Not needed.",
        deleteBranch: true,
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "GET /api/v1/repos/acme/repo/pulls/7",
      "POST /api/v1/repos/acme/repo/issues/7/comments",
      "GET /api/v1/repos/acme/repo/pulls/7",
      "PATCH /api/v1/repos/acme/repo/pulls/7",
      "GET /api/v1/repos/acme/repo/pulls/7",
      "GET /api/v1/repos/acme/repo/pulls",
      "GET /api/v1/repos/acme/repo/pulls",
      "GET /api/v1/repos/acme/repo/branches/team/feature",
      "DELETE /api/v1/repos/acme/repo/branches/team/feature",
      "GET /api/v1/repos/acme/repo/branches/team/feature",
    ],
  );
  assert.equal(result?.closed, true);
  assert.equal(
    result?.commentUrl,
    "https://git.example.com/acme/repo/pulls/7#c",
  );
  assert.equal(result?.branchDeleted, true);
});

// Forgejo's delete takes no expected commit, so a branch pushed to after the
// close is kept rather than deleted along with work nobody saw.
test("Forgejo keeps a head branch that moved past the closed head", async () => {
  const provider = forgejoTestProvider();
  let pullReads = 0;
  let result: PullRequestCloseResult | undefined;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.method === "PATCH") return {};
      if (req.path.includes("/branches/")) return { commit: { id: "newer" } };
      if (req.path === "/api/v1/repos/acme/repo/pulls") return [];
      pullReads += 1;
      return {
        number: 7,
        state: pullReads === 1 ? "open" : "closed",
        merged: false,
        head: { ref: "feature", sha: "h", repo: { full_name: "acme/repo" } },
      };
    },
    async () => {
      result = await provider.closePullRequest(7, {
        expectedHeadSha: "h",
        deleteBranch: true,
      });
    },
  );
  assert.ok(!calls.some((call) => call.method === "DELETE"));
  assert.equal(result?.branchDeleted, false);
  assert.match(result?.branchKeptReason ?? "", /moved to newer/);
});

// Deleting a branch closes every open pull request opened from it, so a second
// pull request from the same head keeps it, on either provider.
test("a head branch another open pull request still uses is kept", async () => {
  for (const [name, build, listPath] of [
    ["GitHub", githubTestProvider, "/repos/acme/repo/pulls"],
    ["Forgejo", forgejoTestProvider, "/api/v1/repos/acme/repo/pulls"],
  ] as const) {
    let closed = false;
    let result: PullRequestCloseResult | undefined;
    const head = { ref: "feature", sha: "h", repo: { full_name: "acme/repo" } };
    const calls = await withRecordedFetch(
      (req) => {
        if (req.method === "PATCH") {
          closed = true;
          return {};
        }
        if (req.path === listPath)
          return req.query.base
            ? []
            : [
                { number: 7, state: "open", head, base: { ref: "main" } },
                { number: 8, state: "open", head, base: { ref: "release" } },
              ];
        return { number: 7, state: closed ? "closed" : "open", head };
      },
      async () => {
        result = await build().closePullRequest(7, {
          expectedHeadSha: "h",
          deleteBranch: true,
        });
      },
    );
    assert.equal(result?.closed, true, name);
    assert.equal(result?.branchDeleted, false, name);
    assert.match(
      result?.branchKeptReason ?? "",
      /#8 still uses it as head/,
      name,
    );
    assert.ok(
      !calls.some(
        (call) => call.method === "DELETE" || call.path === "/graphql",
      ),
      `${name} must not delete a branch #8 is open from`,
    );
  }
});

test("a push while the comment posts refuses the close", async () => {
  const provider = githubTestProvider();
  let pushed = false;
  const calls = await withRecordedFetch(
    (req) => {
      if (req.method === "POST") {
        pushed = true;
        return { html_url: "https://github.com/acme/repo/pull/7#c1" };
      }
      return { number: 7, state: "open", head: { sha: pushed ? "h2" : "h1" } };
    },
    async () => {
      await assert.rejects(
        provider.closePullRequest(7, { expectedHeadSha: "h1", comment: "x" }),
        /head moved from h1 to h2.*closing comment was already posted/,
      );
    },
  );
  assert.ok(!calls.some((call) => call.method === "PATCH"));
});

test("a close whose answer was lost but which landed is confirmed by the read", async () => {
  const provider = githubTestProvider();
  let closed = false;
  let result: PullRequestCloseResult | undefined;
  await withScriptedFetch(
    (req) => {
      if (req.method === "PATCH") {
        closed = true;
        return [502, { message: "Bad gateway" }];
      }
      return [
        200,
        { number: 7, state: closed ? "closed" : "open", head: { sha: "h" } },
      ];
    },
    async () => {
      result = await provider.closePullRequest(7, { expectedHeadSha: "h" });
    },
  );
  assert.deepEqual(result, { number: 7, closed: true, headSha: "h" });
});

test("a failed close that left the pull request open says so, comment included", async () => {
  const provider = githubTestProvider();
  await withScriptedFetch(
    (req) => {
      if (req.method === "PATCH") return [403, { message: "Forbidden" }];
      if (req.method === "POST")
        return [201, { html_url: "https://github.com/acme/repo/pull/7#c1" }];
      return [200, { number: 7, state: "open", head: { sha: "h" } }];
    },
    async () => {
      await assert.rejects(
        provider.closePullRequest(7, { expectedHeadSha: "h", comment: "x" }),
        /Forbidden.*still open\. The closing comment was already posted/s,
      );
    },
  );
});

test("Forgejo refuses to close without a configured token", async () => {
  const provider = forgejoTestProvider("");
  await assert.rejects(
    provider.closePullRequest(7, { expectedHeadSha: "h" }),
    /access token/i,
  );
});

/* --------------------- the capability cache and its reset ------------------- */

test("capability reads are cached and coalesced per repository", async () => {
  let reads = 0;
  const provider = {
    ...githubTestProvider(),
    repositoryCapabilities: async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { defaultBranch: "main", mergeMethods: ["squash" as const] };
    },
  };
  try {
    // Two callers at once share ONE conversation with the provider…
    const [first, second] = await Promise.all([
      repositoryCapabilitiesFor(provider),
      repositoryCapabilitiesFor(provider),
    ]);
    assert.deepEqual(first, second);
    // …and a later caller is served from the cache.
    await repositoryCapabilitiesFor(provider);
    assert.equal(reads, 1);
    // Invalidation is what makes a settings change visible before the TTL.
    invalidateRepositoryCapabilities(provider);
    await repositoryCapabilitiesFor(provider);
    assert.equal(reads, 2);
  } finally {
    invalidateRepositoryCapabilities();
  }
});

// A failed read is unknown-with-a-reason and is never cached: the next caller
// may well get a real answer, and unknown already fails every consumer closed.
test("a failed capability read is unknown and not cached", async () => {
  let reads = 0;
  const provider = {
    ...githubTestProvider(),
    repositoryCapabilities: async () => {
      reads += 1;
      throw new Error("repository settings unavailable");
    },
  };
  try {
    const capabilities = await repositoryCapabilitiesFor(provider);
    assert.equal(capabilities.mergeMethods, undefined);
    assert.equal(capabilities.defaultBranch, undefined);
    assert.match(capabilities.unknownReason ?? "", /settings unavailable/);
    await repositoryCapabilitiesFor(provider);
    assert.equal(reads, 2);
  } finally {
    invalidateRepositoryCapabilities();
  }
});

/* ---------------- proving how many open pull requests a branch has ---------- */

/** What the multiplicity read answers, named for the assertions below. */
type BranchPullRequestsForTest = Awaited<
  ReturnType<GitHostingProvider["findPullRequestsForBranch"]>
>;

function githubOpenPull(number: number, headBranch = "feature") {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://github.com/acme/repo/pull/${number}`,
    state: "open",
    head: { ref: headBranch, sha: "h", repo: { full_name: "acme/repo" } },
    base: { ref: "main" },
  };
}

function forgejoOpenPull(number: number, headBranch = "feature") {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://git.example.com/acme/repo/pulls/${number}`,
    state: "open",
    merged: false,
    head: { ref: headBranch, sha: "h", repo: { full_name: "acme/repo" } },
    base: { ref: "main" },
  };
}

test.each([
  ["GitHub", githubTestProvider, githubOpenPull],
  ["Forgejo", forgejoTestProvider, forgejoOpenPull],
] as const)(
  "%s branch lookups reject unrecognized lifecycle evidence",
  async (_, makeProvider, pull) => {
    const provider = makeProvider();
    const closed = { ...pull(1), state: "closed" };
    for (const state of [undefined, "draft"]) {
      const unknown = { ...pull(2), state };
      await withRecordedFetch(
        (req) => (req.query.state === "open" ? [] : [unknown]),
        async () => {
          await assert.rejects(
            provider.findPullRequestForBranch("feature"),
            PullRequestStateUnknownError,
          );
        },
      );
      const calls = await withRecordedFetch(
        () => [unknown],
        async () => {
          await assert.rejects(
            provider.findPullRequestsForBranch("feature"),
            PullRequestStateUnknownError,
          );
        },
      );
      assert.deepEqual(
        calls.map((call) => call.query.state),
        ["open"],
      );
      for (const order of [
        [closed, unknown],
        [unknown, closed],
      ]) {
        await withRecordedFetch(
          (req) => (req.query.state === "open" ? [] : order),
          async () => {
            await assert.rejects(
              provider.findPullRequestsForBranch("feature"),
              PullRequestStateUnknownError,
            );
          },
        );
      }
    }
  },
);

test.each([
  ["GitHub", githubTestProvider, githubOpenPull],
  ["Forgejo", forgejoTestProvider, forgejoOpenPull],
] as const)(
  "%s retains known states, ignores forks, and skips the recent read when open",
  async (_, makeProvider, pull) => {
    const provider = makeProvider();
    const closed = { ...pull(1), state: "closed", merged: false };
    const merged = { ...pull(2), state: "closed", merged: true };
    const fork = {
      ...pull(3),
      state: "unknown",
      head: { ...pull(3).head, repo: { full_name: "fork/repo" } },
    };
    await withRecordedFetch(
      (req) => (req.query.state === "open" ? [] : [fork, closed, merged]),
      async () => {
        const answer = await provider.findPullRequestsForBranch("feature");
        assert.deepEqual(answer.open, []);
        assert.equal(answer.latestTerminal?.state, "closed");
        assert.equal(answer.latestTerminal?.number, 1);
      },
    );
    await withRecordedFetch(
      (req) => (req.query.state === "open" ? [] : [merged]),
      async () => {
        assert.equal(
          (await provider.findPullRequestsForBranch("feature")).latestTerminal
            ?.state,
          "merged",
        );
      },
    );
    const calls = await withRecordedFetch(
      (req) => {
        assert.equal(req.query.state, "open");
        return [pull(4)];
      },
      async () => {
        const answer = await provider.findPullRequestsForBranch("feature");
        assert.equal(answer.open[0]?.state, "open");
        assert.equal(answer.latestTerminal, undefined);
      },
    );
    assert.equal(calls.length, 1);
  },
);

test.each([
  ["GitHub", githubTestProvider, githubOpenPull],
  ["Forgejo", forgejoTestProvider, forgejoOpenPull],
] as const)(
  "%s successful creation needs no lifecycle field",
  async (_, makeProvider, pull) => {
    const provider = makeProvider();
    for (const [state, expected] of [
      [undefined, "open"],
      ["open", "open"],
      ["closed", "closed"],
    ]) {
      const calls = await withRecordedFetch(
        () => ({ ...pull(12), state }),
        async () => {
          const created = await provider.createPullRequest({
            title: "Feature",
            head: "feature",
            base: "main",
          });
          assert.equal(created.number, 12);
          assert.equal(created.state, expected);
        },
      );
      assert.deepEqual(
        calls.map((call) => call.method),
        ["POST"],
      );
    }
  },
);

test("Forgejo detail requires explicit lifecycle evidence and a boolean merge flag", async () => {
  const provider = forgejoTestProvider();
  for (const [state, merged, expected] of [
    [undefined, false, undefined],
    ["draft", "true", undefined],
    ["open", "false", "open"],
    ["closed", "true", "closed"],
    ["closed", true, "merged"],
  ] as const) {
    await withRecordedFetch(
      () => ({ ...forgejoOpenPull(7), state, merged }),
      async () => {
        const detail = provider.pullRequestDetail(7);
        if (!expected)
          await assert.rejects(detail, PullRequestStateUnknownError);
        else {
          const answer = await detail;
          assert.equal(answer?.state, expected);
          assert.equal(answer?.merged, expected === "merged");
        }
      },
    );
  }
});

// "Exactly one open pull request" is only a real invariant if the read can see
// past its first page: a second stale open PR sitting on page two used to be
// invisible, and managed delivery would then merge one of two as if it were the
// only one.
test("GitHub pages open pull requests until the provider is exhausted", async () => {
  const provider = githubTestProvider();
  let result: BranchPullRequestsForTest | undefined;
  const calls = await withRecordedFetch(
    (req) =>
      req.query.page === "1"
        ? Array.from({ length: 100 }, (_, index) => githubOpenPull(index + 1))
        : [githubOpenPull(999)],
    async () => {
      result = await provider.findPullRequestsForBranch("feature");
    },
  );
  assert.equal(result?.open.length, 101);
  assert.ok(
    result?.open.some((pull) => pull.number === 999),
    "the pull request beyond the first page must be seen",
  );
  assert.deepEqual(
    calls.map((call) => [call.query.state, call.query.page]),
    [
      ["open", "1"],
      ["open", "2"],
    ],
  );
});

test("Forgejo pages open pull requests until the provider is exhausted", async () => {
  const provider = forgejoTestProvider();
  let result: BranchPullRequestsForTest | undefined;
  const calls = await withRecordedFetch(
    (req) =>
      req.query.page === "1"
        ? Array.from({ length: 50 }, (_, index) => forgejoOpenPull(index + 1))
        : [forgejoOpenPull(999)],
    async () => {
      result = await provider.findPullRequestsForBranch("feature");
    },
  );
  assert.equal(result?.open.length, 51);
  assert.deepEqual(
    calls.map((call) => call.query.page),
    ["1", "2"],
  );
});

// A read that cannot be exhausted proves nothing, so it says so instead of
// answering with whatever it happened to see.
test("an unexhausted open-pull-request read refuses to answer", async () => {
  const provider = githubTestProvider();
  await assert.rejects(
    withRecordedFetch(
      () =>
        Array.from({ length: 100 }, (_, index) => githubOpenPull(index + 1)),
      async () => {
        await provider.findPullRequestsForBranch("feature");
      },
    ),
    /could not be established/,
  );
});

// The terminal read exists to say "already merged" instead of "no pull
// request", and costs a request only when nothing is open.
test("a branch with nothing open reports its newest terminal pull request", async () => {
  const provider = githubTestProvider();
  let result: BranchPullRequestsForTest | undefined;
  const calls = await withRecordedFetch(
    (req) =>
      req.query.state === "open"
        ? []
        : [
            {
              ...githubOpenPull(7),
              state: "closed",
              merged: true,
              merged_at: "2026-08-01T00:00:00Z",
            },
          ],
    async () => {
      result = await provider.findPullRequestsForBranch("feature");
    },
  );
  assert.deepEqual(result?.open, []);
  assert.equal(result?.latestTerminal?.number, 7);
  assert.equal(result?.latestTerminal?.state, "merged");
  assert.deepEqual(
    calls.map((call) => call.query.state),
    ["open", "all"],
  );
});

// Both providers list pull requests opened FROM FORKS beside their own, and a
// fork may carry a branch of exactly this name. The head repository is what
// tells them apart; a head repository that cannot be read proves nothing.
test("a fork's identically named branch is never this branch", async () => {
  const forkPull = {
    ...githubOpenPull(8),
    head: { ref: "feature", sha: "h", repo: { full_name: "someone/fork" } },
  };
  const deletedForkPull = {
    ...githubOpenPull(9),
    head: { ref: "feature", sha: "h", repo: null },
  };
  const provider = githubTestProvider();
  let multiplicity: BranchPullRequestsForTest | undefined;
  let tolerant: WorktreePullRequestInfo | null | undefined;
  await withRecordedFetch(
    () => [forkPull, deletedForkPull, githubOpenPull(10)],
    async () => {
      multiplicity = await provider.findPullRequestsForBranch("feature");
      tolerant = await provider.findPullRequestForBranch("feature");
    },
  );
  assert.deepEqual(
    multiplicity?.open.map((pull) => pull.number),
    [10],
  );
  assert.equal(tolerant?.number, 10);
});

test("Forgejo also refuses a fork pull request as the branch's own", async () => {
  const provider = forgejoTestProvider();
  let multiplicity: BranchPullRequestsForTest | undefined;
  let tolerant: WorktreePullRequestInfo | null | undefined;
  await withRecordedFetch(
    () => [
      {
        ...forgejoOpenPull(8),
        head: { ref: "feature", sha: "h", repo: { full_name: "someone/fork" } },
      },
      forgejoOpenPull(10),
      // Another branch of this repository must not be counted either.
      forgejoOpenPull(11, "other-branch"),
    ],
    async () => {
      multiplicity = await provider.findPullRequestsForBranch("feature");
      tolerant = await provider.findPullRequestForBranch("feature");
    },
  );
  assert.deepEqual(
    multiplicity?.open.map((pull) => pull.number),
    [10],
  );
  assert.equal(tolerant?.number, 10);
});

// A body that is not a list was not UNDERSTOOD, and that is not the same as
// "there are none". Ending a paged read on one would leave a first-page match
// looking like the proven only open pull request while the rest went unread —
// the truncation hole again, wearing a different hat.
test("a malformed page refuses the open-pull-request read", async () => {
  const provider = githubTestProvider();
  await assert.rejects(
    withRecordedFetch(
      (req) =>
        req.query.page === "1"
          ? Array.from({ length: 100 }, (_, index) => githubOpenPull(index + 1))
          : { message: "server error" },
      async () => {
        await provider.findPullRequestsForBranch("feature");
      },
    ),
    /shape this app does not understand/,
  );
});

test("Forgejo refuses a malformed page the same way", async () => {
  const provider = forgejoTestProvider();
  await assert.rejects(
    withRecordedFetch(
      (req) =>
        req.query.page === "1"
          ? Array.from({ length: 50 }, (_, index) => forgejoOpenPull(index + 1))
          : { message: "server error" },
      async () => {
        await provider.findPullRequestsForBranch("feature");
      },
    ),
    /shape this app does not understand/,
  );
});

// The tolerant lookup answers `null` for "this branch has no pull request", so
// it may not answer that for a response it could not read either.
test("a malformed list is not reported as a branch without pull requests", async () => {
  for (const provider of [githubTestProvider(), forgejoTestProvider()])
    await assert.rejects(
      withRecordedFetch(
        () => ({ message: "server error" }),
        async () => {
          await provider.findPullRequestForBranch("feature");
        },
      ),
      /shape this app does not understand/,
    );
});

// Dropping the settled cache is not enough to obsolete a read: a request that
// started BEFORE the invalidation describes the world from before it. A forced
// caller must neither join that request nor be handed the answer it leaves
// behind.
test("a forced capability read never adopts work started before it", async () => {
  const provider = githubTestProvider();
  let started = 0;
  let release = () => {};
  const capabilities: PullRequestRepositoryCapabilities[] = [
    { defaultBranch: "main", mergeMethods: ["squash", "merge"] },
    { defaultBranch: "main", mergeMethods: ["merge"] },
  ];
  const hooked = {
    ...provider,
    repositoryCapabilities: async () => {
      const answer = capabilities[Math.min(started, capabilities.length - 1)]!;
      started += 1;
      // The first read hangs until the test lets it finish, so the forced read
      // below overlaps it exactly the way a merge overlaps a UI poll.
      if (started === 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return answer;
    },
  };
  try {
    const stale = repositoryCapabilitiesFor(hooked);
    // Let that read actually reach the provider before anything moves.
    while (started === 0)
      await new Promise((resolve) => setTimeout(resolve, 0));
    // Settings changed (or a merge took the lock) while that read was in flight.
    invalidateRepositoryCapabilities(hooked);
    const forced = repositoryCapabilitiesFor(hooked, { fresh: true });
    release();

    assert.deepEqual((await stale).mergeMethods, ["squash", "merge"]);
    assert.deepEqual(
      (await forced).mergeMethods,
      ["merge"],
      "the forced read must not be answered by the older request",
    );
    assert.equal(started, 2);
    // The pre-invalidation answer must not be left behind as the current one.
    assert.deepEqual((await repositoryCapabilitiesFor(hooked)).mergeMethods, [
      "merge",
    ]);
  } finally {
    release();
    invalidateRepositoryCapabilities();
  }
});

// Two forced reads are each their own generation: neither may be served the
// other's answer, since each is about to act on it.
test("a forced read is never served from the cache", async () => {
  const provider = githubTestProvider();
  let reads = 0;
  const hooked = {
    ...provider,
    repositoryCapabilities: async () => {
      reads += 1;
      return { defaultBranch: "main", mergeMethods: ["squash" as const] };
    },
  };
  try {
    await repositoryCapabilitiesFor(hooked, { fresh: true });
    await repositoryCapabilitiesFor(hooked, { fresh: true });
    assert.equal(reads, 2);
    // An ordinary caller still coalesces onto the newest settled answer.
    await repositoryCapabilitiesFor(hooked);
    assert.equal(reads, 2);
  } finally {
    invalidateRepositoryCapabilities();
  }
});

/* ------------- what the REAL provider does between check and merge --------- */

// The merge seam proves the pull request's identity and then calls the
// provider. If the provider reads the pull request AGAIN before its merge — as
// GitHub did, only to learn which ref to delete — that read is a round trip the
// seam's check no longer covers: a retarget inside it keeps the expected head,
// so the merge's `sha` precondition still passes while the merge lands on
// another base. A caller that already proved the branch therefore hands it over
// and the provider reads nothing.
test("GitHub merges with no read between the caller's check and the merge", async () => {
  const provider = githubTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    githubMergeScript([[200, { status: "merged" }]]),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "reviewed-head",
        headBranch: "feature",
        expectedBaseBranch: "release-2",
      });
    },
  );

  // The dependents read comes AFTER the merge: it is about other pull
  // requests, and only a confirmed merge gets that far.
  assert.deepEqual(
    mergeCalls(calls),
    [
      "PUT /repos/acme/repo/pulls/7/merge-async",
      "GET /repos/acme/repo/pulls?base=feature",
      "DELETE /repos/acme/repo/git/refs/heads/feature",
    ],
    "the pre-merge GET is gone once the caller proved the head branch",
  );
  assert.deepEqual(calls[0]!.body, {
    merge_method: "squash",
    sha: "reviewed-head",
    merge_action: "direct_merge",
  });
  assert.equal(result?.outcome === "merged" && result.branchDeleted, true);
});

// A caller that could NOT prove the branch still pays for the provider's read —
// and that read is then the last chance to notice a retarget, because no merge
// API offers a base precondition.
test("a fallback pre-merge read refuses a pull request that moved base", async () => {
  const provider = githubTestProvider();
  const calls = await withRecordedFetch(
    (req) =>
      req.method === "GET"
        ? { number: 7, head: { ref: "feature" }, base: { ref: "main" } }
        : { merged: true },
    async () => {
      await assert.rejects(
        provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: true,
          expectedHeadSha: "reviewed-head",
          expectedBaseBranch: "release-2",
        }),
        /now targets main, not the release-2 this merge was decided for/,
      );
    },
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET"],
    "nothing is merged after that read contradicts the decision",
  );
});

// Forgejo never read between the check and the merge, and the branch it
// deletes and confirms afterwards is the one the caller proved, which spares
// the extra pull-request read.
test("Forgejo deletes the caller's branch without re-reading the pull request", async () => {
  const provider = forgejoTestProvider();
  let result: PullRequestMergeResult | undefined;
  const calls = await withScriptedFetch(
    forgejoMergeScript([], [404, {}]),
    async () => {
      result = await provider.mergePullRequest(7, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: "reviewed-head",
        headBranch: "feature",
        expectedBaseBranch: "main",
      });
    },
  );
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      "POST /api/v1/repos/acme/repo/pulls/7/merge",
      "GET /api/v1/repos/acme/repo/pulls",
      "DELETE /api/v1/repos/acme/repo/branches/feature",
      "GET /api/v1/repos/acme/repo/branches/feature",
    ],
  );
  assert.equal(result?.outcome === "merged" && result.branchDeleted, true);
});

/* ---------- what an UNPROVEN caller still gets bound to, everywhere --------- */

// The degraded path is the human click whose provider could not be re-read by
// the seam. It proves nothing, so the provider's own read has to carry both
// bindings — and it must happen whatever the delete choice is, on both
// providers. A GitHub keep-branch click used to skip that read entirely.
for (const deleteBranch of [true, false])
  test(`GitHub binds the decided base for an unproven ${deleteBranch ? "delete" : "keep"}-branch merge`, async () => {
    const provider = githubTestProvider();
    const calls = await withRecordedFetch(
      (req) =>
        req.method === "GET"
          ? {
              number: 7,
              head: { ref: "feature", sha: "head-1" },
              // Retargeted since the click: the head never moved.
              base: { ref: "main" },
            }
          : { merged: true },
      async () => {
        await assert.rejects(
          provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch,
            expectedBaseBranch: "release-2",
          }),
          /now targets main, not the release-2 this merge was decided for/,
        );
      },
    );
    assert.deepEqual(
      calls.map((call) => call.method),
      ["GET"],
      "nothing may be merged after that read contradicts the decision",
    );
  });

for (const deleteBranch of [true, false])
  test(`Forgejo binds the decided base for an unproven ${deleteBranch ? "delete" : "keep"}-branch merge`, async () => {
    const provider = forgejoTestProvider();
    const calls = await withRecordedFetch(
      () => ({
        number: 7,
        head: { ref: "feature", sha: "head-1" },
        base: { ref: "main" },
      }),
      async () => {
        await assert.rejects(
          provider.mergePullRequest(7, {
            method: "squash",
            deleteBranch,
            expectedBaseBranch: "release-2",
          }),
          /now targets main, not the release-2 this merge was decided for/,
        );
      },
    );
    assert.deepEqual(
      calls.map((call) => call.method),
      ["GET"],
      "Forgejo used to POST the merge without ever asking",
    );
  });

// Every merge carries a head precondition, including one the caller could not
// state: the read that binds the base supplies it, so a push landing between
// that read and the merge is refused by the provider itself rather than merged.
test("an unproven merge is still conditioned on the head it read", async () => {
  for (const [name, provider, headField] of [
    ["GitHub", githubTestProvider(), "sha"],
    ["Forgejo", forgejoTestProvider(), "head_commit_id"],
  ] as const) {
    let mergeBody: Record<string, unknown> | undefined;
    await withRecordedFetch(
      (req) => {
        if (req.method === "GET")
          return {
            number: 7,
            head: { ref: "feature", sha: "read-head" },
            base: { ref: "main" },
          };
        mergeBody = req.body as Record<string, unknown>;
        return { merged: true };
      },
      async () => {
        await provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: false,
          expectedBaseBranch: "main",
        });
      },
    );
    assert.equal(mergeBody?.[headField], "read-head", name);
  }
});

// A pull request without a head commit cannot be merged safely at all: there is
// nothing to condition the merge on, and inventing "merge whatever is there" is
// the window this exists to close.
test("a pull request with no head commit refuses the merge", async () => {
  const provider = githubTestProvider();
  await withRecordedFetch(
    () => ({ number: 7, head: { ref: "feature" }, base: { ref: "main" } }),
    async () => {
      await assert.rejects(
        provider.mergePullRequest(7, {
          method: "squash",
          deleteBranch: true,
          expectedBaseBranch: "main",
        }),
        /reports no head commit/,
      );
    },
  );
});
