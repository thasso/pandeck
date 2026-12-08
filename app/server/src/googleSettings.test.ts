import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";

// A configured OAuth client, so the local path would refresh the stale token
// and the oracle's positive control can see it (`test/googleUseOracle.ts`).
vi.mock("./config.ts", async (importActual) => ({
  ...(await importActual<typeof import("./config.ts")>()),
  GOOGLE_OAUTH_CLIENT_ID: "test-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-client-value",
}));

const { getGoogleSettings, testGoogleSettings, updateGoogleSettings } =
  await import("./googleSettings.ts");
const { installRemoteIntegrationPort } =
  await import("./remoteIntegrations.ts");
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

test("browser settings expose only end-user connection flags", () => {
  seedStaleGoogleCredential();
  assert.deepEqual(Object.keys(getGoogleSettings()).sort(), [
    "accountEmail",
    "credentialStore",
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

/** Client mode for `run`: a remote integration port no test calls. */
async function inClientMode<T>(run: () => Promise<T>): Promise<T> {
  const unused = () => Promise.reject(new Error("unused"));
  const uninstall = installRemoteIntegrationPort({
    set: unused,
    clear: unused,
    status: unused,
  });
  try {
    return await run();
  } finally {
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
    message:
      "Google tools are on. They run on your credential gateway; this machine does not check the Google connection.",
  });

  updateGoogleSettings({ enabled: false });
  const off = await observeGoogleUse(() => inClientMode(testGoogleSettings));
  assertNoLocalGoogleUse(off);
  assert.deepEqual(off.requests, []);
  assert.ok(off.outcome.ok);
  const { checkedAt: offAt, ...offAnswer } = off.outcome.value;
  assert.equal(typeof offAt, "number");
  assert.deepEqual(offAnswer, { ok: false, message: "Google is disabled." });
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
