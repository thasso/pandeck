/**
 * The gateway page's Forgejo token routes (Task-1607 plan v03, AC1) over a
 * fake `GatewayWebIntegrations`: without a configured instance every route
 * answers 404 before the seam is called; with one, status, set, check and
 * clear call it for the session's user only. A mutation needs `Origin` and
 * `x-gateway-ui`; a set takes exactly `{token}`; refusals map to fixed
 * codes; answers are rebuilt from fixed fields; log lines name the
 * operation, user and outcome only. The token never reaches an answer or a
 * log line. Every value is fake.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import type { GatewayUiForgejo } from "@assistant/shared/gatewayUi";
import { edgeTlsFor } from "../gateway/x509.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  EMAIL,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import type { GatewayWebAccounts } from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import {
  IntegrationsRefusal,
  type GatewayWebIntegrations,
  type IntegrationsRefusalCode,
} from "./integrations.ts";
import { startGatewayWeb } from "./server.ts";

const TOKEN = "fake-forgejo-route-token-T1607-SENTINEL";
const INSTANCE = "https://git.example.test";
const STATUS_PATH = "/api/integrations/forgejo";
const SET_PATH = "/api/integrations/forgejo/set";
const CHECK_PATH = "/api/integrations/forgejo/check";
const CLEAR_PATH = "/api/integrations/forgejo/clear";
const ADDED_AT = 1_900_000_000_000;
const STORED: GatewayUiForgejo = {
  baseUrl: INSTANCE,
  configured: true,
  login: "fake-forgejo-user",
  addedAt: ADDED_AT,
};

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: edgeTls.caCertPem, keepAlive: true });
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
        servername: "localhost",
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
  session: string,
  body: unknown = {},
  headers: Record<string, string> = MUTATION,
): Promise<Answer> {
  return request(port, path, {
    method: "POST",
    headers: {
      ...headers,
      cookie: session,
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface Call {
  op: string;
  userId: string;
  detail?: unknown;
}

/** A fake seam: every call recorded, answered or refused as told. */
function fakeIntegrations() {
  const calls: Call[] = [];
  let refusal: IntegrationsRefusalCode | Error | undefined;
  let status: GatewayUiForgejo = { baseUrl: INSTANCE, configured: false };
  const fail = () => {
    if (refusal instanceof Error) throw refusal;
    if (refusal) throw new IntegrationsRefusal(refusal);
  };
  const unused = () => Promise.reject(new Error("unused"));
  const integrations: GatewayWebIntegrations = {
    status: () => Promise.resolve({ connected: false, connectWith: "token" }),
    set: unused,
    clear: unused,
    connect: unused,
    slackStatus: unused,
    connectSlack: unused,
    setSlackToken: unused,
    clearSlack: unused,
    githubStatus: unused,
    connectGithub: unused,
    clearGithub: unused,
    checkGithub: unused,
    githubPatStatus: unused,
    setGithubPat: unused,
    clearGithubPat: unused,
    googleStatus: unused,
    connectGoogle: unused,
    clearGoogle: unused,
    apiKeyStatus: unused,
    setApiKey: unused,
    clearApiKey: unused,
    forgejoStatus: async (userId, options) => {
      calls.push({ op: "forgejoStatus", userId, detail: options });
      fail();
      return status;
    },
    setForgejo: async (userId, token) => {
      calls.push({ op: "setForgejo", userId, detail: token });
      fail();
      return STORED;
    },
    clearForgejo: async (userId) => {
      calls.push({ op: "clearForgejo", userId });
      fail();
    },
  };
  return {
    integrations,
    calls,
    refuse: (code: IntegrationsRefusalCode | Error | undefined) =>
      (refusal = code),
    answer: (next: GatewayUiForgejo) => (status = next),
  };
}

const NO_ACCOUNTS: GatewayWebAccounts = {
  list: () => [],
  remove: () => {},
  start: () => ({ loginId: "l", accountId: "a" }),
  input: () => {},
  cancel: () => {},
  read: () => ({ kind: "claude", state: "running", output: "", cursor: 0 }),
  saveCompat: () => Promise.reject(new Error("unused")),
  testCompat: () => Promise.reject(new Error("unused")),
  endActor: () => {},
};

async function startUi(options: { instance: boolean }) {
  const fake = fakeIntegrations();
  const web = await startGatewayWeb({
    config: {
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      certPem: edgeTls.serverCertPem,
      keyPem: edgeTls.serverKeyPem,
      distDir,
      oidc: {
        issuer: issuer.url,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_PW,
      },
      allow: { emailDomains: ["example.org"], emails: [], claims: {} },
      ...(options.instance ? { forgejo: { baseUrl: INSTANCE } } : {}),
    },
    users: {
      signIn: ({ subject }) => ({
        userId: subject === "subject-2" ? "u2" : "u1",
        outcome: "existing",
      }),
      user: (id) => ({ id, label: EMAIL, email: EMAIL }),
    },
    accounts: NO_ACCOUNTS,
    integrations: fake.integrations,
    clients: {} as GatewayWebClients,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    log: (line) => logs.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
  });
  open.push(web);
  return { port: web.port, fake };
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
  // The token reached no answer and no log line in this whole file.
  assert.ok(answers.length > 0 && logs.length > 0);
  for (const answer of answers)
    assert.ok(
      !answer.body.includes(TOKEN) &&
        !JSON.stringify(answer.headers).includes(TOKEN),
      "an answer held the token",
    );
  for (const line of logs)
    assert.ok(!line.includes(TOKEN), `a log line held the token: ${line}`);
});

test("no instance configured: every route answers 404 and the seam is never called", async () => {
  const { port, fake } = await startUi({ instance: false });
  const session = await signIn(port);
  assert.equal(
    (await request(port, STATUS_PATH, { headers: { cookie: session } })).status,
    404,
  );
  for (const path of [SET_PATH, CHECK_PATH, CLEAR_PATH, STATUS_PATH])
    assert.equal(
      (await post(port, path, session, { token: TOKEN })).status,
      404,
      path,
    );
  assert.deepEqual(fake.calls, []);
});

test("status, set, check and clear for the session's user", async () => {
  const { port, fake } = await startUi({ instance: true });
  const session = await signIn(port);
  const other = await signIn(port, "subject-2");

  const absent = await request(port, STATUS_PATH, {
    headers: { cookie: session },
  });
  assert.equal(absent.status, 200);
  assert.deepEqual(JSON.parse(absent.body), {
    baseUrl: INSTANCE,
    configured: false,
  });

  const set = await post(port, SET_PATH, session, { token: TOKEN });
  assert.equal(set.status, 200);
  assert.deepEqual(JSON.parse(set.body), STORED);

  fake.answer({ ...STORED, problem: "rejected" });
  const check = await post(port, CHECK_PATH, other);
  assert.equal(check.status, 200);
  assert.deepEqual(JSON.parse(check.body), { ...STORED, problem: "rejected" });

  const clear = await post(port, CLEAR_PATH, session);
  assert.equal(clear.status, 204);

  assert.deepEqual(fake.calls, [
    { op: "forgejoStatus", userId: "u1", detail: { check: false } },
    { op: "setForgejo", userId: "u1", detail: TOKEN },
    { op: "forgejoStatus", userId: "u2", detail: { check: true } },
    { op: "clearForgejo", userId: "u1" },
  ]);
});

test("a mutation needs the page's Origin and header; signed out is refused; nothing is called", async () => {
  const { port, fake } = await startUi({ instance: true });
  const session = await signIn(port);
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.example", "x-gateway-ui": "1" },
  ])
    for (const path of [SET_PATH, CHECK_PATH, CLEAR_PATH]) {
      const answer = await post(port, path, session, { token: TOKEN }, headers);
      assert.equal(answer.status, 403, `${path} ${JSON.stringify(headers)}`);
    }
  const signedOut = await request(port, SET_PATH, {
    method: "POST",
    headers: { ...MUTATION, "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(signedOut.status, 401);
  assert.equal((await request(port, STATUS_PATH)).status, 401);
  assert.equal(
    (await request(port, SET_PATH, { headers: { cookie: session } })).status,
    404,
  );
  assert.deepEqual(fake.calls, []);
});

test("a set takes exactly {token}: anything else is bad_request with no call", async () => {
  const { port, fake } = await startUi({ instance: true });
  const session = await signIn(port);
  for (const body of [
    "not json",
    "[]",
    {},
    { token: 42 },
    { token: "" },
    { token: "x".repeat(301) },
    { token: TOKEN, userId: "u2" },
    { token: TOKEN, baseUrl: "https://other.example" },
  ]) {
    const answer = await post(port, SET_PATH, session, body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(JSON.parse(answer.body), { error: "bad_request" });
  }
  assert.deepEqual(fake.calls, []);
});

test("refusals map to fixed codes; log lines hold the operation, user and outcome only", async () => {
  const { port, fake } = await startUi({ instance: true });
  const session = await signIn(port);
  const cases: [IntegrationsRefusalCode, number][] = [
    ["integration_invalid", 400],
    ["integration_rejected", 422],
    ["integration_unreachable", 502],
    ["integration_busy", 409],
    ["vault_locked", 503],
    ["vault_unavailable", 503],
    ["integration_not_configured", 503],
  ];
  for (const [code, status] of cases) {
    fake.refuse(code);
    logs.length = 0;
    const answer = await post(port, SET_PATH, session, { token: TOKEN });
    assert.equal(answer.status, status, code);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
    assert.deepEqual(logs, [
      `ui integration forgejo: set refused (${code}) user=u1`,
    ]);
  }
  fake.refuse(new Error(`upstream said ${TOKEN}`));
  logs.length = 0;
  const failed = await post(port, CHECK_PATH, session);
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { error: "unavailable" });
  assert.deepEqual(logs, ["ui integration forgejo: check failed user=u1"]);

  fake.refuse(undefined);
  logs.length = 0;
  await post(port, SET_PATH, session, { token: TOKEN });
  await post(port, CHECK_PATH, session);
  await post(port, CLEAR_PATH, session);
  assert.deepEqual(logs, [
    "ui integration forgejo: set ok user=u1",
    "ui integration forgejo: check ok user=u1",
    "ui integration forgejo: clear ok user=u1",
  ]);
});

test("an answer is rebuilt from fixed fields: an unsafe login and any extra member are dropped", async () => {
  const { port, fake } = await startUi({ instance: true });
  const session = await signIn(port);
  fake.answer({
    ...STORED,
    login: "has space<script>",
    problem: "reconnect",
    token: TOKEN,
  } as GatewayUiForgejo);
  const answer = await request(port, STATUS_PATH, {
    headers: { cookie: session },
  });
  assert.deepEqual(JSON.parse(answer.body), {
    baseUrl: INSTANCE,
    configured: true,
    addedAt: ADDED_AT,
    problem: "reconnect",
  });
});
