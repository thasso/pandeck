/**
 * The vault's Google OAuth record in process (Task-1573, Task-1458 plan v02
 * PR1 AC5-AC8, AC11): the exact requests on the wire (TLS name, `Host`, form
 * body, Bearer), the token endpoint's and userinfo's separate
 * classifications, every fail-closed shape of the exchange, the refresh and
 * userinfo, the identity binding, the stored record and its access view, a
 * refresh without rotation, and a scan of every vault log line. Against the
 * loopback fake (`test/googleOAuthFake.ts`); an injected clock; every value
 * fake.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type net from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  FAKE_GOOGLE_CLIENT,
  FAKE_GOOGLE_CODE,
  FAKE_GOOGLE_EMAIL,
  FAKE_GOOGLE_ERROR_TEXT,
  FAKE_GOOGLE_REDIRECT,
  FAKE_GOOGLE_SCOPE,
  FAKE_GOOGLE_SUB,
  FAKE_GOOGLE_TOKENS,
  fakeUserinfo,
  googleJson,
  startGoogleOAuthFake,
  type GoogleOAuthFake,
  type GoogleOAuthResponder,
} from "../test/googleOAuthFake.ts";
import type { IntegrationClients } from "./integrationClients.ts";
import {
  exchangeGoogleCode,
  googleUserinfo,
  refreshGoogle,
} from "./vaultGoogle.ts";
import {
  createVaultIntegrations,
  type VaultIntegrationOptions,
} from "./vaultIntegrations.ts";
import { INTEGRATION_FILE, integrationDirId } from "./vaultMethods.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const root = mkdtempSync(join(tmpdir(), "vault-google-"));
let google: GoogleOAuthFake;
/** Every vault log line any test here produced (AC11). */
const allLines: string[] = [];

beforeAll(async () => {
  google = await startGoogleOAuthFake();
});
afterEach(() => {
  google.reset();
});
afterAll(async () => {
  await google.close();
  rmSync(root, { recursive: true, force: true });
});

const STORED_REFRESH = FAKE_GOOGLE_TOKENS.storedRefresh;
/** `expires_in` less four minutes: inside the five-minute refresh margin. */
const DUE_MS = (3599 - 4 * 60) * 1000;
const ERROR_BODY = (error: string) => ({
  error,
  error_description: FAKE_GOOGLE_ERROR_TEXT,
});

function harness(
  dir = mkdtempSync(join(root, "v-")),
  options: Partial<VaultIntegrationOptions> = {},
) {
  const clock = { now: 1_000_000_000 };
  const lines: string[] = [];
  const clients: IntegrationClients = { google: FAKE_GOOGLE_CLIENT };
  const port = createVaultIntegrations(
    {
      stateDir: dir,
      clients,
      googleEndpoint: google.endpoint,
      ...options,
    },
    (line) => {
      lines.push(line);
      allLines.push(line);
    },
    () => clock.now,
  );
  const file = join(
    dir,
    "accounts",
    integrationDirId("u1", "google"),
    INTEGRATION_FILE,
  );
  return {
    dir,
    clock,
    lines,
    port,
    file,
    bytes: (): string => readFileSync(file, "utf8"),
    stored: (): Record<string, unknown> =>
      JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>,
    connect: (subject?: string) =>
      port.integrationConnect("u1", "google", {
        code: FAKE_GOOGLE_CODE,
        redirectUri: FAKE_GOOGLE_REDIRECT,
        ...(subject !== undefined ? { subject } : {}),
      }),
    get: () => port.integrationGet("u1", "google"),
  };
}

/** The access view's fields, from a get's answer. */
function view(record: IntegrationRecord): Record<string, unknown> {
  assert.equal(record.ok, true, JSON.stringify(record));
  return JSON.parse((record as { credential: string }).credential) as Record<
    string,
    unknown
  >;
}

/** A token answer as the default exchange gives one, with `change`. */
function exchangeAnswer(
  change: Record<string, unknown> = {},
): GoogleOAuthResponder {
  return googleJson(200, {
    access_token: FAKE_GOOGLE_TOKENS.scriptedAccess,
    expires_in: 3599,
    refresh_token: FAKE_GOOGLE_TOKENS.scriptedRefresh,
    scope: FAKE_GOOGLE_SCOPE,
    token_type: "Bearer",
    ...change,
  });
}

/** A refresh answer: no refresh token unless `change` adds one. */
function refreshAnswer(
  change: Record<string, unknown> = {},
): GoogleOAuthResponder {
  return googleJson(200, {
    access_token: FAKE_GOOGLE_TOKENS.refreshedAccess,
    expires_in: 3599,
    scope: FAKE_GOOGLE_SCOPE,
    token_type: "Bearer",
    ...change,
  });
}

/** A port on loopback nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const exchange = () =>
  exchangeGoogleCode(
    FAKE_GOOGLE_CLIENT,
    { code: FAKE_GOOGLE_CODE, redirectUri: FAKE_GOOGLE_REDIRECT },
    google.endpoint,
  );
const refresh = () =>
  refreshGoogle(FAKE_GOOGLE_CLIENT, STORED_REFRESH, google.endpoint);

// --- the wire ---------------------------------------------------------------

test("the exchange, a refresh and userinfo go to Google's fixed hosts with exactly these requests", async () => {
  const exchanged = await exchange();
  assert.equal(exchanged.kind, "ok", JSON.stringify(exchanged));
  const [sent] = google.on("token");
  assert.equal(sent!.method, "POST");
  assert.equal(sent!.path, "/token");
  assert.equal(sent!.servername, "oauth2.googleapis.com");
  assert.equal(sent!.headers.host, "oauth2.googleapis.com");
  assert.equal(
    sent!.headers["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.equal(sent!.headers.authorization, undefined);
  assert.deepEqual(sent!.form, {
    grant_type: "authorization_code",
    client_id: FAKE_GOOGLE_CLIENT.clientId,
    client_secret: FAKE_GOOGLE_CLIENT.clientSecret,
    code: FAKE_GOOGLE_CODE,
    redirect_uri: FAKE_GOOGLE_REDIRECT,
  });
  assert.deepEqual(exchanged, {
    kind: "ok",
    tokens: {
      accessToken: google.issuedAccess.at(-1),
      refreshToken: google.issuedRefresh.at(-1),
      expiresInS: 3599,
      scope: FAKE_GOOGLE_SCOPE,
    },
  });

  const refreshed = await refresh();
  assert.equal(refreshed.kind, "ok", JSON.stringify(refreshed));
  assert.deepEqual(google.on("token").at(-1)!.form, {
    grant_type: "refresh_token",
    client_id: FAKE_GOOGLE_CLIENT.clientId,
    client_secret: FAKE_GOOGLE_CLIENT.clientSecret,
    refresh_token: STORED_REFRESH,
  });

  const identity = await googleUserinfo(FAKE_GOOGLE_TOKENS.probeAccess, {
    ...google.endpoint,
  });
  assert.deepEqual(identity, {
    kind: "ok",
    subject: FAKE_GOOGLE_SUB,
    email: FAKE_GOOGLE_EMAIL,
  });
  const [asked] = google.on("userinfo");
  assert.equal(asked!.method, "GET");
  assert.equal(asked!.path, "/v1/userinfo", "no query string");
  assert.equal(asked!.servername, "openidconnect.googleapis.com");
  assert.equal(asked!.headers.host, "openidconnect.googleapis.com");
  assert.equal(
    asked!.headers.authorization,
    `Bearer ${FAKE_GOOGLE_TOKENS.probeAccess}`,
  );
  assert.equal(asked!.body, "");
  assert.equal(google.on("other").length, 0);
});

// --- the token endpoint's classification (AC5, AC8) -------------------------

test("token endpoint: only HTTP 400 invalid_grant is rejected, any other 4xx the client refused, the rest unreachable", async () => {
  const cases: [GoogleOAuthResponder, unknown][] = [
    [googleJson(400, ERROR_BODY("invalid_grant")), { kind: "rejected" }],
    [googleJson(400, ERROR_BODY("invalid_request")), { kind: "clientRefused" }],
    [
      googleJson(400, ERROR_BODY("redirect_uri_mismatch")),
      { kind: "clientRefused" },
    ],
    [googleJson(401, ERROR_BODY("invalid_client")), { kind: "clientRefused" }],
    [
      googleJson(400, ERROR_BODY("unauthorized_client")),
      { kind: "clientRefused" },
    ],
    // `invalid_grant` counts only on a 400; text that is no JSON is no grant.
    [googleJson(401, ERROR_BODY("invalid_grant")), { kind: "clientRefused" }],
    [googleJson(400, "invalid_grant"), { kind: "clientRefused" }],
    [googleJson(403, {}), { kind: "clientRefused" }],
    [googleJson(302, {}), { kind: "unreachable", code: "redirect" }],
    [googleJson(429, ERROR_BODY("rate")), { kind: "unreachable", code: "429" }],
    [googleJson(500, {}), { kind: "unreachable", code: "500" }],
    [googleJson(503, {}), { kind: "unreachable", code: "503" }],
    [
      googleJson(200, "not json"),
      { kind: "unreachable", code: "bad_response" },
    ],
    [googleJson(200, "[1]"), { kind: "unreachable", code: "bad_response" }],
    [googleJson(204, ""), { kind: "unreachable", code: "bad_response" }],
  ];
  for (const call of [exchange, refresh])
    for (const [responder, expected] of cases) {
      google.token = responder;
      const result = await call();
      assert.deepEqual(result, expected, JSON.stringify(expected));
      assert.doesNotMatch(JSON.stringify(result), /SENTINEL|invalid_/);
    }
});

test("token endpoint: a deadline and a refused connection are unreachable", async () => {
  google.endpoint.timeoutMs = 200;
  const held = google.hold("token");
  const timed = exchange();
  await held.arrived;
  assert.deepEqual(await timed, { kind: "unreachable", code: "timeout" });
  held.release();
  const port = await closedPort();
  const nowhere = { ...google.endpoint, connect: { host: "127.0.0.1", port } };
  assert.deepEqual(
    await exchangeGoogleCode(
      FAKE_GOOGLE_CLIENT,
      { code: FAKE_GOOGLE_CODE, redirectUri: FAKE_GOOGLE_REDIRECT },
      nowhere,
    ),
    { kind: "unreachable", code: "ECONNREFUSED" },
  );
  assert.deepEqual(
    await refreshGoogle(FAKE_GOOGLE_CLIENT, STORED_REFRESH, nowhere),
    { kind: "unreachable", code: "ECONNREFUSED" },
  );
});

test("exchange: a missing refresh token is noRefreshToken; every other field out of shape is unusable", async () => {
  for (const missing of [
    { refresh_token: undefined },
    { refresh_token: null },
    { refresh_token: "" },
  ]) {
    google.token = exchangeAnswer(missing);
    assert.deepEqual(await exchange(), { kind: "noRefreshToken" });
  }
  const unusable: Record<string, unknown>[] = [
    { access_token: undefined },
    { access_token: "" },
    { access_token: "has space" },
    { access_token: "a".repeat(8193) },
    { access_token: 7 },
    { refresh_token: 7 },
    { refresh_token: "has space" },
    { refresh_token: "r".repeat(8193) },
    { expires_in: undefined },
    { expires_in: 0 },
    { expires_in: -1 },
    { expires_in: 1.5 },
    { expires_in: "3599" },
    { expires_in: 86_401 },
    { token_type: undefined },
    { token_type: "mac" },
    { token_type: 1 },
    { scope: undefined },
    { scope: 7 },
    { scope: "s".repeat(2049) },
  ];
  for (const change of unusable) {
    google.token = exchangeAnswer(change);
    assert.deepEqual(
      await exchange(),
      { kind: "unusable" },
      JSON.stringify(change).slice(0, 80),
    );
  }
  // The edges of the documented shape still pass.
  google.token = exchangeAnswer({
    token_type: "bearer",
    expires_in: 86_400,
    scope: "s".repeat(2048),
  });
  assert.equal((await exchange()).kind, "ok");
});

test("refresh: no refresh token and no scope are fine; a present field out of shape is unusable", async () => {
  google.token = refreshAnswer({ scope: undefined, token_type: undefined });
  assert.deepEqual(await refresh(), {
    kind: "ok",
    tokens: {
      accessToken: FAKE_GOOGLE_TOKENS.refreshedAccess,
      expiresInS: 3599,
      refreshToken: undefined,
      scope: undefined,
    },
  });
  for (const absent of [null, ""]) {
    google.token = refreshAnswer({ refresh_token: absent });
    const kept = await refresh();
    assert.equal(kept.kind === "ok" && kept.tokens.refreshToken, undefined);
  }
  google.token = refreshAnswer({
    refresh_token: FAKE_GOOGLE_TOKENS.newRefresh,
    scope: "openid email",
  });
  const rotated = await refresh();
  assert.equal(rotated.kind, "ok");
  assert.equal(
    rotated.kind === "ok" && rotated.tokens.refreshToken,
    FAKE_GOOGLE_TOKENS.newRefresh,
  );
  assert.equal(rotated.kind === "ok" && rotated.tokens.scope, "openid email");
  for (const change of [
    { access_token: undefined },
    { access_token: "has space" },
    { expires_in: undefined },
    { expires_in: 0 },
    { expires_in: 86_401 },
    { refresh_token: 7 },
    { refresh_token: "has space" },
    { scope: 7 },
    { scope: "s".repeat(2049) },
    { token_type: "mac" },
  ]) {
    google.token = refreshAnswer(change);
    assert.deepEqual(
      await refresh(),
      { kind: "unusable" },
      JSON.stringify(change),
    );
  }
});

// --- userinfo's classification (AC6) ---------------------------------------

test("userinfo: 401, 403 and other 4xx are rejected; 3xx, 429, 5xx, unreadable and the deadline unreachable", async () => {
  const cases: [GoogleOAuthResponder, unknown][] = [
    [googleJson(401, ERROR_BODY("invalid_token")), { kind: "rejected" }],
    [googleJson(403, ERROR_BODY("insufficient_scope")), { kind: "rejected" }],
    [googleJson(400, {}), { kind: "rejected" }],
    [googleJson(302, {}), { kind: "unreachable", code: "redirect" }],
    [googleJson(429, {}), { kind: "unreachable", code: "429" }],
    [googleJson(500, {}), { kind: "unreachable", code: "500" }],
    [googleJson(503, {}), { kind: "unreachable", code: "503" }],
    [googleJson(200, "<html>"), { kind: "unreachable", code: "bad_response" }],
  ];
  for (const [responder, expected] of cases) {
    google.userinfo = responder;
    assert.deepEqual(
      await googleUserinfo(FAKE_GOOGLE_TOKENS.probeAccess, google.endpoint),
      expected,
      JSON.stringify(expected),
    );
  }
  google.endpoint.timeoutMs = 200;
  const held = google.hold("userinfo");
  const timed = googleUserinfo(FAKE_GOOGLE_TOKENS.probeAccess, google.endpoint);
  await held.arrived;
  assert.deepEqual(await timed, { kind: "unreachable", code: "timeout" });
  held.release();
});

test("userinfo: a sub, an address and email_verified the boolean true, else unusable", async () => {
  for (const change of [
    { email_verified: false },
    { email_verified: "true" },
    { email_verified: undefined },
    { sub: undefined },
    { sub: 42 },
    { sub: "" },
    { sub: "s".repeat(256) },
    { email: undefined },
    { email: "" },
    { email: "no-at-sign" },
    { email: `${"e".repeat(310)}@example.test` },
  ]) {
    google.userinfo = googleJson(200, fakeUserinfo(change));
    assert.deepEqual(
      await googleUserinfo(FAKE_GOOGLE_TOKENS.probeAccess, google.endpoint),
      { kind: "unusable" },
      JSON.stringify(change),
    );
  }
});

// --- connect: exchange, then userinfo, then the subject (AC6, AC7) ----------

test("connect stores the record field by field; the view never holds the refresh token", async () => {
  const h = harness();
  assert.deepEqual(await h.connect(FAKE_GOOGLE_SUB), {
    ok: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: FAKE_GOOGLE_SCOPE,
  });
  // Exchange, then userinfo with the new access token.
  assert.deepEqual(
    google.seen.map((request) => request.route),
    ["token", "userinfo"],
  );
  assert.equal(
    google.on("userinfo")[0]!.headers.authorization,
    `Bearer ${google.issuedAccess.at(-1)}`,
  );
  assert.deepEqual(h.stored(), {
    kind: "google-oauth",
    v: 1,
    subject: FAKE_GOOGLE_SUB,
    email: FAKE_GOOGLE_EMAIL,
    refreshToken: google.issuedRefresh.at(-1),
    scope: FAKE_GOOGLE_SCOPE,
  });
  assert.doesNotMatch(h.bytes(), /ACCESS|accessToken|ID-TOKEN/);
  // Fresh from the connect: answered from memory, no call.
  const got = view(await h.get());
  assert.deepEqual(Object.keys(got), [
    "kind",
    "subject",
    "email",
    "scope",
    "accessToken",
    "expiresAt",
  ]);
  assert.deepEqual(got, {
    kind: "google-oauth",
    subject: FAKE_GOOGLE_SUB,
    email: FAKE_GOOGLE_EMAIL,
    scope: FAKE_GOOGLE_SCOPE,
    accessToken: google.issuedAccess.at(-1),
    expiresAt: h.clock.now + 3599 * 1000,
  });
  assert.equal(google.seen.length, 2);
  assert.doesNotMatch(JSON.stringify(got), /REFRESH/);
  // Without a subject any account is taken.
  const other = harness();
  assert.equal((await other.connect()).ok, true);
  await h.port.close();
  await other.port.close();
});

test("connect refusals: each stores nothing, answers its fixed refusal and logs its fixed line", async () => {
  const cases: {
    name: string;
    token?: GoogleOAuthResponder;
    userinfo?: GoogleOAuthResponder;
    subject?: string;
    answer: unknown;
    line: string;
    calls: string[];
  }[] = [
    {
      name: "invalid_grant",
      token: googleJson(400, ERROR_BODY("invalid_grant")),
      answer: { ok: false, rejected: true },
      line: "code exchange rejected",
      calls: ["token"],
    },
    {
      name: "invalid_client",
      token: googleJson(401, ERROR_BODY("invalid_client")),
      answer: { ok: false, rejected: true },
      line: "Google refused the OAuth client",
      calls: ["token"],
    },
    {
      name: "redirect_uri_mismatch",
      token: googleJson(400, ERROR_BODY("redirect_uri_mismatch")),
      answer: { ok: false, rejected: true },
      line: "Google refused the OAuth client",
      calls: ["token"],
    },
    {
      name: "no refresh token",
      token: exchangeAnswer({ refresh_token: undefined }),
      answer: { ok: false, rejected: true },
      line: "Google granted no refresh token",
      calls: ["token"],
    },
    {
      name: "exchange unusable",
      token: exchangeAnswer({ token_type: "mac" }),
      answer: { ok: false, rejected: true },
      line: "Google exchange answer unusable",
      calls: ["token"],
    },
    {
      name: "exchange 503",
      token: googleJson(503, ERROR_BODY("backend")),
      answer: { ok: false, unreachable: true },
      line: "code exchange failed (503)",
      calls: ["token"],
    },
    {
      name: "userinfo 401",
      userinfo: googleJson(401, ERROR_BODY("invalid_token")),
      answer: { ok: false, rejected: true },
      line: "identity check rejected",
      calls: ["token", "userinfo"],
    },
    {
      name: "userinfo 403",
      userinfo: googleJson(403, ERROR_BODY("insufficient_scope")),
      answer: { ok: false, rejected: true },
      line: "identity check rejected",
      calls: ["token", "userinfo"],
    },
    {
      name: "userinfo 503",
      userinfo: googleJson(503, ERROR_BODY("backend")),
      answer: { ok: false, unreachable: true },
      line: "identity check failed (503)",
      calls: ["token", "userinfo"],
    },
    {
      name: "email_verified false",
      userinfo: googleJson(200, fakeUserinfo({ email_verified: false })),
      answer: { ok: false, rejected: true },
      line: "Google identity answer unusable",
      calls: ["token", "userinfo"],
    },
    {
      name: "email_verified the string",
      userinfo: googleJson(200, fakeUserinfo({ email_verified: "true" })),
      answer: { ok: false, rejected: true },
      line: "Google identity answer unusable",
      calls: ["token", "userinfo"],
    },
    {
      name: "another account",
      subject: "FAKE-GOOGLE-SUB-SENTINEL-OTHER",
      answer: { ok: false, account: "mismatch" },
      line: "Google granted another account",
      calls: ["token", "userinfo"],
    },
  ];
  for (const c of cases) {
    google.reset();
    if (c.token) google.token = c.token;
    if (c.userinfo) google.userinfo = c.userinfo;
    const h = harness();
    assert.deepEqual(await h.connect(c.subject), c.answer, c.name);
    assert.deepEqual(
      google.seen.map((request) => request.route),
      c.calls,
      c.name,
    );
    assert.equal(existsSync(h.file), false, `${c.name}: nothing stored`);
    assert.equal(existsSync(join(h.dir, "accounts")), false, c.name);
    assert.deepEqual(await h.get(), { ok: false, absent: true }, c.name);
    assert.equal(h.lines.length, 1, c.name);
    assert.match(
      h.lines[0]!,
      new RegExp(`: ${c.line.replace(/[()]/g, "\\$&")}$`),
    );
    await h.port.close();
  }
});

test("a refused reconnect leaves the stored record byte-identical; no client is notConfigured, calling nobody", async () => {
  const h = harness();
  assert.equal((await h.connect(FAKE_GOOGLE_SUB)).ok, true);
  const before = h.bytes();
  assert.deepEqual(await h.connect("FAKE-GOOGLE-SUB-SENTINEL-OTHER"), {
    ok: false,
    account: "mismatch",
  });
  assert.equal(h.bytes(), before);
  google.userinfo = googleJson(401, {});
  assert.deepEqual(await h.connect(FAKE_GOOGLE_SUB), {
    ok: false,
    rejected: true,
  });
  assert.equal(h.bytes(), before);
  await h.port.close();

  google.reset();
  const bare = harness(undefined, { clients: {} });
  assert.deepEqual(await bare.connect(), { ok: false, notConfigured: true });
  assert.equal(google.seen.length, 0);
  await bare.port.close();
});

test("a put for Google is refused, OAuth-shaped or not; a malformed record answers unavailable", async () => {
  const h = harness();
  for (const credential of [
    JSON.stringify({
      kind: "google-oauth",
      v: 1,
      subject: FAKE_GOOGLE_SUB,
      email: FAKE_GOOGLE_EMAIL,
      refreshToken: FAKE_GOOGLE_TOKENS.plantedRefresh,
      scope: "",
    }),
    JSON.stringify({ token: "FAKE-GOOGLE-API-TOKEN-SENTINEL" }),
  ])
    assert.deepEqual(await h.port.integrationPut("u1", "google", credential), {
      ok: false,
      unavailable: true,
    });
  assert.equal(existsSync(h.file), false);
  assert.equal((await h.connect()).ok, true);
  const record = h.stored();
  for (const broken of [
    { ...record, email: undefined },
    { ...record, subject: "" },
    { ...record, refreshToken: "" },
    { ...record, v: 2 },
    { ...record, kind: "slack-oauth" },
    { token: "FAKE-GOOGLE-API-TOKEN-SENTINEL" },
  ]) {
    const fresh = harness(h.dir);
    writeFileSync(h.file, JSON.stringify(broken));
    assert.deepEqual(await fresh.get(), { ok: false, unavailable: true });
    await fresh.port.close();
  }
  assert.equal(google.refreshesSent().length, 0);
  await h.port.close();
});

// --- refresh without rotation (AC8) -----------------------------------------

test("a refresh without a refresh token keeps the stored one; concurrent gets cause one token hit", async () => {
  const h = harness();
  assert.equal((await h.connect()).ok, true);
  const exchanged = google.issuedRefresh.at(-1)!;
  const before = h.stored();
  h.clock.now += DUE_MS;
  const [a, b, c] = await Promise.all([h.get(), h.get(), h.get()]);
  assert.deepEqual(google.refreshesSent(), [exchanged]);
  assert.equal(view(a!).accessToken, google.issuedAccess.at(-1));
  assert.deepEqual(view(b!), view(a!));
  assert.deepEqual(view(c!), view(a!));
  assert.deepEqual(h.stored(), before, "same refresh token, same scope");
  // Cached until due again; then the same stored token once more.
  assert.equal(view(await h.get()).accessToken, google.issuedAccess.at(-1));
  assert.equal(google.refreshesSent().length, 1);
  h.clock.now += DUE_MS;
  view(await h.get());
  assert.deepEqual(google.refreshesSent(), [exchanged, exchanged]);
  // A new vault on the same state refreshes on its first read.
  const restarted = harness(h.dir);
  view(await restarted.get());
  assert.deepEqual(google.refreshesSent(), [exchanged, exchanged, exchanged]);
  await h.port.close();
  await restarted.port.close();
});

test("a new refresh token is written and sealed before the view is answered; an equal one or none keeps the record", async () => {
  let answered = false;
  const writes: string[] = [];
  const h = harness(undefined, {
    written: (file) => {
      assert.equal(answered, false, "written before answered");
      writes.push(readFileSync(file, "utf8"));
    },
  });
  assert.equal((await h.connect()).ok, true);
  const stored = google.issuedRefresh.at(-1)!;
  writes.length = 0;

  h.clock.now += DUE_MS;
  google.token = refreshAnswer({ refresh_token: stored });
  view(await h.get());
  assert.equal(h.stored().refreshToken, stored, "equal: kept");

  h.clock.now += DUE_MS;
  google.token = refreshAnswer({
    refresh_token: FAKE_GOOGLE_TOKENS.newRefresh,
  });
  writes.length = 0;
  const got = h.get().then((record) => {
    answered = true;
    return record;
  });
  const v = view(await got);
  assert.equal(v.accessToken, FAKE_GOOGLE_TOKENS.refreshedAccess);
  assert.equal(writes.length, 1);
  assert.equal(
    (JSON.parse(writes[0]!) as { refreshToken: string }).refreshToken,
    FAKE_GOOGLE_TOKENS.newRefresh,
  );
  assert.equal(h.stored().refreshToken, FAKE_GOOGLE_TOKENS.newRefresh);
  answered = false;

  // The next refresh sends the new one.
  h.clock.now += DUE_MS;
  google.token = refreshAnswer();
  view(await h.get());
  assert.equal(google.refreshesSent().at(-1), FAKE_GOOGLE_TOKENS.newRefresh);
  assert.equal(h.stored().refreshToken, FAKE_GOOGLE_TOKENS.newRefresh);
  await h.port.close();
});

test("a refresh's scope replaces the record's, narrower or not; an answer without one keeps it", async () => {
  const h = harness();
  assert.equal((await h.connect()).ok, true);
  const narrower =
    "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.readonly";
  h.clock.now += DUE_MS;
  google.token = refreshAnswer({ scope: narrower });
  assert.equal(view(await h.get()).scope, narrower);
  assert.equal(h.stored().scope, narrower);
  h.clock.now += DUE_MS;
  google.token = refreshAnswer({ scope: undefined });
  assert.equal(view(await h.get()).scope, narrower);
  assert.equal(h.stored().scope, narrower);
  await h.port.close();
});

test("invalid_grant answers rejected and keeps the record; the client refused or unusable is unavailable; 503 retries the same token", async () => {
  const h = harness();
  assert.equal((await h.connect()).ok, true);
  const stored = google.issuedRefresh.at(-1)!;
  const before = h.bytes();
  const cases: [GoogleOAuthResponder, IntegrationRecord, string][] = [
    [
      googleJson(400, ERROR_BODY("invalid_grant")),
      { ok: false, rejected: true },
      "Google rejected the refresh",
    ],
    [
      googleJson(401, ERROR_BODY("invalid_client")),
      { ok: false, unavailable: true },
      "Google refused the OAuth client",
    ],
    [
      googleJson(400, ERROR_BODY("unauthorized_client")),
      { ok: false, unavailable: true },
      "Google refused the OAuth client",
    ],
    [
      refreshAnswer({ expires_in: 0 }),
      { ok: false, unavailable: true },
      "Google refresh answer unusable",
    ],
    [
      googleJson(503, ERROR_BODY("backend")),
      { ok: false, unavailable: true },
      "refresh failed (503)",
    ],
  ];
  h.clock.now += DUE_MS;
  for (const [responder, answer, line] of cases) {
    google.token = responder;
    h.lines.length = 0;
    assert.deepEqual(await h.get(), answer, line);
    assert.equal(h.bytes(), before, `${line}: record kept as it was`);
    assert.deepEqual(h.lines.length, 1);
    assert.match(
      h.lines[0]!,
      new RegExp(`: ${line.replace(/[()]/g, "\\$&")}$`),
    );
  }
  // Each get retried the same stored token, and the next good answer serves.
  google.token = refreshAnswer();
  view(await h.get());
  assert.deepEqual(
    google.refreshesSent(),
    Array.from({ length: cases.length + 1 }, () => stored),
  );
  await h.port.close();
});

test("a refresh past its deadline leaves the record byte-identical; the next get succeeds with the same refresh token", async () => {
  const h = harness();
  assert.equal((await h.connect()).ok, true);
  const stored = google.issuedRefresh.at(-1)!;
  const before = h.bytes();
  h.clock.now += DUE_MS;
  google.endpoint.timeoutMs = 200;
  const held = google.hold("token");
  const timed = h.get();
  await held.arrived;
  assert.deepEqual(await timed, { ok: false, unavailable: true });
  assert.equal(h.bytes(), before);
  assert.match(h.lines.at(-1)!, /: refresh failed \(timeout\)$/);
  held.release();
  delete google.endpoint.timeoutMs;
  const got = view(await h.get());
  assert.equal(got.accessToken, google.issuedAccess.at(-1));
  assert.deepEqual(google.refreshesSent(), [stored, stored]);
  assert.equal(h.stored().refreshToken, stored);
  await h.port.close();
});

test("a refresh without the Google client answers unavailable and calls nobody", async () => {
  const h = harness();
  assert.equal((await h.connect()).ok, true);
  const bare = harness(h.dir, { clients: {} });
  google.reset();
  assert.deepEqual(await bare.get(), { ok: false, unavailable: true });
  assert.equal(google.seen.length, 0);
  assert.match(bare.lines[0]!, /: no Google OAuth client to refresh with$/);
  await h.port.close();
  await bare.port.close();
});

// --- AC11: no secret, code, token, address or Google text in any log line ---

test("no vault log line above holds a secret, code, token, subject, address or Google's text", () => {
  assert.ok(allLines.length >= 20, `${allLines.length} lines scanned`);
  for (const line of allLines) {
    assert.match(line, /^integration int-[0-9a-f]{40}: [A-Za-z ()0-9_]+$/);
    assert.doesNotMatch(
      line,
      /SENTINEL|FAKE-|@|example\.test|invalid_|redirect_uri|unauthorized_client|backend|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])/,
      line,
    );
  }
});
