import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";

// A configured OAuth client, so the local path would refresh the stale token
// and the oracle's positive control can see it (`test/googleUseOracle.ts`).
vi.mock("./config.ts", async (importActual) => ({
  ...(await importActual<typeof import("./config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: "test-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-client-value",
}));

const {
  ensureGoogleAccessToken,
  getGoogleSettings,
  googleWatchLocalCredential,
  googleWatchSettingsGeneration,
  testGoogleSettings,
  updateGoogleSettings,
} = await import("./googleSettings.ts");
const { installRemoteGatewayStatusPort, installRemoteIntegrationPort } =
  await import("./remoteIntegrations.ts");
type GatewayStatusPort = Parameters<typeof installRemoteGatewayStatusPort>[0];
type GoogleGateway = Awaited<ReturnType<GatewayStatusPort["google"]>>;
const {
  assertNoLocalGoogleUse,
  clearGoogleCredential,
  observeGoogleUse,
  seedStaleGoogleCredential,
} = await import("./test/googleUseOracle.ts");

afterEach(() => clearGoogleCredential());

test("requests Gmail archive access and fails legacy grants closed", () => {
  const settings = getGoogleSettings();

  expect(settings.scopes).toContain(
    "https://www.googleapis.com/auth/gmail.modify",
  );
  expect(settings.scopes).not.toContain(
    "https://www.googleapis.com/auth/gmail.readonly",
  );
  // Settings written before archive support have no grantedScopes field. The
  // normalized empty list must require one explicit reauthorization rather
  // than claiming that a legacy read-only token can archive mail.
  expect(settings.gmailArchiveAuthorized).toBe(false);
});

test("requests full Drive access for uploads and fails legacy grants closed (Task-1713 AC1, AC2)", () => {
  const settings = getGoogleSettings();
  expect(settings.scopes).toContain("https://www.googleapis.com/auth/drive");
  expect(settings.scopes).not.toContain(
    "https://www.googleapis.com/auth/drive.readonly",
  );
  // A grant stored before uploads (no grantedScopes, or drive.readonly) must
  // reconnect before a Drive upload is offered as authorized.
  expect(settings.driveUploadAuthorized).toBe(false);
});

test("only an exact auth/drive grant authorizes Drive uploads; drive.readonly does not", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { DATA_DIR } = await import("./config.ts");
  const store = (grantedScopes: string[]) => {
    mkdirSync(join(DATA_DIR, "settings"), { recursive: true });
    writeFileSync(
      join(DATA_DIR, "settings", "google.json"),
      JSON.stringify({ enabled: true, refreshToken: "rt", grantedScopes }),
    );
  };
  const auth = (scope: string) => `https://www.googleapis.com/auth/${scope}`;
  store([auth("gmail.modify"), auth("drive.readonly")]);
  expect(getGoogleSettings()).toMatchObject({
    gmailArchiveAuthorized: true,
    driveUploadAuthorized: false,
  });
  store([auth("drivex"), auth("drive.file")]);
  expect(getGoogleSettings().driveUploadAuthorized).toBe(false);
  store([auth("drive")]);
  expect(getGoogleSettings()).toMatchObject({
    gmailArchiveAuthorized: false,
    driveUploadAuthorized: true,
  });
});

test("browser settings expose only end-user connection flags", () => {
  seedStaleGoogleCredential();
  assert.deepEqual(Object.keys(getGoogleSettings()).sort(), [
    "accountEmail",
    "credentialStore",
    "driveUploadAuthorized",
    "enabled",
    "gmailArchiveAuthorized",
    "oauthClientConfigured",
    "redirectUri",
    "refreshTokenConfigured",
    "scopes",
  ]);
  const text = JSON.stringify(getGoogleSettings());
  for (const value of ["rt-stale", '"stale"', "test-client-value"])
    assert.ok(!text.includes(value), value);
});

test("without a credential gateway Google's credentials are local", () => {
  assert.equal(getGoogleSettings().credentialStore, "local");
});

/**
 * Client mode for `run`: a remote integration port no test calls, and a
 * gateway status port answering `google()`.
 */
let googleGateway: GoogleGateway = {
  state: "connected",
  email: "dev@example.test",
};
async function inClientMode<T>(run: () => Promise<T>): Promise<T> {
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteIntegrationPort({
    set: unused,
    clear: unused,
    status: unused,
  });
  const uninstallStatus = installRemoteGatewayStatusPort({
    githubPat: unused,
    slack: unused,
    google: () => Promise.resolve(googleGateway),
    forgejo: unused,
    apiKey: unused,
  });
  try {
    return await run();
  } finally {
    uninstallStatus();
    uninstall();
  }
}

test("client mode: the connection test calls no Google, even with an old local token", async () => {
  seedStaleGoogleCredential();
  const on = await observeGoogleUse(() =>
    inClientMode(async () => {
      assert.equal(getGoogleSettings().credentialStore, "gateway");
      return testGoogleSettings();
    }),
  );
  assertNoLocalGoogleUse(on);
  assert.deepEqual(on.requests, []);
  assert.ok(on.outcome.ok);
  const { checkedAt, ...answer } = on.outcome.value;
  assert.equal(typeof checkedAt, "number");
  assert.deepEqual(answer, {
    ok: true,
    message: "Google is connected on your gateway.",
    gateway: { state: "connected", email: "dev@example.test" },
  });

  for (const other of [
    { state: "absent" },
    { state: "problem", problem: "invalid" },
    { state: "outdated" },
    { state: "unavailable", reason: "vault_unavailable" },
  ] as const) {
    googleGateway = other;
    const run = await observeGoogleUse(() => inClientMode(testGoogleSettings));
    assertNoLocalGoogleUse(run);
    assert.ok(run.outcome.ok);
    const { checkedAt: _at, ...notConnected } = run.outcome.value;
    assert.deepEqual(notConnected, {
      ok: false,
      message: "Google is not connected on your gateway.",
      gateway: other,
    });
  }
  googleGateway = { state: "connected", email: "dev@example.test" };

  updateGoogleSettings({ enabled: false });
  const off = await observeGoogleUse(() => inClientMode(testGoogleSettings));
  assertNoLocalGoogleUse(off);
  assert.deepEqual(off.requests, []);
  assert.ok(off.outcome.ok);
  const { checkedAt: offAt, ...offAnswer } = off.outcome.value;
  assert.equal(typeof offAt, "number");
  assert.deepEqual(offAnswer, {
    ok: false,
    message: "Google is disabled.",
    gateway: { state: "connected", email: "dev@example.test" },
  });
  // The local credential is still stored, unread by the test.
  assert.equal(getGoogleSettings().refreshTokenConfigured, true);
});

test("outside client mode the test still refreshes the stored token (the oracle's positive control)", async () => {
  seedStaleGoogleCredential();
  const use = await observeGoogleUse(testGoogleSettings);
  assert.deepEqual(use.googleRequests, [
    "POST https://oauth2.googleapis.com/token",
  ]);
  // The fake token host refused, so the refresh failed before any write.
  assert.equal(use.outcome.ok, false);
  // Server mode never answers the client-mode texts.
  updateGoogleSettings({ enabled: false });
  const off = await observeGoogleUse(testGoogleSettings);
  assert.deepEqual(off.googleRequests, [
    "POST https://oauth2.googleapis.com/token",
  ]);
});

// `seedStaleGoogleCredential`'s refresh grant, and the refresh's answer.
const SEEDED_GRANT = "rt-stale";
const FRESH_ACCESS = "fresh-access";

test("Gmail Watch freshness: grant writes bump the generation, a same-grant refresh does not, client mode has no local grant", async () => {
  seedStaleGoogleCredential();
  const config = googleWatchLocalCredential();
  const oauth = await import("./config.ts");
  expect(config).toMatchObject({
    refreshToken: SEEDED_GRANT,
    clientId: oauth.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: oauth.GOOGLE_OAUTH_CLIENT_SECRET,
  });
  if (!config) throw new Error("seeded grant missing");
  const before = googleWatchSettingsGeneration();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ access_token: FRESH_ACCESS, expires_in: 3600 }),
    ),
  );
  try {
    expect(await ensureGoogleAccessToken({ ...config })).toBe(FRESH_ACCESS);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(googleWatchSettingsGeneration()).toBe(before);
  expect(googleWatchLocalCredential()?.accessToken).toBe(FRESH_ACCESS);
  updateGoogleSettings({ enabled: true });
  const afterWrite = googleWatchSettingsGeneration();
  expect(afterWrite).not.toBe(before);
  updateGoogleSettings({ clearTokens: true });
  expect(googleWatchSettingsGeneration()).not.toBe(afterWrite);
  expect(googleWatchLocalCredential()).toBeUndefined();
  seedStaleGoogleCredential(false);
  expect(googleWatchLocalCredential()).toBeUndefined();
  seedStaleGoogleCredential();
  const uninstall = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  try {
    expect(googleWatchLocalCredential()).toBeUndefined();
  } finally {
    uninstall();
  }
});

test("the token endpoint's refusal carries its status for fixed mapping", async () => {
  seedStaleGoogleCredential();
  const { GoogleTokenError } = await import("./googleSettings.ts");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    ),
  );
  try {
    const config = googleWatchLocalCredential();
    if (!config) throw new Error("seeded grant missing");
    const error = await ensureGoogleAccessToken(config).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GoogleTokenError);
    expect((error as InstanceType<typeof GoogleTokenError>).status).toBe(400);
  } finally {
    vi.unstubAllGlobals();
  }
});
