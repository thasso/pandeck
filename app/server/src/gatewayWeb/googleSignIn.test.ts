/**
 * "Connect Google" on the gateway page (Task-1573): the connect start,
 * `/auth/google/callback`, the status and the clear over a fake
 * `GatewayWebIntegrations`. The start's gate and authorize URL (AC3: every
 * parameter compared with its literal, the D-S1 scopes, `login_hint` only as
 * the user's Google subject the users port answers, never an email), the
 * callback's one-use state bound to its cookie and its user, every fixed
 * `?google=` code (AC4, AC6's page half), the separation from "Sign in with
 * Slack" both ways, the status's GRANTED areas from the record's scope
 * (AC10, with the partial-grant fixture), and that no code, state, email or
 * provider text reaches a log line, a refusal or a redirect (AC11). Every
 * value is fake.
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
  EMAIL,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import {
  FAKE_GOOGLE_CLIENT,
  FAKE_GOOGLE_CODE,
  FAKE_GOOGLE_EMAIL,
  FAKE_GOOGLE_SUB,
} from "../test/googleOAuthFake.ts";
import { FAKE_SLACK_CLIENT, FAKE_SLACK_CODE } from "../test/slackFake.ts";
import type { GatewayWebAccounts } from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import type { GooglePreset, SlackPreset } from "./config.ts";
import {
  IntegrationsRefusal,
  type GatewayWebGoogleStatus,
  type GatewayWebIntegrations,
  type IntegrationsRefusalCode,
} from "./integrations.ts";
import { PENDING_TTL_MS } from "./sessions.ts";
import { startGatewayWeb } from "./server.ts";

const GOOGLE_COOKIE = "__Host-pgw_google";
const SLACK_COOKIE = "__Host-pgw_slack";
const CALLBACK = `${PUBLIC_ORIGIN}/auth/google/callback`;
const SLACK_CALLBACK = `${PUBLIC_ORIGIN}/auth/slack/callback`;
/** D-S1, in that order: the config's default list (Drive's full scope, Task-1713). */
const D_S1_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/meetings.space.readonly",
];
const PROVIDER_TEXT = "FAKE_GOOGLE_PROVIDER_TEXT_SENTINEL";
/** AC10's partial-grant fixture: Drive and Calendar only. */
const PARTIAL_SCOPE =
  "openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/calendar.readonly";

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: edgeTls.caCertPem, keepAlive: true });
let issuer: FakeIssuer;
let distDir: string;
const logs: string[] = [];
const answers: Answer[] = [];
const open: { close(): Promise<void> | void }[] = [];

interface Answer {
  path: string;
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
            path,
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

function setCookie(answer: Answer, name: string): string | undefined {
  return (answer.headers["set-cookie"] ?? []).find((line) =>
    line.startsWith(`${name}=`),
  );
}

function cookieValue(answer: Answer, name: string): string | undefined {
  return setCookie(answer, name)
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

type Provider = "google" | "slack";
const COOKIE: Record<Provider, string> = {
  google: GOOGLE_COOKIE,
  slack: SLACK_COOKIE,
};

function post(
  port: number,
  path: string,
  session: string | undefined,
  headers: Record<string, string> = MUTATION,
): Promise<Answer> {
  return request(port, path, {
    method: "POST",
    headers: {
      ...headers,
      ...(session ? { cookie: session } : {}),
      "content-type": "application/json",
    },
    body: "{}",
  });
}

/** POSTs a connect start with the given headers (default: the gate's). */
function start(
  port: number,
  session: string | undefined,
  headers: Record<string, string> = MUTATION,
  provider: Provider = "google",
): Promise<Answer> {
  return post(port, `/api/integrations/${provider}/connect`, session, headers);
}

/** A started connect: the state, the browser's pending cookie pair. */
async function started(
  port: number,
  session: string,
  provider: Provider = "google",
) {
  const answer = await start(port, session, MUTATION, provider);
  assert.equal(answer.status, 200);
  const url = new URL(
    (JSON.parse(answer.body) as { authorizeUrl: string }).authorizeUrl,
  );
  const state = url.searchParams.get("state")!;
  const value = cookieValue(answer, COOKIE[provider])!;
  const pending = `${COOKIE[provider]}=${value}`;
  return { answer, url, state, value, pending };
}

function callback(
  port: number,
  query: Record<string, string>,
  cookies: (string | undefined)[],
  provider: Provider = "google",
): Promise<Answer> {
  const cookie = cookies.filter((c) => c !== undefined).join("; ");
  return request(
    port,
    `/auth/${provider}/callback?${new URLSearchParams(query).toString()}`,
    cookie === "" ? {} : { headers: { cookie } },
  );
}

/** The callback's 303: its location, and that it cleared its cookie. */
function redirected(answer: Answer, provider: Provider = "google"): string {
  assert.equal(answer.status, 303);
  assert.equal(answer.headers["cache-control"], "no-store");
  const cleared = setCookie(answer, COOKIE[provider]);
  assert.ok(cleared, "the pending cookie is cleared");
  assert.match(
    cleared,
    new RegExp(`^${COOKIE[provider]}=; Path=/; .*Max-Age=0$`),
  );
  return answer.headers.location!;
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

const NO_CLIENTS = {} as GatewayWebClients;

/** A fake seam: every call recorded, answered as told. */
function fakeIntegrations() {
  const calls: { op: string; userId: string; request?: unknown }[] = [];
  let refusal: IntegrationsRefusalCode | Error | undefined;
  let status: GatewayWebGoogleStatus = { connected: false };
  const fail = () => {
    if (refusal instanceof Error) throw refusal;
    if (refusal) throw new IntegrationsRefusal(refusal);
  };
  const integrations: GatewayWebIntegrations = {
    status: () => Promise.resolve({ connected: false, connectWith: "token" }),
    set: () => Promise.reject(new Error("unused")),
    clear: () => Promise.resolve(),
    connect: () => Promise.reject(new Error("unused")),
    slackStatus: () => Promise.resolve({ connected: false }),
    connectSlack: async (userId, request) => {
      calls.push({ op: "connectSlack", userId, request });
    },
    setSlackToken: () => Promise.reject(new Error("unused")),
    clearSlack: () => Promise.resolve(),
    githubStatus: () => Promise.reject(new Error("unused")),
    connectGithub: () => Promise.reject(new Error("unused")),
    clearGithub: () => Promise.reject(new Error("unused")),
    checkGithub: () => Promise.reject(new Error("unused")),
    githubPatStatus: () => Promise.reject(new Error("unused")),
    setGithubPat: () => Promise.reject(new Error("unused")),
    clearGithubPat: () => Promise.reject(new Error("unused")),
    forgejoStatus: () => Promise.reject(new Error("unused")),
    setForgejo: () => Promise.reject(new Error("unused")),
    clearForgejo: () => Promise.reject(new Error("unused")),
    apiKeyStatus: () => Promise.reject(new Error("unused")),
    setApiKey: () => Promise.reject(new Error("unused")),
    clearApiKey: () => Promise.reject(new Error("unused")),
    googleStatus: async (userId) => {
      calls.push({ op: "googleStatus", userId });
      fail();
      return status;
    },
    connectGoogle: async (userId, request) => {
      calls.push({ op: "connectGoogle", userId, request });
      fail();
    },
    clearGoogle: async (userId) => {
      calls.push({ op: "clearGoogle", userId });
      fail();
    },
  };
  return {
    integrations,
    calls,
    refuse: (code: IntegrationsRefusalCode | Error | undefined) =>
      (refusal = code),
    answer: (next: GatewayWebGoogleStatus) => (status = next),
  };
}

/**
 * The users port: u1 signed in with Google (its subject is the hint), u2
 * with another issuer (no hint); `throws` makes every read fail.
 */
function fakeUsers() {
  const users = {
    throws: false,
    reads: [] as string[],
  };
  return {
    users,
    port: {
      signIn: ({ subject }: { subject: string }) => ({
        userId: subject === "subject-2" ? "u2" : "u1",
        outcome: "existing" as const,
      }),
      user: (id: string) => {
        users.reads.push(id);
        if (users.throws) throw new Error("registry unavailable");
        return id === "u1"
          ? {
              id,
              label: FAKE_GOOGLE_EMAIL,
              email: FAKE_GOOGLE_EMAIL,
              googleSubject: FAKE_GOOGLE_SUB,
            }
          : { id, label: EMAIL, email: EMAIL };
      },
    },
  };
}

async function startUi(
  options: {
    google?: GooglePreset | null;
    slack?: SlackPreset;
    now?: () => number;
  } = {},
) {
  const fake = fakeIntegrations();
  const users = fakeUsers();
  const google =
    options.google === undefined
      ? { clientId: FAKE_GOOGLE_CLIENT.clientId, scopes: D_S1_SCOPES }
      : options.google;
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
      ...(google ? { google } : {}),
      ...(options.slack ? { slack: options.slack } : {}),
    },
    users: users.port,
    accounts: NO_ACCOUNTS,
    integrations: fake.integrations,
    clients: NO_CLIENTS,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    log: (line) => logs.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
    ...(options.now ? { now: options.now } : {}),
  });
  open.push(web);
  return { port: web.port, fake, users: users.users };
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
  // AC11: neither code, nor Google's text, reached an answer; no code,
  // provider text, email or Google subject reached a log line.
  const secrets = [FAKE_GOOGLE_CODE, FAKE_SLACK_CODE, PROVIDER_TEXT];
  for (const answer of answers)
    for (const secret of secrets)
      assert.ok(
        !answer.body.includes(secret) &&
          !JSON.stringify(answer.headers).includes(secret),
        `an answer leaked: ${answer.path}`,
      );
  for (const line of logs)
    for (const secret of [
      ...secrets,
      FAKE_GOOGLE_EMAIL,
      EMAIL,
      FAKE_GOOGLE_SUB,
      "@",
    ])
      assert.ok(!line.includes(secret), `a log line leaked: ${line}`);
  // Every line the Google flow wrote is one of the fixed shapes.
  for (const line of logs.filter((l) => l.includes("google")))
    assert.match(
      line,
      /^ui (google connect: (started|ok|failed \([a-z_]+\)|refused, busy)|integration google: cleared)( user=u[0-9])?$/,
      line,
    );
});

// --- without google.clientId ------------------------------------------------

test("without google.clientId the Google routes are 404 and status answers offered:false without the adapter", async () => {
  for (const google of [null, { scopes: D_S1_SCOPES }]) {
    const { port, fake } = await startUi({ google });
    const session = await signIn(port);
    const status = await request(port, "/api/integrations/google", {
      headers: { cookie: session },
    });
    assert.equal(status.status, 200);
    assert.deepEqual(JSON.parse(status.body), {
      offered: false,
      connected: false,
    });
    const none = await start(port, session);
    assert.equal(none.status, 404);
    assert.equal(setCookie(none, GOOGLE_COOKIE), undefined);
    assert.equal(
      (await post(port, "/api/integrations/google/clear", session)).status,
      404,
    );
    const back = await callback(port, { code: FAKE_GOOGLE_CODE, state: "x" }, [
      session,
    ]);
    assert.equal(back.status, 404);
    assert.equal(back.headers.location, undefined);
    assert.deepEqual(fake.calls, []);
  }
});

// --- the start (AC3) --------------------------------------------------------

test("the start needs Origin, the header and a session, and is 404 by GET", async () => {
  const { port } = await startUi();
  const session = await signIn(port);
  for (const headers of [
    { "x-gateway-ui": "1" },
    { origin: "https://evil.test", "x-gateway-ui": "1" },
    { origin: PUBLIC_ORIGIN },
  ]) {
    const refused = await start(port, session, headers);
    assert.equal(refused.status, 403);
    assert.equal(setCookie(refused, GOOGLE_COOKIE), undefined);
  }
  const signedOut = await start(port, undefined);
  assert.equal(signedOut.status, 401);
  assert.equal(setCookie(signedOut, GOOGLE_COOKIE), undefined);
  const byGet = await request(port, "/api/integrations/google/connect", {
    headers: { cookie: session },
  });
  assert.equal(byGet.status, 404);
  for (const path of [
    "/api/integrations/google",
    "/api/integrations/google/clear",
  ])
    assert.equal(
      (await request(port, path, { headers: { cookie: "x=1" } })).status,
      401,
    );
});

test("AC3: the authorize URL carries exactly the literal parameters, the D-S1 scopes and the Google subject as login_hint", async () => {
  const { port, users } = await startUi();
  const session = await signIn(port);
  const first = await started(port, session);
  assert.equal(first.answer.headers["cache-control"], "no-store");
  assert.equal(
    `${first.url.origin}${first.url.pathname}`,
    "https://accounts.google.com/o/oauth2/v2/auth",
  );
  assert.deepEqual([...first.url.searchParams.keys()].sort(), [
    "access_type",
    "client_id",
    "include_granted_scopes",
    "login_hint",
    "prompt",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
  ]);
  const param = (name: string) => first.url.searchParams.get(name);
  assert.equal(param("client_id"), FAKE_GOOGLE_CLIENT.clientId);
  assert.equal(param("redirect_uri"), CALLBACK);
  assert.equal(param("response_type"), "code");
  assert.equal(
    param("scope"),
    "openid email profile https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/meetings.space.readonly",
  );
  assert.equal(param("access_type"), "offline");
  assert.equal(param("prompt"), "consent");
  assert.equal(param("include_granted_scopes"), "true");
  assert.equal(param("login_hint"), FAKE_GOOGLE_SUB);
  // 32 random bytes, base64url.
  assert.match(first.state, /^[A-Za-z0-9_-]{43}$/);
  // Never an email, anywhere in the URL.
  assert.ok(!first.url.href.includes("@"));
  assert.ok(!first.url.href.includes(encodeURIComponent("@")));
  assert.ok(!first.url.href.includes(FAKE_GOOGLE_EMAIL));
  // The hint came from the users port for the session's user.
  assert.ok(users.reads.includes("u1"));
  assert.match(
    setCookie(first.answer, GOOGLE_COOKIE)!,
    /^__Host-pgw_google=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
  );
  assert.notEqual(first.value, first.state);
  assert.ok(logs.includes("ui google connect: started user=u1"));
  for (const line of logs)
    for (const value of [first.state, first.value])
      assert.ok(!line.includes(value), line);
});

test("AC3: no login_hint for a user of another issuer, nor when the users port cannot answer", async () => {
  const { port, users } = await startUi();
  const other = await signIn(port, "subject-2");
  const { url } = await started(port, other);
  assert.equal(url.searchParams.get("login_hint"), null);
  assert.ok(!url.href.includes("@"));
  const session = await signIn(port);
  users.throws = true;
  const unread = await started(port, session);
  assert.equal(unread.url.searchParams.get("login_hint"), null);
  // Everything else is unchanged.
  assert.equal(unread.url.searchParams.get("prompt"), "consent");
  assert.equal(unread.url.searchParams.get("access_type"), "offline");
});

test("a configured scope list is asked for as given", async () => {
  const { port } = await startUi({
    google: {
      clientId: FAKE_GOOGLE_CLIENT.clientId,
      scopes: [
        "openid",
        "email",
        "https://www.googleapis.com/auth/drive.readonly",
      ],
    },
  });
  const session = await signIn(port);
  const { url } = await started(port, session);
  assert.equal(
    url.searchParams.get("scope"),
    "openid email https://www.googleapis.com/auth/drive.readonly",
  );
});

test("a full pending table refuses the start with 503 and no cookie", async () => {
  const { port } = await startUi();
  const session = await signIn(port);
  for (let i = 0; i < 256; i++) await started(port, session);
  const full = await start(port, session);
  assert.equal(full.status, 503);
  assert.deepEqual(JSON.parse(full.body), { error: "unavailable" });
  assert.equal(setCookie(full, GOOGLE_COOKIE), undefined);
  assert.ok(logs.includes("ui google connect: refused, busy user=u1"));
});

// --- the callback (AC4) -----------------------------------------------------

test("the callback connects with exactly the code and the public-origin redirect URI, then goes to / once", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const { state, pending } = await started(port, session);
  const done = await callback(port, { code: FAKE_GOOGLE_CODE, state }, [
    session,
    pending,
  ]);
  assert.equal(redirected(done), "/");
  // No subject from the page: the edge reads it from the registry.
  assert.deepEqual(fake.calls, [
    {
      op: "connectGoogle",
      userId: "u1",
      request: { code: FAKE_GOOGLE_CODE, redirectUri: CALLBACK },
    },
  ]);
  assert.ok(logs.includes("ui google connect: ok user=u1"));
  const replay = await callback(port, { code: FAKE_GOOGLE_CODE, state }, [
    session,
    pending,
  ]);
  assert.equal(redirected(replay), "/?google=failed");
  assert.equal(fake.calls.length, 1);
});

test("the state is bound to its cookie and its user: another start's cookie, no cookie or another user fails without a connect", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const other = await signIn(port, "subject-2");
  const a = await started(port, session);
  const b = await started(port, session);
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: a.state }, [
        session,
        b.pending,
      ]),
    ),
    "/?google=failed",
  );
  // The state is spent.
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: a.state }, [
        session,
        a.pending,
      ]),
    ),
    "/?google=failed",
  );
  // No cookie: expired.
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: b.state }, [
        session,
      ]),
    ),
    "/?google=expired",
  );
  // Another user's session with this user's start.
  const d = await started(port, session);
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: d.state }, [
        other,
        d.pending,
      ]),
    ),
    "/?google=failed",
  );
  assert.deepEqual(fake.calls, []);
  assert.ok(logs.includes("ui google connect: failed (state) user=u2"));
});

test("signed out, the callback answers signed_out and still spends the state", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const { state, pending } = await started(port, session);
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state }, [pending]),
    ),
    "/?google=signed_out",
  );
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state }, [
        session,
        pending,
      ]),
    ),
    "/?google=failed",
  );
  assert.deepEqual(fake.calls, []);
});

test("a start older than ten minutes is expired", async () => {
  let skew = 0;
  const { port, fake } = await startUi({ now: () => Date.now() + skew });
  const session = await signIn(port);
  const { state, pending } = await started(port, session);
  skew = PENDING_TTL_MS;
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state }, [
        session,
        pending,
      ]),
    ),
    "/?google=expired",
  );
  assert.deepEqual(fake.calls, []);
});

test("Google's error answers denied or failed and its text goes nowhere; a missing or malformed code fails", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const cases: [Record<string, string>, string][] = [
    [{ error: "access_denied" }, "/?google=denied"],
    [{ error: PROVIDER_TEXT }, "/?google=failed"],
    [
      {
        error: PROVIDER_TEXT,
        error_description: PROVIDER_TEXT,
        code: FAKE_GOOGLE_CODE,
      },
      "/?google=failed",
    ],
    [{}, "/?google=failed"],
    [{ code: "" }, "/?google=failed"],
    [{ code: `${FAKE_GOOGLE_CODE} x` }, "/?google=failed"],
    [{ code: "x".repeat(8_193) }, "/?google=failed"],
  ];
  for (const [query, location] of cases) {
    const { state, pending } = await started(port, session);
    assert.equal(
      redirected(await callback(port, { ...query, state }, [session, pending])),
      location,
      JSON.stringify(query),
    );
  }
  assert.deepEqual(fake.calls, []);
  assert.ok(logs.includes("ui google connect: failed (denied) user=u1"));
});

test("AC4/AC6: each connect refusal maps to its fixed ?google= code; anything else thrown is failed", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const cases: [IntegrationsRefusalCode | Error, string][] = [
    // Another Google account than the one the user signs in with.
    ["integration_account_mismatch", "account_mismatch"],
    ["integration_not_configured", "not_configured"],
    // Userinfo 401/403, invalid_grant, an unusable answer: failed.
    ["integration_rejected", "failed"],
    // Userinfo or the token endpoint 5xx, a deadline: unavailable.
    ["integration_unreachable", "unavailable"],
    ["vault_locked", "unavailable"],
    ["vault_unavailable", "unavailable"],
    ["integration_busy", "failed"],
    ["integration_team_mismatch", "failed"],
    [new Error(PROVIDER_TEXT), "failed"],
  ];
  for (const [refusal, code] of cases) {
    fake.refuse(refusal);
    const { state, pending } = await started(port, session);
    assert.equal(
      redirected(
        await callback(port, { code: FAKE_GOOGLE_CODE, state }, [
          session,
          pending,
        ]),
      ),
      `/?google=${code}`,
    );
    assert.ok(
      logs.includes(`ui google connect: failed (${code}) user=u1`),
      code,
    );
  }
  assert.equal(fake.calls.length, cases.length);
});

// --- provider separation ----------------------------------------------------

const SLACK: SlackPreset = {
  clientId: FAKE_SLACK_CLIENT.clientId,
  userScopes: ["search:read"],
};

test("a Slack state never completes on the Google callback, nor a Google state on Slack's; each flow still completes", async () => {
  const { port, fake } = await startUi({ slack: SLACK });
  const session = await signIn(port);
  const s = await started(port, session, "slack");
  const g = await started(port, session, "google");
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: s.state }, [
        session,
        s.pending,
      ]),
    ),
    "/?google=expired",
  );
  assert.equal(
    redirected(
      await callback(
        port,
        { code: FAKE_SLACK_CODE, state: g.state },
        [session, `${SLACK_COOKIE}=${g.value}`],
        "slack",
      ),
      "slack",
    ),
    "/?slack=failed",
  );
  assert.deepEqual(fake.calls, []);
  assert.equal(
    redirected(
      await callback(port, { code: FAKE_GOOGLE_CODE, state: g.state }, [
        session,
        g.pending,
      ]),
    ),
    "/",
  );
  assert.equal(
    redirected(
      await callback(
        port,
        { code: FAKE_SLACK_CODE, state: s.state },
        [session, s.pending],
        "slack",
      ),
      "slack",
    ),
    "/",
  );
  assert.deepEqual(fake.calls, [
    {
      op: "connectGoogle",
      userId: "u1",
      request: { code: FAKE_GOOGLE_CODE, redirectUri: CALLBACK },
    },
    {
      op: "connectSlack",
      userId: "u1",
      request: { code: FAKE_SLACK_CODE, redirectUri: SLACK_CALLBACK },
    },
  ]);
});

// --- status and clear (AC10) ------------------------------------------------

test("AC10: status shows the email and the GRANTED areas from the record's scope, and each problem", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const read = async () => {
    const answer = await request(port, "/api/integrations/google", {
      headers: { cookie: session },
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["cache-control"], "no-store");
    return JSON.parse(answer.body) as unknown;
  };
  assert.deepEqual(await read(), { offered: true, connected: false });
  // The partial-grant fixture: Drive and Calendar, not Gmail or Meet,
  // although the connect asked for all four.
  fake.answer({
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: PARTIAL_SCOPE,
  });
  assert.deepEqual(await read(), {
    offered: true,
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    granted: ["drive", "calendar"],
  });
  // The full grant; gmail.readonly also counts as Gmail.
  fake.answer({
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: D_S1_SCOPES.join(" "),
  });
  assert.deepEqual((await read()) as { granted: string[] }, {
    offered: true,
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    granted: ["gmail", "drive", "calendar", "meet"],
  });
  fake.answer({
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
  });
  assert.deepEqual(await read(), {
    offered: true,
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    granted: ["gmail"],
  });
  // Identity only: nothing granted; the scope string itself never leaves.
  fake.answer({
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: "openid email",
  });
  const identityOnly = await read();
  assert.deepEqual(identityOnly, {
    offered: true,
    connected: true,
    email: FAKE_GOOGLE_EMAIL,
    granted: [],
  });
  assert.ok(!JSON.stringify(identityOnly).includes("openid"));
  for (const problem of [
    "vault_locked",
    "vault_unavailable",
    "invalid",
    "rejected",
  ] as const) {
    fake.answer({ connected: false, problem });
    assert.deepEqual(await read(), {
      offered: true,
      connected: false,
      problem,
    });
  }
  // An email the page could not show safely is dropped.
  fake.answer({
    connected: true,
    email: "fake‮@example.test",
    scope: PARTIAL_SCOPE,
  });
  assert.deepEqual(await read(), {
    offered: true,
    connected: true,
    granted: ["drive", "calendar"],
  });
  assert.ok(fake.calls.every((call) => call.userId === "u1"));
  fake.refuse("vault_locked");
  const refused = await request(port, "/api/integrations/google", {
    headers: { cookie: session },
  });
  assert.equal(refused.status, 503);
  assert.deepEqual(JSON.parse(refused.body), { error: "vault_locked" });
});

test("clear answers 204 behind the gate and logs the fixed line; a busy slot is 409", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const forbidden = await post(
    port,
    "/api/integrations/google/clear",
    session,
    { "x-gateway-ui": "1" },
  );
  assert.equal(forbidden.status, 403);
  assert.deepEqual(fake.calls, []);
  const cleared = await post(port, "/api/integrations/google/clear", session);
  assert.equal(cleared.status, 204);
  assert.deepEqual(fake.calls, [{ op: "clearGoogle", userId: "u1" }]);
  assert.ok(logs.includes("ui integration google: cleared user=u1"));
  fake.refuse("integration_busy");
  const busy = await post(port, "/api/integrations/google/clear", session);
  assert.equal(busy.status, 409);
  assert.deepEqual(JSON.parse(busy.body), { error: "integration_busy" });
  // Other methods and paths under the Google prefix are 404.
  assert.equal(
    (await post(port, "/api/integrations/google", session)).status,
    404,
  );
  assert.equal(
    (await post(port, "/api/integrations/google/other", session)).status,
    404,
  );
});

test("AC11: the state appears only in its start's authorize URL: in no other answer, header, redirect or log line", async () => {
  const { port, fake } = await startUi();
  const session = await signIn(port);
  const from = answers.length;
  const fromLog = logs.length;
  const states: string[] = [];
  const ok = await started(port, session);
  states.push(ok.state);
  await callback(port, { code: FAKE_GOOGLE_CODE, state: ok.state }, [
    session,
    ok.pending,
  ]);
  await callback(port, { code: FAKE_GOOGLE_CODE, state: ok.state }, [
    session,
    ok.pending,
  ]);
  fake.refuse("integration_account_mismatch");
  const refused = await started(port, session);
  states.push(refused.state);
  await callback(port, { code: FAKE_GOOGLE_CODE, state: refused.state }, [
    session,
    refused.pending,
  ]);
  const denied = await started(port, session);
  states.push(denied.state);
  await callback(port, { error: "access_denied", state: denied.state }, [
    session,
    denied.pending,
  ]);
  const later = answers.slice(from);
  for (const state of states) {
    const carrying = later.filter(
      (answer) =>
        answer.body.includes(state) ||
        JSON.stringify(answer.headers).includes(state),
    );
    assert.equal(carrying.length, 1);
    const url = new URL(
      (JSON.parse(carrying[0]!.body) as { authorizeUrl: string }).authorizeUrl,
    );
    assert.equal(url.searchParams.get("state"), state);
    for (const line of logs.slice(fromLog))
      assert.ok(!line.includes(state), line);
  }
  // No redirect back to the page carries anything but its fixed code.
  for (const answer of later)
    if (answer.status === 303)
      assert.match(
        answer.headers.location!,
        /^\/(\?google=[a-z_]+)?$/,
        answer.headers.location,
      );
});
