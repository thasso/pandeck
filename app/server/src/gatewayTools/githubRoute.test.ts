/**
 * The edge's GitHub route (Task-1566 plan-v03 §3, V3a-V3i): one credential
 * per call chosen from the user's GitHub connection (U) and personal access
 * token (P), through the tool host and `/mcp`, with the global `fetch`
 * stubbed as GitHub. Each V3a case is one row of the §3 outcome matrix, named
 * by it, and asserts the credential of every request, whether the preflight
 * was sent, the text and the route's log word.
 *
 * Every token, login, id and repository is fake; the personal access token
 * is built at run time from parts, never written whole.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, test, vi } from "vitest";
import { githubClientStateHolds } from "../githubClient.ts";
import {
  GITHUB_READ_CASES,
  githubFixtureFetch,
} from "../tools/github/__golden__/githubReadFixtures.ts";
import {
  decodeGithubPatRecord,
  githubConnectionOf,
  encodeGithubPatRecord,
  githubPatKind,
} from "../gateway/githubPat.ts";
import { githubUserToken } from "../gateway/githubUserToken.ts";
import { decodeGithubCredential, decodeGithubPat } from "./github.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import { createEdgeTools } from "./index.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const API = "https://api.github.com";
const USER_TOKEN = "FAKE-USER-TOKEN-T1566-SENTINEL";
/** A classic token's shape, its prefix joined at run time. */
const PAT = ["gh", "p_"].join("") + "FAKEPATT1566SENTINEL".padEnd(40, "0");
const ME = { login: "acme-dev", id: 101 };
const SOMEONE = { login: "acme-other", id: 202 };
const CLIENT_ID = "client-route-1";

// --- the texts (plan-v03 §3), written out so a change shows here -----------

const T1 =
  "GitHub rejected the personal access token; replace it on the gateway's page.";
const T2 =
  "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway's page.";
const T3 =
  "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page.";
const LOCKED = "The vault is locked.";
const UNAVAILABLE = "The vault did not answer; try again.";
const T5 =
  "GitHub found nothing there, or your GitHub connection cannot see it, and the personal access token on the gateway is unavailable right now.";
const T6 =
  "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.";
const NOT_CONNECTED =
  "GitHub is not connected for this user; connect it on the gateway's page.";
const REJECTED =
  "GitHub rejected the credential; reconnect GitHub on the gateway's page.";
const INVALID =
  "The stored GitHub credential is invalid; reconnect GitHub on the gateway's page.";
const REFUSED = "GitHub refused the request: permission, SSO or rate limit.";
const NO_ANSWER = "GitHub did not answer; try again.";

// --- the vault's answers ---------------------------------------------------

/** The connection's access view (1.4), as the vault answers it. */
const viewOf = (user: { login: string; id: number } = ME) =>
  JSON.stringify({
    kind: "github-oauth",
    login: user.login,
    githubUserId: user.id,
    accessToken: USER_TOKEN,
  });

const patRecordOf = (user: { login: string; id: number } = ME) =>
  encodeGithubPatRecord({
    login: user.login,
    githubUserId: user.id,
    tokenKind: githubPatKind(PAT)!,
    token: PAT,
    addedAt: 1_900_000_000_000,
  });

type UserKey =
  | "ok"
  | "absent"
  | "rejected"
  | "locked"
  | "unavailable"
  | "malformed"
  | "incomplete";
type PatKey =
  | "off"
  | "absent"
  | "ok_same"
  | "ok_other"
  | "locked"
  | "unavailable"
  | "malformed";

const USER: Record<UserKey, CredentialOutcome> = {
  ok: { ok: true, credential: viewOf() },
  absent: { ok: false, absent: true },
  rejected: { ok: false, rejected: true },
  locked: { ok: false, locked: true },
  unavailable: { ok: false, unavailable: true },
  malformed: { ok: true, credential: "{" },
  // The token's id, but no access token: it decodes for nobody.
  incomplete: {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: ME.login,
      githubUserId: ME.id,
    }),
  },
};

const PATS: Record<Exclude<PatKey, "off">, CredentialOutcome> = {
  absent: { ok: false, absent: true },
  ok_same: { ok: true, credential: patRecordOf(ME) },
  ok_other: { ok: true, credential: patRecordOf(SOMEONE) },
  locked: { ok: false, locked: true },
  unavailable: { ok: false, unavailable: true },
  malformed: { ok: true, credential: '{"kind":"github-pat"}' },
};

/** A caller whose vault answers `user` and `pat`, counting its reads. */
function callerOf(state: { user: UserKey; pat: PatKey }) {
  const reads: string[] = [];
  const caller: ToolCaller = {
    clientId: CLIENT_ID,
    exposed: () => true,
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve(USER[state.user]);
    },
    // The switch off: no token read at all.
    ...(state.pat === "off"
      ? {}
      : {
          githubPat: () => {
            reads.push("github-pat");
            return Promise.resolve(PATS[state.pat as Exclude<PatKey, "off">]);
          },
        }),
  };
  return { caller, reads };
}

// --- GitHub ----------------------------------------------------------------

const REPO = "acme/app";
const PREFLIGHT = `/repos/${REPO}`;

/**
 * GitHub as a `fetch` stub: the preflight answers `preflight`, every other
 * request `read`; each request is recorded as `<credential> <kind>`.
 */
function stubGithub(answers: { preflight?: number; read?: number } = {}) {
  const requests: string[] = [];
  const fetch = vi.fn(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const authorization = new Headers(init?.headers).get("authorization");
      const who =
        authorization === null
          ? "none"
          : authorization === `Bearer ${USER_TOKEN}`
            ? "user"
            : authorization === `Bearer ${PAT}`
              ? "pat"
              : "other";
      const preflight = url.pathname === PREFLIGHT;
      requests.push(`${who} ${preflight ? "preflight" : "read"}`);
      assert.equal(url.origin, API);
      const status = preflight
        ? (answers.preflight ?? 200)
        : (answers.read ?? 200);
      const body = preflight
        ? { full_name: REPO }
        : url.pathname.startsWith("/search/")
          ? { total_count: 0, incomplete_results: false, items: [] }
          : url.pathname.endsWith("/actions/runs")
            ? { total_count: 0, workflow_runs: [] }
            : [];
      return Promise.resolve(
        new Response(
          JSON.stringify(status >= 400 ? { message: "fake" } : body),
          { status, headers: { "content-type": "application/json" } },
        ),
      );
    },
  );
  vi.stubGlobal("fetch", fetch);
  return { requests };
}

function hostOf() {
  const lines: string[] = [];
  return {
    host: createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) }),
    lines,
  };
}

const SCOPED = { name: "github_list_actions_runs", args: { repo: REPO } };
const UNSCOPED = { name: "github_search_repositories", args: { q: "acme" } };

/** Every text, line and answer a test saw, for the custody checks. */
const seen: string[] = [];

/** One call: its answer's text, the requests, the route words, the reads. */
async function run(
  tool: { name: string; args: Record<string, unknown> },
  state: { user: UserKey; pat: PatKey },
  answers: { preflight?: number; read?: number } = {},
) {
  const { requests } = stubGithub(answers);
  const { caller, reads } = callerOf(state);
  const { host, lines } = hostOf();
  const answer = await host.call(tool.name, tool.args, caller);
  seen.push(JSON.stringify(answer), ...lines);
  const words = lines
    .filter((line) => line.startsWith("github route "))
    .map((line) => {
      const match = new RegExp(
        `^github route ${tool.name} client ${CLIENT_ID} (\\w+)$`,
      ).exec(line);
      assert.ok(match, line);
      return match[1];
    });
  vi.unstubAllGlobals();
  return {
    text: answer.ok ? undefined : answer.message,
    ok: answer.ok,
    requests,
    words,
    reads,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// --- V3a: one case per row of the §3 matrix ---------------------------------

interface RowCase {
  /** The matrix row, `U | P`, and the variant. */
  row: string;
  user: UserKey;
  pat: PatKey;
  preflight?: number;
  read?: number;
  /** Requests in order, `<credential> <preflight|read>`. */
  requests: string[];
  /** The failure text; absent when the call answers. */
  text?: string;
  word: string;
}

/** R1, repository-scoped (`github_list_actions_runs`). */
const R1_ROWS: RowCase[] = [
  // ok | off / absent: user, no preflight (exactly PR6).
  {
    row: "ok | off",
    user: "ok",
    pat: "off",
    requests: ["user read"],
    word: "user",
  },
  {
    row: "ok | absent",
    user: "ok",
    pat: "absent",
    requests: ["user read"],
    word: "user",
  },
  // ok | ok, same id: preflight with user decides.
  {
    row: "ok | ok same id, preflight 2xx → user",
    user: "ok",
    pat: "ok_same",
    preflight: 200,
    requests: ["user preflight", "user read"],
    word: "user",
  },
  {
    row: "ok | ok same id, preflight 404 → PAT",
    user: "ok",
    pat: "ok_same",
    preflight: 404,
    requests: ["user preflight", "pat read"],
    word: "pat",
  },
  {
    row: "ok | ok same id, preflight 401 → PAT",
    user: "ok",
    pat: "ok_same",
    preflight: 401,
    requests: ["user preflight", "pat read"],
    word: "pat",
  },
  {
    row: "ok | ok same id, preflight 403 → its PR6 text, no PAT request",
    user: "ok",
    pat: "ok_same",
    preflight: 403,
    requests: ["user preflight"],
    text: REFUSED,
    word: "none",
  },
  {
    row: "ok | ok same id, preflight 500 → its PR6 text, no PAT request",
    user: "ok",
    pat: "ok_same",
    preflight: 500,
    requests: ["user preflight"],
    text: NO_ANSWER,
    word: "none",
  },
  // ok | ok, other id.
  {
    row: "ok | ok other id, preflight 2xx → user",
    user: "ok",
    pat: "ok_other",
    preflight: 200,
    requests: ["user preflight", "user read"],
    word: "user",
  },
  {
    row: "ok | ok other id, preflight 404 → T2, no PAT request",
    user: "ok",
    pat: "ok_other",
    preflight: 404,
    requests: ["user preflight"],
    text: T2,
    word: "other_user",
  },
  {
    row: "ok | ok other id, preflight 401 → T2, no PAT request",
    user: "ok",
    pat: "ok_other",
    preflight: 401,
    requests: ["user preflight"],
    text: T2,
    word: "other_user",
  },
  {
    row: "ok | ok other id, preflight 403 → its PR6 text",
    user: "ok",
    pat: "ok_other",
    preflight: 403,
    requests: ["user preflight"],
    text: REFUSED,
    word: "none",
  },
  // ok | locked / unavailable: user, no preflight; a 404 answers T5.
  {
    row: "ok | locked → user",
    user: "ok",
    pat: "locked",
    requests: ["user read"],
    word: "user",
  },
  {
    row: "ok | locked, 404 → T5",
    user: "ok",
    pat: "locked",
    read: 404,
    requests: ["user read"],
    text: T5,
    word: "user",
  },
  {
    row: "ok | unavailable → user",
    user: "ok",
    pat: "unavailable",
    requests: ["user read"],
    word: "user",
  },
  {
    row: "ok | unavailable, 404 → T5",
    user: "ok",
    pat: "unavailable",
    read: 404,
    requests: ["user read"],
    text: T5,
    word: "user",
  },
  {
    row: "ok | unavailable (malformed record), 404 → T5",
    user: "ok",
    pat: "malformed",
    read: 404,
    requests: ["user read"],
    text: T5,
    word: "user",
  },
  // absent | …
  {
    row: "absent | off",
    user: "absent",
    pat: "off",
    requests: [],
    text: NOT_CONNECTED,
    word: "none",
  },
  {
    row: "absent | absent",
    user: "absent",
    pat: "absent",
    requests: [],
    text: NOT_CONNECTED,
    word: "none",
  },
  {
    row: "absent | ok → PAT, no preflight",
    user: "absent",
    pat: "ok_same",
    requests: ["pat read"],
    word: "pat",
  },
  {
    row: "absent | locked → T4",
    user: "absent",
    pat: "locked",
    requests: [],
    text: LOCKED,
    word: "pat_unavailable",
  },
  {
    row: "absent | unavailable → T4",
    user: "absent",
    pat: "unavailable",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  // rejected | …
  {
    row: "rejected | off",
    user: "rejected",
    pat: "off",
    requests: [],
    text: REJECTED,
    word: "none",
  },
  {
    row: "rejected | absent",
    user: "rejected",
    pat: "absent",
    requests: [],
    text: REJECTED,
    word: "none",
  },
  {
    row: "rejected | ok → T3",
    user: "rejected",
    pat: "ok_same",
    requests: [],
    text: T3,
    word: "unproven",
  },
  {
    row: "rejected | locked → T4",
    user: "rejected",
    pat: "locked",
    requests: [],
    text: LOCKED,
    word: "pat_unavailable",
  },
  {
    row: "rejected | unavailable → T4",
    user: "rejected",
    pat: "unavailable",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  // locked / unavailable | any: U's text.
  {
    row: "locked | off",
    user: "locked",
    pat: "off",
    requests: [],
    text: LOCKED,
    word: "none",
  },
  {
    row: "locked | ok",
    user: "locked",
    pat: "ok_same",
    requests: [],
    text: LOCKED,
    word: "none",
  },
  {
    row: "unavailable | absent",
    user: "unavailable",
    pat: "absent",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable | ok",
    user: "unavailable",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (malformed view) | ok",
    user: "malformed",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (view without a token, same id) | ok",
    user: "incomplete",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (malformed view) | absent",
    user: "malformed",
    pat: "absent",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  // V3f: the switch off keeps PR6's own text for a view that does not decode.
  {
    row: "malformed view | off → PR6's invalid text",
    user: "malformed",
    pat: "off",
    requests: [],
    text: INVALID,
    word: "none",
  },
];

/** R3, unscoped (`github_search_repositories`). */
const R3_ROWS: RowCase[] = [
  {
    row: "ok | off",
    user: "ok",
    pat: "off",
    requests: ["user read"],
    word: "user",
  },
  {
    row: "ok | absent",
    user: "ok",
    pat: "absent",
    requests: ["user read"],
    word: "user",
  },
  {
    row: "ok | ok same id → PAT",
    user: "ok",
    pat: "ok_same",
    requests: ["pat read"],
    word: "pat",
  },
  {
    row: "ok | ok other id → T2, no request",
    user: "ok",
    pat: "ok_other",
    requests: [],
    text: T2,
    word: "other_user",
  },
  {
    row: "ok | locked → T4, no request",
    user: "ok",
    pat: "locked",
    requests: [],
    text: LOCKED,
    word: "pat_unavailable",
  },
  {
    row: "ok | unavailable → T4, no request",
    user: "ok",
    pat: "unavailable",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  {
    row: "ok | unavailable (malformed record) → T4",
    user: "ok",
    pat: "malformed",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  {
    row: "absent | off",
    user: "absent",
    pat: "off",
    requests: [],
    text: NOT_CONNECTED,
    word: "none",
  },
  {
    row: "absent | absent",
    user: "absent",
    pat: "absent",
    requests: [],
    text: NOT_CONNECTED,
    word: "none",
  },
  {
    row: "absent | ok → PAT",
    user: "absent",
    pat: "ok_same",
    requests: ["pat read"],
    word: "pat",
  },
  {
    row: "absent | locked → T4",
    user: "absent",
    pat: "locked",
    requests: [],
    text: LOCKED,
    word: "pat_unavailable",
  },
  {
    row: "absent | unavailable → T4",
    user: "absent",
    pat: "unavailable",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  {
    row: "rejected | off",
    user: "rejected",
    pat: "off",
    requests: [],
    text: REJECTED,
    word: "none",
  },
  {
    row: "rejected | absent",
    user: "rejected",
    pat: "absent",
    requests: [],
    text: REJECTED,
    word: "none",
  },
  {
    row: "rejected | ok → T3",
    user: "rejected",
    pat: "ok_same",
    requests: [],
    text: T3,
    word: "unproven",
  },
  {
    row: "rejected | locked → T4",
    user: "rejected",
    pat: "locked",
    requests: [],
    text: LOCKED,
    word: "pat_unavailable",
  },
  {
    row: "rejected | unavailable → T4",
    user: "rejected",
    pat: "unavailable",
    requests: [],
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  {
    row: "locked | ok",
    user: "locked",
    pat: "ok_same",
    requests: [],
    text: LOCKED,
    word: "none",
  },
  {
    row: "unavailable | ok",
    user: "unavailable",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (malformed view) | ok",
    user: "malformed",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (view without a token, same id) | ok",
    user: "incomplete",
    pat: "ok_same",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  {
    row: "unavailable (malformed view) | absent",
    user: "malformed",
    pat: "absent",
    requests: [],
    text: UNAVAILABLE,
    word: "none",
  },
  // V3f: the switch off keeps PR6's own text for a view that does not decode.
  {
    row: "malformed view | off → PR6's invalid text",
    user: "malformed",
    pat: "off",
    requests: [],
    text: INVALID,
    word: "none",
  },
];

/** Every `U | P` pair the matrix names is covered by a case of both rules. */
test("V3a: the cases cover every U × P pair for both rules", () => {
  for (const rows of [R1_ROWS, R3_ROWS]) {
    const pairs = new Set(rows.map((row) => `${row.user} ${row.pat}`));
    for (const user of ["ok", "absent", "rejected"] as const)
      for (const pat of ["off", "absent", "ok_same", "locked", "unavailable"])
        assert.ok(pairs.has(`${user} ${pat}`), `${user} | ${pat}`);
    for (const user of ["locked", "unavailable", "malformed"] as const)
      assert.ok(
        [...pairs].some((pair) => pair.startsWith(`${user} `)),
        `${user} | any`,
      );
  }
  assert.ok(R1_ROWS.some((row) => row.user === "ok" && row.pat === "ok_other"));
});

describe.each([
  ["R1 repository-scoped", SCOPED, R1_ROWS],
  ["R3 unscoped", UNSCOPED, R3_ROWS],
] as const)("V3a: %s", (_rule, tool, rows) => {
  test.each(rows.map((row) => [row.row, row] as const))(
    "§3 %s",
    async (_name, row) => {
      const result = await run(
        tool,
        { user: row.user, pat: row.pat },
        {
          ...(row.preflight !== undefined ? { preflight: row.preflight } : {}),
          ...(row.read !== undefined ? { read: row.read } : {}),
        },
      );
      assert.deepEqual(result.requests, row.requests);
      assert.equal(result.text, row.text);
      assert.equal(result.ok, row.text === undefined);
      assert.deepEqual(result.words, [row.word]);
      // A refused row sends no request with the token, and the preflight
      // never carries it.
      if (row.text !== undefined)
        assert.ok(!result.requests.some((r) => r.startsWith("pat ")));
      assert.ok(!result.requests.includes("pat preflight"));
      // Each credential is read at most once per call; the token's record
      // only with the switch on, and never when U decided alone.
      assert.ok(result.reads.filter((r) => r === "github").length <= 1);
      assert.ok(result.reads.filter((r) => r === "github-pat").length <= 1);
      if (row.pat === "off") assert.ok(!result.reads.includes("github-pat"));
    },
  );
});

// --- V3b: one credential per call -------------------------------------------

describe("V3b: one credential for every request of a call", () => {
  const full = GITHUB_READ_CASES.find(
    (c) => c.name === "get-pull-request-full",
  )!;

  test.each([
    ["PAT route (preflight 404)", 404, PAT],
    ["user route (preflight 200)", 200, USER_TOKEN],
  ] as const)("%s", async (_name, preflightStatus, token) => {
    const requests: string[] = [];
    const unknown: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        githubFixtureFetch(
          {
            ...full.routes,
            [`GET ${API}${PREFLIGHT}`]: {
              status: preflightStatus,
              json: { message: "fake" },
            },
          },
          token,
          requests,
          unknown,
        ),
      ),
    );
    const { caller } = callerOf({ user: "ok", pat: "ok_same" });
    const { host } = hostOf();
    const answer = await host.call(full.tool, full.params, caller);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(unknown, []);
    const [preflight, ...reads] = requests;
    assert.match(preflight!, new RegExp(`^GET ${API}${PREFLIGHT} `));
    // The preflight is the user token's: the fixture's token only on the
    // user route.
    assert.match(preflight!, token === PAT ? / auth=other$/ : / auth=token$/);
    assert.ok(reads.length >= 5, String(reads.length));
    assert.ok(reads.some((r) => r.includes(`${API}/graphql`)));
    for (const request of reads) assert.match(request, / auth=token$/);
  });
});

// --- V3c: the five unscoped reads -------------------------------------------

const UNSCOPED_TOOLS = [
  { name: "github_search_issues", args: { q: "is:issue acme" } },
  { name: "github_search_code", args: { q: "acme" } },
  { name: "github_search_repositories", args: { q: "acme" } },
  { name: "github_list_repositories", args: {} },
  { name: "github_org_activity", args: { org: "acme" } },
];

describe("V3c: unscoped reads", () => {
  test.each(UNSCOPED_TOOLS.map((tool) => [tool.name, tool] as const))(
    "%s: the token when proven, the user token when off or absent, T4 when unusable",
    async (_name, tool) => {
      const proven = await run(tool, { user: "ok", pat: "ok_same" });
      assert.equal(proven.ok, true, proven.text);
      assert.ok(proven.requests.length > 0);
      for (const request of proven.requests) assert.equal(request, "pat read");

      for (const pat of ["off", "absent"] as const) {
        const user = await run(tool, { user: "ok", pat });
        assert.equal(user.ok, true, user.text);
        for (const request of user.requests) assert.equal(request, "user read");
      }
      for (const [pat, text] of [
        ["locked", LOCKED],
        ["unavailable", UNAVAILABLE],
      ] as const) {
        const refused = await run(tool, { user: "ok", pat });
        assert.equal(refused.text, text);
        assert.deepEqual(refused.requests, []);
      }
    },
  );

  test("github_org_activity reads as the routed credential's login", async () => {
    const asPat = await run(
      { name: "github_org_activity", args: { org: "acme" } },
      { user: "absent", pat: "ok_same" },
    );
    assert.equal(asPat.ok, true, asPat.text);
    const { requests } = stubGithub();
    const { caller } = callerOf({ user: "absent", pat: "ok_other" });
    const urls: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        urls.push(new URL(String(input)).pathname);
        return inner(input, init);
      }),
    );
    const { host } = hostOf();
    await host.call("github_org_activity", { org: "acme" }, caller);
    assert.ok(requests.every((r) => r === "pat read"));
    // The token's owner, not the connection's.
    assert.ok(
      urls.some((path) => path.includes(SOMEONE.login)),
      urls.join(),
    );
    assert.ok(!urls.some((path) => path.includes(ME.login)));
  });

  test("D7 refuses before any credential read", async () => {
    const result = await run(
      { name: "github_search_issues", args: { q: "acme" } },
      { user: "ok", pat: "ok_same" },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.reads, []);
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.words, []);
  });
});

// --- V3d: identity, r2's sequence -------------------------------------------

test("V3d: a token of id 1, the connection reconnected as id 2, refused, locked, cleared and back", async () => {
  // 1. PAT id 1 stored, connected as id 2.
  const state: { user: CredentialOutcome; pat: CredentialOutcome } = {
    user: { ok: true, credential: viewOf(SOMEONE) },
    pat: { ok: true, credential: patRecordOf(ME) },
  };
  const caller: ToolCaller = {
    clientId: CLIENT_ID,
    exposed: () => true,
    credential: () => Promise.resolve(state.user),
    githubPat: () => Promise.resolve(state.pat),
  };
  const both = async (preflight = 404) => {
    const out = [];
    for (const tool of [SCOPED, UNSCOPED]) {
      const { requests } = stubGithub({ preflight });
      const { host } = hostOf();
      const answer = await host.call(tool.name, tool.args, caller);
      vi.unstubAllGlobals();
      out.push({ answer, requests });
    }
    return out;
  };

  let [scoped, unscoped] = await both();
  assert.equal(scoped!.answer.ok ? "" : scoped!.answer.message, T2);
  assert.deepEqual(scoped!.requests, ["user preflight"]);
  assert.equal(unscoped!.answer.ok ? "" : unscoped!.answer.message, T2);
  assert.deepEqual(unscoped!.requests, []);

  // 2. Id 2's refresh refused; the record kept: T3, no request at all.
  state.user = { ok: false, rejected: true };
  [scoped, unscoped] = await both();
  for (const call of [scoped!, unscoped!]) {
    assert.equal(call.answer.ok ? "" : call.answer.message, T3);
    assert.deepEqual(call.requests, []);
  }

  // 3. Locked, then unavailable: the shared texts, no request.
  for (const [outcome, text] of [
    [{ ok: false, locked: true }, LOCKED],
    [{ ok: false, unavailable: true }, UNAVAILABLE],
  ] as const) {
    state.user = outcome;
    [scoped, unscoped] = await both();
    for (const call of [scoped!, unscoped!]) {
      assert.equal(call.answer.ok ? "" : call.answer.message, text);
      assert.deepEqual(call.requests, []);
    }
  }

  // 4. Cleared: the token, without a preflight.
  state.user = { ok: false, absent: true };
  [scoped, unscoped] = await both();
  assert.ok(scoped!.answer.ok && unscoped!.answer.ok);
  assert.deepEqual(scoped!.requests, ["pat read"]);
  assert.deepEqual(unscoped!.requests, ["pat read"]);

  // 5. Reconnected as id 1: the token after a 404 preflight.
  state.user = { ok: true, credential: viewOf(ME) };
  [scoped, unscoped] = await both();
  assert.ok(scoped!.answer.ok && unscoped!.answer.ok);
  assert.deepEqual(scoped!.requests, ["user preflight", "pat read"]);
  assert.deepEqual(unscoped!.requests, ["pat read"]);
});

// --- V3g: the U4 pin ---------------------------------------------------------

test("V3g: a repository the user token sees is read with it, even with a proven token stored", async () => {
  const result = await run(
    SCOPED,
    { user: "ok", pat: "ok_same" },
    { preflight: 200 },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.requests, ["user preflight", "user read"]);
});

// --- V3i: texts ---------------------------------------------------------------

describe("V3i: texts", () => {
  test("a 401 under the token answers T1; under the user token PR6's text", async () => {
    const asPat = await run(
      SCOPED,
      { user: "absent", pat: "ok_same" },
      { read: 401 },
    );
    assert.equal(asPat.text, T1);
    assert.deepEqual(asPat.requests, ["pat read"]);
    const asUser = await run(SCOPED, { user: "ok", pat: "off" }, { read: 401 });
    assert.equal(asUser.text, REJECTED);
  });

  test("U ok with the token unavailable and a 404 answers T5; a plain 404 T6", async () => {
    const t5 = await run(
      SCOPED,
      { user: "ok", pat: "unavailable" },
      { read: 404 },
    );
    assert.equal(t5.text, T5);
    for (const state of [
      { user: "ok", pat: "off" },
      { user: "ok", pat: "absent" },
      { user: "absent", pat: "ok_same" },
    ] as const) {
      const t6 = await run(SCOPED, state, { read: 404 });
      assert.equal(t6.text, T6, `${state.user} | ${state.pat}`);
    }
  });
});

// --- V3h: /mcp ---------------------------------------------------------------

describe("V3h: /mcp routes as the client connection does", () => {
  async function mcpServe(state: { user: UserKey; pat: PatKey }) {
    const lines: string[] = [];
    const tools = createEdgeTools({ log: (line) => lines.push(line) });
    const { caller } = callerOf(state);
    const server = http.createServer((req, res) =>
      tools.handleMcp(req, res, caller),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return {
      lines,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
      call: (name: string, args: Record<string, unknown>) =>
        new Promise<string>((resolve, reject) => {
          const request = http.request(
            `http://127.0.0.1:${port}/mcp`,
            {
              method: "POST",
              agent: false,
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                "mcp-protocol-version": "2025-06-18",
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.on("end", () =>
                resolve(Buffer.concat(chunks).toString("utf8")),
              );
            },
          );
          request.on("error", reject);
          request.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          );
        }),
    };
  }

  test("scoped and unscoped calls with a proven token, and a T3 row", async () => {
    const proven = await mcpServe({ user: "ok", pat: "ok_same" });
    try {
      const { requests } = stubGithub({ preflight: 404 });
      const scoped = await proven.call(SCOPED.name, SCOPED.args);
      const unscoped = await proven.call(UNSCOPED.name, UNSCOPED.args);
      seen.push(scoped, unscoped, ...proven.lines);
      assert.ok(!scoped.includes('"isError":true'), scoped);
      assert.ok(!unscoped.includes('"isError":true'), unscoped);
      assert.deepEqual(requests, ["user preflight", "pat read", "pat read"]);
      assert.ok(
        proven.lines.includes(
          `github route ${SCOPED.name} client ${CLIENT_ID} pat`,
        ),
      );
    } finally {
      await proven.close();
    }

    const unproven = await mcpServe({ user: "rejected", pat: "ok_same" });
    try {
      const { requests } = stubGithub();
      const answer = await unproven.call(SCOPED.name, SCOPED.args);
      seen.push(answer, ...unproven.lines);
      assert.ok(answer.includes(T3), answer);
      assert.deepEqual(requests, []);
    } finally {
      await unproven.close();
    }
  });

  test("the switch off on /mcp: no token read, PR6's route", async () => {
    const off = await mcpServe({ user: "ok", pat: "off" });
    try {
      const { requests } = stubGithub();
      const answer = await off.call(UNSCOPED.name, UNSCOPED.args);
      assert.ok(!answer.includes('"isError":true'), answer);
      assert.deepEqual(requests, ["user read"]);
    } finally {
      await off.close();
    }
  });
});

// --- the decoders ------------------------------------------------------------

test("the edge's decoders take exactly what the gateway's do", () => {
  const views = [
    viewOf(),
    JSON.stringify({
      kind: "github-oauth",
      login: "acme-dev",
      accessToken: USER_TOKEN,
    }),
    JSON.stringify({
      kind: "github-oauth",
      login: "acme-dev",
      githubUserId: "101",
      accessToken: USER_TOKEN,
    }),
    JSON.stringify({
      kind: "github-oauth",
      login: "bad login",
      accessToken: USER_TOKEN,
    }),
    "{",
    // F005: the token's id with a view no user call takes.
    JSON.stringify({
      kind: "github-oauth",
      login: "acme-dev",
      githubUserId: 101,
    }),
    JSON.stringify({
      kind: "github-oauth",
      login: "acme-dev",
      githubUserId: 101,
      accessToken: `${USER_TOKEN} with spaces`,
    }),
    JSON.stringify({
      kind: "github-app",
      login: "acme-dev",
      githubUserId: 101,
      accessToken: USER_TOKEN,
    }),
    JSON.stringify({
      kind: "github-oauth",
      githubUserId: 101,
      accessToken: USER_TOKEN,
    }),
    "[]",
  ];
  for (const text of views) {
    const ours = decodeGithubCredential(text);
    const theirs = githubUserToken({ ok: true, credential: text });
    assert.equal(ours !== undefined, theirs.ok, text);
    // The token's identity check proves an id only from a view that decodes
    // whole, the same one every user call takes.
    const connection = githubConnectionOf({ ok: true, credential: text });
    assert.equal(
      connection.kind === "ok",
      ours?.githubUserId !== undefined,
      text,
    );
  }
  assert.equal(decodeGithubCredential(viewOf())?.githubUserId, ME.id);
  // A non-numeric id is left out: identity stays unproven.
  assert.equal(decodeGithubCredential(views[2]!)?.githubUserId, undefined);

  const record = JSON.parse(patRecordOf()) as Record<string, unknown>;
  const records = [
    patRecordOf(),
    JSON.stringify({ ...record, tokenKind: "fine-grained" }),
    JSON.stringify({ ...record, v: 2 }),
    JSON.stringify({ ...record, githubUserId: 0 }),
    JSON.stringify({ ...record, token: "FAKE-NOT-A-PAT-SENTINEL" }),
    JSON.stringify({ ...record, addedAt: "now" }),
    JSON.stringify({ ...record, kind: "github-oauth" }),
    "[]",
  ];
  for (const text of records)
    assert.equal(
      decodeGithubPat(text) !== undefined,
      decodeGithubPatRecord(text) !== undefined,
      text,
    );
  assert.deepEqual(decodeGithubPat(patRecordOf()), {
    login: ME.login,
    githubUserId: ME.id,
    token: PAT,
  });
});

// --- V3e: custody (last: it reads what every test above saw) -----------------

test("V3e: no answer, text or log line holds either token, and the client keeps neither", () => {
  assert.ok(seen.length > 50, String(seen.length));
  for (const text of seen) {
    assert.ok(!text.includes(PAT), "a text held the token");
    assert.ok(!text.includes(USER_TOKEN), "a text held the user token");
  }
  assert.equal(githubClientStateHolds(PAT), false);
  assert.equal(githubClientStateHolds(USER_TOKEN), false);
});
