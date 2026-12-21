/**
 * The gateway page's GitHub personal access token routes (Task-1566, plan
 * v03 §2, V2) over a fake `GatewayWebIntegrations`: with the switch off every
 * route answers 404 before the seam is called; on, with or without "Connect
 * GitHub", the status, set, check and clear call it for the session's user
 * only. A mutation needs `Origin` and `x-gateway-ui`; a set takes exactly
 * `{token}`; refusals map to fixed codes; answers are rebuilt from fixed
 * fields; log lines name the operation, user and outcome only. The token
 * never reaches an answer or a log line. Every value is fake; the token is
 * built at run time from parts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import type { GatewayUiGithubPat } from "@assistant/shared/gatewayUi";
import { edgeTlsFor } from "../gateway/x509.ts";
import { FAKE_GITHUB_CLIENT } from "../test/githubFake.ts";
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

const PAT = ["gh", "p_"].join("") + "FAKEROUTET1566SENTINEL".padEnd(40, "0");
const STATUS_PATH = "/api/integrations/github-pat";
const SET_PATH = "/api/integrations/github-pat/set";
const CHECK_PATH = "/api/integrations/github-pat/check";
const CLEAR_PATH = "/api/integrations/github-pat/clear";
const ADDED_AT = 1_900_000_000_000;
const STORED: GatewayUiGithubPat = {
  configured: true,
  login: "acme-dev",
  tokenKind: "classic",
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
  let status: GatewayUiGithubPat = { configured: false };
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
    githubStatus: async (userId) => {
      calls.push({ op: "githubStatus", userId });
      return { connected: true, login: "acme-dev", patProblem: "other_user" };
    },
    connectGithub: unused,
    clearGithub: unused,
    checkGithub: unused,
    githubPatStatus: async (userId, options) => {
      calls.push({ op: "githubPatStatus", userId, detail: options });
      fail();
      return status;
    },
    setGithubPat: async (userId, token) => {
      calls.push({ op: "setGithubPat", userId, detail: token });
      fail();
      return STORED;
    },
    clearGithubPat: async (userId) => {
      calls.push({ op: "clearGithubPat", userId });
      fail();
    },
    googleStatus: unused,
    connectGoogle: unused,
    clearGoogle: unused,
    forgejoStatus: unused,
    setForgejo: unused,
    clearForgejo: unused,
    apiKeyStatus: unused,
    setApiKey: unused,
    clearApiKey: unused,
  };
  return {
    integrations,
    calls,
    refuse: (code: IntegrationsRefusalCode | Error | undefined) =>
      (refusal = code),
    answer: (next: GatewayUiGithubPat) => (status = next),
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

async function startUi(options: { pats: boolean; app: boolean }) {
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
      ...(options.app
        ? { github: { clientId: FAKE_GITHUB_CLIENT.clientId } }
        : {}),
      ...(options.pats ? { githubPersonalTokens: true } : {}),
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
      !answer.body.includes(PAT) &&
        !JSON.stringify(answer.headers).includes(PAT),
      "an answer held the token",
    );
  for (const line of logs)
    assert.ok(!line.includes(PAT), `a log line held the token: ${line}`);
});

test("the switch off: every route answers 404 and the seam is never called", async () => {
  for (const app of [true, false]) {
    const { port, fake } = await startUi({ pats: false, app });
    const session = await signIn(port);
    const get = await request(port, STATUS_PATH, {
      headers: { cookie: session },
    });
    assert.equal(get.status, 404);
    for (const path of [
      SET_PATH,
      CHECK_PATH,
      CLEAR_PATH,
      STATUS_PATH,
      `${STATUS_PATH}/other`,
    ])
      assert.equal(
        (await post(port, path, session, { token: PAT })).status,
        404,
        path,
      );
    // F003: after the session check, before the body is parsed: a body that
    // is no JSON still answers 404, never 400; signed out it is 401.
    const unparsed = await request(port, SET_PATH, {
      method: "POST",
      headers: {
        ...MUTATION,
        cookie: session,
        "content-type": "application/json",
      },
      body: "{not json",
    });
    assert.equal(unparsed.status, 404);
    const signedOut = await request(port, SET_PATH, {
      method: "POST",
      headers: { ...MUTATION, "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(signedOut.status, 401);
    assert.deepEqual(
      fake.calls.filter((call) => call.op !== "githubStatus"),
      [],
    );
  }
});

test("the switch on, also without Connect GitHub: status, set, check and clear for the session's user", async () => {
  for (const app of [false, true]) {
    const { port, fake } = await startUi({ pats: true, app });
    const session = await signIn(port);
    const other = await signIn(port, "subject-2");

    const absent = await request(port, STATUS_PATH, {
      headers: { cookie: session },
    });
    assert.equal(absent.status, 200);
    assert.deepEqual(JSON.parse(absent.body), { configured: false });

    const set = await post(port, SET_PATH, session, { token: PAT });
    assert.equal(set.status, 200);
    assert.deepEqual(JSON.parse(set.body), STORED);

    fake.answer({ ...STORED, problem: "rejected" });
    const check = await post(port, CHECK_PATH, other);
    assert.equal(check.status, 200);
    assert.deepEqual(JSON.parse(check.body), {
      ...STORED,
      problem: "rejected",
    });

    const clear = await post(port, CLEAR_PATH, session);
    assert.equal(clear.status, 204);

    assert.deepEqual(
      fake.calls.filter((call) => call.op !== "githubStatus"),
      [
        { op: "githubPatStatus", userId: "u1", detail: { check: false } },
        { op: "setGithubPat", userId: "u1", detail: PAT },
        { op: "githubPatStatus", userId: "u2", detail: { check: true } },
        { op: "clearGithubPat", userId: "u1" },
      ],
    );
    // The connection's status carries a token of another account only with
    // Connect GitHub; without it, it is not offered and asks nobody.
    const github = JSON.parse(
      (
        await request(port, "/api/integrations/github", {
          headers: { cookie: session },
        })
      ).body,
    ) as Record<string, unknown>;
    assert.deepEqual(
      github,
      app
        ? {
            offered: true,
            connected: true,
            login: "acme-dev",
            patProblem: "other_user",
          }
        : { offered: false, connected: false },
    );
  }
});

test("a mutation needs the page's Origin and header; signed out is refused; nothing is called", async () => {
  const { port, fake } = await startUi({ pats: true, app: true });
  const session = await signIn(port);
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.example", "x-gateway-ui": "1" },
  ])
    for (const path of [SET_PATH, CHECK_PATH, CLEAR_PATH]) {
      const answer = await post(port, path, session, { token: PAT }, headers);
      assert.equal(answer.status, 403, `${path} ${JSON.stringify(headers)}`);
    }
  const signedOut = await request(port, SET_PATH, {
    method: "POST",
    headers: { ...MUTATION, "content-type": "application/json" },
    body: JSON.stringify({ token: PAT }),
  });
  assert.equal(signedOut.status, 401);
  assert.equal((await request(port, STATUS_PATH)).status, 401);
  // A GET of a mutation path is no mutation.
  assert.equal(
    (await request(port, SET_PATH, { headers: { cookie: session } })).status,
    404,
  );
  assert.deepEqual(fake.calls, []);
});

test("a set takes exactly {token}: anything else is bad_request with no call", async () => {
  const { port, fake } = await startUi({ pats: true, app: true });
  const session = await signIn(port);
  for (const body of [
    "not json",
    "[]",
    {},
    { token: 42 },
    { token: "" },
    { token: "x".repeat(301) },
    { token: PAT, userId: "u2" },
    { token: PAT, login: "acme-other" },
  ]) {
    const answer = await post(port, SET_PATH, session, body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(JSON.parse(answer.body), { error: "bad_request" });
  }
  // A body above the page's bound is cut before it is read.
  assert.equal(
    (await post(port, SET_PATH, session, { token: "x".repeat(2_000) })).status,
    413,
  );
  assert.deepEqual(fake.calls, []);
});

test("refusals map to fixed codes and statuses; log lines hold the operation, user and outcome only", async () => {
  const { port, fake } = await startUi({ pats: true, app: true });
  const session = await signIn(port);
  const cases: [IntegrationsRefusalCode, number][] = [
    ["integration_invalid", 400],
    ["integration_rejected", 422],
    ["integration_unreachable", 502],
    ["github_pat_other_user", 409],
    ["github_identity_unproven", 409],
    ["integration_busy", 409],
    ["vault_locked", 503],
    ["vault_unavailable", 503],
    ["vault_unsealed", 503],
    ["integration_not_configured", 503],
  ];
  for (const [code, status] of cases) {
    fake.refuse(code);
    logs.length = 0;
    const answer = await post(port, SET_PATH, session, { token: PAT });
    assert.equal(answer.status, status, code);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
    assert.deepEqual(logs, [
      `ui integration github-pat: set refused (${code}) user=u1`,
    ]);
  }
  fake.refuse(new Error(`upstream said ${PAT}`));
  logs.length = 0;
  const failed = await post(port, CHECK_PATH, session);
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { error: "unavailable" });
  assert.deepEqual(logs, ["ui integration github-pat: check failed user=u1"]);

  fake.refuse(undefined);
  logs.length = 0;
  await post(port, SET_PATH, session, { token: PAT });
  await post(port, CHECK_PATH, session);
  await post(port, CLEAR_PATH, session);
  assert.deepEqual(logs, [
    "ui integration github-pat: set ok user=u1",
    "ui integration github-pat: check ok user=u1",
    "ui integration github-pat: clear ok user=u1",
  ]);
});

test("an answer is rebuilt from fixed fields: an unsafe login and any extra member are dropped", async () => {
  const { port, fake } = await startUi({ pats: true, app: true });
  const session = await signIn(port);
  fake.answer({
    ...STORED,
    login: "has space<script>",
    problem: "other_user",
    token: PAT,
  } as GatewayUiGithubPat);
  const answer = await request(port, STATUS_PATH, {
    headers: { cookie: session },
  });
  assert.deepEqual(JSON.parse(answer.body), {
    configured: true,
    tokenKind: "classic",
    addedAt: ADDED_AT,
    problem: "other_user",
  });
  fake.answer({ configured: false, login: "acme-dev" } as GatewayUiGithubPat);
  assert.deepEqual(
    JSON.parse(
      (await request(port, STATUS_PATH, { headers: { cookie: session } })).body,
    ),
    { configured: false },
  );
});
