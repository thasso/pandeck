import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type {
  GithubGatewayConfig,
  GithubGatewayRequest,
  GithubTokenConfig,
} from "./githubClient.ts";
import type { ToolCallContext } from "./mcp/tool.ts";

// Only the settings accessor is replaced; client, provider and tools are real.
vi.mock("./githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
}));

const { getGithubToolConfig } = await import("./githubSettings.ts");
const { hostingProviderFor } = await import("./gitHosting.ts");
const { readGithubCommitChecks, resetGithubCheckObservationsForTests } =
  await import("./githubCheckObservations.ts");
const { githubToolConfig } = await import("./remoteGithub.ts");
const { readPullRequestReadiness } =
  await import("./tools/pullRequestCheckWatch.ts");
const { githubWatchPullRequestChecksTool, githubGetRefChecksTool } =
  await import("./tools/github/githubTools.ts");
const { createPullRequestCard, pullRequestCardById } =
  await import("./pullRequestCards.ts");
const {
  resetPullRequestWatcherForTests,
  setPullRequestWatcherNotifierForTests,
  setPullRequestWatcherProviderResolverForTests,
  sweepPullRequestWatcherForTests,
} = await import("./pullRequestWatcher.ts");
const { resetPullRequestCardsStoreForTests } =
  await import("./pullRequestCards.ts");

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const config: GithubTokenConfig = {
  token: "synthetic-token-observations",
  apiBaseUrl: "https://api.github.com",
};
const ctx: ToolCallContext = {
  toolCallId: "call",
  session: { sessionId: "observer", harness: "pi", agentType: "developer" },
  signal: new AbortController().signal,
};

type Ci = "pending" | "success" | "failure" | "truncated";

/** A synthetic GitHub REST API: counts every request, can hold the CI pair open. */
function fakeGithub(initial: Ci = "success") {
  const state = { ci: initial, head: SHA, failStatus: false };
  const requests: { path: string; signal: AbortSignal | undefined }[] = [];
  let gate: Promise<void> | null = null;
  let open: () => void = () => {};
  const budget = {
    "x-ratelimit-remaining": "4000",
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1_000) + 3_600),
  };
  const json = (body: unknown, status = 200, headers = budget) =>
    new Response(JSON.stringify(body), { status, headers });
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push({ path: url.pathname, signal: init?.signal ?? undefined });
      const commit = /\/commits\/([0-9a-f]+)\//.exec(url.pathname)?.[1];
      // The answer is what CI was when the request was SENT.
      const ci = state.ci;
      if (commit && gate) await gate;
      init?.signal?.throwIfAborted();
      if (url.pathname.endsWith("/check-runs")) {
        return json({
          total_count: ci === "truncated" ? 150 : 1,
          check_runs: [
            {
              id: 1,
              name: "ci",
              status: ci === "pending" ? "in_progress" : "completed",
              conclusion:
                ci === "pending"
                  ? null
                  : ci === "failure"
                    ? "failure"
                    : "success",
            },
          ],
        });
      }
      if (url.pathname.endsWith("/status")) {
        if (state.failStatus) return json({ message: "boom" }, 502);
        return json({ sha: commit, total_count: 0, statuses: [] });
      }
      if (url.pathname.endsWith("/pulls/42/reviews")) return json([]);
      if (url.pathname.endsWith("/pulls/42"))
        return json({
          number: 42,
          state: "open",
          draft: false,
          mergeable: true,
          head: { ref: "feature", sha: state.head },
          base: { ref: "main" },
        });
      if (url.pathname === "/repos/acme/app")
        return json({ default_branch: "main", allow_squash_merge: true });
      throw new Error(`unexpected url ${url.pathname}`);
    },
  ) as unknown as typeof fetch;
  const count = (suffix: string, commit = "") =>
    requests.filter((r) => r.path.endsWith(suffix) && r.path.includes(commit))
      .length;
  return {
    state,
    requests,
    checkRuns: (commit = "") => count("/check-runs", commit),
    statuses: (commit = "") => count("/status", commit),
    details: () => requests.filter((r) => r.path.endsWith("/pulls/42")).length,
    hold() {
      gate = new Promise((resolve) => {
        open = resolve;
      });
    },
    /** Later requests run; those already held wait for `release`. */
    admit() {
      gate = null;
    },
    release() {
      gate = null;
      open();
    },
  };
}

const provider = (with_: GithubTokenConfig | GithubGatewayConfig = config) =>
  hostingProviderFor(
    { service: "github", owner: "acme", repo: "app" },
    undefined,
    with_,
  );

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const parse = (result: { content: Array<{ type: string; text?: string }> }) =>
  JSON.parse(result.content[0]!.text!);

const originalFetch = globalThis.fetch;
beforeEach(() => {
  resetGithubCheckObservationsForTests();
  vi.mocked(getGithubToolConfig).mockReturnValue(config);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  resetPullRequestWatcherForTests();
  resetPullRequestCardsStoreForTests();
  resetGithubCheckObservationsForTests();
});

test("card poll, PR wait, exact ref wait and merge-wait poll overlapping on one commit read its CI once", async () => {
  const github = fakeGithub("success");
  const card = createPullRequestCard(
    {
      sessionId: "observer",
      status: "open",
      title: "Share",
      headBranch: "feature",
      baseBranch: "main",
      provider: "github",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    {
      repoRoot: "/tmp/observed-repo",
      sessionKind: "developer",
      sessionId: "observer",
      headBranch: "feature",
      baseBranch: "main",
      draft: false,
    },
  );
  setPullRequestWatcherNotifierForTests(async () => {});
  setPullRequestWatcherProviderResolverForTests(async () => provider());

  github.hold();
  const cardPoll = sweepPullRequestWatcherForTests();
  const prWait = githubWatchPullRequestChecksTool.execute(
    { repo: "acme/app", number: 42, wait: true },
    ctx,
  );
  const refWait = githubGetRefChecksTool.execute(
    { repo: "acme/app", ref: SHA, wait: true },
    ctx,
  );
  const mergePoll = readPullRequestReadiness(provider(), 42, {
    observation: true,
  });
  await vi.waitFor(() => expect(github.details()).toBe(3));
  await settle();
  github.release();
  const [, pr, ref, merge] = await Promise.all([
    cardPoll,
    prWait,
    refWait,
    mergePoll,
  ]);

  // Before: four check-runs and four status requests, one pair per consumer.
  expect(github.checkRuns()).toBe(1);
  expect(github.statuses()).toBe(1);
  // Each consumer still projects its own answer.
  expect(pullRequestCardById(card.id)?.ci?.state).toBe("success");
  expect(parse(pr)).toMatchObject({
    checks: { headSha: SHA, state: "success", finished: true },
    observation: { stopReason: "checks_finished", polls: 1 },
  });
  expect(parse(ref)).toMatchObject({
    ref: SHA,
    state: "success",
    observation: { stopReason: "checks_finished", headSha: SHA },
  });
  expect(merge.canMergeNow).toBe(true);
});

test("one consumer reads once; two commits read twice", async () => {
  const github = fakeGithub("success");
  await provider().ciStatus(SHA, { observation: true });
  expect([github.checkRuns(), github.statuses()]).toEqual([1, 1]);
  github.hold();
  const both = Promise.all([
    provider().refChecks(SHA, { observation: true }),
    provider().refChecks(OTHER_SHA, { observation: true }),
  ]);
  await settle();
  github.release();
  await both;
  expect(github.checkRuns(SHA)).toBe(2);
  expect(github.checkRuns(OTHER_SHA)).toBe(1);
  expect(github.statuses(OTHER_SHA)).toBe(1);
});

test("a staggered poll reuses a pending answer for 10 s from its start, then reads again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
  const github = fakeGithub("pending");
  const first = await provider().ciStatus(SHA, { observation: true });
  expect(first?.state).toBe("pending");
  vi.setSystemTime(1_005_000);
  github.state.ci = "success";
  expect((await provider().refChecks(SHA, { observation: true })).state).toBe(
    "pending",
  );
  expect([github.checkRuns(), github.statuses()]).toEqual([1, 1]);
  vi.setSystemTime(1_010_000);
  expect((await provider().ciStatus(SHA, { observation: true }))?.state).toBe(
    "success",
  );
  expect([github.checkRuns(), github.statuses()]).toEqual([2, 2]);
  // A concluded answer is never kept.
  await provider().ciStatus(SHA, { observation: true });
  expect(github.checkRuns()).toBe(3);
});

test("truncated, failed and erroring answers are never kept", async () => {
  const github = fakeGithub("truncated");
  await provider().ciStatus(SHA, { observation: true });
  await provider().ciStatus(SHA, { observation: true });
  expect(github.checkRuns()).toBe(2);
  github.state.ci = "failure";
  await provider().ciStatus(SHA, { observation: true });
  await provider().ciStatus(SHA, { observation: true });
  expect(github.checkRuns()).toBe(4);
  // One endpoint failing fails every joined caller, and the next read retries.
  github.state.ci = "pending";
  github.state.failStatus = true;
  github.hold();
  const joined = [
    provider().ciStatus(SHA, { observation: true }),
    provider().refChecks(SHA, { observation: true }),
  ].map((read) =>
    read.then(
      () => "answered",
      () => "failed",
    ),
  );
  await settle();
  github.release();
  expect(await Promise.all(joined)).toEqual(["failed", "failed"]);
  expect(github.checkRuns()).toBe(5);
  github.state.failStatus = false;
  expect((await provider().ciStatus(SHA, { observation: true }))?.state).toBe(
    "pending",
  );
  expect(github.checkRuns()).toBe(6);
});

test("fresh reads never join or reuse, and see red while an observer gets green", async () => {
  const github = fakeGithub("pending");
  await provider().ciStatus(SHA, { observation: true });
  // A kept pending answer is not a one-shot's answer.
  expect(
    parse(
      await githubGetRefChecksTool.execute({ repo: "acme/app", ref: SHA }, ctx),
    ).state,
  ).toBe("pending");
  await githubWatchPullRequestChecksTool.execute(
    { repo: "acme/app", number: 42 },
    ctx,
  );
  expect(github.checkRuns()).toBe(3);

  resetGithubCheckObservationsForTests();
  github.state.ci = "success";
  github.hold();
  const observed = provider().refChecks(SHA, { observation: true });
  await settle();
  // CI turns red while the observation is still in flight.
  github.state.ci = "failure";
  const finalRead = readPullRequestReadiness(provider(), 42);
  await vi.waitFor(() => expect(github.checkRuns()).toBe(5));
  github.release();
  expect((await observed).state).toBe("success");
  const fresh = await finalRead;
  expect(fresh.checks.state).toBe("failure");
  expect(fresh.canMergeNow).toBe(false);
  expect(fresh.mergeBlockers).toContain("checks_failed");
});

test("a fresh answer supersedes a kept pending one", async () => {
  const github = fakeGithub("pending");
  await provider().ciStatus(SHA, { observation: true });
  github.state.ci = "success";
  expect((await provider().ciStatus(SHA))?.state).toBe("success");
  expect((await provider().ciStatus(SHA, { observation: true }))?.state).toBe(
    "success",
  );
  expect(github.checkRuns()).toBe(3);
});

test.each([
  ["success", "provider refChecks"],
  ["pending", "provider refChecks"],
  ["success", "exact ref one-shot"],
  ["pending", "exact ref one-shot"],
] as const)(
  "after a fresh red, an older %s observation in flight is neither joined nor kept (%s)",
  async (old, freshRead) => {
    const github = fakeGithub(old);
    github.hold();
    const older = provider().refChecks(SHA, { observation: true });
    await vi.waitFor(() =>
      expect([github.checkRuns(), github.statuses()]).toEqual([1, 1]),
    );
    github.admit();
    github.state.ci = "failure";
    const fresh =
      freshRead === "provider refChecks"
        ? (await provider().refChecks(SHA)).state
        : parse(
            await githubGetRefChecksTool.execute(
              { repo: "acme/app", ref: SHA },
              ctx,
            ),
          ).state;
    expect(fresh).toBe("failure");
    // A new observer reads again instead of joining the older read.
    const newer = provider().refChecks(SHA, { observation: true });
    await settle();
    github.release();
    expect((await newer).state).toBe("failure");
    // The older read's own caller keeps its answer, and nothing keeps it.
    expect((await older).state).toBe(old);
    expect((await provider().refChecks(SHA, { observation: true })).state).toBe(
      "failure",
    );
    expect([github.checkRuns(), github.statuses()]).toEqual([4, 4]);
  },
);

test("different tokens, repositories, API roots and stateless configs never share", async () => {
  const github = fakeGithub("pending");
  github.hold();
  const reads = [
    readGithubCommitChecks(config, "acme", "app", SHA, { observation: true }),
    readGithubCommitChecks(
      { ...config, token: "synthetic-token-other" },
      "acme",
      "app",
      SHA,
      {
        observation: true,
      },
    ),
    readGithubCommitChecks(config, "acme", "web", SHA, { observation: true }),
    readGithubCommitChecks(
      { ...config, apiBaseUrl: "https://ghe.example/api/v3" },
      "acme",
      "app",
      SHA,
      { observation: true },
    ),
    readGithubCommitChecks({ ...config, stateless: true }, "acme", "app", SHA, {
      observation: true,
    }),
    readGithubCommitChecks(config, "acme", "app", SHA, { observation: true }),
  ];
  await settle();
  github.release();
  await Promise.all(reads);
  expect(github.checkRuns()).toBe(5);
  // Only the shared token config kept its pending answer; the stateless one did not.
  await readGithubCommitChecks(config, "acme", "app", SHA, {
    observation: true,
  });
  await readGithubCommitChecks(
    { ...config, stateless: true },
    "acme",
    "app",
    SHA,
    {
      observation: true,
    },
  );
  expect(github.checkRuns()).toBe(6);
});

/** A gateway transport double: counts and can hold what it forwards. */
function fakeGateway(login: string | null, credential?: "pat") {
  const sent: GithubGatewayRequest[] = [];
  let open: () => void = () => {};
  let gate: Promise<void> | null = null;
  const config: GithubGatewayConfig = {
    apiBaseUrl: "https://api.github.com",
    ...(credential ? { credential } : {}),
    gateway: {
      login,
      async send(request, signal) {
        sent.push(request);
        if (gate) await gate;
        signal?.throwIfAborted();
        const body = request.path.endsWith("/check-runs")
          ? { total_count: 1, check_runs: [{ name: "ci", status: "queued" }] }
          : { sha: SHA, total_count: 0, statuses: [] };
        return {
          status: 200,
          headers: {},
          body: JSON.stringify(body),
          login: login ?? "someone",
        };
      },
    },
  };
  return {
    config,
    sent,
    hold() {
      gate = new Promise((resolve) => {
        open = resolve;
      });
    },
    release() {
      gate = null;
      open();
    },
  };
}

test("gateway reads join only in flight, on the same transport and known login", async () => {
  const app = fakeGateway("alice");
  app.hold();
  const joined = Promise.all([
    provider(app.config).ciStatus(SHA, { observation: true }),
    provider(app.config).refChecks(SHA, { observation: true }),
  ]);
  await settle();
  app.release();
  await joined;
  expect(app.sent).toHaveLength(2);
  // A completed gateway answer is never kept, even while pending.
  await provider(app.config).ciStatus(SHA, { observation: true });
  expect(app.sent).toHaveLength(4);

  // A tool-tagged config, an unknown login and a stateless or PAT route stay apart.
  const anonymous = fakeGateway(null);
  app.hold();
  anonymous.hold();
  const apart = Promise.all([
    provider(app.config).ciStatus(SHA, { observation: true }),
    provider(githubToolConfig(app.config, "github_get_ref_checks")).ciStatus(
      SHA,
      { observation: true },
    ),
    provider(anonymous.config).ciStatus(SHA, { observation: true }),
    provider(anonymous.config).ciStatus(SHA, { observation: true }),
  ]);
  await settle();
  app.release();
  anonymous.release();
  await apart;
  expect(app.sent).toHaveLength(8);
  expect(app.sent.slice(-2).map((r) => r.tool)).toEqual([
    "github_get_ref_checks",
    "github_get_ref_checks",
  ]);
  expect(anonymous.sent).toHaveLength(4);

  const pat = fakeGateway("alice", "pat");
  const appAgain = fakeGateway("alice");
  pat.hold();
  appAgain.hold();
  const routes = Promise.all([
    provider(pat.config).ciStatus(SHA, { observation: true }),
    provider(appAgain.config).ciStatus(SHA, { observation: true }),
  ]);
  await settle();
  pat.release();
  appAgain.release();
  await routes;
  expect(pat.sent).toHaveLength(2);
  expect(appAgain.sent).toHaveLength(2);
});

test("a caller that aborts leaves alone; the last one out stops the read without poisoning the next", async () => {
  const github = fakeGithub("success");
  github.hold();
  const first = new AbortController();
  const second = new AbortController();
  const leaving = readGithubCommitChecks(config, "acme", "app", SHA, {
    observation: true,
    signal: first.signal,
  });
  const staying = readGithubCommitChecks(config, "acme", "app", SHA, {
    observation: true,
    signal: second.signal,
  });
  await settle();
  first.abort(new Error("first stopped"));
  await expect(leaving).rejects.toThrow("first stopped");
  expect(github.requests.every((r) => !r.signal?.aborted)).toBe(true);
  github.release();
  expect((await staying).state).toBe("success");

  github.hold();
  const a = new AbortController();
  const b = new AbortController();
  const reads = [a, b].map((controller) =>
    readGithubCommitChecks(config, "acme", "app", SHA, {
      observation: true,
      signal: controller.signal,
    }).catch((error: Error) => error.message),
  );
  await settle();
  a.abort(new Error("a stopped"));
  b.abort(new Error("b stopped"));
  expect(await Promise.all(reads)).toEqual(["a stopped", "b stopped"]);
  const aborted = github.requests.slice(-2);
  expect(aborted.every((r) => r.signal?.aborted)).toBe(true);
  github.release();
  expect(
    (
      await readGithubCommitChecks(config, "acme", "app", SHA, {
        observation: true,
      })
    ).state,
  ).toBe("success");
  expect(github.checkRuns()).toBe(3);
});

test("a wait still stops on a low budget when its CI answer was shared", async () => {
  const github = fakeGithub("pending");
  vi.mocked(getGithubToolConfig).mockReturnValue({
    ...config,
    token: "synthetic-token-low-budget",
  });
  // Low budget: replace the headers on every answer.
  const inner = globalThis.fetch;
  globalThis.fetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const response = await inner(input, init);
      const headers = new Headers(response.headers);
      headers.set("x-ratelimit-remaining", "120");
      return new Response(await response.text(), {
        status: response.status,
        headers,
      });
    },
  ) as unknown as typeof fetch;
  await provider({ ...config, token: "synthetic-token-low-budget" }).refChecks(
    SHA,
    { observation: true },
  );
  const payload = parse(
    await githubWatchPullRequestChecksTool.execute(
      { repo: "acme/app", number: 42, wait: true },
      ctx,
    ),
  );
  expect(github.checkRuns()).toBe(1);
  expect(payload.observation).toMatchObject({
    stopReason: "rate_limited",
    polls: 1,
    rateLimitRemaining: 120,
  });
});
