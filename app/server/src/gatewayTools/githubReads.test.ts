/**
 * The edge's GitHub reads (Task-1449 plan-v02 V2a-c, V2e-g): the registry
 * and bounds, D7 before the credential read, reads only and the token only
 * to `api.github.com`, failures as fixed texts, parity with the frozen local
 * golden texts except for the declared exceptions, and each tool's result
 * cap. Through the tool host with the global `fetch` stubbed by the golden
 * fixtures. Every token, owner and repository here is fake; no token is
 * shaped like a real GitHub one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  GITHUB_READ_CASES,
  githubFixtureFetch,
  type GithubFixtureAnswer,
  type GithubReadCase,
} from "../tools/github/__golden__/githubReadFixtures.ts";
import {
  GITHUB_PR_REVIEWS_QUERY,
  GITHUB_SEARCH_TYPE_REFUSAL,
} from "../githubRead.ts";
import { GITHUB_THREADS_QUERY } from "../githubReviewThreads.ts";
import { GITHUB_BINARY_NOTE } from "../githubReadContent.ts";
import * as schemas from "../githubReadSchemas.ts";
import { githubUserToken } from "../gateway/githubUserToken.ts";
import { decodeGithubCredential } from "./github.ts";
import {
  GITHUB_EDGE_GET_CONTENT_DESCRIPTION,
  GITHUB_EDGE_READS,
  GITHUB_EDGE_SEARCH_ISSUES_DESCRIPTION,
  githubOrgActivityEdgeSchema,
} from "./githubReads.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const API = "https://api.github.com";
const GOLDEN_DIR = new URL("../tools/github/__golden__/", import.meta.url);
const golden = (file: string) =>
  readFileSync(new URL(file, GOLDEN_DIR), "utf8");

/** T6 (Task-1566): credential-neutral. */
const NOT_FOUND =
  "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.";
const REFUSED = "GitHub refused the request: permission, SSO or rate limit.";
const UNPROCESSABLE =
  "GitHub could not process the request; check the query or parameters.";
const NO_ANSWER = "GitHub did not answer; try again.";
const REJECTED =
  "GitHub rejected the credential; reconnect GitHub on the gateway's page.";
const GRAPHQL =
  "GitHub's GraphQL API refused the read; try again, or leave out reviews and review threads.";
const BARE_REPO = 'Pass the repository as "owner/repo", e.g. acme/app.';
const TOO_LARGE = "The tool's result is too large.";

const view = (token: string, login = "alice") =>
  JSON.stringify({ kind: "github-oauth", login, accessToken: token });

/** A caller whose vault answers `outcome`, counting its reads. */
function callerOf(outcome: CredentialOutcome) {
  const reads: string[] = [];
  const caller: ToolCaller = {
    clientId: "client-github-1",
    exposed: () => true,
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve(outcome);
    },
  };
  return { caller, reads };
}

/** A host over the edge's registry, its log lines kept. */
function hostOf() {
  const lines: string[] = [];
  return {
    host: createToolHost(EDGE_TOOLS, { log: (l) => lines.push(l) }),
    lines,
  };
}

/** The golden fixtures as GitHub, requests recorded. */
function stubGithub(
  routes: Record<string, GithubFixtureAnswer>,
  token: string,
) {
  const requests: string[] = [];
  const unknown: string[] = [];
  const fetch = vi.fn(githubFixtureFetch(routes, token, requests, unknown));
  vi.stubGlobal("fetch", fetch);
  return { requests, unknown, fetch };
}

const tokenFor = (index: number) =>
  `FAKE-GITHUB-TOKEN-SENTINEL-${String(index + 1).padStart(4, "0")}`;

beforeEach(() => {
  // The golden baseline's frozen clock: 2026-07-13 12:00 in Berlin.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-13T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const READ_NAMES = [
  "github_list_repositories",
  "github_search_repositories",
  "github_search_code",
  "github_get_content",
  "github_search_issues",
  "github_get_issue",
  "github_get_pull_request",
  "github_org_activity",
  "github_list_actions_runs",
  "github_get_actions_run",
  "github_get_actions_job_log",
];

describe("V2a: the registry", () => {
  test("the edge serves the 11 reads, read-only under github:read, then the notifications, the /mcp-only ref checks and the download file tool, and not the watch", () => {
    const all = EDGE_TOOLS.filter(
      (tool) => tool.name.startsWith("github_") && tool.effect === "read",
    );
    // Task-1566 M4: the one file tool follows the reads (githubDownload.test.ts);
    // Task-1551 B1: notifications and ref checks before it.
    assert.deepEqual(
      all.map((tool) => tool.name),
      [
        ...READ_NAMES,
        "github_list_notifications",
        "github_get_ref_checks",
        "github_download_file",
      ],
    );
    const github = all.slice(0, READ_NAMES.length);
    assert.deepEqual(github, GITHUB_EDGE_READS);
    for (const tool of all.slice(0, READ_NAMES.length + 2)) {
      assert.equal(tool.effect, "read", tool.name);
      assert.equal(tool.actionKey, "github:read", tool.name);
      assert.equal(tool.integration, "github", tool.name);
      assert.ok(!("twoPhase" in tool), tool.name);
      assert.equal(tool.file, undefined, tool.name);
    }
    const names = new Set(EDGE_TOOLS.map((tool) => tool.name));
    assert.ok(!names.has("github_watch_pull_request_checks"));
    const { host } = hostOf();
    const mcp = host.mcpList(() => true).map((tool) => tool.name);
    for (const name of [
      ...READ_NAMES,
      "github_list_notifications",
      "github_get_ref_checks",
    ])
      assert.ok(mcp.includes(name), `${name} on /mcp`);
    // The client link: notifications, and never the /mcp-only ref checks.
    const client = host.list(() => true).map((tool) => tool.name);
    assert.ok(client.includes("github_list_notifications"));
    assert.ok(!client.includes("github_get_ref_checks"));
  });

  test("schemas and descriptions are the local ones' objects, except where the edge differs", () => {
    const tool = (name: string) =>
      GITHUB_EDGE_READS.find((one) => one.name === name)!;
    const same: [string, string, object][] = [
      [
        "github_list_repositories",
        schemas.GITHUB_LIST_REPOSITORIES_DESCRIPTION,
        schemas.githubListRepositoriesParamsSchema,
      ],
      [
        "github_search_repositories",
        schemas.GITHUB_SEARCH_REPOSITORIES_DESCRIPTION,
        schemas.githubSearchRepositoriesParamsSchema,
      ],
      [
        "github_search_code",
        schemas.GITHUB_SEARCH_CODE_DESCRIPTION,
        schemas.githubSearchCodeParamsSchema,
      ],
      [
        "github_get_issue",
        schemas.GITHUB_GET_ISSUE_DESCRIPTION,
        schemas.githubGetIssueParamsSchema,
      ],
      [
        "github_get_pull_request",
        schemas.GITHUB_GET_PULL_REQUEST_DESCRIPTION,
        schemas.githubGetPullRequestParamsSchema,
      ],
      [
        "github_list_actions_runs",
        schemas.GITHUB_LIST_ACTIONS_RUNS_DESCRIPTION,
        schemas.githubListActionsRunsParamsSchema,
      ],
      [
        "github_get_actions_run",
        schemas.GITHUB_GET_ACTIONS_RUN_DESCRIPTION,
        schemas.githubGetActionsRunParamsSchema,
      ],
      [
        "github_get_actions_job_log",
        schemas.GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION,
        schemas.githubGetActionsJobLogParamsSchema,
      ],
    ];
    for (const [name, description, schema] of same) {
      assert.equal(tool(name).description, description, name);
      assert.equal(tool(name).inputSchema, schema, name);
    }
    // D7 is stated where the rule applies.
    const search = tool("github_search_issues");
    assert.equal(search.inputSchema, schemas.githubSearchIssuesParamsSchema);
    assert.equal(search.description, GITHUB_EDGE_SEARCH_ISSUES_DESCRIPTION);
    assert.ok(
      search.description.startsWith(schemas.GITHUB_SEARCH_ISSUES_DESCRIPTION),
    );
    assert.match(search.description, /must name its type, is:issue or is:pr/);
    // A binary file is metadata here, never an attachment.
    const content = tool("github_get_content");
    assert.equal(content.inputSchema, schemas.githubGetContentParamsSchema);
    assert.equal(content.description, GITHUB_EDGE_GET_CONTENT_DESCRIPTION);
    assert.doesNotMatch(content.description, /attachment/i);
    // org is required and the day has a zone.
    const activity = tool("github_org_activity");
    assert.equal(activity.description, schemas.GITHUB_ORG_ACTIVITY_DESCRIPTION);
    assert.equal(activity.inputSchema, githubOrgActivityEdgeSchema);
    assert.deepEqual(githubOrgActivityEdgeSchema.required, ["org"]);
    assert.deepEqual(Object.keys(githubOrgActivityEdgeSchema.properties), [
      "org",
      "date",
      "timeZone",
      "maxEvents",
    ]);
  });
});

describe("V2b: D7 before the credential", () => {
  const SEARCH_TYPE_SAFE = {
    [`GET ${API}/search/issues?q=repo%3Aa%2Fb+is%3Apr&per_page=30`]: {
      json: { total_count: 0, incomplete_results: false, items: [] },
    },
  };

  test.each([["repo:a/b bug"], ['label:"x']])(
    "%s is refused with the D7 text, with no credential read and no request",
    async (q) => {
      const { fetch } = stubGithub({}, tokenFor(0));
      const { host } = hostOf();
      const { caller, reads } = callerOf({
        ok: true,
        credential: view(tokenFor(0)),
      });
      for (const call of [host.call, host.mcpCall])
        assert.deepEqual(await call("github_search_issues", { q }, caller), {
          ok: false,
          code: "tool_error",
          message: GITHUB_SEARCH_TYPE_REFUSAL,
        });
      assert.equal(reads.length, 0);
      assert.equal(fetch.mock.calls.length, 0);
    },
  );

  test("a typed query reads, and a missing q is invalid_params", async () => {
    const { requests, unknown } = stubGithub(SEARCH_TYPE_SAFE, tokenFor(0));
    const { host } = hostOf();
    const { caller, reads } = callerOf({
      ok: true,
      credential: view(tokenFor(0)),
    });
    const answer = await host.call(
      "github_search_issues",
      { q: "repo:a/b is:pr" },
      caller,
    );
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(unknown, []);
    assert.equal(requests.length, 1);
    assert.deepEqual(reads, ["github"]);
    const missing = await host.call("github_search_issues", {}, caller);
    assert.equal(missing.ok, false);
    assert.equal(!missing.ok && missing.code, "invalid_params");
    assert.equal(reads.length, 1);
  });
});

/** What the edge answers instead of a golden case's local text. */
type Exception =
  | { params: Record<string, unknown> }
  | {
      params?: Record<string, unknown>;
      answer: { code: string; message: string };
      /** No credential read and no request: refused on input. */
      before?: true;
    }
  | { params?: Record<string, unknown>; text: (local: string) => string };

const BERLIN = { timeZone: "Europe/Berlin" };
const EXCEPTIONS: Record<string, Exception> = {
  // D7.
  "search-issues-untyped": {
    answer: { code: "tool_error", message: GITHUB_SEARCH_TYPE_REFUSAL },
    before: true,
  },
  // A bare repository name: no default owner on the edge.
  "get-issue-bare-name-default-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-issue-bad-repo": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-issue-bare-name-without-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-pull-request-bare-name-without-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-content-bare-name-without-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-list-actions-runs-bad-repo": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-actions-run-bare-name-without-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  "refusal-get-actions-job-log-bare-name-without-owner": {
    answer: { code: "tool_error", message: BARE_REPO },
    before: true,
  },
  // Fixed failure texts.
  "refusal-search-issues-empty-query": {
    answer: {
      code: "tool_error",
      message: "q must be a non-empty GitHub search query.",
    },
    before: true,
  },
  "refusal-search-repositories-empty-query": {
    answer: {
      code: "tool_error",
      message: "q must be a non-empty GitHub repository search query.",
    },
  },
  "refusal-search-code-empty-query": {
    answer: {
      code: "tool_error",
      message: "q must be a non-empty GitHub code search query.",
    },
  },
  "get-issue-http-404": { answer: { code: "tool_error", message: NOT_FOUND } },
  "get-pull-request-reviews-missing": {
    answer: { code: "tool_error", message: NOT_FOUND },
  },
  "get-pull-request-threads-graphql-error": {
    answer: { code: "tool_error", message: GRAPHQL },
  },
  "get-content-download-failed": {
    answer: { code: "tool_error", message: NOT_FOUND },
  },
  "get-actions-job-log-http-404": {
    answer: { code: "tool_error", message: NOT_FOUND },
  },
  // org_activity: an explicit org, the day in a zone, the caller's login.
  // Here the login is known, so the user's dashboard is read, which no
  // route of this case answers: the fallback names that, by class only.
  "org-activity-no-login-today-default-owner": {
    params: { org: "acme", ...BERLIN },
    text: (local) =>
      local.replace(
        "(could not resolve the authenticated user)",
        "(user dashboard unavailable)",
      ),
  },
  "org-activity-no-org": {
    params: { org: "  ", ...BERLIN },
    answer: { code: "tool_error", message: "Provide an org." },
  },
  "org-activity-bad-date": {
    params: { org: "acme", date: "13/07/2026", ...BERLIN },
    answer: { code: "tool_error", message: "date must be YYYY-MM-DD." },
  },
  "org-activity-public-fallback": { params: BERLIN },
  "org-activity-user-dashboard": { params: BERLIN },
  // A binary file: its metadata and status `binary`, never an attachment.
  "get-content-binary-staged": {
    text: (local) => {
      const { status, attachment, ...rest } = JSON.parse(local) as Record<
        string,
        unknown
      >;
      assert.equal(status, "saved_attachment");
      assert.ok(attachment);
      return JSON.stringify({
        ...rest,
        name: "logo.png",
        status: "binary",
        note: GITHUB_BINARY_NOTE,
      });
    },
  },
};

/** A case's arguments on the edge: its own, with its exception's over them. */
const paramsOf = (readCase: GithubReadCase) => ({
  ...readCase.params,
  ...EXCEPTIONS[readCase.name]?.params,
});

/** The golden requests the edge sends too: no `/user` for the login. */
function edgeRequests(readCase: GithubReadCase): string[] {
  const lines = golden(`${readCase.name}.requests.txt`)
    .split("\n")
    .filter(Boolean);
  return readCase.tool === "github_org_activity"
    ? lines.filter((line) => !line.startsWith(`GET ${API}/user `))
    : lines;
}

describe("V2f: parity with the local golden texts", () => {
  test.each(GITHUB_READ_CASES.map((c, index) => [c.name, c, index] as const))(
    "%s",
    async (_name, readCase, index) => {
      const token = tokenFor(index);
      const { requests, unknown, fetch } = stubGithub(readCase.routes, token);
      const { host, lines } = hostOf();
      const { caller, reads } = callerOf({
        ok: true,
        credential: view(token),
      });
      const exception = EXCEPTIONS[readCase.name];
      const params = paramsOf(readCase);
      const answer = await host.call(readCase.tool, params, caller);
      const local = golden(`${readCase.name}.txt`);

      if (exception && "answer" in exception) {
        assert.deepEqual(answer, { ok: false, ...exception.answer });
        if (exception.before) {
          assert.equal(reads.length, 0, "no credential read");
          assert.equal(fetch.mock.calls.length, 0, "no request");
        }
      } else if (exception && "text" in exception) {
        assert.deepEqual(answer, { ok: true, text: exception.text(local) });
      } else if (readCase.throws) {
        assert.fail(`${readCase.name} throws locally: declare its exception`);
      } else {
        assert.deepEqual(answer, { ok: true, text: local });
        assert.deepEqual(unknown, []);
        assert.deepEqual([...requests].sort(), edgeRequests(readCase));
      }
      const seen = [JSON.stringify(answer), ...lines].join("\n");
      assert.ok(!seen.includes(token), "the token is in no answer or log");
    },
  );

  test("every exception names a golden case", () => {
    const names = new Set(GITHUB_READ_CASES.map((c) => c.name));
    for (const name of Object.keys(EXCEPTIONS))
      assert.ok(names.has(name), name);
  });
});

describe("V2c: reads only, the token only to the API", () => {
  test("every request is a GET or a known GraphQL read, Bearer to api.github.com only", async () => {
    let total = 0;
    const documents = new Set<string>();
    for (const [index, readCase] of GITHUB_READ_CASES.entries()) {
      const token = tokenFor(index);
      const requests: string[] = [];
      const answer = githubFixtureFetch(readCase.routes, token, requests, []);
      vi.stubGlobal(
        "fetch",
        (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = (init?.method ?? "GET").toUpperCase();
          const auth = new Headers(init?.headers).get("authorization");
          if (url.origin === API)
            assert.equal(auth, `Bearer ${token}`, `${readCase.name} ${url}`);
          else assert.equal(auth, null, `${readCase.name} ${url}`);
          if (method !== "GET") {
            assert.equal(method, "POST", readCase.name);
            assert.equal(url.href, `${API}/graphql`, readCase.name);
            const { query } = JSON.parse(String(init?.body)) as {
              query: string;
            };
            // Each document is EQUAL to one of the two read documents.
            assert.ok(
              query === GITHUB_PR_REVIEWS_QUERY ||
                query === GITHUB_THREADS_QUERY,
              `${readCase.name}: an unknown GraphQL document`,
            );
            documents.add(query);
          }
          return answer(input, init);
        },
      );
      const params = paramsOf(readCase);
      const { host } = hostOf();
      const { caller } = callerOf({ ok: true, credential: view(token) });
      await host.call(readCase.tool, params, caller);
      total += requests.length;
      for (const line of requests)
        assert.match(
          line,
          /^(GET https:\/\/\S+|POST https:\/\/api\.github\.com\/graphql (reviews|threads)) /,
        );
    }
    assert.ok(total > 40, "the cases sent requests");
    assert.equal(documents.size, 2, "the cases sent both GraphQL documents");
  });
});

describe("V2e: failures are fixed texts", () => {
  const ISSUE = `GET ${API}/repos/acme/app/issues/8`;
  test.each([
    [401, REJECTED],
    [403, REFUSED],
    [404, NOT_FOUND],
    [410, NOT_FOUND],
    [422, UNPROCESSABLE],
    [429, REFUSED],
    [500, NO_ANSWER],
    [502, NO_ANSWER],
  ])("HTTP %i answers its text, never the body", async (status, message) => {
    const token = tokenFor(0);
    stubGithub(
      {
        [ISSUE]: {
          status,
          json: { message: `bad token ${token}`, documentation_url: API },
        },
      },
      token,
    );
    const { host, lines } = hostOf();
    const { caller } = callerOf({ ok: true, credential: view(token) });
    const answer = await host.call(
      "github_get_issue",
      { repo: "acme/app", number: 8 },
      caller,
    );
    assert.deepEqual(answer, { ok: false, code: "tool_error", message });
    assert.ok(![JSON.stringify(answer), ...lines].join("\n").includes(token));
  });

  test("a network failure and a GraphQL error are fixed texts", async () => {
    const token = tokenFor(0);
    const { host, lines } = hostOf();
    const { caller } = callerOf({ ok: true, credential: view(token) });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.reject(new TypeError(`connect ECONNREFUSED for ${token}`)),
      ),
    );
    const network = await host.call(
      "github_get_issue",
      { repo: "acme/app", number: 8 },
      caller,
    );
    assert.deepEqual(network, {
      ok: false,
      code: "tool_error",
      message: NO_ANSWER,
    });
    const graphqlCase = GITHUB_READ_CASES.find(
      (c) => c.name === "get-pull-request-threads-graphql-error",
    )!;
    const routes = Object.fromEntries(
      Object.entries(graphqlCase.routes).map(([key, value]) => [
        key,
        key.startsWith("POST")
          ? { json: { errors: [{ message: `no for ${token}` }] } }
          : value,
      ]),
    );
    stubGithub(routes, token);
    const graphql = await host.call(
      graphqlCase.tool,
      graphqlCase.params,
      caller,
    );
    assert.deepEqual(graphql, {
      ok: false,
      code: "tool_error",
      message: GRAPHQL,
    });
    const seen = [JSON.stringify([network, graphql]), ...lines].join("\n");
    assert.ok(!seen.includes(token));
    assert.doesNotMatch(seen, /ECONNREFUSED|no for/);
  });

  test.each([
    [
      "absent",
      { ok: false, absent: true },
      "GitHub is not connected for this user; connect it on the gateway's page.",
    ],
    ["rejected", { ok: false, rejected: true }, REJECTED],
    [
      "malformed",
      { ok: true, credential: '{"kind":"github-oauth","login":"alice"}' },
      "The stored GitHub credential is invalid; reconnect GitHub on the gateway's page.",
    ],
    ["locked", { ok: false, locked: true }, "The vault is locked."],
    [
      "unavailable",
      { ok: false, unavailable: true },
      "The vault did not answer; try again.",
    ],
  ] as const)(
    "a credential %s answers its fixed text with no request",
    async (_name, outcome, message) => {
      const { fetch } = stubGithub({}, tokenFor(0));
      const { host } = hostOf();
      const { caller, reads } = callerOf(outcome as CredentialOutcome);
      assert.deepEqual(
        await host.call(
          "github_get_issue",
          { repo: "acme/app", number: 8 },
          caller,
        ),
        { ok: false, code: "tool_error", message },
      );
      assert.deepEqual(reads, ["github"]);
      assert.equal(fetch.mock.calls.length, 0);
    },
  );
});

describe("upstream text stays out of a successful answer", () => {
  test("org activity's fallback names a malformed dashboard body by class only", async () => {
    const token = tokenFor(0);
    const sentinel = "UPSTREAM_BODY_SENTINEL_NOT_JSON";
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        requested.push(url.pathname);
        return Promise.resolve(
          url.pathname === "/users/alice/events/orgs/acme"
            ? new Response(`${sentinel} ${token}`, {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            : new Response("[]", {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
        );
      }),
    );
    const { host, lines } = hostOf();
    const { caller } = callerOf({ ok: true, credential: view(token) });
    const answer = await host.call(
      "github_org_activity",
      { org: "acme", ...BERLIN },
      caller,
    );
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(requested, [
      "/users/alice/events/orgs/acme",
      "/orgs/acme/events",
    ]);
    const text = answer.ok ? answer.text : "";
    assert.match(
      text,
      /Falling back to the org's PUBLIC events feed \(user dashboard unavailable\)/,
    );
    const seen = [JSON.stringify(answer), ...lines].join("\n");
    assert.ok(!seen.includes(sentinel), "no upstream body text");
    assert.ok(!seen.includes("UPSTREAM"), "not even a truncated prefix");
    assert.ok(!seen.includes(token));
  });
});

describe("the access view", () => {
  test("the edge decodes a view as the push route and github.api do", () => {
    const cases: unknown[] = [
      { kind: "github-oauth", login: "alice", accessToken: "FAKE-TOKEN-1" },
      {
        kind: "github-oauth",
        login: "alice",
        accessToken: "FAKE-TOKEN-1",
        expiresAt: 1,
      },
      { kind: "github-oauth", login: "a".repeat(39), accessToken: "t" },
      { kind: "github-oauth", login: "a".repeat(40), accessToken: "t" },
      { kind: "github-oauth", login: "al ice", accessToken: "t" },
      { kind: "github-oauth", login: "", accessToken: "t" },
      { kind: "github-oauth", login: "alice", accessToken: "" },
      { kind: "github-oauth", login: "alice", accessToken: "with space" },
      { kind: "github-oauth", login: "alice", accessToken: "x".repeat(4096) },
      { kind: "github-oauth", login: "alice", accessToken: "x".repeat(4097) },
      { kind: "github-oauth", login: "alice", accessToken: "tab\there" },
      { kind: "github-oauth", login: "alice", accessToken: 7 },
      { kind: "github-oauth", login: "alice" },
      { kind: "slack-oauth", login: "alice", accessToken: "t" },
      { login: "alice", accessToken: "t" },
      [],
      null,
      "text",
    ];
    for (const input of cases) {
      const text = JSON.stringify(input);
      const ours = decodeGithubCredential(text);
      const theirs = githubUserToken({ ok: true, credential: text });
      assert.deepEqual(
        ours,
        theirs.ok
          ? { login: theirs.login, accessToken: theirs.accessToken }
          : undefined,
        text.slice(0, 80),
      );
    }
    assert.equal(decodeGithubCredential("{"), undefined);
  });
});

describe("V2g: the result caps", () => {
  test("each tool's maxResultChars", () => {
    const caps = Object.fromEntries(
      GITHUB_EDGE_READS.map((tool) => [tool.name, tool.maxResultChars]),
    );
    assert.deepEqual(caps, {
      github_list_repositories: 150_000,
      github_search_repositories: undefined,
      github_search_code: undefined,
      github_get_content: 450_000,
      github_search_issues: undefined,
      github_get_issue: 250_000,
      github_get_pull_request: 450_000,
      github_org_activity: 150_000,
      github_list_actions_runs: 150_000,
      github_get_actions_run: 150_000,
      github_get_actions_job_log: 250_000,
    });
  });

  test("a search over the default 60,000 characters is result_too_large", async () => {
    const token = tokenFor(0);
    const item = (number: number) => ({
      number,
      title: "t".repeat(1_000),
      state: "open",
      html_url: `https://github.com/acme/app/issues/${number}`,
      repository_url: `${API}/repos/acme/app`,
      user: { login: "alice" },
      labels: [],
      created_at: "2026-07-01T09:00:00Z",
    });
    const q = "repo:acme/app is:issue";
    stubGithub(
      {
        [`GET ${API}/search/issues?q=${encodeURIComponent(q).replaceAll("%20", "+")}&per_page=100`]:
          {
            json: {
              total_count: 100,
              incomplete_results: false,
              items: Array.from({ length: 100 }, (_, i) => item(i + 1)),
            },
          },
      },
      token,
    );
    const { host } = hostOf();
    const { caller } = callerOf({ ok: true, credential: view(token) });
    const answer = await host.call(
      "github_search_issues",
      { q, maxResults: 100 },
      caller,
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "result_too_large",
      message: TOO_LARGE,
    });
  });
});
