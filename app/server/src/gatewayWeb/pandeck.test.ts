/**
 * Open Pandeck (AISYS-18) through the real page listener: a real sign-in
 * against the fake issuer, the session and mutation gate, then
 * `POST /api/pandeck/open` over a stateful fake Coder at the fetch boundary.
 * The fake records the owner query but normally returns all workspaces so
 * we also exercise the launcher's own owner and template checks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { edgeTlsFor } from "../gateway/x509.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import type { GatewayWebAccounts } from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import type { GatewayWebIntegrations } from "./integrations.ts";
import { createPandeckLauncher, WORKSPACE_NAME } from "./pandeck.ts";
import { startGatewayWeb } from "./server.ts";

const TOKEN = "fake-coder-token-AISYS18-SENTINEL";
const CODER = "https://coder.example.test";
const TEMPLATE = "11111111-2222-4333-8444-555555555555";
const OTHER_TEMPLATE = "99999999-2222-4333-8444-555555555555";
const OPEN = "/api/pandeck/open";
/** Session subject -> gateway user -> the email the registry holds. */
const EMAILS: Record<string, string> = {
  u1: "alice@example.org",
  u2: "bob@example.org",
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
    body?: unknown;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body =
      options.method === "POST"
        ? JSON.stringify(options.body ?? {})
        : undefined;
    const req = https.request(
      {
        host: "127.0.0.1",
        servername: "localhost",
        port,
        path,
        method: options.method ?? "GET",
        headers: {
          ...options.headers,
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(body)),
              }),
        },
        agent,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          const answer = {
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
          };
          answers.push(answer);
          resolve(answer);
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function cookieValue(answer: Answer, name: string): string | undefined {
  return (answer.headers["set-cookie"] ?? [])
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .split(";")[0];
}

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
const openPandeck = (port: number, session: string, userId = "u1") =>
  request(port, OPEN, {
    method: "POST",
    headers: { ...MUTATION, cookie: session },
    body: { userId, poll: false },
  });
/** A later step of the click: it only reads. */
const pollPandeck = (port: number, session: string, workspaceId: string) =>
  request(port, OPEN, {
    method: "POST",
    headers: { ...MUTATION, cookie: session },
    body: { userId: "u1", poll: true, workspaceId },
  });

interface App {
  slug: string;
  health: string;
  subdomain: boolean;
  subdomain_name?: string;
}
interface FakeWorkspace {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string;
  template_id: string;
  dormant_at: string | null;
  outdated: boolean;
  automatic_updates: string;
  template_require_active_version: boolean;
  latest_build: {
    status: string;
    transition?: string;
    template_version_id: string;
    resources: { agents: { status: string; apps: App[] }[] }[];
  };
}

const VERSION = "aaaaaaaa-2222-4333-8444-555555555555";

const pandeckApp = (
  ws: { name: string; owner_name: string },
  health = "healthy",
): App => ({
  slug: "pandeck",
  health,
  subdomain: true,
  // Coder 2.37.15 leaves the agent out for a non-numeric slug (db2sdk.go AppSubdomain).
  subdomain_name: `pandeck--${ws.name}--${ws.owner_name}`,
});

/** Waits for a fake's state, in place of a guessed sleep. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), "condition never held");
}

/** A Coder with users alice and bob; every call recorded. */
function fakeCoder(
  appHost = () => Response.json({ host: "*.apps.example.test" }),
) {
  const users = [
    {
      id: "c-alice",
      username: "alice",
      email: "Alice@Example.org",
      status: "active",
    },
    {
      id: "c-bob",
      username: "bob",
      email: "bob@example.org",
      status: "active",
    },
  ];
  const workspaces: FakeWorkspace[] = [];
  const calls: {
    method: string;
    path: string;
    q: string | null;
    token: string | null;
  }[] = [];
  let next = 0;
  let refuseWith: number | undefined;
  let down = false;
  /** Replaces the workspace list's body when set. */
  let listBody: unknown;
  /** Holds every create until released. */
  let createGate: Promise<void> | undefined;
  /** Where a held create waits: before Coder's name check, or after it. */
  let gateBeforeCheck = false;
  let createFailure: number | undefined;
  let startFailure: number | undefined;
  /** Each create's status, in the order Coder answered. */
  const createAnswers: number[] = [];
  /** Each start build's body, in the order Coder got them. */
  const starts: unknown[] = [];
  const answered = (status: number) => {
    createAnswers.push(status);
    return reply(status, { message: status === 409 ? "exists" : "failed" });
  };

  const add = (
    owner: (typeof users)[number],
    options: {
      status?: string;
      template?: string;
      name?: string;
      health?: string;
      agent?: string;
    } = {},
  ): FakeWorkspace => {
    const name = options.name ?? WORKSPACE_NAME;
    const ws: FakeWorkspace = {
      id: `ws-${++next}`,
      name,
      owner_id: owner.id,
      owner_name: owner.username,
      template_id: options.template ?? TEMPLATE,
      dormant_at: null,
      outdated: false,
      automatic_updates: "never",
      template_require_active_version: false,
      latest_build: {
        status: options.status ?? "running",
        template_version_id: VERSION,
        resources: [
          {
            agents: [
              {
                status: options.agent ?? "connected",
                apps: [
                  pandeckApp(
                    { name, owner_name: owner.username },
                    options.health,
                  ),
                ],
              },
            ],
          },
        ],
      },
    };
    workspaces.push(ws);
    return ws;
  };
  const reply = (status: number, value?: unknown) =>
    new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      path: url.pathname,
      q: url.searchParams.get("q"),
      token: headers.get("coder-session-token"),
    });
    if (down) throw new TypeError("fetch failed");
    if (refuseWith) return reply(refuseWith, { message: "no" });
    if (url.origin !== CODER) return reply(404);
    if (method === "GET" && url.pathname === "/api/v2/users") {
      const q = url.searchParams.get("q") ?? "";
      const email = q.replace(/^email:/, "").toLowerCase();
      const found = users.filter((u) => u.email.toLowerCase() === email);
      return reply(200, { users: found, count: found.length });
    }
    // Coder 2.37.15 reads `owner:me` as the token's own user (coderd/workspaces.go:170); it has none.
    if (
      method === "GET" &&
      url.pathname === "/api/v2/workspaces" &&
      url.searchParams.get("q")?.toLowerCase() === "owner:me"
    )
      return reply(200, { workspaces: [], count: 0 });
    if (method === "GET" && url.pathname === "/api/v2/workspaces")
      return reply(200, listBody ?? { workspaces, count: workspaces.length });
    if (method === "GET" && url.pathname === "/api/v2/applications/host")
      return appHost();
    const create = url.pathname.match(
      /^\/api\/v2\/users\/([^/]+)\/workspaces$/,
    );
    if (method === "POST" && create) {
      // Coder 2.37 checks the name, then inserts in a later transaction: a
      // create that passed the check and loses the insert is a 500.
      const owner = users.find((u) => u.id === create[1])!;
      const body = JSON.parse(String(init?.body)) as {
        name: string;
        template_id: string;
      };
      const taken = () =>
        workspaces.some((w) => w.owner_id === owner.id && w.name === body.name);
      if (createFailure) return reply(createFailure, { message: "failed" });
      if (gateBeforeCheck) await createGate;
      if (taken()) return answered(409);
      if (!gateBeforeCheck) await createGate;
      if (taken()) return answered(500);
      createAnswers.push(201);
      return reply(
        201,
        add(owner, {
          status: "pending",
          template: body.template_id,
          name: body.name,
          health: "initializing",
        }),
      );
    }
    const build = url.pathname.match(
      /^\/api\/v2\/workspaces\/([^/]+)\/builds$/,
    );
    if (method === "POST" && build) {
      const ws = workspaces.find((w) => w.id === build[1])!;
      const body = JSON.parse(String(init?.body)) as { transition?: string };
      starts.push(body);
      if (body.transition !== "start") return reply(400, { message: "bad" });
      if (startFailure) return reply(startFailure, { message: "failed" });
      ws.latest_build.status = "starting";
      return reply(201, {});
    }
    return reply(404);
  };
  const creates = () =>
    calls.filter((c) => c.method === "POST" && c.path.endsWith("/workspaces"))
      .length;
  /** Coder finishes the build and the app turns healthy. */
  const settle = (ws: FakeWorkspace) => {
    ws.latest_build.status = "running";
    ws.latest_build.resources[0]!.agents[0]!.apps[0]!.health = "healthy";
  };
  return {
    users,
    workspaces,
    calls,
    add,
    settle,
    creates,
    createAnswers,
    starts,
    fetchImpl,
    refuse: (status: number | undefined) => (refuseWith = status),
    setDown: (value: boolean) => (down = value),
    setListBody: (value: unknown) => (listBody = value),
    failCreates: (status: number) => (createFailure = status),
    failStarts: (status: number) => (startFailure = status),
    /** Holds creates after the name check, or before it with `beforeCheck`. */
    holdCreates: (beforeCheck = false) => {
      gateBeforeCheck = beforeCheck;
      let release!: () => void;
      createGate = new Promise((resolve) => (release = resolve));
      return () => {
        createGate = undefined;
        release();
      };
    },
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

async function startUi(
  coder: ReturnType<typeof fakeCoder>,
  configured = true,
  options: {
    templateId?: string;
    /** This user's email is held by another gateway user too. */
    emailShared?: string;
    /** A users port without `uniqueEmail`. */
    noUniqueEmail?: boolean;
    /** Counts `uniqueEmail` reads. */
    reads?: { uniqueEmail: number };
  } = {},
) {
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
      ...(configured
        ? {
            pandeck: {
              coderUrl: CODER,
              token: TOKEN,
              templateId: options.templateId ?? TEMPLATE,
              appSlug: "pandeck",
            },
          }
        : {}),
    },
    users: {
      signIn: ({ subject }) => ({
        userId: subject === "subject-2" ? "u2" : "u1",
        outcome: "existing",
      }),
      user: (id) => ({ id, label: id, email: EMAILS[id]! }),
      ...(options.noUniqueEmail
        ? {}
        : {
            uniqueEmail: (id: string) => {
              if (options.reads) options.reads.uniqueEmail++;
              return options.emailShared === id ? undefined : EMAILS[id];
            },
          }),
    },
    accounts: NO_ACCOUNTS,
    integrations: {} as GatewayWebIntegrations,
    clients: {} as GatewayWebClients,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    log: (line) => logs.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
    pandeckFetch: coder.fetchImpl,
  });
  open.push(web);
  return web.port;
}

const bodyOf = (answer: Answer) =>
  JSON.parse(answer.body) as Record<string, unknown>;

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
  // The Coder token and the users' emails reached no answer and no log line.
  assert.ok(
    answers.length > 0 && logs.some((l) => l.startsWith("ui pandeck:")),
  );
  for (const answer of answers)
    assert.ok(
      !answer.body.includes(TOKEN) &&
        !JSON.stringify(answer.headers).includes(TOKEN),
    );
  for (const line of logs)
    assert.ok(
      !line.includes(TOKEN) && !/alice@|bob@/i.test(line),
      `a log line held a secret or an email: ${line}`,
    );
});

test("off: /api/me has no flag and the route answers 404 without calling Coder", async () => {
  const coder = fakeCoder();
  const port = await startUi(coder, false);
  const session = await signIn(port);
  const me = await request(port, "/api/me", { headers: { cookie: session } });
  assert.equal(bodyOf(me).pandeck, undefined);
  assert.equal((await openPandeck(port, session)).status, 404);
  assert.deepEqual(coder.calls, []);
});

test("no session, no mutation header or a GET changes nothing and calls no Coder", async () => {
  const coder = fakeCoder();
  const port = await startUi(coder);
  const session = await signIn(port);
  assert.equal(
    (await request(port, OPEN, { method: "POST", headers: MUTATION })).status,
    401,
  );
  assert.equal(
    (
      await request(port, OPEN, {
        method: "POST",
        headers: { cookie: session },
      })
    ).status,
    403,
  );
  assert.equal(
    (await request(port, OPEN, { headers: { cookie: session } })).status,
    404,
  );
  assert.deepEqual(coder.calls, []);
  const me = await request(port, "/api/me", { headers: { cookie: session } });
  assert.equal(bodyOf(me).pandeck, true);
});

test("a missing page user cannot open a workspace", async () => {
  const coder = fakeCoder();
  const port = await startUi(coder);
  const answer = await request(port, OPEN, {
    method: "POST",
    headers: { ...MUTATION, cookie: await signIn(port) },
  });
  assert.equal(answer.status, 400);
  assert.deepEqual(bodyOf(answer), { error: "bad_request" });
  assert.deepEqual(coder.calls, []);
});

test("a poll from Alice's page stops before Coder if Bob signed in", async () => {
  const coder = fakeCoder();
  const reads = { uniqueEmail: 0 };
  const port = await startUi(coder, true, { reads });
  const first = bodyOf(await openPandeck(port, await signIn(port)));
  assert.equal(first.state, "preparing");
  const calls = coder.calls.length;
  const bob = await signIn(port, "subject-2");
  assert.ok(typeof first.workspaceId === "string");
  const stale = await pollPandeck(port, bob, first.workspaceId);
  assert.equal(stale.status, 409);
  assert.deepEqual(bodyOf(stale), { error: "session_changed" });
  assert.equal(reads.uniqueEmail, 1);
  assert.equal(coder.calls.length, calls);
  const again = bodyOf(await openPandeck(port, await signIn(port)));
  assert.equal(again.workspaceId, first.workspaceId);
  assert.equal(coder.creates(), 1);
});

test("existing running workspace: reused by id, no create, the link from Coder's app host", async () => {
  const coder = fakeCoder();
  const ws = coder.add(coder.users[0]!);
  const port = await startUi(coder);
  const answer = await openPandeck(port, await signIn(port));
  assert.equal(answer.status, 200);
  assert.deepEqual(bodyOf(answer), {
    state: "ready",
    workspaceId: ws.id,
    workspaceName: WORKSPACE_NAME,
    url: "https://pandeck--pandeck--alice.apps.example.test/",
  });
  assert.equal(coder.creates(), 0);
  assert.ok(coder.calls.every((c) => c.token === TOKEN));
});

test("first visit: one workspace from the configured template, waiting until the app is healthy", async () => {
  const coder = fakeCoder();
  // Alice's workspace from another template is not her Pandeck.
  coder.add(coder.users[0]!, { template: OTHER_TEMPLATE, name: "dev" });
  const port = await startUi(coder);
  const session = await signIn(port);
  const first = bodyOf(await openPandeck(port, session));
  assert.equal(first.state, "preparing");
  assert.equal(first.url, undefined);
  const created = coder.workspaces.find((w) => w.id === first.workspaceId)!;
  assert.equal(created.owner_id, "c-alice");
  assert.equal(created.template_id, TEMPLATE);
  // Still building: the same workspace, still waiting, no second create.
  assert.deepEqual(bodyOf(await pollPandeck(port, session, created.id)), first);
  // A cold app can miss health checks after the workspace starts.
  created.latest_build.status = "running";
  created.latest_build.resources[0]!.agents[0]!.apps[0]!.health = "unhealthy";
  assert.deepEqual(bodyOf(await pollPandeck(port, session, created.id)), first);
  coder.settle(created);
  const ready = bodyOf(await pollPandeck(port, session, created.id));
  assert.equal(ready.state, "ready");
  assert.equal(ready.workspaceId, created.id);
  assert.equal(coder.creates(), 1);
  assert.equal(coder.workspaces.length, 2);
});

test("stopped workspace: started under the same id, never a fresh copy", async () => {
  const coder = fakeCoder();
  const ws = coder.add(coder.users[0]!, { status: "stopped" });
  const port = await startUi(coder);
  const session = await signIn(port);
  assert.deepEqual(bodyOf(await openPandeck(port, session)), {
    state: "preparing",
    workspaceId: ws.id,
    workspaceName: WORKSPACE_NAME,
  });
  assert.ok(
    coder.calls.some(
      (c) =>
        c.method === "POST" && c.path === `/api/v2/workspaces/${ws.id}/builds`,
    ),
  );
  // At the latest build's version, as the gateway's own Coder start sends it.
  assert.deepEqual(coder.starts, [
    { transition: "start", template_version_id: VERSION },
  ]);
  coder.settle(ws);
  assert.equal(
    bodyOf(await pollPandeck(port, session, ws.id)).workspaceId,
    ws.id,
  );
  assert.equal(coder.creates(), 0);
  assert.equal(coder.workspaces.length, 1);
});

test("a click waits for a queued start but refuses a stop, cancellation or queued deletion", async () => {
  const coder = fakeCoder();
  const ws = coder.add(coder.users[0]!, { status: "pending" });
  const port = await startUi(coder);
  const session = await signIn(port);
  ws.latest_build.transition = "start";
  assert.equal(bodyOf(await openPandeck(port, session)).state, "preparing");

  for (const [status, transition, error] of [
    ["pending", "delete", "pandeck_deleting"],
    ["pending", "stop", "pandeck_stopping"],
    ["stopping", "stop", "pandeck_stopping"],
    ["canceling", "start", "pandeck_stopping"],
  ] as const) {
    ws.latest_build.status = status;
    ws.latest_build.transition = transition;
    const click = await openPandeck(port, session);
    assert.equal(click.status, 409, status);
    assert.deepEqual(bodyOf(click), { error }, transition);
    assert.equal(
      bodyOf(await pollPandeck(port, session, ws.id)).state,
      "preparing",
    );
  }
  assert.equal(coder.starts.length, 0);
  assert.equal(coder.creates(), 0);
  ws.latest_build.status = "stopped";
  ws.latest_build.transition = "stop";
  assert.equal(bodyOf(await openPandeck(port, session)).state, "preparing");
  assert.equal(coder.starts.length, 1);
});

test("a poll never starts or creates: a workspace stopped, canceled, deleting or deleted during the wait ends it", async () => {
  for (const change of ["stopped", "canceled", "deleting", "deleted"]) {
    const coder = fakeCoder();
    const ws = coder.add(coder.users[0]!, { status: "stopped" });
    const port = await startUi(coder);
    const session = await signIn(port);
    assert.equal(bodyOf(await openPandeck(port, session)).state, "preparing");
    assert.equal(coder.starts.length, 1, change);
    // The user stops or deletes it elsewhere; a busy build still waits.
    ws.latest_build.status = "stopping";
    assert.equal(
      bodyOf(await pollPandeck(port, session, ws.id)).state,
      "preparing",
    );
    if (change === "deleted") coder.workspaces.length = 0;
    else ws.latest_build.status = change;
    const ended = await pollPandeck(port, session, ws.id);
    assert.equal(ended.status, 409, change);
    assert.deepEqual(bodyOf(ended), { error: "pandeck_stopped" }, change);
    assert.equal(coder.starts.length, 1, change);
    assert.equal(coder.creates(), 0, change);
    // Try again is a click: it may start or create once more.
    if (change === "stopped") {
      assert.equal(bodyOf(await openPandeck(port, session)).state, "preparing");
      assert.equal(coder.starts.length, 2);
    }
  }
});

test("a poll never adopts a same-name replacement, but a fresh click can", async () => {
  const coder = fakeCoder();
  const original = coder.add(coder.users[0]!, { status: "starting" });
  const port = await startUi(coder);
  const session = await signIn(port);
  const first = bodyOf(await openPandeck(port, session));
  assert.equal(first.state, "preparing");
  assert.equal(first.workspaceId, original.id);
  coder.workspaces.length = 0;
  const replacement = coder.add(coder.users[0]!);
  assert.equal(replacement.name, original.name);
  assert.notEqual(replacement.id, original.id);
  const ended = await pollPandeck(port, session, original.id);
  assert.equal(ended.status, 409);
  assert.deepEqual(bodyOf(ended), { error: "pandeck_stopped" });
  assert.equal(
    bodyOf(await openPandeck(port, session)).workspaceId,
    replacement.id,
  );

  coder.add(coder.users[0]!, { name: "other" });
  assert.deepEqual(bodyOf(await pollPandeck(port, session, original.id)), {
    error: "pandeck_stopped",
  });
  assert.deepEqual(bodyOf(await pollPandeck(port, session, replacement.id)), {
    error: "pandeck_ambiguous",
  });
  assert.equal(
    coder.calls.some((c) => c.method === "POST"),
    false,
  );
});

test("overlapping polls for different workspaces of one user keep separate answers", async () => {
  const coder = fakeCoder();
  const current = coder.add(coder.users[0]!, { status: "starting" });
  const launcher = createPandeckLauncher(
    { coderUrl: CODER, token: TOKEN, templateId: TEMPLATE, appSlug: "pandeck" },
    coder.fetchImpl,
  );
  const email = coder.users[0]!.email;
  const old = launcher.open(email, { poll: true, workspaceId: "gone" });
  const active = launcher.open(email, { poll: true, workspaceId: current.id });
  await Promise.all([
    assert.rejects(old, { code: "pandeck_stopped" }),
    active.then((answer) => assert.equal(answer.workspaceId, current.id)),
  ]);
  assert.equal(
    coder.calls.some((c) => c.method === "POST"),
    false,
  );
});

test("start rules: dormant, an update Coder would force or a canceled build is refused before any write", async () => {
  const cases: [string, Partial<FakeWorkspace>, string | undefined][] = [
    [
      "dormant",
      { dormant_at: "2026-03-01T04:05:06Z" },
      "pandeck_not_startable",
    ],
    [
      "outdated, auto-update",
      { outdated: true, automatic_updates: "always" },
      "pandeck_not_startable",
    ],
    [
      "outdated, active version required",
      { outdated: true, template_require_active_version: true },
      "pandeck_not_startable",
    ],
    ["outdated, may stay", { outdated: true }, undefined],
    [
      "undecodable",
      { outdated: "no" as unknown as boolean },
      "pandeck_unreachable",
    ],
  ];
  for (const [label, row, error] of cases) {
    const coder = fakeCoder();
    Object.assign(coder.add(coder.users[0]!, { status: "stopped" }), row);
    const port = await startUi(coder);
    const body = bodyOf(await openPandeck(port, await signIn(port)));
    if (error) {
      assert.deepEqual(body, { error }, label);
      assert.deepEqual(coder.starts, [], label);
    } else {
      assert.equal(body.state, "preparing", label);
      assert.deepEqual(coder.starts, [
        { transition: "start", template_version_id: VERSION },
      ]);
    }
  }
  const canceled = fakeCoder();
  canceled.add(canceled.users[0]!, { status: "canceled" });
  const port = await startUi(canceled);
  assert.deepEqual(bodyOf(await openPandeck(port, await signIn(port))), {
    error: "pandeck_needs_stop",
  });
  assert.deepEqual(canceled.starts, []);
});

test("a click while a poll of the same user runs still starts: it never shares the poll's answer", async () => {
  const coder = fakeCoder();
  const ws = coder.add(coder.users[0]!, { status: "stopped" });
  const raw = coder.fetchImpl;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let lists = 0;
  coder.fetchImpl = async (input, init) => {
    if (
      new URL(String(input)).pathname === "/api/v2/workspaces" &&
      ++lists === 1
    )
      await held;
    return raw(input, init);
  };
  const port = await startUi(coder);
  const session = await signIn(port);
  const poll = pollPandeck(port, session, ws.id);
  await until(() => lists === 1);
  const click = await openPandeck(port, session);
  release();
  assert.equal(bodyOf(click).state, "preparing");
  assert.equal(coder.starts.length, 1);
  // The poll read after the start: it waits, and wrote nothing.
  assert.equal(bodyOf(await poll).state, "preparing");
  assert.equal(coder.starts.length, 1);
});

test.each([409, 400])(
  "start build returns %i for a stopped workspace",
  async (status) => {
    const coder = fakeCoder();
    const ws = coder.add(coder.users[0]!, { status: "stopped" });
    coder.failStarts(status);
    const port = await startUi(coder);
    const answer = await openPandeck(port, await signIn(port));
    assert.deepEqual(
      coder.calls.filter((c) => c.method === "POST").map((c) => c.path),
      [`/api/v2/workspaces/${ws.id}/builds`],
    );
    if (status === 409) {
      assert.equal(answer.status, 200);
      assert.deepEqual(bodyOf(answer), {
        state: "preparing",
        workspaceId: ws.id,
        workspaceName: ws.name,
      });
    } else {
      assert.equal(answer.status, 409);
      assert.deepEqual(bodyOf(answer), { error: "pandeck_failed" });
    }
  },
);

test("a running workspace whose app is not ready is never shown as ready", async () => {
  for (const [health, agentStatus, expected] of [
    ["initializing", "connected", { status: 200, state: "preparing" }],
    ["healthy", "disconnected", { status: 200, state: "preparing" }],
    ["disabled", "connected", { status: 409, error: "pandeck_app_missing" }],
  ] as const) {
    const coder = fakeCoder();
    coder.add(coder.users[0]!, { health, agent: agentStatus });
    const port = await startUi(coder);
    const answer = await openPandeck(port, await signIn(port));
    assert.equal(answer.status, expected.status, health);
    const body = bodyOf(answer);
    if ("state" in expected) {
      assert.equal(body.state, expected.state, health);
      assert.equal(body.url, undefined, health);
    } else assert.deepEqual(body, { error: expected.error }, health);
  }
});

test("double click: concurrent requests of one user make one create call", async () => {
  const coder = fakeCoder();
  const reads = { uniqueEmail: 0 };
  const port = await startUi(coder, true, { reads });
  const session = await signIn(port);
  const release = coder.holdCreates();
  const both = Promise.all([
    openPandeck(port, session),
    openPandeck(port, session),
  ]);
  await until(() => reads.uniqueEmail === 2 && coder.creates() >= 1);
  release();
  const [a, b] = await both;
  assert.equal(coder.creates(), 1);
  const [created] = coder.workspaces;
  assert.ok(created);
  for (const response of [a, b]) {
    assert.equal(response.status, 200);
    assert.equal(bodyOf(response).state, "preparing");
    assert.equal(bodyOf(response).workspaceId, created.id);
  }
});

test("two gateway processes create at once: Coder's 500 or 409 for the loser leads back to the one workspace", async () => {
  // false: both pass Coder's name check and the loser's insert is a 500;
  // true: the loser's check already sees the winner's row, a 409.
  for (const beforeCheck of [false, true]) {
    const coder = fakeCoder();
    const portA = await startUi(coder);
    const portB = await startUi(coder);
    const [sessionA, sessionB] = [await signIn(portA), await signIn(portB)];
    const release = coder.holdCreates(beforeCheck);
    const both = Promise.all([
      openPandeck(portA, sessionA),
      openPandeck(portB, sessionB),
    ]);
    await until(() => coder.creates() === 2);
    release();
    const [a, b] = await both;
    assert.equal(a.status, 200, `beforeCheck=${beforeCheck}`);
    assert.equal(b.status, 200, `beforeCheck=${beforeCheck}`);
    assert.equal(bodyOf(a).workspaceId, bodyOf(b).workspaceId);
    assert.equal(coder.creates(), 2);
    assert.deepEqual(coder.createAnswers, [201, beforeCheck ? 409 : 500]);
    assert.equal(coder.workspaces.length, 1);
  }
});

test("a create Coder fails with no workspace to show for it is a refusal, never a success", async () => {
  const coder = fakeCoder();
  coder.failCreates(500);
  const port = await startUi(coder);
  const answer = await openPandeck(port, await signIn(port));
  assert.equal(answer.status, 503);
  assert.deepEqual(bodyOf(answer), { error: "pandeck_unreachable" });
  assert.equal(coder.workspaces.length, 0);
});

test.each([
  [200, "{", 503, "pandeck_unreachable"],
  [200, "{}", 503, "pandeck_unreachable"],
  [200, '{"host":null}', 503, "pandeck_unreachable"],
  [404, '{"host":"*.apps.example.test"}', 503, "pandeck_unreachable"],
  [429, '{"host":"*.apps.example.test"}', 503, "pandeck_unreachable"],
  [401, "{}", 403, "pandeck_denied"],
  [403, "{}", 403, "pandeck_denied"],
  [200, '{"host":""}', 409, "pandeck_app_missing"],
  [200, '{"host":"apps.example.test"}', 409, "pandeck_app_missing"],
] as const)(
  "app host %i %s returns %i %s",
  async (status, body, expected, error) => {
    const coder = fakeCoder(() => new Response(body, { status }));
    coder.add(coder.users[0]!);
    const port = await startUi(coder);
    const answer = await openPandeck(port, await signIn(port));
    assert.equal(answer.status, expected);
    assert.deepEqual(bodyOf(answer), { error });
  },
);

test("the app link's host fits DNS: label 63/64, name 253/254, port kept", async () => {
  // Coder's label is `pandeck--<name>--<username>`, each at most 32 (codersdk/name.go).
  const open = async (name: string, host: string) => {
    const coder = fakeCoder(() => Response.json({ host }));
    coder.users[0]!.username = "u".repeat(26);
    coder.add(coder.users[0]!, { name });
    const port = await startUi(coder);
    return bodyOf(await openPandeck(port, await signIn(port)));
  };
  const d = (n: number) => "d".repeat(n);
  const refused = { error: "pandeck_app_missing" };
  const hostname = (body: Record<string, unknown>) =>
    new URL(String(body.url)).hostname;

  assert.equal(
    hostname(await open(d(26), "*.apps.example.test")).split(".")[0]!.length,
    63,
  );
  assert.deepEqual(await open(d(27), "*.apps.example.test"), refused);
  // A host suffix shares the label: 63 + 2. An empty label never resolves.
  assert.deepEqual(await open(d(26), "*.apps..example.test"), refused);
  assert.deepEqual(await open(d(26), "*-x.apps.example.test"), refused);
  // Every label fits; the whole name is 253, then 254.
  assert.equal(
    hostname(await open(d(26), `*.${d(63)}.${d(63)}.${d(61)}`)).length,
    253,
  );
  assert.deepEqual(await open(d(26), `*.${d(63)}.${d(63)}.${d(62)}`), refused);
  // Coder adds the access URL's port (appurl.go SubdomainAppHost): no part of a label.
  const withPort = new URL(
    String((await open(d(26), `*.apps.${d(63)}:8443`)).url),
  );
  assert.equal(withPort.port, "8443");
  assert.equal(withPort.hostname.split(".").at(-1)!.length, 63);
});

test("a Coder user named `me` is refused: Coder reads `owner:me` as the token's user, so their workspaces would not be seen", async () => {
  const coder = fakeCoder();
  coder.users[0]!.username = "Me";
  coder.add(coder.users[0]!, { name: "devbox" });
  const port = await startUi(coder);
  for (let i = 0; i < 2; i++) {
    const answer = await openPandeck(port, await signIn(port));
    assert.equal(answer.status, 409);
    assert.deepEqual(bodyOf(answer), { error: "pandeck_no_account" });
  }
  assert.equal(coder.creates(), 0);
  assert.deepEqual(
    coder.workspaces.map((ws) => ws.name),
    ["devbox"],
  );
});

test("a workspace or user name Coder would read as an id: refused unless it is that id", async () => {
  // Coder's app request parses a 32-hex name as a UUID and never falls back to the name (workspaceapps/request.go).
  const hex = "0123456789abcdef0123456789abcdef";
  const named = fakeCoder();
  named.add(named.users[0]!, { name: hex });
  let port = await startUi(named);
  assert.deepEqual(bodyOf(await openPandeck(port, await signIn(port))), {
    error: "pandeck_app_missing",
  });

  const itsId = fakeCoder();
  const ws = itsId.add(itsId.users[0]!, { name: hex });
  ws.id = "01234567-89ab-cdef-0123-456789abcdef";
  port = await startUi(itsId);
  assert.equal(
    bodyOf(await openPandeck(port, await signIn(port))).state,
    "ready",
  );

  const user = fakeCoder();
  user.users[0]!.username = hex;
  port = await startUi(user);
  assert.deepEqual(bodyOf(await openPandeck(port, await signIn(port))), {
    error: "pandeck_no_account",
  });
  assert.equal(user.creates(), 0);
});

test("users A and B: each reaches only their own workspace", async () => {
  const coder = fakeCoder();
  // The Coder username need not match the email's local part.
  coder.users[0]!.username = "alice-dev";
  const bobs = coder.add(coder.users[1]!);
  const port = await startUi(coder);
  const alice = bodyOf(
    await openPandeck(port, await signIn(port, "subject-1")),
  );
  const bob = bodyOf(
    await openPandeck(port, await signIn(port, "subject-2"), "u2"),
  );
  assert.deepEqual(
    coder.calls
      .filter((c) => c.method === "GET" && c.path === "/api/v2/workspaces")
      .map((c) => c.q),
    ["owner:alice-dev", "owner:bob"],
  );
  assert.equal(bob.workspaceId, bobs.id);
  assert.notEqual(alice.workspaceId, bobs.id);
  assert.equal(
    coder.workspaces.find((w) => w.id === alice.workspaceId)!.owner_id,
    "c-alice",
  );
});

test("refusals are fixed codes, never a success", async () => {
  const two = fakeCoder();
  two.add(two.users[0]!);
  two.add(two.users[0]!, { name: "second" });
  const nameTaken = fakeCoder();
  nameTaken.add(nameTaken.users[0]!, { template: OTHER_TEMPLATE });
  const denied = fakeCoder();
  denied.refuse(403);
  const down = fakeCoder();
  down.setDown(true);
  const refused = fakeCoder();
  refused.failCreates(400);
  const failed = fakeCoder();
  failed.add(failed.users[0]!, { status: "failed" });
  const noAccount = fakeCoder();
  noAccount.users.splice(0, 1);
  // A user whose status Coder did not say is not taken as active.
  const noStatus = fakeCoder();
  delete (noStatus.users[0] as { status?: string }).status;
  for (const [coder, status, error] of [
    [two, 409, "pandeck_ambiguous"],
    [nameTaken, 409, "pandeck_name_taken"],
    [denied, 403, "pandeck_denied"],
    [down, 503, "pandeck_unreachable"],
    [refused, 409, "pandeck_failed"],
    [failed, 409, "pandeck_build_failed"],
    [noAccount, 409, "pandeck_no_account"],
    [noStatus, 409, "pandeck_no_account"],
  ] as const) {
    const port = await startUi(coder);
    const answer = await openPandeck(port, await signIn(port));
    assert.equal(answer.status, status, error);
    assert.deepEqual(bodyOf(answer), { error }, error);
  }
  assert.equal(two.creates(), 0);
  assert.equal(noStatus.creates(), 0);
});

test("a list Coder answers incompletely is never read as 'no workspace': nothing is created", async () => {
  const shape = fakeCoder();
  const whole = shape.add(shape.users[0]!);
  for (const body of [
    {},
    { workspaces: [] },
    { workspaces: "x" },
    { workspaces: [], count: 1 },
    { workspaces: [{ id: "ws-9", name: "pandeck" }], count: 1 },
    { workspaces: [{ ...whole, owner_id: "" }], count: 1 },
  ]) {
    const coder = fakeCoder();
    coder.setListBody(body);
    const port = await startUi(coder);
    const answer = await openPandeck(port, await signIn(port));
    assert.equal(answer.status, 503, JSON.stringify(body));
    assert.deepEqual(bodyOf(answer), { error: "pandeck_unreachable" });
    assert.equal(coder.creates(), 0, JSON.stringify(body));
  }
});

test("a user with the email that Coder answers without an id stops the step: nothing is created", async () => {
  const coder = fakeCoder();
  coder.users.push({
    ...coder.users[0]!,
    id: undefined as unknown as string,
  });
  const port = await startUi(coder);
  const answer = await openPandeck(port, await signIn(port));
  assert.equal(answer.status, 503);
  assert.deepEqual(bodyOf(answer), { error: "pandeck_unreachable" });
  assert.equal(coder.creates(), 0);
});

test("a gateway user whose email another gateway user holds is refused before Coder is asked; /api/me never checks it", async () => {
  const coder = fakeCoder();
  coder.add(coder.users[1]!);
  const reads = { uniqueEmail: 0 };
  const port = await startUi(coder, true, { emailShared: "u2", reads });
  const session = await signIn(port, "subject-2");
  await request(port, "/api/me", { headers: { cookie: session } });
  assert.equal(reads.uniqueEmail, 0);
  const answer = await openPandeck(port, session, "u2");
  assert.equal(reads.uniqueEmail, 1);
  assert.equal(answer.status, 409);
  assert.deepEqual(bodyOf(answer), { error: "pandeck_no_account" });
  assert.deepEqual(coder.calls, []);
  assert.ok(logs.includes("ui pandeck: refused (no_unique_email) user=u2"));
});

test("a users port without uniqueEmail never opens Pandeck", async () => {
  const coder = fakeCoder();
  coder.add(coder.users[0]!);
  const port = await startUi(coder, true, { noUniqueEmail: true });
  const answer = await openPandeck(port, await signIn(port));
  assert.equal(answer.status, 409);
  assert.deepEqual(bodyOf(answer), { error: "pandeck_no_account" });
  assert.deepEqual(coder.calls, []);
});
