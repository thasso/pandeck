/**
 * The gateway page's Context7 and Brave Search API key routes (Task-1609
 * AC1, AC2) and Tempo API token routes (Task-1608 AC1) over a fake `GatewayWebIntegrations`: with a service's switch
 * off every route of that service answers 404 after the session check and
 * before the seam is called; with it on, status, set, check and clear call
 * the seam for the session's user and that service only. A mutation needs
 * `Origin` and `x-gateway-ui`; a set takes exactly `{key}`; refusals map to
 * fixed codes; answers are rebuilt from fixed fields; log lines name the
 * service, operation, user and outcome only. The key never reaches an
 * answer or a log line. Every value is fake.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import type { GatewayUiApiKey } from "@assistant/shared/gatewayUi";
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

const KEY = "fake-api-key-route-T1609-SENTINEL";
const ADDED_AT = 1_900_000_000_000;
const STORED: GatewayUiApiKey = { configured: true, addedAt: ADDED_AT };
const paths = (service: "context7" | "brave" | "tempo") => {
  const base = `/api/integrations/${service}`;
  return {
    status: base,
    set: `${base}/set`,
    check: `${base}/check`,
    clear: `${base}/clear`,
  };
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
  service: string;
  userId: string;
  detail?: unknown;
}

/** A fake seam: every call recorded, answered or refused as told. */
function fakeIntegrations() {
  const calls: Call[] = [];
  let refusal: IntegrationsRefusalCode | Error | undefined;
  let status: GatewayUiApiKey = { configured: false };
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
    forgejoStatus: unused,
    setForgejo: unused,
    clearForgejo: unused,
    apiKeyStatus: async (service, userId, options) => {
      calls.push({ op: "apiKeyStatus", service, userId, detail: options });
      fail();
      return status;
    },
    setApiKey: async (service, userId, key) => {
      calls.push({ op: "setApiKey", service, userId, detail: key });
      fail();
      return STORED;
    },
    clearApiKey: async (service, userId) => {
      calls.push({ op: "clearApiKey", service, userId });
      fail();
    },
  };
  return {
    integrations,
    calls,
    refuse: (code: IntegrationsRefusalCode | Error | undefined) =>
      (refusal = code),
    answer: (next: GatewayUiApiKey) => (status = next),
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

async function startUi(options: {
  context7?: boolean;
  braveSearch?: boolean;
  tempo?: boolean;
}) {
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
      ...(options.context7 !== undefined ? { context7: options.context7 } : {}),
      ...(options.braveSearch !== undefined
        ? { braveSearch: options.braveSearch }
        : {}),
      ...(options.tempo !== undefined ? { tempo: options.tempo } : {}),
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
  // The key reached no answer and no log line in this whole file.
  assert.ok(answers.length > 0 && logs.length > 0);
  for (const answer of answers)
    assert.ok(
      !answer.body.includes(KEY) &&
        !JSON.stringify(answer.headers).includes(KEY),
      "an answer held the key",
    );
  for (const line of logs)
    assert.ok(!line.includes(KEY), `a log line held the key: ${line}`);
});

test("switches off (absent or false): every route answers 404 and the seam is never called", async () => {
  for (const options of [
    {},
    { context7: false, braveSearch: false, tempo: false },
  ]) {
    const { port, fake } = await startUi(options);
    const session = await signIn(port);
    for (const service of ["context7", "brave", "tempo"] as const) {
      const p = paths(service);
      assert.equal(
        (await request(port, p.status, { headers: { cookie: session } }))
          .status,
        404,
      );
      for (const path of [p.set, p.check, p.clear, p.status])
        assert.equal(
          (await post(port, path, session, { key: KEY })).status,
          404,
          path,
        );
    }
    assert.deepEqual(fake.calls, []);
  }
});

test("one switch on: only that service's routes answer", async () => {
  const { port, fake } = await startUi({ context7: false, braveSearch: true });
  const session = await signIn(port);
  assert.equal(
    (await post(port, paths("context7").set, session, { key: KEY })).status,
    404,
  );
  assert.equal(
    (await post(port, paths("brave").set, session, { key: KEY })).status,
    200,
  );
  assert.deepEqual(fake.calls, [
    { op: "setApiKey", service: "brave", userId: "u1", detail: KEY },
  ]);
});

test("the tempo switch alone: only Tempo's routes answer", async () => {
  const { port, fake } = await startUi({ tempo: true });
  const session = await signIn(port);
  for (const service of ["context7", "brave"] as const)
    assert.equal(
      (await post(port, paths(service).set, session, { key: KEY })).status,
      404,
    );
  assert.equal(
    (await post(port, paths("tempo").set, session, { key: KEY })).status,
    200,
  );
  assert.deepEqual(fake.calls, [
    { op: "setApiKey", service: "tempo", userId: "u1", detail: KEY },
  ]);
});

for (const service of ["context7", "brave", "tempo"] as const) {
  const p = paths(service);

  test(`${service}: status, set, check and clear for the session's user`, async () => {
    const { port, fake } = await startUi({
      context7: true,
      braveSearch: true,
      tempo: true,
    });
    const session = await signIn(port);
    const other = await signIn(port, "subject-2");

    const absent = await request(port, p.status, {
      headers: { cookie: session },
    });
    assert.equal(absent.status, 200);
    assert.deepEqual(JSON.parse(absent.body), { configured: false });

    const set = await post(port, p.set, session, { key: KEY });
    assert.equal(set.status, 200);
    assert.deepEqual(JSON.parse(set.body), STORED);

    fake.answer({ ...STORED, problem: "rejected" });
    const check = await post(port, p.check, other);
    assert.equal(check.status, 200);
    assert.deepEqual(JSON.parse(check.body), {
      ...STORED,
      problem: "rejected",
    });

    const clear = await post(port, p.clear, session);
    assert.equal(clear.status, 204);

    assert.deepEqual(fake.calls, [
      { op: "apiKeyStatus", service, userId: "u1", detail: { check: false } },
      { op: "setApiKey", service, userId: "u1", detail: KEY },
      { op: "apiKeyStatus", service, userId: "u2", detail: { check: true } },
      { op: "clearApiKey", service, userId: "u1" },
    ]);
  });
}

test("a mutation needs the page's Origin and header; signed out is refused; nothing is called", async () => {
  const { port, fake } = await startUi({ context7: true, braveSearch: true });
  const session = await signIn(port);
  const p = paths("context7");
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.example", "x-gateway-ui": "1" },
  ])
    for (const path of [p.set, p.check, p.clear]) {
      const answer = await post(port, path, session, { key: KEY }, headers);
      assert.equal(answer.status, 403, `${path} ${JSON.stringify(headers)}`);
    }
  const signedOut = await request(port, p.set, {
    method: "POST",
    headers: { ...MUTATION, "content-type": "application/json" },
    body: JSON.stringify({ key: KEY }),
  });
  assert.equal(signedOut.status, 401);
  assert.equal((await request(port, p.status)).status, 401);
  assert.equal(
    (await request(port, p.set, { headers: { cookie: session } })).status,
    404,
  );
  assert.deepEqual(fake.calls, []);
});

test("a set takes exactly {key}: anything else is bad_request with no call", async () => {
  const { port, fake } = await startUi({ context7: true, braveSearch: true });
  const session = await signIn(port);
  for (const body of [
    "not json",
    "[]",
    {},
    { key: 42 },
    { key: "" },
    { key: "x".repeat(601) },
    { key: KEY, userId: "u2" },
    { key: KEY, service: "brave" },
    { token: KEY },
  ]) {
    const answer = await post(port, paths("brave").set, session, body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(JSON.parse(answer.body), { error: "bad_request" });
  }
  assert.deepEqual(fake.calls, []);
});

test("refusals map to fixed codes; log lines hold the service, operation, user and outcome only", async () => {
  const { port, fake } = await startUi({ context7: true, braveSearch: true });
  const session = await signIn(port);
  const p = paths("brave");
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
    const answer = await post(port, p.set, session, { key: KEY });
    assert.equal(answer.status, status, code);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
    assert.deepEqual(logs, [
      `ui integration brave: set refused (${code}) user=u1`,
    ]);
  }
  fake.refuse(new Error(`upstream said ${KEY}`));
  logs.length = 0;
  const failed = await post(port, p.check, session);
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { error: "unavailable" });
  assert.deepEqual(logs, ["ui integration brave: check failed user=u1"]);

  fake.refuse(undefined);
  logs.length = 0;
  await post(port, p.set, session, { key: KEY });
  await post(port, p.check, session);
  await post(port, p.clear, session);
  assert.deepEqual(logs, [
    "ui integration brave: set ok user=u1",
    "ui integration brave: check ok user=u1",
    "ui integration brave: clear ok user=u1",
  ]);
});

test("an answer is rebuilt from fixed fields: any extra member is dropped", async () => {
  const { port, fake } = await startUi({ context7: true, braveSearch: true });
  const session = await signIn(port);
  fake.answer({
    ...STORED,
    problem: "reconnect",
    key: KEY,
    token: KEY,
  } as GatewayUiApiKey);
  const answer = await request(port, paths("context7").status, {
    headers: { cookie: session },
  });
  assert.deepEqual(JSON.parse(answer.body), {
    configured: true,
    addedAt: ADDED_AT,
    problem: "reconnect",
  });
});
