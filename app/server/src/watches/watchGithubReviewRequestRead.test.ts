/**
 * A review request Watch's provider reads (`watchGithub.ts`): the
 * repository preview, the bounded open pull request scan and the viewer's
 * team membership, each on the enabled integration's own route after the
 * account proof, guarded at every physical send by currency, the caller's
 * demand and the right rate budget, and checked against the proven login.
 * Team membership is shared within one batch proof only, and a waiter that
 * has gone neither keeps it going nor fails it for a waiter that still
 * needs it. Synthetic local HTTP (a stubbed `fetch`) and a fake gateway link
 * only; no live GitHub, no credentials.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "../gateway/clientMethods.ts";
import { matchGithubApi } from "../gateway/githubApi.ts";
import {
  githubRateLimit,
  githubRequest,
  type GithubGatewayRequest,
} from "../githubClient.ts";
import {
  GITHUB_REVIEW_REQUESTS,
  GITHUB_REVIEW_REQUEST_REPOSITORY,
} from "../githubReviewRequestEvidence.ts";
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

const TOKEN = "fake-watch-token-0001";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const REPO_ID = "R_kgDOReviewReq01";
/** The scan document without Team fields, as a Me scan sends it. */
const DIRECT = GITHUB_REVIEW_REQUESTS.replace(" ... on Team{databaseId}", "");
/** The fixed reason a team choice fails with when GitHub hides team detail. */
const TEAM_DETAIL =
  "GitHub didn't show which teams this repository's review requests are for. Choose Me to watch only requests for you.";
/** GitHub's refusal of one Team field to a token without `read:org`. */
const scopeError = (
  field = "databaseId",
  scopes = "'read:org', 'read:discussion'",
) => ({
  type: "INSUFFICIENT_SCOPES",
  message: `Your token has not been granted the required scopes to execute this query. The '${field}' field requires one of the following scopes: [${scopes}], but your token has only been granted the: ['repo'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.`,
});
const TEAM_FIELDS_REFUSED = { errors: [scopeError()] };
/** Whether GitHub refuses the full document's page at `after`. */
let refuseFull: (after: unknown) => boolean;
/** Whether a page without Team fields still names a Team's type. */
let teamTypes: boolean;
/** Pull requests whose one request GitHub answers with a null reviewer. */
let hiddenNumbers: Set<number>;

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type GraphqlBody = { query: string; variables: Record<string, unknown> };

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

const user = (over: Record<string, unknown> = {}) => ({
  id: 42,
  login: "Octo",
  name: SENTINEL,
  ...over,
});

/** `count` teams from ID `from`, with fields a membership must not keep. */
const teams = (count: number, from = 7) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    slug: SENTINEL,
    name: SENTINEL,
    organization: { login: SENTINEL },
  }));

/**
 * The data of one {@link GITHUB_REVIEW_REQUESTS} page of `repo` with
 * `total` open pull requests numbered 1.., 100 per page; pull request 2
 * asks user 42 and pull request 5 team 7.
 */
function scanData(
  after: unknown,
  total: number,
  repo = "acme/web",
  id = REPO_ID,
  full = true,
): Record<string, unknown> {
  const index = after === null ? 0 : Number(/^c(\d+)$/.exec(String(after))![1]);
  const from = index * 100;
  const count = Math.max(0, Math.min(100, total - from));
  const more = from + count < total;
  return {
    data: {
      repository: {
        id,
        nameWithOwner: repo,
        pullRequests: {
          totalCount: total,
          pageInfo: {
            hasNextPage: more,
            endCursor: more ? `c${index + 1}` : null,
          },
          nodes: Array.from({ length: count }, (_, i) => {
            const number = from + i + 1;
            const requests = hiddenNumbers.has(number)
              ? [{ id: `RR_${number}`, requestedReviewer: null }]
              : number === 2
                ? [
                    {
                      id: "RR_2",
                      requestedReviewer: { __typename: "User", databaseId: 42 },
                    },
                  ]
                : number === 5
                  ? [
                      {
                        id: "RR_5",
                        requestedReviewer: full
                          ? { __typename: "Team", databaseId: 7 }
                          : teamTypes
                            ? { __typename: "Team" }
                            : null,
                      },
                    ]
                  : [];
            return {
              id: `PR_${number}`,
              number,
              state: "OPEN",
              title: SENTINEL,
              reviewRequests: {
                totalCount: requests.length,
                pageInfo: { hasNextPage: false },
                nodes: requests,
              },
            };
          }),
        },
      },
    },
  };
}

let total = 250;

/** Local GitHub: `/user`, the two review request documents and teams. */
function defaultReply(path: string, body: unknown): Reply {
  if (path === "/user") return { body: user() };
  if (path === "/user/teams") return { body: teams(2) };
  if (path === "/graphql") {
    const { query, variables } = body as GraphqlBody;
    const repo = `${String(variables.owner)}/${String(variables.name)}`;
    if (query === GITHUB_REVIEW_REQUEST_REPOSITORY)
      return {
        body: {
          data: {
            repository: { id: REPO_ID, nameWithOwner: repo, url: SENTINEL },
          },
        },
      };
    if (query === GITHUB_REVIEW_REQUESTS && refuseFull(variables.after))
      return { body: TEAM_FIELDS_REFUSED };
    if (query === GITHUB_REVIEW_REQUESTS || query === DIRECT)
      return {
        body: scanData(
          variables.after,
          total,
          repo,
          REPO_ID,
          query === GITHUB_REVIEW_REQUESTS,
        ),
      };
  }
  return { status: 400, body: { message: SENTINEL } };
}

beforeEach(() => {
  calls = [];
  total = 250;
  refuseFull = () => false;
  teamTypes = true;
  hiddenNumbers = new Set();
  deliverDespiteAbort = false;
  reply = async (path, _signal, _url, body) => defaultReply(path, body);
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
    return error;
  }
  throw new Error("expected a WatchGithubError");
}

const paths = () => calls.map((call) => call.path);
const graphqlCalls = () => calls.filter((call) => call.path === "/graphql");
const afters = () =>
  graphqlCalls().map((call) => (call.body as GraphqlBody).variables.after);

/** The id the edge's allowlist gives a request a client sends. */
const edgeIdOf = (request: {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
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

test("local preview: one exact repository read after the account proof, no pull request listed and no team read; POST, no redirect followed, only the node ID kept", async () => {
  const github = await connect();
  const id = await github.reviewRequestRepository();
  expect(id).toBe(REPO_ID);
  expect(paths()).toEqual(["/user", "/graphql"]);
  const [call] = graphqlCalls();
  expect(call!.body).toEqual({
    query: GITHUB_REVIEW_REQUEST_REPOSITORY,
    variables: { owner: "acme", name: "web" },
  });
  expect(edgeIdOf({ method: "POST", path: "/graphql", body: call!.body })).toBe(
    "graphql.query",
  );
  expect([call!.method, call!.redirect, call!.auth, call!.ifNoneMatch]).toEqual(
    ["POST", "manual", `Bearer ${TOKEN}`, null],
  );
  expect(github.isCurrent()).toBe(true);
});

test("local scan: every page in order with the exact document and variables, POST, no redirect followed, no team or pull request read; a pin proves each page; a fresh whole scan each call", async () => {
  const github = await connect();
  const scan = await github.reviewRequests(undefined, { teams: () => true });
  expect(scan.repositoryNodeId).toBe(REPO_ID);
  expect(scan.pulls).toHaveLength(250);
  expect(scan.pulls[1]).toEqual({
    number: 2,
    requests: [{ id: "RR_2", reviewer: { kind: "user", id: 42 } }],
  });
  expect(JSON.stringify(scan)).not.toContain(SENTINEL);
  expect(paths()).toEqual(["/user", "/graphql", "/graphql", "/graphql"]);
  expect(afters()).toEqual([null, "c1", "c2"]);
  for (const call of graphqlCalls()) {
    expect(call.body).toEqual({
      query: GITHUB_REVIEW_REQUESTS,
      variables: {
        owner: "acme",
        name: "web",
        after: (call.body as GraphqlBody).variables.after,
      },
    });
    expect(
      edgeIdOf({ method: "POST", path: "/graphql", body: call.body }),
    ).toBe("graphql.query");
    expect([call.method, call.redirect, call.auth]).toEqual([
      "POST",
      "manual",
      `Bearer ${TOKEN}`,
    ]);
  }
  const again = await github.reviewRequests(REPO_ID, { teams: () => true });
  expect(again).toEqual(scan);
  expect(again).not.toBe(scan);
  expect(graphqlCalls()).toHaveLength(6);
});

test("a pin that does not match fails as repository on the first page, before any continuation; a malformed pin is invalid before any send", async () => {
  const github = await connect();
  expect((await failure(github.reviewRequests("R_kgDOOther"))).kind).toBe(
    "repository",
  );
  expect(afters()).toEqual([null]);
  for (const pin of ["", "R 1", "x".repeat(257), 7 as unknown as string])
    expect((await failure(github.reviewRequests(pin))).kind).toBe("invalid");
  expect(graphqlCalls()).toHaveLength(1);
});

test("at most ten page calls: 1,000 open pull requests take exactly ten, 1,001 are refused on the first page", async () => {
  total = 1_000;
  const github = await connect();
  expect((await github.reviewRequests(REPO_ID)).pulls).toHaveLength(1_000);
  expect(graphqlCalls()).toHaveLength(10);
  calls = [];
  total = 1_001;
  expect((await failure(github.reviewRequests(REPO_ID))).kind).toBe(
    "reviewRequestPullLimit",
  );
  expect(graphqlCalls()).toHaveLength(1);
});

test("scan and preview answers: errors, partial data, throttles, refused redirects, odd statuses and over-long request lists each fail with a fixed kind and no later page", async () => {
  const cases: [
    string,
    "scan" | "preview",
    (body: GraphqlBody) => Reply,
    WatchGithubErrorKind,
  ][] = [
    [
      "partial data with errors",
      "scan",
      (body) => ({
        body: {
          ...scanData(body.variables.after, 250),
          errors: [{ message: SENTINEL }],
        },
      }),
      "reviewRequestEvidence",
    ],
    [
      "a GraphQL rate limit on a 200",
      "scan",
      () => ({
        body: { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
      }),
      "throttled",
    ],
    [
      "a 403 rate limit",
      "scan",
      () => ({
        status: 403,
        body: { errors: [{ type: "RATE_LIMITED" }] },
      }),
      "throttled",
    ],
    [
      "a redirect",
      "scan",
      () => ({ status: 302, headers: { location: "https://example.test/x" } }),
      "failed",
    ],
    ["a 502", "scan", () => ({ status: 502, body: SENTINEL }), "failed"],
    ["a 401", "scan", () => ({ status: 401, body: SENTINEL }), "denied"],
    [
      "not JSON",
      "scan",
      () => ({ body: `{${SENTINEL}` }),
      "reviewRequestEvidence",
    ],
    [
      "a pull request with 101 requests",
      "scan",
      (body) => {
        const data = scanData(body.variables.after, 250) as {
          data: {
            repository: { pullRequests: { nodes: Record<string, unknown>[] } };
          };
        };
        data.data.repository.pullRequests.nodes[3]!.reviewRequests = {
          totalCount: 101,
          pageInfo: { hasNextPage: true },
          nodes: [],
        };
        return { body: data };
      },
      "reviewRequestLimit",
    ],
    [
      "a missing repository",
      "preview",
      () => ({
        body: {
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: SENTINEL }],
        },
      }),
      "repositoryEvidence",
    ],
    [
      "a renamed repository",
      "preview",
      () => ({
        body: {
          data: { repository: { id: REPO_ID, nameWithOwner: "acme/old" } },
        },
      }),
      "repositoryEvidence",
    ],
    [
      "preview not JSON",
      "preview",
      () => ({ body: "<html>" }),
      "repositoryEvidence",
    ],
  ];
  for (const [name, read, answerOf, kind] of cases) {
    calls = [];
    reply = async (path, _signal, _url, body) =>
      path === "/graphql"
        ? answerOf(body as GraphqlBody)
        : defaultReply(path, body);
    const github = await connect();
    const error = await failure(
      read === "scan"
        ? github.reviewRequests()
        : github.reviewRequestRepository(),
    );
    expect([name, error.kind, graphqlCalls().length]).toEqual([name, kind, 1]);
  }
});

test("demand and beforeDispatch guard every physical page send with the GraphQL budget; withdrawn between pages, that page and every later one stay unsent and the caller's error arrives unchanged", async () => {
  const guards: string[] = [];
  let wanted = true;
  const gone = new Error("gone");
  reply = async (path, _signal, _url, body) => {
    const answer = defaultReply(path, body);
    // Withdrawn while the second page is in flight: it still counts as
    // answered, the third never leaves.
    if (path === "/graphql" && (body as GraphqlBody).variables.after === "c1")
      wanted = false;
    return answer;
  };
  const github = await connect("acme", "web", {
    beforeDispatch: (_budget, resource) => guards.push(resource),
  });
  expect(
    await github
      .reviewRequests(REPO_ID, {
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect(afters()).toEqual([null, "c1"]);
  expect(guards).toEqual(["core", "graphql", "graphql"]);

  // Refused by beforeDispatch at the first page: nothing leaves.
  const hold = new Error("hold");
  calls = [];
  const held = await connect("acme", "web", {
    beforeDispatch: (_budget, resource) => {
      if (resource === "graphql") throw hold;
    },
  });
  expect(await held.reviewRequests().catch((e: unknown) => e)).toBe(hold);
  expect(await held.reviewRequestRepository().catch((e: unknown) => e)).toBe(
    hold,
  );
  expect(paths()).toEqual(["/user"]);

  // A demand already gone sends nothing, preview included.
  calls = [];
  const fresh = await connect();
  const demand = () => {
    throw gone;
  };
  expect(
    await fresh.reviewRequests(undefined, { demand }).catch((e) => e),
  ).toBe(gone);
  expect(await fresh.reviewRequestRepository({ demand }).catch((e) => e)).toBe(
    gone,
  );
  expect(paths()).toEqual(["/user"]);
});

test("mid-scan abort refuses the page in flight and sends no later one; each page is bounded to 15 seconds and a deadline mid-scan stops it", async () => {
  deliverDespiteAbort = true;
  const controller = new AbortController();
  reply = async (path, _signal, _url, body) => {
    if (path === "/graphql" && (body as GraphqlBody).variables.after === "c1")
      controller.abort();
    return defaultReply(path, body);
  };
  const github = await connect("acme", "web", { signal: controller.signal });
  expect((await failure(github.reviewRequests())).kind).toBe("aborted");
  expect(afters()).toEqual([null, "c1"]);
  expect(github.isCurrent()).toBe(false);

  deliverDespiteAbort = false;
  calls = [];
  const timers: { ms: number; controller: AbortController }[] = [];
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms: number) => {
      const timer = new AbortController();
      timers.push({ ms, controller: timer });
      return timer.signal;
    });
  try {
    reply = async (path, signal, _url, body) => {
      if (path === "/graphql" && (body as GraphqlBody).variables.after === "c1")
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
      return defaultReply(path, body);
    };
    const fresh = await connect();
    expect((await failure(fresh.reviewRequests())).kind).toBe("failed");
    // The proof, then one deadline per page: the third page never left.
    expect(timers.map((timer) => timer.ms)).toEqual([15_000, 15_000, 15_000]);
    expect(afters()).toEqual([null, "c1"]);
  } finally {
    timeout.mockRestore();
  }
});

test("local teams: one exact GET /user/teams?per_page=100 on the core budget, no redirect followed, no GraphQL; an opaque membership that keeps no names", async () => {
  const guards: string[] = [];
  const github = await connect("acme", "web", {
    beforeDispatch: (_budget, resource) => guards.push(resource),
  });
  const membership = await github.teamMembership();
  expect([membership.has(7), membership.has(8), membership.has(9)]).toEqual([
    true,
    true,
    false,
  ]);
  expect(JSON.stringify(membership)).toBe("{}");
  expect(paths()).toEqual(["/user", "/user/teams?per_page=100"]);
  expect(calls[1]!.redirect).toBe("manual");
  expect(guards).toEqual(["core", "core"]);
  expect(
    edgeIdOf({
      method: "GET",
      path: "/user/teams",
      query: { per_page: "100" },
    }),
  ).toBe("user.teams");
  // The edge has no second page to give.
  expect(
    edgeIdOf({
      method: "GET",
      path: "/user/teams",
      query: { per_page: "100", page: "2" },
    }),
  ).toBeUndefined();
});

test("teams answers: 100 rows, a next link on a short page, a malformed list, denials, throttles and redirects each fail with a fixed kind after one send", async () => {
  const cases: [string, Reply, WatchGithubErrorKind][] = [
    ["100 rows", { body: teams(100) }, "teamLimit"],
    [
      "a linked short page",
      {
        body: teams(3),
        headers: {
          link: '<https://api.github.com/user/teams?per_page=100&page=2>; rel="next"',
        },
      },
      "teamLimit",
    ],
    ["a duplicate ID", { body: [{ id: 7 }, { id: 7 }] }, "teamEvidence"],
    ["an object", { body: { teams: [] } }, "teamEvidence"],
    ["not JSON", { body: `[${SENTINEL}` }, "teamEvidence"],
    ["a 403", { status: 403, body: { message: SENTINEL } }, "teamDenied"],
    ["a 404", { status: 404, body: { message: SENTINEL } }, "teamDenied"],
    [
      "a 403 rate limit",
      {
        status: 403,
        body: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0" },
      },
      "throttled",
    ],
    ["a 429", { status: 429, body: {} }, "throttled"],
    [
      "a redirect",
      { status: 302, headers: { location: "https://example.test/teams" } },
      "failed",
    ],
  ];
  for (const [name, answer, kind] of cases) {
    calls = [];
    reply = async (path, _signal, _url, body) =>
      path === "/user/teams" ? answer : defaultReply(path, body);
    const github = await connect();
    const error = await failure(github.teamMembership());
    expect([
      name,
      error.kind,
      calls.filter((call) => call.path.startsWith("/user/teams")).length,
    ]).toEqual([name, kind, 1]);
  }
  // An empty list is a whole, empty membership.
  calls = [];
  reply = async (path, _signal, _url, body) =>
    path === "/user/teams" ? { body: [] } : defaultReply(path, body);
  expect((await (await connect()).teamMembership()).has(7)).toBe(false);
});

test("teams revalidation: an unchanged list is served by the same account's 304", async () => {
  reply = async (path, _signal, _url, body) =>
    path === "/user/teams"
      ? calls.at(-1)!.ifNoneMatch === '"t1"'
        ? { status: 304, headers: { etag: '"t1"' } }
        : { body: teams(1, 31), headers: { etag: '"t1"' } }
      : defaultReply(path, body);
  expect((await (await connect()).teamMembership()).has(31)).toBe(true);
  expect((await (await connect()).teamMembership()).has(31)).toBe(true);
  const teamCalls = calls.filter((call) => call.path.startsWith("/user/teams"));
  expect(teamCalls.map((call) => call.ifNoneMatch)).toEqual([null, '"t1"']);
});

test("teams are shared within one batch proof, across repositories, success and failure alike; never across batches", async () => {
  const batch = watchGithubBatch();
  const [web, api] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "acme", repo: "api" }),
  ]);
  const [a, b] = await Promise.all([
    web.teamMembership(),
    api.teamMembership(),
  ]);
  expect(a).toBe(b);
  expect(await web.teamMembership()).toBe(a);
  const teamCalls = () =>
    calls.filter((call) => call.path.startsWith("/user/teams")).length;
  expect(teamCalls()).toBe(1);

  // The next tick reads anew.
  const next = await connect("acme", "api");
  expect((await next.teamMembership()).has(7)).toBe(true);
  expect(teamCalls()).toBe(2);

  // A failure that was sent is shared too: one send, both fail.
  reply = async (path, _signal, _url, body) =>
    path === "/user/teams"
      ? { status: 502, body: SENTINEL }
      : defaultReply(path, body);
  const failing = watchGithubBatch();
  const [x, y] = await Promise.all([
    failing.connect({ owner: "acme", repo: "web" }),
    failing.connect({ owner: "acme", repo: "api" }),
  ]);
  const errors = await Promise.all([
    failure(x.teamMembership()),
    failure(y.teamMembership()),
  ]);
  expect(errors.map((error) => error.kind)).toEqual(["failed", "failed"]);
  expect((await failure(y.teamMembership())).kind).toBe("failed");
  expect(teamCalls()).toBe(3);
});

test("a teams read a guard refused before sending is not inherited: a later check of the batch reads anew", async () => {
  let hold = true;
  const stop = new Error("cooldown");
  const batch = watchGithubBatch({
    beforeDispatch: (_budget, resource) => {
      if (resource === "core" && hold && calls.length > 0) throw stop;
    },
  });
  const github = await batch.connect({ owner: "acme", repo: "web" });
  expect(await github.teamMembership().catch((e: unknown) => e)).toBe(stop);
  expect(paths()).toEqual(["/user"]);
  hold = false;
  expect((await github.teamMembership()).has(7)).toBe(true);
  expect(paths()).toEqual(["/user", "/user/teams?per_page=100"]);
});

/* -------------------------------- gateway -------------------------------- */

/* ------------------------- U8: team detail unavailable ------------------------- */

const queries = () =>
  graphqlCalls().map((call) => {
    const body = call.body as GraphqlBody;
    return `${body.query === DIRECT ? "direct" : body.query === GITHUB_REVIEW_REQUESTS ? "full" : "other"}:${String(body.variables.after)}`;
  });

/** Whether a read resolved, or which kind (or own error) it failed with. */
const settle = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      error: error instanceof WatchGithubError ? error.kind : error,
    }),
  );

test("U8 local: a Me scan sends only the team-free document, every page through the edge's allowlist, and works without Team access; a hidden reviewer is unidentified", async () => {
  refuseFull = () => true;
  teamTypes = false;
  const github = await connect();
  const result = await settle(github.reviewRequests());
  expect(queries()).toEqual(["direct:null", "direct:c1", "direct:c2"]);
  expect(paths()).not.toContain("/user/teams");
  for (const call of graphqlCalls()) {
    expect(call.body).toEqual({
      query: DIRECT,
      variables: {
        owner: "acme",
        name: "web",
        after: (call.body as GraphqlBody).variables.after,
      },
    });
    expect(
      edgeIdOf({ method: "POST", path: "/graphql", body: call.body }),
    ).toBe("graphql.query");
  }
  expect(DIRECT).toContain("... on User{databaseId}");
  expect(DIRECT).not.toContain("Team");
  const scan = (result as { value: { pulls: unknown[] } }).value;
  expect(scan.pulls[1]).toEqual({
    number: 2,
    requests: [{ id: "RR_2", reviewer: { kind: "user", id: 42 } }],
  });
  expect(scan.pulls[4]).toEqual({
    number: 5,
    requests: [{ id: "RR_5", reviewer: { kind: "hidden" } }],
  });
});

test.each([
  ["first", null, ["full:null", "direct:null", "direct:c1", "direct:c2"]],
  ["second", "c1", ["full:null", "full:c1", "direct:c1", "direct:c2"]],
] as const)(
  "U8 local: GitHub refusing Team fields on the %s page: that answer is dropped, the caller hears the fixed reason once, and only that page is asked again without Team fields",
  async (_name, refusedAt, expected) => {
    refuseFull = (after) => after === refusedAt;
    teamTypes = false;
    const reasons: unknown[] = [];
    const github = await connect();
    const result = await settle(
      github.reviewRequests(REPO_ID, {
        teams: () => true,
        teamsUnavailable: (error: unknown) => void reasons.push(error),
      } as never),
    );
    expect(queries()).toEqual(expected);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBeInstanceOf(WatchGithubError);
    expect((reasons[0] as WatchGithubError).kind).toBe("teamDetail");
    expect((reasons[0] as WatchGithubError).message).toBe(TEAM_DETAIL);
    expect(result).toHaveProperty("value.pulls.length", 250);
  },
);

test("U8 local: without a way to go on, a refusal fails as teamDetail after one send; the caller's own throw arrives unchanged; a failed re-read keeps its own reason", async () => {
  refuseFull = () => true;
  const github = await connect();
  expect(
    await settle(
      github.reviewRequests(undefined, { teams: () => true } as never),
    ),
  ).toEqual({ error: "teamDetail" });
  expect(queries()).toEqual(["full:null"]);

  calls = [];
  const stop = new Error("no Me demand left");
  expect(
    await settle(
      github.reviewRequests(undefined, {
        teams: () => true,
        teamsUnavailable: () => {
          throw stop;
        },
      } as never),
    ),
  ).toEqual({ error: stop });
  expect(queries()).toEqual(["full:null"]);

  calls = [];
  const reasons: unknown[] = [];
  reply = async (path, _signal, _url, body) =>
    path === "/graphql" && (body as GraphqlBody).query === DIRECT
      ? { status: 502, body: SENTINEL }
      : defaultReply(path, body);
  expect(
    await settle(
      github.reviewRequests(undefined, {
        teams: () => true,
        teamsUnavailable: (error: unknown) => void reasons.push(error),
      } as never),
    ),
  ).toEqual({ error: "failed" });
  expect(queries()).toEqual(["full:null", "direct:null"]);
  expect(reasons).toHaveLength(1);
});

test("U8 local: only a whole answer of Team-field refusals counts as one; partial data, other errors, cut texts, rate limits and other scopes fail as before with no second send", async () => {
  const cases: [string, Reply, WatchGithubErrorKind][] = [
    [
      "partial data",
      {
        body: {
          ...scanData(null, 250),
          errors: [scopeError()],
        },
      },
      "reviewRequestEvidence",
    ],
    [
      "another error beside it, with null data",
      { body: { data: null, errors: [scopeError(), { message: SENTINEL }] } },
      "reviewRequestEvidence",
    ],
    [
      "an error without a message",
      { body: { errors: [scopeError(), { type: "INSUFFICIENT_SCOPES" }] } },
      "reviewRequestEvidence",
    ],
    [
      "another scope",
      { body: { errors: [scopeError("isDraft", "'repo'")] } },
      "reviewRequestEvidence",
    ],
    ["an empty error list", { body: { errors: [] } }, "reviewRequestEvidence"],
    [
      "a rate limit beside it",
      {
        body: {
          errors: [scopeError(), { type: "RATE_LIMITED", message: SENTINEL }],
        },
      },
      "throttled",
    ],
    [
      "a 403 with the scope text",
      { status: 403, body: TEAM_FIELDS_REFUSED },
      "denied",
    ],
  ];
  for (const [name, answer, kind] of cases) {
    calls = [];
    const reasons: unknown[] = [];
    reply = async (path, _signal, _url, body) =>
      path === "/graphql" &&
      (body as GraphqlBody).query === GITHUB_REVIEW_REQUESTS
        ? answer
        : defaultReply(path, body);
    const github = await connect();
    const result = await settle(
      github.reviewRequests(undefined, {
        teams: () => true,
        teamsUnavailable: (error: unknown) => void reasons.push(error),
      } as never),
    );
    expect([name, result, queries(), reasons]).toEqual([
      name,
      { error: kind },
      ["full:null"],
      [],
    ]);
  }
});

test("U8 local: a reviewer hidden on a page with Team fields reports once after that page and the rest is read without them; team demand gone between pages turns the rest direct with no report", async () => {
  hiddenNumbers = new Set([9]);
  const reasons: unknown[] = [];
  const github = await connect();
  const result = await settle(
    github.reviewRequests(undefined, {
      teams: () => true,
      teamsUnavailable: (error: unknown) => void reasons.push(error),
    } as never),
  );
  expect(queries()).toEqual(["full:null", "direct:c1", "direct:c2"]);
  expect(reasons).toHaveLength(1);
  expect(result).toHaveProperty("value.pulls.length", 250);

  calls = [];
  hiddenNumbers = new Set();
  reasons.length = 0;
  let teams = true;
  reply = async (path, _signal, _url, body) => {
    const answer = defaultReply(path, body);
    if (path === "/graphql") teams = false;
    return answer;
  };
  await settle(
    github.reviewRequests(undefined, {
      teams: () => teams,
      teamsUnavailable: (error: unknown) => void reasons.push(error),
    } as never),
  );
  expect(queries()).toEqual(["full:null", "direct:c1", "direct:c2"]);
  expect(reasons).toEqual([]);
});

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
  const local = defaultReply(request.path, request.body);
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

const edgeTeams = () =>
  edge.filter((request) => request.path === "/user/teams");

test.each(["app", "pat"] as const)(
  "gateway (%s lane): preview, scan and teams go through the edge's allowlist exactly as sent, never tagged and never falling back",
  async (lane) => {
    await clientMode();
    const owner = lane === "pat" ? "beta" : "acme";
    const github = await connect(owner, "web");
    expect(await github.reviewRequestRepository()).toBe(REPO_ID);
    expect(
      (await github.reviewRequests(REPO_ID, { teams: () => true })).pulls,
    ).toHaveLength(250);
    expect((await github.teamMembership()).has(7)).toBe(true);
    const credential = lane === "pat" ? { credential: "pat" } : {};
    expect(edge).toEqual([
      { method: "GET", path: "/user", query: {}, ...credential },
      {
        method: "POST",
        path: "/graphql",
        query: {},
        body: {
          query: GITHUB_REVIEW_REQUEST_REPOSITORY,
          variables: { owner, name: "web" },
        },
        ...credential,
      },
      ...[null, "c1", "c2"].map((after) => ({
        method: "POST",
        path: "/graphql",
        query: {},
        body: {
          query: GITHUB_REVIEW_REQUESTS,
          variables: { owner, name: "web", after },
        },
        ...credential,
      })),
      {
        method: "GET",
        path: "/user/teams",
        query: { per_page: "100" },
        ...credential,
      },
    ]);
    for (const request of edge.slice(1))
      expect(edgeIdOf(request as Parameters<typeof edgeIdOf>[0])).toBe(
        request.path === "/graphql" ? "graphql.query" : "user.teams",
      );
    expect(calls).toEqual([]);
  },
);

test("gateway: teams are never shared between proofs of different lanes or accounts in one batch", async () => {
  await clientMode();
  const batch = watchGithubBatch();
  const [app, pat] = await Promise.all([
    batch.connect({ owner: "acme", repo: "web" }),
    batch.connect({ owner: "beta", repo: "web" }),
  ]);
  expect([app.binding.accountId, pat.binding.accountId]).toEqual([42, 77]);
  const [a, b] = await Promise.all([
    app.teamMembership(),
    pat.teamMembership(),
  ]);
  expect(a).not.toBe(b);
  expect(edgeTeams().map((request) => request.credential)).toEqual([
    undefined,
    "pat",
  ]);
});

test("gateway: a teams answer under another login refuses it, even as an error, and ends currency for the whole proof", async () => {
  await clientMode();
  for (const status of [200, 500]) {
    edge = [];
    answer = async (request) =>
      request.path === "/user/teams"
        ? {
            ok: true,
            answer: {
              status,
              headers: {},
              body: JSON.stringify(teams(1)),
              login: "mallory",
            },
          }
        : edgeDefault(request);
    const batch = watchGithubBatch();
    const [web, api] = await Promise.all([
      batch.connect({ owner: "acme", repo: "web" }),
      batch.connect({ owner: "acme", repo: "api" }),
    ]);
    expect((await failure(web.teamMembership())).kind).toBe("account");
    expect([web.isCurrent(), api.isCurrent()]).toEqual([false, false]);
    expect((await failure(api.reviewRequests())).kind).toBe("account");
    expect(edge.map((request) => request.path)).toEqual([
      "/user",
      "/user/teams",
    ]);
  }
});

test("gateway: a queued teams read whose only waiter has gone is never sent; that waiter gets its own reason and a later waiter of the batch reads anew", async () => {
  await clientMode({ inFlight: 1 });
  const batch = watchGithubBatch();
  const github = await batch.connect({ owner: "acme", repo: "web" });
  const slot = await holdTheSlot();
  let wanted = true;
  const gone = new Error("gone");
  const waiting = github
    .teamMembership({
      demand: () => {
        if (!wanted) throw gone;
      },
    })
    .catch((e: unknown) => e);
  wanted = false;
  slot.release();
  await slot.done;
  expect(await waiting).toBe(gone);
  expect(edgeTeams()).toHaveLength(0);
  // Not poisoned: a check that still needs it reads anew in the same batch.
  const sibling = await batch.connect({ owner: "acme", repo: "api" });
  expect((await sibling.teamMembership()).has(7)).toBe(true);
  expect(edgeTeams()).toHaveLength(1);
});

test("gateway: a waiter that has gone neither keeps a queued teams read going nor fails it for a peer that still needs it, whichever started it", async () => {
  for (const startedByGone of [true, false]) {
    await clientMode({ inFlight: 1 });
    const batch = watchGithubBatch();
    const [web, api] = await Promise.all([
      batch.connect({ owner: "acme", repo: "web" }),
      batch.connect({ owner: "acme", repo: "api" }),
    ]);
    const slot = await holdTheSlot();
    let wanted = true;
    const gone = new Error("gone");
    const demand = () => {
      if (!wanted) throw gone;
    };
    const first = (startedByGone ? web : api)
      .teamMembership(startedByGone ? { demand } : {})
      .catch((e: unknown) => e);
    const second = (startedByGone ? api : web)
      .teamMembership(startedByGone ? {} : { demand })
      .catch((e: unknown) => e);
    wanted = false;
    slot.release();
    await slot.done;
    const [x, y] = await Promise.all([first, second]);
    expect(edgeTeams()).toHaveLength(1);
    // The peer that still needs it has its answer; so does the gone waiter,
    // which no longer drove the send.
    expect((x as { has: (id: number) => boolean }).has(7)).toBe(true);
    expect(y).toBe(x);
    handle?.uninstall();
    handle = undefined;
  }
});

test("gateway: a busy teams read is retried, guarded again on the core budget, only while a waiter still needs it", async () => {
  await clientMode({ busyRetryMs: [1] });
  let reads = 0;
  let onBusy = (): void => {};
  answer = async (request) => {
    if (request.path !== "/user/teams") return edgeDefault(request);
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
      .teamMembership({
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect([reads, guards]).toEqual([1, 1]);

  reads = 0;
  guards = 0;
  onBusy = () => {};
  const again = await connect("acme", "web", options);
  guards = 0;
  expect((await again.teamMembership()).has(7)).toBe(true);
  expect([reads, guards]).toEqual([2, 2]);
});

test("gateway: a busy scan page is retried, guarded again with demand and the GraphQL budget, only while the scan is still wanted", async () => {
  await clientMode({ busyRetryMs: [1] });
  let pageTwo = 0;
  let onBusy = (): void => {};
  answer = async (request) => {
    const after =
      request.path === "/graphql"
        ? (request.body as GraphqlBody).variables.after
        : undefined;
    if (after === "c1") {
      pageTwo += 1;
      if (pageTwo === 1) {
        onBusy();
        return { ok: false, code: "github_busy" };
      }
    }
    return edgeDefault(request);
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  let wanted = true;
  const gone = new Error("gone");
  onBusy = () => {
    wanted = false;
  };
  const github = await connect("acme", "web", options);
  expect(
    await github
      .reviewRequests(REPO_ID, {
        demand: () => {
          if (!wanted) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  // Page one, page two busy, no retry, no page three.
  expect([pageTwo, guards]).toEqual([1, 2]);

  pageTwo = 0;
  guards = 0;
  onBusy = () => {
    updateGithubSettings({ enabled: false });
  };
  const disabled = await connect("acme", "web", options);
  expect((await failure(disabled.reviewRequests(REPO_ID))).kind).toBe(
    "changed",
  );
  expect([pageTwo, guards]).toEqual([1, 2]);

  updateGithubSettings({ enabled: true });
  pageTwo = 0;
  guards = 0;
  onBusy = () => {};
  const fine = await connect("acme", "web", options);
  expect((await fine.reviewRequests(REPO_ID)).pulls).toHaveLength(250);
  // Page one, page two twice, page three.
  expect([pageTwo, guards]).toEqual([2, 4]);
});

test("gateway: a login change on the lane seen during a scan ends the proof between pages, even once the old login returns", async () => {
  await clientMode();
  answer = async (request) => {
    const result = edgeDefault(request);
    if (
      request.path === "/graphql" &&
      (request.body as GraphqlBody).variables.after === null &&
      result.ok
    )
      return { ok: true, answer: { ...result.answer, login: "mallory" } };
    return result;
  };
  const github = await connect();
  expect((await failure(github.reviewRequests())).kind).toBe("account");
  expect(edge.filter((request) => request.path === "/graphql")).toHaveLength(1);
  answer = async (request) => edgeDefault(request);
  expect((await failure(github.teamMembership())).kind).toBe("account");
  expect(edgeTeams()).toHaveLength(0);
  // A fresh batch proves again.
  expect((await (await connect()).reviewRequests()).pulls).toHaveLength(250);
});

/* ------------------ the account proof every read depends on ------------------ */

/**
 * A 403 whose `x-ratelimit-remaining` is whole-number zero, with a plain
 * Forbidden body, no Retry-After and no usable reset: throttled with no
 * invented deadline (so the caller's cooldown fallback applies), for the
 * account proof and the team read, on the Settings PAT and the gateway.
 * Each case runs as its own principal, so no budget is carried over.
 */
const inAnHour = () => Math.ceil(Date.now() / 1_000) + 3_600;
type ForbiddenCase = {
  name: string;
  headers: () => Record<string, string>;
  /** Headers of an earlier 200 `/user` of the same principal. */
  prime?: () => Record<string, string>;
  /** The kind for `/user`, `/user/teams`, and the retry deadline. */
  expected: (endpoint: string) => [WatchGithubErrorKind, number | undefined];
};
const throttledNoDeadline = (): [WatchGithubErrorKind, undefined] => [
  "throttled",
  undefined,
];
const denial = (endpoint: string): [WatchGithubErrorKind, undefined] => [
  endpoint === "/user" ? "denied" : "teamDenied",
  undefined,
];
let validReset = 0;
const forbiddenCases: ForbiddenCase[] = [
  {
    name: "zero, no reset",
    headers: () => ({ "x-ratelimit-remaining": "0" }),
    expected: throttledNoDeadline,
  },
  {
    name: "zero, a malformed reset",
    headers: () => ({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "soon",
    }),
    expected: throttledNoDeadline,
  },
  {
    name: "zero, an expired reset",
    headers: () => ({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1_000) - 60),
    }),
    expected: throttledNoDeadline,
  },
  {
    name: "zero, no reset, after a live window with budget left",
    prime: () => ({
      "x-ratelimit-remaining": "10",
      "x-ratelimit-reset": String(inAnHour()),
    }),
    headers: () => ({ "x-ratelimit-remaining": "0" }),
    expected: throttledNoDeadline,
  },
  // Controls: a valid exhausted window keeps its deadline; budget left, a
  // blank or a non-decimal remainder is a denial, as before.
  {
    name: "zero, a valid reset",
    headers: () => {
      validReset = inAnHour();
      return {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(validReset),
      };
    },
    expected: () => ["throttled", validReset * 1_000],
  },
  {
    name: "budget left",
    headers: () => ({ "x-ratelimit-remaining": "1" }),
    expected: denial,
  },
  {
    name: "a blank remainder",
    headers: () => ({ "x-ratelimit-remaining": "" }),
    expected: denial,
  },
  {
    name: "a non-decimal remainder",
    headers: () => ({ "x-ratelimit-remaining": "0.0" }),
    expected: denial,
  },
  {
    name: "a word",
    headers: () => ({ "x-ratelimit-remaining": "zero" }),
    expected: denial,
  },
];

test("local: a 403 with no rate budget left is a throttle without a deadline on the account proof and the team read, whatever its reset; denials and valid windows keep theirs", async () => {
  let principal = 0;
  const outcomes: unknown[] = [];
  const expected: unknown[] = [];
  for (const endpoint of ["/user", "/user/teams"])
    for (const { name, headers, prime, expected: want } of forbiddenCases) {
      principal += 1;
      updateGithubSettings({
        enabled: true,
        token: `fake-watch-token-f001-${principal}`,
      });
      if (prime) {
        const primed = prime();
        reply = async (path, _signal, _url, body) =>
          path === "/user"
            ? { body: user(), headers: primed }
            : defaultReply(path, body);
        await connect();
      }
      calls = [];
      const answer = headers();
      reply = async (path, _signal, _url, body) =>
        path === endpoint
          ? { status: 403, body: "Forbidden", headers: answer }
          : defaultReply(path, body);
      const error = await failure(
        endpoint === "/user"
          ? connect()
          : connect().then((github) => github.teamMembership()),
      );
      const sends = calls.filter(
        (call) => call.path.split("?")[0] === endpoint,
      ).length;
      outcomes.push([endpoint, name, error.kind, error.retryAt, sends]);
      expected.push([endpoint, name, ...want(endpoint), 1]);
    }
  expect(outcomes).toEqual(expected);
});

test("gateway: a 403 with no rate budget left is a throttle without a deadline on the account proof and the team read, whatever its reset; denials and valid windows keep theirs", async () => {
  await clientMode();
  let principal = 0;
  const outcomes: unknown[] = [];
  const expected: unknown[] = [];
  for (const endpoint of ["/user", "/user/teams"])
    for (const { name, headers, prime, expected: want } of forbiddenCases) {
      principal += 1;
      const login = `octo-f${principal}`;
      const as = (result: RemoteGithubResult): RemoteGithubResult =>
        result.ok ? { ok: true, answer: { ...result.answer, login } } : result;
      if (prime) {
        const primed = prime();
        answer = async (request) =>
          request.path === "/user"
            ? ok(user({ login }), login, primed)
            : as(edgeDefault(request));
        await connect();
      }
      edge = [];
      const forbidden = headers();
      answer = async (request) =>
        request.path === endpoint
          ? {
              ok: true,
              answer: {
                status: 403,
                headers: forbidden,
                body: "Forbidden",
                login,
              },
            }
          : request.path === "/user"
            ? ok(user({ login }), login)
            : as(edgeDefault(request));
      const error = await failure(
        endpoint === "/user"
          ? connect()
          : connect().then((github) => github.teamMembership()),
      );
      const sends = edge.filter((request) => request.path === endpoint).length;
      outcomes.push([endpoint, name, error.kind, error.retryAt, sends]);
      expected.push([endpoint, name, ...want(endpoint), 1]);
    }
  expect(outcomes).toEqual(expected);
});

test("local: the account proof refuses a redirect, with no second send and no proof; a plain answer still proves it, and other client reads keep the default", async () => {
  const inner = globalThis.fetch;
  // A fetch that follows (the default) sends again to the Location.
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const res = await inner(input, init);
      const location = res.headers.get("location");
      if (
        init?.redirect !== "manual" &&
        location !== null &&
        res.status >= 300 &&
        res.status < 400
      )
        return inner(new URL(location, String(input)), init);
      return res;
    },
  );
  reply = async (path, _signal, _url, body) =>
    path === "/user"
      ? {
          status: 302,
          headers: { location: "https://api.github.com/user/moved" },
        }
      : path === "/user/moved"
        ? { body: user() }
        : defaultReply(path, body);
  const refused = await connect().then(
    () => "proved",
    (err: unknown) =>
      err instanceof WatchGithubError ? err.kind : "not a WatchGithubError",
  );
  expect([refused, paths(), calls[0]?.redirect]).toEqual([
    "failed",
    ["/user"],
    "manual",
  ]);

  calls = [];
  reply = async (path, _signal, _url, body) => defaultReply(path, body);
  const github = await connect();
  expect(github.binding.accountId).toBe(42);
  expect([paths(), calls[0]?.redirect]).toEqual([["/user"], "manual"]);

  calls = [];
  await githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    "/repos/acme/web",
  ).catch(() => undefined);
  expect([paths(), calls[0]?.redirect]).toEqual([
    ["/repos/acme/web"],
    undefined,
  ]);
});

/**
 * Client mode whose App covers every repository of `acme` and `corp`; the
 * edge records every request but the coverage read.
 */
let appOwners: string[] = [];
async function twoOwnerMode(
  limits: Partial<RemoteGithubLimits> = {},
): Promise<void> {
  handle?.uninstall();
  appOwners = ["acme", "corp"];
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
              installations: appOwners.map((login, i) => ({
                id: i + 1,
                account: { login },
                repository_selection: "all",
              })),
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
  await vi.waitFor(() =>
    expect(githubConfigForRepo("corp", "web")).toBe(
      githubConfigForRepo("acme", "web"),
    ),
  );
}

/** Starts a coverage read that drops `corp` from the App lane. */
function dropCorp(): void {
  appOwners = ["acme"];
  handle!.connected(true);
}
const corpMoved = () =>
  vi.waitFor(() =>
    expect(githubConfigForRepo("corp", "web")).not.toBe(
      githubConfigForRepo("acme", "web"),
    ),
  );
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

type ProofCase = {
  name: string;
  /** Which repository's connect starts the shared proof. */
  starter: "corp" | "acme";
  /** Whether `acme/web` still wants the proof once `corp` moved. */
  acmeWants: boolean;
};
const proofCases: ProofCase[] = [
  { name: "starter moved, peer still wants", starter: "corp", acmeWants: true },
  { name: "starter moved, peer gone", starter: "corp", acmeWants: false },
  { name: "peer moved, starter gone", starter: "acme", acmeWants: false },
  { name: "peer moved, starter wants", starter: "acme", acmeWants: true },
];

test.each(["queue", "busy"] as const)(
  "gateway (%s): a shared account proof is sent only while a waiter is both on its route and still wants it; a moved starter fails no healthy peer, a moved peer sustains no send, and an unsent proof leaves the batch",
  async (mode) => {
    const outcomes: unknown[] = [];
    const expected: unknown[] = [];
    for (const { name, starter, acmeWants } of proofCases) {
      await twoOwnerMode(
        mode === "queue" ? { inFlight: 1 } : { busyRetryMs: [1] },
      );
      let wanted = true;
      const gone = new Error("gone");
      const demand = () => {
        if (!wanted) throw gone;
      };
      const app = githubConfigForRepo("acme", "web")!;
      let held: (() => void) | undefined;
      let userCalls = 0;
      answer = async (request) => {
        if (request.path === "/repos/acme/hold") {
          await new Promise<void>((resolve) => (held = resolve));
          return ok({}, "octo");
        }
        // Leaves only once the coverage read ahead of it has landed.
        if (request.path === "/repos/acme/fill") {
          await corpMoved();
          return ok({}, "octo");
        }
        if (request.path === "/user" && mode === "busy" && ++userCalls === 1) {
          dropCorp();
          if (!acmeWants) wanted = false;
          await corpMoved();
          return { ok: false, code: "github_busy" };
        }
        return edgeDefault(request);
      };
      let background: Promise<unknown>[] = [];
      if (mode === "queue") {
        // The slot is held; the coverage read, a filler and then the proof
        // queue behind it, so the proof's guard runs after `corp` moved.
        background.push(
          githubRequest(app, "GET", "/repos/acme/hold").catch(() => undefined),
        );
        await vi.waitFor(() => expect(held).toBeDefined());
        dropCorp();
        await nextTask();
        background.push(
          githubRequest(app, "GET", "/repos/acme/fill").catch(() => undefined),
        );
        await nextTask();
      }
      const batch = watchGithubBatch();
      const connectAcme = () =>
        batch.connect({ owner: "acme", repo: "web" }, undefined, { demand });
      const connectCorp = () => batch.connect({ owner: "corp", repo: "web" });
      const settle = (promise: Promise<{ binding: { accountId: number } }>) =>
        promise.then(
          (github) => github.binding.accountId,
          (err: unknown) =>
            err === gone
              ? "gone"
              : err instanceof WatchGithubError
                ? err.kind
                : String(err),
        );
      const [first, second] =
        starter === "corp"
          ? [connectCorp(), connectAcme()]
          : [connectAcme(), connectCorp()];
      const [acme, corp] = (
        starter === "corp" ? [second, first] : [first, second]
      ).map(settle);
      if (mode === "queue") {
        if (!acmeWants) wanted = false;
        held!();
      }
      const results = [await acme, await corp];
      await Promise.all(background);
      background = [];
      const sent = () =>
        edge.filter((request) => request.path === "/user").length;
      const sentBefore = sent();
      // A later healthy connect of the same batch: it shares a proof that
      // was sent, and proves anew after one that never left.
      const later = await settle(batch.connect({ owner: "acme", repo: "api" }));
      outcomes.push([
        name,
        results,
        sentBefore,
        later,
        sent() - sentBefore,
        edge.filter(
          (request) => request.path === "/user" && request.credential === "pat",
        ).length,
      ]);
      const sends = acmeWants
        ? mode === "busy"
          ? 2
          : 1
        : mode === "busy"
          ? 1
          : 0;
      expected.push([
        name,
        [acmeWants ? 42 : "gone", "changed"],
        sends,
        42,
        acmeWants ? 0 : 1,
        0,
      ]);
    }
    expect(outcomes).toEqual(expected);
  },
);

/* ------------------------- REST core rate windows ------------------------- */

/**
 * A REST core window is trusted only as a whole, non-negative decimal
 * remainder with a reset in whole epoch seconds that lies ahead and names a
 * real calendar second (not milliseconds). Anything else records nothing:
 * it neither invents a throttle nor a deadline, never displaces a valid
 * window and never keeps a later one out. Watches then fall back to their
 * 15-minute cooldown and hold nothing on the route's reserve. Each case runs
 * as its own principal.
 */
test.each(["local", "gateway"] as const)(
  "%s: malformed REST core windows record nothing, on the account proof and the team read, answered or refused; valid windows keep their rules",
  async (route) => {
    if (route === "gateway") await clientMode();
    resetGithubWatchCooldown();
    let principal = 0;
    let login = "octo";
    const fresh = () => {
      principal += 1;
      if (route === "local")
        updateGithubSettings({
          enabled: true,
          token: `fake-watch-token-f004-${principal}`,
        });
      else login = `octo-w${principal}`;
    };
    const budget = () => githubRateLimit(githubConfigForRepo("acme", "web")!);
    /** One check whose `endpoint` answers `status` with `headers`. */
    const run = async (
      endpoint: string,
      status: number,
      headers: Record<string, string>,
    ): Promise<{ outcome: string; error?: WatchGithubError }> => {
      const body = (path: string) =>
        status !== 200 ? "Forbidden" : path === "/user" ? user() : teams(2);
      if (route === "local")
        reply = async (path, _signal, _url, request) =>
          path === endpoint
            ? { status, body: body(path), headers }
            : defaultReply(path, request);
      else
        answer = async (request) => {
          const result: RemoteGithubResult =
            request.path === endpoint
              ? {
                  ok: true,
                  answer: {
                    status,
                    headers,
                    body:
                      status !== 200
                        ? "Forbidden"
                        : endpoint === "/user"
                          ? JSON.stringify(user({ login }))
                          : JSON.stringify(teams(2)),
                    login,
                  },
                }
              : request.path === "/user"
                ? ok(user({ login }), login)
                : edgeDefault(request);
          return result.ok
            ? { ok: true, answer: { ...result.answer, login } }
            : result;
        };
      try {
        const github = await connect();
        if (endpoint !== "/user") await github.teamMembership();
        return { outcome: "ok" };
      } catch (err) {
        if (!(err instanceof WatchGithubError)) throw err;
        return { outcome: err.kind, error: err };
      }
    };
    const window = (remaining: string, reset: number | string) => ({
      "x-ratelimit-remaining": remaining,
      "x-ratelimit-reset": String(reset),
      "x-ratelimit-resource": "core",
    });
    const inAnHour = Math.ceil(Date.now() / 1_000) + 3_600;
    const outcomes: unknown[] = [];
    const expected: unknown[] = [];
    const endpoints = ["/user", "/user/teams"];

    // A malformed remainder beside a valid reset: no window, so no throttle.
    for (const endpoint of endpoints)
      for (const status of [200, 403])
        for (const remaining of ["", "0.0", "-0", "-1", "1.5", "1e3", "abc"]) {
          fresh();
          const { outcome } = await run(
            endpoint,
            status,
            window(remaining, inAnHour),
          );
          outcomes.push([endpoint, status, remaining, outcome, budget()]);
          expected.push([
            endpoint,
            status,
            remaining,
            status === 200 ? "ok" : denial(endpoint)[0],
            null,
          ]);
        }

    // Zero beside an unusable reset: a refusal throttles with no deadline,
    // the cooldown is the 15-minute fallback, and nothing holds the reserve.
    const unusable = [
      "1e308",
      "99999999999999",
      String(Date.now() + 3_600_000),
      String(inAnHour * 1_000),
      `${inAnHour}.5`,
      "-5",
      String(2 ** 53),
      "",
    ];
    for (const endpoint of endpoints)
      for (const status of [200, 403])
        for (const reset of unusable) {
          fresh();
          resetGithubWatchCooldown();
          const { outcome, error } = await run(
            endpoint,
            status,
            window("0", reset),
          );
          const at = Date.now();
          const until = error ? noteGithubWatchThrottle(error, at) : undefined;
          let held: unknown = "none";
          try {
            githubWatchDispatchGuard(() => at + 15 * 60_000 + 1)(
              budget(),
              "core",
            );
          } catch (err) {
            held = (err as { until?: unknown }).until;
          }
          outcomes.push([
            endpoint,
            status,
            reset,
            outcome,
            error?.retryAt,
            until === undefined ? undefined : until - at,
            budget(),
            held,
          ]);
          expected.push([
            endpoint,
            status,
            reset,
            status === 200 ? "ok" : "throttled",
            undefined,
            status === 200 ? undefined : 15 * 60_000,
            null,
            "none",
          ]);
        }
    resetGithubWatchCooldown();

    // A valid window stands through an unusable one, and a newer valid
    // window replaces it; the lowest remainder within one window wins.
    fresh();
    await run("/user", 200, window("4000", inAnHour));
    outcomes.push(budget());
    expected.push({ remaining: 4000, resetAt: inAnHour * 1_000 });
    await run("/user", 200, window("0", inAnHour * 1_000));
    await run("/user/teams", 403, window("0", "1e308"));
    await run("/user", 200, window("", inAnHour));
    outcomes.push(budget());
    expected.push({ remaining: 4000, resetAt: inAnHour * 1_000 });
    await run("/user", 200, window("4999", inAnHour + 60));
    await run("/user", 200, window("4990", inAnHour + 60));
    await run("/user", 200, window("4995", inAnHour + 60));
    outcomes.push(budget());
    expected.push({ remaining: 4990, resetAt: (inAnHour + 60) * 1_000 });
    await run("/user", 200, window("0", 4102444800));
    outcomes.push(budget());
    expected.push({ remaining: 0, resetAt: 4102444800_000 });

    // An unusable window first keeps no later valid one out.
    fresh();
    await run("/user", 200, window("0", Date.now() + 3_600_000));
    outcomes.push(budget());
    expected.push(null);
    await run("/user", 200, window("4999", inAnHour));
    outcomes.push(budget());
    expected.push({ remaining: 4999, resetAt: inAnHour * 1_000 });

    // Another resource's window is never the core budget.
    fresh();
    await run("/user", 200, {
      ...window("0", inAnHour),
      "x-ratelimit-resource": "search",
    });
    outcomes.push(budget());
    expected.push(null);

    expect(outcomes).toEqual(expected);
  },
);

test("U8 gateway: a full page whose team demand is gone while queued leaves as the team-free document, never the stale one", async () => {
  await clientMode({ inFlight: 1 });
  const github = await connect("acme", "web");
  const slot = await holdTheSlot();
  let teams = true;
  const reasons: unknown[] = [];
  const reading = settle(
    github.reviewRequests(REPO_ID, {
      teams: () => teams,
      teamsUnavailable: (error: unknown) => void reasons.push(error),
    } as never),
  );
  teams = false;
  slot.release();
  await slot.done;
  expect(await reading).toHaveProperty("value.pulls.length", 250);
  const sent = edge
    .filter((request) => request.path === "/graphql")
    .map((request) => (request.body as GraphqlBody).query);
  expect(sent).toEqual([DIRECT, DIRECT, DIRECT]);
  expect(reasons).toEqual([]);
});

test("U8 gateway: a busy full page whose team demand went meanwhile is retried as the team-free document, guarded again; Me demand gone too, nothing more leaves", async () => {
  await clientMode({ busyRetryMs: [1] });
  let busy = 0;
  let onBusy = (): void => {};
  answer = async (request) => {
    if (
      request.path === "/graphql" &&
      (request.body as GraphqlBody).query === GITHUB_REVIEW_REQUESTS &&
      busy++ === 0
    ) {
      onBusy();
      return { ok: false, code: "github_busy" };
    }
    return edgeDefault(request);
  };
  let guards = 0;
  const options = {
    beforeDispatch: (_budget: unknown, resource: string) => {
      if (resource === "graphql") guards += 1;
    },
  };
  let teams = true;
  onBusy = () => {
    teams = false;
  };
  const github = await connect("acme", "web", options);
  expect(
    await settle(
      github.reviewRequests(REPO_ID, {
        teams: () => teams,
        teamsUnavailable: () => {},
      } as never),
    ),
  ).toHaveProperty("value.pulls.length", 250);
  const sent = () =>
    edge
      .filter((request) => request.path === "/graphql")
      .map((request) => {
        const body = request.body as GraphqlBody;
        return `${body.query === DIRECT ? "direct" : "full"}:${String(body.variables.after)}`;
      });
  expect(sent()).toEqual([
    "full:null",
    "direct:null",
    "direct:c1",
    "direct:c2",
  ]);
  // The busy send, the retry's guard that switched it, then three pages.
  expect(guards).toBe(5);

  edge = [];
  busy = 0;
  teams = true;
  let wanted = true;
  const gone = new Error("gone");
  onBusy = () => {
    teams = false;
    wanted = false;
  };
  const again = await connect("acme", "web");
  expect(
    await settle(
      again.reviewRequests(REPO_ID, {
        teams: () => teams,
        teamsUnavailable: () => {},
        demand: () => {
          if (!wanted) throw gone;
        },
      } as never),
    ),
  ).toEqual({ error: gone });
  expect(sent()).toEqual(["full:null"]);
});

test("U8 gateway: the team-free re-read after a refusal goes through the edge's allowlist; a refusal answered under another login ends the proof with no re-read", async () => {
  await clientMode();
  refuseFull = (after) => after === null;
  const reasons: unknown[] = [];
  const github = await connect("acme", "web");
  expect(
    await settle(
      github.reviewRequests(REPO_ID, {
        teams: () => true,
        teamsUnavailable: (error: unknown) => void reasons.push(error),
      } as never),
    ),
  ).toHaveProperty("value.pulls.length", 250);
  const graphql = edge.filter((request) => request.path === "/graphql");
  expect(graphql.map((request) => (request.body as GraphqlBody).query)).toEqual(
    [GITHUB_REVIEW_REQUESTS, DIRECT, DIRECT, DIRECT],
  );
  for (const request of graphql)
    expect(edgeIdOf(request as Parameters<typeof edgeIdOf>[0])).toBe(
      "graphql.query",
    );
  expect(reasons).toHaveLength(1);

  edge = [];
  reasons.length = 0;
  answer = async (request) =>
    request.path === "/graphql" &&
    (request.body as GraphqlBody).query === GITHUB_REVIEW_REQUESTS
      ? ok(TEAM_FIELDS_REFUSED, "mallory")
      : edgeDefault(request);
  const other = await connect("acme", "web");
  expect(
    await settle(
      other.reviewRequests(REPO_ID, {
        teams: () => true,
        teamsUnavailable: (error: unknown) => void reasons.push(error),
      } as never),
    ),
  ).toEqual({ error: "account" });
  expect(
    edge
      .filter((request) => request.path === "/graphql")
      .map((request) => (request.body as GraphqlBody).query),
  ).toEqual([GITHUB_REVIEW_REQUESTS]);
  expect(reasons).toEqual([]);
});
