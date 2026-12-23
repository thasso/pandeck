/**
 * The gateway page's OpenAI-compatible accounts (Task-1617 PR1): first the
 * routes over a fake `GatewayWebAccounts` (V-S1: list projection, the save
 * route's session user, exact request, refusals, logs, mutation gate and body
 * cap), then the edge adapter (`webAccounts`) over the edge's real
 * user-scoped operations and a vault whose calls a test can hold (V-S2:
 * `decodeCompatSave`, the operation's fixed codes, and a save that outlives
 * the page's wait landing exactly once). The key never reaches an answer or
 * a log line; a log line never names the URL or the account name. Every
 * value is fake.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  decodeGatewayUiCompatTest,
  type GatewayUiAccount,
  type GatewayUiCompatSaveRequest,
} from "@assistant/shared/gatewayUi";
import type net from "node:net";
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import { createCompatUpstream } from "../gateway/compatUpstream.ts";
import { ProfileRegistry, type EndpointProfile } from "../gateway/profiles.ts";
import {
  createUserOperations,
  type UserAccountRecord,
} from "../gateway/userOperations.ts";
import type {
  IntegrationRecord,
  IntegrationWrite,
} from "../gateway/vaultPort.ts";
import { edgeTlsFor } from "../gateway/x509.ts";
import { webAccounts } from "../gatewayEdge.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  EMAIL,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import {
  AccountsCancelled,
  AccountsRefusal,
  type GatewayWebAccounts,
} from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import type { GatewayWebIntegrations } from "./integrations.ts";
import { startGatewayWeb } from "./server.ts";

const KEY = "sk-fake-T1617-SENTINEL-0123456789";
const NAME = "Name-T1617-MARK";
const URL_MARK = "url-t1617-mark.test";
const BASE_URL = `https://${URL_MARK}/v1`;
const SAVE = "/api/accounts/compat/save";
const DISCOVER = "/api/accounts/compat/test";
/** The page's wait in these tests, in place of 27 s. */
const WAIT_MS = 200;

const tls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: tls.caCertPem, keepAlive: true });
let issuer: FakeIssuer;
let distDir: string;
const logs: string[] = [];
const answers: Answer[] = [];
const open: { close(): Promise<void> | void }[] = [];

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          ...options.headers,
          ...(options.body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(options.body)) }),
        },
        agent,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          const answer = {
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          };
          answers.push(answer);
          resolve(answer);
        });
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function cookieValue(answer: Answer, name: string): string | undefined {
  return (answer.headers["set-cookie"] ?? [])
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .split(";")[0];
}

/** A full sign-in as `sub`; answers the session cookie pair. */
async function signIn(port: number, sub = "subject-1"): Promise<string> {
  const login = await request(port, "/auth/login");
  const provider = new URL(login.headers.location!);
  const signin = cookieValue(login, "__Host-pgw_signin")!;
  const code = issuer.authorize(provider, {
    claims: (claims) => ({ ...claims, sub }),
  });
  const answer = await request(
    port,
    `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(provider.searchParams.get("state")!)}`,
    { headers: { cookie: `__Host-pgw_signin=${signin}` } },
  );
  const session = cookieValue(answer, "__Host-pgw_session");
  assert.ok(session, "signed in");
  return `__Host-pgw_session=${session}`;
}

const MUTATION = { origin: PUBLIC_ORIGIN, "x-gateway-ui": "1" };

function post(
  port: number,
  path: string,
  session: string | undefined,
  body: unknown,
  headers: Record<string, string> = MUTATION,
): Promise<Answer> {
  return request(port, path, {
    method: "POST",
    headers: {
      ...headers,
      ...(session ? { cookie: session } : {}),
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const json = (answer: Answer): unknown => JSON.parse(answer.body) as unknown;

async function listed(
  port: number,
  session: string,
): Promise<GatewayUiAccount[]> {
  const answer = await request(port, "/api/accounts", {
    headers: { cookie: session },
  });
  assert.equal(answer.status, 200);
  return (json(answer) as { accounts: GatewayUiAccount[] }).accounts;
}

async function startUi(accounts: GatewayWebAccounts) {
  const web = await startGatewayWeb({
    config: {
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      certPem: tls.serverCertPem,
      keyPem: tls.serverKeyPem,
      distDir,
      oidc: {
        issuer: issuer.url,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_PW,
      },
      allow: { emailDomains: ["example.org"], emails: [], claims: {} },
    },
    users: {
      signIn: ({ subject }) => ({
        userId: subject === "subject-2" ? "u2" : "u1",
        outcome: "existing",
      }),
      user: (id) => ({ id, label: EMAIL, email: EMAIL }),
    },
    accounts,
    // These routes touch no integration or client.
    integrations: {} as GatewayWebIntegrations,
    clients: {} as GatewayWebClients,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    log: (line) => logs.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
    testIdleMs: {
      idle: 10_000,
      integration: 30_000,
      wait: WAIT_MS,
      discover: WAIT_MS,
    },
  });
  open.push(web);
  return web.port;
}

beforeAll(async () => {
  issuer = await startFakeIssuer({ now: () => Date.now() });
  distDir = mkdtempSync(join(tmpdir(), "gateway-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>g</title>",
  );
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

afterAll(async () => {
  agent.destroy();
  await issuer.close();
  rmSync(distDir, { recursive: true, force: true });
  // V-S1 (f, g): across this whole file no answer and no log line held the
  // key, and no log line the URL or the account name.
  assert.ok(answers.length > 0 && logs.length > 0);
  for (const answer of answers)
    assert.ok(
      !answer.body.includes(KEY) &&
        !JSON.stringify(answer.headers).includes(KEY),
      "an answer held the key",
    );
  for (const line of logs)
    assert.ok(
      !line.includes(KEY) && !line.includes(URL_MARK) && !line.includes(NAME),
      `a log line held a request value: ${line}`,
    );
});

// --- V-S1: the routes over a fake port --------------------------------------

const COMPAT_ROW = {
  id: "openai-compatible-000000000001",
  provider: "openai-compatible",
  name: NAME,
  endpoint: {
    baseUrl: BASE_URL,
    apiKeyConfigured: true,
    thinkingFormat: "qwen",
    models: [{ id: "qwen", name: "qwen", contextWindow: 32_768 }],
    revision: 3,
  },
} as const;

/** A fake seam: records every call with its user, answers as told. */
function fakeAccounts() {
  const calls: { op: string; userId: string; args: unknown[] }[] = [];
  let rows: unknown[] = [
    { id: "claude-a", provider: "claude", name: "A", needsLogin: false },
    COMPAT_ROW,
  ];
  let save: (
    request: GatewayUiCompatSaveRequest,
  ) => Promise<{ accountId: string }> = (request) =>
    Promise.resolve({
      accountId: request.accountId ?? "openai-compatible-new",
    });
  let discover: (
    accountId: string,
    signal: AbortSignal,
  ) => Promise<{ models: number }> = () => Promise.resolve({ models: 2 });
  const signals: AbortSignal[] = [];
  const unused = () => {
    throw new Error("unused");
  };
  const accounts: GatewayWebAccounts = {
    list: (userId) => {
      calls.push({ op: "list", userId, args: [] });
      return rows as GatewayUiAccount[];
    },
    remove: (userId, accountId) => {
      calls.push({ op: "remove", userId, args: [accountId] });
    },
    saveCompat: (userId, request) => {
      calls.push({ op: "saveCompat", userId, args: [request] });
      return save(request);
    },
    testCompat: (userId, accountId, signal) => {
      calls.push({ op: "testCompat", userId, args: [accountId] });
      signals.push(signal);
      return discover(accountId, signal);
    },
    start: unused,
    input: unused,
    cancel: unused,
    read: unused,
    endActor: () => {},
  };
  return {
    accounts,
    calls,
    signals,
    setRows: (next: unknown[]) => (rows = next),
    answer: (next: typeof save) => (save = next),
    discovers: (next: typeof discover) => (discover = next),
  };
}

test("V-S1 (a): the list shows both kinds; a compatible entry has exactly its projected members", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  assert.deepEqual(await listed(port, session), [
    { id: "claude-a", provider: "claude", name: "A", needsLogin: false },
    COMPAT_ROW,
  ]);
  // A row carrying anything more (a key) never leaves: the list fails whole.
  fake.setRows([
    { ...COMPAT_ROW, endpoint: { ...COMPAT_ROW.endpoint, apiKey: KEY } },
  ]);
  const leaked = await request(port, "/api/accounts", {
    headers: { cookie: session },
  });
  assert.equal(leaked.status, 503);
  assert.deepEqual(json(leaked), { error: "unavailable" });
  fake.setRows([{ ...COMPAT_ROW, apiKey: KEY }]);
  assert.equal(
    (await request(port, "/api/accounts", { headers: { cookie: session } }))
      .status,
    503,
  );
});

test("V-S1 (b, c, d): create, edit and remove reach the port for the session's user with exactly the request", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const create = {
    name: NAME,
    baseUrl: BASE_URL,
    apiKey: KEY,
    thinkingFormat: "qwen",
  };
  const created = await post(port, SAVE, session, create);
  assert.equal(created.status, 200);
  assert.deepEqual(json(created), { accountId: "openai-compatible-new" });
  const edit = {
    accountId: COMPAT_ROW.id,
    baseUrl: BASE_URL,
    clearApiKey: true,
    thinkingFormat: "none",
  };
  const edited = await post(port, SAVE, session, edit);
  assert.equal(edited.status, 200);
  assert.deepEqual(json(edited), { accountId: COMPAT_ROW.id });
  const removed = await post(port, "/api/accounts/remove", session, {
    accountId: COMPAT_ROW.id,
  });
  assert.equal(removed.status, 204);
  assert.deepEqual(fake.calls, [
    { op: "saveCompat", userId: "u1", args: [create] },
    { op: "saveCompat", userId: "u1", args: [edit] },
    { op: "remove", userId: "u1", args: [COMPAT_ROW.id] },
  ]);
});

test("V-S1 (e): the user comes only from the session; a body userId is refused, a query userId ignored", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const smuggled = await post(port, SAVE, session, {
    name: NAME,
    userId: "u2",
  });
  assert.equal(smuggled.status, 400);
  assert.deepEqual(json(smuggled), { error: "bad_request" });
  assert.deepEqual(fake.calls, []);
  const queried = await post(port, `${SAVE}?userId=u2`, session, {
    name: NAME,
  });
  assert.equal(queried.status, 200);
  assert.deepEqual(fake.calls, [
    { op: "saveCompat", userId: "u1", args: [{ name: NAME }] },
  ]);
  fake.answer(() => Promise.reject(new AccountsRefusal("unknown_account")));
  const other = await post(port, SAVE, session, {
    accountId: "openai-compatible-of-u2",
    baseUrl: BASE_URL,
  });
  assert.equal(other.status, 404);
  assert.deepEqual(json(other), { error: "unknown_account" });
});

test("V-S1 (f): every refusal is exactly its fixed code and status; an unknown failure is 503 unavailable", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const cases: [Error, number, string][] = [
    [new AccountsRefusal("bad_request"), 400, "bad_request"],
    [new AccountsRefusal("compat_invalid_url"), 400, "compat_invalid_url"],
    [new AccountsRefusal("compat_invalid_key"), 400, "compat_invalid_key"],
    [new AccountsRefusal("unknown_account"), 404, "unknown_account"],
    [new AccountsRefusal("compat_stale"), 409, "compat_stale"],
    [new AccountsRefusal("limit_reached"), 409, "limit_reached"],
    [new AccountsRefusal("integration_busy"), 409, "integration_busy"],
    [new AccountsRefusal("vault_locked"), 503, "vault_locked"],
    [new AccountsRefusal("vault_unavailable"), 503, "vault_unavailable"],
    [new Error(`vault said ${KEY} at ${BASE_URL}`), 503, "unavailable"],
  ];
  for (const [err, status, code] of cases) {
    fake.answer(() => Promise.reject(err));
    const answer = await post(port, SAVE, session, {
      accountId: COMPAT_ROW.id,
      apiKey: KEY,
    });
    assert.equal(answer.status, status, code);
    assert.deepEqual(json(answer), { error: code });
  }
});

test("V-S1 (g): one log line per save names the operation, the account, the user and a fixed outcome", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const from = logs.length;
  await post(port, SAVE, session, {
    name: NAME,
    baseUrl: BASE_URL,
    apiKey: KEY,
  });
  fake.answer(() => Promise.reject(new AccountsRefusal("compat_invalid_url")));
  await post(port, SAVE, session, {
    accountId: COMPAT_ROW.id,
    baseUrl: `${BASE_URL}?q=1`,
  });
  fake.answer(() => Promise.reject(new Error("broke")));
  await post(port, SAVE, session, { accountId: "not\nan id", apiKey: KEY });
  // A save that outlives the page's wait is unconfirmed, not refused.
  fake.answer(() => new Promise(() => {}));
  const held = await post(port, SAVE, session, { name: NAME, apiKey: KEY });
  assert.equal(held.status, 503);
  assert.deepEqual(json(held), { error: "vault_unavailable" });
  assert.deepEqual(
    logs.slice(from).filter((line) => line.startsWith("ui accounts:")),
    [
      "ui accounts: compat create ok account=openai-compatible-new user=u1",
      `ui accounts: compat edit refused (compat_invalid_url) account=${COMPAT_ROW.id} user=u1`,
      "ui accounts: compat edit failed user=u1",
      "ui accounts: compat create unanswered user=u1",
    ],
  );
});

test("V-S1 (h): a save needs the Origin and the header, then a session", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.test", "x-gateway-ui": "1" },
    { origin: PUBLIC_ORIGIN, "x-gateway-ui": "true" },
  ]) {
    const answer = await post(port, SAVE, session, { name: NAME }, headers);
    assert.equal(answer.status, 403);
    assert.deepEqual(json(answer), { error: "forbidden" });
  }
  for (const cookie of [undefined, "__Host-pgw_session=forged"]) {
    const answer = await post(port, SAVE, cookie, { name: NAME });
    assert.equal(answer.status, 401);
    assert.deepEqual(json(answer), { error: "signed_out" });
  }
  const read = await request(port, SAVE, { headers: { cookie: session } });
  assert.equal(read.status, 404);
  assert.deepEqual(fake.calls, []);
});

test("V-S1 (i): the worst body the page's JSON.stringify sends fits 24 KiB; one byte more is 413", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const worst = {
    accountId: "openai-compatible-000000000001",
    name: "\u0001".repeat(200),
    baseUrl: '"\\'.repeat(1_024),
    apiKey: '"\\'.repeat(4_096),
    clearApiKey: false,
    thinkingFormat: "qwen-chat-template",
  };
  const body = JSON.stringify(worst);
  assert.ok(Buffer.byteLength(body) <= 24 * 1_024, "the worst case fits");
  assert.ok(Buffer.byteLength(body) > 21_000, "the worst case is near it");
  const fits = await post(port, SAVE, session, body);
  assert.equal(fits.status, 200);
  assert.deepEqual(fake.calls.at(-1)!.args, [worst]);
  const over = `${body}${" ".repeat(24 * 1_024 - Buffer.byteLength(body) + 1)}`;
  assert.equal(Buffer.byteLength(over), 24 * 1_024 + 1);
  assert.equal((await post(port, SAVE, session, over)).status, 413);
  // Other account routes keep 1 KiB.
  assert.equal(
    (await post(port, "/api/accounts/remove", session, "x".repeat(1_025)))
      .status,
    413,
  );
  assert.equal(fake.calls.length, 1);
});

test("V-S1 (j): an unknown member, a mistyped field or models is 400 without a call", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  for (const body of [
    "not json",
    "[]",
    "null",
    { name: NAME, extra: 1 },
    { name: 7 },
    { name: NAME, baseUrl: 1 },
    { name: NAME, apiKey: null },
    { accountId: "", baseUrl: BASE_URL },
    { accountId: 5 },
    { accountId: COMPAT_ROW.id, clearApiKey: "yes" },
    { name: NAME, thinkingFormat: 2 },
    { name: NAME, apiKey: "k".repeat(8_193) },
    { accountId: COMPAT_ROW.id, models: { forRevision: 3, list: [] } },
  ]) {
    const answer = await post(port, SAVE, session, body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.deepEqual(json(answer), { error: "bad_request" });
  }
  assert.deepEqual(fake.calls, []);
});

// --- R-T: the discovery route over a fake port (Task-1617 PR2) -------------

/** The discovery log lines since `from`. */
const discoverLines = (from: number): string[] =>
  logs
    .slice(from)
    .filter((line) => line.startsWith("ui accounts: compat discover"));

test("R-T1: a discovery answers exactly {models} for the session's user and account", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const from = logs.length;
  const answer = await post(port, DISCOVER, session, {
    accountId: COMPAT_ROW.id,
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(json(answer), { models: 2 });
  assert.deepEqual(decodeGatewayUiCompatTest(json(answer)), { models: 2 });
  assert.deepEqual(fake.calls, [
    { op: "testCompat", userId: "u1", args: [COMPAT_ROW.id] },
  ]);
  assert.deepEqual(discoverLines(from), [
    `ui accounts: compat discover ok account=${COMPAT_ROW.id} user=u1`,
  ]);
});

test("R-T2: the gates, the session's user only, and an exact body", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const body = { accountId: COMPAT_ROW.id };
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.test", "x-gateway-ui": "1" },
  ]) {
    const answer = await post(port, DISCOVER, session, body, headers);
    assert.equal(answer.status, 403);
    assert.deepEqual(json(answer), { error: "forbidden" });
  }
  for (const cookie of [undefined, "__Host-pgw_session=forged"]) {
    const answer = await post(port, DISCOVER, cookie, body);
    assert.equal(answer.status, 401);
    assert.deepEqual(json(answer), { error: "signed_out" });
  }
  for (const bad of [
    { ...body, userId: "u2" },
    { ...body, models: [] },
    {},
    { accountId: "" },
    "not json",
  ]) {
    const answer = await post(port, DISCOVER, session, bad);
    assert.equal(answer.status, 400, JSON.stringify(bad));
    assert.deepEqual(json(answer), { error: "bad_request" });
  }
  assert.deepEqual(fake.calls, []);
  const queried = await post(port, `${DISCOVER}?userId=u2`, session, body);
  assert.equal(queried.status, 200);
  fake.discovers(() => Promise.reject(new AccountsRefusal("unknown_account")));
  const unknown = await post(port, DISCOVER, session, body);
  assert.equal(unknown.status, 404);
  assert.deepEqual(json(unknown), { error: "unknown_account" });
  assert.deepEqual(
    fake.calls.map(({ userId }) => userId),
    ["u1", "u1"],
  );
});

test("R-T3: each code's status, exactly {error}, one fixed log line, never 401/403", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  const cases: [Error, number, string, string][] = [
    [
      new AccountsRefusal("bad_request"),
      400,
      "bad_request",
      "refused (bad_request)",
    ],
    [
      new AccountsRefusal("compat_invalid_url"),
      400,
      "compat_invalid_url",
      "refused (compat_invalid_url)",
    ],
    [
      new AccountsRefusal("unknown_account"),
      404,
      "unknown_account",
      "refused (unknown_account)",
    ],
    [
      new AccountsRefusal("compat_stale"),
      409,
      "compat_stale",
      "refused (compat_stale)",
    ],
    [
      new AccountsRefusal("integration_busy"),
      409,
      "integration_busy",
      "refused (integration_busy)",
    ],
    [
      new AccountsRefusal("compat_rejected"),
      422,
      "compat_rejected",
      "refused (compat_rejected)",
    ],
    [
      new AccountsRefusal("compat_invalid_models"),
      422,
      "compat_invalid_models",
      "refused (compat_invalid_models)",
    ],
    [
      new AccountsRefusal("compat_credential_echo"),
      422,
      "compat_credential_echo",
      "refused (compat_credential_echo)",
    ],
    [
      new AccountsRefusal("compat_key_missing"),
      422,
      "compat_key_missing",
      "refused (compat_key_missing)",
    ],
    [
      new AccountsRefusal("compat_unreachable"),
      502,
      "compat_unreachable",
      "refused (compat_unreachable)",
    ],
    [
      new AccountsRefusal("compat_tls"),
      502,
      "compat_tls",
      "refused (compat_tls)",
    ],
    [
      new AccountsRefusal("compat_not_found"),
      502,
      "compat_not_found",
      "refused (compat_not_found)",
    ],
    [
      new AccountsRefusal("compat_failed"),
      502,
      "compat_failed",
      "refused (compat_failed)",
    ],
    [
      new AccountsRefusal("compat_timeout"),
      502,
      "compat_timeout",
      "refused (compat_timeout)",
    ],
    [
      new AccountsRefusal("vault_locked"),
      503,
      "vault_locked",
      "refused (vault_locked)",
    ],
    [
      new AccountsRefusal("vault_unavailable"),
      503,
      "vault_unavailable",
      "refused (vault_unavailable)",
    ],
    [
      new Error(`endpoint said ${KEY} at ${BASE_URL} for ${NAME}`),
      503,
      "unavailable",
      "failed",
    ],
  ];
  for (const [err, status, code, outcome] of cases) {
    fake.discovers(() => Promise.reject(err));
    const from = logs.length;
    const answer = await post(port, DISCOVER, session, {
      accountId: COMPAT_ROW.id,
    });
    assert.equal(answer.status, status, code);
    assert.deepEqual(json(answer), { error: code });
    assert.deepEqual(discoverLines(from), [
      `ui accounts: compat discover ${outcome} account=${COMPAT_ROW.id} user=u1`,
    ]);
  }
  // An account id outside the profile-id shape is not logged.
  fake.discovers(() => Promise.resolve({ models: 1 }));
  const from = logs.length;
  await post(port, DISCOVER, session, { accountId: "not\nan id" });
  assert.deepEqual(discoverLines(from), [
    "ui accounts: compat discover ok user=u1",
  ]);
  for (const line of logs)
    assert.ok(!line.includes("qwen") && !line.includes(URL_MARK), line);
});

test("R-T4: past the page wait it answers vault_unavailable and aborts; a later settle adds nothing", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  let settle!: (err: Error) => void;
  fake.discovers(
    () => new Promise<never>((_resolve, reject) => (settle = reject)),
  );
  const from = logs.length;
  const answer = await post(port, DISCOVER, session, {
    accountId: COMPAT_ROW.id,
  });
  assert.equal(answer.status, 503);
  assert.deepEqual(json(answer), { error: "vault_unavailable" });
  assert.equal(fake.signals[0]!.aborted, true);
  settle(new AccountsCancelled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(discoverLines(from), [
    `ui accounts: compat discover unanswered account=${COMPAT_ROW.id} user=u1`,
  ]);
});

test("R-T4: a client that disconnects aborts the discovery; one cancelled line, nothing written", async () => {
  const fake = fakeAccounts();
  const port = await startUi(fake.accounts);
  const session = await signIn(port);
  let settle!: (err: Error) => void;
  fake.discovers(
    () => new Promise<never>((_resolve, reject) => (settle = reject)),
  );
  const from = logs.length;
  const body = JSON.stringify({ accountId: COMPAT_ROW.id });
  let answered = false;
  const req = https.request({
    host: "127.0.0.1",
    port,
    path: DISCOVER,
    method: "POST",
    headers: {
      ...MUTATION,
      cookie: session,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
    ca: tls.caCertPem,
    agent: false,
  });
  req.on("response", () => (answered = true));
  req.on("error", () => {});
  req.end(body);
  await eventually(async () => assert.equal(fake.signals.length, 1));
  req.destroy();
  await eventually(async () => assert.equal(fake.signals[0]!.aborted, true));
  settle(new AccountsCancelled());
  await new Promise((resolve) => setTimeout(resolve, WAIT_MS + 50));
  assert.equal(answered, false);
  assert.deepEqual(discoverLines(from), [
    `ui accounts: compat discover cancelled account=${COMPAT_ROW.id} user=u1`,
  ]);
});

// --- V-S2: the edge adapter over the real operations ------------------------

interface Held {
  release(): void;
}

/** A vault record per user; the next call named `what` can be held. */
function fakeVault() {
  const records = new Map<string, string>();
  const calls: string[] = [];
  let state: "open" | "locked" = "open";
  const holds: Array<{ what: string; arrived: (held: Held) => void }> = [];
  const gate = async (what: string): Promise<void> => {
    calls.push(what);
    const at = holds.findIndex((hold) => hold.what === what);
    if (at === -1) return;
    const [hold] = holds.splice(at, 1);
    await new Promise<void>((resolve) => hold!.arrived({ release: resolve }));
  };
  return {
    records,
    calls,
    lock: () => (state = "locked"),
    hold(what: string): Promise<Held> {
      return new Promise((arrived) => holds.push({ what, arrived }));
    },
    port: {
      async integrationGet(userId: string): Promise<IntegrationRecord> {
        await gate(`get ${userId}`);
        if (state === "locked") return { ok: false, locked: true };
        const text = records.get(userId);
        return text === undefined
          ? { ok: false, absent: true }
          : { ok: true, credential: text };
      },
      async integrationPut(
        userId: string,
        _integration: string,
        credential: string,
      ): Promise<IntegrationWrite> {
        await gate(`put ${userId}`);
        if (state === "locked") return { ok: false, locked: true };
        records.set(userId, credential);
        return { ok: true };
      },
      async integrationClear(userId: string): Promise<IntegrationWrite> {
        await gate(`clear ${userId}`);
        if (state === "locked") return { ok: false, locked: true };
        records.delete(userId);
        return { ok: true };
      },
    },
  };
}

/** The page over `webAccounts` over `createUserOperations`, as the edge composes it. */
async function realPage() {
  const vault = fakeVault();
  const profiles = new ProfileRegistry();
  const owners = new Map<string, string>();
  const operations = createUserOperations({
    vault: vault.port,
    profiles,
    ownerOf: (id: string) => owners.get(id),
    accountsOf: (userId: string) =>
      [...owners].filter(([, owner]) => owner === userId).map(([id]) => id),
    needsLogin: () => [],
    putAccount: ({ userId, ...profile }: UserAccountRecord) => {
      profiles.upsert(profile);
      owners.set(profile.id, userId);
    },
    removeAccount: (id: string) => {
      profiles.remove(id);
      owners.delete(id);
    },
    compat: createCompatUpstream(),
    send: () => {},
    log: (line: string) => logs.push(line),
  } as never);
  const port = await startUi(webAccounts(operations));
  const compatRows = async (session: string) =>
    (await listed(port, session)).filter(
      (row) => row.provider === "openai-compatible",
    );
  return { vault, profiles, owners, port, compatRows };
}

/** Polls on real timers until `check` passes. */
async function eventually(check: () => Promise<void>): Promise<void> {
  const until = Date.now() + 5_000;
  for (;;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("V-S2: a page create and edit run Pandeck's rules; the list shows the endpoint, never the key", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  const created = await post(page.port, SAVE, session, {
    name: ` ${NAME} `,
    baseUrl: `${BASE_URL}/`,
    apiKey: KEY,
    thinkingFormat: "qwen",
  });
  assert.equal(created.status, 200);
  const { accountId } = json(created) as { accountId: string };
  assert.deepEqual(await page.compatRows(session), [
    {
      id: accountId,
      provider: "openai-compatible",
      name: NAME,
      endpoint: {
        baseUrl: BASE_URL,
        apiKeyConfigured: true,
        thinkingFormat: "qwen",
        models: [],
        revision: 1,
      },
    },
  ]);
  assert.ok(page.vault.records.get("u1")?.includes(KEY), "the key is vaulted");
  // Clearing the key drops it from the vault and the list says so.
  const cleared = await post(page.port, SAVE, session, {
    accountId,
    clearApiKey: true,
    thinkingFormat: "none",
  });
  assert.equal(cleared.status, 200);
  const [row] = await page.compatRows(session);
  assert.equal(row?.provider, "openai-compatible");
  assert.deepEqual(row?.provider === "openai-compatible" && row.endpoint, {
    baseUrl: BASE_URL,
    apiKeyConfigured: false,
    thinkingFormat: "none",
    models: [],
    revision: 2,
  });
  assert.equal(page.vault.records.has("u1"), false);
  // Removal through the existing route.
  const removed = await post(page.port, "/api/accounts/remove", session, {
    accountId,
  });
  assert.equal(removed.status, 204);
  assert.deepEqual(await page.compatRows(session), []);
});

test("V-S2 (a-c): the operation's and decodeCompatSave's refusals reach the page as fixed codes", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  const refused = async (body: unknown, status: number, code: string) => {
    const answer = await post(page.port, SAVE, session, body);
    assert.equal(answer.status, status, JSON.stringify(body));
    assert.deepEqual(json(answer), { error: code });
  };
  await refused(
    { name: NAME, baseUrl: `${BASE_URL}?q=1` },
    400,
    "compat_invalid_url",
  );
  await refused(
    { name: NAME, baseUrl: "ftp://x.test/v1" },
    400,
    "compat_invalid_url",
  );
  await refused(
    { name: NAME, baseUrl: BASE_URL, apiKey: "has space" },
    400,
    "compat_invalid_key",
  );
  // `decodeCompatSave`'s rules, which the page decoder does not judge.
  await refused({ name: "n".repeat(201) }, 400, "bad_request");
  await refused({ name: "   " }, 400, "bad_request");
  await refused({ baseUrl: BASE_URL }, 400, "bad_request");
  await refused({ name: NAME, thinkingFormat: "bogus" }, 400, "bad_request");
  await refused(
    { accountId: "bad id!", baseUrl: BASE_URL },
    400,
    "bad_request",
  );
  const created = await post(page.port, SAVE, session, { name: NAME });
  const { accountId } = json(created) as { accountId: string };
  await refused({ accountId, name: "Renamed" }, 400, "bad_request");
  assert.equal(page.vault.records.size, 0);
  assert.deepEqual(
    (await page.compatRows(session)).map((row) => row.name),
    [NAME],
  );
});

test("V-S2 (d): the 17th create is limit_reached", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  for (let i = 0; i < 16; i++)
    assert.equal(
      (await post(page.port, SAVE, session, { name: `${NAME} ${i}` })).status,
      200,
    );
  const answer = await post(page.port, SAVE, session, { name: NAME });
  assert.equal(answer.status, 409);
  assert.deepEqual(json(answer), { error: "limit_reached" });
  assert.equal((await page.compatRows(session)).length, 16);
});

test("V-S2 (e): with the vault locked a keyed save is vault_locked; a keyless create still lands", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  page.vault.lock();
  const keyed = await post(page.port, SAVE, session, {
    name: NAME,
    baseUrl: BASE_URL,
    apiKey: KEY,
  });
  assert.equal(keyed.status, 503);
  assert.deepEqual(json(keyed), { error: "vault_locked" });
  assert.deepEqual(await page.compatRows(session), []);
  const keyless = await post(page.port, SAVE, session, {
    name: NAME,
    baseUrl: BASE_URL,
  });
  assert.equal(keyless.status, 200);
  assert.equal((await page.compatRows(session)).length, 1);
});

test("V-S2 (f): another user's account is unknown_account, to edit and to remove", async () => {
  const page = await realPage();
  const first = await signIn(page.port, "subject-1");
  const created = await post(page.port, SAVE, first, {
    name: NAME,
    baseUrl: BASE_URL,
    apiKey: KEY,
  });
  const { accountId } = json(created) as { accountId: string };
  const second = await signIn(page.port, "subject-2");
  assert.deepEqual(await page.compatRows(second), []);
  const edit = await post(page.port, SAVE, second, {
    accountId,
    clearApiKey: true,
  });
  assert.equal(edit.status, 404);
  assert.deepEqual(json(edit), { error: "unknown_account" });
  const remove = await post(page.port, "/api/accounts/remove", second, {
    accountId,
  });
  assert.equal(remove.status, 404);
  assert.deepEqual(json(remove), { error: "unknown_account" });
  assert.equal(page.owners.get(accountId), "u1");
  assert.ok(page.vault.records.get("u1")?.includes(KEY));
});

test("V-S2 (g): an edit whose account changed while its key was written is compat_stale", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  const created = await post(page.port, SAVE, session, {
    name: NAME,
    baseUrl: BASE_URL,
  });
  const { accountId } = json(created) as { accountId: string };
  const held = page.vault.hold("put u1");
  const edit = post(page.port, SAVE, session, { accountId, apiKey: KEY });
  const write = await held;
  // Another writer publishes a revision meanwhile.
  const profile = page.profiles.get(accountId) as EndpointProfile;
  page.profiles.upsert({
    ...profile,
    endpoint: {
      ...profile.endpoint!,
      revision: profile.endpoint!.revision + 1,
    },
  });
  write.release();
  const answer = await edit;
  assert.equal(answer.status, 409);
  assert.deepEqual(json(answer), { error: "compat_stale" });
});

test("V-S2 (h): a save held past the page's wait answers vault_unavailable, then lands exactly once", async () => {
  const page = await realPage();
  const session = await signIn(page.port);
  const held = page.vault.hold("put u1");
  const save = post(page.port, SAVE, session, {
    name: NAME,
    baseUrl: BASE_URL,
    apiKey: KEY,
  });
  const write = await held;
  const answer = await save;
  assert.equal(answer.status, 503);
  assert.deepEqual(json(answer), { error: "vault_unavailable" });
  // Not landed yet: the early list shows nothing, which is no failure.
  assert.deepEqual(await page.compatRows(session), []);
  write.release();
  await eventually(async () => {
    assert.equal((await page.compatRows(session)).length, 1);
  });
  const rows = await page.compatRows(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, NAME);
  assert.equal(
    rows[0]!.provider === "openai-compatible" &&
      rows[0]!.endpoint.apiKeyConfigured,
    true,
  );
  assert.deepEqual(
    page.vault.calls.filter((call) => call === "put u1"),
    ["put u1"],
  );
  assert.ok(
    logs.includes("ui accounts: compat create unanswered user=u1"),
    "the unanswered save is logged",
  );
});

// --- R-T5: discovery end to end over the real operations -------------------

test("R-T5: an endpoint echoing the key is refused end to end; a clean one is saved", async () => {
  const M = credentialMatcher(credentialForms(KEY));
  let ids = ["qwen"];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
  const page = await realPage();
  const session = await signIn(page.port);
  const from = logs.length;
  const firstAnswer = answers.length;
  const created = await post(page.port, SAVE, session, {
    name: NAME,
    baseUrl: base,
    apiKey: KEY,
  });
  const { accountId } = json(created) as { accountId: string };
  const [before] = await page.compatRows(session);
  ids = [`m-${KEY}`];
  const echoed = await post(page.port, DISCOVER, session, { accountId });
  assert.equal(echoed.status, 422);
  assert.deepEqual(json(echoed), { error: "compat_credential_echo" });
  assert.deepEqual(await page.compatRows(session), [before]);
  ids = ["qwen", "llama"];
  const clean = await post(page.port, DISCOVER, session, { accountId });
  assert.equal(clean.status, 200);
  assert.deepEqual(json(clean), { models: 2 });
  const [after] = await page.compatRows(session);
  assert.ok(after?.provider === "openai-compatible");
  assert.deepEqual(
    after.endpoint.models.map((model) => model.id),
    ["qwen", "llama"],
  );
  assert.ok(
    before?.provider === "openai-compatible" &&
      after.endpoint.revision === before.endpoint.revision + 1,
  );
  for (const answer of answers.slice(firstAnswer))
    assert.equal(M.holds(answer.body), false);
  for (const line of logs.slice(from)) assert.equal(M.holds(line), false, line);
  assert.deepEqual(discoverLines(from), [
    `ui accounts: compat discover refused (compat_credential_echo) account=${accountId} user=u1`,
    `ui accounts: compat discover ok account=${accountId} user=u1`,
  ]);
});
