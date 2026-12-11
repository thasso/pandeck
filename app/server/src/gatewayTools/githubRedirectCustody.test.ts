/**
 * Where the edge's GitHub token goes on real sockets (Task-1449 plan-v02
 * V2d): three loopback HTTP servers stand for GitHub's API (A) and two
 * storage hosts (B, C). A `fetch` wrapper sends each logical origin to its
 * server on 127.0.0.1, keeping the request's init (headers, `redirect`)
 * whole, so only the client's own redirect handling decides who sees the
 * token. The servers record per request only its path, whether it carried
 * `Authorization`, and whether any header held the token.
 *
 * Opens sockets on loopback only; run alone with
 * `pnpm --filter @assistant/server exec vitest run src/gatewayTools/githubRedirectCustody.test.ts`,
 * or under `pnpm test:loopback` for a namespace with no route off the host.
 * Every token and URL here is fake; no token is shaped like a real one.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import { githubClientStateHolds } from "../githubClient.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const TOKEN = "FAKE-GITHUB-TOKEN-SENTINEL-0001";
const API = "https://api.github.com";
const B = "https://blob-b.custody.test";
const C = "https://blob-c.custody.test";
const realFetch = globalThis.fetch;

interface Seen {
  method: string;
  path: string;
  authorizationPresent: boolean;
  tokenInHeaders: boolean;
}
type Answer = (path: string) => {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

interface Fake {
  origin: string;
  port: number;
  seen: Seen[];
  answer: Answer;
  server: http.Server;
}

const notFound: Answer = () => ({ status: 404, body: "{}" });
const fakes: Fake[] = [];

async function startFake(origin: string): Promise<Fake> {
  const fake = { origin, seen: [], answer: notFound } as unknown as Fake;
  fake.server = http.createServer((req, res) => {
    const headers = Object.values(req.headers).flat().join("\n");
    fake.seen.push({
      method: req.method ?? "",
      path: req.url ?? "",
      authorizationPresent: req.headers.authorization !== undefined,
      tokenInHeaders: headers.includes(TOKEN),
    });
    req.resume();
    const answer = fake.answer(req.url ?? "");
    res.writeHead(answer.status, answer.headers ?? {});
    res.end(answer.body ?? "");
  });
  await new Promise<void>((resolve) =>
    fake.server.listen(0, "127.0.0.1", resolve),
  );
  fake.port = (fake.server.address() as AddressInfo).port;
  fakes.push(fake);
  return fake;
}

let a: Fake;
let b: Fake;
let c: Fake;
/** Requests to an origin none of the fakes stands for. */
let strays: string[] = [];
/** Requests sent without `redirect: "manual"`. */
let following: string[] = [];

beforeAll(async () => {
  a = await startFake(API);
  b = await startFake(B);
  c = await startFake(C);
});

afterAll(async () => {
  for (const fake of fakes)
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
});

beforeEach(() => {
  strays = [];
  following = [];
  for (const fake of fakes) {
    fake.seen = [];
    fake.answer = notFound;
  }
  vi.stubGlobal(
    "fetch",
    (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const fake = fakes.find((one) => one.origin === url.origin);
      if (!fake) {
        strays.push(url.origin);
        return Promise.reject(new TypeError("fetch failed"));
      }
      if (init?.redirect !== "manual") following.push(url.origin);
      return realFetch(
        `http://127.0.0.1:${fake.port}${url.pathname}${url.search}`,
        init,
      );
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function edge(
  outcome: CredentialOutcome = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "alice",
      accessToken: TOKEN,
    }),
  },
) {
  const lines: string[] = [];
  const host = createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
  const caller: ToolCaller = {
    clientId: "client-custody-1",
    exposed: () => true,
    credential: () => Promise.resolve(outcome),
  };
  return {
    lines,
    call: (name: string, args: object) => host.call(name, args, caller),
  };
}

/** Nothing the edge said or kept holds the token. */
function assertTokenKept(lines: string[], answers: unknown[]) {
  const seen = [JSON.stringify(answers), ...lines].join("\n");
  assert.ok(!seen.includes(TOKEN), "the token is in no answer or log");
  assert.equal(githubClientStateHolds(TOKEN), false);
  assert.deepEqual(strays, []);
  assert.deepEqual(following, []);
}

const header = (fake: Fake) =>
  fake.seen.map(({ authorizationPresent, tokenInHeaders }) => ({
    authorizationPresent,
    tokenInHeaders,
  }));

test("a job log's redirect reaches storage without the token", async () => {
  a.answer = () => ({
    status: 302,
    headers: { location: `${B}/logs/91.txt?sig=FAKE-SIGNATURE-VALUE` },
  });
  b.answer = () => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: "2026-07-02T09:01:00Z setup\n2026-07-02T09:03:00Z FAILED: widget\n",
  });
  const { lines, call } = edge();
  const answer = await call("github_get_actions_job_log", {
    repo: "acme/app",
    jobId: 91,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match(answer.ok ? answer.text : "", /FAILED: widget/);
  assert.deepEqual(
    a.seen.map((one) => one.path),
    ["/repos/acme/app/actions/jobs/91/logs"],
  );
  assert.deepEqual(header(a), [
    { authorizationPresent: true, tokenInHeaders: true },
  ]);
  assert.deepEqual(
    b.seen.map((one) => one.path),
    ["/logs/91.txt?sig=FAKE-SIGNATURE-VALUE"],
  );
  assert.deepEqual(header(b), [
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assertTokenKept(lines, [answer]);
});

test("a job log's same-origin API redirect keeps the token, its storage hop drops it", async () => {
  a.answer = (path) =>
    path === "/repos/acme/old/actions/jobs/9/logs"
      ? {
          status: 301,
          headers: { location: "/repositories/42/actions/jobs/9/logs" },
        }
      : { status: 302, headers: { location: `${B}/logs/9.txt?sig=FAKE` } };
  b.answer = () => ({ status: 200, body: "renamed repository log\n" });
  const { lines, call } = edge();
  const answer = await call("github_get_actions_job_log", {
    repo: "acme/old",
    jobId: 9,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match(answer.ok ? answer.text : "", /renamed repository log/);
  assert.deepEqual(
    a.seen.map((one) => one.path),
    [
      "/repos/acme/old/actions/jobs/9/logs",
      "/repositories/42/actions/jobs/9/logs",
    ],
  );
  assert.deepEqual(header(a), [
    { authorizationPresent: true, tokenInHeaders: true },
    { authorizationPresent: true, tokenInHeaders: true },
  ]);
  assert.deepEqual(header(b), [
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assertTokenKept(lines, [answer]);
});

test("a job log's hop back to the API after storage carries no token", async () => {
  a.answer = (path) =>
    path === "/repos/acme/app/actions/jobs/9/logs"
      ? { status: 302, headers: { location: `${B}/logs/9.txt?sig=FAKE` } }
      : { status: 200, body: "back on the API\n" };
  b.answer = () => ({
    status: 302,
    headers: { location: `${API}/back/9` },
  });
  const { lines, call } = edge();
  const answer = await call("github_get_actions_job_log", {
    repo: "acme/app",
    jobId: 9,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(
    a.seen.map((one) => one.path),
    ["/repos/acme/app/actions/jobs/9/logs", "/back/9"],
  );
  assert.deepEqual(header(a), [
    { authorizationPresent: true, tokenInHeaders: true },
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assert.deepEqual(header(b), [
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assertTokenKept(lines, [answer]);
});

test("a file's download_url is fetched, and its redirect followed, without the token", async () => {
  a.answer = () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "file",
      path: "docs/big.md",
      size: 64,
      sha: "6666666666666666666666666666666666666666",
      html_url: "https://github.com/acme/app/blob/main/docs/big.md",
      download_url: `${B}/acme/app/main/docs/big.md?token=FAKE-RAW-QUERY-VALUE`,
    }),
  });
  b.answer = () => ({
    status: 302,
    headers: { location: `${C}/objects/big.md?sig=FAKE` },
  });
  c.answer = () => ({
    status: 200,
    body: "Line one of the big file.\nLine two of the big file.\n",
  });
  const { lines, call } = edge();
  const answer = await call("github_get_content", {
    repo: "acme/app",
    path: "docs/big.md",
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match(answer.ok ? answer.text : "", /Line two of the big file/);
  assert.deepEqual(header(a), [
    { authorizationPresent: true, tokenInHeaders: true },
  ]);
  assert.deepEqual(header(b), [
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assert.deepEqual(header(c), [
    { authorizationPresent: false, tokenInHeaders: false },
  ]);
  assertTokenKept(lines, [answer]);
});

test("an API redirect off the API is refused, and its target never asked", async () => {
  a.answer = () => ({
    status: 302,
    headers: { location: `${B}/repos/acme/app/issues/8` },
  });
  const { lines, call } = edge();
  const answer = await call("github_get_issue", {
    repo: "acme/app",
    number: 8,
  });
  assert.deepEqual(answer, {
    ok: false,
    code: "tool_error",
    message: "GitHub answered with a redirect the gateway does not follow.",
  });
  assert.equal(a.seen.length, 1);
  assert.equal(b.seen.length, 0);
  assert.equal(c.seen.length, 0);
  assertTokenKept(lines, [answer]);
});

test("an API redirect within the API is followed with the token", async () => {
  a.answer = (path) =>
    path === "/repos/acme/old/issues/8"
      ? { status: 301, headers: { location: `${API}/repos/acme/app/issues/8` } }
      : {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ number: 8, title: "Moved", body: "" }),
        };
  const { lines, call } = edge();
  const answer = await call("github_get_issue", {
    repo: "acme/old",
    number: 8,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(
    a.seen.map((one) => one.path),
    ["/repos/acme/old/issues/8", "/repos/acme/app/issues/8"],
  );
  assert.deepEqual(header(a), [
    { authorizationPresent: true, tokenInHeaders: true },
    { authorizationPresent: true, tokenInHeaders: true },
  ]);
  assert.equal(b.seen.length, 0);
  assertTokenKept(lines, [answer]);
});

test.each([
  [
    "absent",
    { ok: false, absent: true },
    "GitHub is not connected for this user; connect it on the gateway's page.",
  ],
  [
    "rejected",
    { ok: false, rejected: true },
    "GitHub rejected the credential; reconnect GitHub on the gateway's page.",
  ],
  [
    "malformed",
    {
      ok: true,
      credential: JSON.stringify({
        kind: "github-oauth",
        login: "alice",
        accessToken: `${TOKEN} with a space`,
      }),
    },
    "The stored GitHub credential is invalid; reconnect GitHub on the gateway's page.",
  ],
  ["locked", { ok: false, locked: true }, "The vault is locked."],
  [
    "unavailable",
    { ok: false, unavailable: true },
    "The vault did not answer; try again.",
  ],
] as const)(
  "a credential %s answers its fixed text and nothing is sent",
  async (_name, outcome, message) => {
    const { lines, call } = edge(outcome as CredentialOutcome);
    const answer = await call("github_get_actions_job_log", {
      repo: "acme/app",
      jobId: 91,
    });
    assert.deepEqual(answer, { ok: false, code: "tool_error", message });
    for (const fake of fakes) assert.equal(fake.seen.length, 0, fake.origin);
    assertTokenKept(lines, [answer]);
  },
);
