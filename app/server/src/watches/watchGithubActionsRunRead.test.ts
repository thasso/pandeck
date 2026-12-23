/**
 * A workflow run read (`githubActionsRun` in `gitHosting.ts`, guarded by
 * `actionsRun` in `watchGithub.ts`): one REST core GET of exactly one run on
 * the enabled integration's own route after the account proof, guarded at
 * every physical send by currency, the caller's demand and the core budget,
 * checked against the proven login, proving exactly that run and, with pins,
 * that exact run and repository node. Failures carry fixed texts. Nothing is
 * shared or kept between calls. Synthetic local HTTP (a stubbed `fetch`) and
 * a fake gateway link only; no live GitHub, no credentials.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "../gateway/clientMethods.ts";
import { matchGithubApi } from "../gateway/githubApi.ts";
import { githubActionsRun } from "../gitHosting.ts";
import { GithubActionsRunRefusal } from "../githubActionsRunEvidence.ts";
import {
  GithubPrincipalChanged,
  githubAnswerIsFrom,
  githubRequest,
  type GithubGatewayRequest,
} from "../githubClient.ts";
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
  type WatchGithubErrorKind,
} from "./watchGithub.ts";
import {
  githubWatchDispatchGuard,
  noteGithubWatchThrottle,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";

const TOKEN = "fake-watch-token-run-0001";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const RUN = 51288089270;
const RUN_PATH = `/repos/acme/web/actions/runs/${RUN}`;
const RUN_NODE = "WFR_kwLOAbCdEf8AAAAL8d2xKw";
const REPO_NODE = "R_kgDOAbCdEf";
const PINS = {
  nodeId: RUN_NODE,
  repositoryId: 41,
  repositoryNodeId: REPO_NODE,
};

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

let calls: {
  path: string;
  auth: string | null;
  ifNoneMatch: string | null;
  method: string;
  redirect: RequestRedirect | undefined;
}[];
let reply: (path: string, signal: AbortSignal | undefined) => Promise<Reply>;
let handle: RemoteGithubHandle | undefined;

const user = (over: Record<string, unknown> = {}) => ({
  id: 42,
  login: "Octo",
  name: SENTINEL,
  ...over,
});

/** GitHub's run answer for `owner/repo` run {@link RUN}, completed failure. */
function runBody(
  over: Record<string, unknown> = {},
  fullName = "acme/web",
): Record<string, unknown> {
  return {
    id: RUN,
    node_id: RUN_NODE,
    name: SENTINEL,
    display_title: SENTINEL,
    head_branch: SENTINEL,
    status: "completed",
    conclusion: "failure",
    run_attempt: 2,
    html_url: `https://github.com/${fullName}/actions/runs/${RUN}`,
    jobs_url: `https://api.github.com/${SENTINEL}`,
    actor: { login: SENTINEL },
    repository: { id: 41, node_id: REPO_NODE, full_name: fullName },
    head_repository: { id: 99, node_id: "R_fork", full_name: "fork/web" },
    ...over,
  };
}

const COMPLETED = {
  runId: RUN,
  nodeId: RUN_NODE,
  repositoryId: 41,
  repositoryNodeId: REPO_NODE,
  attempt: 2,
  status: "completed",
  conclusion: "failure",
} as const;

function defaultReply(path: string): Reply {
  if (path === "/user") return { body: user() };
  const run = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)$/.exec(path);
  if (run) return { body: runBody({}, `${run[1]}/${run[2]}`) };
  return { status: 400, body: { message: SENTINEL } };
}

beforeEach(() => {
  calls = [];
  resetGithubWatchCooldown();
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
        method: init?.method ?? "GET",
        redirect: init?.redirect,
      });
      const signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      const answer = await reply(url.pathname, signal);
      signal?.throwIfAborted();
      const status = answer.status ?? 200;
      return new Response(
        status === 304 || status === 204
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
  resetGithubWatchCooldown();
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
    for (const secret of [SENTINEL, TOKEN, RUN_NODE, REPO_NODE, String(RUN)])
      expect(error.message).not.toContain(secret);
    return error;
  }
  throw new Error("expected a WatchGithubError");
}

/** Whether a read resolved, or which kind (or own error) it failed with. */
const settle = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      error: error instanceof WatchGithubError ? error.kind : error,
    }),
  );

const paths = () => calls.map((call) => call.path);
const runCalls = () => calls.filter((call) => call.path.includes("/actions/"));

/** The id the edge's allowlist gives a request a client sends. */
const edgeIdOf = (request: {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
}) =>
  matchGithubApi(
    decodeGithubApiRequest(encodeClientMessage({ query: {}, ...request })),
  )?.id;

const connect = (
  owner = "acme",
  repo = "web",
  options: Parameters<typeof watchGithubBatch>[0] = {},
) => watchGithubBatch(options).connect({ owner, repo });

/* ------------------------------ local reads ------------------------------ */

test("local: one exact GET of the run after the account proof, no query, no redirect followed, no ETag on a first read; only the IDs, attempt, status and label kept; a fresh read each call", async () => {
  const github = await connect();
  const run = await github.actionsRun(RUN);
  expect(run).toEqual(COMPLETED);
  expect(JSON.stringify(run)).not.toContain(SENTINEL);
  expect(JSON.stringify(run)).not.toContain("fork");
  expect(paths()).toEqual(["/user", RUN_PATH]);
  const [, call] = calls;
  expect([call!.method, call!.redirect, call!.auth, call!.ifNoneMatch]).toEqual(
    ["GET", "manual", `Bearer ${TOKEN}`, null],
  );
  expect(edgeIdOf({ method: "GET", path: RUN_PATH })).toBe("actions.run");
  const again = await github.actionsRun(RUN, PINS);
  expect(again).toEqual(run);
  expect(again).not.toBe(run);
  expect(paths()).toEqual(["/user", RUN_PATH, RUN_PATH]);
  expect(github.isCurrent()).toBe(true);
});

test("local: the entered spelling is sent as is and GitHub's other case is accepted; a waiting run is returned as waiting with its attempt", async () => {
  reply = async (path) =>
    path === "/user"
      ? defaultReply(path)
      : {
          body: runBody(
            { status: "in_progress", conclusion: null, run_attempt: 3 },
            "acme/web",
          ),
        };
  const github = await connect("Acme", "WEB");
  expect(await github.actionsRun(RUN)).toEqual({
    runId: RUN,
    nodeId: RUN_NODE,
    repositoryId: 41,
    repositoryNodeId: REPO_NODE,
    attempt: 3,
    status: "waiting",
  });
  expect(paths()).toEqual(["/user", `/repos/Acme/WEB/actions/runs/${RUN}`]);
});

test("a malformed run ID or pins is invalidRun before any send; mismatched pins are runReplaced after the one read, never retargeted", async () => {
  const github = await connect();
  calls = [];
  for (const id of [0, -1, 1.5, 1_000_000_000_000, Number.NaN, "7"])
    expect((await failure(github.actionsRun(id as number))).kind).toBe(
      "invalidRun",
    );
  for (const pins of [
    {},
    { ...PINS, nodeId: "" },
    { ...PINS, nodeId: "W 1" },
    { ...PINS, repositoryId: 0 },
    { ...PINS, extra: true },
    null,
  ])
    expect(
      (await failure(github.actionsRun(RUN, pins as typeof PINS))).kind,
    ).toBe("invalidRun");
  expect(calls).toEqual([]);
  for (const pins of [
    { ...PINS, nodeId: "WFR_other" },
    { ...PINS, repositoryId: 7 },
    { ...PINS, repositoryNodeId: "R_other" },
  ]) {
    calls = [];
    expect((await failure(github.actionsRun(RUN, pins))).kind).toBe(
      "runReplaced",
    );
    expect(paths()).toEqual([RUN_PATH]);
  }
});

test("answers that prove nothing each fail with a fixed kind after exactly one send, with no other read: hidden, denied, redirected, odd statuses, next links, malformed and wrong identities", async () => {
  const wrong = (over: Record<string, unknown>, fullName = "acme/web") => ({
    body: runBody(over, fullName),
  });
  const cases: [string, Reply, WatchGithubErrorKind][] = [
    ["a hidden run (404)", { status: 404, body: SENTINEL }, "runNotFound"],
    ["a 401", { status: 401, body: SENTINEL }, "denied"],
    ["a plain 403", { status: 403, body: SENTINEL }, "denied"],
    [
      "a 301 to the moved repository",
      {
        status: 301,
        headers: {
          location: `https://api.github.com/repositories/41/${SENTINEL}`,
        },
      },
      "failed",
    ],
    [
      "a 302 elsewhere",
      { status: 302, headers: { location: "https://example.test/x" } },
      "failed",
    ],
    ["a 502", { status: 502, body: SENTINEL }, "failed"],
    ["a 410", { status: 410, body: SENTINEL }, "failed"],
    ["a 202", { status: 202, body: runBody() }, "runEvidence"],
    ["a 203", { status: 203, body: runBody() }, "runEvidence"],
    ["a 204", { status: 204 }, "runEvidence"],
    [
      "a next link",
      {
        body: runBody(),
        headers: { link: `<https://api.github.com/x?page=2>; rel="next"` },
      },
      "runEvidence",
    ],
    [
      "an unquoted next relation",
      { body: runBody(), headers: { link: "<https://x.test/2>; rel=next" } },
      "runEvidence",
    ],
    ["not JSON", { body: `{${SENTINEL}` }, "runEvidence"],
    ["an empty body", { body: "" }, "runEvidence"],
    ["a list", { body: [runBody()] }, "runEvidence"],
    ["another run", wrong({ id: RUN + 1 }), "runEvidence"],
    ["another repository", wrong({}, "acme/api"), "runEvidence"],
    ["the fork's repository", wrong({}, "fork/web"), "runEvidence"],
    ["a missing run node", wrong({ node_id: undefined }), "runEvidence"],
    [
      "a missing repository node",
      wrong({ repository: { id: 41, full_name: "acme/web" } }),
      "runEvidence",
    ],
    [
      "a link to another place",
      wrong({ html_url: `https://github.com/acme/web/${SENTINEL}` }),
      "runEvidence",
    ],
    ["no attempt", wrong({ run_attempt: null }), "runEvidence"],
    ["an unknown status", wrong({ status: SENTINEL }), "runEvidence"],
    ["a seeded conclusion", wrong({ conclusion: SENTINEL }), "runEvidence"],
    [
      "waiting with a conclusion",
      wrong({ status: "queued", conclusion: "success" }),
      "runEvidence",
    ],
    [
      "no conclusion field",
      {
        body: (({ conclusion: _c, ...rest }) => rest)(
          runBody() as { conclusion: unknown },
        ),
      },
      "runEvidence",
    ],
  ];
  for (const [name, answer, kind] of cases) {
    calls = [];
    reply = async (path) => (path === "/user" ? defaultReply(path) : answer);
    const github = await connect();
    const error = await failure(github.actionsRun(RUN));
    expect([name, error.kind, paths()]).toEqual([
      name,
      kind,
      ["/user", RUN_PATH],
    ]);
    expect(calls[1]!.redirect).toBe("manual");
  }
});

test("rate limits: a 429 and a rate-limited 403 are throttles keeping GitHub's deadline; a 403 with a whole-zero remainder and no reset has none, so the cooldown fallback applies", async () => {
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  const cases: [string, Reply, number | undefined][] = [
    [
      "a 429 with Retry-After",
      { status: 429, headers: { "retry-after": "120" } },
      -1,
    ],
    [
      "a 403 with an exhausted window",
      {
        status: 403,
        body: "Forbidden",
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        },
      },
      reset * 1_000,
    ],
    [
      "a 403 with zero left and no reset",
      {
        status: 403,
        body: "Forbidden",
        headers: { "x-ratelimit-remaining": "0" },
      },
      undefined,
    ],
    [
      "a 403 naming a rate limit",
      { status: 403, body: { message: "API rate limit exceeded" } },
      undefined,
    ],
  ];
  let principal = 0;
  for (const [name, answer, retryAt] of cases) {
    principal += 1;
    updateGithubSettings({
      enabled: true,
      token: `${TOKEN}-rate-${principal}`,
    });
    calls = [];
    reply = async (path) => (path === "/user" ? defaultReply(path) : answer);
    const github = await connect();
    const before = Date.now();
    const error = await failure(github.actionsRun(RUN));
    expect([name, error.kind, runCalls().length]).toEqual([
      name,
      "throttled",
      1,
    ]);
    if (retryAt === -1) {
      expect(error.retryAt).toBeGreaterThanOrEqual(before + 119_000);
      expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 120_000);
    } else expect([name, error.retryAt]).toEqual([name, retryAt]);
  }
  // The shared Watch cooldown takes a deadline-free throttle's fallback,
  // and holds the next run read before it leaves.
  updateGithubSettings({ enabled: true, token: `${TOKEN}-rate-hold` });
  reply = async (path) =>
    path === "/user"
      ? defaultReply(path)
      : {
          status: 403,
          body: "Forbidden",
          headers: { "x-ratelimit-remaining": "0" },
        };
  const at = Date.now();
  const guarded = await connect("acme", "web", {
    beforeDispatch: githubWatchDispatchGuard(() => at + 1),
  });
  const error = await failure(guarded.actionsRun(RUN));
  expect(noteGithubWatchThrottle(error, at)).toBe(at + 15 * 60_000);
  calls = [];
  reply = async (path) => defaultReply(path);
  const held = await settle(guarded.actionsRun(RUN));
  expect(held).toHaveProperty("error.until", at + 15 * 60_000);
  expect(calls).toEqual([]);
});

test("demand and beforeDispatch guard the physical send with the core budget; refused before or at the send, nothing leaves and the caller's error arrives unchanged", async () => {
  const resources: string[] = [];
  const github = await connect("acme", "web", {
    beforeDispatch: (_budget, resource) => resources.push(resource),
  });
  expect(resources).toEqual(["core"]);
  await github.actionsRun(RUN);
  expect(resources).toEqual(["core", "core"]);

  calls = [];
  const gone = new Error("gone");
  expect(
    await github
      .actionsRun(RUN, undefined, {
        demand: () => {
          throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect(calls).toEqual([]);

  // Wanted at the pre-check, withdrawn by the send.
  let checks = 0;
  expect(
    await github
      .actionsRun(RUN, undefined, {
        demand: () => {
          checks += 1;
          if (checks > 1) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect(calls).toEqual([]);

  const hold = new Error("cooling down");
  let holding = false;
  const held = await connect("acme", "web", {
    beforeDispatch: () => {
      if (holding) throw hold;
    },
  });
  holding = true;
  calls = [];
  expect(await held.actionsRun(RUN).catch((e: unknown) => e)).toBe(hold);
  expect(calls).toEqual([]);
});

test("the core reserve holds the run read before it leaves; the budget passed is the route's REST one", async () => {
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  updateGithubSettings({ enabled: true, token: `${TOKEN}-reserve` });
  reply = async (path) =>
    path === "/user"
      ? {
          body: user(),
          headers: {
            "x-ratelimit-remaining": "499",
            "x-ratelimit-reset": String(reset),
            "x-ratelimit-resource": "core",
          },
        }
      : defaultReply(path);
  const budgets: unknown[] = [];
  const guard = githubWatchDispatchGuard(() => Date.now());
  const github = await connect("acme", "web", {
    beforeDispatch: (budget, resource) => {
      budgets.push([budget, resource]);
      guard(budget, resource);
    },
  });
  calls = [];
  const held = await settle(github.actionsRun(RUN));
  expect(held).toHaveProperty("error.until", reset * 1_000);
  expect(budgets.at(-1)).toEqual([
    { remaining: 499, resetAt: reset * 1_000 },
    "core",
  ]);
  expect(calls).toEqual([]);
});

test("a cancelled batch fails as aborted; a read that times out fails as failed with no second send; the read is bounded to 15 seconds", async () => {
  const controller = new AbortController();
  const github = await connect("acme", "web", { signal: controller.signal });
  calls = [];
  const sent = deferred();
  reply = async (_path, signal) => {
    sent.resolve();
    await new Promise((_resolve, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason as Error)),
    );
    return {};
  };
  const pending = github.actionsRun(RUN);
  await sent.promise;
  controller.abort();
  expect((await failure(pending)).kind).toBe("aborted");
  expect(runCalls()).toHaveLength(1);

  const timeouts: number[] = [];
  const fire = new AbortController();
  const original = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    timeouts.push(ms);
    return ms === 15_000 ? fire.signal : original(ms);
  });
  reply = async (path) => defaultReply(path);
  const fresh = await connect();
  calls = [];
  const timeoutSent = deferred();
  reply = async (_path, signal) => {
    timeoutSent.resolve();
    await new Promise((_resolve, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason as Error)),
    );
    return {};
  };
  timeouts.length = 0;
  const timing = fresh.actionsRun(RUN);
  await timeoutSent.promise;
  expect(timeouts).toEqual([15_000]);
  fire.abort(new DOMException("timed out", "TimeoutError"));
  expect((await failure(timing)).kind).toBe("failed");
  expect(runCalls()).toHaveLength(1);
  expect(fresh.isCurrent()).toBe(true);
});

test("local revalidation: an unchanged run is served from the same principal's ETag and proven again; a cached answer that never proved the run still proves nothing", async () => {
  updateGithubSettings({ enabled: true, token: `${TOKEN}-etag-1` });
  let next: Reply = {
    body: runBody({ status: "queued", conclusion: null }),
    headers: { etag: '"v1"' },
  };
  reply = async (path) => (path === "/user" ? defaultReply(path) : next);
  const github = await connect();
  const first = await github.actionsRun(RUN);
  expect(first).toMatchObject({ status: "waiting", attempt: 2 });
  next = { status: 304, headers: { etag: '"v1"' } };
  expect(await github.actionsRun(RUN)).toEqual(first);
  expect(runCalls().map((call) => call.ifNoneMatch)).toEqual([null, '"v1"']);

  updateGithubSettings({ enabled: true, token: `${TOKEN}-etag-2` });
  calls = [];
  next = {
    body: runBody({ status: "paused", conclusion: null }),
    headers: { etag: '"bad"' },
  };
  const damaged = await connect();
  expect((await failure(damaged.actionsRun(RUN))).kind).toBe("runEvidence");
  next = { status: 304, headers: { etag: '"bad"' } };
  expect((await failure(damaged.actionsRun(RUN))).kind).toBe("runEvidence");
  expect(runCalls().map((call) => call.ifNoneMatch)).toEqual([null, '"bad"']);
});

test("the provider read alone: a locator outside the grammar or range is refused before any send; another principal's answer is refused as account", async () => {
  const config = githubConfigForRepo("acme", "web")!;
  const options = {
    answeredBy: (principal: string) =>
      githubAnswerIsFrom(config, principal, "octo"),
  };
  calls = [];
  for (const [owner, repo, id] of [
    ["acme", "web", 0],
    ["acme", "web", 1_000_000_000_000],
    ["acme/x", "web", RUN],
    ["acme", "..", RUN],
    ["acme", "web?x=1", RUN],
    ["acme", "web#x", RUN],
    ["acme", "we%2Fb", RUN],
  ] as const) {
    const error = await githubActionsRun(
      config,
      { owner, repo },
      id,
      options,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubActionsRunRefusal);
    expect((error as GithubActionsRunRefusal).kind).toBe("locator");
  }
  expect(calls).toEqual([]);
  expect(
    await githubActionsRun(
      config,
      { owner: "acme", repo: "web" },
      999_999_999_999,
      options,
    )
      .then(() => "resolved")
      .catch((e: unknown) => (e as GithubActionsRunRefusal).kind),
  ).toBe("evidence");
  expect(paths()).toEqual(["/repos/acme/web/actions/runs/999999999999"]);
  calls = [];
  const refused = await githubActionsRun(
    config,
    { owner: "acme", repo: "web" },
    RUN,
    { answeredBy: () => false },
  ).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(GithubPrincipalChanged);
  expect(paths()).toEqual([RUN_PATH]);
});

test("one shared account proof serves every run read of the batch on the same route; a waiter that no longer wants it neither stops it for one that does nor reads its own run", async () => {
  const batch = watchGithubBatch();
  const gone = new Error("gone");
  const unwanted = () => {
    throw gone;
  };
  const [web, api] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }, undefined, {
      demand: () => {},
    }),
    batch.connect({ owner: "acme", repo: "api" }),
  ]);
  expect(await api.actionsRun(RUN)).toMatchObject({ runId: RUN });
  expect(
    await web
      .actionsRun(RUN, undefined, { demand: unwanted })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect(await web.actionsRun(RUN)).toEqual(COMPLETED);
  expect(paths()).toEqual([
    "/user",
    `/repos/acme/api/actions/runs/${RUN}`,
    RUN_PATH,
  ]);
  // A connect whose demand is gone when the proof would leave abandons it
  // unsent; a peer proves anew and is not poisoned by it.
  calls = [];
  const second = watchGithubBatch();
  const [left, stays] = await Promise.all([
    settle(
      second.connect({ owner: "acme", repo: "web" }, undefined, {
        demand: unwanted,
      }),
    ),
    second.connect({ owner: "acme", repo: "api" }),
  ]);
  expect(left).toEqual({ error: gone });
  expect(await stays.actionsRun(RUN)).toMatchObject({ runId: RUN });
  expect(paths()).toEqual(["/user", `/repos/acme/api/actions/runs/${RUN}`]);
});

test("a route change while the run read is in flight fails it as changed, and the proof is no longer current", async () => {
  const github = await connect();
  reply = async (path) => {
    if (path.includes("/actions/"))
      updateGithubSettings({ token: `${TOKEN}-2` });
    return defaultReply(path);
  };
  expect((await failure(github.actionsRun(RUN))).kind).toBe("changed");
  expect(github.isCurrent()).toBe(false);
  calls = [];
  expect((await failure(github.actionsRun(RUN))).kind).toBe("changed");
  expect(calls).toEqual([]);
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
  const login = request.credential === "pat" ? "octo-pat" : "octo";
  if (request.path === "/user")
    return ok(
      user({ id: request.credential === "pat" ? 77 : 42, login }),
      login,
    );
  const local = defaultReply(request.path);
  return {
    ok: true,
    answer: {
      status: local.status ?? 200,
      headers: {},
      body: JSON.stringify(local.body),
      login,
    },
  };
}

/** Client mode with an edge whose App covers every repository of `acme`. */
async function clientMode(
  limits: Partial<RemoteGithubLimits> = {},
): Promise<void> {
  updateGithubSettings({ enabled: true, clearToken: true });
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
    githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/hold",
  ).catch(() => undefined);
  await started.promise;
  return { release: held.resolve, done };
}

const edgeRuns = () =>
  edge.filter((request) => request.path.includes("/actions/"));

test.each(["app", "pat"] as const)(
  "gateway (%s lane): the run read goes through the edge's allowlist exactly as sent, untagged, never falling back to a local token",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const github = await connect(owner, "web");
    expect(await github.actionsRun(RUN, PINS)).toEqual(COMPLETED);
    const credential = lane === "pat" ? { credential: "pat" } : {};
    expect(edge).toEqual([
      { method: "GET", path: "/user", query: {}, ...credential },
      {
        method: "GET",
        path: `/repos/${owner}/web/actions/runs/${RUN}`,
        query: {},
        ...credential,
      },
    ]);
    expect(edgeIdOf(edge[1] as Parameters<typeof edgeIdOf>[0])).toBe(
      "actions.run",
    );
    expect(calls).toEqual([]);
  },
);

test("gateway: an edge without the run route fails as unsupported, never through another route", async () => {
  await clientMode();
  answer = async (request) =>
    request.path.includes("/actions/")
      ? { ok: false, code: "github_not_allowed" }
      : edgeDefault(request);
  const github = await connect();
  expect((await failure(github.actionsRun(RUN))).kind).toBe("unsupported");
  expect(edgeRuns()).toHaveLength(1);
  expect(calls).toEqual([]);
});

test("gateway: a run answer under another login refuses it, even as an error, and ends currency for the whole proof", async () => {
  await clientMode();
  for (const status of [200, 404, 500]) {
    edge = [];
    answer = async (request) =>
      request.path.includes("/actions/")
        ? {
            ok: true,
            answer: {
              status,
              headers: {},
              body: JSON.stringify(runBody()),
              login: "mallory",
            },
          }
        : edgeDefault(request);
    const batch = watchGithubBatch();
    const [web, api] = await Promise.all([
      batch.connect({ owner: "acme", repo: "web" }),
      batch.connect({ owner: "acme", repo: "api" }),
    ]);
    expect((await failure(web.actionsRun(RUN))).kind).toBe("account");
    expect([web.isCurrent(), api.isCurrent()]).toEqual([false, false]);
    expect((await failure(api.actionsRun(RUN))).kind).toBe("account");
    expect(edge.map((request) => request.path)).toEqual(["/user", RUN_PATH]);
  }
});

test("gateway: a login change on the lane ends the proof before the run read leaves, even once the old login returns", async () => {
  await clientMode();
  const github = await connect();
  answer = async (request) => {
    const result = edgeDefault(request);
    return result.ok
      ? { ok: true, answer: { ...result.answer, login: "mallory" } }
      : result;
  };
  await githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/web",
  ).catch(() => undefined);
  answer = async (request) => edgeDefault(request);
  edge = [];
  expect((await failure(github.actionsRun(RUN))).kind).toBe("changed");
  expect(edgeRuns()).toHaveLength(0);
  await githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/web",
  ).catch(() => undefined);
  expect((await failure(github.actionsRun(RUN))).kind).toBe("changed");
  expect(edgeRuns()).toHaveLength(0);
});

test("gateway: a queued run read whose demand has gone, or whose route left, is never sent; the caller's reason arrives", async () => {
  await clientMode({ inFlight: 1 });
  const github = await connect();
  let slot = await holdTheSlot();
  let wanted = true;
  const gone = new Error("gone");
  const waiting = github
    .actionsRun(RUN, undefined, {
      demand: () => {
        if (!wanted) throw gone;
      },
    })
    .catch((e: unknown) => e);
  wanted = false;
  slot.release();
  await slot.done;
  expect(await waiting).toBe(gone);
  expect(edgeRuns()).toHaveLength(0);

  slot = await holdTheSlot();
  const moved = settle(github.actionsRun(RUN));
  updateGithubSettings({ enabled: false });
  slot.release();
  await slot.done;
  expect(await moved).toEqual({ error: "changed" });
  expect(edgeRuns()).toHaveLength(0);
  updateGithubSettings({ enabled: true });
});

test("gateway: a busy run read is retried, guarded again with demand and the core budget, only while it is still wanted", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let onBusy = (): void => {};
  answer = async (request) => {
    if (!request.path.includes("/actions/")) return edgeDefault(request);
    reads += 1;
    if (reads === 1) {
      onBusy();
      return { ok: false, code: "github_busy" };
    }
    return edgeDefault(request);
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "core") guards += 1;
    },
  };
  let wanted = true;
  const gone = new Error("gone");
  onBusy = () => {
    wanted = false;
  };
  const github = await connect("acme", "web", options);
  guards = 0;
  expect(
    await github
      .actionsRun(RUN, undefined, {
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect([reads, guards]).toEqual([1, 1]);

  reads = 0;
  onBusy = () => {};
  const again = await connect("acme", "web", options);
  guards = 0;
  expect(await again.actionsRun(RUN)).toEqual(COMPLETED);
  expect([reads, guards]).toEqual([2, 2]);
});

test("gateway: a 403 with a whole-zero remainder and no reset is a throttle without a deadline; a 429 keeps none either; a denial stays a denial", async () => {
  await clientMode();
  const cases: [
    string,
    number,
    Record<string, string>,
    WatchGithubErrorKind,
  ][] = [
    ["zero, no reset", 403, { "x-ratelimit-remaining": "0" }, "throttled"],
    ["a 429", 429, {}, "throttled"],
    ["budget left", 403, { "x-ratelimit-remaining": "9" }, "denied"],
  ];
  let principal = 0;
  for (const [name, status, headers, kind] of cases) {
    principal += 1;
    const login = `octo-r${principal}`;
    answer = async (request) =>
      request.path === "/user"
        ? ok(user({ login }), login)
        : {
            ok: true,
            answer: { status, headers, body: "Forbidden", login },
          };
    const error = await failure((await connect()).actionsRun(RUN));
    expect([name, error.kind, error.retryAt]).toEqual([name, kind, undefined]);
  }
});

test("gateway revalidation: the same login's unchanged run is served from its ETag and proven again; a 304 under another login is refused as account and never re-asked", async () => {
  await clientMode();
  const login = "octo-etag";
  let next: (request: GithubGatewayRequest) => RemoteGithubResult = () =>
    ok(runBody(), login, { etag: '"g1"' });
  answer = async (request) =>
    request.path === "/user" ? ok(user({ login }), login) : next(request);
  const github = await connect();
  expect(await github.actionsRun(RUN)).toEqual(COMPLETED);
  next = () => ({
    ok: true,
    answer: { status: 304, headers: { etag: '"g1"' }, body: "", login },
  });
  expect(await github.actionsRun(RUN)).toEqual(COMPLETED);
  next = () => ({
    ok: true,
    answer: {
      status: 304,
      headers: { etag: '"g1"' },
      body: "",
      login: "mallory",
    },
  });
  expect((await failure(github.actionsRun(RUN))).kind).toBe("account");
  expect(edgeRuns().map((request) => request.ifNoneMatch)).toEqual([
    undefined,
    '"g1"',
    '"g1"',
  ]);
  expect(github.isCurrent()).toBe(false);
});
