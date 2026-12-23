import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { createCoderApi } from "../gateway/coderApi.ts";
import { encodeCoderTokenRecord } from "../gateway/coderToken.ts";
import { edgeTlsFor } from "../gateway/x509.ts";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import {
  ACTIVE,
  BUILDS,
  PRESET,
  SOURCE,
  TEMPLATE,
  WS,
  diagnostic,
  form,
  nested,
  parameter,
  serveCoderWrites,
} from "../test/coderWriteFixture.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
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
import type { GatewayWebCoder } from "./coder.ts";
import {
  IntegrationsRefusal,
  type GatewayWebIntegrations,
  type IntegrationsRefusalCode,
} from "./integrations.ts";
import { startGatewayWeb } from "./server.ts";

const CONNECTION = "/api/integrations/coder";
const W = `/api/coder/workspaces/${WS}`;
const V = `/api/coder/versions/${ACTIVE}`;
const MUTATION = { origin: PUBLIC_ORIGIN, "x-gateway-ui": "1" };
const tls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: tls.caCertPem, keepAlive: true });
let issuer: FakeIssuer;
let distDir: string;
const listeners: { close(): Promise<void> }[] = [];
const visible: string[] = [];

function request(
  port: number,
  path: string,
  options: {
    cookie?: string;
    body?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
) {
  return new Promise<{
    status: number;
    body: string;
    headers: import("node:http").IncomingHttpHeaders;
  }>((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        servername: "localhost",
        port,
        path,
        agent,
        method: options.body === undefined ? "GET" : "POST",
        ...(options.signal ? { signal: options.signal } : {}),
        headers: {
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...options.headers,
          ...(options.body === undefined
            ? {}
            : {
                "content-length": Buffer.byteLength(options.body),
                "content-type": "application/json",
              }),
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (part: string) => {
          body += part;
        });
        res.on("error", reject);
        res.on("end", () => {
          visible.push(body, JSON.stringify(res.headers));
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const cookieOf = (
  headers: import("node:http").IncomingHttpHeaders,
  name: string,
) =>
  headers["set-cookie"]
    ?.find((line) => line.startsWith(`${name}=`))
    ?.split(";")[0];

async function signIn(port: number, sub: string) {
  const login = await request(port, "/auth/login");
  const auth = new URL(login.headers.location!);
  const signin = cookieOf(login.headers, "__Host-pgw_signin");
  assert.ok(signin);
  const code = issuer.authorize(auth, {
    claims: (claims) => ({ ...claims, sub }),
  });
  const callback = await request(
    port,
    `/auth/callback?${new URLSearchParams({ code, state: auth.searchParams.get("state")! })}`,
    { cookie: signin },
  );
  const cookie = cookieOf(callback.headers, "__Host-pgw_session");
  assert.ok(cookie);
  return {
    get: (path: string) => request(port, path, { cookie }),
    post: (path: string, body: unknown = {}, headers = MUTATION) =>
      request(port, path, {
        cookie,
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers,
      }),
    cookie,
  };
}

async function startUi(
  options: { configured?: boolean; coder?: GatewayWebCoder } = {},
) {
  const calls: unknown[] = [];
  let refusal: IntegrationsRefusalCode | Error | undefined;
  const checkRefusal = () => {
    if (refusal instanceof Error) throw refusal;
    if (refusal) throw new IntegrationsRefusal(refusal);
  };
  const connected = {
    configured: true as const,
    username: "fixture-owner",
    token: CODER_TOKEN,
  };
  const coder: NonNullable<GatewayWebIntegrations["coder"]> = {
    status: async (id, opts) => {
      calls.push(["status", id, opts]);
      checkRefusal();
      return connected;
    },
    set: async (id, token) => {
      calls.push(["set", id, token]);
      checkRefusal();
      return connected;
    },
    clear: async (id) => {
      calls.push(["clear", id]);
      checkRefusal();
    },
  };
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
      ...(options.configured !== false
        ? { coderWorkspaces: { url: CODER_ORIGIN } }
        : {}),
    },
    users: {
      signIn: ({ subject }) => ({
        userId: `user-${subject}`,
        outcome: "existing",
      }),
      user: (id) => ({ id, label: EMAIL, email: EMAIL }),
    },
    accounts: { endActor: () => {} } as unknown as GatewayWebAccounts,
    clients: {} as GatewayWebClients,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    integrations: { coder } as unknown as GatewayWebIntegrations,
    coder: options.coder ?? {
      async call(id, input) {
        calls.push(["workspace", id, input]);
        return { ok: false, code: "coder_not_connected" };
      },
    },
    log: (line) => visible.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
  });
  listeners.push(web);
  return {
    port: web.port,
    calls,
    refuse: (code: typeof refusal) => {
      refusal = code;
    },
  };
}

beforeAll(async () => {
  issuer = await startFakeIssuer({ now: Date.now });
  distDir = mkdtempSync(join(tmpdir(), "gateway-coder-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>Test</title>",
  );
});
afterEach(async () => {
  while (listeners.length) await listeners.pop()!.close();
  assert.ok(
    visible.every(
      (value) => !value.includes(CODER_TOKEN) && !value.includes(CODER_CANARY),
    ),
    "secret in a page response or log",
  );
  visible.length = 0;
});
afterAll(async () => {
  agent.destroy();
  await issuer.close();
  rmSync(distDir, { recursive: true, force: true });
});

const GETS = [
  CONNECTION,
  "/api/coder/workspaces",
  W,
  "/api/coder/templates",
  `/api/coder/templates/${TEMPLATE}/versions`,
  `${V}/presets`,
];
const POSTS = [
  `${CONNECTION}/set`,
  `${CONNECTION}/check`,
  `${CONNECTION}/clear`,
  `${V}/form`,
  `${W}/config`,
  `${W}/start`,
  `${W}/extend`,
  "/api/coder/prepare",
  "/api/coder/apply",
];

test("disabled Coder routes with a valid session return 404 before body parsing or either port", async () => {
  const { port, calls } = await startUi({ configured: false });
  const actor = await signIn(port, "one");
  for (const path of GETS)
    assert.equal((await actor.get(path)).status, 404, path);
  for (const path of POSTS)
    assert.equal((await actor.post(path, "{malformed")).status, 404, path);
  assert.equal(
    (await actor.post("/api/coder/apply", "x".repeat(3 * 1024 * 1024))).status,
    404,
  );
  assert.deepEqual(calls, []);
});

test("reads need a session; all POSTs also require both same-origin metadata and the UI header", async () => {
  const { port, calls } = await startUi();
  const actor = await signIn(port, "one");
  for (const path of GETS)
    assert.equal((await request(port, path)).status, 401, path);
  for (const path of POSTS) {
    assert.equal(
      (await request(port, path, { headers: MUTATION, body: "{}" })).status,
      401,
      path,
    );
    assert.equal(
      (
        await actor.post(
          path,
          {},
          { origin: PUBLIC_ORIGIN, "x-gateway-ui": "0" },
        )
      ).status,
      403,
      path,
    );
    assert.equal(
      (
        await actor.post(
          path,
          {},
          { origin: "https://other.invalid", "x-gateway-ui": "1" },
        )
      ).status,
      403,
      path,
    );
  }
  assert.deepEqual(calls, []);
});

test("connection status, set, check and clear use only the signed-in user and strip non-display fields", async () => {
  const { port, calls, refuse } = await startUi();
  const actor = await signIn(port, "two");
  assert.equal(
    (
      await actor.post(`${CONNECTION}/set`, {
        token: CODER_TOKEN,
        userId: "user-one",
      })
    ).status,
    400,
  );
  for (const answer of [
    await actor.get(`${CONNECTION}?userId=user-one`),
    await actor.post(`${CONNECTION}/set`, { token: CODER_TOKEN }),
    await actor.post(`${CONNECTION}/check`),
  ]) {
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), {
      configured: true,
      username: "fixture-owner",
    });
  }
  assert.equal((await actor.post(`${CONNECTION}/clear`)).status, 204);
  assert.deepEqual(calls, [
    ["status", "user-two", { check: false }],
    ["set", "user-two", CODER_TOKEN],
    ["status", "user-two", { check: true }],
    ["clear", "user-two"],
  ]);
  for (const [code, status] of [
    ["coder_not_configured", 404],
    ["coder_forbidden", 403],
  ] as const) {
    refuse(code);
    const answer = await actor.post(`${CONNECTION}/check`);
    assert.equal(answer.status, status);
    assert.deepEqual(JSON.parse(answer.body), { error: code });
  }
  refuse(new Error(CODER_CANARY));
  assert.equal((await actor.post(`${CONNECTION}/check`)).status, 503);
});

test("resource routes set a closed operation and path identifiers; no raw operation override", async () => {
  const { port, calls } = await startUi();
  const actor = await signIn(port, "two");
  for (const path of GETS.slice(1))
    assert.equal((await actor.get(`${path}?userId=user-one`)).status, 409);
  for (const path of POSTS.slice(3))
    assert.equal((await actor.post(path)).status, 409);
  assert.deepEqual(
    calls,
    [
      { op: "list" },
      { op: "get", workspaceId: WS },
      { op: "templates" },
      { op: "versions", templateId: TEMPLATE },
      { op: "presets", versionId: ACTIVE },
      { op: "form", versionId: ACTIVE },
      { op: "config", workspaceId: WS },
      { op: "start", workspaceId: WS },
      { op: "extend", workspaceId: WS },
      { op: "prepare" },
      { op: "apply" },
    ].map((input) => ["workspace", "user-two", input]),
  );
  const count = calls.length;
  assert.equal(
    (await actor.post(`${W}/config`, { workspaceId: TEMPLATE })).status,
    400,
  );
  assert.equal((await actor.post(`${V}/form`, { op: "apply" })).status, 400);
  assert.equal((await actor.post(`${W}/execute`, {})).status, 404);
  assert.equal(calls.length, count);
});

test("closing the browser response aborts the caller; oversized requests never dispatch", async () => {
  const entered = deferred<void>();
  const aborted = deferred<void>();
  let calls = 0;
  const { port } = await startUi({
    coder: {
      async call(_id, _input, signal) {
        calls += 1;
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        aborted.resolve();
        return { ok: false, code: "coder_unavailable" };
      },
    },
  });
  const actor = await signIn(port, "one");
  assert.equal(
    (await actor.post(`${W}/config`, "x".repeat(2 * 1024 * 1024 + 1))).status,
    413,
  );
  assert.equal(calls, 0);
  const caller = new AbortController();
  const pending = request(port, W, {
    cookie: actor.cookie,
    signal: caller.signal,
  });
  await entered.promise;
  caller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await aborted.promise;
  assert.equal(calls, 1);
});

async function realPort() {
  const upstream = await startCoderFake();
  listeners.push(upstream);
  const state = serveCoderWrites(upstream);
  const vaultReads: string[] = [];
  const api = createCoderApi({
    deploymentUrl: CODER_ORIGIN,
    endpoint: upstream.endpoint,
    users: { coderStatus: async () => ({ configured: false }) },
    vault: {
      async integrationGet(userId, kind) {
        vaultReads.push(`${userId} ${kind}`);
        return {
          ok: true,
          credential: encodeCoderTokenRecord({
            deploymentUrl: CODER_ORIGIN,
            coderUserId: CODER_OWNER,
            username: "fixture-owner",
            token: CODER_TOKEN,
            addedAt: 12345,
          }),
        };
      },
    },
    log: (line) => visible.push(line),
  });
  const { port } = await startUi({
    coder: {
      async call(id, input, signal) {
        const answer = await api.call(id, input, signal);
        if (answer.ok && answer.op === "status")
          throw new Error("Wrong Coder port");
        return answer;
      },
    },
  });
  return { actor: await signIn(port, "one"), upstream, state, vaultReads };
}

test("delete name is exact before vault or upstream access; the edge then checks the live proposal and writes only the narrow delete", async () => {
  const { actor, state, upstream, vaultReads } = await realPort();
  const prepared = await actor.post("/api/coder/prepare", {
    operation: "delete",
    workspaceId: WS,
  });
  assert.equal(prepared.status, 200, prepared.body);
  const { proposal } = JSON.parse(prepared.body) as {
    proposal: { workspaceName: string };
  };
  assert.equal(proposal.workspaceName, "old-box");
  const before = upstream.seen.length;
  const beforeVault = vaultReads.length;
  for (const expectedName of [
    undefined,
    "old-box ",
    "OLD-BOX",
    "other-box",
    1,
  ]) {
    const refused = await actor.post("/api/coder/apply", {
      proposal,
      expectedName,
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(JSON.parse(refused.body), {
      ok: false,
      code: "coder_name_mismatch",
      effects: "none",
    });
  }
  assert.equal(upstream.seen.length, before);
  assert.equal(vaultReads.length, beforeVault);
  state.row = { ...state.row, name: "renamed-box" };
  const stale = await actor.post("/api/coder/apply", {
    proposal,
    expectedName: "old-box",
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(JSON.parse(stale.body), {
    ok: false,
    code: "coder_changed",
    effects: "none",
  });
  assert.equal(upstream.seen.filter((req) => req.path === BUILDS).length, 0);
  state.row = { ...state.row, name: "old-box" };
  const applied = await actor.post("/api/coder/apply", {
    proposal,
    expectedName: "old-box",
  });
  assert.equal(applied.status, 200, applied.body);
  assert.equal(
    (JSON.parse(applied.body) as { outcome: string }).outcome,
    "queued",
  );
  assert.deepEqual(
    upstream.seen
      .filter((req) => req.path === BUILDS)
      .map((req) => JSON.parse(req.body)),
    [{ transition: "delete" }],
  );
  assert.ok(vaultReads.every((call) => call === "user-one coder"));
});

test("configs and form errors stay structured and exclude raw fields, diagnostic text and carried or preset secrets", async () => {
  const { actor, state, upstream } = await realPort();
  state.presets = [
    {
      ID: PRESET,
      Name: "Fixture preset",
      Default: false,
      Parameters: [{ Name: "redacted", Value: CODER_CANARY }],
      Description: "",
    },
  ];
  state.previous.push({ name: "redacted", value: CODER_CANARY });
  state.evaluate = (version, inputs) =>
    form(
      parameter("disk", inputs.disk ?? "80", {
        type: "number",
        default_value: nested("80"),
      }),
      parameter("redacted", CODER_CANARY, {
        styling: {
          mask_input: version === SOURCE || !Object.hasOwn(inputs, "redacted"),
        },
      }),
      ...(inputs.disk === "bad"
        ? [
            parameter("choice", "", {
              value: nested("", false),
              diagnostics: [diagnostic],
            }),
          ]
        : []),
    );
  const inspected = await actor.get(W);
  assert.equal(inspected.status, 200, inspected.body);
  assert.equal(
    Object.hasOwn(
      (JSON.parse(inspected.body) as { workspace: object }).workspace,
      "owner_name",
    ),
    false,
  );
  const config = await actor.post(`${W}/config`, { versionId: ACTIVE });
  assert.equal(config.status, 200, config.body);
  assert.deepEqual(
    (
      JSON.parse(config.body) as {
        parameters: { name: string; value?: string; masked: boolean }[];
      }
    ).parameters.map(({ name, value, masked }) => [name, value, masked]),
    [
      ["disk", "100", false],
      ["redacted", undefined, true],
    ],
  );
  assert.ok(
    upstream.seen.some((req) => req.body.includes(CODER_CANARY)),
    "the fake evaluation received the carried value inside the edge boundary",
  );
  const presets = await actor.get(`${V}/presets`);
  assert.equal(presets.status, 200, presets.body);
  assert.deepEqual(
    (JSON.parse(presets.body) as { presets: { values: unknown[] }[] })
      .presets[0]?.values,
    [{ name: "redacted", masked: true }],
  );
  const invalid = await actor.post(`${V}/form`, { choices: { disk: "bad" } });
  assert.equal(invalid.status, 422, invalid.body);
  const formError = JSON.parse(invalid.body) as {
    code: string;
    parameters: { name: string }[];
    diagnostics: unknown[];
  };
  assert.equal(formError.code, "coder_form_error");
  assert.ok(formError.parameters.some(({ name }) => name === "choice"));
  assert.deepEqual(formError.diagnostics, [
    { severity: "error", code: "fixture.error", parameter: "choice" },
  ]);
  assert.equal(
    (await actor.post(`${W}/start`, { userId: "user-two" })).status,
    400,
  );
  state.onWrite = coderReply(500, { message: CODER_CANARY });
  const uncertain = await actor.post(`${W}/extend`, { hours: 2 });
  assert.equal(uncertain.status, 503);
  assert.deepEqual(JSON.parse(uncertain.body), {
    ok: false,
    code: "coder_unavailable",
    effects: "possible",
  });
  assert.equal(
    upstream.seen.filter(({ method }) => method === "PUT").length,
    1,
  );
});
