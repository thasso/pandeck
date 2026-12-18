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
import { githubRequest, type GithubGatewayRequest } from "../githubClient.ts";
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
  type WatchGithubBinding,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";

const TOKEN = "fake-watch-token-0001";
const OTHER_TOKEN = "fake-watch-token-0002";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Every local request: path, its bearer token, its conditional header. */
let calls: { path: string; auth: string | null; ifNoneMatch: string | null }[];
let reply: (path: string, signal: AbortSignal | undefined) => Promise<Reply>;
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
        typeof answer.body === "string"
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
