/**
 * A GitHub pull-request Watch reads only through the enabled integration's
 * own per-repository route, proves that route's account with a fresh
 * `GET /user` before any pull request read, shares that proof only within a
 * batch and only for the same route, and refuses every answer, setting,
 * route or account change that would let another account's or another pull
 * request's state count. Synthetic local HTTP (a stubbed `fetch`) and a fake
 * gateway link only; no live GitHub, no credentials.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "../gateway/clientMethods.ts";
import { matchGithubApi } from "../gateway/githubApi.ts";
import { matchGithubApiPrePr7 } from "../gateway/githubApiPrePr7.test.ts";
import {
  githubGraphqlRateLimit,
  githubRateLimit,
  githubRequest,
  type GithubGatewayRequest,
} from "../githubClient.ts";
import { REVIEW_THREAD_OF, WATCH_USER } from "../githubGraphqlDocuments.ts";
import { REVIEW_THREAD_ORIGINALS } from "../githubThreadResolutionEvidence.ts";
import {
  GITHUB_ISSUE_STATE,
  type GithubIssueObservation,
} from "../githubIssueEvidence.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import {
  PULL_REQUEST_COMMENTS,
  type GithubPullRequestComment,
} from "../githubPullRequestCommentEvidence.ts";
import type { GithubPullRequestLifecycle } from "../githubPullRequestLifecycle.ts";
import {
  githubConfigForRepo,
  updateGithubSettings,
} from "../githubSettings.ts";
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubLimits,
  type RemoteGithubResult,
} from "../remoteGithub.ts";
import {
  WatchGithubError,
  watchGithubBatch,
  type WatchGithubBatch,
  type WatchGithubBinding,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";
import {
  GithubWatchHold,
  githubWatchDispatchGuard,
  noteGithubWatchThrottle,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";

const TOKEN = "fake-watch-token-0001";
const OTHER_TOKEN = "fake-watch-token-0002";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * Every local request: path, its bearer token, its conditional header, and
 * its method, JSON body and redirect mode.
 */
let calls: {
  path: string;
  auth: string | null;
  ifNoneMatch: string | null;
  method: string;
  body: unknown;
  redirect: RequestRedirect | undefined;
}[];
let reply: (
  path: string,
  signal: AbortSignal | undefined,
  url: URL,
  body: unknown,
) => Promise<Reply>;
/** The fake GitHub answers even once the request's signal fired. */
let deliverDespiteAbort = false;
let handle: RemoteGithubHandle | undefined;

function pull(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    node_id: "PR_kwDOAbc123",
    state: "open",
    merged: false,
    merged_at: null,
    title: SENTINEL,
    body: SENTINEL,
    base: { repo: { full_name: "acme/web" } },
    ...over,
  };
}

const user = (over: Record<string, unknown> = {}) => ({
  id: 42,
  login: "Octo",
  name: SENTINEL,
  ...over,
});

function defaultReply(path: string): Reply {
  if (path === "/user") return { body: user() };
  const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
  if (match)
    return {
      body: pull({
        number: Number(match[3]),
        base: { repo: { full_name: `${match[1]}/${match[2]}` } },
      }),
    };
  return { status: 404, body: { message: SENTINEL } };
}

beforeEach(() => {
  calls = [];
  deliverDespiteAbort = false;
  reply = async (path) => defaultReply(path);
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({
        path: url.pathname + url.search,
        auth: headers.get("authorization"),
        ifNoneMatch: headers.get("if-none-match"),
        method: init?.method ?? "GET",
        body,
        redirect: init?.redirect,
      });
      const signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      const answer = await reply(url.pathname, signal, url, body);
      if (!deliverDespiteAbort) signal?.throwIfAborted();
      const status = answer.status ?? 200;
      return new Response(
        status === 304
          ? null
          : typeof answer.body === "string"
            ? answer.body
            : JSON.stringify(answer.body ?? {}),
        { status, headers: answer.headers ?? {} },
      );
    }),
  );
});

afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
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
    return error;
  }
  throw new Error("expected a WatchGithubError");
}

const paths = () => calls.map((call) => call.path);

/* --------------------------------- local --------------------------------- */

test("local: proves the account with GET /user, then reads exactly the pull request, keeping only the minimal projection", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect(github.binding).toEqual({
    route: "local-pat",
    accountId: 42,
    login: "octo",
  });
  const state = await github.pullRequest(7);
  expect(state).toEqual({ number: 7, nodeId: "PR_kwDOAbc123", state: "open" });
  expect(JSON.stringify(state)).not.toContain(SENTINEL);
  expect(paths()).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  expect(calls.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  expect(github.isCurrent()).toBe(true);
});

test("local: one identity read per compatible route per batch; a new batch proves again", async () => {
  const batch = watchGithubBatch();
  const [a, b, c] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "beta", repo: "api" }),
  ]);
  await a.pullRequest(7);
  await b.pullRequest(8);
  await c.pullRequest(9);
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    "/repos/acme/web/pulls/8",
    "/repos/beta/api/pulls/9",
  ]);
  await watchGithubBatch().connect({ owner: "acme", repo: "web" });
  expect(paths().filter((path) => path === "/user")).toHaveLength(2);
});

test("a disabled integration, no route and an invalid locator fail before any request", async () => {
  const bad: [string, string][] = [
    ["acme", ".."],
    ["acme", "."],
    ["acme", "we/b"],
    ["acme", "web?x=1"],
    ["-acme", "web"],
    ["", "web"],
    ["acme", ""],
    ["a".repeat(40), "web"],
    ["acme", "w".repeat(101)],
  ];
  for (const [owner, repo] of bad)
    expect(
      (await failure(watchGithubBatch().connect({ owner, repo }))).kind,
    ).toBe("invalid");
  updateGithubSettings({ enabled: false });
  expect(
    (await failure(watchGithubBatch().connect({ owner: "acme", repo: "web" })))
      .kind,
  ).toBe("disabled");
  updateGithubSettings({ enabled: true, clearToken: true });
  expect(
    (await failure(watchGithubBatch().connect({ owner: "acme", repo: "web" })))
      .kind,
  ).toBe("unavailable");
  expect(calls).toEqual([]);
});

test("an invalid number is refused before the pull request read", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  for (const number of [0, -1, 1.5, Number.NaN, 2 ** 53])
    expect((await failure(github.pullRequest(number))).kind).toBe("invalid");
  expect(paths()).toEqual(["/user"]);
});

test("an expected binding of another account or route is refused before any pull request read; a renamed login of the same account is not", async () => {
  const pinned: WatchGithubBinding = {
    route: "local-pat",
    accountId: 42,
    login: "octo",
  };
  const batch = watchGithubBatch();
  expect(
    (
      await failure(
        batch.connect(
          { owner: "acme", repo: "web" },
          { ...pinned, accountId: 43 },
        ),
      )
    ).kind,
  ).toBe("account");
  expect(
    (
      await failure(
        batch.connect(
          { owner: "acme", repo: "web" },
          { ...pinned, route: "gateway-pat" },
        ),
      )
    ).kind,
  ).toBe("account");
  const renamed = await batch.connect(
    { owner: "acme", repo: "web" },
    { ...pinned, login: "octo-old" },
  );
  expect(renamed.binding.login).toBe("octo");
  expect(paths()).toEqual(["/user"]);
});

test("a token replaced while the identity read is in flight refuses the check; no pull request is read", async () => {
  const gate = deferred();
  reply = async (path) => {
    if (path === "/user") await gate.promise;
    return defaultReply(path);
  };
  const connecting = watchGithubBatch().connect({ owner: "acme", repo: "web" });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  updateGithubSettings({ token: OTHER_TOKEN });
  gate.resolve();
  expect((await failure(connecting)).kind).toBe("changed");
  expect(paths()).toEqual(["/user"]);
});

test("a token replaced or GitHub disabled during the pull request read refuses its answer; a rotated token of the same account then works", async () => {
  const pinned = {
    route: "local-pat",
    accountId: 42,
    login: "octo",
  } as const;
  for (const change of [
    () => updateGithubSettings({ token: OTHER_TOKEN }),
    () => updateGithubSettings({ enabled: false }),
  ]) {
    updateGithubSettings({ enabled: true, token: TOKEN });
    const gate = deferred();
    reply = async (path) => {
      if (path !== "/user") await gate.promise;
      return defaultReply(path);
    };
    const github = await watchGithubBatch().connect(
      { owner: "acme", repo: "web" },
      pinned,
    );
    const sent = calls.length;
    const reading = github.pullRequest(7);
    await vi.waitFor(() => expect(calls).toHaveLength(sent + 1));
    change();
    gate.resolve();
    expect((await failure(reading)).kind).toBe("changed");
    expect(github.isCurrent()).toBe(false);
    // Once changed, always changed: restoring the setting does not revive it.
    updateGithubSettings({ enabled: true, token: TOKEN });
    expect(github.isCurrent()).toBe(false);
    const before = calls.length;
    expect((await failure(github.pullRequest(7))).kind).toBe("changed");
    expect(calls).toHaveLength(before);
  }
  reply = async (path) => defaultReply(path);
  updateGithubSettings({ token: OTHER_TOKEN });
  const rotated = await watchGithubBatch().connect(
    { owner: "acme", repo: "web" },
    pinned,
  );
  expect((await rotated.pullRequest(7)).state).toBe("open");
  expect(calls.at(-1)?.auth).toBe(`Bearer ${OTHER_TOKEN}`);
});

test("pull request answers: GitHub statuses map to fixed kinds, never GitHub's text", async () => {
  const cases: [Reply, WatchGithubErrorKind, number | undefined][] = [
    [{ status: 404, body: { message: SENTINEL } }, "notFound", undefined],
    [{ status: 401, body: { message: SENTINEL } }, "denied", undefined],
    [{ status: 403, body: { message: SENTINEL } }, "denied", undefined],
    [
      {
        status: 403,
        body: { message: `API rate limit exceeded ${SENTINEL}` },
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "4102444800",
          "x-ratelimit-resource": "core",
        },
      },
      "throttled",
      4102444800_000,
    ],
    [
      { status: 403, body: { message: `secondary rate limit ${SENTINEL}` } },
      "throttled",
      undefined,
    ],
    [{ status: 429, body: { message: SENTINEL } }, "throttled", undefined],
    [{ status: 500, body: { message: SENTINEL } }, "failed", undefined],
    [{ status: 200, body: `not json ${SENTINEL}` }, "evidence", undefined],
    [{ status: 200, body: pull({ merged: true }) }, "evidence", undefined],
    [
      {
        status: 200,
        body: pull({ base: { repo: { full_name: "acme/api" } } }),
      },
      "evidence",
      undefined,
    ],
  ];
  for (const [index, [answer, kind, retryAt]] of cases.entries()) {
    // A token of its own per case, so no rate window carries over.
    updateGithubSettings({ token: `fake-watch-token-case-${index}` });
    reply = async (path) => (path === "/user" ? defaultReply(path) : answer);
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    const error = await failure(github.pullRequest(7));
    expect([error.kind, error.retryAt]).toEqual([kind, retryAt]);
  }
});

test("a pull request answer for another node ID is refused", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await github.pullRequest(7, "PR_kwDOAbc123")).state).toBe("open");
  expect((await failure(github.pullRequest(7, "PR_kwDOOther"))).kind).toBe(
    "evidence",
  );
});

test("identity answers that prove no account refuse the check before any pull request read", async () => {
  const cases: [Reply, WatchGithubErrorKind][] = [
    [{ body: user({ id: undefined }) }, "identity"],
    [{ body: user({ id: 0 }) }, "identity"],
    [{ body: user({ id: -1 }) }, "identity"],
    [{ body: user({ id: 1.5 }) }, "identity"],
    [{ body: user({ id: "42" }) }, "identity"],
    [{ body: user({ id: 2 ** 53 }) }, "identity"],
    [{ body: user({ login: undefined }) }, "identity"],
    [{ body: user({ login: "bad login" }) }, "identity"],
    [{ body: `not json ${SENTINEL}` }, "identity"],
    [{ status: 401, body: { message: SENTINEL } }, "denied"],
    [{ status: 404, body: { message: SENTINEL } }, "failed"],
    [{ status: 429, body: { message: SENTINEL } }, "throttled"],
  ];
  for (const [index, [answer, kind]] of cases.entries()) {
    updateGithubSettings({ token: `fake-watch-token-id-${index}` });
    reply = async () => answer;
    const before = calls.length;
    const error = await failure(
      watchGithubBatch().connect({ owner: "acme", repo: "web" }),
    );
    expect(error.kind).toBe(kind);
    expect(calls.slice(before).map((call) => call.path)).toEqual(["/user"]);
  }
});

test("beforeDispatch runs before every request with the route's budget, and its throw leaves the request unsent", async () => {
  const seen: unknown[] = [];
  reply = async (path) => ({
    ...defaultReply(path),
    headers: {
      "x-ratelimit-remaining": "4321",
      "x-ratelimit-reset": "4102444800",
    },
  });
  const batch = watchGithubBatch({
    beforeDispatch: (budget) => seen.push(budget),
  });
  const github = await batch.connect({ owner: "acme", repo: "web" });
  await github.pullRequest(7);
  expect(seen).toEqual([null, { remaining: 4321, resetAt: 4102444800_000 }]);
  expect(github.budget()).toEqual({ remaining: 4321, resetAt: 4102444800_000 });

  const stop = new Error("cooldown");
  const guarded = watchGithubBatch({
    beforeDispatch: () => {
      throw stop;
    },
  });
  const before = calls.length;
  await expect(guarded.connect({ owner: "acme", repo: "web" })).rejects.toBe(
    stop,
  );
  let allow = true;
  const late = await watchGithubBatch({
    beforeDispatch: () => {
      if (!allow) throw stop;
    },
  }).connect({ owner: "acme", repo: "web" });
  allow = false;
  await expect(late.pullRequest(7)).rejects.toBe(stop);
  expect(calls.length - before).toBe(1);
});

test("cancellation: an aborted batch sends nothing; an abort during a read fails it as aborted", async () => {
  const aborted = new AbortController();
  aborted.abort();
  expect(
    (
      await failure(
        watchGithubBatch({ signal: aborted.signal }).connect({
          owner: "acme",
          repo: "web",
        }),
      )
    ).kind,
  ).toBe("aborted");
  expect(calls).toEqual([]);

  const controller = new AbortController();
  const gate = deferred();
  reply = async (path) => {
    if (path !== "/user") await gate.promise;
    return defaultReply(path);
  };
  const github = await watchGithubBatch({ signal: controller.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  const reading = github.pullRequest(7);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  controller.abort();
  gate.resolve();
  expect((await failure(reading)).kind).toBe("aborted");
});

/* -------------------------------- gateway -------------------------------- */

/** Requests the fake edge saw, coverage reads excluded. */
let edge: GithubGatewayRequest[];
let answer: (request: GithubGatewayRequest) => Promise<RemoteGithubResult>;

function ok(body: unknown, login: string, headers = {}): RemoteGithubResult {
  return {
    ok: true,
    answer: { status: 200, headers, body: JSON.stringify(body), login },
  };
}

function edgeDefault(request: GithubGatewayRequest): RemoteGithubResult {
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  if (request.path === "/user")
    return ok(
      user({ id: request.credential === "pat" ? 77 : 42, login }),
      login,
    );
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

/** Client mode with a 1.7 edge whose App covers every repository of `acme`. */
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

test("gateway: a covered repository takes the App user lane and an uncovered one the PAT-request lane, each proven by a fresh non-conditional GET /user, never tagged as a tool and never falling back", async () => {
  await clientMode();
  const batch = watchGithubBatch();
  const covered = await batch.connect({ owner: "acme", repo: "web" });
  const other = await batch.connect({ owner: "acme", repo: "api" });
  const uncovered = await batch.connect({ owner: "beta", repo: "api" });
  expect(covered.binding).toEqual({
    route: "gateway-app",
    accountId: 42,
    login: "octo",
  });
  expect(other.binding).toEqual(covered.binding);
  expect(uncovered.binding).toEqual({
    route: "gateway-pat",
    accountId: 77,
    login: "octo-pat",
  });
  expect((await covered.pullRequest(7)).state).toBe("open");
  expect((await uncovered.pullRequest(9)).state).toBe("open");
  // A second batch proves again, still without If-None-Match.
  await watchGithubBatch().connect({ owner: "acme", repo: "web" });
  expect(edge).toEqual([
    { method: "GET", path: "/user", query: {} },
    { method: "GET", path: "/user", query: {}, credential: "pat" },
    { method: "GET", path: "/repos/acme/web/pulls/7", query: {} },
    {
      method: "GET",
      path: "/repos/beta/api/pulls/9",
      query: {},
      credential: "pat",
    },
    { method: "GET", path: "/user", query: {} },
  ]);
  expect(calls).toEqual([]);
});

test("gateway: an identity body of another login than the gateway answered under proves nothing", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/user"
      ? ok(user({ login: "mallory" }), "octo")
      : edgeDefault(request);
  expect(
    (await failure(watchGithubBatch().connect({ owner: "acme", repo: "web" })))
      .kind,
  ).toBe("identity");
  expect(edge.map((request) => request.path)).toEqual(["/user"]);
});

test("gateway: a pull request answered under another login is refused and ends the route's currency for the batch; a case change of the same login is not", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/user"
      ? edgeDefault(request)
      : ok(pull(), request.path.endsWith("/7") ? "OCTO" : "mallory");
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "web" });
  expect((await github.pullRequest(7)).state).toBe("open");
  expect((await failure(github.pullRequest(8))).kind).toBe("account");
  expect(github.isCurrent()).toBe(false);
  expect(sibling.isCurrent()).toBe(false);
  const before = edge.length;
  expect((await failure(sibling.pullRequest(7))).kind).toBe("account");
  expect(edge).toHaveLength(before);
});

test("gateway: another flow seeing a different login on the same lane ends currency; disabling GitHub here stops gateway checks too", async () => {
  await clientMode();
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect(github.isCurrent()).toBe(true);
  answer = async () => ok(user({ login: "mallory" }), "mallory");
  await githubRequest(githubConfigForRepo("acme", "web")!, "GET", "/user");
  expect(github.isCurrent()).toBe(false);
  expect((await failure(github.pullRequest(7))).kind).toBe("changed");

  answer = async (request) => edgeDefault(request);
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "api",
  });
  updateGithubSettings({ enabled: false });
  expect(fresh.isCurrent()).toBe(false);
  expect(
    (await failure(watchGithubBatch().connect({ owner: "acme", repo: "web" })))
      .kind,
  ).toBe("disabled");
});

test.each(["isCurrent", "assertCurrent", "pullRequest"] as const)(
  "gateway: a login change seen through %s ends the lane's proof for the batch even once the old login returns; the handle, an earlier and a new sibling send nothing, the other lane and a fresh batch still work",
  async (observe) => {
    await clientMode();
    const batch = watchGithubBatch();
    const original = await batch.connect({ owner: "acme", repo: "web" });
    const earlier = await batch.connect({ owner: "acme", repo: "api" });
    const otherLane = await batch.connect({ owner: "beta", repo: "api" });
    const config = githubConfigForRepo("acme", "web")!;
    answer = async () => ok(user({ login: "mallory" }), "mallory");
    await githubRequest(config, "GET", "/user");
    const before = edge.length;
    if (observe === "isCurrent") expect(original.isCurrent()).toBe(false);
    if (observe === "assertCurrent")
      expect(() => original.assertCurrent()).toThrow(
        expect.objectContaining({ kind: "changed" }),
      );
    if (observe === "pullRequest")
      expect((await failure(original.pullRequest(7))).kind).toBe("changed");
    expect(edge).toHaveLength(before);

    // An unrelated call answers under the proven login again.
    answer = async (request) => edgeDefault(request);
    await githubRequest(config, "GET", "/user");
    const restored = edge.length;
    expect(original.isCurrent()).toBe(false);
    expect(earlier.isCurrent()).toBe(false);
    expect(() => earlier.assertCurrent()).toThrow(
      expect.objectContaining({ kind: "changed" }),
    );
    expect((await failure(original.pullRequest(7))).kind).toBe("changed");
    expect((await failure(earlier.pullRequest(8))).kind).toBe("changed");
    expect(
      (await failure(batch.connect({ owner: "acme", repo: "web" }))).kind,
    ).toBe("changed");
    expect(edge).toHaveLength(restored);

    expect(otherLane.isCurrent()).toBe(true);
    expect((await otherLane.pullRequest(9)).state).toBe("open");
    const fresh = await watchGithubBatch().connect(
      { owner: "acme", repo: "web" },
      original.binding,
    );
    expect((await fresh.pullRequest(7)).state).toBe("open");
    expect(edge.slice(restored).map((request) => request.path)).toEqual([
      "/repos/beta/api/pulls/9",
      "/user",
      "/repos/acme/web/pulls/7",
    ]);
  },
);

test("gateway: a coverage change moves the repository to another route and ends currency", async () => {
  await clientMode();
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  handle?.uninstall();
  handle = undefined;
  // Server mode again: the local token would now serve the repository.
  expect(github.isCurrent()).toBe(false);
  expect((await failure(github.pullRequest(7))).kind).toBe("changed");
  expect(calls).toEqual([]);
});

test("gateway: a refused call fails with a fixed text and no other route is tried", async () => {
  await clientMode();
  answer = async () => ({ ok: false, code: "github_pat_other_user" });
  const error = await failure(
    watchGithubBatch().connect({ owner: "beta", repo: "api" }),
  );
  expect(error.kind).toBe("failed");
  expect(edge.map((request) => request.path)).toEqual(["/user"]);
  expect(calls).toEqual([]);
});

test("gateway: identity rate headers are recorded for the lane's budget", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/user"
      ? ok(user({ login: "octo" }), "octo", {
          "x-ratelimit-remaining": "321",
          "x-ratelimit-reset": "4102444800",
        })
      : edgeDefault(request);
  const seen: unknown[] = [];
  const github = await watchGithubBatch({
    beforeDispatch: (budget) => seen.push(budget),
  }).connect({ owner: "acme", repo: "web" });
  await github.pullRequest(7);
  expect(seen).toEqual([null, { remaining: 321, resetAt: 4102444800_000 }]);
});

/* ------------------------- M1-F1 boundary regressions ------------------------- */

/** One gateway slot, held by another flow's request until `release`. */
async function holdTheSlot(heldLogin = "octo"): Promise<{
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
    return ok({}, heldLogin);
  };
  const done = githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/hold",
  ).catch(() => undefined);
  await started.promise;
  return { release: held.resolve, done };
}

test.each(["disable", "login", "cooldown", "abort"] as const)(
  "gateway: a pull request read queued behind another call is never sent after %s",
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
    const slot = await holdTheSlot(change === "login" ? "mallory" : "octo");
    const reading = github.pullRequest(7).catch((err: unknown) => err);
    if (change === "disable") updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/repos/acme/hold",
    ]);
    if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);

test("gateway: an identity read queued behind another call is never sent once GitHub is disabled", async () => {
  await clientMode({ inFlight: 1 });
  const slot = await holdTheSlot();
  const connecting = watchGithubBatch()
    .connect({ owner: "acme", repo: "web" })
    .catch((err: unknown) => err);
  updateGithubSettings({ enabled: false });
  slot.release();
  await slot.done;
  expect(((await connecting) as WatchGithubError).kind).toBe("changed");
  expect(edge.map((request) => request.path)).toEqual(["/repos/acme/hold"]);
});

test("gateway: a busy answer is not retried after GitHub is disabled; each actual send runs beforeDispatch once", async () => {
  await clientMode({ busyRetryMs: [1] });
  let pulls = 0;
  let disable = true;
  answer = async (request) => {
    if (request.path === "/user") return edgeDefault(request);
    pulls += 1;
    if (pulls === 1) {
      if (disable) updateGithubSettings({ enabled: false });
      return { ok: false, code: "github_busy" };
    }
    return edgeDefault(request);
  };
  let guards = 0;
  const github = await watchGithubBatch({
    beforeDispatch: () => void (guards += 1),
  }).connect({ owner: "acme", repo: "web" });
  expect((await failure(github.pullRequest(7))).kind).toBe("changed");
  expect([pulls, guards]).toEqual([1, 2]);

  // Without the change, the busy answer is retried, guarded again.
  updateGithubSettings({ enabled: true });
  pulls = 0;
  disable = false;
  guards = 0;
  const retried = await watchGithubBatch({
    beforeDispatch: () => void (guards += 1),
  }).connect({ owner: "acme", repo: "web" });
  expect((await retried.pullRequest(7)).state).toBe("open");
  expect([pulls, guards]).toEqual([2, 3]);
});

test("gateway: a revalidation answered under another login is refused without a second request; the same login's 304 serves the cached answer", async () => {
  await clientMode();
  let pulls = 0;
  let notModifiedAs = "octo";
  answer = async (request) => {
    if (request.path === "/user") return edgeDefault(request);
    pulls += 1;
    if (pulls === 1) return ok(pull(), "octo", { etag: '"v1"' });
    return {
      ok: true,
      answer: { status: 304, headers: {}, body: "", login: notModifiedAs },
    };
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await github.pullRequest(7)).state).toBe("open");
  expect((await github.pullRequest(7)).state).toBe("open");
  expect(edge.at(-1)?.ifNoneMatch).toBe('"v1"');
  notModifiedAs = "mallory";
  expect((await failure(github.pullRequest(7))).kind).toBe("account");
  expect(pulls).toBe(3);
  expect(github.isCurrent()).toBe(false);
});

test("a successful answer already in flight still counts after a sibling starts a cooldown", async () => {
  await clientMode();
  let allowed = true;
  answer = async (request) => {
    if (request.path !== "/user") allowed = false;
    return edgeDefault(request);
  };
  const github = await watchGithubBatch({
    beforeDispatch: () => {
      if (!allowed) throw new Error("cooldown");
    },
  }).connect({ owner: "acme", repo: "web" });
  expect((await github.pullRequest(7)).state).toBe("open");
});

test("cancellation racing a successful answer refuses it: gateway pull request, shared identity proof, and local reads; the batch is no longer current", async () => {
  await clientMode();
  const controller = new AbortController();
  answer = async (request) => {
    if (request.path !== "/user") controller.abort();
    return edgeDefault(request);
  };
  const github = await watchGithubBatch({ signal: controller.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(github.pullRequest(7))).kind).toBe("aborted");
  expect(github.isCurrent()).toBe(false);

  const proofAbort = new AbortController();
  answer = async (request) => {
    if (request.path === "/user") proofAbort.abort();
    return edgeDefault(request);
  };
  const batch = watchGithubBatch({ signal: proofAbort.signal });
  const both = await Promise.all([
    failure(batch.connect({ owner: "acme", repo: "web" })),
    failure(batch.connect({ owner: "acme", repo: "api" })),
  ]);
  expect(both.map((error) => error.kind)).toEqual(["aborted", "aborted"]);
  expect(edge.filter((request) => request.path === "/user")).toHaveLength(2);

  handle?.uninstall();
  handle = undefined;
  deliverDespiteAbort = true;
  for (const target of ["/user", "/repos/acme/web/pulls/7"]) {
    const local = new AbortController();
    reply = async (path) => {
      if (path === target) local.abort();
      return defaultReply(path);
    };
    const batch = watchGithubBatch({ signal: local.signal });
    const error = await failure(
      target === "/user"
        ? batch.connect({ owner: "acme", repo: "web" })
        : batch
            .connect({ owner: "acme", repo: "web" })
            .then((github) => github.pullRequest(7)),
    );
    expect([target, error.kind]).toEqual([target, "aborted"]);
  }
});

test("local Retry-After hints, seconds or HTTP dates longer than a day included, become a retry deadline on identity and pull request reads, never earlier than an exhausted reset; invalid or implausibly long hints keep the fallback", async () => {
  const now = Date.now();
  const reset = Math.ceil(now / 1000) + 7200;
  const cases: [
    string,
    Reply,
    WatchGithubErrorKind,
    [number, number] | null,
  ][] = [
    [
      "/user",
      { status: 429, headers: { "retry-after": "1800" } },
      "throttled",
      [now + 1_800_000, now + 1_900_000],
    ],
    [
      "/repos/acme/web/pulls/7",
      { status: 429, headers: { "retry-after": "1800" } },
      "throttled",
      [now + 1_800_000, now + 1_900_000],
    ],
    [
      "/repos/acme/web/pulls/7",
      {
        status: 403,
        body: { message: "Please wait before retrying." },
        headers: { "retry-after": "120" },
      },
      "throttled",
      [now + 120_000, now + 220_000],
    ],
    [
      "/user",
      {
        status: 403,
        body: { message: "retry later" },
        headers: {
          "retry-after": new Date(now + 600_000).toUTCString(),
        },
      },
      "throttled",
      [now + 598_000, now + 700_000],
    ],
    [
      "/repos/acme/web/pulls/7",
      {
        status: 403,
        headers: {
          "retry-after": "60",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
          "x-ratelimit-resource": "core",
        },
      },
      "throttled",
      [reset * 1000, reset * 1000],
    ],
    // Valid hints longer than a day are deadlines too, on both reads.
    ...(["/user", "/repos/acme/web/pulls/7"] as const).flatMap(
      (target): [string, Reply, WatchGithubErrorKind, [number, number]][] =>
        [403, 429].flatMap((status) => [
          [
            target,
            {
              status,
              body: { message: "retry later" },
              headers: { "retry-after": "90000" },
            },
            "throttled",
            [now + 90_000_000, now + 90_100_000],
          ],
          [
            target,
            {
              status,
              body: { message: "retry later" },
              headers: {
                "retry-after": new Date(now + 25 * 3_600_000).toUTCString(),
              },
            },
            "throttled",
            [now + 25 * 3_600_000 - 2_000, now + 25 * 3_600_000 + 100_000],
          ],
        ]),
    ),
    // A hint later than the exhausted window's reset wins over it.
    [
      "/repos/acme/web/pulls/7",
      {
        status: 403,
        headers: {
          "retry-after": "90000",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
          "x-ratelimit-resource": "core",
        },
      },
      "throttled",
      [now + 90_000_000, now + 90_100_000],
    ],
    // The longest timer delay (2^31 - 1 ms) bounds a hint, leading zeros allowed.
    [
      "/repos/acme/web/pulls/7",
      { status: 429, headers: { "retry-after": "0002147483" } },
      "throttled",
      [now + 2_147_483_000, now + 2_147_583_000],
    ],
    ...[
      "soon",
      "-5",
      "0",
      "000",
      "1e3",
      "1.5",
      "+60",
      "2147484",
      "999999999",
      "9".repeat(400),
      new Date(now - 60_000).toUTCString(),
      new Date(now + 40 * 86_400_000).toUTCString(),
      // An impossible time that `Date.parse` would roll over to a later day.
      new Date(now + 86_400_000)
        .toUTCString()
        .replace(/\d{2}:\d{2}:\d{2}/, "24:00:00"),
    ].map((hint): [string, Reply, WatchGithubErrorKind, null] => [
      "/repos/acme/web/pulls/7",
      { status: 429, headers: { "retry-after": hint } },
      "throttled",
      null,
    ]),
    ...["soon", "999999999"].map(
      (hint): [string, Reply, WatchGithubErrorKind, null] => [
        "/repos/acme/web/pulls/7",
        {
          status: 403,
          body: { message: "Forbidden" },
          headers: { "retry-after": hint },
        },
        "denied",
        null,
      ],
    ),
  ];
  for (const [index, [target, failing, kind, window]] of cases.entries()) {
    updateGithubSettings({ token: `fake-watch-token-hint-${index}` });
    reply = async (path) =>
      path === target ? { body: {}, ...failing } : defaultReply(path);
    const error = await failure(
      watchGithubBatch()
        .connect({ owner: "acme", repo: "web" })
        .then((github) => github.pullRequest(7)),
    );
    expect([index, error.kind]).toEqual([index, kind]);
    if (window === null)
      expect([index, error.retryAt]).toEqual([index, undefined]);
    else {
      expect(error.retryAt).toBeGreaterThanOrEqual(window[0]);
      expect(error.retryAt).toBeLessThanOrEqual(window[1]);
    }
  }
});

/* ------------------- head and conflict evidence (one read) ------------------ */

const HEAD_SHA = "ABCDEF0123456789abcdef0123456789ABCDEF01";
const conflictPull = (mergeable: unknown) =>
  pull({
    head: { sha: HEAD_SHA, ref: SENTINEL },
    base: {
      ref: SENTINEL,
      sha: "f".repeat(40),
      repo: { full_name: "acme/web" },
    },
    mergeable,
    mergeable_state: SENTINEL,
  });

test("local: the same single pull request read carries the head and the strict test-merge verdict, never the branch name", async () => {
  for (const mergeable of [true, false, null, "unknown"]) {
    calls = [];
    reply = async (path) =>
      path === "/user" ? { body: user() } : { body: conflictPull(mergeable) };
    const github = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    const state = await github.pullRequest(7, "PR_kwDOAbc123");
    expect(state.headSha).toBe(HEAD_SHA.toLowerCase());
    expect(state.mergeability?.mergeable).toBe(
      mergeable === "unknown" ? undefined : mergeable,
    );
    expect(JSON.stringify(state)).not.toContain(SENTINEL);
    expect(paths()).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  }
});

test("gateway: conflict evidence comes from the one lane read; a same-login 304 serves the cached verdict as a fresh poll", async () => {
  await clientMode();
  let pulls = 0;
  answer = async (request) => {
    if (request.path === "/user") return edgeDefault(request);
    pulls += 1;
    if (pulls === 1) return ok(conflictPull(false), "octo", { etag: '"v1"' });
    return {
      ok: true,
      answer: { status: 304, headers: {}, body: "", login: "octo" },
    };
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const first = await github.pullRequest(7, "PR_kwDOAbc123");
  const second = await github.pullRequest(7, "PR_kwDOAbc123");
  expect(first.mergeability?.mergeable).toBe(false);
  expect(second).toEqual(first);
  expect(edge.map((request) => request.path)).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    "/repos/acme/web/pulls/7",
  ]);
  expect(edge.at(-1)?.ifNoneMatch).toBe('"v1"');
  expect(calls).toEqual([]);
});

/* ---------------------------- review list (M1) ---------------------------- */

/*
 * The client's ETag cache outlives a test, so each test that tags answers
 * reads its own repository.
 */
const REVIEWS = "/repos/acme/web/pulls/7/reviews";
const REVIEWS_PATH = /^\/repos\/([^/]+\/[^/]+)\/pulls\/7\/reviews$/;

function submitted(
  id: number,
  over: Record<string, unknown> = {},
  repo = "acme/web",
): Record<string, unknown> {
  return {
    id,
    user: { id: 1000 + id, login: SENTINEL },
    body: SENTINEL,
    state: "APPROVED",
    html_url: SENTINEL,
    pull_request_url: `https://api.github.com/repos/${repo}/pulls/7`,
    submitted_at: "2026-12-18T20:51:42Z",
    ...over,
  };
}

const reviewRun = (from: number, count: number, repo = "acme/web") =>
  Array.from({ length: count }, (_, index) =>
    submitted(from + index, {}, repo),
  );

const pageOf = (query: URLSearchParams | Record<string, string> | undefined) =>
  Number(
    query instanceof URLSearchParams ? query.get("page") : query?.["page"],
  );

/** Local answers: reviews by page, everything else as by default. */
function localReviews(
  answerPage: (page: number, ifNoneMatch: string | null) => Reply,
): void {
  reply = async (path, _signal, url) =>
    REVIEWS_PATH.test(path)
      ? answerPage(pageOf(url.searchParams), calls.at(-1)!.ifNoneMatch)
      : defaultReply(path);
}

/** A batch's handle for acme/web and its proven pull request 7. */
async function provenPull(
  options: Parameters<typeof watchGithubBatch>[0] = {},
  locator = { owner: "acme", repo: "web" },
) {
  const github = await watchGithubBatch(options).connect(locator);
  const pullRequest = await github.pullRequest(7);
  return { github, pullRequest };
}

const reviewPaths = () => paths().filter((path) => path.includes("/reviews"));

test("local: a proven pull request's reviews are one page read after it, keeping only the projection; the proven account's own review is not another's", async () => {
  localReviews(() => ({
    body: [
      submitted(11),
      submitted(12, { user: { id: 42, login: "octo" }, state: "COMMENTED" }),
      submitted(13, { state: "PENDING", submitted_at: null, body: "" }),
    ],
  }));
  const { github, pullRequest } = await provenPull();
  const reviews = await github.reviews(pullRequest);
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    `${REVIEWS}?per_page=100&page=1`,
  ]);
  expect(calls.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  const at = Date.UTC(2026, 11, 18, 20, 51, 42);
  expect(reviews).toEqual([
    {
      id: 11,
      state: "approved",
      submittedAt: at,
      byOther: true,
      summary: true,
    },
    {
      id: 12,
      state: "commented",
      submittedAt: at,
      byOther: false,
      summary: true,
    },
    { id: 13, state: "pending", byOther: true, summary: false },
  ]);
  expect(JSON.stringify(reviews)).not.toContain(SENTINEL);
  expect(github.isCurrent()).toBe(true);
});

test("reviews are read only for a lifecycle this batch proved on the same route for the same repository, by its proven number", async () => {
  localReviews(() => ({ body: [submitted(1)] }));
  const batch = watchGithubBatch();
  const web = await batch.connect({ owner: "acme", repo: "web" });
  const api = await batch.connect({ owner: "acme", repo: "api" });
  const sibling = await batch.connect({ owner: "acme", repo: "web" });
  const proven = await web.pullRequest(7);
  const forged = { number: 7, nodeId: "PR_kwDOAbc123", state: "open" as const };
  const elsewhere = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).pullRequest(7);
  const before = calls.length;
  for (const [handle, pull] of [
    [web, forged],
    [web, { ...proven }],
    [web, elsewhere],
    [api, proven],
    [web, null],
    [web, 7],
  ] as const)
    expect((await failure(handle.reviews(pull as typeof proven))).kind).toBe(
      "invalid",
    );
  expect(calls).toHaveLength(before);

  // A sibling of the same route and repository may use it; an edit of the
  // object after the proof changes nothing.
  (proven as { number: number }).number = 8;
  expect((await sibling.reviews(proven)).map((r) => r.id)).toEqual([1]);
  expect(reviewPaths()).toEqual([`${REVIEWS}?per_page=100&page=1`]);
});

test("review answers: statuses map to fixed kinds, a 404 is no empty list, and nothing after a refused page is sent", async () => {
  const now = Date.now();
  const reset = Math.ceil(now / 1000) + 3600;
  const cases: [Reply, WatchGithubErrorKind][] = [
    [{ status: 404, body: { message: SENTINEL } }, "notFound"],
    [{ status: 401, body: { message: SENTINEL } }, "denied"],
    [{ status: 403, body: { message: SENTINEL } }, "denied"],
    [{ status: 500, body: { message: SENTINEL } }, "failed"],
    [{ status: 304 }, "failed"],
    [{ status: 206, body: [submitted(1)] }, "evidence"],
    [{ body: `[${SENTINEL}` }, "evidence"],
    [{ body: { message: SENTINEL } }, "evidence"],
    [{ status: 429, headers: { "retry-after": "120" } }, "throttled"],
    [
      {
        status: 403,
        body: { message: SENTINEL },
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        },
      },
      "throttled",
    ],
  ];
  for (const [index, [answerPage, kind]] of cases.entries()) {
    // Its own token: the client's rate map outlives a test.
    updateGithubSettings({
      enabled: true,
      token: `fake-review-status-${index}`,
    });
    calls = [];
    localReviews((page) =>
      page === 1 ? answerPage : { body: reviewRun(1, 1, "acme/statuses") },
    );
    const { github, pullRequest } = await provenPull(
      {},
      { owner: "acme", repo: "statuses" },
    );
    const error = await failure(github.reviews(pullRequest));
    expect([answerPage.status, error.kind]).toEqual([answerPage.status, kind]);
    expect(reviewPaths()).toEqual([
      "/repos/acme/statuses/pulls/7/reviews?per_page=100&page=1",
    ]);
    if (answerPage.status === 403 && kind === "throttled")
      expect(error.retryAt).toBe(reset * 1000);
    if (answerPage.status === 429)
      expect(error.retryAt).toBeGreaterThanOrEqual(now + 120_000);
  }
});

test("a list over 999 reviews fails with the fixed size text after ten pages, never asking for an eleventh", async () => {
  localReviews((page) => ({ body: reviewRun((page - 1) * 100 + 1, 100) }));
  const { github, pullRequest } = await provenPull();
  const error = await failure(github.reviews(pullRequest));
  expect(error.kind).toBe("reviewLimit");
  expect(error.message).toContain("999");
  expect(
    reviewPaths().map((path) => pageOf(new URL(path, "x:/").searchParams)),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("local: confirm reads the full first page once more as a same-token revalidation; a page that moved meanwhile refuses the list", async () => {
  const repo = "acme/confirm";
  let firstPage = reviewRun(1, 100, repo);
  localReviews((page, ifNoneMatch) => {
    if (page === 2) return { body: reviewRun(101, 1, repo) };
    const etag = `"p1-${firstPage[0]!.id as number}"`;
    return ifNoneMatch === etag
      ? { status: 304 }
      : { body: firstPage, headers: { etag } };
  });
  const { github, pullRequest } = await provenPull(
    {},
    { owner: "acme", repo: "confirm" },
  );
  expect(await github.reviews(pullRequest)).toHaveLength(101);
  expect(reviewPaths()).toHaveLength(2);
  calls = [];
  const confirmed = await github.reviews(pullRequest, { confirm: true });
  expect(confirmed).toHaveLength(101);
  expect(
    calls.map((call) => [
      pageOf(new URL(call.path, "x:/").searchParams),
      call.ifNoneMatch,
    ]),
  ).toEqual([
    [1, '"p1-1"'],
    [2, null],
    [1, '"p1-1"'],
  ]);

  // A review removed before page 1 while page 2 is read: everything moved.
  calls = [];
  let reads = 0;
  localReviews((page) => {
    if (page === 2) {
      firstPage = reviewRun(2, 100, repo);
      return { body: reviewRun(102, 1, repo) };
    }
    reads += 1;
    return { body: firstPage, headers: { etag: `"r${reads}"` } };
  });
  firstPage = reviewRun(1, 100, repo);
  expect(
    (await failure(github.reviews(pullRequest, { confirm: true }))).kind,
  ).toBe("evidence");
  expect(reviewPaths()).toHaveLength(3);
  expect(github.isCurrent()).toBe(true);
});

test.each([
  ["local", 200, 1, 0, true, "evidence"],
  ["local", 304, 1, 0, true, "evidence"],
  ["local", 304, 2, 0, true, "evidence"],
  ["app", 304, 1, 0, true, "evidence"],
  ["pat", 200, 2, 0, true, "evidence"],
  ["local", 304, 1, 1, true, 101],
  ["local", 304, 2, 0, false, 200],
  ["app", 200, 1, 0, false, 100],
] as const)(
  "%s: confirm re-reading a full page as HTTP %i (%i full, tail %i, next named %s) ends in %s, with no further send",
  async (lane, status, full, tail, named, outcome) => {
    // GitHub: full pages tagged per page, then the tail. Each full page's
    // second read is the same projected reviews, now as a 304 or as a 200
    // whose raw body was edited, and may name a next page.
    const name = `next-${lane}-${status}-${full}-${tail}-${named}`;
    const owner = lane === "pat" ? "beta" : "acme";
    const repo = `${owner}/${name}`;
    const link = (page: number) =>
      `<https://api.github.com/repositories/9/pulls/7/reviews?per_page=100&page=${page + 1}>; rel="next", <https://api.github.com/repositories/9/pulls/7/reviews?per_page=100&page=${full + 1}>; rel="last"`;
    const answerPage = (page: number, ifNoneMatch: string | null): Reply => {
      if (page > full) return { body: reviewRun(full * 100 + 1, tail, repo) };
      const body = reviewRun((page - 1) * 100 + 1, 100, repo);
      if (ifNoneMatch === null)
        return { body, headers: { etag: `"p${page}"` } };
      const headers: Record<string, string> = named ? { link: link(page) } : {};
      return status === 304
        ? { status, headers }
        : {
            body: body.map((review) => ({ ...review, body: "edited" })),
            headers: { ...headers, etag: `"q${page}"` },
          };
    };
    let sent: () => [number, string | null][];
    if (lane === "local") {
      localReviews(answerPage);
      sent = () =>
        calls
          .filter((call) => call.path.includes("/reviews"))
          .map((call) => [
            pageOf(new URL(call.path, "x:/").searchParams),
            call.ifNoneMatch,
          ]);
    } else {
      await clientMode();
      answer = async (request) => {
        if (!request.path.endsWith("/reviews")) return edgeDefault(request);
        const out = answerPage(
          pageOf(request.query),
          request.ifNoneMatch ?? null,
        );
        return {
          ok: true,
          answer: {
            status: out.status ?? 200,
            headers: out.headers ?? {},
            body: out.status === 304 ? "" : JSON.stringify(out.body),
            login: lane === "pat" ? "octo-pat" : "octo",
          },
        };
      };
      sent = () =>
        edge
          .filter((request) => request.path.endsWith("/reviews"))
          .map((request) => [
            pageOf(request.query),
            request.ifNoneMatch ?? null,
          ]);
    }
    const { github, pullRequest } = await provenPull({}, { owner, repo: name });
    const reading = github.reviews(pullRequest, { confirm: true });
    if (outcome === "evidence")
      expect((await failure(reading)).kind).toBe("evidence");
    else expect(await reading).toHaveLength(outcome);
    const pass = Array.from({ length: full + 1 }, (_, index) => index + 1);
    expect(sent()).toEqual([
      ...pass.map((page) => [page, null]),
      ...pass.slice(0, full).map((page) => [page, `"p${page}"`]),
    ]);
    expect(github.isCurrent()).toBe(true);
  },
);

test.each(["local", "gateway"] as const)(
  "%s: a partial page is never revalidated into a whole one: the next scan asks unconditionally and counts only a 200",
  async (route) => {
    // GitHub: a 206 tagged "p" first; afterwards 304 for "p" (if asked) and
    // the whole list tagged "w" otherwise.
    const repo = `acme/partial-${route}`;
    let partialSent = false;
    const answerPage = (ifNoneMatch: string | null): Reply => {
      if (!partialSent) {
        partialSent = true;
        return {
          status: 206,
          body: [submitted(1, {}, repo)],
          headers: { etag: '"p"' },
        };
      }
      if (ifNoneMatch === '"p"' || ifNoneMatch === '"w"')
        return { status: 304 };
      return {
        body: [submitted(1, {}, repo), submitted(2, {}, repo)],
        headers: { etag: '"w"' },
      };
    };
    let validators: (string | null)[];
    if (route === "local") {
      localReviews((_page, ifNoneMatch) => answerPage(ifNoneMatch));
      validators = [];
    } else {
      await clientMode();
      answer = async (request) => {
        if (!request.path.endsWith("/reviews")) return edgeDefault(request);
        const out = answerPage(request.ifNoneMatch ?? null);
        return {
          ok: true,
          answer: {
            status: out.status ?? 200,
            headers: out.headers ?? {},
            body: out.status === 304 ? "" : JSON.stringify(out.body),
            login: "octo",
          },
        };
      };
      validators = [];
    }
    const sentValidators = () =>
      route === "local"
        ? calls
            .filter((call) => call.path.includes("/reviews"))
            .map((call) => call.ifNoneMatch)
        : edge
            .filter((request) => request.path.endsWith("/reviews"))
            .map((request) => request.ifNoneMatch ?? null);
    const { github, pullRequest } = await provenPull(
      {},
      { owner: "acme", repo: `partial-${route}` },
    );
    expect((await failure(github.reviews(pullRequest))).kind).toBe("evidence");
    expect((await github.reviews(pullRequest)).map((r) => r.id)).toEqual([
      1, 2,
    ]);
    // An ordinary control: a whole page still revalidates and counts.
    expect((await github.reviews(pullRequest)).map((r) => r.id)).toEqual([
      1, 2,
    ]);
    validators.push(...sentValidators());
    expect(validators).toEqual([null, null, '"w"']);
  },
);

const TAIL = "/repos/acme/tail/pulls/7/reviews";

test("gateway: both lanes read numbered pages with the default query, never tagged and never falling back; an unchanged full first page still reads the next page, which may have gained a tail", async () => {
  await clientMode();
  let tail = 0;
  answer = async (request) => {
    if (!request.path.endsWith("/reviews")) return edgeDefault(request);
    const login = request.credential === "pat" ? "octo-pat" : "octo";
    const repo = request.path.split("/").slice(2, 4).join("/");
    const run = (from: number, count: number) =>
      reviewRun(from, count).map((review) => ({
        ...review,
        pull_request_url: `https://api.github.com/repos/${repo}/pulls/7`,
      }));
    if (pageOf(request.query) === 2) return ok(run(101, tail), login);
    if (request.ifNoneMatch === '"full"')
      return {
        ok: true,
        answer: { status: 304, headers: {}, body: "", login },
      };
    return ok(run(1, 100), login, { etag: '"full"' });
  };
  const batch = watchGithubBatch();
  const covered = await batch.connect({ owner: "acme", repo: "tail" });
  const uncovered = await batch.connect({ owner: "beta", repo: "tail" });
  const coveredPull = await covered.pullRequest(7);
  const uncoveredPull = await uncovered.pullRequest(7);
  expect(await covered.reviews(coveredPull)).toHaveLength(100);
  tail = 1;
  const grown = await covered.reviews(coveredPull);
  expect(grown).toHaveLength(101);
  expect(grown.at(-1)?.id).toBe(101);
  expect(await uncovered.reviews(uncoveredPull)).toHaveLength(101);
  const reviewSends = edge.filter((request) =>
    request.path.endsWith("/reviews"),
  );
  expect(reviewSends).toEqual([
    {
      method: "GET",
      path: TAIL,
      query: { per_page: "100", page: "1" },
    },
    {
      method: "GET",
      path: TAIL,
      query: { per_page: "100", page: "2" },
    },
    {
      method: "GET",
      path: TAIL,
      query: { per_page: "100", page: "1" },
      ifNoneMatch: '"full"',
    },
    {
      method: "GET",
      path: TAIL,
      query: { per_page: "100", page: "2" },
    },
    {
      method: "GET",
      path: "/repos/beta/tail/pulls/7/reviews",
      query: { per_page: "100", page: "1" },
      credential: "pat",
    },
    {
      method: "GET",
      path: "/repos/beta/tail/pulls/7/reviews",
      query: { per_page: "100", page: "2" },
      credential: "pat",
    },
  ]);
  expect(calls).toEqual([]);
});

test.each([200, 500])(
  "gateway: a second page answered under another login (HTTP %i) refuses the list and ends the proof for the batch, also once the lane's login is restored",
  async (status) => {
    await clientMode();
    answer = async (request) => {
      if (!request.path.endsWith("/reviews")) return edgeDefault(request);
      if (pageOf(request.query) === 1) return ok(reviewRun(1, 100), "octo");
      return {
        ok: true,
        answer: {
          status,
          headers: {},
          body: JSON.stringify(status === 200 ? reviewRun(101, 1) : {}),
          login: "mallory",
        },
      };
    };
    const batch = watchGithubBatch();
    const github = await batch.connect({ owner: "acme", repo: "web" });
    const sibling = await batch.connect({ owner: "acme", repo: "web" });
    const pullRequest = await github.pullRequest(7);
    expect((await failure(github.reviews(pullRequest))).kind).toBe("account");
    expect(github.isCurrent()).toBe(false);
    // The lane answers under the proven login again.
    answer = async (request) => edgeDefault(request);
    await githubRequest(githubConfigForRepo("acme", "web")!, "GET", "/user");
    const before = edge.length;
    expect((await failure(sibling.reviews(pullRequest))).kind).toBe("account");
    expect((await failure(github.pullRequest(7))).kind).toBe("account");
    expect(edge).toHaveLength(before);
    expect(
      edge
        .filter((request) => request.path.endsWith("/reviews"))
        .map((request) => pageOf(request.query)),
    ).toEqual([1, 2]);
  },
);

test("cancellation: an abort as a page's answer arrives refuses it and sends no later page, on both routes", async () => {
  await clientMode();
  const controller = new AbortController();
  answer = async (request) => {
    if (!request.path.endsWith("/reviews")) return edgeDefault(request);
    controller.abort();
    return ok(reviewRun(1, 100), "octo");
  };
  const gateway = await provenPull({ signal: controller.signal });
  expect(
    (await failure(gateway.github.reviews(gateway.pullRequest))).kind,
  ).toBe("aborted");
  expect(gateway.github.isCurrent()).toBe(false);
  expect(edge.filter((r) => r.path.endsWith("/reviews"))).toHaveLength(1);

  handle?.uninstall();
  handle = undefined;
  deliverDespiteAbort = true;
  const local = new AbortController();
  localReviews(() => {
    local.abort();
    return { body: reviewRun(1, 100) };
  });
  const direct = await provenPull({ signal: local.signal });
  expect((await failure(direct.github.reviews(direct.pullRequest))).kind).toBe(
    "aborted",
  );
  expect(reviewPaths()).toHaveLength(1);
});

test("demand and beforeDispatch guard every page: withdrawn before the list, between pages or by a throw, the page and every later one stay unsent and the caller's error arrives unchanged", async () => {
  localReviews((page) => ({ body: reviewRun((page - 1) * 100 + 1, 100) }));
  const gone = new Error("no Watch needs the list");
  const cooling = new Error("cooldown");
  let wanted = true;
  let allowed = true;
  const budgets: unknown[] = [];
  const { github, pullRequest } = await provenPull({
    beforeDispatch: (budget) => {
      budgets.push(budget);
      if (!allowed) throw cooling;
    },
  });
  const demand = () => {
    if (!wanted) throw gone;
  };
  wanted = false;
  await expect(github.reviews(pullRequest, { demand })).rejects.toBe(gone);
  expect(reviewPaths()).toEqual([]);

  // Withdrawn while page 1 is answered: page 2 is never sent.
  wanted = true;
  localReviews((page) => {
    wanted = false;
    return { body: reviewRun((page - 1) * 100 + 1, 100) };
  });
  await expect(github.reviews(pullRequest, { demand })).rejects.toBe(gone);
  expect(reviewPaths()).toEqual([`${REVIEWS}?per_page=100&page=1`]);

  // A cooldown that starts during page 1 leaves page 2 unsent.
  calls = [];
  wanted = true;
  localReviews((page) => {
    allowed = false;
    return { body: reviewRun((page - 1) * 100 + 1, 100) };
  });
  budgets.length = 0;
  await expect(github.reviews(pullRequest, { demand })).rejects.toBe(cooling);
  expect(reviewPaths()).toEqual([`${REVIEWS}?per_page=100&page=1`]);
  expect(budgets).toHaveLength(2);
  expect(github.isCurrent()).toBe(true);
});

test.each(["demand", "disable", "cooldown", "abort"] as const)(
  "gateway: a review page queued behind another call is never sent after %s",
  async (change) => {
    await clientMode({ inFlight: 1 });
    const controller = new AbortController();
    let allowed = true;
    let wanted = true;
    const stop = new Error("cooldown");
    const gone = new Error("unwanted");
    const { github, pullRequest } = await provenPull({
      signal: controller.signal,
      beforeDispatch: () => {
        if (!allowed) throw stop;
      },
    });
    const slot = await holdTheSlot();
    const reading = github
      .reviews(pullRequest, {
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((err: unknown) => err);
    if (change === "demand") wanted = false;
    if (change === "disable") updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      "/repos/acme/hold",
    ]);
    if (change === "demand") expect(result).toBe(gone);
    else if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);

test("gateway: a busy page is retried, guarded again, only while the list is still wanted", async () => {
  await clientMode({ busyRetryMs: [1] });
  let pages = 0;
  let wanted = true;
  let withdraw = true;
  answer = async (request) => {
    if (!request.path.endsWith("/reviews")) return edgeDefault(request);
    pages += 1;
    if (pages === 1) {
      if (withdraw) wanted = false;
      return { ok: false, code: "github_busy" };
    }
    return ok(reviewRun(1, 3), "octo");
  };
  let demands = 0;
  const gone = new Error("unwanted");
  const demand = () => {
    demands += 1;
    if (!wanted) throw gone;
  };
  const { github, pullRequest } = await provenPull();
  await expect(github.reviews(pullRequest, { demand })).rejects.toBe(gone);
  // Before the list, at the first send, at the refused retry.
  expect([pages, demands]).toEqual([1, 3]);

  pages = 0;
  demands = 0;
  wanted = true;
  withdraw = false;
  expect(await github.reviews(pullRequest, { demand })).toHaveLength(3);
  expect([pages, demands]).toEqual([2, 3]);
});

test("one batch shares one identity read across a pull request, its CI-free siblings and their review lists; nothing of a list is shared or kept between calls", async () => {
  let lists = 0;
  localReviews(() => {
    lists += 1;
    return { body: reviewRun(lists, 1) };
  });
  const batch = watchGithubBatch();
  const [a, b] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "acme", repo: "web" }),
  ]);
  const pullRequest = await a.pullRequest(7);
  const first = await a.reviews(pullRequest);
  const second = await b.reviews(pullRequest);
  expect([first[0]!.id, second[0]!.id]).toEqual([1, 2]);
  expect((await b.pullRequest(8)).state).toBe("open");
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    `${REVIEWS}?per_page=100&page=1`,
    `${REVIEWS}?per_page=100&page=1`,
    "/repos/acme/web/pulls/8",
  ]);
});

/* ------------------------- review comments (M1) -------------------------- */

const COMMENTS = "/repos/acme/web/pulls/7/comments";
const COMMENTS_PATH = /^\/repos\/([^/]+\/[^/]+)\/pulls\/7\/comments$/;

/** An inline review comment as GitHub lists it; `parent` makes it a reply. */
function inline(
  id: number,
  parent?: number,
  over: Record<string, unknown> = {},
  repo = "acme/web",
): Record<string, unknown> {
  return {
    id,
    user: { id: 1000 + id, login: SENTINEL },
    body: SENTINEL,
    path: SENTINEL,
    diff_hunk: SENTINEL,
    html_url: SENTINEL,
    pull_request_url: `https://api.github.com/repos/${repo}/pulls/7`,
    created_at: "2026-12-18T20:51:42Z",
    ...(parent !== undefined ? { in_reply_to_id: parent } : {}),
    ...over,
  };
}

/** `count` top-level comments from `from`. */
const inlineRun = (from: number, count: number, repo = "acme/web") =>
  Array.from({ length: count }, (_, index) =>
    inline(from + index, undefined, {}, repo),
  );

/** Local answers: review comments by page, everything else as by default. */
function localComments(
  answerPage: (
    page: number,
    ifNoneMatch: string | null,
  ) => Reply | Promise<Reply>,
): void {
  reply = async (path, _signal, url) =>
    COMMENTS_PATH.test(path)
      ? answerPage(pageOf(url.searchParams), calls.at(-1)!.ifNoneMatch)
      : defaultReply(path);
}

const commentPaths = () => paths().filter((path) => path.includes("/comments"));
const edgeComments = () =>
  edge.filter((request) => request.path.endsWith("/comments"));

/** A gateway answer of `out` under `login`. */
function edgeAnswer(out: Reply, login: string): RemoteGithubResult {
  return {
    ok: true,
    answer: {
      status: out.status ?? 200,
      headers: out.headers ?? {},
      body:
        out.status === 304
          ? ""
          : typeof out.body === "string"
            ? out.body
            : JSON.stringify(out.body),
      login,
    },
  };
}

test("local: a proven pull request's review comments are one page read after it, keeping only ID, parent, creation time and the other-account fact", async () => {
  localComments(() => ({
    body: [
      inline(51),
      inline(90, 51, { user: { id: 42, login: "octo" } }),
      inline(91, 51, { user: null }),
      inline(92, 51),
    ],
  }));
  const { github, pullRequest } = await provenPull();
  const comments = await github.reviewComments(pullRequest);
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    `${COMMENTS}?per_page=100&page=1`,
  ]);
  expect(calls.every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  const at = Date.UTC(2026, 11, 18, 20, 51, 42);
  expect(comments).toEqual([
    { id: 51, createdAt: at, byOther: true },
    { id: 90, inReplyTo: 51, createdAt: at, byOther: false },
    { id: 91, inReplyTo: 51, createdAt: at, byOther: false },
    { id: 92, inReplyTo: 51, createdAt: at, byOther: true },
  ]);
  expect(JSON.stringify(comments)).not.toContain(SENTINEL);
  expect(github.isCurrent()).toBe(true);
});

test("review comments are read only for a lifecycle this batch proved on the same route for the same repository, by its proven number", async () => {
  localComments(() => ({ body: [inline(1)] }));
  const batch = watchGithubBatch();
  const web = await batch.connect({ owner: "acme", repo: "web" });
  const api = await batch.connect({ owner: "acme", repo: "api" });
  const sibling = await batch.connect({ owner: "acme", repo: "web" });
  const proven = await web.pullRequest(7);
  const forged = { number: 7, nodeId: "PR_kwDOAbc123", state: "open" as const };
  const elsewhere = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).pullRequest(7);
  const before = calls.length;
  for (const [handle, pull] of [
    [web, forged],
    [web, { ...proven }],
    [web, elsewhere],
    [api, proven],
    [web, null],
    [web, 7],
  ] as const)
    expect(
      (await failure(handle.reviewComments(pull as typeof proven))).kind,
    ).toBe("invalid");
  expect(calls).toHaveLength(before);

  (proven as { number: number }).number = 8;
  expect((await sibling.reviewComments(proven)).map((c) => c.id)).toEqual([1]);
  expect(commentPaths()).toEqual([`${COMMENTS}?per_page=100&page=1`]);
});

test("review comment answers: statuses map to fixed kinds, a 404 is no empty list, and nothing after a refused page is sent", async () => {
  const now = Date.now();
  const reset = Math.ceil(now / 1000) + 3600;
  const cases: [Reply, WatchGithubErrorKind][] = [
    [{ status: 404, body: { message: SENTINEL } }, "notFound"],
    [{ status: 401, body: { message: SENTINEL } }, "denied"],
    [{ status: 403, body: { message: SENTINEL } }, "denied"],
    [{ status: 500, body: { message: SENTINEL } }, "failed"],
    [{ status: 304 }, "failed"],
    [{ status: 206, body: [inline(1)] }, "evidence"],
    [{ body: `[${SENTINEL}` }, "evidence"],
    [{ body: { message: SENTINEL } }, "evidence"],
    // Wrong pull request, malformed parent, author and time.
    [{ body: [inline(1, undefined, {}, "acme/other")] }, "evidence"],
    [{ body: [inline(2, 2)] }, "evidence"],
    [{ body: [inline(1, undefined, { user: { id: "1" } })] }, "evidence"],
    [{ body: [inline(1, undefined, { created_at: "yesterday" })] }, "evidence"],
    [{ body: [inline(1), inline(1)] }, "evidence"],
    [{ status: 429, headers: { "retry-after": "120" } }, "throttled"],
    [
      {
        status: 403,
        body: { message: SENTINEL },
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        },
      },
      "throttled",
    ],
  ];
  for (const [index, [answerPage, kind]] of cases.entries()) {
    // Its own token: the client's rate map outlives a test.
    updateGithubSettings({
      enabled: true,
      token: `fake-comment-status-${index}`,
    });
    calls = [];
    const fixed = JSON.parse(
      JSON.stringify(answerPage).replaceAll("acme/web", "acme/statuses"),
    ) as Reply;
    localComments((page) =>
      page === 1 ? fixed : { body: inlineRun(1, 1, "acme/statuses") },
    );
    const { github, pullRequest } = await provenPull(
      {},
      { owner: "acme", repo: "statuses" },
    );
    const error = await failure(github.reviewComments(pullRequest));
    expect([index, error.kind]).toEqual([index, kind]);
    expect(commentPaths()).toEqual([
      "/repos/acme/statuses/pulls/7/comments?per_page=100&page=1",
    ]);
    if (fixed.status === 403 && kind === "throttled")
      expect(error.retryAt).toBe(reset * 1000);
    if (fixed.status === 429)
      expect(error.retryAt).toBeGreaterThanOrEqual(now + 120_000);
  }
});

test("a list over 999 review comments fails with its own size text after ten pages, never asking for an eleventh", async () => {
  localComments((page) => ({ body: inlineRun((page - 1) * 100 + 1, 100) }));
  const { github, pullRequest } = await provenPull();
  const error = await failure(github.reviewComments(pullRequest));
  expect(error.kind).toBe("commentLimit");
  expect(error.message).toContain("999");
  expect(error.message).toContain("review comments");
  expect(
    commentPaths().map((path) => pageOf(new URL(path, "x:/").searchParams)),
  ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("local: confirm re-reads the full first page as a same-token revalidation of a valid 200; a page that moved meanwhile refuses the list", async () => {
  const repo = "acme/comment-confirm";
  localComments((page, ifNoneMatch) => {
    if (page === 2) return { body: [inline(101, 1, {}, repo)] };
    return ifNoneMatch === '"c1"'
      ? { status: 304 }
      : { body: inlineRun(1, 100, repo), headers: { etag: '"c1"' } };
  });
  const { github, pullRequest } = await provenPull(
    {},
    { owner: "acme", repo: "comment-confirm" },
  );
  const confirmed = await github.reviewComments(pullRequest, { confirm: true });
  expect(confirmed).toHaveLength(101);
  expect(
    calls
      .filter((call) => call.path.includes("/comments"))
      .map((call) => [
        pageOf(new URL(call.path, "x:/").searchParams),
        call.ifNoneMatch,
      ]),
  ).toEqual([
    [1, null],
    [2, null],
    [1, '"c1"'],
  ]);

  // An original removed before page 2 is read: the first page moved.
  calls = [];
  let reads = 0;
  localComments((page) => {
    if (page === 2) return { body: [inline(102, 2, {}, repo)] };
    reads += 1;
    return {
      body: inlineRun(reads, 100, repo),
      headers: { etag: `"m${reads}"` },
    };
  });
  expect(
    (await failure(github.reviewComments(pullRequest, { confirm: true }))).kind,
  ).toBe("evidence");
  expect(commentPaths()).toHaveLength(3);
  expect(github.isCurrent()).toBe(true);
});

test.each(["local", "gateway"] as const)(
  "%s: a partial review comment page is never revalidated into a whole one",
  async (route) => {
    const repo = `acme/comment-partial-${route}`;
    let partialSent = false;
    const answerPage = (ifNoneMatch: string | null): Reply => {
      if (!partialSent) {
        partialSent = true;
        return {
          status: 206,
          body: [inline(1, undefined, {}, repo)],
          headers: { etag: '"p"' },
        };
      }
      if (ifNoneMatch === '"p"' || ifNoneMatch === '"w"')
        return { status: 304 };
      return {
        body: [inline(1, undefined, {}, repo), inline(2, 1, {}, repo)],
        headers: { etag: '"w"' },
      };
    };
    if (route === "local")
      localComments((_page, ifNoneMatch) => answerPage(ifNoneMatch));
    else {
      await clientMode();
      answer = async (request) =>
        request.path.endsWith("/comments")
          ? edgeAnswer(answerPage(request.ifNoneMatch ?? null), "octo")
          : edgeDefault(request);
    }
    const { github, pullRequest } = await provenPull(
      {},
      { owner: "acme", repo: `comment-partial-${route}` },
    );
    expect((await failure(github.reviewComments(pullRequest))).kind).toBe(
      "evidence",
    );
    expect((await github.reviewComments(pullRequest)).map((c) => c.id)).toEqual(
      [1, 2],
    );
    expect((await github.reviewComments(pullRequest)).map((c) => c.id)).toEqual(
      [1, 2],
    );
    const validators =
      route === "local"
        ? calls
            .filter((call) => call.path.includes("/comments"))
            .map((call) => call.ifNoneMatch)
        : edgeComments().map((request) => request.ifNoneMatch ?? null);
    expect(validators).toEqual([null, null, '"w"']);
  },
);

test("gateway: both lanes read numbered review comment pages with exactly per_page and page, never tagged and never falling back", async () => {
  await clientMode();
  answer = async (request) => {
    if (!request.path.endsWith("/comments")) return edgeDefault(request);
    const login = request.credential === "pat" ? "octo-pat" : "octo";
    const repo = request.path.split("/").slice(2, 4).join("/");
    return pageOf(request.query) === 1
      ? ok(inlineRun(1, 100, repo), login)
      : ok([inline(101, 1, {}, repo)], login);
  };
  const batch = watchGithubBatch();
  const covered = await batch.connect({ owner: "acme", repo: "web" });
  const uncovered = await batch.connect({ owner: "beta", repo: "web" });
  expect([covered.binding.route, uncovered.binding.route]).toEqual([
    "gateway-app",
    "gateway-pat",
  ]);
  const coveredPull = await covered.pullRequest(7);
  const uncoveredPull = await uncovered.pullRequest(7);
  const mine = await uncovered.reviewComments(uncoveredPull);
  expect(await covered.reviewComments(coveredPull)).toHaveLength(101);
  expect(mine).toHaveLength(101);
  expect(edgeComments()).toEqual(
    [
      ...["acme", "beta"].flatMap((owner) =>
        [1, 2].map((page) => ({
          method: "GET",
          path: `/repos/${owner}/web/pulls/7/comments`,
          query: { per_page: "100", page: String(page) },
          ...(owner === "beta" ? { credential: "pat" } : {}),
        })),
      ),
    ].sort((a, b) =>
      a.path === b.path ? 0 : a.path.startsWith("/repos/beta") ? -1 : 1,
    ),
  );
  for (const request of edgeComments()) {
    expect(request).not.toHaveProperty("tool");
    expect(
      matchGithubApi(decodeGithubApiRequest(encodeClientMessage(request)))?.id,
    ).toBe("pulls.reviewComments");
  }
  expect(calls).toEqual([]);
});

test.each(["app", "pat"] as const)(
  "gateway (%s lane): an edge older than the review comment route refuses it as unsupported, never an empty list or a local read; its review list still works",
  async (lane) => {
    updateGithubSettings({ enabled: true, token: TOKEN });
    await clientMode();
    // The edge's allowlist is the frozen pre-Task-1450 table.
    answer = async (request) =>
      matchGithubApiPrePr7(
        decodeGithubApiRequest(encodeClientMessage(request)),
      ) || request.path === "/user"
        ? request.path.endsWith("/reviews")
          ? ok(
              [submitted(1, {}, `${lane === "pat" ? "beta" : "acme"}/web`)],
              lane === "pat" ? "octo-pat" : "octo",
            )
          : edgeDefault(request)
        : { ok: false, code: "github_not_allowed" };
    const { github, pullRequest } = await provenPull(
      {},
      { owner: lane === "pat" ? "beta" : "acme", repo: "web" },
    );
    const error = await failure(github.reviewComments(pullRequest));
    expect(error.kind).toBe("unsupported");
    expect(error.message).toContain("Update the gateway");
    expect(edgeComments()).toHaveLength(1);
    expect(github.isCurrent()).toBe(true);
    expect((await github.reviews(pullRequest)).map((r) => r.id)).toEqual([1]);
    expect(calls).toEqual([]);
  },
);

test.each([200, 500])(
  "gateway: a second review comment page answered under another login (HTTP %i) refuses the list and ends the proof for the batch, also once the lane's login is restored",
  async (status) => {
    await clientMode();
    answer = async (request) => {
      if (!request.path.endsWith("/comments")) return edgeDefault(request);
      if (pageOf(request.query) === 1) return ok(inlineRun(1, 100), "octo");
      return edgeAnswer(
        { status, body: status === 200 ? [inline(101, 1)] : {} },
        "mallory",
      );
    };
    const batch = watchGithubBatch();
    const github = await batch.connect({ owner: "acme", repo: "web" });
    const sibling = await batch.connect({ owner: "acme", repo: "web" });
    const pullRequest = await github.pullRequest(7);
    expect((await failure(github.reviewComments(pullRequest))).kind).toBe(
      "account",
    );
    expect(github.isCurrent()).toBe(false);
    answer = async (request) => edgeDefault(request);
    await githubRequest(githubConfigForRepo("acme", "web")!, "GET", "/user");
    const before = edge.length;
    expect((await failure(sibling.reviewComments(pullRequest))).kind).toBe(
      "account",
    );
    expect((await failure(github.reviews(pullRequest))).kind).toBe("account");
    expect(edge).toHaveLength(before);
    expect(edgeComments().map((request) => pageOf(request.query))).toEqual([
      1, 2,
    ]);
  },
);

test("local: a token replaced while a review comment page is answered refuses it and sends no later page; restoring the token does not revive the handle, a new batch proves again", async () => {
  const gate = deferred();
  localComments(async (page) => {
    if (page === 1) await gate.promise;
    return { body: inlineRun((page - 1) * 100 + 1, 100) };
  });
  const { github, pullRequest } = await provenPull();
  const reading = github.reviewComments(pullRequest);
  await vi.waitFor(() => expect(commentPaths()).toHaveLength(1));
  updateGithubSettings({ token: OTHER_TOKEN });
  gate.resolve();
  expect((await failure(reading)).kind).toBe("changed");
  updateGithubSettings({ token: TOKEN });
  expect(github.isCurrent()).toBe(false);
  expect((await failure(github.reviewComments(pullRequest))).kind).toBe(
    "changed",
  );
  expect(commentPaths()).toHaveLength(1);

  localComments(() => ({ body: [inline(1)] }));
  const fresh = await provenPull({}, { owner: "acme", repo: "web" });
  expect(await fresh.github.reviewComments(fresh.pullRequest)).toHaveLength(1);
  expect(commentPaths()).toHaveLength(2);
});

test("cancellation: an abort as a review comment page's answer arrives refuses it and sends no later page, on both routes", async () => {
  await clientMode();
  const controller = new AbortController();
  answer = async (request) => {
    if (!request.path.endsWith("/comments")) return edgeDefault(request);
    controller.abort();
    return ok(inlineRun(1, 100), "octo");
  };
  const gateway = await provenPull({ signal: controller.signal });
  expect(
    (await failure(gateway.github.reviewComments(gateway.pullRequest))).kind,
  ).toBe("aborted");
  expect(gateway.github.isCurrent()).toBe(false);
  expect(edgeComments()).toHaveLength(1);

  handle?.uninstall();
  handle = undefined;
  deliverDespiteAbort = true;
  const local = new AbortController();
  localComments(() => {
    local.abort();
    return { body: inlineRun(1, 100) };
  });
  const direct = await provenPull({ signal: local.signal });
  expect(
    (await failure(direct.github.reviewComments(direct.pullRequest))).kind,
  ).toBe("aborted");
  expect(commentPaths()).toHaveLength(1);
});

test("demand and beforeDispatch guard every review comment page: withdrawn before the list or between pages, or a cooldown, leaves the page and every later one unsent", async () => {
  localComments((page) => ({ body: inlineRun((page - 1) * 100 + 1, 100) }));
  const gone = new Error("no Watch needs the list");
  const cooling = new Error("cooldown");
  let wanted = true;
  let allowed = true;
  const budgets: unknown[] = [];
  const { github, pullRequest } = await provenPull({
    beforeDispatch: (budget) => {
      budgets.push(budget);
      if (!allowed) throw cooling;
    },
  });
  const demand = () => {
    if (!wanted) throw gone;
  };
  wanted = false;
  await expect(github.reviewComments(pullRequest, { demand })).rejects.toBe(
    gone,
  );
  expect(commentPaths()).toEqual([]);

  wanted = true;
  localComments((page) => {
    wanted = false;
    return { body: inlineRun((page - 1) * 100 + 1, 100) };
  });
  await expect(github.reviewComments(pullRequest, { demand })).rejects.toBe(
    gone,
  );
  expect(commentPaths()).toEqual([`${COMMENTS}?per_page=100&page=1`]);

  calls = [];
  wanted = true;
  localComments((page) => {
    allowed = false;
    return { body: inlineRun((page - 1) * 100 + 1, 100) };
  });
  budgets.length = 0;
  await expect(github.reviewComments(pullRequest, { demand })).rejects.toBe(
    cooling,
  );
  expect(commentPaths()).toEqual([`${COMMENTS}?per_page=100&page=1`]);
  expect(budgets).toHaveLength(2);
  expect(github.isCurrent()).toBe(true);
});

test.each(["demand", "disable", "cooldown", "abort", "login"] as const)(
  "gateway: a review comment page queued behind another call is never sent after %s",
  async (change) => {
    await clientMode({ inFlight: 1 });
    const controller = new AbortController();
    let allowed = true;
    let wanted = true;
    const stop = new Error("cooldown");
    const gone = new Error("unwanted");
    const { github, pullRequest } = await provenPull({
      signal: controller.signal,
      beforeDispatch: () => {
        if (!allowed) throw stop;
      },
    });
    const slot = await holdTheSlot(change === "login" ? "mallory" : "octo");
    const reading = github
      .reviewComments(pullRequest, {
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((err: unknown) => err);
    if (change === "demand") wanted = false;
    if (change === "disable") updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      "/repos/acme/hold",
    ]);
    if (change === "demand") expect(result).toBe(gone);
    else if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);

test("gateway: a busy review comment page is retried, guarded again, only while the list is still wanted", async () => {
  await clientMode({ busyRetryMs: [1] });
  let pages = 0;
  let wanted = true;
  let withdraw = true;
  answer = async (request) => {
    if (!request.path.endsWith("/comments")) return edgeDefault(request);
    pages += 1;
    if (pages === 1) {
      if (withdraw) wanted = false;
      return { ok: false, code: "github_busy" };
    }
    return ok(inlineRun(1, 3), "octo");
  };
  let demands = 0;
  const gone = new Error("unwanted");
  const demand = () => {
    demands += 1;
    if (!wanted) throw gone;
  };
  const { github, pullRequest } = await provenPull();
  await expect(github.reviewComments(pullRequest, { demand })).rejects.toBe(
    gone,
  );
  // Before the list, at the first send, at the refused retry.
  expect([pages, demands]).toEqual([1, 3]);

  pages = 0;
  demands = 0;
  wanted = true;
  withdraw = false;
  expect(await github.reviewComments(pullRequest, { demand })).toHaveLength(3);
  expect([pages, demands]).toEqual([2, 3]);
});

/* ----------------------- review discussion resolution ---------------------- */

const ROOT = 51;
const THREAD_ID = "PRRT_kwDOThread51";

/**
 * One lookup page of `total` threads, 100 per page: thread `n` has first
 * comment `n`, and the thread of {@link ROOT} is {@link THREAD_ID}.
 */
function threadsData(
  total: number,
  after: unknown,
  over: { repo?: string; number?: number; id?: string } = {},
): Record<string, unknown> {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const count = Math.max(0, Math.min(100, total - from));
  const more = from + count < total;
  return {
    data: {
      repository: {
        nameWithOwner: over.repo ?? "acme/web",
        pullRequest: {
          id: over.id ?? "PR_kwDOAbc123",
          number: over.number ?? 7,
          reviewThreads: {
            totalCount: total,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? `c${index + 1}` : null,
            },
            nodes: Array.from({ length: count }, (_, i) => {
              const n = from + i + 1;
              return {
                id: n === ROOT ? THREAD_ID : `PRRT_${n}`,
                comments: {
                  nodes: [{ fullDatabaseId: String(n), replyTo: null }],
                },
              };
            }),
          },
        },
      },
    },
  };
}

const threadState = (
  isResolved: unknown,
  over: Record<string, unknown> = {},
  repo = "acme/web",
) => ({
  data: {
    node: {
      __typename: "PullRequestReviewThread",
      id: THREAD_ID,
      isResolved,
      pullRequest: { number: 7, repository: { nameWithOwner: repo } },
      ...over,
    },
  },
});

type GraphqlBody = { query: string; variables: Record<string, unknown> };

/**
 * Local GitHub whose pull request 7 has `total` review threads, answering
 * the lookup with {@link threadsData} (or `lookupReply`) and the state read
 * with `stateReply`.
 */
function localThreads(
  total = 60,
  stateReply: () => Reply = () => ({ body: threadState(false) }),
  lookupReply?: (variables: Record<string, unknown>) => Reply,
): void {
  reply = async (path, _signal, _url, body) => {
    if (path !== "/graphql") return defaultReply(path);
    const { query, variables } = body as GraphqlBody;
    if (query === REVIEW_THREAD_ORIGINALS)
      return lookupReply
        ? lookupReply(variables)
        : { body: threadsData(total, variables.after) };
    if (query === REVIEW_THREAD_OF) return stateReply();
    return { status: 400, body: { message: SENTINEL } };
  };
}

const graphqlCalls = () => calls.filter((call) => call.path === "/graphql");

/** The id the edge's allowlist gives a GraphQL body a client sends. */
const edgeId = (body: unknown) =>
  matchGithubApi(
    decodeGithubApiRequest(
      encodeClientMessage({
        method: "POST",
        path: "/graphql",
        query: {},
        body,
      }),
    ),
  )?.id;

test("local: an original maps to its thread only after every page is read, then only that thread's state is read; exact documents and variables, POST, no redirect followed, nothing else sent", async () => {
  localThreads(101);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  expect(await github.reviewThreadOf(pull, ROOT)).toBe(THREAD_ID);
  expect(await github.reviewThreadResolved(pull, THREAD_ID)).toBe(false);
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    "/graphql",
    "/graphql",
    "/graphql",
  ]);
  const sent = graphqlCalls();
  const lookup = (after: string | null) => ({
    query: REVIEW_THREAD_ORIGINALS,
    variables: { owner: "acme", name: "web", number: 7, after },
  });
  expect(sent.map((call) => call.body)).toEqual([
    lookup(null),
    lookup("c1"),
    { query: REVIEW_THREAD_OF, variables: { id: THREAD_ID } },
  ]);
  expect(sent.map((call) => edgeId(call.body))).toEqual([
    "graphql.query",
    "graphql.query",
    "graphql.reviewThread",
  ]);
  for (const call of sent)
    expect([call.method, call.redirect, call.auth]).toEqual([
      "POST",
      "manual",
      `Bearer ${TOKEN}`,
    ]);
  // Resolved and unresolved, read anew each time; nothing kept.
  localThreads(101, () => ({ body: threadState(true) }));
  expect(await github.reviewThreadResolved(pull, THREAD_ID)).toBe(true);
  expect(graphqlCalls()).toHaveLength(4);
  expect(github.isCurrent()).toBe(true);
});

test("discussion reads take only a lifecycle this batch proved for this repository with a GraphQL Int number, by its proven number and node ID, and valid arguments; everything else is invalid before any send", async () => {
  localThreads();
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  const pull = await github.pullRequest(7);
  const foreign = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).pullRequest(7);
  const huge = await github.pullRequest(2_147_483_648);
  const before = calls.length;
  const refused = [
    github.reviewThreadOf({ ...pull }, ROOT),
    github.reviewThreadResolved({ ...pull }, THREAD_ID),
    github.reviewThreadOf(foreign, ROOT),
    github.reviewThreadResolved(foreign, THREAD_ID),
    sibling.reviewThreadOf(pull, ROOT),
    sibling.reviewThreadResolved(pull, THREAD_ID),
    github.reviewThreadOf(huge, ROOT),
    github.reviewThreadResolved(huge, THREAD_ID),
    ...[0, -1, 1.5, Number.NaN, 2 ** 53, "51"].map((root) =>
      github.reviewThreadOf(pull, root as number),
    ),
    ...["", "PRRT 1", "x".repeat(257), `${THREAD_ID}\n`, 51].map((id) =>
      github.reviewThreadResolved(pull, id as string),
    ),
  ];
  for (const promise of refused)
    expect((await failure(promise)).kind).toBe("invalid");
  expect(calls).toHaveLength(before);

  // A caller's later edit of the proven object changes nothing it sends.
  Object.assign(pull, { number: 8, nodeId: "PR_other" });
  expect(await github.reviewThreadOf(pull, ROOT)).toBe(THREAD_ID);
  expect(await github.reviewThreadResolved(pull, THREAD_ID)).toBe(false);
  expect(
    graphqlCalls().map((call) => (call.body as GraphqlBody).variables),
  ).toEqual([
    { owner: "acme", name: "web", number: 7, after: null },
    { id: THREAD_ID },
  ]);
});

test("lookup answers: over 1,000 threads, a missing original, contradictory pages and malformed answers each refuse with a fixed kind, sending no later page", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  const cases: [
    string,
    number,
    (v: Record<string, unknown>) => Reply,
    number,
  ][] = [
    ["threadLimit", ROOT, (v) => ({ body: threadsData(1_001, v.after) }), 1],
    ["threadOriginal", ROOT, (v) => ({ body: threadsData(50, v.after) }), 1],
    ["threadOriginal", 9_999, (v) => ({ body: threadsData(250, v.after) }), 3],
    [
      "threadListEvidence",
      ROOT,
      (v) => ({
        body: threadsData(
          101,
          v.after,
          v.after === null ? {} : { id: "PR_other" },
        ),
      }),
      2,
    ],
    [
      "threadListEvidence",
      ROOT,
      () => ({ body: { errors: [{ message: SENTINEL }] } }),
      1,
    ],
    ["threadListEvidence", ROOT, () => ({ body: `{${SENTINEL}` }), 1],
  ];
  for (const [kind, root, lookupReply, reads] of cases) {
    localThreads(0, undefined, lookupReply);
    const before = graphqlCalls().length;
    expect([
      kind,
      (await failure(github.reviewThreadOf(pull, root))).kind,
    ]).toEqual([kind, kind]);
    expect([kind, graphqlCalls().length - before]).toEqual([kind, reads]);
  }
  expect(github.isCurrent()).toBe(true);
});

test("state answers: only a literal boolean of exactly that thread counts; a missing thread is unavailable, anything else is never false; statuses and GitHub's text stay out", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  const cases: [Reply, WatchGithubErrorKind][] = [
    [{ body: threadState(null) }, "threadStateEvidence"],
    [{ body: threadState("false") }, "threadStateEvidence"],
    [
      { body: threadState(true, { id: "prrt_kwdothread51" }) },
      "threadStateEvidence",
    ],
    [
      { body: threadState(true, { __typename: "PullRequest" }) },
      "threadStateEvidence",
    ],
    [{ body: threadState(true, {}, "acme/api") }, "threadStateEvidence"],
    [{ body: { data: { node: null } } }, "threadUnavailable"],
    [{ body: `{${SENTINEL}` }, "threadStateEvidence"],
    [
      { body: { ...threadState(true), errors: [{ message: SENTINEL }] } },
      "threadStateEvidence",
    ],
    [{ body: { errors: SENTINEL } }, "threadStateEvidence"],
    [{ status: 202, body: threadState(true) }, "threadStateEvidence"],
    [{ status: 304 }, "failed"],
    [
      { status: 301, headers: { location: "https://api.github.com/graphql2" } },
      "failed",
    ],
    [{ status: 502, body: { message: SENTINEL } }, "failed"],
    [{ status: 401, body: { message: SENTINEL } }, "denied"],
  ];
  for (const [answer, kind] of cases) {
    localThreads(60, () => answer);
    const before = graphqlCalls().length;
    const error = await failure(github.reviewThreadResolved(pull, THREAD_ID));
    expect([answer.status, error.kind]).toEqual([answer.status, kind]);
    // One send each: no retry, no redirect followed, no other read.
    expect(graphqlCalls().length - before).toBe(1);
  }
  expect(paths().filter((path) => path !== "/graphql")).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
  ]);
  expect(github.isCurrent()).toBe(true);
});

test("GraphQL throttles, HTTP 200 ones included, take the answer's own Retry-After or the exhausted GraphQL reset, never the REST one; a later read after the shared cooldown counts", async () => {
  updateGithubSettings({ enabled: true, token: "fake-watch-token-throttle" });
  const now = Date.now();
  const restReset = Math.floor(now / 1_000) + 7_200;
  const graphqlReset = Math.floor(now / 1_000) + 600;
  const exhausted = (resource: string, reset: number) => ({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(reset),
    "x-ratelimit-resource": resource,
  });
  // The REST budget is exhausted with a later reset than GraphQL's.
  reply = async (path, signal, url, body) =>
    path === "/repos/acme/web/pulls/7"
      ? { body: pull(), headers: exhausted("core", restReset) }
      : stateReply(path, signal, url, body);
  let stateReply: typeof reply = async (path) => defaultReply(path);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect(githubRateLimit(githubConfigForRepo("acme", "web")!)?.resetAt).toBe(
    restReset * 1_000,
  );
  const read = async (answer: Reply) => {
    stateReply = async () => answer;
    return failure(github.reviewThreadResolved(proven, THREAD_ID));
  };

  const limited = { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] };
  const hinted = await read({
    body: limited,
    headers: { "retry-after": "120" },
  });
  expect(hinted.kind).toBe("throttled");
  expect(hinted.retryAt! - now).toBeGreaterThanOrEqual(120_000);
  expect(hinted.retryAt! - Date.now()).toBeLessThanOrEqual(120_000);

  const generic = { errors: [{ message: SENTINEL }] };
  for (const answer of [
    { body: limited, headers: exhausted("graphql", graphqlReset) },
    { body: generic, headers: exhausted("graphql", graphqlReset) },
    {
      status: 403,
      body: { message: SENTINEL },
      headers: exhausted("graphql", graphqlReset),
    },
  ]) {
    const error = await read(answer);
    expect([error.kind, error.retryAt]).toEqual([
      "throttled",
      graphqlReset * 1_000,
    ]);
  }
  expect(githubGraphqlRateLimit(githubConfigForRepo("acme", "web")!)).toEqual({
    remaining: 0,
    resetAt: graphqlReset * 1_000,
  });

  // While the GraphQL window stays exhausted, a 429 still waits for it.
  const during = await read({ status: 429, body: { message: SENTINEL } });
  expect([during.kind, during.retryAt]).toEqual([
    "throttled",
    graphqlReset * 1_000,
  ]);

  // A 429 on a principal with no exhausted window names no deadline: the
  // shared cooldown falls back to 15 minutes, holds every automatic read
  // unsent, and a read after it counts.
  updateGithubSettings({ enabled: true, token: "fake-watch-token-bare" });
  reply = async (path) =>
    path === "/graphql"
      ? { status: 429, body: { message: SENTINEL } }
      : defaultReply(path);
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const bare = await failure(
    fresh.reviewThreadResolved(await fresh.pullRequest(7), THREAD_ID),
  );
  expect([bare.kind, bare.retryAt]).toEqual(["throttled", undefined]);
  const t0 = Date.now();
  expect(noteGithubWatchThrottle(bare, t0)).toBe(t0 + 15 * 60_000);
  let clock = t0;
  const guarded = await watchGithubBatch({
    beforeDispatch: githubWatchDispatchGuard(() => clock),
  })
    .connect({ owner: "acme", repo: "web" })
    .catch((err: unknown) => err);
  expect(guarded).toBeInstanceOf(GithubWatchHold);
  clock = t0 + 15 * 60_000;
  updateGithubSettings({ enabled: true, token: "fake-watch-token-later" });
  stateReply = async () => ({ body: threadState(true) });
  const later = await watchGithubBatch({
    beforeDispatch: githubWatchDispatchGuard(() => clock),
  }).connect({ owner: "acme", repo: "web" });
  reply = async (path, signal, url, body) =>
    path === "/graphql"
      ? stateReply(path, signal, url, body)
      : defaultReply(path);
  expect(
    await later.reviewThreadResolved(await later.pullRequest(7), THREAD_ID),
  ).toBe(true);
});

test.each([
  ["graphql", 499, true],
  ["graphql", 500, false],
  ["core", 499, true],
  ["core", 500, false],
] as const)(
  "reserves: a %s budget of %i holds only that budget's reads until its reset (%s); the other budget's reads still leave",
  async (resource, remaining, held) => {
    updateGithubSettings({
      enabled: true,
      token: `fake-watch-token-${resource}-${remaining}`,
    });
    const reset = Math.floor(Date.now() / 1_000) + 600;
    const headers = {
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-reset": String(reset),
      "x-ratelimit-resource": resource,
    };
    // Only the read of the budget under test reports it.
    const reports =
      resource === "graphql" ? "/graphql" : "/repos/acme/web/pulls/7";
    reply = async (path) => {
      const answer =
        path === "/graphql" ? { body: threadState(false) } : defaultReply(path);
      return path === reports ? { ...answer, headers } : answer;
    };
    const budgets: [unknown, string][] = [];
    const guard = githubWatchDispatchGuard(Date.now);
    const github = await watchGithubBatch({
      beforeDispatch: (budget, kind) => {
        budgets.push([budget, kind]);
        guard(budget, kind);
      },
    }).connect({ owner: "acme", repo: "web" });
    // Unknown budgets hold nothing: the first read of each leaves.
    const proven = await github.pullRequest(7);
    expect(await github.reviewThreadResolved(proven, THREAD_ID)).toBe(false);
    const sent = calls.length;
    const heldRead =
      resource === "graphql"
        ? github.reviewThreadResolved(proven, THREAD_ID)
        : github.pullRequest(7);
    if (held) {
      const error = await heldRead.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(GithubWatchHold);
      expect((error as GithubWatchHold).until).toBe(reset * 1_000);
      expect(calls).toHaveLength(sent);
    } else {
      await heldRead;
      expect(calls).toHaveLength(sent + 1);
    }
    // The other budget's read is never held by this one.
    await (resource === "graphql"
      ? github.pullRequest(7)
      : github.reviewThreadResolved(proven, THREAD_ID));
    expect(budgets.at(-1)![1]).toBe(
      resource === "graphql" ? "core" : "graphql",
    );
    expect(github.isCurrent()).toBe(true);
  },
);

test("demand and beforeDispatch guard every lookup page: withdrawn before the lookup or between pages, the page and every later one stay unsent and the caller's error arrives unchanged", async () => {
  localThreads(250);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  const gone = new Error("gone");
  for (const allowedPages of [0, 1, 2]) {
    const before = graphqlCalls().length;
    // demand runs once before the lookup and once per actual send.
    const result = await github
      .reviewThreadOf(proven, ROOT, {
        demand: () => {
          if (graphqlCalls().length - before >= allowedPages) throw gone;
        },
      })
      .catch((err: unknown) => err);
    expect([allowedPages, result]).toEqual([allowedPages, gone]);
    expect(graphqlCalls().length - before).toBe(allowedPages);
  }
  expect(graphqlCalls()).toHaveLength(0 + 1 + 2);
});

test("cancellation and the read's own deadline: an abort as a page's answer arrives refuses it and sends no later page; each read is bounded to 15 seconds", async () => {
  deliverDespiteAbort = true;
  const controller = new AbortController();
  localThreads(250);
  const inner = reply;
  reply = async (path, signal, url, body) => {
    if (path === "/graphql") controller.abort();
    return inner(path, signal, url, body);
  };
  const github = await watchGithubBatch({ signal: controller.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect((await failure(github.reviewThreadOf(proven, ROOT))).kind).toBe(
    "aborted",
  );
  expect(graphqlCalls()).toHaveLength(1);
  expect(github.isCurrent()).toBe(false);

  // The deadline: a timer of 15 s per read, which fails it when it fires.
  deliverDespiteAbort = false;
  const timers: { ms: number; controller: AbortController }[] = [];
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms: number) => {
      const timer = new AbortController();
      timers.push({ ms, controller: timer });
      return timer.signal;
    });
  try {
    reply = async (path, signal) => {
      if (path !== "/graphql") return defaultReply(path);
      return new Promise<Reply>((_resolve, reject) => {
        // As fetch does once its signal fires.
        signal?.addEventListener(
          "abort",
          () => reject(new Error("The operation timed out.")),
          { once: true },
        );
        timers
          .at(-1)!
          .controller.abort(new DOMException("timed out", "TimeoutError"));
      });
    };
    const fresh = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    const pull7 = await fresh.pullRequest(7);
    expect(
      (await failure(fresh.reviewThreadResolved(pull7, THREAD_ID))).kind,
    ).toBe("failed");
    expect((await failure(fresh.reviewThreadOf(pull7, ROOT))).kind).toBe(
      "failed",
    );
    expect(timers.map((timer) => timer.ms)).toEqual([
      15_000, 15_000, 15_000, 15_000,
    ]);
  } finally {
    timeout.mockRestore();
  }
});

/** The fake edge answering both discussion reads for `repo` on `login`. */
function edgeThreads(
  request: GithubGatewayRequest,
  repo: string,
  headers: Record<string, string> = {},
): RemoteGithubResult {
  if (request.path !== "/graphql") return edgeDefault(request);
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  const { query, variables } = request.body as GraphqlBody;
  const body =
    query === REVIEW_THREAD_ORIGINALS
      ? threadsData(101, variables.after, { repo })
      : threadState(true, {}, repo);
  return ok(body, login, headers);
}

test.each(["app", "pat"] as const)(
  "gateway (%s lane): the lookup and the state read go through the edge's allowlist as the exact documents, never tagged and never falling back; the lane's GraphQL budget is its own",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const reset = String(Math.floor(Date.now() / 1_000) + 600);
    answer = async (request) =>
      edgeThreads(request, `${owner}/web`, {
        "x-ratelimit-remaining": lane === "pat" ? "4321" : "4999",
        "x-ratelimit-reset": reset,
        "x-ratelimit-resource": "graphql",
      });
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    expect(await github.reviewThreadOf(proven, ROOT)).toBe(THREAD_ID);
    expect(await github.reviewThreadResolved(proven, THREAD_ID)).toBe(true);
    const sent = edge.filter((request) => request.path === "/graphql");
    expect(sent).toHaveLength(3);
    for (const request of sent) {
      expect(request.method).toBe("POST");
      expect(request.query).toEqual({});
      expect(request).not.toHaveProperty("tool");
      expect(request).not.toHaveProperty("ifNoneMatch");
      expect(request.credential).toBe(lane === "pat" ? "pat" : undefined);
    }
    expect(sent.map((request) => edgeId(request.body))).toEqual([
      "graphql.query",
      "graphql.query",
      "graphql.reviewThread",
    ]);
    expect(
      githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)?.remaining,
    ).toBe(lane === "pat" ? 4321 : 4999);
    expect(calls).toEqual([]);
  },
);

test("gateway: a discussion answer under another login refuses the read even when it failed, ending the batch's currency; an edge refusing the read is unsupported, never a local read", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/graphql"
      ? {
          ok: true,
          answer: {
            status: 502,
            headers: {},
            body: SENTINEL,
            login: "mallory",
          },
        }
      : edgeDefault(request);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect(
    (await failure(github.reviewThreadResolved(proven, THREAD_ID))).kind,
  ).toBe("account");
  expect(github.isCurrent()).toBe(false);
  const sent = edge.length;
  expect((await failure(github.reviewThreadOf(proven, ROOT))).kind).toBe(
    "account",
  );
  expect(edge).toHaveLength(sent);

  answer = async (request) =>
    request.path === "/graphql"
      ? { ok: false, code: "github_not_allowed" }
      : edgeDefault(request);
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull7 = await fresh.pullRequest(7);
  expect((await failure(fresh.reviewThreadOf(pull7, ROOT))).kind).toBe(
    "unsupported",
  );
  expect(
    (await failure(fresh.reviewThreadResolved(pull7, THREAD_ID))).kind,
  ).toBe("unsupported");
  expect(calls).toEqual([]);
});

test("gateway: a busy discussion read is retried, guarded again, only while the route is current", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let disable = true;
  answer = async (request) => {
    if (request.path !== "/graphql") return edgeDefault(request);
    reads += 1;
    if (reads === 1) {
      if (disable) updateGithubSettings({ enabled: false });
      return { ok: false, code: "github_busy" };
    }
    return edgeThreads(request, "acme/web");
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  const github = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect(
    (await failure(github.reviewThreadResolved(proven, THREAD_ID))).kind,
  ).toBe("changed");
  expect([reads, guards]).toEqual([1, 1]);

  updateGithubSettings({ enabled: true });
  reads = 0;
  guards = 0;
  disable = false;
  const again = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  expect(
    await again.reviewThreadResolved(await again.pullRequest(7), THREAD_ID),
  ).toBe(true);
  expect([reads, guards]).toEqual([2, 2]);
});

/** A route for {@link discussionRoute}: local PAT, or a gateway lane. */
type DiscussionRoute = "local" | "app" | "pat";

/**
 * A GraphQL read every route case runs: the thread lookup and state, a
 * comment Watch's general comment list and username read, and an issue's
 * state.
 */
type DiscussionRead = "lookup" | "state" | "comments" | "user" | "issue";

type ConnectedGithub = Awaited<ReturnType<WatchGithubBatch["connect"]>>;

/** The success body of the read `query` names: 60 threads or comments. */
function discussionBody(
  query: string,
  variables: Record<string, unknown>,
  repo: string,
): Record<string, unknown> {
  if (query === REVIEW_THREAD_ORIGINALS)
    return threadsData(60, variables.after, { repo });
  if (query === PULL_REQUEST_COMMENTS)
    return commentsData(60, variables.after, { repo });
  if (query === WATCH_USER) return namedUser();
  if (query === GITHUB_ISSUE_STATE) return issueState(variables, repo);
  return threadState(false, {}, repo);
}

/** The success body of `read`'s first answer, for a partial-data case. */
const discussionFirstBody = (read: DiscussionRead, repo: string) =>
  discussionBody(
    read === "lookup"
      ? REVIEW_THREAD_ORIGINALS
      : read === "comments"
        ? PULL_REQUEST_COMMENTS
        : read === "user"
          ? WATCH_USER
          : read === "issue"
            ? GITHUB_ISSUE_STATE
            : REVIEW_THREAD_OF,
    { after: null, number: ISSUE },
    repo,
  );

/** `read` of `proven`, as a Watch would ask for it. */
function discussionRead(
  github: ConnectedGithub,
  proven: GithubPullRequestLifecycle,
  read: DiscussionRead,
): Promise<unknown> {
  switch (read) {
    case "lookup":
      return github.reviewThreadOf(proven, ROOT);
    case "state":
      return github.reviewThreadResolved(proven, THREAD_ID);
    case "comments":
      return github.pullRequestComments(proven);
    case "user":
      return github.userAccountId(proven, NAMED);
    case "issue":
      return github.issue(ISSUE, ISSUE_ID);
  }
}

/** What {@link discussionRead} answers with {@link discussionBody}. */
const discussionSuccess = (read: DiscussionRead): unknown =>
  read === "lookup"
    ? THREAD_ID
    : read === "state"
      ? false
      : read === "comments"
        ? commentsOf(60)
        : read === "issue"
          ? { number: ISSUE, nodeId: ISSUE_ID, state: "open" }
          : NAMED_ID;

/** The kind a GraphQL answer that proves nothing fails `read` with. */
const discussionEvidence = (read: DiscussionRead): WatchGithubErrorKind =>
  read === "lookup"
    ? "threadListEvidence"
    : read === "state"
      ? "threadStateEvidence"
      : read === "comments"
        ? "prCommentEvidence"
        : read === "issue"
          ? "issueEvidence"
          : "userEvidence";

/**
 * Sets `route` up under a principal of its own (`tag`): every GraphQL
 * answer is `graphql()`, its body, when absent, the success body of the
 * read it answers (60 threads; the state `false`), and every other answer
 * the default one, or `rest()` when it gives one. Returns the repository
 * owner and a count of the GraphQL requests sent.
 */
async function discussionRoute(
  route: DiscussionRoute,
  tag: string,
  graphql: () => Reply,
  rest: (path: string) => Reply | undefined = () => undefined,
): Promise<{ owner: string; sends: () => number }> {
  const owner = route === "pat" ? "beta" : "acme";
  const answerOf = (body: unknown): Reply => {
    const next = graphql();
    if (next.body !== undefined) return next;
    const { query, variables } = body as GraphqlBody;
    return { ...next, body: discussionBody(query, variables, `${owner}/web`) };
  };
  if (route === "local") {
    updateGithubSettings({ enabled: true, token: `fake-watch-token-${tag}` });
    reply = async (path, _signal, _url, body) =>
      path === "/graphql" ? answerOf(body) : (rest(path) ?? defaultReply(path));
    return { owner, sends: () => graphqlCalls().length };
  }
  await clientMode();
  const login = `${route === "pat" ? "octo-pat" : "octo"}-${tag}`;
  const wrap = (next: Reply): RemoteGithubResult => ({
    ok: true,
    answer: {
      status: next.status ?? 200,
      headers: next.headers ?? {},
      body:
        typeof next.body === "string" ? next.body : JSON.stringify(next.body),
      login,
    },
  });
  answer = async (request) =>
    request.path === "/user"
      ? ok(user({ id: route === "pat" ? 77 : 42, login }), login)
      : request.path === "/graphql"
        ? wrap(answerOf(request.body))
        : wrap(rest(request.path) ?? defaultReply(request.path));
  return {
    owner,
    sends: () => edge.filter((request) => request.path === "/graphql").length,
  };
}

const discussionCases = (["local", "app", "pat"] as const).flatMap((route) =>
  (["lookup", "state", "comments", "user", "issue"] as const).map(
    (read) => [route, read] as const,
  ),
);

test.each(discussionCases)(
  "%s %s read: an unusable GraphQL reset is never a window or a deadline; low budgets still read, throttles fall back to 15 minutes, a valid hint still counts, and a later good window replaces the prior one",
  async (route, read) => {
    const tag = `f001-${route}-${read}`;
    let next: Reply = {};
    const { owner } = await discussionRoute(route, tag, () => next);
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    const run = () => discussionRead(github, proven, read);
    const success = discussionSuccess(read);
    const config = githubConfigForRepo(owner, "web")!;
    const nowSeconds = Math.floor(Date.now() / 1_000);
    const good = nowSeconds + 600;
    const later = good + 3_600;
    const rate = (remaining: string, reset: string) => ({
      "x-ratelimit-remaining": remaining,
      "x-ratelimit-reset": reset,
      "x-ratelimit-resource": "graphql",
    });
    const unusable = [
      String(later * 1_000), // milliseconds supplied as seconds
      "99999999999999", // unsafe once in milliseconds
      String(nowSeconds + 25 * 86_400), // beyond the longest timer delay
    ];

    next = { headers: rate("4000", String(good)) };
    expect(await run()).toEqual(success);
    const window = { remaining: 4_000, resetAt: good * 1_000 };
    expect(githubGraphqlRateLimit(config)).toEqual(window);
    const guard = githubWatchDispatchGuard(Date.now);

    for (const reset of unusable) {
      // A successful read with a low budget still reads and holds nothing.
      next = { headers: rate("10", reset) };
      expect(await run()).toEqual(success);
      expect(githubGraphqlRateLimit(config)).toEqual(window);
      expect(() =>
        guard(githubGraphqlRateLimit(config), "graphql"),
      ).not.toThrow();

      // A throttle without a usable deadline takes the shared fallback.
      for (const answer of [
        {
          body: { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
          headers: rate("0", reset),
        },
        {
          body: { errors: [{ message: SENTINEL }] },
          headers: rate("0", reset),
        },
        { status: 403, body: { message: SENTINEL }, headers: rate("0", reset) },
      ]) {
        next = answer;
        const error = await failure(run());
        expect([error.kind, error.retryAt]).toEqual(["throttled", undefined]);
        expect(githubGraphqlRateLimit(config)).toEqual(window);
        const t0 = Date.now();
        expect(noteGithubWatchThrottle(error, t0)).toBe(t0 + 15 * 60_000);
        resetGithubWatchCooldown();
      }
    }

    // A valid local Retry-After still names the deadline (the gateway does
    // not forward it).
    if (route === "local") {
      const t0 = Date.now();
      next = {
        body: { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
        headers: { ...rate("0", unusable[0]!), "retry-after": "120" },
      };
      const hinted = await failure(run());
      expect(hinted.kind).toBe("throttled");
      expect(hinted.retryAt! - t0).toBeGreaterThanOrEqual(120_000);
      expect(hinted.retryAt! - Date.now()).toBeLessThanOrEqual(120_000);
    }

    // A later good window replaces the prior one, and a genuine exhausted
    // window is still the deadline.
    next = { headers: rate("4321", String(later)) };
    expect(await run()).toEqual(success);
    expect(githubGraphqlRateLimit(config)).toEqual({
      remaining: 4_321,
      resetAt: later * 1_000,
    });
    next = {
      body: { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
      headers: rate("0", String(later)),
    };
    const exhausted = await failure(run());
    expect([exhausted.kind, exhausted.retryAt]).toEqual([
      "throttled",
      later * 1_000,
    ]);
    expect(github.isCurrent()).toBe(true);
  },
);

test.each(discussionCases)(
  "%s %s read: an HTTP 403 whose GraphQL errors carry the RATE_LIMITED type is throttled with the shared fallback; any other 403 is denied, never by a token found in GitHub's text, and REST is unchanged",
  async (route, read) => {
    const tag = `f002-${route}-${read}`;
    let next: Reply = {};
    const limited = { type: "RATE_LIMITED", message: "Slow down" };
    const { owner, sends } = await discussionRoute(
      route,
      tag,
      () => next,
      (path) =>
        path === "/repos/acme/web/pulls/8" || path === "/repos/beta/web/pulls/8"
          ? { status: 403, body: { errors: [limited] } }
          : undefined,
    );
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    const run = () => discussionRead(github, proven, read);
    const partial = discussionFirstBody(read, `${owner}/web`);

    const cases: [Reply, "throttled" | "denied"][] = [
      [{ status: 403, body: { errors: [limited] } }, "throttled"],
      [{ status: 403, body: { ...partial, errors: [limited] } }, "throttled"],
      [
        { status: 403, body: { errors: [{ message: SENTINEL }, limited] } },
        "throttled",
      ],
      [{ status: 200, body: { errors: [limited] } }, "throttled"],
      [{ status: 429, body: { message: SENTINEL } }, "throttled"],
      [
        { status: 403, body: { message: "API rate limit exceeded" } },
        "throttled",
      ],
      [{ status: 403, body: { message: SENTINEL } }, "denied"],
      [
        {
          status: 403,
          body: { errors: [{ type: "FORBIDDEN", message: SENTINEL }] },
        },
        "denied",
      ],
      // The type only counts as a GraphQL error's own `type`.
      [{ status: 403, body: `${SENTINEL} RATE_LIMITED` }, "denied"],
      [
        {
          status: 403,
          body: { message: "RATE_LIMITED", type: "RATE_LIMITED" },
        },
        "denied",
      ],
      [{ status: 403, body: { errors: limited } }, "denied"],
      [
        {
          status: 403,
          body: {
            errors: [
              null,
              "RATE_LIMITED",
              { type: ["RATE_LIMITED"] },
              { extensions: { type: "RATE_LIMITED" } },
            ],
          },
        },
        "denied",
      ],
      [{ status: 401, body: { errors: [limited] } }, "denied"],
    ];
    for (const [answer, kind] of cases) {
      next = answer;
      const before = sends();
      const error = await failure(run());
      expect([error.kind, error.retryAt]).toEqual([kind, undefined]);
      expect(sends()).toBe(before + 1);
      const t0 = Date.now();
      expect(noteGithubWatchThrottle(error, t0)).toBe(
        kind === "throttled" ? t0 + 15 * 60_000 : undefined,
      );
      resetGithubWatchCooldown();
    }
    expect(githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)).toBe(
      null,
    );
    // REST: the same body on a 403 lifecycle read stays a denial.
    expect((await failure(github.pullRequest(8))).kind).toBe("denied");
    expect(github.isCurrent()).toBe(true);
  },
);

test.each(discussionCases)(
  "%s %s read: a GraphQL 403 past the 16 KiB diagnostic bound is classified from the whole answer: a RATE_LIMITED error anywhere in its errors throttles, rate-limit prose still does, and anything else stays denied",
  async (route, read) => {
    const tag = `f002-large-${route}-${read}`;
    let next: Reply = {};
    const { owner, sends } = await discussionRoute(route, tag, () => next);
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    const run = () => discussionRead(github, proven, read);
    const long = SENTINEL.repeat(1_500); // about 33 KiB
    const limited = { type: "RATE_LIMITED", message: "Slow down" };
    const other = { type: "FORBIDDEN", message: SENTINEL };
    const partial = discussionFirstBody(read, `${owner}/web`);
    const many = Array.from({ length: 100 }, () => ({
      type: "SERVICE_UNAVAILABLE",
      message: SENTINEL.repeat(10),
    }));

    const cases: [Reply, "throttled" | "denied"][] = [
      // The marker first, a long field after it.
      [
        {
          status: 403,
          body: { errors: [{ ...limited, extensions: { long } }] },
        },
        "throttled",
      ],
      // The marker last, after a long error.
      [
        {
          status: 403,
          body: { errors: [{ ...other, extensions: { long } }, limited] },
        },
        "throttled",
      ],
      // A long field before the errors.
      [{ status: 403, body: { long, errors: [limited] } }, "throttled"],
      // Many mixed errors, the first rate limited.
      [{ status: 403, body: { errors: [limited, ...many] } }, "throttled"],
      [
        {
          status: 403,
          body: { ...partial, long, errors: [other, limited] },
        },
        "throttled",
      ],
      // Rate-limit prose at the start of a long answer is still a throttle.
      [
        {
          status: 403,
          body: { message: "API rate limit exceeded", long },
        },
        "throttled",
      ],
      [{ status: 429, body: { long } }, "throttled"],
      [
        { status: 403, body: { errors: [{ ...other, extensions: { long } }] } },
        "denied",
      ],
      [{ status: 403, body: { message: SENTINEL, long } }, "denied"],
      // The type only counts as an error's own `type`, in whole JSON.
      [
        { status: 403, body: { long, note: "RATE_LIMITED", errors: [other] } },
        "denied",
      ],
      [
        {
          status: 403,
          body: `{"errors":[{"type":"RATE_LIMITED","x":"${long}"}`,
        },
        "denied",
      ],
      [{ status: 401, body: { long, errors: [limited] } }, "denied"],
    ];
    for (const [answer, kind] of cases) {
      next = answer;
      const before = sends();
      const error = await failure(run());
      expect([error.kind, error.retryAt]).toEqual([kind, undefined]);
      expect(sends()).toBe(before + 1);
      const t0 = Date.now();
      expect(noteGithubWatchThrottle(error, t0)).toBe(
        kind === "throttled" ? t0 + 15 * 60_000 : undefined,
      );
      resetGithubWatchCooldown();
    }
    expect(github.isCurrent()).toBe(true);
  },
);

test.each(discussionCases)(
  "%s %s read: only a whole-number zero remaining is exhaustion; a blank or other non-decimal remaining never throttles a 403 denial or an HTTP 200 error answer",
  async (route, read) => {
    const tag = `f003-${route}-${read}`;
    let next: Reply = {};
    const { owner, sends } = await discussionRoute(route, tag, () => next);
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    const run = () => discussionRead(github, proven, read);
    const evidence = discussionEvidence(read);
    const forbidden = { errors: [{ type: "FORBIDDEN", message: SENTINEL }] };
    const generic = { errors: [{ message: SENTINEL }] };
    const limited = { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] };
    const remaining = (value: string) => ({ "x-ratelimit-remaining": value });

    const cases: [Reply, WatchGithubErrorKind][] = [];
    for (const value of ["", "   ", "0x0", "0e3", "-0", "0.0", "+0", "none"])
      cases.push(
        [{ status: 403, body: forbidden, headers: remaining(value) }, "denied"],
        [
          {
            status: 403,
            body: { message: SENTINEL },
            headers: remaining(value),
          },
          "denied",
        ],
        [{ status: 200, body: generic, headers: remaining(value) }, evidence],
        // A genuine typed error still wins.
        [
          { status: 200, body: limited, headers: remaining(value) },
          "throttled",
        ],
        [
          { status: 403, body: limited, headers: remaining(value) },
          "throttled",
        ],
      );
    // A whole-number zero without a usable reset stays a throttle.
    cases.push(
      [{ status: 403, body: forbidden, headers: remaining("0") }, "throttled"],
      [{ status: 200, body: generic, headers: remaining("0") }, "throttled"],
      [{ status: 403, body: forbidden }, "denied"],
      [{ status: 200, body: generic }, evidence],
    );
    // Every outcome first, then one comparison naming each case.
    const outcome = (
      answer: Reply,
      kind: WatchGithubErrorKind,
      cooldown: boolean,
    ) => [answer.status, JSON.stringify(answer.headers), kind, cooldown];
    const expected = cases.map(([answer, kind]) =>
      outcome(answer, kind, kind === "throttled"),
    );
    const actual = [];
    for (const [answer] of cases) {
      next = answer;
      const before = sends();
      const error = await failure(run());
      expect(error.retryAt).toBe(undefined);
      expect(sends()).toBe(before + 1);
      const t0 = Date.now();
      const until = noteGithubWatchThrottle(error, t0);
      expect([undefined, t0 + 15 * 60_000]).toContain(until);
      actual.push(outcome(answer, error.kind, until !== undefined));
      resetGithubWatchCooldown();
    }
    expect(actual).toEqual(expected);
    expect(githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)).toBe(
      null,
    );
    expect(github.isCurrent()).toBe(true);
  },
);

test.each(discussionCases)(
  "%s %s read: an error message naming a rate limit anywhere in a GraphQL errors list throttles a 403 as it does a 200, past the 16 KiB diagnostic bound too; the words outside an error's own message never do",
  async (route, read) => {
    const tag = `f004-${route}-${read}`;
    let next: Reply = {};
    const { owner, sends } = await discussionRoute(route, tag, () => next);
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    const run = () => discussionRead(github, proven, read);
    const evidence = discussionEvidence(read);
    const long = SENTINEL.repeat(1_000); // about 22 KiB
    const prose = { message: "API rate limit exceeded." };
    const other = {
      type: "FORBIDDEN",
      message: SENTINEL,
      extensions: { long },
    };

    const cases: [Reply, WatchGithubErrorKind][] = [
      // The message after a long error, past the diagnostic prefix.
      [{ status: 403, body: { errors: [other, prose] } }, "throttled"],
      [{ status: 403, body: { errors: [prose, other] } }, "throttled"],
      [{ status: 200, body: { errors: [other, prose] } }, "throttled"],
      [{ status: 200, body: { errors: [prose, other] } }, "throttled"],
      [
        {
          status: 403,
          body: { errors: [other, { type: "RATE_LIMITED", message: "x" }] },
        },
        "throttled",
      ],
      // Rate-limit words outside an error's own message, past the prefix.
      [
        {
          status: 403,
          body: {
            errors: [
              other,
              { type: "FORBIDDEN", extensions: { note: prose.message } },
            ],
          },
        },
        "denied",
      ],
      [
        { status: 403, body: { errors: [other], message: prose.message } },
        "denied",
      ],
      [{ status: 403, body: { errors: [other, { message: 42 }] } }, "denied"],
      [{ status: 403, body: { errors: [other] } }, "denied"],
      [{ status: 200, body: { errors: [other] } }, evidence],
      [{ status: 401, body: { errors: [other, prose] } }, "denied"],
    ];
    const outcome = (
      answer: Reply,
      kind: WatchGithubErrorKind,
      cooldown: boolean,
    ) => [answer.status, kind, cooldown];
    const expected = cases.map(([answer, kind]) =>
      outcome(answer, kind, kind === "throttled"),
    );
    const actual = [];
    for (const [answer] of cases) {
      next = answer;
      const before = sends();
      const error = await failure(run());
      expect(error.retryAt).toBe(undefined);
      expect(sends()).toBe(before + 1);
      const t0 = Date.now();
      const until = noteGithubWatchThrottle(error, t0);
      expect([undefined, t0 + 15 * 60_000]).toContain(until);
      actual.push(outcome(answer, error.kind, until !== undefined));
      resetGithubWatchCooldown();
    }
    expect(actual).toEqual(expected);
    expect(githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)).toBe(
      null,
    );
    expect(github.isCurrent()).toBe(true);
  },
);

/* ---------------------- general pull request comments ---------------------- */

/** A username a comment Watch names, and the account ID GitHub answers. */
const NAMED = "Ada-Lovelace";
const NAMED_ID = 9_001;

const namedUser = (over: Record<string, unknown> = {}) => ({
  data: { user: { login: "ada-lovelace", databaseId: NAMED_ID, ...over } },
});

/** Comment `n` has ID `COMMENT_BASE + n`, past 32 bits from the first. */
const COMMENT_BASE = 4_294_967_295;
const COMMENT_AT = "2026-11-30T09:30:00Z";

/** Comment `n`'s author: another user, a bot, none, or the proven account. */
function commentAuthor(n: number): Record<string, unknown> | null {
  switch (n % 4) {
    case 1:
      return { __typename: "User", databaseId: 500 + n };
    case 2:
      return { __typename: "Bot" };
    case 3:
      return null;
    default:
      return { __typename: "User", databaseId: 42 };
  }
}

/**
 * One page of `total` general comments of pull request 7, 100 per page;
 * `first` renumbers the page's comments and `cursor` replaces its cursor.
 */
function commentsData(
  total: number,
  after: unknown,
  over: {
    repo?: string;
    number?: number;
    id?: string;
    first?: number;
    cursor?: string;
  } = {},
): Record<string, unknown> {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const count = Math.max(0, Math.min(100, total - from));
  const more = from + count < total;
  return {
    data: {
      repository: {
        nameWithOwner: over.repo ?? "acme/web",
        pullRequest: {
          id: over.id ?? "PR_kwDOAbc123",
          number: over.number ?? 7,
          comments: {
            totalCount: total,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? (over.cursor ?? `c${index + 1}`) : null,
            },
            nodes: Array.from({ length: count }, (_, i) => {
              const n = (over.first ?? from + 1) + i;
              return {
                fullDatabaseId: String(COMMENT_BASE + n),
                createdAt: COMMENT_AT,
                author: commentAuthor(n),
              };
            }),
          },
        },
      },
    },
  };
}

/** What a Watch gets for {@link commentsData}'s `total` comments. */
const commentsOf = (total: number): GithubPullRequestComment[] =>
  Array.from({ length: total }, (_, i) => {
    const author = commentAuthor(i + 1);
    return {
      id: COMMENT_BASE + i + 1,
      createdAt: Date.parse(COMMENT_AT),
      author:
        author === null
          ? { kind: "other" }
          : author.__typename === "Bot"
            ? { kind: "bot" }
            : { kind: "user", accountId: author.databaseId as number },
    };
  });

/**
 * Local GitHub whose pull request 7 has `total` general comments, answering
 * the list with {@link commentsData} (or `listReply`) and the username read
 * with `userReply`.
 */
function localGeneralComments(
  total = 101,
  userReply: () => Reply = () => ({ body: namedUser() }),
  listReply?: (variables: Record<string, unknown>) => Reply,
): void {
  reply = async (path, _signal, _url, body) => {
    if (path !== "/graphql") return defaultReply(path);
    const { query, variables } = body as GraphqlBody;
    if (query === PULL_REQUEST_COMMENTS)
      return listReply
        ? listReply(variables)
        : { body: commentsData(total, variables.after) };
    if (query === WATCH_USER) return userReply();
    return { status: 400, body: { message: SENTINEL } };
  };
}

const commentPage = (after: string | null) => ({
  query: PULL_REQUEST_COMMENTS,
  variables: { owner: "acme", name: "web", number: 7, after },
});

test("local: a proven pull request's general comments are every page in order, then a username's account ID; exact documents and variables, POST, no redirect followed, nothing else sent and nothing kept", async () => {
  localGeneralComments(101);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  expect(await github.pullRequestComments(pull)).toEqual(commentsOf(101));
  expect(await github.userAccountId(pull, NAMED)).toBe(NAMED_ID);
  expect(paths()).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    "/graphql",
    "/graphql",
    "/graphql",
  ]);
  const sent = graphqlCalls();
  expect(sent.map((call) => call.body)).toEqual([
    commentPage(null),
    commentPage("c1"),
    { query: WATCH_USER, variables: { login: NAMED } },
  ]);
  expect(sent.map((call) => edgeId(call.body))).toEqual([
    "graphql.query",
    "graphql.query",
    "graphql.watchUser",
  ]);
  for (const call of sent)
    expect([call.method, call.redirect, call.auth]).toEqual([
      "POST",
      "manual",
      `Bearer ${TOKEN}`,
    ]);
  // Both are read anew each time.
  localGeneralComments(3, () => ({ body: namedUser({ databaseId: 9_002 }) }));
  expect(await github.pullRequestComments(pull)).toEqual(commentsOf(3));
  expect(await github.userAccountId(pull, NAMED)).toBe(9_002);
  expect(graphqlCalls()).toHaveLength(5);
  expect(github.isCurrent()).toBe(true);
});

test("comment reads take only a lifecycle this batch proved for this repository with a GraphQL Int number, by its proven number and node ID; a malformed username is refused before any send", async () => {
  localGeneralComments();
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  const pull = await github.pullRequest(7);
  const foreign = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).pullRequest(7);
  const huge = await github.pullRequest(2_147_483_648);
  const before = calls.length;
  const invalid = [
    github.pullRequestComments({ ...pull }),
    github.userAccountId({ ...pull }, NAMED),
    github.pullRequestComments(foreign),
    github.userAccountId(foreign, NAMED),
    sibling.pullRequestComments(pull),
    sibling.userAccountId(pull, NAMED),
    github.pullRequestComments(huge),
    github.userAccountId(huge, NAMED),
    // An unproven pull request stays invalid, whatever the name.
    github.userAccountId(foreign, ""),
  ];
  for (const promise of invalid)
    expect((await failure(promise)).kind).toBe("invalid");
  const logins = [
    "",
    "-ada",
    "ada-",
    "_ada",
    "ada_",
    "a".repeat(40),
    "ada lovelace",
    " ada",
    "ada\n",
    "@ada",
    "ada.l",
    "ada/l",
    "\u212Aelvin",
    "ada\u0000",
    42,
    null,
  ];
  for (const login of logins) {
    const error = await failure(github.userAccountId(pull, login as string));
    expect([login, error.kind]).toEqual([login, "invalidUser"]);
    expect(error.message).not.toContain("ada");
  }
  expect(calls).toHaveLength(before);

  // A caller's later edit of the proven object changes nothing it sends.
  Object.assign(pull, { number: 8, nodeId: "PR_other" });
  expect(await github.pullRequestComments(pull)).toHaveLength(101);
  expect(await github.userAccountId(pull, NAMED)).toBe(NAMED_ID);
  expect(
    graphqlCalls().map((call) => (call.body as GraphqlBody).variables),
  ).toEqual([
    commentPage(null).variables,
    commentPage("c1").variables,
    { login: NAMED },
  ]);
});

test("comment list answers: over 1,000 comments, contradictory pages and malformed answers each refuse with a fixed kind, sending no later page; none and exactly 1,000 are whole lists", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  const later = (v: Record<string, unknown>) => v.after !== null;
  const cases: [
    WatchGithubErrorKind,
    (v: Record<string, unknown>) => Reply,
    number,
  ][] = [
    ["prCommentLimit", (v) => ({ body: commentsData(1_001, v.after) }), 1],
    [
      "prCommentEvidence",
      (v) => ({
        body: commentsData(101, v.after, later(v) ? { id: "PR_other" } : {}),
      }),
      2,
    ],
    [
      "prCommentEvidence",
      (v) => ({
        body: commentsData(101, v.after, later(v) ? { number: 8 } : {}),
      }),
      2,
    ],
    [
      "prCommentEvidence",
      (v) => ({ body: commentsData(later(v) ? 102 : 101, v.after) }),
      2,
    ],
    [
      "prCommentEvidence",
      (v) => ({
        body: commentsData(101, v.after, later(v) ? { first: 1 } : {}),
      }),
      2,
    ],
    [
      "prCommentEvidence",
      (v) => ({
        body: commentsData(250, v.after, later(v) ? { cursor: "c1" } : {}),
      }),
      2,
    ],
    [
      "prCommentEvidence",
      (v) => ({ body: commentsData(101, v.after, { repo: "acme/api" }) }),
      1,
    ],
    [
      "prCommentEvidence",
      (v) => ({
        body: {
          ...commentsData(101, v.after),
          errors: [{ message: SENTINEL }],
        },
      }),
      1,
    ],
    ["prCommentEvidence", () => ({ body: { errors: SENTINEL } }), 1],
    ["prCommentEvidence", () => ({ body: `{${SENTINEL}` }), 1],
    [
      "prCommentEvidence",
      () => ({ status: 202, body: commentsData(3, null) }),
      1,
    ],
    ["failed", () => ({ status: 304 }), 1],
    [
      "failed",
      () => ({
        status: 301,
        headers: { location: "https://api.github.com/graphql2" },
      }),
      1,
    ],
    ["failed", () => ({ status: 502, body: { message: SENTINEL } }), 1],
    ["denied", () => ({ status: 401, body: { message: SENTINEL } }), 1],
  ];
  for (const [index, [kind, listReply, reads]] of cases.entries()) {
    localGeneralComments(0, undefined, listReply);
    const before = graphqlCalls().length;
    const error = await failure(github.pullRequestComments(pull));
    expect([index, error.kind]).toEqual([index, kind]);
    expect(error.message).not.toContain(SENTINEL);
    expect([index, graphqlCalls().length - before]).toEqual([index, reads]);
  }
  for (const [total, reads] of [
    [0, 1],
    [1_000, 10],
  ] as const) {
    localGeneralComments(total);
    const before = graphqlCalls().length;
    expect(await github.pullRequestComments(pull)).toEqual(commentsOf(total));
    expect(graphqlCalls().length - before).toBe(reads);
  }
  expect(github.isCurrent()).toBe(true);
});

test("username answers: only that login's positive account ID counts; a missing user and the checking account itself have their own kinds; statuses and GitHub's text stay out", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull = await github.pullRequest(7);
  const notFound = { type: "NOT_FOUND", path: ["user"], message: SENTINEL };
  const cases: [Reply, WatchGithubErrorKind][] = [
    [{ body: { data: { user: null } } }, "userNotFound"],
    [{ body: { data: { user: null }, errors: [notFound] } }, "userNotFound"],
    [{ body: namedUser({ databaseId: 42 }) }, "userSelf"],
    [{ body: namedUser({ login: "ada-lovelace2" }) }, "userEvidence"],
    [{ body: namedUser({ databaseId: "9001" }) }, "userEvidence"],
    [{ body: namedUser({ databaseId: 0 }) }, "userEvidence"],
    [{ body: { data: {} } }, "userEvidence"],
    [
      { body: { ...namedUser(), errors: [{ message: SENTINEL }] } },
      "userEvidence",
    ],
    [
      {
        body: {
          data: { user: null },
          errors: [{ ...notFound, path: ["repository"] }],
        },
      },
      "userEvidence",
    ],
    [{ body: `{${SENTINEL}` }, "userEvidence"],
    [{ status: 202, body: namedUser() }, "userEvidence"],
    [{ status: 304 }, "failed"],
    [
      { status: 301, headers: { location: "https://api.github.com/graphql2" } },
      "failed",
    ],
    [{ status: 502, body: { message: SENTINEL } }, "failed"],
    [{ status: 401, body: { message: SENTINEL } }, "denied"],
  ];
  for (const [index, [answer, kind]] of cases.entries()) {
    localGeneralComments(60, () => answer);
    const before = graphqlCalls().length;
    const error = await failure(github.userAccountId(pull, NAMED));
    expect([index, error.kind]).toEqual([index, kind]);
    for (const secret of [SENTINEL, NAMED, "ada-lovelace", "9001", "42"])
      expect(error.message).not.toContain(secret);
    // One send each: no retry, no redirect followed, no other read.
    expect(graphqlCalls().length - before).toBe(1);
  }
  expect(paths().filter((path) => path !== "/graphql")).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
  ]);
  expect(github.isCurrent()).toBe(true);
});

test("demand and beforeDispatch guard every comment page and the username read: withdrawn before the read or between pages, the page and every later one stay unsent and the caller's error arrives unchanged", async () => {
  localGeneralComments(250);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  const gone = new Error("gone");
  for (const allowedPages of [0, 1, 2]) {
    const before = graphqlCalls().length;
    // demand runs once before the list and once per actual send.
    const result = await github
      .pullRequestComments(proven, {
        demand: () => {
          if (graphqlCalls().length - before >= allowedPages) throw gone;
        },
      })
      .catch((err: unknown) => err);
    expect([allowedPages, result]).toEqual([allowedPages, gone]);
    expect(graphqlCalls().length - before).toBe(allowedPages);
  }
  expect(
    await github
      .userAccountId(proven, NAMED, {
        demand: () => {
          throw gone;
        },
      })
      .catch((err: unknown) => err),
  ).toBe(gone);
  expect(graphqlCalls()).toHaveLength(0 + 1 + 2);

  // beforeDispatch runs per send with the GraphQL budget; its throw leaves
  // the page, every later one and the username read unsent.
  const stop = new Error("cooldown");
  const kinds: string[] = [];
  let graphqlSends = 1;
  const guarded = await watchGithubBatch({
    beforeDispatch: (_budget, kind) => {
      kinds.push(kind);
      if (kind === "graphql" && graphqlSends-- <= 0) throw stop;
    },
  }).connect({ owner: "acme", repo: "web" });
  const pull7 = await guarded.pullRequest(7);
  const before = graphqlCalls().length;
  expect(
    await guarded.pullRequestComments(pull7).catch((err: unknown) => err),
  ).toBe(stop);
  expect(
    await guarded.userAccountId(pull7, NAMED).catch((err: unknown) => err),
  ).toBe(stop);
  expect(graphqlCalls().length - before).toBe(1);
  expect(kinds.filter((kind) => kind === "graphql")).toHaveLength(3);
  expect(guarded.isCurrent()).toBe(true);
});

test("cancellation and the reads' own deadline: an abort as a comment page's answer arrives refuses it and sends no later page; the list and the username read are each bounded to 15 seconds", async () => {
  deliverDespiteAbort = true;
  const controller = new AbortController();
  localGeneralComments(250);
  const inner = reply;
  reply = async (path, signal, url, body) => {
    if (path === "/graphql") controller.abort();
    return inner(path, signal, url, body);
  };
  const github = await watchGithubBatch({ signal: controller.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect((await failure(github.pullRequestComments(proven))).kind).toBe(
    "aborted",
  );
  expect(graphqlCalls()).toHaveLength(1);
  expect(github.isCurrent()).toBe(false);
  expect((await failure(github.userAccountId(proven, NAMED))).kind).toBe(
    "aborted",
  );
  expect(graphqlCalls()).toHaveLength(1);

  deliverDespiteAbort = false;
  const timers: { ms: number; controller: AbortController }[] = [];
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms: number) => {
      const timer = new AbortController();
      timers.push({ ms, controller: timer });
      return timer.signal;
    });
  try {
    reply = async (path, signal) => {
      if (path !== "/graphql") return defaultReply(path);
      return new Promise<Reply>((_resolve, reject) => {
        // As fetch does once its signal fires.
        signal?.addEventListener(
          "abort",
          () => reject(new Error("The operation timed out.")),
          { once: true },
        );
        timers
          .at(-1)!
          .controller.abort(new DOMException("timed out", "TimeoutError"));
      });
    };
    const fresh = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    const pull7 = await fresh.pullRequest(7);
    expect((await failure(fresh.pullRequestComments(pull7))).kind).toBe(
      "failed",
    );
    expect((await failure(fresh.userAccountId(pull7, NAMED))).kind).toBe(
      "failed",
    );
    expect(timers.map((timer) => timer.ms)).toEqual([
      15_000, 15_000, 15_000, 15_000,
    ]);
  } finally {
    timeout.mockRestore();
  }
});

/** The fake edge answering both comment Watch reads for `repo`. */
function edgeGeneralComments(
  request: GithubGatewayRequest,
  repo: string,
  headers: Record<string, string> = {},
  user = namedUser(),
): RemoteGithubResult {
  if (request.path !== "/graphql") return edgeDefault(request);
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  const { query, variables } = request.body as GraphqlBody;
  return ok(
    query === PULL_REQUEST_COMMENTS
      ? commentsData(101, variables.after, { repo })
      : user,
    login,
    headers,
  );
}

test.each(["app", "pat"] as const)(
  "gateway (%s lane): the comment pages and the username read go through the edge's allowlist as the exact documents, never tagged and never falling back; self is the lane's account; the lane's GraphQL budget is its own",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const reset = String(Math.floor(Date.now() / 1_000) + 600);
    let user = namedUser();
    answer = async (request) =>
      edgeGeneralComments(
        request,
        `${owner}/web`,
        {
          "x-ratelimit-remaining": lane === "pat" ? "4321" : "4999",
          "x-ratelimit-reset": reset,
          "x-ratelimit-resource": "graphql",
        },
        user,
      );
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const proven = await github.pullRequest(7);
    expect(await github.pullRequestComments(proven)).toEqual(commentsOf(101));
    expect(await github.userAccountId(proven, NAMED)).toBe(NAMED_ID);
    // The lane's own account is self; the other lane's is not.
    user = namedUser({ databaseId: lane === "pat" ? 77 : 42 });
    expect((await failure(github.userAccountId(proven, NAMED))).kind).toBe(
      "userSelf",
    );
    user = namedUser({ databaseId: lane === "pat" ? 42 : 77 });
    expect(await github.userAccountId(proven, NAMED)).toBe(
      lane === "pat" ? 42 : 77,
    );
    const sent = edge.filter((request) => request.path === "/graphql");
    expect(sent).toHaveLength(5);
    for (const request of sent) {
      expect(request.method).toBe("POST");
      expect(request.query).toEqual({});
      expect(request).not.toHaveProperty("tool");
      expect(request).not.toHaveProperty("ifNoneMatch");
      expect(request.credential).toBe(lane === "pat" ? "pat" : undefined);
    }
    const page = (after: string | null) => ({
      query: PULL_REQUEST_COMMENTS,
      variables: { owner, name: "web", number: 7, after },
    });
    const named = { query: WATCH_USER, variables: { login: NAMED } };
    expect(sent.map((request) => request.body)).toEqual([
      page(null),
      page("c1"),
      named,
      named,
      named,
    ]);
    expect(sent.map((request) => edgeId(request.body))).toEqual([
      "graphql.query",
      "graphql.query",
      "graphql.watchUser",
      "graphql.watchUser",
      "graphql.watchUser",
    ]);
    expect(
      githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)?.remaining,
    ).toBe(lane === "pat" ? 4321 : 4999);
    expect(calls).toEqual([]);
  },
);

test("gateway: a comment or username answer under another login refuses the read even when it failed, ending the batch's currency; an edge older than the username read refuses it as unsupported, never a local read, while its comment list still works", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/graphql"
      ? {
          ok: true,
          answer: {
            status: 502,
            headers: {},
            body: SENTINEL,
            login: "mallory",
          },
        }
      : edgeDefault(request);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect((await failure(github.pullRequestComments(proven))).kind).toBe(
    "account",
  );
  expect(github.isCurrent()).toBe(false);
  const sent = edge.length;
  expect((await failure(github.userAccountId(proven, NAMED))).kind).toBe(
    "account",
  );
  expect(edge).toHaveLength(sent);

  // The edge's allowlist is the frozen pre-Task-1450 table.
  answer = async (request) =>
    matchGithubApiPrePr7(
      decodeGithubApiRequest(encodeClientMessage(request)),
    ) || request.path === "/user"
      ? edgeGeneralComments(request, "acme/web")
      : { ok: false, code: "github_not_allowed" };
  edge.length = 0;
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const pull7 = await fresh.pullRequest(7);
  const error = await failure(fresh.userAccountId(pull7, NAMED));
  expect(error.kind).toBe("unsupported");
  expect(error.message).toContain("Update the gateway");
  expect(fresh.isCurrent()).toBe(true);
  expect(await fresh.pullRequestComments(pull7)).toEqual(commentsOf(101));
  expect(
    edge
      .filter((request) => request.path === "/graphql")
      .map((request) => edgeId(request.body)),
  ).toEqual(["graphql.watchUser", "graphql.query", "graphql.query"]);
  expect(calls).toEqual([]);
});

test("gateway: a busy comment page or username read is retried, guarded again, only while the route is current", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let disable = true;
  answer = async (request) => {
    if (request.path !== "/graphql") return edgeDefault(request);
    reads += 1;
    if (reads === 1) {
      if (disable) updateGithubSettings({ enabled: false });
      return { ok: false, code: "github_busy" };
    }
    return edgeGeneralComments(request, "acme/web");
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  const github = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  const proven = await github.pullRequest(7);
  expect((await failure(github.userAccountId(proven, NAMED))).kind).toBe(
    "changed",
  );
  expect([reads, guards]).toEqual([1, 1]);

  updateGithubSettings({ enabled: true });
  disable = false;
  for (const read of ["comments", "user"] as const) {
    reads = 0;
    guards = 0;
    const again = await watchGithubBatch(options).connect({
      owner: "acme",
      repo: "web",
    });
    const pull7 = await again.pullRequest(7);
    if (read === "comments") {
      expect(await again.pullRequestComments(pull7)).toHaveLength(101);
      // The busy first page, its retry and the second page.
      expect([reads, guards]).toEqual([3, 3]);
    } else {
      expect(await again.userAccountId(pull7, NAMED)).toBe(NAMED_ID);
      expect([reads, guards]).toEqual([2, 2]);
    }
  }
});

test.each(
  (["demand", "disable", "cooldown", "abort", "login"] as const).flatMap(
    (change) => (["comments", "user"] as const).map((read) => [change, read]),
  ),
)(
  "gateway: a %s before a queued %s read leaves it unsent",
  async (change, read) => {
    await clientMode({ inFlight: 1 });
    const controller = new AbortController();
    let allowed = true;
    let wanted = true;
    const stop = new Error("cooldown");
    const gone = new Error("unwanted");
    const { github, pullRequest } = await provenPull({
      signal: controller.signal,
      beforeDispatch: () => {
        if (!allowed) throw stop;
      },
    });
    const slot = await holdTheSlot(change === "login" ? "mallory" : "octo");
    const demand = () => {
      if (!wanted) throw gone;
    };
    const reading = (
      read === "comments"
        ? github.pullRequestComments(pullRequest, { demand })
        : github.userAccountId(pullRequest, NAMED, { demand })
    ).catch((err: unknown) => err);
    if (change === "demand") wanted = false;
    if (change === "disable") updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      "/repos/acme/hold",
    ]);
    if (change === "demand") expect(result).toBe(gone);
    else if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);

/* ------------------------------- issue state ------------------------------- */

/** An issue number past 16 bits, and its node ID. */
const ISSUE = 26_242;
const ISSUE_ID = "I_kwDOIssue26242";

/**
 * The answer to {@link GITHUB_ISSUE_STATE} for `variables.number`: an open
 * issue of `repo`, its node fields replaced by `over`.
 */
function issueState(
  variables: Record<string, unknown>,
  repo = "acme/web",
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    data: {
      repository: {
        nameWithOwner: repo,
        issueOrPullRequest: {
          __typename: "Issue",
          id: ISSUE_ID,
          number: variables.number,
          state: "OPEN",
          repository: { nameWithOwner: repo },
          ...over,
        },
      },
    },
  };
}

/**
 * Local GitHub answering the issue read with `issueReply` (by default an
 * open issue of the repository asked for); a pull request read or any
 * other GraphQL query is a 400.
 */
function localIssue(
  issueReply: (variables: Record<string, unknown>) => Reply = (variables) => ({
    body: issueState(
      variables,
      `${String(variables.owner)}/${String(variables.name)}`,
    ),
  }),
): void {
  reply = async (path, _signal, _url, body) => {
    if (path === "/user") return defaultReply(path);
    if (path !== "/graphql")
      return { status: 400, body: { message: SENTINEL } };
    const { query, variables } = body as GraphqlBody;
    if (query === GITHUB_ISSUE_STATE) return issueReply(variables);
    return { status: 400, body: { message: SENTINEL } };
  };
}

test("local: an issue's state is one GraphQL read after the account proof, no pull request read; the exact document and variables, POST, no redirect followed, a fresh minimal copy each time", async () => {
  let state = "OPEN";
  localIssue((variables) => ({
    body: issueState(variables, "ACME/Web", { state, title: SENTINEL }),
  }));
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const open = await github.issue(ISSUE);
  expect(open).toEqual({ number: ISSUE, nodeId: ISSUE_ID, state: "open" });
  state = "CLOSED";
  // With its pin, only that node counts; read anew, nothing kept.
  const closed = await github.issue(ISSUE, ISSUE_ID);
  expect(closed).toEqual({ number: ISSUE, nodeId: ISSUE_ID, state: "closed" });
  expect(closed).not.toBe(open);
  expect(JSON.stringify([open, closed])).not.toContain(SENTINEL);
  expect(paths()).toEqual(["/user", "/graphql", "/graphql"]);
  const sent = graphqlCalls();
  for (const call of sent) {
    expect(call.body).toEqual({
      query: GITHUB_ISSUE_STATE,
      variables: { owner: "acme", name: "web", number: ISSUE },
    });
    expect(edgeId(call.body)).toBe("graphql.query");
    expect([call.method, call.redirect, call.auth, call.ifNoneMatch]).toEqual([
      "POST",
      "manual",
      `Bearer ${TOKEN}`,
      null,
    ]);
  }
  expect(github.isCurrent()).toBe(true);
});

test("an invalid issue number or pin is refused before any send; no pull request proof is needed or used", async () => {
  localIssue();
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const before = calls.length;
  for (const number of [0, -1, 1.5, Number.NaN, 2_147_483_648, 2 ** 53, "7"])
    expect((await failure(github.issue(number as number))).kind).toBe(
      "invalidIssue",
    );
  for (const pin of ["", "I x", `${ISSUE_ID}\n`, "I".repeat(257), 7, null])
    expect((await failure(github.issue(ISSUE, pin as string))).kind).toBe(
      "invalidIssue",
    );
  expect(calls).toHaveLength(before);
  expect(await github.issue(2_147_483_647)).toEqual({
    number: 2_147_483_647,
    nodeId: ISSUE_ID,
    state: "open",
  });
  expect(paths()).toEqual(["/user", "/graphql"]);
});

test("issue answers: a pull request, another repository or number, a moved, missing, replaced or malformed issue, GraphQL errors and odd statuses each fail with a fixed kind after exactly one send; never closed by default", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const data = (
    over: Record<string, unknown> = {},
    repo = "acme/web",
  ): unknown => issueState({ number: ISSUE }, repo, over);
  const cases: [string, Reply, WatchGithubErrorKind, string?][] = [
    [
      "pull request",
      {
        body: {
          data: {
            repository: {
              nameWithOwner: "acme/web",
              issueOrPullRequest: { __typename: "PullRequest" },
            },
          },
        },
      },
      "issuePullRequest",
    ],
    ["another root", { body: data({}, "acme/api") }, "issueEvidence"],
    [
      "moved",
      { body: data({ repository: { nameWithOwner: "acme/new" } }) },
      "issueEvidence",
    ],
    ["another number", { body: data({ number: ISSUE + 1 }) }, "issueEvidence"],
    [
      "string number",
      { body: data({ number: String(ISSUE) }) },
      "issueEvidence",
    ],
    ["lowercase state", { body: data({ state: "closed" }) }, "issueEvidence"],
    ["null state", { body: data({ state: null }) }, "issueEvidence"],
    ["bad node ID", { body: data({ id: "I x" }) }, "issueEvidence"],
    [
      "missing issue",
      {
        body: {
          data: {
            repository: { nameWithOwner: "acme/web", issueOrPullRequest: null },
          },
        },
      },
      "issueEvidence",
    ],
    [
      "not found",
      {
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: SENTINEL }],
        },
      },
      "issueEvidence",
    ],
    [
      "partial data",
      {
        body: {
          ...(data({ state: "CLOSED" }) as object),
          errors: [{ message: SENTINEL }],
        },
      },
      "issueEvidence",
    ],
    ["not JSON", { body: `{${SENTINEL}` }, "issueEvidence"],
    ["202", { status: 202, body: data() }, "issueEvidence"],
    ["304", { status: 304 }, "failed"],
    [
      "redirect",
      { status: 301, headers: { location: "https://api.github.com/graphql2" } },
      "failed",
    ],
    ["502", { status: 502, body: { message: SENTINEL } }, "failed"],
    ["401", { status: 401, body: { message: SENTINEL } }, "denied"],
    [
      "replaced",
      { body: data({ id: "I_kwDOOther" }) },
      "issueReplaced",
      ISSUE_ID,
    ],
    [
      "pin case",
      { body: data({ id: ISSUE_ID.toLowerCase() }) },
      "issueReplaced",
      ISSUE_ID,
    ],
  ];
  const outcomes = [];
  for (const [name, answer, , pin] of cases) {
    localIssue(() => answer);
    const before = graphqlCalls().length;
    const error = await failure(github.issue(ISSUE, pin));
    // One send each: no retry, no redirect followed, no other read.
    outcomes.push([name, error.kind, graphqlCalls().length - before]);
  }
  expect(outcomes).toEqual(cases.map(([name, , kind]) => [name, kind, 1]));
  expect(paths().filter((path) => path !== "/graphql")).toEqual(["/user"]);
  expect(github.isCurrent()).toBe(true);
});

test("demand and beforeDispatch guard the issue read at its send with the GraphQL budget: withdrawn or refused, it stays unsent and the caller's error arrives unchanged", async () => {
  localIssue();
  const budgets: string[] = [];
  let refuse: Error | undefined;
  const github = await watchGithubBatch({
    beforeDispatch: (_budget, resource) => {
      budgets.push(resource);
      if (refuse && resource === "graphql") throw refuse;
    },
  }).connect({ owner: "acme", repo: "web" });
  expect(budgets).toEqual(["core"]);

  // demand runs once before the read and once at its send.
  const gone = new Error("gone");
  for (const allowed of [0, 1]) {
    let runs = 0;
    const result = await github
      .issue(ISSUE, undefined, {
        demand: () => {
          runs += 1;
          if (runs > allowed) throw gone;
        },
      })
      .catch((err: unknown) => err);
    expect([allowed, result]).toEqual([allowed, gone]);
  }
  expect(graphqlCalls()).toHaveLength(0);
  let runs = 0;
  await github.issue(ISSUE, undefined, { demand: () => void (runs += 1) });
  expect([runs, graphqlCalls().length]).toEqual([2, 1]);
  expect(budgets).toEqual(["core", "graphql"]);

  const cooldown = new Error("cooldown");
  refuse = cooldown;
  expect(await github.issue(ISSUE).catch((err: unknown) => err)).toBe(cooldown);
  expect(graphqlCalls()).toHaveLength(1);
  expect(github.isCurrent()).toBe(true);
});

test("a GraphQL cooldown holds the issue read, never a REST one; an issue answer already in flight still counts after a sibling starts the cooldown", async () => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  localIssue((variables) => ({
    body: issueState(variables),
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(reset),
      "x-ratelimit-resource": "graphql",
    },
  }));
  const guard = githubWatchDispatchGuard(Date.now);
  const github = await watchGithubBatch({ beforeDispatch: guard }).connect({
    owner: "acme",
    repo: "web",
  });
  // The read leaves before the window is known and its answer counts.
  expect((await github.issue(ISSUE)).state).toBe("open");
  const held = await github.issue(ISSUE).catch((err: unknown) => err);
  expect(held).toBeInstanceOf(GithubWatchHold);
  expect((held as GithubWatchHold).until).toBe(reset * 1_000);
  expect(graphqlCalls()).toHaveLength(1);
  // The REST identity budget is untouched: a new batch still proves.
  await watchGithubBatch({ beforeDispatch: guard }).connect({
    owner: "acme",
    repo: "web",
  });
  expect(paths().filter((path) => path === "/user")).toHaveLength(2);

  resetGithubWatchCooldown();
  let cooling = false;
  localIssue((variables) => {
    cooling = true;
    return { body: issueState(variables) };
  });
  const sibling = await watchGithubBatch({
    beforeDispatch: () => {
      if (cooling) throw new Error("cooldown");
    },
  }).connect({ owner: "acme", repo: "web" });
  expect((await sibling.issue(ISSUE)).state).toBe("open");
});

test("cancellation and the read's own deadline: an abort as the issue answer arrives refuses it; an aborted batch sends nothing; the read is bounded to 15 seconds", async () => {
  deliverDespiteAbort = true;
  const controller = new AbortController();
  localIssue((variables) => {
    controller.abort();
    return { body: issueState(variables) };
  });
  const github = await watchGithubBatch({ signal: controller.signal }).connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(github.issue(ISSUE))).kind).toBe("aborted");
  expect(graphqlCalls()).toHaveLength(1);
  expect(github.isCurrent()).toBe(false);
  expect((await failure(github.issue(ISSUE))).kind).toBe("aborted");
  expect(graphqlCalls()).toHaveLength(1);

  deliverDespiteAbort = false;
  const timers: { ms: number; controller: AbortController }[] = [];
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms: number) => {
      const timer = new AbortController();
      timers.push({ ms, controller: timer });
      return timer.signal;
    });
  try {
    reply = async (path, signal) => {
      if (path !== "/graphql") return defaultReply(path);
      return new Promise<Reply>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new Error("The operation timed out.")),
          { once: true },
        );
        timers
          .at(-1)!
          .controller.abort(new DOMException("timed out", "TimeoutError"));
      });
    };
    const fresh = await watchGithubBatch().connect({
      owner: "acme",
      repo: "web",
    });
    expect((await failure(fresh.issue(ISSUE))).kind).toBe("failed");
    expect(timers.map((timer) => timer.ms)).toEqual([15_000, 15_000]);
  } finally {
    timeout.mockRestore();
  }
});

test("local: a token replaced while the issue answer is in flight refuses it; restoring the token does not revive the handle, a new batch proves again", async () => {
  const gate = deferred();
  localIssue((variables) => ({ body: issueState(variables) }));
  const inner = reply;
  reply = async (path, signal, url, body) => {
    if (path === "/graphql") await gate.promise;
    return inner(path, signal, url, body);
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const reading = github.issue(ISSUE);
  await vi.waitFor(() => expect(graphqlCalls()).toHaveLength(1));
  updateGithubSettings({ token: OTHER_TOKEN });
  gate.resolve();
  expect((await failure(reading)).kind).toBe("changed");
  updateGithubSettings({ token: TOKEN });
  expect((await failure(github.issue(ISSUE))).kind).toBe("changed");
  expect(graphqlCalls()).toHaveLength(1);
  const fresh = await watchGithubBatch().connect(
    { owner: "acme", repo: "web" },
    github.binding,
  );
  expect((await fresh.issue(ISSUE, ISSUE_ID)).state).toBe("open");
});

test("a shared proof: issue reads of one batch prove the route once; a connect whose demand is gone sends nothing of its own, its sibling still reads", async () => {
  localIssue();
  const batch = watchGithubBatch();
  let wanted = true;
  const gone = new Error("gone");
  const demand = () => {
    if (!wanted) throw gone;
  };
  const [a, b] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }, undefined, { demand }),
    batch.connect({ owner: "acme", repo: "api" }),
  ]);
  wanted = false;
  expect(
    await a.issue(ISSUE, undefined, { demand }).catch((e: unknown) => e),
  ).toBe(gone);
  expect((await b.issue(ISSUE + 1)).number).toBe(ISSUE + 1);
  expect(paths()).toEqual(["/user", "/graphql"]);
  expect(
    graphqlCalls().map((call) => (call.body as GraphqlBody).variables),
  ).toEqual([{ owner: "acme", name: "api", number: ISSUE + 1 }]);
});

/** The fake edge answering the issue read for `repo`. */
function edgeIssue(
  request: GithubGatewayRequest,
  repo: string,
  headers: Record<string, string> = {},
  over: Record<string, unknown> = {},
): RemoteGithubResult {
  if (request.path !== "/graphql") return edgeDefault(request);
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  const { query, variables } = request.body as GraphqlBody;
  if (query !== GITHUB_ISSUE_STATE)
    return {
      ok: true,
      answer: { status: 400, headers: {}, body: SENTINEL, login },
    };
  return ok(issueState(variables, repo, over), login, headers);
}

test.each(["app", "pat"] as const)(
  "gateway (%s lane): the issue read goes through the edge's allowlist as the exact repository read, never tagged and never falling back; its GraphQL budget is the lane's own; a pull request number is refused as such",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const reset = String(Math.floor(Date.now() / 1_000) + 600);
    let over: Record<string, unknown> = { state: "CLOSED" };
    answer = async (request) =>
      edgeIssue(
        request,
        `${owner}/web`,
        {
          "x-ratelimit-remaining": lane === "pat" ? "4321" : "4999",
          "x-ratelimit-reset": reset,
          "x-ratelimit-resource": "graphql",
        },
        over,
      );
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    expect(await github.issue(ISSUE, ISSUE_ID)).toEqual({
      number: ISSUE,
      nodeId: ISSUE_ID,
      state: "closed",
    });
    over = { __typename: "PullRequest" };
    expect((await failure(github.issue(ISSUE))).kind).toBe("issuePullRequest");
    const sent = edge.filter((request) => request.path === "/graphql");
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request).toEqual({
        method: "POST",
        path: "/graphql",
        query: {},
        body: {
          query: GITHUB_ISSUE_STATE,
          variables: { owner, name: "web", number: ISSUE },
        },
        ...(lane === "pat" ? { credential: "pat" } : {}),
      });
      expect(edgeId(request.body)).toBe("graphql.query");
    }
    // Only the proof and the issue reads: no pull request read.
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/graphql",
      "/graphql",
    ]);
    expect(
      githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)?.remaining,
    ).toBe(lane === "pat" ? 4321 : 4999);
    expect(calls).toEqual([]);
    expect(github.isCurrent()).toBe(true);
  },
);

test("gateway: an issue answer under another login refuses the read even when it failed, ending the batch's currency for its siblings; an edge refusing the read is unsupported, never a local read", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/graphql"
      ? {
          ok: true,
          answer: {
            status: 502,
            headers: {},
            body: SENTINEL,
            login: "mallory",
          },
        }
      : edgeDefault(request);
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  expect((await failure(github.issue(ISSUE))).kind).toBe("account");
  expect(github.isCurrent()).toBe(false);
  expect(sibling.isCurrent()).toBe(false);
  const sent = edge.length;
  // Even once the login is restored, nothing of the batch is sent again.
  answer = async (request) => edgeIssue(request, "acme/web");
  expect((await failure(github.issue(ISSUE))).kind).toBe("account");
  expect((await failure(sibling.issue(ISSUE))).kind).toBe("account");
  expect(edge).toHaveLength(sent);

  // A successful-looking answer under another login counts for nothing.
  answer = async (request) =>
    request.path === "/graphql"
      ? ok(issueState({ number: ISSUE }), "mallory")
      : edgeDefault(request);
  const second = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(second.issue(ISSUE))).kind).toBe("account");
  expect(second.isCurrent()).toBe(false);

  answer = async (request) =>
    request.path === "/graphql"
      ? { ok: false, code: "github_not_allowed" }
      : edgeDefault(request);
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(fresh.issue(ISSUE))).kind).toBe("unsupported");
  expect(fresh.isCurrent()).toBe(true);
  expect(calls).toEqual([]);
});

test("gateway: a login change on the lane seen by the issue read ends the proof even once the old login returns; the read stays unsent and a fresh batch proves again", async () => {
  await clientMode();
  answer = async (request) => edgeIssue(request, "acme/web");
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  const config = githubConfigForRepo("acme", "web")!;
  answer = async () => ok(user({ login: "mallory" }), "mallory");
  await githubRequest(config, "GET", "/user");
  const before = edge.length;
  expect((await failure(github.issue(ISSUE))).kind).toBe("changed");
  expect(edge).toHaveLength(before);
  // Another call answers under the proven login again: still ended.
  answer = async (request) => edgeIssue(request, "acme/web");
  await githubRequest(config, "GET", "/user");
  const restored = edge.length;
  expect((await failure(github.issue(ISSUE))).kind).toBe("changed");
  expect((await failure(sibling.issue(ISSUE))).kind).toBe("changed");
  expect(edge).toHaveLength(restored);
  const fresh = await watchGithubBatch().connect(
    { owner: "acme", repo: "web" },
    github.binding,
  );
  expect((await fresh.issue(ISSUE)).state).toBe("open");
});

test("gateway: a busy issue read is retried, guarded again with demand and the GraphQL budget, only while the route is current and the read still wanted", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let onBusy = (): void => {
    updateGithubSettings({ enabled: false });
  };
  answer = async (request) => {
    if (request.path !== "/graphql") return edgeDefault(request);
    reads += 1;
    if (reads === 1) {
      onBusy();
      return { ok: false, code: "github_busy" };
    }
    return edgeIssue(request, "acme/web");
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  const github = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(github.issue(ISSUE))).kind).toBe("changed");
  expect([reads, guards]).toEqual([1, 1]);

  updateGithubSettings({ enabled: true });
  reads = 0;
  guards = 0;
  let wanted = true;
  const gone = new Error("gone");
  onBusy = () => {
    wanted = false;
  };
  const again = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  const demand = () => {
    if (!wanted) throw gone;
  };
  expect(
    await again.issue(ISSUE, undefined, { demand }).catch((e: unknown) => e),
  ).toBe(gone);
  expect([reads, guards]).toEqual([1, 1]);

  reads = 0;
  guards = 0;
  onBusy = () => {};
  expect((await again.issue(ISSUE)).state).toBe("open");
  expect([reads, guards]).toEqual([2, 2]);
});

/* ----------------------------- issue comments ----------------------------- */

/**
 * The answer to {@link GITHUB_ISSUE_COMMENTS}: one page of `total` comments
 * of issue {@link ISSUE} of `repo`, 100 per page, authored as
 * {@link commentAuthor} writes them; `issue` replaces the issue node's
 * fields and `cursor` the page's continuation.
 */
function issueCommentsData(
  total: number,
  variables: Record<string, unknown>,
  over: {
    repo?: string;
    issue?: Record<string, unknown>;
    cursor?: string;
  } = {},
): Record<string, unknown> {
  const after = variables.after;
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const count = Math.max(0, Math.min(100, total - from));
  const more = from + count < total;
  const repo = over.repo ?? "acme/web";
  return {
    data: {
      repository: {
        nameWithOwner: repo,
        issueOrPullRequest: {
          __typename: "Issue",
          id: ISSUE_ID,
          number: variables.number,
          state: "OPEN",
          repository: { nameWithOwner: repo },
          comments: {
            totalCount: total,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? (over.cursor ?? `c${index + 1}`) : null,
            },
            nodes: Array.from({ length: count }, (_, i) => {
              const n = from + i + 1;
              return {
                fullDatabaseId: String(COMMENT_BASE + n),
                createdAt: COMMENT_AT,
                author: commentAuthor(n),
                body: SENTINEL,
              };
            }),
          },
          ...over.issue,
        },
      },
    },
  };
}

/**
 * Local GitHub whose issue {@link ISSUE} has `total` comments, answering the
 * list with {@link issueCommentsData} (or `listReply`), the state read with
 * {@link issueState} and the username read with `userReply`; a pull request
 * read or any other query is a 400.
 */
function localIssueComments(
  total = 101,
  listReply?: (variables: Record<string, unknown>) => Reply,
  userReply: () => Reply = () => ({ body: namedUser() }),
): void {
  reply = async (path, _signal, _url, body) => {
    if (path === "/user") return defaultReply(path);
    if (path !== "/graphql")
      return { status: 400, body: { message: SENTINEL } };
    const { query, variables } = body as GraphqlBody;
    if (query === GITHUB_ISSUE_COMMENTS)
      return listReply
        ? listReply(variables)
        : { body: issueCommentsData(total, variables) };
    if (query === GITHUB_ISSUE_STATE)
      return {
        body: issueState(
          variables,
          `${String(variables.owner)}/${String(variables.name)}`,
        ),
      };
    if (query === WATCH_USER) return userReply();
    return { status: 400, body: { message: SENTINEL } };
  };
}

const issueCommentPage = (after: string | null, owner = "acme") => ({
  query: GITHUB_ISSUE_COMMENTS,
  variables: { owner, name: "web", number: ISSUE, after },
});

const OPEN_ISSUE = { number: ISSUE, nodeId: ISSUE_ID, state: "open" };

test("local: an issue's comments are every page in order by its number and pinned node after the account proof, no pull request or separate issue read; the exact document and variables, POST, no redirect followed; the first page's state is observed once", async () => {
  localIssueComments(101);
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const observed: unknown[] = [];
  const comments = await github.issueComments(ISSUE, ISSUE_ID, {
    observe: (issue) => observed.push(issue),
  });
  expect(comments).toEqual(commentsOf(101));
  expect(JSON.stringify(comments)).not.toContain(SENTINEL);
  expect(observed).toEqual([OPEN_ISSUE]);
  expect(paths()).toEqual(["/user", "/graphql", "/graphql"]);
  const sent = graphqlCalls();
  expect(sent.map((call) => call.body)).toEqual([
    issueCommentPage(null),
    issueCommentPage("c1"),
  ]);
  for (const call of sent) {
    expect(edgeId(call.body)).toBe("graphql.query");
    expect([call.method, call.redirect, call.auth, call.ifNoneMatch]).toEqual([
      "POST",
      "manual",
      `Bearer ${TOKEN}`,
      null,
    ]);
  }
  // Read anew each time, a closed issue's included; an observer is optional.
  for (const [total, reads] of [
    [0, 1],
    [100, 1],
    [101, 2],
    [1_000, 10],
  ] as const) {
    localIssueComments(total, (variables) => ({
      body: issueCommentsData(total, variables, {
        issue: { state: "CLOSED" },
      }),
    }));
    const before = graphqlCalls().length;
    expect(await github.issueComments(ISSUE, ISSUE_ID)).toEqual(
      commentsOf(total),
    );
    expect([total, graphqlCalls().length - before]).toEqual([total, reads]);
  }
  // More than 1,000 refuse on the first page; its proven state still counts.
  localIssueComments(1_001);
  const before = graphqlCalls().length;
  const states: unknown[] = [];
  const error = await failure(
    github.issueComments(ISSUE, ISSUE_ID, {
      observe: (issue) => states.push(issue),
    }),
  );
  expect(error.kind).toBe("issueCommentLimit");
  expect(error.message).toBe(
    "This issue has more comments than a Watch can check (at most 1,000).",
  );
  expect(graphqlCalls().length - before).toBe(1);
  expect(states).toEqual([OPEN_ISSUE]);
  expect(github.isCurrent()).toBe(true);
});

test("an invalid issue number or pin is refused before any send and observes nothing", async () => {
  localIssueComments();
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const observe = () => {
    throw new Error("observed");
  };
  const cases: [unknown, unknown][] = [
    [0, ISSUE_ID],
    [-1, ISSUE_ID],
    [1.5, ISSUE_ID],
    [2_147_483_648, ISSUE_ID],
    [String(ISSUE), ISSUE_ID],
    [Number.NaN, ISSUE_ID],
    [ISSUE, undefined],
    [ISSUE, ""],
    [ISSUE, "I x"],
    [ISSUE, "I".repeat(257)],
    [ISSUE, 5],
    [ISSUE, null],
  ];
  for (const [number, pin] of cases) {
    const error = await failure(
      github.issueComments(number as number, pin as string, { observe }),
    );
    expect([number, pin, error.kind]).toEqual([number, pin, "invalidIssue"]);
  }
  expect(paths()).toEqual(["/user"]);
});

test("issue comment answers: each failure has a fixed kind with no later page; nothing is observed from a first page that does not prove the pinned issue, and a proven first page's state stays observed whatever later pages bring", async () => {
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  const later = (v: Record<string, unknown>) => v.after !== null;
  const data = (
    v: Record<string, unknown>,
    over: Parameters<typeof issueCommentsData>[2] = {},
    total = 101,
  ) => issueCommentsData(total, v, over);
  const cases: [
    string,
    (v: Record<string, unknown>) => Reply,
    WatchGithubErrorKind,
    number,
    number,
  ][] = [
    [
      "pull request",
      (v) => ({
        body: data(v, { issue: { __typename: "PullRequest", comments: null } }),
      }),
      "issuePullRequest",
      1,
      0,
    ],
    [
      "another root",
      (v) => ({ body: data(v, { repo: "acme/api" }) }),
      "issueEvidence",
      1,
      0,
    ],
    [
      "transferred",
      (v) => ({
        body: data(v, { issue: { repository: { nameWithOwner: "acme/new" } } }),
      }),
      "issueEvidence",
      1,
      0,
    ],
    [
      "another number",
      (v) => ({ body: data(v, { issue: { number: ISSUE + 1 } }) }),
      "issueEvidence",
      1,
      0,
    ],
    [
      "no state",
      (v) => ({ body: data(v, { issue: { state: null } }) }),
      "issueEvidence",
      1,
      0,
    ],
    [
      "replaced",
      (v) => ({ body: data(v, { issue: { id: "I_kwDOOther" } }) }),
      "issueReplaced",
      1,
      0,
    ],
    [
      "pin case",
      (v) => ({ body: data(v, { issue: { id: ISSUE_ID.toLowerCase() } }) }),
      "issueReplaced",
      1,
      0,
    ],
    [
      "partial data",
      (v) => ({
        body: { ...data(v), errors: [{ message: SENTINEL }] },
      }),
      "issueCommentEvidence",
      1,
      0,
    ],
    [
      "not found",
      () => ({
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: SENTINEL }],
        },
      }),
      "issueCommentEvidence",
      1,
      0,
    ],
    [
      "rate limited",
      (v) => ({
        body: { ...data(v), errors: [{ type: "RATE_LIMITED" }] },
      }),
      "throttled",
      1,
      0,
    ],
    [
      "not JSON",
      () => ({ body: `{${SENTINEL}` }),
      "issueCommentEvidence",
      1,
      0,
    ],
    [
      "202",
      (v) => ({ status: 202, body: data(v) }),
      "issueCommentEvidence",
      1,
      0,
    ],
    ["304", () => ({ status: 304 }), "failed", 1, 0],
    [
      "redirect",
      () => ({
        status: 301,
        headers: { location: "https://api.github.com/graphql2" },
      }),
      "failed",
      1,
      0,
    ],
    [
      "502",
      () => ({ status: 502, body: { message: SENTINEL } }),
      "failed",
      1,
      0,
    ],
    [
      "401",
      () => ({ status: 401, body: { message: SENTINEL } }),
      "denied",
      1,
      0,
    ],
    [
      "malformed first-page comment",
      (v) => {
        const body = data(v, {}, 150) as {
          data: {
            repository: {
              issueOrPullRequest: { comments: { nodes: unknown[] } };
            };
          };
        };
        if (!later(v))
          body.data.repository.issueOrPullRequest.comments.nodes[7] = {
            fullDatabaseId: "07",
            createdAt: COMMENT_AT,
            author: null,
          };
        return { body };
      },
      "issueCommentEvidence",
      1,
      1,
    ],
    [
      "later pull request",
      (v) => ({
        body: data(v, later(v) ? { issue: { __typename: "PullRequest" } } : {}),
      }),
      "issuePullRequest",
      2,
      1,
    ],
    [
      "later node",
      (v) => ({
        body: data(v, later(v) ? { issue: { id: "I_kwDOOther" } } : {}),
      }),
      "issueReplaced",
      2,
      1,
    ],
    [
      "later total",
      (v) => ({ body: data(v, {}, later(v) ? 102 : 101) }),
      "issueCommentEvidence",
      2,
      1,
    ],
    [
      "later cursor",
      (v) => ({ body: data(v, { cursor: "c1" }, 250) }),
      "issueCommentEvidence",
      2,
      1,
    ],
    [
      "later errors",
      (v) => ({
        body: {
          ...data(v),
          ...(later(v) ? { errors: [{ message: SENTINEL }] } : {}),
        },
      }),
      "issueCommentEvidence",
      2,
      1,
    ],
    [
      "later 502",
      (v) =>
        later(v)
          ? { status: 502, body: { message: SENTINEL } }
          : { body: data(v) },
      "failed",
      2,
      1,
    ],
  ];
  const outcomes = [];
  for (const [name, listReply] of cases) {
    localIssueComments(0, listReply);
    const before = graphqlCalls().length;
    const observed: unknown[] = [];
    const error = await failure(
      github.issueComments(ISSUE, ISSUE_ID, {
        observe: (issue) => observed.push(issue),
      }),
    );
    expect(error.message).not.toContain(SENTINEL);
    outcomes.push([
      name,
      error.kind,
      graphqlCalls().length - before,
      observed.length,
    ]);
  }
  expect(outcomes).toEqual(
    cases.map(([name, , kind, reads, observed]) => [
      name,
      kind,
      reads,
      observed,
    ]),
  );
  // A later page's other state is no failure and never observed.
  localIssueComments(0, (v) => ({
    body: data(v, later(v) ? { issue: { state: "CLOSED" } } : {}),
  }));
  const observed: unknown[] = [];
  expect(
    await github.issueComments(ISSUE, ISSUE_ID, {
      observe: (issue) => observed.push(issue),
    }),
  ).toHaveLength(101);
  expect(observed).toEqual([OPEN_ISSUE]);
  expect(paths().filter((path) => path !== "/graphql")).toEqual(["/user"]);
  expect(github.isCurrent()).toBe(true);
});

test("the first page's state reaches the caller before any later page is sent, only while the batch is current: a route change or cancellation as the first answer arrives observes nothing and sends no later page; an observer's throw arrives unchanged", async () => {
  const log: string[] = [];
  localIssueComments(250);
  const inner = reply;
  reply = async (path, signal, url, body) => {
    if (path === "/graphql")
      log.push(`send:${String((body as GraphqlBody).variables.after)}`);
    return inner(path, signal, url, body);
  };
  const github = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  await github.issueComments(ISSUE, ISSUE_ID, {
    observe: (issue) => log.push(`observe:${issue.state}`),
  });
  expect(log).toEqual(["send:null", "observe:open", "send:c1", "send:c2"]);

  // An observer's throw: unchanged, no later page, the batch still current.
  const stop = new Error("stop");
  const before = graphqlCalls().length;
  expect(
    await github
      .issueComments(ISSUE, ISSUE_ID, {
        observe: () => {
          throw stop;
        },
      })
      .catch((err: unknown) => err),
  ).toBe(stop);
  expect(graphqlCalls().length - before).toBe(1);
  expect(github.isCurrent()).toBe(true);

  // GitHub disabled while the first answer is in flight.
  for (const change of ["disable", "token", "abort"] as const) {
    updateGithubSettings({ enabled: true, token: TOKEN });
    deliverDespiteAbort = change === "abort";
    const controller = new AbortController();
    localIssueComments(250);
    const answer = reply;
    reply = async (path, signal, url, body) => {
      if (path === "/graphql") {
        if (change === "disable") updateGithubSettings({ enabled: false });
        if (change === "token") updateGithubSettings({ token: OTHER_TOKEN });
        if (change === "abort") controller.abort();
      }
      return answer(path, signal, url, body);
    };
    const batch = await watchGithubBatch({
      signal: controller.signal,
    }).connect({ owner: "acme", repo: "web" });
    const sent = graphqlCalls().length;
    const observed: unknown[] = [];
    const error = await failure(
      batch.issueComments(ISSUE, ISSUE_ID, {
        observe: (issue) => observed.push(issue),
      }),
    );
    expect([change, error.kind]).toEqual([
      change,
      change === "abort" ? "aborted" : "changed",
    ]);
    expect([change, graphqlCalls().length - sent, observed]).toEqual([
      change,
      1,
      [],
    ]);
  }
});

test("demand and beforeDispatch guard every issue comment page with the GraphQL budget: withdrawn before the list or between pages, the page and every later one stay unsent, the caller's error arrives unchanged and a first page already answered keeps its observed state", async () => {
  localIssueComments(250);
  const kinds: string[] = [];
  let graphqlSends = Infinity;
  const stop = new Error("cooldown");
  const github = await watchGithubBatch({
    beforeDispatch: (_budget, kind) => {
      kinds.push(kind);
      if (kind === "graphql" && graphqlSends-- <= 0) throw stop;
    },
  }).connect({ owner: "acme", repo: "web" });
  const gone = new Error("gone");
  for (const allowedPages of [0, 1, 2]) {
    const before = graphqlCalls().length;
    const observed: unknown[] = [];
    const result = await github
      .issueComments(ISSUE, ISSUE_ID, {
        demand: () => {
          if (graphqlCalls().length - before >= allowedPages) throw gone;
        },
        observe: (issue) => observed.push(issue),
      })
      .catch((err: unknown) => err);
    expect([allowedPages, result]).toEqual([allowedPages, gone]);
    expect(graphqlCalls().length - before).toBe(allowedPages);
    expect(observed).toHaveLength(allowedPages > 0 ? 1 : 0);
  }
  expect(kinds).toEqual(["core", "graphql", "graphql", "graphql"]);

  // beforeDispatch's throw leaves the page and every later one unsent.
  graphqlSends = 1;
  const before = graphqlCalls().length;
  const observed: unknown[] = [];
  expect(
    await github
      .issueComments(ISSUE, ISSUE_ID, {
        observe: (issue) => observed.push(issue),
      })
      .catch((err: unknown) => err),
  ).toBe(stop);
  expect(graphqlCalls().length - before).toBe(1);
  expect(observed).toEqual([OPEN_ISSUE]);
  expect(github.isCurrent()).toBe(true);
});

test("a GraphQL cooldown holds the next issue comment page, never a REST one; a page answer already in flight still counts", async () => {
  // Its own token: an earlier test's GraphQL window stays recorded for
  // the shared one.
  updateGithubSettings({ enabled: true, token: "fake-watch-token-0003" });
  const reset = Math.floor(Date.now() / 1_000) + 600;
  localIssueComments(0, (variables) => ({
    body: issueCommentsData(150, variables),
    headers:
      variables.after === null
        ? {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
            "x-ratelimit-resource": "graphql",
          }
        : {},
  }));
  const guard = githubWatchDispatchGuard(Date.now);
  const github = await watchGithubBatch({ beforeDispatch: guard }).connect({
    owner: "acme",
    repo: "web",
  });
  const observed: unknown[] = [];
  const held = await github
    .issueComments(ISSUE, ISSUE_ID, {
      observe: (issue) => observed.push(issue),
    })
    .catch((err: unknown) => err);
  expect(held).toBeInstanceOf(GithubWatchHold);
  expect((held as GithubWatchHold).until).toBe(reset * 1_000);
  expect(graphqlCalls()).toHaveLength(1);
  expect(observed).toEqual([OPEN_ISSUE]);
  await watchGithubBatch({ beforeDispatch: guard }).connect({
    owner: "acme",
    repo: "web",
  });
  expect(paths().filter((path) => path === "/user")).toHaveLength(2);
});

test("an issue this batch proved authorizes a username read for an issue Watch's creation: one exact username read, no pull request; a copy, an edit, another batch's or repository's issue and an observed state are refused before any send", async () => {
  localIssueComments(3);
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  const issue = await github.issue(ISSUE);
  expect(await github.userAccountId(issue, NAMED)).toBe(NAMED_ID);
  // A pinned proof is a handle too.
  const pinned = await github.issue(ISSUE, ISSUE_ID);
  expect(await github.userAccountId(pinned, NAMED)).toBe(NAMED_ID);
  expect(paths()).toEqual([
    "/user",
    "/graphql",
    "/graphql",
    "/graphql",
    "/graphql",
  ]);
  expect(graphqlCalls().map((call) => call.body)).toEqual([
    {
      query: GITHUB_ISSUE_STATE,
      variables: { owner: "acme", name: "web", number: ISSUE },
    },
    { query: WATCH_USER, variables: { login: NAMED } },
    {
      query: GITHUB_ISSUE_STATE,
      variables: { owner: "acme", name: "web", number: ISSUE },
    },
    { query: WATCH_USER, variables: { login: NAMED } },
  ]);
  expect(edgeId(graphqlCalls()[1]!.body)).toBe("graphql.watchUser");

  const observed: GithubIssueObservation[] = [];
  await github.issueComments(ISSUE, ISSUE_ID, {
    observe: (seen) => observed.push(seen),
  });
  const foreign = await (
    await watchGithubBatch().connect({ owner: "acme", repo: "web" })
  ).issue(ISSUE);
  const apiIssue = await sibling.issue(ISSUE);
  const before = calls.length;
  const invalid = [
    github.userAccountId({ ...issue }, NAMED),
    github.userAccountId(
      { number: ISSUE, nodeId: ISSUE_ID, state: "open" },
      NAMED,
    ),
    github.userAccountId(observed[0]!, NAMED),
    github.userAccountId(foreign, NAMED),
    github.userAccountId(apiIssue, NAMED),
    sibling.userAccountId(issue, NAMED),
    // An unproven issue stays invalid, whatever the name.
    github.userAccountId({ ...issue }, ""),
    // An issue is no pull request for any pull request read.
    github.pullRequestComments(issue as unknown as GithubPullRequestLifecycle),
    github.reviewThreadOf(issue as unknown as GithubPullRequestLifecycle, 1),
  ];
  for (const promise of invalid)
    expect((await failure(promise)).kind).toBe("invalid");
  for (const login of ["", "-ada", "@ada", "a".repeat(40), "Kelvin", 42]) {
    const error = await failure(github.userAccountId(issue, login as string));
    expect([login, error.kind]).toEqual([login, "invalidUser"]);
  }
  expect(calls).toHaveLength(before);

  // A caller's later edit of the proven issue changes nothing it sends.
  Object.assign(issue, { number: 8, nodeId: "I_other", state: "closed" });
  expect(await sibling.userAccountId(apiIssue, NAMED)).toBe(NAMED_ID);
  expect(await github.userAccountId(issue, NAMED)).toBe(NAMED_ID);
  // The checking account itself is refused as such.
  localIssueComments(3, undefined, () => ({
    body: namedUser({ databaseId: 42 }),
  }));
  expect((await failure(github.userAccountId(issue, NAMED))).kind).toBe(
    "userSelf",
  );
  // Only the two batches' account proofs: no pull request read.
  expect(paths().filter((path) => path !== "/graphql")).toEqual([
    "/user",
    "/user",
  ]);
  expect(github.isCurrent()).toBe(true);
});

/** The fake edge answering the issue comment Watch's reads for `repo`. */
function edgeIssueComments(
  request: GithubGatewayRequest,
  repo: string,
  headers: Record<string, string> = {},
  userBody: unknown = namedUser(),
): RemoteGithubResult {
  if (request.path !== "/graphql") return edgeDefault(request);
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  const { query, variables } = request.body as GraphqlBody;
  if (query === GITHUB_ISSUE_COMMENTS)
    return ok(issueCommentsData(101, variables, { repo }), login, headers);
  if (query === GITHUB_ISSUE_STATE)
    return ok(issueState(variables, repo), login, headers);
  if (query === WATCH_USER) return ok(userBody, login, headers);
  return {
    ok: true,
    answer: { status: 400, headers: {}, body: SENTINEL, login },
  };
}

test.each(["app", "pat"] as const)(
  "gateway (%s lane): the issue comment pages and the issue-proven username read go through the edge's allowlist as the exact documents, never tagged and never falling back; self is the lane's account; the lane's GraphQL budget is its own",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const reset = String(Math.floor(Date.now() / 1_000) + 600);
    let userBody: unknown = namedUser();
    answer = async (request) =>
      edgeIssueComments(
        request,
        `${owner}/web`,
        {
          "x-ratelimit-remaining": lane === "pat" ? "4321" : "4999",
          "x-ratelimit-reset": reset,
          "x-ratelimit-resource": "graphql",
        },
        userBody,
      );
    const github = await watchGithubBatch().connect({ owner, repo: "web" });
    const issue = await github.issue(ISSUE);
    expect(await github.userAccountId(issue, NAMED)).toBe(NAMED_ID);
    userBody = namedUser({ databaseId: lane === "pat" ? 77 : 42 });
    expect((await failure(github.userAccountId(issue, NAMED))).kind).toBe(
      "userSelf",
    );
    const observed: unknown[] = [];
    expect(
      await github.issueComments(ISSUE, issue.nodeId, {
        observe: (seen) => observed.push(seen),
      }),
    ).toEqual(commentsOf(101));
    expect(observed).toEqual([OPEN_ISSUE]);
    const sent = edge.filter((request) => request.path === "/graphql");
    expect(sent.map((request) => request.body)).toEqual([
      {
        query: GITHUB_ISSUE_STATE,
        variables: { owner, name: "web", number: ISSUE },
      },
      { query: WATCH_USER, variables: { login: NAMED } },
      { query: WATCH_USER, variables: { login: NAMED } },
      issueCommentPage(null, owner),
      issueCommentPage("c1", owner),
    ]);
    expect(sent.map((request) => edgeId(request.body))).toEqual([
      "graphql.query",
      "graphql.watchUser",
      "graphql.watchUser",
      "graphql.query",
      "graphql.query",
    ]);
    for (const request of sent) {
      expect(request.method).toBe("POST");
      expect(request.query).toEqual({});
      expect(request).not.toHaveProperty("tool");
      expect(request).not.toHaveProperty("ifNoneMatch");
      expect(request.credential).toBe(lane === "pat" ? "pat" : undefined);
    }
    // Only the proof and these reads: no pull request read.
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      ...sent.map(() => "/graphql"),
    ]);
    expect(
      githubGraphqlRateLimit(githubConfigForRepo(owner, "web")!)?.remaining,
    ).toBe(lane === "pat" ? 4321 : 4999);
    expect(calls).toEqual([]);
    expect(github.isCurrent()).toBe(true);
  },
);

test("gateway: an issue comment page under another login refuses the list even when it failed, observing nothing and ending the batch's currency for its siblings; an edge refusing the read is unsupported, never a local read", async () => {
  await clientMode();
  answer = async (request) =>
    request.path === "/graphql"
      ? {
          ok: true,
          answer: {
            status: 502,
            headers: {},
            body: SENTINEL,
            login: "mallory",
          },
        }
      : edgeDefault(request);
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  const observed: unknown[] = [];
  const observe = (issue: unknown) => observed.push(issue);
  expect(
    (await failure(github.issueComments(ISSUE, ISSUE_ID, { observe }))).kind,
  ).toBe("account");
  expect(github.isCurrent()).toBe(false);
  expect(sibling.isCurrent()).toBe(false);
  const sent = edge.length;
  answer = async (request) => edgeIssueComments(request, "acme/web");
  expect(
    (await failure(github.issueComments(ISSUE, ISSUE_ID, { observe }))).kind,
  ).toBe("account");
  expect(
    (await failure(sibling.issueComments(ISSUE, ISSUE_ID, { observe }))).kind,
  ).toBe("account");
  expect(edge).toHaveLength(sent);

  // A successful-looking first page under another login proves no state.
  answer = async (request) =>
    request.path === "/graphql"
      ? ok(issueCommentsData(101, { number: ISSUE, after: null }), "mallory")
      : edgeDefault(request);
  const second = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect(
    (await failure(second.issueComments(ISSUE, ISSUE_ID, { observe }))).kind,
  ).toBe("account");
  expect(second.isCurrent()).toBe(false);
  expect(observed).toEqual([]);

  answer = async (request) =>
    request.path === "/graphql"
      ? { ok: false, code: "github_not_allowed" }
      : edgeDefault(request);
  const fresh = await watchGithubBatch().connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(fresh.issueComments(ISSUE, ISSUE_ID))).kind).toBe(
    "unsupported",
  );
  expect(fresh.isCurrent()).toBe(true);
  expect(calls).toEqual([]);
});

test("gateway: a busy issue comment page is retried, guarded again with demand and the GraphQL budget, only while the route is current and the list still wanted; the state is observed once", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let onBusy = (): void => {
    updateGithubSettings({ enabled: false });
  };
  answer = async (request) => {
    if (request.path !== "/graphql") return edgeDefault(request);
    reads += 1;
    if (reads === 1) {
      onBusy();
      return { ok: false, code: "github_busy" };
    }
    return edgeIssueComments(request, "acme/web");
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  const github = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  expect((await failure(github.issueComments(ISSUE, ISSUE_ID))).kind).toBe(
    "changed",
  );
  expect([reads, guards]).toEqual([1, 1]);

  updateGithubSettings({ enabled: true });
  reads = 0;
  guards = 0;
  let wanted = true;
  const gone = new Error("gone");
  onBusy = () => {
    wanted = false;
  };
  const again = await watchGithubBatch(options).connect({
    owner: "acme",
    repo: "web",
  });
  const demand = () => {
    if (!wanted) throw gone;
  };
  const observed: unknown[] = [];
  const observe = (issue: unknown) => observed.push(issue);
  expect(
    await again
      .issueComments(ISSUE, ISSUE_ID, { demand, observe })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect([reads, guards, observed.length]).toEqual([1, 1, 0]);

  reads = 0;
  guards = 0;
  onBusy = () => {};
  expect(
    await again.issueComments(ISSUE, ISSUE_ID, { demand: () => {}, observe }),
  ).toHaveLength(101);
  // The busy first page, its retry and the second page.
  expect([reads, guards]).toEqual([3, 3]);
  expect(observed).toEqual([OPEN_ISSUE]);
});

test.each(
  (["demand", "disable", "cooldown", "abort", "login"] as const).flatMap(
    (change) => (["first", "later"] as const).map((page) => [change, page]),
  ),
)(
  "gateway: a %s while the %s issue comment page is queued leaves it and every later page unsent",
  async (change, page) => {
    await clientMode({ inFlight: 1 });
    answer = async (request) => edgeIssueComments(request, "acme/web");
    const controller = new AbortController();
    let allowed = true;
    let wanted = true;
    const stop = new Error("cooldown");
    const gone = new Error("unwanted");
    const github = await watchGithubBatch({
      signal: controller.signal,
      beforeDispatch: () => {
        if (!allowed) throw stop;
      },
    }).connect({ owner: "acme", repo: "web" });
    const heldLogin = change === "login" ? "mallory" : "octo";
    let holding: ReturnType<typeof holdTheSlot> | undefined;
    if (page === "first") holding = holdTheSlot(heldLogin);
    const slotFirst = page === "first" ? await holding! : undefined;
    const observed: unknown[] = [];
    const reading = github
      .issueComments(ISSUE, ISSUE_ID, {
        demand: () => {
          if (!wanted) throw gone;
        },
        // Takes the slot right after the first answer: the second page
        // queues behind it.
        observe: (issue) => {
          observed.push(issue);
          if (page === "later") holding = holdTheSlot(heldLogin);
        },
      })
      .catch((err: unknown) => err);
    await vi.waitFor(() => expect(holding).toBeDefined());
    const slot = slotFirst ?? (await holding!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (change === "demand") wanted = false;
    if (change === "disable") updateGithubSettings({ enabled: false });
    if (change === "cooldown") allowed = false;
    if (change === "abort") controller.abort();
    slot.release();
    await slot.done;
    const result = await reading;
    expect(edge.map((request) => request.path)).toEqual(
      page === "first"
        ? ["/user", "/repos/acme/hold"]
        : ["/user", "/graphql", "/repos/acme/hold"],
    );
    expect(observed).toHaveLength(page === "first" ? 0 : 1);
    if (change === "demand") expect(result).toBe(gone);
    else if (change === "cooldown") expect(result).toBe(stop);
    else
      expect((result as WatchGithubError).kind).toBe(
        change === "abort" ? "aborted" : "changed",
      );
  },
);
