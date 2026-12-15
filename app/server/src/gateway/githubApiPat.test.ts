/**
 * `github.api`'s `credential: "pat"` (Task-1566 plan-v03 §4, V4) against the
 * loopback GitHub fake (`test/githubFake.ts`) and a stub vault that answers
 * the connection (`github`) and the token's record (`github-pat`) apart.
 * Each case of the table is one row of the §4 matrix, named by it, and
 * asserts the credential sent, the login answered, the code and the log
 * line's `via` word; every refusal sends nothing to GitHub.
 *
 * Every token, login and id is fake; the personal access token is built at
 * run time from parts, never written whole.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, test } from "vitest";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import { MARK_READY } from "../githubGraphqlDocuments.ts";
import {
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import {
  startGithubFake,
  type GithubFake,
  type GithubResponder,
} from "../test/githubFake.ts";
import {
  GATEWAY_CLIENT_VERSION,
  GITHUB_API_FAILURES,
  GITHUB_API_PAT_MINOR,
  decodeGithubApiAnswer,
  decodeGithubApiRequest,
  gatewayClientSpeaks,
} from "./clientMethods.ts";
import { createGithubApi } from "./githubApi.ts";
import { encodeGithubPatRecord, githubPatKind } from "./githubPat.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const USER_TOKEN = "FAKE-USER-TOKEN-T1566-API-SENTINEL";
/** A classic token's shape, its prefix joined at run time. */
const PAT = ["gh", "p_"].join("") + "FAKEPATAPIT1566SENTINEL".padEnd(40, "0");
const ME = { login: "acme-dev", id: 101 };
const SOMEONE = { login: "acme-other", id: 202 };
const REPO = "/repos/acme/app";
const CLIENT = { id: "c_fake", userId: "u1" };

const viewOf = (
  user: { login: string; id?: number } = ME,
): IntegrationRecord => ({
  ok: true,
  credential: JSON.stringify({
    kind: "github-oauth",
    login: user.login,
    ...(user.id !== undefined ? { githubUserId: user.id } : {}),
    accessToken: USER_TOKEN,
  }),
});

const patOf = (
  user: { login: string; id: number } = ME,
  token = PAT,
): IntegrationRecord => ({
  ok: true,
  credential: encodeGithubPatRecord({
    login: user.login,
    githubUserId: user.id,
    tokenKind: githubPatKind(token)!,
    token,
    addedAt: 1_900_000_000_000,
  }),
});

const ABSENT: IntegrationRecord = { ok: false, absent: true };
const REJECTED: IntegrationRecord = { ok: false, rejected: true };
const LOCKED: IntegrationRecord = { ok: false, locked: true };
const UNAVAILABLE: IntegrationRecord = { ok: false, unavailable: true };
const MALFORMED: IntegrationRecord = { ok: true, credential: "{" };

/** A vault answering each integration as told, counting its reads. */
function stubVault(answers: {
  github: IntegrationRecord | (() => Promise<IntegrationRecord>);
  pat: IntegrationRecord | (() => Promise<IntegrationRecord>);
}) {
  const calls: string[] = [];
  return {
    calls,
    port: {
      integrationGet: async (userId: string, integration: string) => {
        assert.equal(userId, CLIENT.userId);
        calls.push(integration);
        const answer =
          integration === "github-pat" ? answers.pat : answers.github;
        return typeof answer === "function" ? await answer() : answer;
      },
    },
  };
}

let fake: GithubFake;
beforeAll(async () => {
  fake = await startGithubFake();
});
afterAll(() => fake.close());
afterEach(() => fake.reset());

const ok: GithubResponder = (_seen, res) => {
  res.raw.writeHead(200, { "content-type": "application/json" });
  res.raw.end('{"ok":true}');
};

function edge(vault: ReturnType<typeof stubVault>, switchOn = true) {
  const logs: string[] = [];
  const api = createGithubApi({
    toolOff: () => false,
    vault: vault.port,
    githubPersonalTokens: switchOn,
    log: (line) => logs.push(line),
    endpoint: fake.endpoint,
    limits: {},
  });
  return { api, logs };
}

type Request = Record<string, unknown>;
const payloadOf = (request: Request): Payload => ({ json: request });
const REPO_GET: Request = { method: "GET", path: REPO, credential: "pat" };

async function callOf(
  vault: ReturnType<typeof stubVault>,
  request: Request = REPO_GET,
  switchOn = true,
) {
  fake.script.repo = ok;
  fake.script.other = ok;
  const { api, logs } = edge(vault, switchOn);
  try {
    const result = await api.call(
      payloadOf(request),
      CLIENT,
      new AbortController().signal,
    );
    const json = result.json as { login: string; status: number };
    return { login: json.login, code: undefined, logs };
  } catch (err) {
    assert.ok(err instanceof WorkerMethodError, String(err));
    // A local refusal answers only its code's fixed text.
    if (err.code !== "invalid_params")
      assert.equal(
        err.message,
        GITHUB_API_FAILURES[err.code as keyof typeof GITHUB_API_FAILURES],
      );
    return { login: undefined, code: err.code, logs };
  }
}

test("PAT forwarding scrubs the PAT forms rather than the connection's credential", async () => {
  for (const status of [200, 422]) {
    const token =
      ["gh", "p_"].join("") +
      syntheticEchoSecret(`PAT ${status}`).replace(/[^a-zA-Z0-9]/g, "");
    const { api } = edge(
      stubVault({ github: viewOf(), pat: patOf(ME, token) }),
    );
    const forms = oracleForms({ accessToken: token });
    fake.script.repo = (_seen, res) => {
      res.raw.writeHead(status, { etag: forms[1]!, link: token.slice(5, 23) });
      res.raw.end(forms.join("~"));
    };
    const got = decodeGithubApiAnswer(
      await api.call(payloadOf(REPO_GET), CLIENT, new AbortController().signal),
    );
    assert.equal(got.status, status);
    assert.equal(Object.keys(got.headers).length, 0);
    assert.ok(!hasEcho(got.body, token));
    assert.ok(got.body === forms.map(() => "[redacted]").join("~"));
  }
});

/** Every text a test saw, for the custody check at the end. */
const seen: string[] = [];

// --- V4: one case per row of the §4 matrix ---------------------------------

interface Row {
  /** The matrix row, `P | U`. */
  row: string;
  pat: IntegrationRecord;
  github: IntegrationRecord;
  /** Who GitHub saw, or the refusal's code. */
  expect: { sent: "user" | "pat"; login: string } | { code: string };
  /** The vault reads in order. */
  reads: string[];
}

const ROWS: Row[] = [
  {
    row: "P absent | U ok → the user's connection, as today",
    pat: ABSENT,
    github: viewOf(),
    expect: { sent: "user", login: ME.login },
    reads: ["github-pat", "github"],
  },
  {
    row: "P absent | U absent → github_not_connected, as today",
    pat: ABSENT,
    github: ABSENT,
    expect: { code: "github_not_connected" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P absent | U rejected → github_reconnect, as today",
    pat: ABSENT,
    github: REJECTED,
    expect: { code: "github_reconnect" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P locked | any U → vault_locked, no user fallback",
    pat: LOCKED,
    github: viewOf(),
    expect: { code: "vault_locked" },
    reads: ["github-pat"],
  },
  {
    row: "P unavailable | any U → vault_unavailable, no user fallback",
    pat: UNAVAILABLE,
    github: viewOf(),
    expect: { code: "vault_unavailable" },
    reads: ["github-pat"],
  },
  {
    row: "P malformed | any U → vault_unavailable, no user fallback",
    pat: { ok: true, credential: '{"kind":"github-pat","v":1}' },
    github: viewOf(),
    expect: { code: "vault_unavailable" },
    reads: ["github-pat"],
  },
  {
    row: "P ok | U ok, same id → the token, the token's login",
    pat: patOf(ME),
    github: viewOf({ login: "acme-dev-renamed", id: ME.id }),
    expect: { sent: "pat", login: ME.login },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U absent → the token",
    pat: patOf(ME),
    github: ABSENT,
    expect: { sent: "pat", login: ME.login },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U ok, other id → github_pat_other_user",
    pat: patOf(SOMEONE),
    github: viewOf(ME),
    expect: { code: "github_pat_other_user" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U rejected → github_identity_unproven",
    pat: patOf(ME),
    github: REJECTED,
    expect: { code: "github_identity_unproven" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U locked → vault_locked",
    pat: patOf(ME),
    github: LOCKED,
    expect: { code: "vault_locked" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U unavailable → vault_unavailable",
    pat: patOf(ME),
    github: UNAVAILABLE,
    expect: { code: "vault_unavailable" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U malformed (not JSON) → vault_unavailable",
    pat: patOf(ME),
    github: MALFORMED,
    expect: { code: "vault_unavailable" },
    reads: ["github-pat", "github"],
  },
  {
    row: "P ok | U malformed (no githubUserId) → vault_unavailable",
    pat: patOf(ME),
    github: viewOf({ login: ME.login }),
    expect: { code: "vault_unavailable" },
    reads: ["github-pat", "github"],
  },
];

describe('V4: github.api credential "pat", one case per §4 row', () => {
  test.each(ROWS.map((row) => [row.row, row] as const))(
    "§4 %s",
    async (_name, row) => {
      const vault = stubVault({ github: row.github, pat: row.pat });
      const result = await callOf(vault);
      seen.push(...result.logs, result.login ?? "", result.code ?? "");
      assert.deepEqual(vault.calls, row.reads);
      assert.equal(result.logs.length, 1);
      if ("code" in row.expect) {
        assert.equal(result.code, row.expect.code);
        assert.equal(fake.seen.length, 0, "a refusal sent a request");
        assert.match(
          result.logs[0]!,
          new RegExp(
            `^github\\.api: repo\\.get ${row.expect.code} \\d+ms via none$`,
          ),
        );
      } else {
        assert.equal(result.code, undefined);
        assert.equal(result.login, row.expect.login);
        assert.equal(fake.seen.length, 1);
        assert.equal(
          fake.seen[0]!.bearer,
          row.expect.sent === "pat" ? PAT : USER_TOKEN,
        );
        assert.match(
          result.logs[0]!,
          new RegExp(
            `^github\\.api: repo\\.get 200 \\d+ms via ${row.expect.sent}$`,
          ),
        );
      }
    },
  );
});

describe("V4: around the matrix", () => {
  /**
   * F005: an ok view that names the token's id but would not decode for a
   * user call is no identity proof either; every request is refused, a
   * write included, before anything reaches GitHub.
   */
  const view = {
    kind: "github-oauth",
    login: ME.login,
    githubUserId: ME.id,
    accessToken: USER_TOKEN,
  };
  const INCOMPLETE: [string, Record<string, unknown>][] = [
    ["no accessToken", { ...view, accessToken: undefined }],
    [
      "an invalid accessToken",
      { ...view, accessToken: `${USER_TOKEN} with spaces` },
    ],
    ["another kind", { ...view, kind: "github-app" }],
    ["no login", { ...view, login: undefined }],
  ];
  test.each(INCOMPLETE)(
    "P ok | U ok with %s, same id → vault_unavailable, nothing sent",
    async (_name, incomplete) => {
      for (const request of [
        REPO_GET,
        {
          method: "POST",
          path: `${REPO}/pulls`,
          body: { title: "t", head: "feature/x", base: "main" },
          credential: "pat",
        },
      ]) {
        const vault = stubVault({
          github: { ok: true, credential: JSON.stringify(incomplete) },
          pat: patOf(ME),
        });
        const result = await callOf(vault, request);
        seen.push(...result.logs, result.login ?? "", result.code ?? "");
        assert.equal(result.code, "vault_unavailable");
        assert.deepEqual(vault.calls, ["github-pat", "github"]);
        assert.match(result.logs[0]!, / vault_unavailable \d+ms via none$/);
      }
      assert.equal(fake.seen.length, 0, "a refusal sent a request");
    },
  );

  test("r2's write sequence: U rejected with a token of id 1 refuses pulls.create and graphql, nothing sent", async () => {
    for (const request of [
      {
        method: "POST",
        path: `${REPO}/pulls`,
        body: { title: "t", head: "feature/x", base: "main" },
        credential: "pat",
      },
      {
        method: "POST",
        path: "/graphql",
        body: { query: MARK_READY, variables: { id: "PR_fake01" } },
        credential: "pat",
      },
    ]) {
      const vault = stubVault({ github: REJECTED, pat: patOf(ME) });
      const result = await callOf(vault, request);
      assert.equal(result.code, "github_identity_unproven");
      assert.match(result.logs[0]!, / via none$/);
    }
    assert.equal(fake.seen.length, 0);
  });

  test("pulls.create under a proven token is forwarded exactly, with the token", async () => {
    const body = {
      title: "t",
      body: "b",
      head: "feature/x",
      base: "main",
      draft: true,
    };
    const vault = stubVault({ github: viewOf(ME), pat: patOf(ME) });
    const result = await callOf(vault, {
      method: "POST",
      path: `${REPO}/pulls`,
      body,
      credential: "pat",
    });
    assert.equal(result.code, undefined);
    assert.equal(fake.seen.length, 1);
    const sent = fake.seen[0]!;
    assert.equal(sent.method, "POST");
    assert.equal(sent.path, `${REPO}/pulls`);
    assert.deepEqual(JSON.parse(sent.body), body);
    assert.equal(sent.bearer, PAT);
    assert.match(
      result.logs[0]!,
      /^github\.api: pulls\.create 200 \d+ms via pat$/,
    );
  });

  test("the switch off: credential \"pat\" takes the user's path, the token's record unread", async () => {
    const vault = stubVault({ github: viewOf(), pat: patOf(ME) });
    const result = await callOf(vault, REPO_GET, false);
    assert.equal(result.login, ME.login);
    assert.deepEqual(vault.calls, ["github"]);
    assert.equal(fake.seen[0]!.bearer, USER_TOKEN);
    assert.match(result.logs[0]!, / via user$/);
  });

  test("the key absent: the user's path exactly, the token's record unread", async () => {
    const vault = stubVault({ github: viewOf(), pat: patOf(ME) });
    const result = await callOf(vault, { method: "GET", path: REPO });
    assert.equal(result.login, ME.login);
    assert.deepEqual(vault.calls, ["github"]);
    assert.equal(fake.seen[0]!.bearer, USER_TOKEN);
  });

  test("a vault rejecting the token's read is vault_unavailable, nothing sent", async () => {
    const vault = stubVault({
      github: viewOf(),
      pat: () => Promise.reject(new Error(PAT)),
    });
    const result = await callOf(vault);
    seen.push(...result.logs);
    assert.equal(result.code, "vault_unavailable");
    assert.deepEqual(vault.calls, ["github-pat"]);
    assert.equal(fake.seen.length, 0);
  });

  test.each([
    ['"user"', { credential: "user" }],
    ["true", { credential: true }],
    ["null", { credential: null }],
    ['"PAT"', { credential: "PAT" }],
    ["an extra key", { credential: "pat", token: "x" }],
  ])(
    "credential %s is invalid_params before the vault",
    async (_name, extra) => {
      assert.throws(
        () =>
          decodeGithubApiRequest(
            payloadOf({ method: "GET", path: REPO, ...extra }),
          ),
        (err) =>
          err instanceof WorkerMethodError && err.code === "invalid_params",
      );
      const vault = stubVault({ github: viewOf(), pat: patOf(ME) });
      const result = await callOf(vault, {
        method: "GET",
        path: REPO,
        ...extra,
      });
      assert.equal(result.code, "invalid_params");
      assert.deepEqual(vault.calls, []);
      assert.equal(fake.seen.length, 0);
    },
  );

  test('credential "pat" decodes, and the protocol speaks gateway-client/1.7', () => {
    assert.ok(
      gatewayClientSpeaks(GATEWAY_CLIENT_VERSION, GITHUB_API_PAT_MINOR),
    );
    assert.equal(GITHUB_API_PAT_MINOR, 7);
    assert.deepEqual(decodeGithubApiRequest(payloadOf(REPO_GET)), {
      method: "GET",
      path: REPO,
      query: {},
      credential: "pat",
    });
    assert.equal(
      "credential" in
        decodeGithubApiRequest(payloadOf({ method: "GET", path: REPO })),
      false,
    );
  });
});

test("V4 custody: no log line, login or code holds either token", () => {
  assert.ok(seen.length > 10);
  for (const text of seen) {
    assert.ok(!text.includes(PAT));
    assert.ok(!text.includes(USER_TOKEN));
  }
});
