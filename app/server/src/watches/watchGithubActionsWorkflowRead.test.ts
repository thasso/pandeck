/**
 * A workflow scan (`actionsWorkflow` in `watchGithub.ts`, over
 * `githubWorkflowRepository`, `githubActionsWorkflow` and
 * `githubActionsWorkflowRunsPage` in `gitHosting.ts`): REST core GETs on
 * the enabled integration's own route after the account proof, the
 * repository (without pins), the workflow by its file name, then run pages
 * by its numeric ID one at a time while the caller asks, each guarded at
 * every physical send by currency, the caller's demand for that page and
 * the core budget, checked against the proven login and proven whole.
 * Failures carry fixed texts. Synthetic local HTTP (a stubbed `fetch`) and a
 * fake gateway link only; no live GitHub, no credentials.
 */
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "../gateway/clientMethods.ts";
import { matchGithubApi } from "../gateway/githubApi.ts";
import {
  githubActionsWorkflow,
  githubActionsWorkflowRunsPage,
  githubWorkflowRepository,
} from "../gitHosting.ts";
import { GithubWorkflowRefusal } from "../githubActionsWorkflowEvidence.ts";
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
  type WatchGithubWorkflowScan,
} from "./watchGithub.ts";
import {
  githubWatchDispatchGuard,
  noteGithubWatchThrottle,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";

const TOKEN = "fake-watch-token-workflow-0001";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const FILE = "deploy.yml";
const WORKFLOW = 3160;
const WORKFLOW_NODE = "W_kwDOAbCdEf4AAAAA";
const REPO_NODE = "R_kgDOAbCdEf";
const REPO_PATH = "/repos/acme/web";
const WORKFLOW_PATH = `${REPO_PATH}/actions/workflows/${FILE}`;
const RUNS_PATH = `${REPO_PATH}/actions/workflows/${WORKFLOW}/runs`;
const runsPage = (page: number, base = RUNS_PATH) =>
  `${base}?per_page=100&page=${page}`;
const PINS = {
  repositoryId: 41,
  repositoryNodeId: REPO_NODE,
  workflowId: WORKFLOW,
  workflowNodeId: WORKFLOW_NODE,
};

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  stream?: ReadableStream<Uint8Array>;
  /** Answered even though the request's signal fired meanwhile. */
  late?: true;
}

let calls: {
  path: string;
  auth: string | null;
  ifNoneMatch: string | null;
  method: string;
  redirect: RequestRedirect | undefined;
}[];
let reply: (url: URL, signal: AbortSignal | undefined) => Promise<Reply>;
let handle: RemoteGithubHandle | undefined;
/** How many runs the default workflow has, numbered down from it. */
let total: number;

const user = (over: Record<string, unknown> = {}) => ({
  id: 42,
  login: "Octo",
  name: SENTINEL,
  ...over,
});

const repoBody = (
  fullName = "acme/web",
  over: Record<string, unknown> = {},
) => ({
  id: 41,
  node_id: REPO_NODE,
  full_name: fullName,
  description: SENTINEL,
  ...over,
});

const workflowBody = (
  fullName = "acme/web",
  over: Record<string, unknown> = {},
) => ({
  id: WORKFLOW,
  node_id: WORKFLOW_NODE,
  name: SENTINEL,
  path: `.github/workflows/${FILE}`,
  state: "active",
  url: `https://api.github.com/repos/${fullName}/actions/workflows/${WORKFLOW}`,
  html_url: `https://github.com/${fullName}/blob/${SENTINEL}/.github/workflows/${FILE}`,
  ...over,
});

/** Run `n` of the workflow in `fullName`, completed failure. */
function row(
  n: number,
  fullName = "acme/web",
  over: Record<string, unknown> = {},
) {
  const id = 9_000_000_000 + n;
  return {
    id,
    node_id: `WFR_${n}`,
    name: SENTINEL,
    display_title: SENTINEL,
    head_branch: SENTINEL,
    run_number: n,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    workflow_id: WORKFLOW,
    path: `.github/workflows/${FILE}`,
    html_url: `https://github.com/${fullName}/actions/runs/${id}`,
    jobs_url: `https://api.github.com/${SENTINEL}`,
    actor: { login: SENTINEL },
    repository: { id: 41, node_id: REPO_NODE, full_name: fullName },
    head_repository: { id: 99, node_id: "R_fork", full_name: "fork/web" },
    ...over,
  };
}

const nextLink = (page: number) =>
  `<https://api.github.com/repositories/41/actions/workflows/${WORKFLOW}/runs?per_page=100&page=${page}>; rel="next"`;

/** Page `page` of a workflow of `count` runs in `fullName`. */
function pageReply(fullName: string, page: number, count = total): Reply {
  const top = count - (page - 1) * 100;
  const rows = Array.from({ length: Math.max(0, Math.min(100, top)) }, (_, i) =>
    row(top - i, fullName),
  );
  return {
    body: { total_count: count, workflow_runs: rows },
    headers: count > page * 100 ? { link: nextLink(page + 1) } : {},
  };
}

function defaultReply(path: string, query: URLSearchParams): Reply {
  if (path === "/user") return { body: user() };
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  if (repo) return { body: repoBody(`${repo[1]}/${repo[2]}`) };
  const workflow = new RegExp(
    `^/repos/([^/]+)/([^/]+)/actions/workflows/${FILE}$`,
  ).exec(path);
  if (workflow) return { body: workflowBody(`${workflow[1]}/${workflow[2]}`) };
  const runs = new RegExp(
    `^/repos/([^/]+)/([^/]+)/actions/workflows/${WORKFLOW}/runs$`,
  ).exec(path);
  if (runs)
    return pageReply(`${runs[1]}/${runs[2]}`, Number(query.get("page")));
  return { status: 400, body: { message: SENTINEL } };
}

const local = (url: URL) => defaultReply(url.pathname, url.searchParams);

beforeEach(() => {
  calls = [];
  total = 3;
  resetGithubWatchCooldown();
  reply = async (url) => local(url);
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
      const answer = await reply(url, signal);
      if (!answer.late) signal?.throwIfAborted();
      const status = answer.status ?? 200;
      return new Response(
        answer.stream ??
          (status === 304 || status === 204
            ? null
            : typeof answer.body === "string"
              ? answer.body
              : JSON.stringify(answer.body ?? {})),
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
    for (const secret of [
      SENTINEL,
      TOKEN,
      REPO_NODE,
      WORKFLOW_NODE,
      "WFR_",
      "9000000",
    ])
      expect(error.message).not.toContain(secret);
    return error;
  }
  throw new Error("expected a WatchGithubError");
}

/** Whether a scan resolved, or which kind (or own error) it failed with. */
const settle = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      error: error instanceof WatchGithubError ? error.kind : error,
    }),
  );

/** How a scan ended: "accepted", or its failure kind, checked as `failure`. */
const outcome = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "accepted",
    async (err: unknown) => (await failure(Promise.reject(err))).kind,
  );

const paths = () => calls.map((call) => call.path);
const workflowCalls = () =>
  calls.filter((call) => call.path.includes("/actions/"));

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

/** A `more` that wants every page and records each prefix it heard of. */
function deeper(heard: number[] = []) {
  return {
    heard,
    more: (scan: WatchGithubWorkflowScan) => {
      heard.push(scan.prefix.pages);
      return true;
    },
  };
}

const numbersOf = (scan: WatchGithubWorkflowScan) =>
  scan.prefix.runs.map((run) => run.runNumber);

/* ------------------------------ local reads ------------------------------ */

test("local: the repository, the workflow by its file, then page 1 by the numeric ID, each one exact GET with no redirect followed; only IDs and run scalars kept; page 1 alone without `more`", async () => {
  total = 250;
  const github = await connect();
  const scan = await github.actionsWorkflow(FILE, undefined);
  expect(scan.pins).toEqual(PINS);
  expect([scan.prefix.total, scan.prefix.pages, scan.prefix.end]).toEqual([
    250,
    1,
    false,
  ]);
  expect(numbersOf(scan)).toEqual(
    Array.from({ length: 100 }, (_, i) => 250 - i),
  );
  expect(scan.prefix.runs[0]).toEqual({
    runNumber: 250,
    runId: 9_000_000_250,
    nodeId: "WFR_250",
    attempt: 1,
    status: "completed",
    conclusion: "failure",
  });
  expect(JSON.stringify(scan)).not.toContain(SENTINEL);
  expect(JSON.stringify(scan)).not.toContain("fork");
  expect(paths()).toEqual(["/user", REPO_PATH, WORKFLOW_PATH, runsPage(1)]);
  for (const call of calls.slice(1))
    expect([call.method, call.redirect, call.auth, call.ifNoneMatch]).toEqual([
      "GET",
      "manual",
      `Bearer ${TOKEN}`,
      null,
    ]);
  expect(edgeIdOf({ method: "GET", path: REPO_PATH })).toBe("repo.get");
  expect(edgeIdOf({ method: "GET", path: WORKFLOW_PATH })).toBe(
    "actions.workflow",
  );
  expect(
    edgeIdOf({
      method: "GET",
      path: RUNS_PATH,
      query: { per_page: "100", page: "1" },
    }),
  ).toBe("actions.workflowRuns");
  const again = await github.actionsWorkflow(FILE, PINS);
  expect(again).toEqual(scan);
  expect(again).not.toBe(scan);
  expect(paths().slice(4)).toEqual([WORKFLOW_PATH, runsPage(1)]);
  expect(github.isCurrent()).toBe(true);
});

test("local: `more` hears of every proven prefix, the last included, and decides each next page; never past the end or page ten", async () => {
  total = 250;
  const github = await connect();
  const all = deeper();
  const scan = await github.actionsWorkflow(FILE, PINS, all);
  expect(all.heard).toEqual([1, 2, 3]);
  expect([scan.prefix.pages, scan.prefix.end, scan.prefix.runs.length]).toEqual(
    [3, true, 250],
  );
  expect(workflowCalls().map((call) => call.path)).toEqual([
    WORKFLOW_PATH,
    runsPage(1),
    runsPage(2),
    runsPage(3),
  ]);

  calls = [];
  const stop: number[] = [];
  const one = await github.actionsWorkflow(FILE, PINS, {
    more: (s) => (stop.push(s.prefix.pages), false),
  });
  expect([stop, one.prefix.pages, workflowCalls().length]).toEqual([[1], 1, 2]);

  // A mutated copy changes nothing the scan returns.
  calls = [];
  const copies = await github.actionsWorkflow(FILE, PINS, {
    more: (s) => {
      (s.prefix.runs as unknown[]).length = 0;
      s.pins.workflowId = 1;
      return false;
    },
  });
  expect([copies.prefix.runs.length, copies.pins]).toEqual([100, PINS]);

  calls = [];
  total = 1_200;
  const ten = deeper();
  const capped = await github.actionsWorkflow(FILE, PINS, ten);
  expect(ten.heard).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect([
    capped.prefix.pages,
    capped.prefix.end,
    capped.prefix.runs.length,
  ]).toEqual([10, false, 1_000]);
  expect(workflowCalls().at(-1)!.path).toBe(runsPage(10));
  expect(workflowCalls()).toHaveLength(11);
});

test("with pins: no repository read unless page 1 is empty, which the repository then proves; another repository or workflow is refused, never retargeted", async () => {
  const github = await connect();
  calls = [];
  total = 0;
  const empty = await github.actionsWorkflow(FILE, PINS, deeper());
  expect([empty.prefix, empty.pins]).toEqual([
    { total: 0, pages: 1, runs: [], end: true },
    PINS,
  ]);
  expect(paths()).toEqual([WORKFLOW_PATH, runsPage(1), REPO_PATH]);

  calls = [];
  const fresh = await github.actionsWorkflow(FILE, undefined);
  expect(fresh.pins).toEqual(PINS);
  expect(paths()).toEqual([REPO_PATH, WORKFLOW_PATH, runsPage(1)]);

  const moved: [string, typeof PINS, string[]][] = [
    [
      "another repository ID",
      { ...PINS, repositoryId: 7 },
      [WORKFLOW_PATH, runsPage(1), REPO_PATH],
    ],
    [
      "another repository node",
      { ...PINS, repositoryNodeId: "R_other" },
      [WORKFLOW_PATH, runsPage(1), REPO_PATH],
    ],
  ];
  for (const [name, pins, sent] of moved) {
    calls = [];
    expect([
      name,
      (await failure(github.actionsWorkflow(FILE, pins))).kind,
      paths(),
    ]).toEqual([name, "repository", sent]);
  }
  total = 3;
  for (const pins of [
    { ...PINS, repositoryId: 7 },
    { ...PINS, repositoryNodeId: "R_other" },
  ]) {
    calls = [];
    expect((await failure(github.actionsWorkflow(FILE, pins))).kind).toBe(
      "repository",
    );
    expect(paths()).toEqual([WORKFLOW_PATH, runsPage(1)]);
  }
  for (const pins of [
    { ...PINS, workflowId: 3161 },
    { ...PINS, workflowNodeId: "W_other" },
  ]) {
    calls = [];
    expect((await failure(github.actionsWorkflow(FILE, pins))).kind).toBe(
      "workflowReplaced",
    );
    expect(paths()).toEqual([WORKFLOW_PATH]);
  }
});

test("a malformed file or pins is invalidWorkflow before any send", async () => {
  const github = await connect();
  calls = [];
  for (const file of [
    "",
    "deploy",
    ".deploy.yml",
    "a/deploy.yml",
    ".github/workflows/deploy.yml",
    "deploy.YML",
    "de ploy.yml",
    "Deploy",
    7,
    null,
  ])
    expect(
      (await failure(github.actionsWorkflow(file as string, undefined))).kind,
    ).toBe("invalidWorkflow");
  for (const pins of [
    {},
    { ...PINS, workflowId: 0 },
    { ...PINS, repositoryNodeId: "" },
    { ...PINS, extra: 1 },
    null,
  ])
    expect(
      (await failure(github.actionsWorkflow(FILE, pins as typeof PINS))).kind,
    ).toBe("invalidWorkflow");
  expect(calls).toEqual([]);
});

test("answers that prove nothing fail with a fixed kind after exactly the sends that led there, with no other read", async () => {
  const at = (target: string, answer: Reply) => async (url: URL) =>
    url.pathname === target ? answer : local(url);
  const cases: [
    string,
    (url: URL) => Promise<Reply>,
    WatchGithubErrorKind,
    string[],
  ][] = [
    [
      "a hidden workflow (404)",
      at(WORKFLOW_PATH, { status: 404, body: SENTINEL }),
      "workflowNotFound",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a hidden repository (404)",
      at(REPO_PATH, { status: 404, body: SENTINEL }),
      "repositoryEvidence",
      [REPO_PATH],
    ],
    [
      "a malformed repository",
      at(REPO_PATH, { body: repoBody("acme/api") }),
      "repositoryEvidence",
      [REPO_PATH],
    ],
    [
      "a paged repository",
      at(REPO_PATH, { body: repoBody(), headers: { link: nextLink(2) } }),
      "repositoryEvidence",
      [REPO_PATH],
    ],
    [
      "a 401",
      at(WORKFLOW_PATH, { status: 401, body: SENTINEL }),
      "denied",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a plain 403",
      at(WORKFLOW_PATH, { status: 403, body: SENTINEL }),
      "denied",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a 301",
      at(WORKFLOW_PATH, {
        status: 301,
        headers: {
          location: `https://api.github.com/repositories/41/${SENTINEL}`,
        },
      }),
      "failed",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a 502",
      at(WORKFLOW_PATH, { status: 502, body: SENTINEL }),
      "failed",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a 202",
      at(WORKFLOW_PATH, { status: 202, body: workflowBody() }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a 204",
      at(WORKFLOW_PATH, { status: 204 }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a paged workflow",
      at(WORKFLOW_PATH, {
        body: workflowBody(),
        headers: { link: nextLink(2) },
      }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a workflow that is JSON-less",
      at(WORKFLOW_PATH, { body: `{${SENTINEL}` }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "another workflow file",
      at(WORKFLOW_PATH, {
        body: workflowBody("acme/web", { path: ".github/workflows/ci.yml" }),
      }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "another repository's workflow",
      at(WORKFLOW_PATH, { body: workflowBody("acme/api") }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH],
    ],
    [
      "a hidden run list (404)",
      at(RUNS_PATH, { status: 404, body: SENTINEL }),
      "workflowNotFound",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "a run list without next",
      at(RUNS_PATH, { body: pageReply("acme/web", 1, 150).body }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "a malformed Link",
      at(RUNS_PATH, {
        ...pageReply("acme/web", 1, 150),
        headers: { link: nextLink(2).replace('"next"', "next") },
      }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "a short page",
      at(RUNS_PATH, {
        body: { total_count: 4, workflow_runs: [row(4), row(3), row(2)] },
      }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "another workflow's run",
      at(RUNS_PATH, {
        body: {
          total_count: 1,
          workflow_runs: [row(1, "acme/web", { workflow_id: 1 })],
        },
      }),
      "workflowEvidence",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "a run of another repository",
      at(RUNS_PATH, {
        body: {
          total_count: 1,
          workflow_runs: [
            row(1, "acme/web", {
              repository: { id: 7, node_id: REPO_NODE, full_name: "acme/web" },
            }),
          ],
        },
      }),
      "repository",
      [REPO_PATH, WORKFLOW_PATH, runsPage(1)],
    ],
  ];
  for (const [name, answer, kind, sent] of cases) {
    calls = [];
    reply = answer;
    const github = await connect();
    const error = await failure(
      github.actionsWorkflow(FILE, undefined, deeper()),
    );
    expect([name, error.kind, paths()]).toEqual([
      name,
      kind,
      ["/user", ...sent],
    ]);
    expect(calls.every((call) => call.redirect === "manual")).toBe(true);
  }
});

test("a deeper page that fails, or moved since page 1, never takes back the shorter prefix the caller already heard of", async () => {
  total = 250;
  for (const page2 of [
    { status: 502, body: SENTINEL },
    {
      body: {
        total_count: 250,
        workflow_runs: Array.from({ length: 100 }, (_, i) => row(151 - i)),
      },
      headers: { link: nextLink(3) },
    },
    {
      body: {
        total_count: 251,
        workflow_runs: Array.from({ length: 100 }, (_, i) => row(150 - i)),
      },
      headers: { link: nextLink(3) },
    },
  ] as Reply[]) {
    calls = [];
    reply = async (url) =>
      url.searchParams.get("page") === "2" ? page2 : local(url);
    const github = await connect();
    const heard: WatchGithubWorkflowScan[] = [];
    const result = await settle(
      github.actionsWorkflow(FILE, PINS, {
        more: (s) => (heard.push(s), true),
      }),
    );
    expect(result).toEqual({
      error: page2.status === 502 ? "failed" : "workflowEvidence",
    });
    expect(heard).toHaveLength(1);
    expect([
      heard[0]!.prefix.pages,
      heard[0]!.prefix.runs.length,
      heard[0]!.prefix.end,
    ]).toEqual([1, 100, false]);
    expect(workflowCalls().map((call) => call.path)).toEqual([
      WORKFLOW_PATH,
      runsPage(1),
      runsPage(2),
    ]);
  }
});

test("an oversize answer is refused unread, its stream cancelled; an oversize throttle keeps its status and deadline", async () => {
  const github = await connect();
  calls = [];
  reply = async (url) =>
    url.pathname === RUNS_PATH
      ? {
          body: "{}",
          headers: { "content-length": String(16 * 1024 * 1024 + 1) },
        }
      : local(url);
  expect((await failure(github.actionsWorkflow(FILE, PINS))).kind).toBe(
    "workflowEvidence",
  );

  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  reply = async (url) =>
    url.pathname === RUNS_PATH
      ? {
          stream: new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
        }
      : local(url);
  expect((await failure(github.actionsWorkflow(FILE, PINS))).kind).toBe(
    "workflowEvidence",
  );
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThanOrEqual(20);

  updateGithubSettings({ enabled: true, token: `${TOKEN}-oversize` });
  const throttled = await connect();
  reply = async (url) =>
    url.pathname === RUNS_PATH
      ? {
          status: 429,
          body: "x".repeat(16 * 1024 * 1024 + 1),
          headers: { "retry-after": "60" },
        }
      : local(url);
  const before = Date.now();
  const error = await failure(throttled.actionsWorkflow(FILE, PINS));
  expect(error.kind).toBe("throttled");
  expect(error.retryAt).toBeGreaterThanOrEqual(before + 59_000);
});

test("rate limits: a 429 and a rate-limited 403 on a run page are throttles keeping GitHub's deadline; the shared cooldown then holds the next scan before it leaves", async () => {
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  const cases: [string, Reply, number][] = [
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
  ];
  let principal = 0;
  for (const [name, answer, retryAt] of cases) {
    principal += 1;
    updateGithubSettings({
      enabled: true,
      token: `${TOKEN}-rate-${principal}`,
    });
    calls = [];
    reply = async (url) => (url.pathname === RUNS_PATH ? answer : local(url));
    const github = await connect();
    const before = Date.now();
    const error = await failure(github.actionsWorkflow(FILE, PINS));
    expect([name, error.kind, workflowCalls().length]).toEqual([
      name,
      "throttled",
      2,
    ]);
    if (retryAt === -1) {
      expect(error.retryAt).toBeGreaterThanOrEqual(before + 119_000);
      expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 120_000);
    } else expect([name, error.retryAt]).toEqual([name, retryAt]);
  }
  updateGithubSettings({ enabled: true, token: `${TOKEN}-rate-hold` });
  reply = async (url) =>
    url.pathname === RUNS_PATH
      ? {
          status: 403,
          body: "Forbidden",
          headers: { "x-ratelimit-remaining": "0" },
        }
      : local(url);
  const at = Date.now();
  const guarded = await connect("acme", "web", {
    beforeDispatch: githubWatchDispatchGuard(() => at + 1),
  });
  const error = await failure(guarded.actionsWorkflow(FILE, PINS));
  expect(noteGithubWatchThrottle(error, at)).toBe(at + 15 * 60_000);
  calls = [];
  reply = async (url) => local(url);
  expect(await settle(guarded.actionsWorkflow(FILE, PINS))).toHaveProperty(
    "error.until",
    at + 15 * 60_000,
  );
  expect(calls).toEqual([]);
});

test("demand is told each read's page and guards each send with beforeDispatch's core budget; a refusal leaves that read and every later one unsent and arrives unchanged; so does a throw from `more`", async () => {
  total = 250;
  const resources: string[] = [];
  const github = await connect("acme", "web", {
    beforeDispatch: (_budget, resource) => resources.push(resource),
  });
  const told: (number | undefined)[] = [];
  await github.actionsWorkflow(FILE, undefined, {
    ...deeper(),
    demand: (page) => told.push(page),
  });
  expect(resources).toEqual(["core", "core", "core", "core", "core", "core"]); // proof, repository, workflow, three pages
  // Twice per read: before it is dispatched and at its send.
  expect(told).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    1,
    1,
    2,
    2,
    3,
    3,
  ]);

  const gone = new Error("gone");
  for (const [name, demand, sent] of [
    [
      "before the scan",
      () => {
        throw gone;
      },
      [],
    ],
    [
      "page 2 at its pre-check",
      (page: number | undefined) => {
        if (page === 2) throw gone;
      },
      [WORKFLOW_PATH, runsPage(1)],
    ],
    [
      "page 1 at its send",
      (() => {
        let seen = 0;
        return (page: number | undefined) => {
          if (page === 1 && ++seen > 1) throw gone;
        };
      })(),
      [WORKFLOW_PATH],
    ],
  ] as [string, (page: number | undefined) => void, string[]][]) {
    calls = [];
    expect([
      name,
      await github
        .actionsWorkflow(FILE, PINS, { ...deeper(), demand })
        .catch((e: unknown) => e),
    ]).toEqual([name, gone]);
    expect([name, paths()]).toEqual([name, sent]);
  }
  calls = [];
  expect(
    await github
      .actionsWorkflow(FILE, PINS, {
        more: () => {
          throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect(paths()).toEqual([WORKFLOW_PATH, runsPage(1)]);

  const hold = new Error("cooling down");
  let holding = false;
  const held = await connect("acme", "web", {
    beforeDispatch: () => {
      if (holding) throw hold;
    },
  });
  holding = true;
  calls = [];
  expect(await held.actionsWorkflow(FILE, PINS).catch((e: unknown) => e)).toBe(
    hold,
  );
  expect(calls).toEqual([]);
});

test("a cancelled batch fails as aborted; a read that times out fails as failed with no second send; each read is bounded to 15 seconds", async () => {
  const controller = new AbortController();
  const github = await connect("acme", "web", { signal: controller.signal });
  calls = [];
  const sent = deferred();
  const hang = async (
    url: URL,
    signal: AbortSignal | undefined,
  ): Promise<Reply> => {
    if (url.pathname !== RUNS_PATH) return local(url);
    sent.resolve();
    await new Promise((_resolve, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason as Error)),
    );
    return {};
  };
  reply = hang;
  const pending = github.actionsWorkflow(FILE, PINS);
  await sent.promise;
  controller.abort();
  expect((await failure(pending)).kind).toBe("aborted");
  expect(workflowCalls()).toHaveLength(2);

  const timeouts: number[] = [];
  const fire = new AbortController();
  const original = AbortSignal.timeout.bind(AbortSignal);
  reply = async (url) => local(url);
  const fresh = await connect();
  calls = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    timeouts.push(ms);
    return ms === 15_000 && timeouts.length === 2 ? fire.signal : original(ms);
  });
  const timeoutSent = deferred();
  reply = async (url, signal) => {
    if (url.pathname !== RUNS_PATH) return local(url);
    timeoutSent.resolve();
    return hang(url, signal);
  };
  const timing = fresh.actionsWorkflow(FILE, PINS);
  await timeoutSent.promise;
  expect(timeouts).toEqual([15_000, 15_000]);
  fire.abort(new DOMException("timed out", "TimeoutError"));
  expect((await failure(timing)).kind).toBe("failed");
  expect(workflowCalls()).toHaveLength(2);
  expect(fresh.isCurrent()).toBe(true);
});

test("local revalidation: an unchanged page is served from the same principal's ETag with its cached Link and proven again; a live malformed Link on the 304 is refused", async () => {
  updateGithubSettings({ enabled: true, token: `${TOKEN}-etag` });
  total = 150;
  let page1: Reply = {
    ...pageReply("acme/web", 1),
    headers: { ...pageReply("acme/web", 1).headers, etag: '"p1"' },
  };
  reply = async (url) =>
    url.searchParams.get("page") === "1" ? page1 : local(url);
  const github = await connect();
  const first = await github.actionsWorkflow(FILE, PINS, deeper());
  expect(first.prefix.pages).toBe(2);
  page1 = { status: 304, headers: { etag: '"p1"' } };
  calls = [];
  const again = await github.actionsWorkflow(FILE, PINS, deeper());
  expect(again).toEqual(first);
  expect(workflowCalls().map((call) => [call.path, call.ifNoneMatch])).toEqual([
    [WORKFLOW_PATH, null],
    [runsPage(1), '"p1"'],
    [runsPage(2), null],
  ]);
  page1 = {
    status: 304,
    headers: { etag: '"p1"', link: "<https://x.test/2>; rel=next" },
  };
  expect(
    (await failure(github.actionsWorkflow(FILE, PINS, deeper()))).kind,
  ).toBe("workflowEvidence");
});

/** A Link naming page `page` of the workflow's runs as `rel`. */
const relLink = (rel: string, page: number) =>
  `<https://api.github.com/repositories/41/actions/workflows/${WORKFLOW}/runs?per_page=100&page=${page}>; rel="${rel}"`;

test("a detail answer names no Link at all: a malformed or paging Link on the repository or the workflow, live or served by a 304 from the cache, is refused before any dependent send", async () => {
  const links = [
    relLink("prev", 1),
    relLink("last", 2),
    relLink("first", 1),
    nextLink(2),
    "not a link",
    "",
  ];
  let principal = 0;
  const fresh = () =>
    updateGithubSettings({
      enabled: true,
      token: `${TOKEN}-detail-${++principal}`,
    });
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const [where, kind, sent] of [
    [REPO_PATH, "repositoryEvidence", [REPO_PATH]],
    [WORKFLOW_PATH, "workflowEvidence", [REPO_PATH, WORKFLOW_PATH]],
  ] as const)
    for (const link of links) {
      fresh();
      reply = async (url) =>
        url.pathname === where
          ? { ...local(url), headers: { link } }
          : local(url);
      const github = await connect();
      calls = [];
      const kindSeen = await outcome(github.actionsWorkflow(FILE, undefined));
      seen.push([where, link, kindSeen, paths()]);
      wanted.push([where, link, kind, sent]);
    }

  // Revalidated: a 304's live Link replaces the cached one, and a cached
  // Link is served again with a later 304; either way it is refused.
  for (const [where, pins, kind, sent] of [
    [REPO_PATH, undefined, "repositoryEvidence", [REPO_PATH]],
    [WORKFLOW_PATH, PINS, "workflowEvidence", [WORKFLOW_PATH]],
  ] as const)
    for (const link of [relLink("prev", 1), "not a link"]) {
      fresh();
      let detail: Reply = { headers: { etag: '"d1"' } };
      reply = async (url) =>
        url.pathname === where
          ? detail.status === 304
            ? detail
            : { ...local(url), headers: detail.headers! }
          : local(url);
      const github = await connect();
      await github.actionsWorkflow(FILE, pins);
      for (const [name, next] of [
        [
          "a live Link on a 304",
          { status: 304, headers: { etag: '"d1"', link } },
        ],
        [
          "the cached Link on a plain 304",
          { status: 304, headers: { etag: '"d1"' } },
        ],
      ] as const) {
        detail = next;
        calls = [];
        const kindSeen = await outcome(github.actionsWorkflow(FILE, pins));
        seen.push([
          where,
          name,
          link,
          kindSeen,
          paths(),
          calls[0]?.ifNoneMatch,
        ]);
        wanted.push([where, name, link, kind, sent, '"d1"']);
      }
    }
  // Served from the cache with a Link the first answer already carried.
  fresh();
  let repository: Reply = { headers: { etag: '"d2"', link: "not a link" } };
  reply = async (url) =>
    url.pathname === REPO_PATH
      ? repository.status === 304
        ? repository
        : { ...local(url), headers: repository.headers! }
      : local(url);
  const cached = await connect();
  seen.push(["cached", await outcome(cached.actionsWorkflow(FILE, undefined))]);
  repository = { status: 304, headers: { etag: '"d2"' } };
  calls = [];
  seen.push([
    "cached",
    await outcome(cached.actionsWorkflow(FILE, undefined)),
    calls.map((call) => [call.path, call.ifNoneMatch]),
  ]);
  wanted.push(
    ["cached", "repositoryEvidence"],
    ["cached", "repositoryEvidence", [[REPO_PATH, '"d2"']]],
  );
  expect(seen).toEqual(wanted);
});

test("an empty first page proves nothing while its Link contradicts it, live or revalidated; the repository is then never read", async () => {
  total = 0;
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const link of [
    relLink("last", 2),
    relLink("prev", 1),
    '<>; rel="first"',
    relLink("first", 1),
    nextLink(2),
  ]) {
    reply = async (url) =>
      url.pathname === RUNS_PATH
        ? { ...local(url), headers: { link } }
        : local(url);
    const github = await connect();
    calls = [];
    seen.push([
      link,
      await outcome(github.actionsWorkflow(FILE, PINS)),
      paths(),
    ]);
    wanted.push([link, "workflowEvidence", [WORKFLOW_PATH, runsPage(1)]]);
  }
  updateGithubSettings({ enabled: true, token: `${TOKEN}-empty-etag` });
  let page1: Reply = { headers: { etag: '"e0"' } };
  reply = async (url) =>
    url.pathname === RUNS_PATH
      ? page1.status === 304
        ? page1
        : { ...local(url), headers: page1.headers! }
      : local(url);
  const github = await connect();
  const empty = await github.actionsWorkflow(FILE, PINS);
  expect([empty.prefix.runs, empty.prefix.end]).toEqual([[], true]);
  for (const [name, next] of [
    [
      "a live Link on a 304",
      { status: 304, headers: { etag: '"e0"', link: relLink("last", 2) } },
    ],
    [
      "the cached Link on a plain 304",
      { status: 304, headers: { etag: '"e0"' } },
    ],
  ] as const) {
    page1 = next;
    calls = [];
    seen.push([
      name,
      await outcome(github.actionsWorkflow(FILE, PINS)),
      calls.map((call) => [call.path, call.ifNoneMatch]),
    ]);
    wanted.push([
      name,
      "workflowEvidence",
      [
        [WORKFLOW_PATH, null],
        [runsPage(1), '"e0"'],
      ],
    ]);
  }
  expect(seen).toEqual(wanted);
});

test("an overlapping revalidation is judged by its own live Link: one another answer replaced the entry under meanwhile still refuses a malformed one", async () => {
  updateGithubSettings({ enabled: true, token: `${TOKEN}-overlap` });
  total = 150;
  const config = githubConfigForRepo("acme", "web")!;
  const options = { answeredBy: () => true };
  const locator = { owner: "acme", repo: "web", file: FILE };
  const first = pageReply("acme/web", 1);
  let page1: () => Promise<Reply> = async () => ({
    ...first,
    headers: { ...first.headers, etag: '"o1"' },
  });
  reply = async (url) =>
    url.searchParams.get("page") === "1" ? page1() : local(url);
  expect(
    await githubActionsWorkflowRunsPage(config, locator, PINS, 1, options),
  ).toMatchObject({ page: 1, next: true });
  const held = deferred();
  let sends = 0;
  page1 = async () => {
    sends += 1;
    if (sends === 1) {
      await held.promise;
      return {
        status: 304,
        headers: { etag: '"o1"', link: "not a link" },
      };
    }
    return {
      status: 304,
      headers: {
        etag: '"o1"',
        link: `${nextLink(2)}, ${relLink("last", 2)}`,
      },
    };
  };
  const overlapped = githubActionsWorkflowRunsPage(
    config,
    locator,
    PINS,
    1,
    options,
  ).catch((e: unknown) => e);
  await vi.waitFor(() => expect(sends).toBe(1));
  expect(
    await githubActionsWorkflowRunsPage(config, locator, PINS, 1, options),
  ).toMatchObject({ page: 1, next: true });
  held.resolve();
  const error = await overlapped;
  expect(error).toBeInstanceOf(GithubWorkflowRefusal);
  expect((error as GithubWorkflowRefusal).kind).toBe("evidence");
});

test("an overlapping full answer is judged by its own Link: two under one ETag, the older arriving after the newer was cached with its next page, still refuses a malformed one", async () => {
  updateGithubSettings({ enabled: true, token: `${TOKEN}-overlap-200` });
  total = 150;
  const options = { answeredBy: () => true };
  const locator = { owner: "acme", repo: "web", file: FILE };
  const first = pageReply("acme/web", 1);
  let page1: () => Promise<Reply> = async () => first;
  reply = async (url) =>
    url.searchParams.get("page") === "1" ? page1() : local(url);
  const fresh = githubConfigForRepo("acme", "web")!;
  const heldFull = deferred();
  let full = 0;
  page1 = async () => {
    full += 1;
    if (full === 1) {
      await heldFull.promise;
      return { ...first, headers: { etag: '"o2"', link: "not a link" } };
    }
    return { ...first, headers: { ...first.headers, etag: '"o2"' } };
  };
  const older = githubActionsWorkflowRunsPage(
    fresh,
    locator,
    PINS,
    1,
    options,
  ).catch((e: unknown) => e);
  await vi.waitFor(() => expect(full).toBe(1));
  expect(
    await githubActionsWorkflowRunsPage(fresh, locator, PINS, 1, options),
  ).toMatchObject({ page: 1, next: true });
  heldFull.resolve();
  const olderError = await older;
  expect(olderError).toBeInstanceOf(GithubWorkflowRefusal);
  expect((olderError as GithubWorkflowRefusal).kind).toBe("evidence");
});

/** A stream that errors after a prefix of upstream text. */
const brokenStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`{"message":"${SENTINEL}`));
      controller.error(new TypeError(SENTINEL));
    },
  });

/** A declared-oversize stream whose cancellation rejects. */
const declaredOversize = () => ({
  headers: { "content-length": String(16 * 1024 * 1024 + 1) },
  stream: new ReadableStream<Uint8Array>({
    cancel() {
      return Promise.reject(new Error(SENTINEL));
    },
  }),
});

/** A stream past 16 MiB, one MiB at a time, whose cancellation rejects. */
const streamedOversize = () => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
    },
    cancel() {
      return Promise.reject(new Error(SENTINEL));
    },
  });
};

test("a throttle keeps its status, account, quota and deadline when its body cannot be read or its cancellation rejects; other statuses keep theirs; a success whose body failed is never a result", async () => {
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  const modes: Record<"read" | "declared" | "streamed", () => Reply> = {
    read: () => ({ stream: brokenStream() }),
    declared: declaredOversize,
    streamed: () => ({ stream: streamedOversize() }),
  };
  const throttles: [
    string,
    number,
    Record<string, string>,
    "retryAfter" | "reset" | "fallback",
  ][] = [
    ["a 429 with Retry-After", 429, { "retry-after": "120" }, "retryAfter"],
    [
      "a 429 with an exhausted window",
      429,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      "reset",
    ],
    [
      "a 403 with an exhausted window",
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      "reset",
    ],
    [
      "a 403 with a whole zero and no reset",
      403,
      { "x-ratelimit-remaining": "0" },
      "fallback",
    ],
  ];
  let principal = 0;
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const [mode, body] of Object.entries(modes))
    for (const [name, status, headers, deadline] of throttles) {
      resetGithubWatchCooldown();
      updateGithubSettings({
        enabled: true,
        token: `${TOKEN}-body-${++principal}`,
      });
      reply = async (url) => {
        if (url.pathname !== RUNS_PATH) return local(url);
        const answer = body();
        return {
          ...answer,
          status,
          headers: { ...headers, ...answer.headers },
        };
      };
      const github = await connect();
      calls = [];
      const before = Date.now();
      const result = github.actionsWorkflow(FILE, PINS);
      const kind = await outcome(result);
      const error = await result.then(
        () => undefined,
        (e: unknown) => e as WatchGithubError,
      );
      const retryAt = error?.retryAt;
      const at = Date.now();
      const met =
        deadline === "retryAfter"
          ? retryAt !== undefined &&
            retryAt >= before + 119_000 &&
            retryAt <= Date.now() + 120_000
          : deadline === "reset"
            ? retryAt === reset * 1_000
            : retryAt === undefined &&
              noteGithubWatchThrottle(error, at) === at + 15 * 60_000;
      seen.push([
        `${mode}: ${name}`,
        kind,
        paths(),
        github.isCurrent(),
        met ? deadline : retryAt,
        github.budget(),
      ]);
      wanted.push([
        `${mode}: ${name}`,
        "throttled",
        [WORKFLOW_PATH, runsPage(1)],
        true,
        deadline,
        deadline === "reset" ? { remaining: 0, resetAt: reset * 1_000 } : null,
      ]);
    }
  // Ordinary controls: the status stands, never a throttle and never a result.
  const controls: [string, number, () => Reply, WatchGithubErrorKind][] = [
    ["a 200 whose body fails", 200, modes.read, "failed"],
    [
      "a declared oversize 200 whose cancel rejects",
      200,
      modes.declared,
      "workflowEvidence",
    ],
    [
      "a streamed oversize 200 whose cancel rejects",
      200,
      modes.streamed,
      "workflowEvidence",
    ],
    ["a 500 whose body fails", 500, modes.read, "failed"],
    ["a plain 403 whose body fails", 403, modes.read, "denied"],
    ["a 404 whose body fails", 404, modes.read, "workflowNotFound"],
  ];
  for (const [name, status, body, kind] of controls) {
    resetGithubWatchCooldown();
    updateGithubSettings({
      enabled: true,
      token: `${TOKEN}-control-${++principal}`,
    });
    const more = vi.fn(() => true);
    reply = async (url) =>
      url.pathname === RUNS_PATH ? { ...body(), status } : local(url);
    const github = await connect();
    calls = [];
    seen.push([
      name,
      await outcome(github.actionsWorkflow(FILE, PINS, { more })),
      paths(),
      more.mock.calls.length,
    ]);
    wanted.push([name, kind, [WORKFLOW_PATH, runsPage(1)], 0]);
  }
  expect(seen).toEqual(wanted);
});

/**
 * Makes every 15-second per-GET bound from now on `fire`'s signal; other
 * bounds stay real.
 */
function controlledDeadline(): AbortController {
  const fire = new AbortController();
  const original = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
    ms === 15_000 ? fire.signal : original(ms),
  );
  return fire;
}

const expire = (fire: AbortController) =>
  fire.abort(new DOMException("timed out", "TimeoutError"));

/** Lets every pending callback and timer of this turn run. */
const drain = async () => {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setImmediate(resolve));
};

test("a success that arrives as its 15-second bound fires is never parsed, used or cached, on the workflow or a run page, fresh or revalidated", async () => {
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const [index, route] of [WORKFLOW_PATH, RUNS_PATH].entries()) {
    updateGithubSettings({ enabled: true, token: `${TOKEN}-late-${index}` });
    const github = await connect();
    const fire = controlledDeadline();
    const parse = JSON.parse.bind(JSON);
    let parsedLate = 0;
    vi.spyOn(JSON, "parse").mockImplementation((text: string, ...rest) => {
      if (fire.signal.aborted && String(text).includes(SENTINEL))
        parsedLate += 1;
      return parse(text, ...(rest as []));
    });
    reply = async (url) => {
      if (url.pathname !== route) return local(url);
      expire(fire);
      const answer = local(url);
      return {
        ...answer,
        headers: { ...answer.headers, etag: '"late"' },
        late: true,
      };
    };
    const more = vi.fn(() => true);
    calls = [];
    const kind = await outcome(github.actionsWorkflow(FILE, PINS, { more }));
    seen.push([route, kind, parsedLate, more.mock.calls.length, calls.length]);
    wanted.push([route, "failed", 0, 0, route === WORKFLOW_PATH ? 1 : 2]);
    vi.restoreAllMocks();
    reply = async (url) => local(url);
    calls = [];
    await github.actionsWorkflow(FILE, PINS);
    seen.push([route, calls.map((call) => call.ifNoneMatch)]);
    wanted.push([route, [null, null]]);
  }

  // A late 304 neither refreshes nor replaces the cached entry: its live
  // malformed Link is never stored for the next revalidation.
  updateGithubSettings({ enabled: true, token: `${TOKEN}-late-304` });
  let page1: Reply = {
    ...pageReply("acme/web", 1),
    headers: { etag: '"l1"' },
  };
  let fire: AbortController | undefined;
  reply = async (url) => {
    if (url.pathname !== RUNS_PATH) return local(url);
    if (page1.late) expire(fire!);
    return page1;
  };
  const github = await connect();
  const first = await github.actionsWorkflow(FILE, PINS);
  fire = controlledDeadline();
  page1 = {
    status: 304,
    headers: { etag: '"l1"', link: "not a link" },
    late: true,
  };
  seen.push(["late 304", await outcome(github.actionsWorkflow(FILE, PINS))]);
  wanted.push(["late 304", "failed"]);
  vi.restoreAllMocks();
  page1 = { status: 304, headers: { etag: '"l1"' } };
  calls = [];
  seen.push([
    "next 304",
    await settle(github.actionsWorkflow(FILE, PINS)),
    calls.map((call) => call.ifNoneMatch),
  ]);
  wanted.push(["next 304", { value: first }, [null, '"l1"']]);
  expect(seen).toEqual(wanted);
});

test("the 15-second bound holds through the body and its cleanup: a pending read or a cancellation still pending settles the scan when it fires, a refusal's throttle kept; a caller's abort is aborted; no listener is left behind", async () => {
  type Hold = {
    stream: ReadableStream<Uint8Array>;
    release: () => void;
    cancelled: () => boolean;
    headers?: Record<string, string>;
  };
  const pendingRead = (): Hold => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    return {
      stream: new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          cancelled = true;
        },
      }),
      release: () => {
        try {
          controller.close();
        } catch {
          // Already cancelled.
        }
      },
      cancelled: () => cancelled,
    };
  };
  const pendingCancel = (declared: boolean): Hold => {
    const done = deferred();
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    return {
      stream: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!declared) controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
          return done.promise;
        },
      }),
      release: done.resolve,
      cancelled: () => cancelled,
      ...(declared
        ? { headers: { "content-length": String(16 * 1024 * 1024 + 1) } }
        : {}),
    };
  };
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  const cases: [
    string,
    () => Hold,
    number,
    Record<string, string>,
    WatchGithubErrorKind,
  ][] = [];
  for (const [hold, make] of [
    ["a pending read", pendingRead],
    ["a declared oversize cancel", () => pendingCancel(true)],
    ["a streamed oversize cancel", () => pendingCancel(false)],
  ] as const)
    cases.push(
      [
        `${hold}, 200`,
        make,
        200,
        {},
        hold === "a pending read" ? "failed" : "workflowEvidence",
      ],
      [`${hold}, 429`, make, 429, { "retry-after": "60" }, "throttled"],
      [
        `${hold}, rate-limited 403`,
        make,
        403,
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
        "throttled",
      ],
    );
  let principal = 0;
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const [name, make, status, headers, kind] of cases) {
    resetGithubWatchCooldown();
    updateGithubSettings({
      enabled: true,
      token: `${TOKEN}-hold-${++principal}`,
    });
    const github = await connect();
    calls = [];
    const fire = controlledDeadline();
    const hold = make();
    const began = deferred();
    reply = async (url) => {
      if (url.pathname !== RUNS_PATH) return local(url);
      began.resolve();
      return {
        status,
        headers: { ...headers, ...hold.headers },
        stream: hold.stream,
      };
    };
    const more = vi.fn(() => true);
    let settled = false;
    const result = settle(github.actionsWorkflow(FILE, PINS, { more })).finally(
      () => (settled = true),
    );
    await began.promise;
    await drain();
    const early = settled;
    expire(fire);
    await drain();
    const onDeadline = settled;
    hold.release();
    seen.push([
      name,
      early,
      onDeadline,
      await result.then((ended) =>
        "error" in ended ? ended.error : "accepted",
      ),
      more.mock.calls.length,
      hold.cancelled(),
      paths(),
      status === 403 ? github.budget() : null,
    ]);
    wanted.push([
      name,
      false,
      true,
      kind,
      0,
      true,
      [WORKFLOW_PATH, runsPage(1)],
      status === 403 ? { remaining: 0, resetAt: reset * 1_000 } : null,
    ]);
    vi.restoreAllMocks();
  }

  // The caller's own abort while the body is pending: aborted at once.
  const controller = new AbortController();
  updateGithubSettings({ enabled: true, token: `${TOKEN}-hold-caller` });
  const github = await connect("acme", "web", { signal: controller.signal });
  const hold = pendingRead();
  const began = deferred();
  reply = async (url) => {
    if (url.pathname !== RUNS_PATH) return local(url);
    began.resolve();
    return { stream: hold.stream };
  };
  let settled = false;
  const result = settle(github.actionsWorkflow(FILE, PINS)).finally(
    () => (settled = true),
  );
  await began.promise;
  // The answer has arrived and its body read is pending.
  await drain();
  controller.abort();
  await drain();
  const onAbort = settled;
  hold.release();
  seen.push(["caller abort", onAbort, await result, hold.cancelled()]);
  wanted.push(["caller abort", true, { error: "aborted" }, true]);
  expect(seen).toEqual(wanted);

  // A scan that completes leaves no abort listener on its bounds.
  updateGithubSettings({ enabled: true, token: `${TOKEN}-hold-clean` });
  const clean = await connect();
  const fire = controlledDeadline();
  total = 150;
  reply = async (url) => local(url);
  expect((await clean.actionsWorkflow(FILE, PINS, deeper())).prefix.pages).toBe(
    2,
  );
  expect(getEventListeners(fire.signal, "abort")).toEqual([]);
});

test("a route change while a run page is in flight fails the scan as changed, and the proof is no longer current", async () => {
  const github = await connect();
  reply = async (url) => {
    if (url.pathname === RUNS_PATH)
      updateGithubSettings({ token: `${TOKEN}-2` });
    return local(url);
  };
  expect((await failure(github.actionsWorkflow(FILE, PINS))).kind).toBe(
    "changed",
  );
  expect(github.isCurrent()).toBe(false);
  calls = [];
  expect((await failure(github.actionsWorkflow(FILE, PINS))).kind).toBe(
    "changed",
  );
  expect(calls).toEqual([]);
});

test("the provider reads alone: a locator, pins or page outside the grammar is refused before any send; another principal's answer is refused", async () => {
  const config = githubConfigForRepo("acme", "web")!;
  const options = {
    answeredBy: (principal: string) =>
      githubAnswerIsFrom(config, principal, "octo"),
  };
  const locator = { owner: "acme", repo: "web", file: FILE };
  calls = [];
  const refusals: (() => Promise<unknown>)[] = [
    () =>
      githubWorkflowRepository(
        config,
        { owner: "acme/x", repo: "web" },
        options,
      ),
    () =>
      githubWorkflowRepository(config, { owner: "acme", repo: ".." }, options),
    () =>
      githubActionsWorkflow(config, { ...locator, file: "a/b.yml" }, options),
    () =>
      githubActionsWorkflow(config, { ...locator, repo: "we%2Fb" }, options),
    () => githubActionsWorkflowRunsPage(config, locator, PINS, 0, options),
    () => githubActionsWorkflowRunsPage(config, locator, PINS, 11, options),
    () =>
      githubActionsWorkflowRunsPage(
        config,
        locator,
        { ...PINS, workflowId: 0 },
        1,
        options,
      ),
    () =>
      githubActionsWorkflowRunsPage(
        config,
        { ...locator, file: "x" },
        PINS,
        1,
        options,
      ),
  ];
  for (const read of refusals) {
    const error = await read().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubWorkflowRefusal);
    expect((error as GithubWorkflowRefusal).kind).toBe("locator");
  }
  expect(calls).toEqual([]);
  expect(
    await githubActionsWorkflowRunsPage(config, locator, PINS, 1, options),
  ).toMatchObject({ page: 1, total: 3, next: false });
  expect(
    await githubActionsWorkflowRunsPage(config, locator, PINS, 10, options),
  ).toEqual({ page: 10, total: 3, runs: [], next: false });
  expect(paths()).toEqual([runsPage(1), runsPage(10)]);
  calls = [];
  for (const read of [
    () =>
      githubWorkflowRepository(config, locator, { answeredBy: () => false }),
    () => githubActionsWorkflow(config, locator, { answeredBy: () => false }),
    () =>
      githubActionsWorkflowRunsPage(config, locator, PINS, 1, {
        answeredBy: () => false,
      }),
  ])
    expect(await read().catch((e: unknown) => e)).toBeInstanceOf(
      GithubPrincipalChanged,
    );
  expect(paths()).toEqual([REPO_PATH, WORKFLOW_PATH, runsPage(1)]);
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
  const result = defaultReply(request.path, new URLSearchParams(request.query));
  return {
    ok: true,
    answer: {
      status: result.status ?? 200,
      headers: result.headers ?? {},
      body: JSON.stringify(result.body),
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

const edgeWorkflow = () =>
  edge.filter((request) => request.path.includes("/actions/"));

test.each(["app", "pat"] as const)(
  "gateway (%s lane): every read goes through the edge's allowlist exactly as sent, untagged, never falling back to a local token",
  async (lane) => {
    await clientMode();
    total = 150;
    const owner = lane === "pat" ? "beta" : "acme";
    const github = await connect(owner, "web");
    const scan = await github.actionsWorkflow(FILE, undefined, deeper());
    expect([
      scan.pins,
      scan.prefix.pages,
      scan.prefix.end,
      scan.prefix.runs.length,
    ]).toEqual([PINS, 2, true, 150]);
    const credential = lane === "pat" ? { credential: "pat" } : {};
    const base = `/repos/${owner}/web`;
    expect(edge).toEqual([
      { method: "GET", path: "/user", query: {}, ...credential },
      { method: "GET", path: base, query: {}, ...credential },
      {
        method: "GET",
        path: `${base}/actions/workflows/${FILE}`,
        query: {},
        ...credential,
      },
      {
        method: "GET",
        path: `${base}/actions/workflows/${WORKFLOW}/runs`,
        query: { per_page: "100", page: "1" },
        ...credential,
      },
      {
        method: "GET",
        path: `${base}/actions/workflows/${WORKFLOW}/runs`,
        query: { per_page: "100", page: "2" },
        ...credential,
      },
    ]);
    expect(
      edge
        .slice(1)
        .map((request) => edgeIdOf(request as Parameters<typeof edgeIdOf>[0])),
    ).toEqual([
      "repo.get",
      "actions.workflow",
      "actions.workflowRuns",
      "actions.workflowRuns",
    ]);
    expect(calls).toEqual([]);
  },
);

test("gateway: an edge without the workflow routes fails as unsupported, never through another route", async () => {
  await clientMode();
  for (const refused of [WORKFLOW_PATH, RUNS_PATH]) {
    edge = [];
    answer = async (request) =>
      request.path === refused
        ? { ok: false, code: "github_not_allowed" }
        : edgeDefault(request);
    const github = await connect();
    expect((await failure(github.actionsWorkflow(FILE, PINS))).kind).toBe(
      "unsupported",
    );
    expect(edgeWorkflow().at(-1)!.path).toBe(refused);
  }
  edge = [];
  answer = async (request) =>
    request.path === REPO_PATH
      ? { ok: false, code: "github_not_allowed" }
      : edgeDefault(request);
  expect(
    (await failure((await connect()).actionsWorkflow(FILE, undefined))).kind,
  ).toBe("unsupported");
  expect(edgeWorkflow()).toEqual([]);
  expect(calls).toEqual([]);
});

test("gateway: an answer under another login refuses it, even as an error, and ends currency for the whole proof", async () => {
  await clientMode();
  for (const [target, status] of [
    [WORKFLOW_PATH, 200],
    [RUNS_PATH, 200],
    [RUNS_PATH, 404],
    [REPO_PATH, 500],
  ] as const) {
    edge = [];
    answer = async (request) => {
      if (request.path !== target) return edgeDefault(request);
      const result = edgeDefault(request);
      return result.ok
        ? { ok: true, answer: { ...result.answer, status, login: "mallory" } }
        : result;
    };
    const batch = watchGithubBatch();
    const [web, api] = await Promise.all([
      batch.connect({ owner: "acme", repo: "web" }),
      batch.connect({ owner: "acme", repo: "api" }),
    ]);
    expect((await failure(web.actionsWorkflow(FILE, undefined))).kind).toBe(
      "account",
    );
    expect([web.isCurrent(), api.isCurrent()]).toEqual([false, false]);
    expect((await failure(api.actionsWorkflow(FILE, undefined))).kind).toBe(
      "account",
    );
    expect(edge.at(-1)!.path).toBe(target);
  }
});

test("gateway: a page queued behind another flow whose demand has gone by the time it leaves is never sent; a busy page is retried, guarded again, only while still wanted", async () => {
  await clientMode({ inFlight: 1 });
  total = 150;
  const config = githubConfigForRepo("acme", "web")!;
  const held = deferred();
  const started = deferred();
  answer = async (request) => {
    if (request.path !== "/repos/acme/hold") return edgeDefault(request);
    started.resolve();
    await held.promise;
    return ok({}, "octo");
  };
  const github = await connect();
  let wanted = true;
  const gone = new Error("gone");
  let holding: Promise<unknown> | undefined;
  const scan = settle(
    github.actionsWorkflow(FILE, PINS, {
      demand: (page) => {
        if (page === 2 && !wanted) throw gone;
      },
      more: () => {
        holding = githubRequest(config, "GET", "/repos/acme/hold").catch(
          () => undefined,
        );
        return true;
      },
    }),
  );
  await started.promise;
  wanted = false;
  held.resolve();
  await holding;
  expect(await scan).toEqual({ error: gone });
  expect(edgeWorkflow().map((request) => request.query.page)).toEqual([
    undefined,
    "1",
  ]);

  handle?.uninstall();
  await clientMode({ busyRetryMs: [1] });
  let busy = 0;
  let onBusy = (): void => {};
  answer = async (request) => {
    if (
      request.path === RUNS_PATH &&
      request.query.page === "1" &&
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
      if (resource === "core") guards += 1;
    },
  };
  wanted = true;
  onBusy = () => {
    wanted = false;
  };
  const dropped = await connect("acme", "web", options);
  guards = 0;
  expect(
    await dropped
      .actionsWorkflow(FILE, PINS, {
        demand: (page) => {
          if (page === 1 && !wanted) throw gone;
        },
      })
      .catch((e: unknown) => e),
  ).toBe(gone);
  expect([busy, guards]).toEqual([1, 2]);

  busy = 0;
  onBusy = () => {};
  const retried = await connect("acme", "web", options);
  guards = 0;
  expect((await retried.actionsWorkflow(FILE, PINS)).prefix.pages).toBe(1);
  expect([busy, guards]).toEqual([2, 3]);
});

test("gateway revalidation: the same login's unchanged page is served with its cached Link; a 304 under another login is refused as account", async () => {
  await clientMode();
  total = 150;
  const login = "octo-etag";
  let page1: (request: GithubGatewayRequest) => RemoteGithubResult = (
    request,
  ) => {
    const result = edgeDefault(request);
    return result.ok
      ? {
          ok: true,
          answer: {
            ...result.answer,
            headers: { ...result.answer.headers, etag: '"g1"' },
            login,
          },
        }
      : result;
  };
  answer = async (request) => {
    if (request.path === "/user") return ok(user({ login }), login);
    if (request.query.page === "1") return page1(request);
    const result = edgeDefault(request);
    return result.ok
      ? { ok: true, answer: { ...result.answer, login } }
      : result;
  };
  const github = await connect();
  const first = await github.actionsWorkflow(FILE, PINS, deeper());
  expect(first.prefix.pages).toBe(2);
  page1 = () => ({
    ok: true,
    answer: { status: 304, headers: { etag: '"g1"' }, body: "", login },
  });
  expect(await github.actionsWorkflow(FILE, PINS, deeper())).toEqual(first);
  page1 = () => ({
    ok: true,
    answer: {
      status: 304,
      headers: { etag: '"g1"' },
      body: "",
      login: "mallory",
    },
  });
  expect(
    (await failure(github.actionsWorkflow(FILE, PINS, deeper()))).kind,
  ).toBe("account");
  expect(
    edgeWorkflow()
      .filter((request) => request.query.page === "1")
      .map((request) => request.ifNoneMatch),
  ).toEqual([undefined, '"g1"', '"g1"']);
  expect(github.isCurrent()).toBe(false);
});

test("gateway: an answer over the 16 MiB bound is refused unread; a page at the bound is read", async () => {
  await clientMode();
  const limit = 16 * 1024 * 1024;
  for (const [extra, expected] of [
    [1, { error: "workflowEvidence" }],
    [
      0,
      {
        value: expect.objectContaining({
          prefix: expect.objectContaining({ total: 3 }),
        }),
      },
    ],
  ] as const) {
    answer = async (request) => {
      const result = edgeDefault(request);
      if (request.path !== RUNS_PATH || !result.ok) return result;
      const padded = result.answer.body.replace(/}$/, "");
      const body = `${padded},"pad":"${"x".repeat(limit - padded.length - 10 + extra)}"}`;
      return { ok: true, answer: { ...result.answer, body } };
    };
    expect(await settle((await connect()).actionsWorkflow(FILE, PINS))).toEqual(
      expected,
    );
  }
});

test("gateway: a success that arrives as its 15-second bound fires is never parsed, used or cached, fresh or revalidated", async () => {
  await clientMode();
  let fire: AbortController | undefined;
  let late: string | undefined;
  let login = "";
  let revalidate: Record<string, string> | undefined;
  answer = async (request) => {
    if (request.path === late) expire(fire!);
    if (request.path === "/user") return ok(user({ login }), login);
    if (revalidate && request.query.page === "1")
      return {
        ok: true,
        answer: { status: 304, headers: revalidate, body: "", login },
      };
    const result = edgeDefault(request);
    return result.ok
      ? {
          ok: true,
          answer: {
            ...result.answer,
            headers: { ...result.answer.headers, etag: '"gl"' },
            login,
          },
        }
      : result;
  };
  const seen: unknown[] = [];
  const wanted: unknown[] = [];
  for (const route of [WORKFLOW_PATH, RUNS_PATH]) {
    login = `octo-late-${route === RUNS_PATH ? "runs" : "workflow"}`;
    const github = await connect();
    fire = controlledDeadline();
    late = route;
    const more = vi.fn(() => true);
    edge = [];
    seen.push([
      route,
      await outcome(github.actionsWorkflow(FILE, PINS, { more })),
      more.mock.calls.length,
      edgeWorkflow().length,
    ]);
    wanted.push([route, "failed", 0, route === WORKFLOW_PATH ? 1 : 2]);
    vi.restoreAllMocks();
    late = undefined;
    edge = [];
    await github.actionsWorkflow(FILE, PINS);
    // Only an answer that arrived in time was cached.
    seen.push([route, edgeWorkflow().map((request) => request.ifNoneMatch)]);
    wanted.push([
      route,
      route === WORKFLOW_PATH ? [undefined, undefined] : ['"gl"', undefined],
    ]);
  }

  // A late 304 neither refreshes nor replaces the cached entry: its live
  // malformed Link is never stored for the next revalidation.
  login = "octo-late-304";
  const github = await connect();
  const first = await github.actionsWorkflow(FILE, PINS);
  revalidate = { etag: '"gl"', link: "not a link" };
  fire = controlledDeadline();
  late = RUNS_PATH;
  seen.push(["late 304", await outcome(github.actionsWorkflow(FILE, PINS))]);
  wanted.push(["late 304", "failed"]);
  vi.restoreAllMocks();
  late = undefined;
  revalidate = { etag: '"gl"' };
  edge = [];
  seen.push([
    "next 304",
    await settle(github.actionsWorkflow(FILE, PINS)),
    edgeWorkflow().map((request) => request.ifNoneMatch),
  ]);
  wanted.push(["next 304", { value: first }, ['"gl"', '"gl"']]);
  expect(seen).toEqual(wanted);
});
