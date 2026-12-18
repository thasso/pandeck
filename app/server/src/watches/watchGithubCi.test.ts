/**
 * A GitHub Watch's CI evidence: one exact commit's check runs and combined
 * status, read through the proven route with every send guarded and every
 * answer checked against the proven account, then strictly parsed. One batch
 * sends at most one pair per route, account, repository (ignoring case) and
 * full SHA, its failure shared too; each caller checks its own currency and
 * repository ID. The ordinary observation reads keep their own sharing.
 * Synthetic local HTTP (a stubbed `fetch`) and a fake gateway link only; no
 * live GitHub, no credentials. Calls are counted at the transport.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  githubRefChecks,
  githubRequest,
  type GithubGatewayRequest,
} from "../githubClient.ts";
import {
  readGithubCommitChecks,
  resetGithubCheckObservationsForTests,
} from "../githubCheckObservations.ts";
import * as settings from "../githubSettings.ts";
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubLimits,
  type RemoteGithubResult,
} from "../remoteGithub.ts";
import {
  WatchGithubError,
  watchGithubBatch,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";

const TOKEN = "fake-watch-ci-token-0001";
const OTHER_TOKEN = "fake-watch-ci-token-0002";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SHA2 = "fedcba9876543210fedcba9876543210fedcba98";

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

let calls: { path: string; auth: string | null; ifNoneMatch: string | null }[];
let reply: (path: string, signal: AbortSignal | undefined) => Promise<Reply>;
let deliverDespiteAbort = false;
let handle: RemoteGithubHandle | undefined;

const CI_PATH =
  /^\/repos\/([^/]+)\/([^/]+)\/commits\/([0-9a-f]{40})\/(check-runs|status)$/;

function checkRuns(sha: string, runs?: Record<string, unknown>[]) {
  const list = runs ?? [
    {
      id: 1,
      head_sha: sha,
      name: SENTINEL,
      status: "completed",
      conclusion: "success",
      html_url: `https://github.com/${SENTINEL}`,
      output: { title: SENTINEL, summary: SENTINEL, text: SENTINEL },
    },
  ];
  return { total_count: list.length, check_runs: list };
}

function combined(
  owner: string,
  repo: string,
  sha: string,
  over: Record<string, unknown> = {},
) {
  return {
    sha,
    state: "success",
    total_count: 1,
    statuses: [{ state: "success", context: SENTINEL, description: SENTINEL }],
    repository: { id: 4242, full_name: `${owner}/${repo}`, name: SENTINEL },
    ...over,
  };
}

const user = () => ({ id: 42, login: "Octo", name: SENTINEL });

function pull(owner: string, repo: string, number: number) {
  return {
    number,
    node_id: "PR_kwDOAbc123",
    state: "open",
    merged: false,
    merged_at: null,
    title: SENTINEL,
    head: { sha: SHA.toUpperCase(), ref: SENTINEL },
    base: { repo: { full_name: `${owner}/${repo}` } },
  };
}

function defaultReply(path: string): Reply {
  if (path === "/user") return { body: user() };
  const ci = CI_PATH.exec(path);
  if (ci) {
    const [, owner, repo, sha, half] = ci as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    return {
      body: half === "check-runs" ? checkRuns(sha) : combined(owner, repo, sha),
    };
  }
  const pr = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
  if (pr) return { body: pull(pr[1]!, pr[2]!, Number(pr[3])) };
  return { status: 404, body: { message: SENTINEL } };
}

beforeEach(() => {
  calls = [];
  deliverDespiteAbort = false;
  reply = async (path) => defaultReply(path);
  settings.updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      calls.push({
        path: url.pathname + url.search,
        auth: headers.get("authorization"),
        ifNoneMatch: headers.get("if-none-match"),
      });
      const signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      const answer = await reply(url.pathname, signal);
      if (!deliverDespiteAbort) signal?.throwIfAborted();
      return new Response(
        answer.status === 304
          ? null
          : typeof answer.body === "string"
            ? answer.body
            : JSON.stringify(answer.body ?? {}),
        { status: answer.status ?? 200, headers: answer.headers ?? {} },
      );
    }),
  );
});

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  resetGithubCheckObservationsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function failure(
  promise: Promise<unknown>,
): Promise<WatchGithubError & { kind: WatchGithubErrorKind }> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(WatchGithubError);
    const error = err as WatchGithubError;
    expect(error.message).not.toContain(SENTINEL);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(OTHER_TOKEN);
    expect(error.message).not.toContain("mallory");
    return error;
  }
  throw new Error("expected a WatchGithubError");
}

const paths = () => calls.map((call) => call.path.replace(/\?.*$/, ""));
const ciPaths = () => paths().filter((path) => CI_PATH.test(path));
const ci = (sha: string, half: "check-runs" | "status", repo = "acme/web") =>
  `/repos/${repo}/commits/${sha}/${half}`;

/* --------------------------------- local --------------------------------- */

test("local: proves the account, then reads check runs and only then the combined status, one page each, keeping only the outcome, counts, commit and repository ID", async () => {
  const gate = deferred();
  reply = async (path) => {
    if (path.endsWith("/check-runs")) await gate.promise;
    return defaultReply(path);
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const reading = github.commitChecks(SHA.toUpperCase(), 4242);
  await vi.waitFor(() => expect(paths()).toHaveLength(2));
  expect(paths()).toEqual(["/user", ci(SHA, "check-runs")]);
  gate.resolve();
  const evidence = await reading;
  expect(evidence).toEqual({
    sha: SHA,
    repositoryId: 4242,
    outcome: "success",
    checkRuns: 1,
    statuses: 1,
  });
  expect(JSON.stringify(evidence)).not.toContain(SENTINEL);
  expect(calls.map((call) => call.path)).toEqual([
    "/user",
    `${ci(SHA, "check-runs")}?per_page=100`,
    `${ci(SHA, "status")}?per_page=100`,
  ]);
  expect(calls.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  expect(github.isCurrent()).toBe(true);
});

test("one batch sends one pair per repository and full SHA, shared across pull requests, pinned commits, case and repository IDs; distinct commits and repositories cost distinct pairs; a new batch reads again", async () => {
  const batch = watchGithubBatch();
  const [prA, prB, pinned, other] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "ACME", repo: "Web" }),
    batch.connect({ owner: "beta", repo: "api" }),
  ]);
  const heads = await Promise.all([prA.pullRequest(7), prB.pullRequest(8)]);
  expect(heads.map((head) => head.headSha)).toEqual([SHA, SHA]);
  const results = await Promise.all([
    prA.commitChecks(heads[0].headSha!, 4242),
    prB.commitChecks(heads[1].headSha!),
    pinned.commitChecks(SHA.toUpperCase(), 4242),
    prA.commitChecks(SHA),
  ]);
  expect(new Set(results.map((result) => result.outcome))).toEqual(
    new Set(["success"]),
  );
  // Each caller gets its own copy.
  results[0]!.outcome = "failure";
  expect(results[1]!.outcome).toBe("success");
  expect(ciPaths()).toEqual([ci(SHA, "check-runs"), ci(SHA, "status")]);

  await prA.commitChecks(SHA2);
  await other.commitChecks(SHA);
  expect(ciPaths()).toEqual([
    ci(SHA, "check-runs"),
    ci(SHA, "status"),
    ci(SHA2, "check-runs"),
    ci(SHA2, "status"),
    ci(SHA, "check-runs", "beta/api"),
    ci(SHA, "status", "beta/api"),
  ]);
  expect(paths().filter((path) => path === "/user")).toHaveLength(1);

  const next = await watchGithubBatch().connect({ owner: "acme", repo: "web" });
  await next.commitChecks(SHA);
  expect(ciPaths()).toHaveLength(8);
  expect(paths().filter((path) => path === "/user")).toHaveLength(2);
});

test("each caller checks its own repository ID on the shared answer: a replaced repository refuses only the Watch pinned to the old one", async () => {
  const batch = watchGithubBatch();
  const a = await batch.connect({ owner: "acme", repo: "web" });
  const b = await batch.connect({ owner: "acme", repo: "web" });
  const [ok, replaced] = await Promise.all([
    a.commitChecks(SHA, 4242),
    failure(b.commitChecks(SHA, 1111)),
  ]);
  expect(ok.repositoryId).toBe(4242);
  expect(replaced.kind).toBe("repository");
  expect(ciPaths()).toHaveLength(2);
  // A repository mismatch is no account change.
  expect(b.isCurrent()).toBe(true);
});

test("a commit that is not a full SHA, or an invalid repository ID, is refused before any CI request", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  for (const sha of [
    SHA.slice(0, 7),
    `${SHA}0`,
    "main",
    "refs/heads/main",
    `${SHA.slice(0, 39)}g`,
    "",
  ])
    expect((await failure(github.commitChecks(sha))).kind).toBe(
      "invalidCommit",
    );
  for (const id of [0, -1, 1.5, Number.NaN, 2 ** 60])
    expect((await failure(github.commitChecks(SHA, id))).kind).toBe(
      "invalidCommit",
    );
  expect(ciPaths()).toEqual([]);
});

test.each<[string, "check-runs" | "status", Reply, WatchGithubErrorKind]>([
  [
    "a check-runs next page",
    "check-runs",
    {
      body: checkRuns(SHA),
      headers: { link: '<https://api.github.com/x?page=2>; rel="next"' },
    },
    "ciEvidence",
  ],
  [
    "a status next page",
    "status",
    {
      body: combined("acme", "web", SHA),
      headers: { link: '<https://api.github.com/x?page=2>; rel="next"' },
    },
    "ciEvidence",
  ],
  [
    "a run of another commit",
    "check-runs",
    {
      body: checkRuns(SHA, [
        { head_sha: SHA2, status: "completed", conclusion: "success" },
      ]),
    },
    "ciEvidence",
  ],
  [
    "a status of another commit",
    "status",
    { body: combined("acme", "web", SHA2) },
    "ciEvidence",
  ],
  [
    "a replaced repository name",
    "status",
    { body: combined("acme", "api", SHA) },
    "ciEvidence",
  ],
  [
    "101 runs counted",
    "check-runs",
    { body: { ...checkRuns(SHA), total_count: 101 } },
    "ciEvidence",
  ],
  [
    "a completed run without a conclusion",
    "check-runs",
    {
      body: checkRuns(SHA, [
        { head_sha: SHA, status: "completed", conclusion: null },
      ]),
    },
    "ciEvidence",
  ],
  [
    "a missing statuses list",
    "status",
    { body: { ...combined("acme", "web", SHA), statuses: undefined } },
    "ciEvidence",
  ],
  [
    "a body that is not JSON",
    "status",
    { body: `<html>${SENTINEL}` },
    "ciEvidence",
  ],
  [
    "a 404",
    "check-runs",
    { status: 404, body: { message: SENTINEL } },
    "commitNotFound",
  ],
  [
    "a 422",
    "status",
    { status: 422, body: { message: `No commit found for SHA: ${SENTINEL}` } },
    "commitNotFound",
  ],
  [
    "a 401",
    "check-runs",
    { status: 401, body: { message: SENTINEL } },
    "denied",
  ],
  [
    "a 500 on check runs",
    "check-runs",
    { status: 500, body: { message: SENTINEL } },
    "failed",
  ],
  [
    "a 500 on the status",
    "status",
    { status: 500, body: { message: SENTINEL } },
    "failed",
  ],
])(
  "%s refuses the pair with a fixed text; the status is never read after a failed check-runs read",
  async (_name, half, answer, kind) => {
    reply = async (path) =>
      path === ci(SHA, half) ? answer : defaultReply(path);
    const batch = watchGithubBatch();
    const github = await batch.connect({ owner: "acme", repo: "web" });
    const sibling = await batch.connect({ owner: "acme", repo: "web" });
    expect((await failure(github.commitChecks(SHA))).kind).toBe(kind);
    // The failure is shared within the batch: no second attempt.
    expect((await failure(sibling.commitChecks(SHA))).kind).toBe(kind);
    const failedFirst = half === "check-runs";
    expect(ciPaths()).toEqual(
      failedFirst
        ? [ci(SHA, "check-runs")]
        : [ci(SHA, "check-runs"), ci(SHA, "status")],
    );
    expect(github.isCurrent()).toBe(true);
  },
);

test("a throttled half carries GitHub's deadline and leaves the rest unsent", async () => {
  const now = Date.now();
  reply = async (path) =>
    path === ci(SHA, "check-runs")
      ? {
          status: 429,
          headers: { "retry-after": "1800" },
          body: { message: SENTINEL },
        }
      : defaultReply(path);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const error = await failure(github.commitChecks(SHA));
  expect(error.kind).toBe("throttled");
  expect(error.retryAt).toBeGreaterThanOrEqual(now + 1_800_000);
  expect(ciPaths()).toEqual([ci(SHA, "check-runs")]);
});

test("beforeDispatch runs before each half with the route's budget; a throw before the status leaves it unsent and reaches the caller unchanged", async () => {
  reply = async (path) => ({
    ...defaultReply(path),
    headers: {
      "x-ratelimit-remaining": path.endsWith("/check-runs") ? "400" : "4000",
      "x-ratelimit-reset": "4102444800",
      "x-ratelimit-resource": "core",
    },
  });
  const seen: (number | null)[] = [];
  const reserve = new Error("reserve");
  const github = await watchGithubBatch({
    beforeDispatch: (budget) => {
      seen.push(budget?.remaining ?? null);
      if (budget !== null && budget.remaining < 500) throw reserve;
    },
  }).connect({ owner: "acme", repo: "web" });
  let thrown: unknown;
  try {
    await github.commitChecks(SHA);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBe(reserve);
  expect(ciPaths()).toEqual([ci(SHA, "check-runs")]);
  expect(seen.slice(-2)).toEqual([4000, 400]);
});

test("a configuration change during the check-runs read refuses the pair and sends no status", async () => {
  reply = async (path) => {
    if (path.endsWith("/check-runs"))
      settings.updateGithubSettings({ token: OTHER_TOKEN });
    return defaultReply(path);
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(github.commitChecks(SHA))).kind).toBe("changed");
  expect(ciPaths()).toEqual([ci(SHA, "check-runs")]);
});

test("cancellation: an aborted batch sends no CI read; an abort during either half refuses the pair, a late answer included, and sends nothing more", async () => {
  const before = new AbortController();
  const early = await watchGithubBatch({ signal: before.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  before.abort();
  expect((await failure(early.commitChecks(SHA))).kind).toBe("aborted");
  expect(ciPaths()).toEqual([]);

  deliverDespiteAbort = true;
  for (const half of ["check-runs", "status"] as const) {
    calls = [];
    const controller = new AbortController();
    reply = async (path) => {
      if (path === ci(SHA, half)) controller.abort();
      return defaultReply(path);
    };
    const github = await watchGithubBatch({
      signal: controller.signal,
    }).connect({ owner: "acme", repo: "web" });
    expect([half, (await failure(github.commitChecks(SHA))).kind]).toEqual([
      half,
      "aborted",
    ]);
    expect(ciPaths()).toEqual(
      half === "check-runs"
        ? [ci(SHA, "check-runs")]
        : [ci(SHA, "check-runs"), ci(SHA, "status")],
    );
    expect(github.isCurrent()).toBe(false);
  }
});

test("each half is bounded on its own: a check-runs read that outlives its 15 seconds fails the pair without a status read, the batch still current", async () => {
  const timers: { ms: number; controller: AbortController }[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    if (ms !== 15_000) return realTimeout(ms);
    const controller = new AbortController();
    timers.push({ ms, controller });
    return controller.signal;
  });
  reply = (path, signal) =>
    path.endsWith("/check-runs")
      ? new Promise((_, reject) =>
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason as Error),
            {
              once: true,
            },
          ),
        )
      : Promise.resolve(defaultReply(path));
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const reading = github.commitChecks(SHA);
  await vi.waitFor(() => expect(ciPaths()).toHaveLength(1));
  // Identity, then the check-runs read: one 15 s bound each.
  expect(timers).toHaveLength(2);
  timers[1]!.controller.abort(
    new DOMException("The operation timed out.", "TimeoutError"),
  );
  expect((await failure(reading)).kind).toBe("failed");
  expect(ciPaths()).toEqual([ci(SHA, "check-runs")]);
  expect(github.isCurrent()).toBe(true);
});

test("local: an unchanged pair revalidates by ETag under the same token in a later batch", async () => {
  const sha = "1111111111111111111111111111111111111111";
  let served = 0;
  reply = async (path, _signal) => {
    if (!CI_PATH.test(path)) return defaultReply(path);
    served += 1;
    const etag = path.endsWith("/check-runs") ? '"runs"' : '"status"';
    const call = calls.at(-1)!;
    if (call.ifNoneMatch === etag) return { status: 304 };
    return { ...defaultReply(path), headers: { etag } };
  };
  const first = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).commitChecks(sha);
  const second = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).commitChecks(sha);
  expect(second).toEqual(first);
  expect(served).toBe(4);
  expect(
    calls
      .filter((call) => CI_PATH.test(call.path.replace(/\?.*$/, "")))
      .map((call) => call.ifNoneMatch),
  ).toEqual([null, null, '"runs"', '"status"']);
});

test("the guarded pair never joins or supersedes an ordinary observation: overlapping observers still share one pair, the Watch sends its own", async () => {
  const gate = deferred();
  reply = async (path) => {
    if (path.endsWith("/check-runs")) await gate.promise;
    return defaultReply(path);
  };
  const config = settings.githubConfigForRepo("acme", "web")!;
  const first = readGithubCommitChecks(config, "acme", "web", SHA, {
    observation: true,
  });
  await vi.waitFor(() => expect(ciPaths()).toHaveLength(2));
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const guarded = github.commitChecks(SHA);
  await vi.waitFor(() => expect(ciPaths()).toHaveLength(3));
  const observers = [
    readGithubCommitChecks(config, "acme", "web", SHA, { observation: true }),
    readGithubCommitChecks(config, "acme", "web", SHA, { observation: true }),
    readGithubCommitChecks(config, "acme", "web", SHA, { observation: true }),
  ];
  gate.resolve();
  const summaries = await Promise.all([first, ...observers]);
  expect((await guarded).outcome).toBe("success");
  expect(summaries.map((summary) => summary.state)).toEqual([
    "success",
    "success",
    "success",
    "success",
  ]);
  // Four ordinary observers: one pair. The Watch: its own pair.
  expect(ciPaths().filter((path) => path.endsWith("/check-runs"))).toHaveLength(
    2,
  );
  expect(ciPaths().filter((path) => path.endsWith("/status"))).toHaveLength(2);

  // A fresh ordinary read still sees a changed answer by itself.
  reply = async (path) =>
    path.endsWith("/check-runs")
      ? {
          body: checkRuns(SHA, [
            { head_sha: SHA, status: "completed", conclusion: "failure" },
          ]),
        }
      : defaultReply(path);
  const fresh = await readGithubCommitChecks(config, "acme", "web", SHA);
  expect(fresh.state).toBe("failure");
});

/* -------------------------------- gateway -------------------------------- */

let edge: GithubGatewayRequest[];
let answer: (request: GithubGatewayRequest) => Promise<RemoteGithubResult>;

function ok(body: unknown, login: string, headers = {}): RemoteGithubResult {
  return {
    ok: true,
    answer: { status: 200, headers, body: JSON.stringify(body), login },
  };
}

function edgeDefault(request: GithubGatewayRequest): RemoteGithubResult {
  const login = "octo";
  const reply = defaultReply(request.path);
  return reply.status
    ? {
        ok: true,
        answer: {
          status: reply.status,
          headers: {},
          body: JSON.stringify(reply.body),
          login,
        },
      }
    : ok(reply.body, login);
}

/** Client mode with an edge whose App covers every repository of `acme`. */
async function clientMode(
  limits: Partial<RemoteGithubLimits> = {},
): Promise<void> {
  edge = [];
  answer = async (request) => edgeDefault(request);
  let reads = 0;
  handle = installRemoteGithub(
    {
      async call(request) {
        if (request.path === "/user/installations") {
          reads += 1;
          return ok(
            {
              installations: [
                {
                  id: 1,
                  account: { login: "acme" },
                  repository_selection: "all",
                },
              ],
            },
            "octo",
          );
        }
        edge.push(request);
        return answer(request);
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9, ...limits } },
  );
  handle.connected(true);
  await vi.waitFor(() => expect(reads).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const edgeCi = () => edge.filter((request) => CI_PATH.test(request.path));

test("gateway: the pair goes through the proven lane, untagged and unconditional, one page each", async () => {
  await clientMode();
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await github.commitChecks(SHA, 4242)).outcome).toBe("success");
  expect(edge).toEqual([
    { method: "GET", path: "/user", query: {} },
    { method: "GET", path: ci(SHA, "check-runs"), query: { per_page: "100" } },
    { method: "GET", path: ci(SHA, "status"), query: { per_page: "100" } },
  ]);
  expect(calls).toEqual([]);
});

test.each(["check-runs", "status"] as const)(
  "gateway: a %s answer under another login refuses the pair and ends the proof for the batch, even once the lane's login returns",
  async (half) => {
    await clientMode();
    answer = async (request) =>
      request.path === ci(SHA, half)
        ? ok(
            half === "check-runs"
              ? checkRuns(SHA)
              : combined("acme", "web", SHA),
            "mallory",
          )
        : edgeDefault(request);
    const batch = watchGithubBatch();
    const github = await batch.connect({ owner: "acme", repo: "web" });
    const sibling = await batch.connect({ owner: "acme", repo: "api" });
    expect((await failure(github.commitChecks(SHA))).kind).toBe("account");
    expect(edgeCi().map((request) => request.path)).toEqual(
      half === "check-runs"
        ? [ci(SHA, "check-runs")]
        : [ci(SHA, "check-runs"), ci(SHA, "status")],
    );
    // Another flow's answer restores the lane's latest login.
    answer = async (request) => edgeDefault(request);
    await githubRequest(
      settings.githubConfigForRepo("acme", "web")!,
      "GET",
      "/user",
    );
    const before = edge.length;
    expect(github.isCurrent()).toBe(false);
    expect(sibling.isCurrent()).toBe(false);
    expect((await failure(sibling.commitChecks(SHA2))).kind).toBe("account");
    expect((await failure(sibling.pullRequest(7))).kind).toBe("account");
    expect(edge).toHaveLength(before);
    // A new batch proves again.
    const fresh = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    expect((await fresh.commitChecks(SHA)).outcome).toBe("success");
  },
);

test("gateway: a revalidation answered under another login is refused without a second request; the same login's 304 serves the cached answer", async () => {
  await clientMode();
  const sha = "2222222222222222222222222222222222222222";
  let notModifiedAs = "octo";
  answer = async (request) => {
    if (!CI_PATH.test(request.path)) return edgeDefault(request);
    const etag = request.path.endsWith("/check-runs") ? '"r"' : '"s"';
    if (request.ifNoneMatch === etag)
      return {
        ok: true,
        answer: { status: 304, headers: {}, body: "", login: notModifiedAs },
      };
    const base = edgeDefault(request);
    return base.ok
      ? { ok: true, answer: { ...base.answer, headers: { etag } } }
      : base;
  };
  const first = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).commitChecks(sha);
  const again = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).commitChecks(sha);
  expect(again).toEqual(first);
  expect(edgeCi().map((request) => request.ifNoneMatch)).toEqual([
    undefined,
    undefined,
    '"r"',
    '"s"',
  ]);
  notModifiedAs = "mallory";
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const sent = edgeCi().length;
  expect((await failure(github.commitChecks(sha))).kind).toBe("account");
  expect(edgeCi()).toHaveLength(sent + 1);
  expect(github.isCurrent()).toBe(false);
});

/** One gateway slot, held by another flow's request until `release`. */
async function holdTheSlot(): Promise<{
  release: () => void;
  done: Promise<unknown>;
}> {
  const held = deferred();
  const started = deferred();
  const previous = answer;
  answer = async (request) => {
    if (request.path !== "/repos/acme/hold") return previous(request);
    started.resolve();
    await held.promise;
    return ok({}, "octo");
  };
  const done = githubRequest(
    settings.githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/hold",
  ).catch(() => undefined);
  await started.promise;
  return { release: held.resolve, done };
}

test.each(["disable", "cooldown", "abort"] as const)(
  "gateway: a CI read queued behind another call is never sent after %s",
  async (change) => {
    await clientMode({ inFlight: 1 });
    const controller = new AbortController();
    let allowed = true;
    const stop = new Error("cooldown");
    const github = await watchGithubBatch({
      signal: controller.signal,
      beforeDispatch: () => {
        if (!allowed) throw stop;
      },
    }).connect({ owner: "acme", repo: "web" });
    const slot = await holdTheSlot();
    const reading = github.commitChecks(SHA).catch((err: unknown) => err);
    if (change === "disable") settings.updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edgeCi()).toEqual([]);
    if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);

test("gateway: a busy CI answer is retried only while current, guarded at each send; after GitHub is disabled it is not retried and the status stays unsent", async () => {
  await clientMode({ busyRetryMs: [1] });
  let runs = 0;
  let disable = true;
  answer = async (request) => {
    if (!request.path.endsWith("/check-runs")) return edgeDefault(request);
    runs += 1;
    if (runs === 1) {
      if (disable) settings.updateGithubSettings({ enabled: false });
      return { ok: false, code: "github_busy" };
    }
    return edgeDefault(request);
  };
  let guards = 0;
  const github = await watchGithubBatch({
    beforeDispatch: () => void (guards += 1),
  }).connect({ owner: "acme", repo: "web" });
  expect((await failure(github.commitChecks(SHA))).kind).toBe("changed");
  expect([runs, guards]).toEqual([1, 2]);
  expect(edgeCi().map((request) => request.path)).toEqual([
    ci(SHA, "check-runs"),
  ]);

  settings.updateGithubSettings({ enabled: true });
  runs = 0;
  disable = false;
  guards = 0;
  const retried = await watchGithubBatch({
    beforeDispatch: () => void (guards += 1),
  }).connect({ owner: "acme", repo: "web" });
  expect((await retried.commitChecks(SHA)).outcome).toBe("success");
  // Identity, check runs twice, status.
  expect([runs, guards]).toEqual([2, 4]);
});

/* -------------------------- M1-F1 regressions -------------------------- */

const NEXT = "https://api.github.com/x?page=2";

/** Link headers that name a next page, each in a form RFC 8288 allows. */
const NEXT_LINKS: [string, string][] = [
  ["quoted", `<${NEXT}>; rel="next"`],
  ["unquoted", `<${NEXT}>; rel=next`],
  ["after another parameter", `<${NEXT}>; type="application/json"; rel="next"`],
  ["in a relation list", `<${NEXT}>; rel="prev next"`],
  ["in another case", `<${NEXT}>; REL="Next"`],
  [
    "as GitHub writes it",
    `<${NEXT}>; rel="next", <https://api.github.com/x?page=3>; rel="last"`,
  ],
];

/** Link headers that name no next page. */
const NO_NEXT_LINKS: [string, string][] = [
  ["only first and prev", `<${NEXT}>; rel="first", <${NEXT}>; rel="prev"`],
  [
    "next only inside the URL",
    `<https://api.github.com/x?rel=next>; rel="last"`,
  ],
  ["a relation that merely contains next", `<${NEXT}>; rel="nextish"`],
];

test.each(
  (["check-runs", "status"] as const).flatMap((half) =>
    NEXT_LINKS.map(([name, link]) => [half, name, link] as const),
  ),
)(
  "local: a %s answer whose Link names a next page (%s) proves nothing",
  async (half, _name, link) => {
    reply = async (path) =>
      path === ci(SHA, half)
        ? { ...defaultReply(path), headers: { link } }
        : defaultReply(path);
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    expect((await failure(github.commitChecks(SHA))).kind).toBe("ciEvidence");
    expect(ciPaths()).toEqual(
      half === "check-runs"
        ? [ci(SHA, "check-runs")]
        : [ci(SHA, "check-runs"), ci(SHA, "status")],
    );
  },
);

test.each(
  (["check-runs", "status"] as const).flatMap((half) =>
    NO_NEXT_LINKS.map(([name, link]) => [half, name, link] as const),
  ),
)(
  "local: a %s answer whose Link names no next page (%s) still counts",
  async (half, _name, link) => {
    reply = async (path) =>
      path === ci(SHA, half)
        ? { ...defaultReply(path), headers: { link } }
        : defaultReply(path);
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    expect((await github.commitChecks(SHA)).outcome).toBe("success");
  },
);

test.each(["check-runs", "status"] as const)(
  "local: a same-token 304 on %s whose live Link names a next page refuses the pair, and so does a later revalidation of that entry",
  async (half) => {
    const sha = half === "check-runs" ? "3".repeat(40) : "4".repeat(40);
    let liveLink: string | undefined = `<${NEXT}>; rel="next"`;
    reply = async (path) => {
      if (path !== ci(sha, half)) return defaultReply(path);
      if (calls.at(-1)!.ifNoneMatch === '"e"')
        return { status: 304, headers: liveLink ? { link: liveLink } : {} };
      return { ...defaultReply(path), headers: { etag: '"e"' } };
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(sha);
    expect((await read()).outcome).toBe("success");
    expect((await failure(read())).kind).toBe("ciEvidence");
    liveLink = undefined;
    expect((await failure(read())).kind).toBe("ciEvidence");
    // A live Link without a next page updates the entry again.
    liveLink = `<${NEXT}>; rel="prev"`;
    expect((await read()).outcome).toBe("success");
  },
);

test.each(["check-runs", "status"] as const)(
  "gateway: a same-login 304 on %s whose live Link names a next page refuses the pair",
  async (half) => {
    await clientMode();
    const sha = half === "check-runs" ? "5".repeat(40) : "6".repeat(40);
    answer = async (request) => {
      if (request.path !== ci(sha, half)) return edgeDefault(request);
      if (request.ifNoneMatch === '"g"')
        return {
          ok: true,
          answer: {
            status: 304,
            headers: { link: `<${NEXT}>; rel=next` },
            body: "",
            login: "octo",
          },
        };
      const base = edgeDefault(request);
      return base.ok
        ? { ok: true, answer: { ...base.answer, headers: { etag: '"g"' } } }
        : base;
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(sha);
    expect((await read()).outcome).toBe("success");
    expect((await failure(read())).kind).toBe("ciEvidence");
  },
);

type WrongAnswer = "200" | "403" | "404" | "malformed JSON";

/**
 * The read at `target` answers under `mallory` while another flow's
 * `GET /user` on the same lane answers right after it under `octo`, so the
 * lane's latest login is `octo` again before the Watch resumes.
 */
async function wrongThenRestored(
  target: string,
  wrong: WrongAnswer,
  start: () => Promise<unknown>,
): Promise<unknown> {
  const held = deferred();
  const started = deferred();
  answer = async (request) => {
    if (request.path === target) {
      started.resolve();
      await held.promise;
      const status = wrong === "403" ? 403 : wrong === "404" ? 404 : 200;
      const base = edgeDefault(request);
      const body =
        wrong === "malformed JSON"
          ? "{"
          : base.ok
            ? base.answer.body
            : JSON.stringify({ message: SENTINEL });
      return {
        ok: true,
        answer: { status, headers: {}, body, login: "mallory" },
      };
    }
    if (request.path === "/user" && edge.length > 1) await held.promise;
    return edgeDefault(request);
  };
  const attempt = start().catch((err: unknown) => err);
  await started.promise;
  const other = githubRequest(
    settings.githubConfigForRepo("acme", "web")!,
    "GET",
    "/user",
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  held.resolve();
  const result = await attempt;
  await other;
  return result;
}

test.each(
  (["check-runs", "status", "pull"] as const).flatMap((target) =>
    (["200", "403", "404", "malformed JSON"] as const).map(
      (wrong) => [target, wrong] as const,
    ),
  ),
)(
  "gateway: a %s answer under another login (%s) ends the proof for the batch at once, even after the lane's login is restored; siblings send nothing more",
  async (target, wrong) => {
    await clientMode();
    const batch = watchGithubBatch();
    const github = await batch.connect({ owner: "acme", repo: "web" });
    const sibling = await batch.connect({ owner: "acme", repo: "api" });
    const path =
      target === "pull" ? "/repos/acme/web/pulls/7" : ci(SHA, target);
    const result = await wrongThenRestored(path, wrong, () =>
      target === "pull" ? github.pullRequest(7) : github.commitChecks(SHA),
    );
    expect(result).toBeInstanceOf(WatchGithubError);
    expect((result as WatchGithubError).kind).toBe("account");
    expect((result as Error).message).not.toContain(SENTINEL);
    expect([github.isCurrent(), sibling.isCurrent()]).toEqual([false, false]);
    const before = edge.length;
    expect((await failure(sibling.commitChecks(SHA2))).kind).toBe("account");
    expect((await failure(sibling.pullRequest(8))).kind).toBe("account");
    expect(edge).toHaveLength(before);
  },
);

test.each(["200 malformed JSON", "403"] as const)(
  "a check of an ended proof sends nothing even through a gateway transport that never calls its send guard (%s under another login, then restored)",
  async (wrong) => {
    let latest = "octo";
    const sends: string[] = [];
    const config = {
      apiBaseUrl: "https://api.github.com",
      gateway: {
        get login() {
          return latest;
        },
        // Ignores `beforeSend` and `onAnswer`.
        send(request: GithubGatewayRequest) {
          sends.push(request.path);
          if (request.path === "/user")
            return Promise.resolve({
              status: 200,
              headers: {},
              body: JSON.stringify({ id: 42, login: "octo" }),
              login: "octo",
            });
          latest = "mallory";
          queueMicrotask(() => {
            latest = "octo";
          });
          return Promise.resolve({
            status: wrong === "403" ? 403 : 200,
            headers: {},
            body: wrong === "403" ? JSON.stringify({ message: SENTINEL }) : "{",
            login: "mallory",
          });
        },
      },
    };
    vi.spyOn(settings, "isGithubEnabled").mockReturnValue(true);
    vi.spyOn(settings, "githubConfigForRepo").mockReturnValue(config);
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    expect((await failure(github.commitChecks(SHA))).kind).toBe("account");
    expect(github.isCurrent()).toBe(false);
    const before = sends.length;
    expect((await failure(github.commitChecks(SHA2))).kind).toBe("account");
    expect((await failure(github.pullRequest(8))).kind).toBe("account");
    expect(sends).toHaveLength(before);
  },
);

test("gateway: of two check-runs answers arriving together on one lane, the wrong login first ends the proof before the right one's status read can leave", async () => {
  await clientMode();
  const batch = watchGithubBatch();
  const a = await batch.connect({ owner: "acme", repo: "web" });
  const b = await batch.connect({ owner: "acme", repo: "api" });
  const both = deferred();
  let arrived = 0;
  answer = async (request) => {
    if (request.path.endsWith("/check-runs")) {
      if (++arrived === 2) both.resolve();
      await both.promise;
      return ok(
        checkRuns(SHA),
        request.path.startsWith("/repos/acme/web/") ? "mallory" : "octo",
      );
    }
    return edgeDefault(request);
  };
  const results = await Promise.all([
    failure(a.commitChecks(SHA)),
    failure(b.commitChecks(SHA)),
  ]);
  expect(results.map((error) => error.kind)).toEqual(["account", "account"]);
  expect(
    edgeCi().filter((request) => request.path.endsWith("/status")),
  ).toEqual([]);
  expect([a.isCurrent(), b.isCurrent()]).toEqual([false, false]);
});

test.each(["check-runs", "status", "pull"] as const)(
  "gateway: a guarded %s read answered 304 with nothing to validate fails closed without a second request",
  async (target) => {
    await clientMode();
    const sha = target === "check-runs" ? "7".repeat(40) : "8".repeat(40);
    const path =
      target === "pull" ? "/repos/acme/web/pulls/77" : ci(sha, target);
    let sends = 0;
    answer = async (request) => {
      if (request.path !== path) return edgeDefault(request);
      sends += 1;
      return sends === 1
        ? {
            ok: true,
            answer: { status: 304, headers: {}, body: "", login: "octo" },
          }
        : edgeDefault(request);
    };
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    const error = await failure(
      target === "pull" ? github.pullRequest(77) : github.commitChecks(sha),
    );
    expect(error.kind).toBe("failed");
    expect(sends).toBe(1);
    expect(github.isCurrent()).toBe(true);
  },
);

test("gateway: a sibling read queued behind an answer from another login is never sent, even though the lane's login is restored before the slot frees", async () => {
  await clientMode({ inFlight: 1 });
  const batch = watchGithubBatch();
  const a = await batch.connect({ owner: "acme", repo: "web" });
  const b = await batch.connect({ owner: "acme", repo: "api" });
  const held = deferred();
  const started = deferred();
  answer = async (request) => {
    if (request.path === ci(SHA, "check-runs")) {
      started.resolve();
      await held.promise;
      return ok(checkRuns(SHA), "mallory");
    }
    return edgeDefault(request);
  };
  const first = a.commitChecks(SHA).catch((err: unknown) => err);
  await started.promise;
  const queued = b.commitChecks(SHA2).catch((err: unknown) => err);
  const restore = githubRequest(
    settings.githubConfigForRepo("acme", "web")!,
    "GET",
    "/user",
  );
  held.resolve();
  const results = await Promise.all([first, queued]);
  await restore;
  expect(results.map((err) => (err as WatchGithubError).kind)).toEqual([
    "account",
    "account",
  ]);
  expect(edgeCi().map((request) => request.path)).toEqual([
    ci(SHA, "check-runs"),
  ]);
});

/* -------------------------- M1-F2 regressions -------------------------- */

test.each(
  (["check-runs", "status"] as const).flatMap((half) =>
    (["ordinary", "Watch"] as const).map((reader) => [half, reader] as const),
  ),
)(
  "local: an %s revalidation (%s reader) overlapping a newer 304 that named a next page lands a headerless 304 last; it cannot clear the next page, so later batches still refuse",
  async (half, reader) => {
    const sha = (
      {
        "check-runs": { ordinary: "a", Watch: "b" },
        status: { ordinary: "c", Watch: "d" },
      } as const
    )[half][reader].repeat(40);
    const held = deferred();
    const started = deferred();
    let stage: "plain" | "hold" | "next" = "plain";
    reply = async (path) => {
      if (path !== ci(sha, half)) return defaultReply(path);
      if (calls.at(-1)!.ifNoneMatch !== '"a"')
        return { ...defaultReply(path), headers: { etag: '"a"' } };
      const mine = stage;
      if (mine === "hold") {
        started.resolve();
        await held.promise;
      }
      return {
        status: 304,
        headers: mine === "next" ? { link: `<${NEXT}>; rel="next"` } : {},
      };
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(sha);
    expect((await read()).outcome).toBe("success");
    stage = "hold";
    const older =
      reader === "ordinary"
        ? githubRefChecks(
            settings.githubConfigForRepo("acme", "web")!,
            "acme",
            "web",
            sha,
          )
        : failure(read());
    await started.promise;
    stage = "next";
    expect((await failure(read())).kind).toBe("ciEvidence");
    stage = "plain";
    expect((await failure(read())).kind).toBe("ciEvidence");
    held.resolve();
    const old = await older;
    if (reader === "Watch")
      expect((old as WatchGithubError).kind).toBe("ciEvidence");
    expect((await failure(read())).kind).toBe("ciEvidence");
    expect(
      calls
        .filter((call) => call.path.startsWith(ci(sha, half)))
        .slice(1)
        .map((call) => call.ifNoneMatch),
    ).toEqual(['"a"', '"a"', '"a"', '"a"']);
  },
);

test.each(["check-runs", "status"] as const)(
  "gateway: an overlapping Watch revalidation of %s landing a headerless 304 after a newer one named a next page leaves later batches refusing",
  async (half) => {
    await clientMode();
    const sha = (half === "check-runs" ? "e" : "f").repeat(40);
    const held = deferred();
    const started = deferred();
    let stage: "plain" | "hold" | "next" = "plain";
    answer = async (request) => {
      if (request.path !== ci(sha, half)) return edgeDefault(request);
      if (request.ifNoneMatch !== '"g"') {
        const base = edgeDefault(request);
        return base.ok
          ? { ok: true, answer: { ...base.answer, headers: { etag: '"g"' } } }
          : base;
      }
      const mine = stage;
      if (mine === "hold") {
        started.resolve();
        await held.promise;
      }
      return {
        ok: true,
        answer: {
          status: 304,
          headers: mine === "next" ? { link: `<${NEXT}>; rel=next` } : {},
          body: "",
          login: "octo",
        },
      };
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(sha);
    expect((await read()).outcome).toBe("success");
    stage = "hold";
    const older = failure(read());
    await started.promise;
    stage = "next";
    expect((await failure(read())).kind).toBe("ciEvidence");
    stage = "plain";
    held.resolve();
    expect((await older).kind).toBe("ciEvidence");
    expect((await failure(read())).kind).toBe("ciEvidence");
  },
);

/* -------------------------- M1-F3 regressions -------------------------- */

let staleFullSeq = 100;

/**
 * A coherent origin for one CI half serving entity Z, A (one page each) or
 * B (paged) under ETag `"z"`, `"a"` or `"b"`; a 304 only for the validator
 * of the entity current when the request was sent. A request sent while
 * `holding` waits for `held`.
 */
function staleFullOrigin(half: "check-runs" | "status", first: "z" | "a") {
  const sha = String((staleFullSeq += 1)).padStart(40, "9");
  const held = deferred();
  const started = deferred();
  const state = { entity: first as "z" | "a" | "b", holding: false };
  const validators: (string | null)[] = [];
  const respond = async (
    validator: string | null,
  ): Promise<{ status: number; headers: Record<string, string> }> => {
    validators.push(validator);
    const entity = state.entity;
    if (state.holding) {
      state.holding = false;
      started.resolve();
      await held.promise;
    }
    const etag = `"${entity}"`;
    if (validator === etag) return { status: 304, headers: {} };
    return {
      status: 200,
      headers: {
        etag,
        ...(entity === "b" ? { link: `<${NEXT}>; rel="next"` } : {}),
      },
    };
  };
  return {
    sha,
    held,
    started,
    state,
    validators,
    respond,
    path: ci(sha, half),
  };
}

test.each(
  (["check-runs", "status"] as const).flatMap((half) =>
    (["ordinary", "Watch"] as const).map((reader) => [half, reader] as const),
  ),
)(
  "local: a delayed full %s answer A (%s reader) landing after a paged B under another ETag leaves B cached; the next batch sends B's validator and refuses",
  async (half, reader) => {
    const origin = staleFullOrigin(half, "z");
    reply = async (path) => {
      if (path !== origin.path) return defaultReply(path);
      const out = await origin.respond(calls.at(-1)!.ifNoneMatch);
      return out.status === 304 ? out : { ...defaultReply(path), ...out };
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(origin.sha);
    expect((await read()).outcome).toBe("success");
    origin.state.entity = "a";
    origin.state.holding = true;
    const older =
      reader === "ordinary"
        ? githubRefChecks(
            settings.githubConfigForRepo("acme", "web")!,
            "acme",
            "web",
            origin.sha,
          )
        : read();
    await origin.started.promise;
    origin.state.entity = "b";
    expect((await failure(read())).kind).toBe("ciEvidence");
    origin.held.resolve();
    await older;
    expect((await failure(read())).kind).toBe("ciEvidence");
    expect(origin.validators).toEqual([null, '"z"', '"z"', '"b"']);
  },
);

test.each(
  (["check-runs", "status"] as const).flatMap((half) =>
    (["cold", "primed"] as const).map((start) => [half, start] as const),
  ),
)(
  "gateway: a delayed full %s answer A (%s) landing after a paged B under another ETag leaves B cached; the next Watch batch sends B's validator and refuses",
  async (half, start) => {
    await clientMode();
    const origin = staleFullOrigin(half, start === "primed" ? "z" : "a");
    answer = async (request) => {
      if (request.path !== origin.path) return edgeDefault(request);
      const out = await origin.respond(request.ifNoneMatch ?? null);
      if (out.status === 304)
        return {
          ok: true,
          answer: { status: 304, headers: {}, body: "", login: "octo" },
        };
      const base = edgeDefault(request);
      return base.ok
        ? { ok: true, answer: { ...base.answer, headers: out.headers } }
        : base;
    };
    const read = async () =>
      (
        await watchGithubBatch().connect({ owner: "acme", repo: "web" })
      ).commitChecks(origin.sha);
    if (start === "primed") {
      expect((await read()).outcome).toBe("success");
      origin.state.entity = "a";
    }
    origin.state.holding = true;
    const older = read();
    await origin.started.promise;
    origin.state.entity = "b";
    expect((await failure(read())).kind).toBe("ciEvidence");
    origin.held.resolve();
    expect((await older).outcome).toBe("success");
    expect((await failure(read())).kind).toBe("ciEvidence");
    expect(origin.validators).toEqual(
      start === "primed" ? [null, '"z"', '"z"', '"b"'] : [null, null, '"b"'],
    );
  },
);
