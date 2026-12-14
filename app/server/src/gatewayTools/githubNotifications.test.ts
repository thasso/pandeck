/**
 * The edge's `github_list_notifications` (Task-1551 B1 V3, Task-1615): the
 * frozen local baseline's fixtures (V0, `tools/github/githubTools.test.ts`)
 * give the same texts here, written out again as literals, on both
 * channels; the request is `GET /notifications` with the personal access
 * token as bearer. The PAT-only route over every U × P state: each refusal
 * is a fixed text with zero GitHub requests, and no case ever sends the
 * user token. GitHub's 401 and 403 under the token are fixed texts; a
 * maximal answer fits the result bound; log lines carry only the route word.
 *
 * Every token, login, id and repository is fake; the personal access token
 * is built at run time from parts, never written whole.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { encodeGithubPatRecord, githubPatKind } from "../gateway/githubPat.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const NAME = "github_list_notifications";
const USER_TOKEN = "FAKE-USER-TOKEN-T1551-SENTINEL";
/** A classic token's shape, its prefix joined at run time. */
const PAT = ["gh", "p_"].join("") + "FAKEPATT1551SENTINEL".padEnd(40, "0");
const ME = { login: "acme-dev", id: 101 };
const SOMEONE = { login: "acme-other", id: 202 };
const CLIENT_ID = "client-notifications-1";

// --- the texts, written out so a change shows here -------------------------

const T_N1 =
  "Notifications need a personal access token on the gateway, and this gateway does not accept personal access tokens.";
const T_N2 =
  "Notifications need a classic personal access token with the notifications scope; add one on the gateway's page (GitHub does not let the GitHub App read notifications).";
const T_N3 =
  "GitHub refused to list notifications with the gateway's personal access token: it needs a classic token with the notifications scope (fine-grained tokens cannot read notifications), or the rate limit is spent.";
const T1 =
  "GitHub rejected the personal access token; replace it on the gateway's page.";
const T2 =
  "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway's page.";
const T3 =
  "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page.";
const LOCKED = "The vault is locked.";
const UNAVAILABLE = "The vault did not answer; try again.";
const INVALID =
  "The stored GitHub credential is invalid; reconnect GitHub on the gateway's page.";
const NO_ANSWER = "GitHub did not answer; try again.";

// --- the vault's answers ---------------------------------------------------

const viewOf = (user: { login: string; id?: number } = ME) =>
  JSON.stringify({
    kind: "github-oauth",
    login: user.login,
    ...(user.id !== undefined ? { githubUserId: user.id } : {}),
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
  | "no_id"
  | "absent"
  | "rejected"
  | "locked"
  | "unavailable"
  | "malformed";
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
  // A view from before 1.4: no GitHub user id.
  no_id: { ok: true, credential: viewOf({ login: ME.login }) },
  absent: { ok: false, absent: true },
  rejected: { ok: false, rejected: true },
  locked: { ok: false, locked: true },
  unavailable: { ok: false, unavailable: true },
  malformed: { ok: true, credential: "{" },
};

const PATS: Record<Exclude<PatKey, "off">, CredentialOutcome> = {
  absent: { ok: false, absent: true },
  ok_same: { ok: true, credential: patRecordOf(ME) },
  ok_other: { ok: true, credential: patRecordOf(SOMEONE) },
  locked: { ok: false, locked: true },
  unavailable: { ok: false, unavailable: true },
  malformed: { ok: true, credential: '{"kind":"github-pat"}' },
};

/** A caller whose vault answers `user` and `pat`; `off` has no token port. */
function callerOf(user: UserKey, pat: PatKey): ToolCaller {
  return {
    clientId: CLIENT_ID,
    exposed: () => true,
    credential: () => Promise.resolve(USER[user]),
    ...(pat === "off" ? {} : { githubPat: () => Promise.resolve(PATS[pat]) }),
  };
}

// --- GitHub ----------------------------------------------------------------

/** A request as GitHub saw it: its credential, method, path and query. */
interface Seen {
  who: "user" | "pat" | "none" | "other";
  method: string;
  path: string;
  query: string;
}

/**
 * GitHub as a `fetch` stub: `answer` gives each request's response, by
 * its URL; every request is recorded.
 */
function stubGithub(answer: (url: URL) => Response) {
  const seen: Seen[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = new URL(
          String(input instanceof Request ? input.url : input),
        );
        const authorization = new Headers(init?.headers).get("authorization");
        seen.push({
          who:
            authorization === null
              ? "none"
              : authorization === `Bearer ${USER_TOKEN}`
                ? "user"
                : authorization === `Bearer ${PAT}`
                  ? "pat"
                  : "other",
          method: init?.method ?? "GET",
          path: url.pathname,
          query: url.searchParams.toString(),
        });
        return Promise.resolve(answer(url));
      },
    ),
  );
  return seen;
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

const status = (code: number) =>
  new Response(JSON.stringify({ message: "sentinel upstream text" }), {
    status: code,
    headers: { "content-type": "application/json" },
  });

function hostOf() {
  const lines: string[] = [];
  return {
    host: createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) }),
    lines,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- V0's fixtures, through the edge -----------------------------------------

const notification = (subject: Record<string, unknown> = {}) => ({
  id: "1",
  unread: true,
  reason: "review_requested",
  updated_at: "2026-07-13T10:00:00Z",
  repository: {
    full_name: "acme/app",
    html_url: "https://github.com/acme/app",
  },
  subject: {
    type: "PullRequest",
    title: "Add widget",
    url: "https://api.github.com/repos/acme/app/pulls/42",
    ...subject,
  },
});

/** One row as V0 pins it, with its title. */
const row = (subjectTitle: string) => ({
  id: "1",
  unread: true,
  reason: "review_requested",
  updatedAt: "2026-07-13T10:00:00Z",
  repo: "acme/app",
  repoUrl: "https://github.com/acme/app",
  subjectType: "PullRequest",
  subjectTitle,
  subjectUrl: "https://github.com/acme/app/pull/42",
});

/** Calls the tool on both channels with a proven token; each answer's text. */
async function bothChannels(args: Record<string, unknown>) {
  const { host } = hostOf();
  const caller = callerOf("ok", "ok_same");
  const client = await host.callForClient(NAME, args, caller);
  const mcp = await host.mcpCall(NAME, args, caller);
  assert.ok(client.ok, JSON.stringify(client));
  assert.ok(mcp.ok, JSON.stringify(mcp));
  assert.equal(mcp.text, client.text);
  return client.text;
}

describe("V0's frozen baseline through the edge, on both channels", () => {
  test("complete pull and issue rows: V0's exact text; GET /notifications with the token", async () => {
    const seen = stubGithub(() =>
      json([
        notification(),
        notification({
          type: "Issue",
          title: "Fix it",
          url: "https://api.github.com/repos/acme/app/issues/7",
        }),
      ]),
    );
    const text = await bothChannels({});
    assert.equal(
      text,
      '{"returned":2,"maxResults":30,"notifications":[{"id":"1","unread":true,"reason":"review_requested","updatedAt":"2026-07-13T10:00:00Z","repo":"acme/app","repoUrl":"https://github.com/acme/app","subjectType":"PullRequest","subjectTitle":"Add widget","subjectUrl":"https://github.com/acme/app/pull/42"},{"id":"1","unread":true,"reason":"review_requested","updatedAt":"2026-07-13T10:00:00Z","repo":"acme/app","repoUrl":"https://github.com/acme/app","subjectType":"Issue","subjectTitle":"Fix it","subjectUrl":"https://github.com/acme/app/issues/7"}]}',
    );
    assert.deepEqual(seen, [
      {
        who: "pat",
        method: "GET",
        path: "/notifications",
        query: "per_page=30&all=false&participating=false",
      },
      {
        who: "pat",
        method: "GET",
        path: "/notifications",
        query: "per_page=30&all=false&participating=false",
      },
    ]);
  });

  test("null and missing fields dropped, only a literal true unread, API URL fallbacks", async () => {
    stubGithub(() =>
      json([
        {
          id: null,
          unread: 1,
          reason: null,
          updated_at: null,
          repository: {},
          subject: { url: "https://api.github.com/repos/acme/app/releases/1" },
        },
        { unread: false, repository: null, subject: { url: null } },
      ]),
    );
    assert.equal(
      await bothChannels({}),
      '{"returned":2,"maxResults":30,"notifications":[{"unread":false,"subjectUrl":"https://api.github.com/repos/acme/app/releases/1"},{"unread":false}]}',
    );
  });

  test("empty results, true filters and the maxResults clamps", async () => {
    for (const [value, expected] of [
      [undefined, 30],
      [0, 1],
      [-1, 1],
      [101, 100],
      [1000, 100],
      [1.5, 1],
    ] as const) {
      const seen = stubGithub(() => json([]));
      const text = await bothChannels({
        ...(value === undefined ? {} : { maxResults: value }),
        all: true,
        participating: true,
      });
      assert.equal(
        text,
        `{"returned":0,"maxResults":${expected},"notifications":[]}`,
      );
      assert.equal(seen.length, 2);
      for (const request of seen)
        assert.equal(
          request.query,
          `per_page=${expected}&all=true&participating=true`,
        );
    }
  });

  test("pagination stops at the cap without fetching another page", async () => {
    const seen = stubGithub((url) =>
      url.searchParams.get("page") === "2"
        ? json([
            notification({ title: "third" }),
            notification({ title: "fourth" }),
          ])
        : json(
            [
              notification({ title: "first" }),
              notification({ title: "second" }),
            ],
            {
              link: '<https://api.github.com/notifications?page=2>; rel="next"',
            },
          ),
    );
    const { host } = hostOf();
    const answer = await host.mcpCall(
      NAME,
      { maxResults: 3 },
      callerOf("ok", "ok_same"),
    );
    assert.deepEqual(answer, {
      ok: true,
      text: JSON.stringify({
        returned: 3,
        maxResults: 3,
        notifications: [row("first"), row("second"), row("third")],
      }),
    });
    assert.deepEqual(
      seen.map((request) => [request.who, request.query]),
      [
        ["pat", "per_page=3&all=false&participating=false"],
        ["pat", "page=2"],
      ],
    );
  });
});

// --- the PAT-only route ------------------------------------------------------

/** Each U × P state: the token's answer, or the refusal's text and word. */
const MATRIX: {
  user: UserKey;
  pat: PatKey;
  text?: string;
  word: string;
}[] = [
  // U's own failures first, whatever P is.
  { user: "locked", pat: "ok_same", text: LOCKED, word: "none" },
  { user: "unavailable", pat: "ok_same", text: UNAVAILABLE, word: "none" },
  { user: "malformed", pat: "off", text: INVALID, word: "none" },
  // With the token port present a view that does not decode is unavailable.
  { user: "malformed", pat: "ok_same", text: UNAVAILABLE, word: "none" },
  // No token: never the user token instead.
  { user: "ok", pat: "off", text: T_N1, word: "none" },
  { user: "absent", pat: "off", text: T_N1, word: "none" },
  { user: "ok", pat: "absent", text: T_N2, word: "none" },
  { user: "absent", pat: "absent", text: T_N2, word: "none" },
  { user: "rejected", pat: "absent", text: T_N2, word: "none" },
  // An unusable record.
  { user: "ok", pat: "locked", text: LOCKED, word: "pat_unavailable" },
  {
    user: "ok",
    pat: "unavailable",
    text: UNAVAILABLE,
    word: "pat_unavailable",
  },
  { user: "ok", pat: "malformed", text: UNAVAILABLE, word: "pat_unavailable" },
  { user: "absent", pat: "locked", text: LOCKED, word: "pat_unavailable" },
  // Identity (R0).
  { user: "rejected", pat: "ok_same", text: T3, word: "unproven" },
  { user: "no_id", pat: "ok_same", text: UNAVAILABLE, word: "none" },
  { user: "ok", pat: "ok_other", text: T2, word: "other_user" },
  // The token runs.
  { user: "absent", pat: "ok_same", word: "pat" },
  { user: "absent", pat: "ok_other", word: "pat" },
  { user: "ok", pat: "ok_same", word: "pat" },
];

describe("the PAT-only route", () => {
  for (const { user, pat, text, word } of MATRIX)
    test(`U ${user} × P ${pat}: ${text === undefined ? "the token" : `"${text.slice(0, 40)}…"`}, logged ${word}`, async () => {
      const seen = stubGithub(() => json([]));
      const { host, lines } = hostOf();
      for (const answer of [
        await host.callForClient(NAME, {}, callerOf(user, pat)),
        await host.mcpCall(NAME, {}, callerOf(user, pat)),
      ])
        assert.deepEqual(
          answer,
          text === undefined
            ? {
                ok: true,
                text: '{"returned":0,"maxResults":30,"notifications":[]}',
              }
            : { ok: false, code: "tool_error", message: text },
        );
      // A refusal sends nothing; the token's call sends only the token.
      assert.deepEqual(
        seen.map((request) => request.who),
        text === undefined ? ["pat", "pat"] : [],
      );
      assert.deepEqual(
        lines.filter((line) => line.startsWith("github route ")),
        [
          `github route ${NAME} client ${CLIENT_ID} ${word}`,
          `github route ${NAME} client ${CLIENT_ID} ${word}`,
        ],
      );
    });

  test("no state ever sends the user token", async () => {
    const users = Object.keys(USER) as UserKey[];
    const pats: PatKey[] = ["off", ...(Object.keys(PATS) as PatKey[])];
    const seen = stubGithub(() => json([]));
    const { host } = hostOf();
    for (const user of users)
      for (const pat of pats) await host.mcpCall(NAME, {}, callerOf(user, pat));
    assert.ok(seen.length > 0);
    assert.ok(
      seen.every((request) => request.who === "pat"),
      JSON.stringify(seen),
    );
  });
});

// --- GitHub's failures under the token ---------------------------------------

describe("failures under the token are fixed texts", () => {
  for (const [code, text] of [
    [401, T1],
    [403, T_N3],
    [500, NO_ANSWER],
  ] as const)
    test(`${code}`, async () => {
      const seen = stubGithub(() => status(code));
      const { host, lines } = hostOf();
      assert.deepEqual(
        await host.mcpCall(NAME, {}, callerOf("ok", "ok_same")),
        { ok: false, code: "tool_error", message: text },
      );
      assert.ok(seen.length >= 1);
      assert.ok(seen.every((request) => request.who === "pat"));
      // Log lines: the route word and the outcome, no upstream text or token.
      const logged = lines.join("\n");
      for (const secret of [PAT, USER_TOKEN, "sentinel upstream text"])
        assert.ok(!logged.includes(secret), secret);
      assert.ok(
        lines.includes(`github route ${NAME} client ${CLIENT_ID} pat`),
        logged,
      );
    });
});

// --- the descriptor and its bound ---------------------------------------------

describe("the descriptor", () => {
  const tool = EDGE_TOOLS.find((one) => one.name === NAME)!;

  test("a read on both channels under github:read, with the local schema and a PAT note", () => {
    assert.equal(tool.integration, "github");
    assert.equal(tool.effect, "read");
    assert.equal(tool.actionKey, "github:read");
    assert.equal(tool.mcpOnly, undefined);
    assert.equal(tool.clientOnly, undefined);
    assert.equal(
      tool.description,
      "List the authenticated user's GitHub notifications (review requests, mentions, assignments, subscribed threads). Read-only. Uses the personal access token on the gateway page.",
    );
    assert.deepEqual(Object.keys(tool.inputSchema.properties), [
      "all",
      "participating",
      "maxResults",
    ]);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.maxResultChars, 250_000);
  });

  test("a maximal answer at maxResults 100, escape-heavy and long, fits maxResultChars", async () => {
    // Each character escapes to 2 to 6 in JSON, a non-BMP one is 2 units.
    const heavy = (n: number) =>
      '"\\\u0001\u001f😀'.repeat(Math.ceil(n / 6)).slice(0, n);
    const rows = Array.from({ length: 100 }, (_, index) => ({
      id: String(10_000_000_000 + index),
      unread: true,
      reason: "review_requested",
      updated_at: "2026-07-13T10:00:00Z",
      repository: {
        full_name: `acme/${"r".repeat(100)}`,
        html_url: `https://github.com/acme/${"r".repeat(100)}`,
      },
      subject: {
        type: "PullRequest",
        title: heavy(256),
        // Not an issue or pull: the API URL stands, long and escape-heavy.
        url: `https://api.github.com/repos/acme/app/${heavy(256)}`,
      },
    }));
    stubGithub(() => json(rows));
    const { host } = hostOf();
    const answer = await host.mcpCall(
      NAME,
      { maxResults: 100 },
      callerOf("ok", "ok_same"),
    );
    assert.ok(answer.ok, JSON.stringify(answer).slice(0, 200));
    assert.equal(JSON.parse(answer.text).returned, 100);
    assert.ok(
      answer.text.length <= tool.maxResultChars!,
      `${answer.text.length}`,
    );
    // The bound has headroom: today's maximal answer is well below it.
    assert.ok(answer.text.length > 150_000, `${answer.text.length}`);
  });
});
