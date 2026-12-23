/**
 * The gateway page's pasted Slack user token (Task-1620 plan v02, AC1, AC9)
 * over a fake `GatewayWebIntegrations`: without `slack.userTokens` the paste
 * route answers 404 before the seam is called; with it, status says `paste`,
 * a paste takes exactly `{token}` (anything else `bad_request` with no call)
 * and hands the token unchanged, whatever its prefix, with the deployment's
 * workspace to the seam for the session's user only, and clear works. A
 * mutation needs `Origin` and `x-gateway-ui`; refusals map to the same fixed
 * codes as every integration set; answers are rebuilt from fixed fields;
 * log lines name the user and a fixed outcome only. The token never reaches
 * an answer or a log line. Every value is fake.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import type { GatewayUiSlack } from "@assistant/shared/gatewayUi";
import { edgeTlsFor } from "../gateway/x509.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  EMAIL,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import { FAKE_SLACK_CLIENT } from "../test/slackFake.ts";
import type { GatewayWebAccounts } from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import {
  IntegrationsRefusal,
  type GatewayWebIntegrations,
  type IntegrationsRefusalCode,
} from "./integrations.ts";
import { startGatewayWeb } from "./server.ts";

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const TOKEN = "xoxp-t1620-route-0001";
const TEAM_ID = "TFAKE0001";
const STATUS_PATH = "/api/integrations/slack";
const TOKEN_PATH = "/api/integrations/slack/token";
const CLEAR_PATH = "/api/integrations/slack/clear";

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
  let status: Omit<GatewayUiSlack, "offered"> = { connected: false };
  let stored: Omit<GatewayUiSlack, "offered"> = {
    connected: true,
    teamName: "Fake Workspace",
  };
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
    slackStatus: async (userId) => {
      calls.push({ op: "slackStatus", userId });
      fail();
      return status;
    },
    connectSlack: unused,
    setSlackToken: async (userId, request) => {
      calls.push({ op: "setSlackToken", userId, detail: request });
      fail();
      return stored;
    },
    clearSlack: async (userId) => {
      calls.push({ op: "clearSlack", userId });
      fail();
    },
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
    apiKeyStatus: unused,
    setApiKey: unused,
    clearApiKey: unused,
  };
  return {
    integrations,
    calls,
    refuse: (code: IntegrationsRefusalCode | Error | undefined) =>
      (refusal = code),
    status: (next: Omit<GatewayUiSlack, "offered">) => (status = next),
    stored: (next: Omit<GatewayUiSlack, "offered">) => (stored = next),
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

type Mode = "none" | "signIn" | "paste" | "pasteAnyTeam";

async function startUi(mode: Mode) {
  const fake = fakeIntegrations();
  const slack =
    mode === "signIn"
      ? { clientId: FAKE_SLACK_CLIENT.clientId, userScopes: ["search:read"] }
      : mode === "paste"
        ? { teamId: TEAM_ID, userScopes: [], userTokens: true as const }
        : mode === "pasteAnyTeam"
          ? { userScopes: [], userTokens: true as const }
          : undefined;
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
      ...(slack ? { slack } : {}),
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

const pastes = (calls: Call[]) =>
  calls.filter((call) => call.op === "setSlackToken");

test("switch off: the paste route answers 404 before the body or the seam, with or without Slack OAuth", async () => {
  for (const mode of ["none", "signIn"] as const) {
    const { port, fake } = await startUi(mode);
    const session = await signIn(port);
    for (const body of [{ token: TOKEN }, "not json", {}])
      assert.equal(
        (await post(port, TOKEN_PATH, session, body)).status,
        404,
        mode,
      );
    assert.deepEqual(fake.calls, [], mode);
    const status = await request(port, STATUS_PATH, {
      headers: { cookie: session },
    });
    assert.equal(JSON.parse(status.body).paste, undefined, mode);
  }
});

test("paste mode: status says paste; a paste and a clear run for the session's user with the deployment's workspace", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  const other = await signIn(port, "subject-2");

  const absent = await request(port, STATUS_PATH, {
    headers: { cookie: session },
  });
  assert.equal(absent.status, 200);
  assert.deepEqual(JSON.parse(absent.body), {
    offered: true,
    paste: true,
    connected: false,
  });

  logs.length = 0;
  const set = await post(port, TOKEN_PATH, other, { token: TOKEN });
  assert.equal(set.status, 200);
  assert.deepEqual(JSON.parse(set.body), {
    offered: true,
    paste: true,
    connected: true,
    teamName: "Fake Workspace",
  });
  assert.deepEqual(logs, ["ui integration slack: token set ok user=u2"]);

  const clear = await post(port, CLEAR_PATH, session);
  assert.equal(clear.status, 204);
  // No Slack sign-in exists in paste mode: neither its start nor its callback.
  assert.equal(
    (await post(port, "/api/integrations/slack/connect", session)).status,
    404,
  );
  assert.equal(
    (
      await request(port, "/auth/slack/callback?code=fake-code&state=fake", {
        headers: { cookie: session },
      })
    ).status,
    404,
  );

  assert.deepEqual(fake.calls, [
    { op: "slackStatus", userId: "u1" },
    {
      op: "setSlackToken",
      userId: "u2",
      detail: { token: TOKEN, team: TEAM_ID },
    },
    { op: "clearSlack", userId: "u1" },
  ]);
});

test("without slack.teamId a paste names no workspace", async () => {
  const { port, fake } = await startUi("pasteAnyTeam");
  const session = await signIn(port);
  assert.equal(
    (await post(port, TOKEN_PATH, session, { token: TOKEN })).status,
    200,
  );
  assert.deepEqual(pastes(fake.calls), [
    { op: "setSlackToken", userId: "u1", detail: { token: TOKEN } },
  ]);
});

test("a paste takes exactly {token}: anything else is bad_request with no call (F1)", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  for (const body of [
    "not json",
    "[]",
    "null",
    {},
    { other: TOKEN },
    { token: 42 },
    { token: null },
    { token: "" },
    { token: `xoxp-${"a".repeat(296)}` },
    { token: TOKEN, team: "TOTHER0001" },
    { token: TOKEN, userId: "u2" },
  ]) {
    const answer = await post(port, TOKEN_PATH, session, body);
    assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 60));
    assert.deepEqual(JSON.parse(answer.body), { error: "bad_request" });
  }
  assert.deepEqual(fake.calls, []);
});

test("a well-formed paste reaches the seam unchanged, whatever its prefix: the edge judges its shape", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  const tokens = [
    "xoxb-fake-t1620-bot-0001",
    "xoxe.xoxp-t1620-rot",
    "not-a-slack-token",
    `xoxp-${"a".repeat(295)}`,
  ];
  for (const token of tokens) await post(port, TOKEN_PATH, session, { token });
  assert.deepEqual(
    pastes(fake.calls).map((call) => (call.detail as { token: string }).token),
    tokens,
  );
});

test("a mutation needs the page's Origin and header; signed out is refused; nothing is called", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  for (const headers of [
    {},
    { origin: PUBLIC_ORIGIN },
    { "x-gateway-ui": "1" },
    { origin: "https://evil.example", "x-gateway-ui": "1" },
  ])
    for (const path of [TOKEN_PATH, CLEAR_PATH]) {
      const answer = await post(port, path, session, { token: TOKEN }, headers);
      assert.equal(answer.status, 403, `${path} ${JSON.stringify(headers)}`);
    }
  const signedOut = await request(port, TOKEN_PATH, {
    method: "POST",
    headers: { ...MUTATION, "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(signedOut.status, 401);
  assert.equal(
    (await request(port, TOKEN_PATH, { headers: { cookie: session } })).status,
    404,
  );
  assert.deepEqual(fake.calls, []);
});

test("refusals map to the fixed codes every integration set uses; log lines hold the user and outcome only", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  const cases: [IntegrationsRefusalCode, number][] = [
    ["integration_invalid", 400],
    ["integration_rejected", 422],
    ["integration_team_mismatch", 422],
    ["integration_unreachable", 502],
    ["integration_busy", 409],
    ["vault_locked", 503],
    ["vault_unavailable", 503],
    ["vault_unsealed", 503],
    ["integration_not_configured", 503],
  ];
  for (const [code, status] of cases) {
    fake.refuse(code);
    logs.length = 0;
    const answer = await post(port, TOKEN_PATH, session, { token: TOKEN });
    assert.equal(answer.status, status, code);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
    assert.deepEqual(logs, [
      `ui integration slack: token set refused (${code}) user=u1`,
    ]);
  }
  fake.refuse(new Error(`upstream said ${TOKEN}`));
  logs.length = 0;
  const failed = await post(port, TOKEN_PATH, session, { token: TOKEN });
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { error: "unavailable" });
  assert.deepEqual(logs, ["ui integration slack: token set failed user=u1"]);
});

test("an answer is rebuilt from fixed fields: an unsafe workspace name and any extra member are dropped", async () => {
  const { port, fake } = await startUi("paste");
  const session = await signIn(port);
  fake.stored({
    connected: true,
    teamName: "bad\u0000name",
    token: TOKEN,
  } as Omit<GatewayUiSlack, "offered">);
  const set = await post(port, TOKEN_PATH, session, { token: TOKEN });
  assert.deepEqual(JSON.parse(set.body), {
    offered: true,
    paste: true,
    connected: true,
  });
  fake.status({ connected: false, problem: "vault_locked" });
  const status = await request(port, STATUS_PATH, {
    headers: { cookie: session },
  });
  assert.deepEqual(JSON.parse(status.body), {
    offered: true,
    paste: true,
    connected: false,
    problem: "vault_locked",
  });
});
