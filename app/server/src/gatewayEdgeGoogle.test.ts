/**
 * The edge's Google pieces (Task-1573): the UI config's Google OAuth client
 * by vault topology (`integrationClientFor`, `integrationClientsFor`; AC2),
 * the same rule as Atlassian's and Slack's (an in-process vault takes both
 * halves or neither and `startEdge` refuses a half before anything listens;
 * a remote vault keeps only the id and names a secret it finds once, in a
 * fixed line), and the page's view of a registry user (`webUser`), which
 * carries the Google subject only for a user signed in with Google and
 * nothing else of the user's identity. Every value is fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { DATA_DIR } from "./config.ts";
import { FAKE_CLIENT } from "./test/atlassianFake.ts";
import { FAKE_GOOGLE_CLIENT, FAKE_GOOGLE_SUB } from "./test/googleOAuthFake.ts";
import { FAKE_SLACK_CLIENT } from "./test/slackFake.ts";
import { edgeTlsFor } from "./gateway/x509.ts";
import {
  EdgeStartRefusal,
  integrationClientFor,
  integrationClientsFor,
  startEdge,
  uniqueEmail,
  webUser,
} from "./gatewayEdge.ts";

const { clientId: GOOGLE_ID, clientSecret: GOOGLE_SECRET } = FAKE_GOOGLE_CLIENT;
const HALF =
  "google.clientId and google.clientSecret must both be set, or neither, with the vault in this process";
const IGNORED =
  "google.clientSecret in the UI config is ignored: the remote vault holds the Google client secret; remove it from this file";
const SLACK_IGNORED =
  "slack.clientSecret in the UI config is ignored: the remote vault holds the Slack client secret; remove it from this file";
const SECRETS = new RegExp(`${GOOGLE_ID}|${GOOGLE_SECRET}`);

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const open: { close(): unknown }[] = [];

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

test("the helper: in-process both or neither, remote never a secret", () => {
  assert.deepEqual(integrationClientFor("google", FAKE_GOOGLE_CLIENT, false), {
    integrationClients: { google: FAKE_GOOGLE_CLIENT },
  });
  assert.deepEqual(integrationClientFor("google", undefined, false), {});
  assert.deepEqual(integrationClientFor("google", {}, false), {});
  for (const half of [{ clientId: GOOGLE_ID }, { clientSecret: GOOGLE_SECRET }])
    assert.throws(
      () => integrationClientFor("google", half, false),
      (err: unknown) =>
        err instanceof EdgeStartRefusal &&
        err.message === HALF &&
        !SECRETS.test(err.message),
    );
  assert.deepEqual(
    integrationClientFor("google", { clientId: GOOGLE_ID }, true),
    {},
  );
  assert.deepEqual(integrationClientFor("google", undefined, true), {});
  const remote = integrationClientFor("google", FAKE_GOOGLE_CLIENT, true);
  assert.deepEqual(remote, { warning: IGNORED });
  assert.doesNotMatch(remote.warning!, SECRETS);
});

test("all three providers: an in-process vault gets every pair, a remote one none, with one line per dropped secret", () => {
  const presets = {
    atlassian: FAKE_CLIENT,
    slack: FAKE_SLACK_CLIENT,
    // The UI config's `scopes` rides along and never reaches the vault.
    google: { ...FAKE_GOOGLE_CLIENT, scopes: ["openid", "email"] },
  };
  assert.deepEqual(integrationClientsFor(presets, false), {
    integrationClients: {
      atlassian: FAKE_CLIENT,
      slack: FAKE_SLACK_CLIENT,
      google: FAKE_GOOGLE_CLIENT,
    },
    warnings: [],
  });
  assert.deepEqual(
    integrationClientsFor({ google: FAKE_GOOGLE_CLIENT }, false),
    { integrationClients: { google: FAKE_GOOGLE_CLIENT }, warnings: [] },
  );
  assert.deepEqual(
    integrationClientsFor(
      { slack: FAKE_SLACK_CLIENT, google: FAKE_GOOGLE_CLIENT },
      true,
    ).warnings,
    [SLACK_IGNORED, IGNORED],
  );
  // A half Google client refuses even beside whole others.
  assert.throws(
    () =>
      integrationClientsFor(
        {
          atlassian: FAKE_CLIENT,
          slack: FAKE_SLACK_CLIENT,
          google: { clientSecret: GOOGLE_SECRET },
        },
        false,
      ),
    (err: unknown) => err instanceof EdgeStartRefusal && err.message === HALF,
  );
});

test("webUser: the Google subject only for Google's issuer, and nothing else of the identity", () => {
  assert.equal(webUser(undefined), undefined);
  const google = webUser({
    id: "u1",
    label: "One",
    email: "fake.user@example.test",
    oidc: { issuer: "https://accounts.google.com", subject: FAKE_GOOGLE_SUB },
  });
  assert.deepEqual(google, {
    id: "u1",
    label: "One",
    email: "fake.user@example.test",
    googleSubject: FAKE_GOOGLE_SUB,
  });
  // No `oidc` member: the issuer never reaches the page.
  assert.deepEqual(Object.keys(google!).sort(), [
    "email",
    "googleSubject",
    "id",
    "label",
  ]);
  for (const issuer of [
    "https://idp.example.test",
    "https://accounts.google.com/",
    "accounts.google.com",
  ])
    assert.deepEqual(
      webUser({
        id: "u2",
        label: "Two",
        oidc: { issuer, subject: FAKE_GOOGLE_SUB },
      }),
      { id: "u2", label: "Two" },
      issuer,
    );
  assert.deepEqual(webUser({ id: "u3", label: "Three" }), {
    id: "u3",
    label: "Three",
  });
});

test("uniqueEmail: the email only when no other user holds it, any case", () => {
  const users = [
    { id: "u1", label: "One", email: "Same@example.test" },
    { id: "u2", label: "Two", email: "same@EXAMPLE.test" },
    { id: "u3", label: "Three", email: "other@example.test" },
    { id: "u4", label: "Four" },
    { id: "u5", label: "Five" },
  ];
  assert.equal(uniqueEmail(users, "u1"), undefined);
  assert.equal(uniqueEmail(users, "u2"), undefined);
  assert.equal(uniqueEmail(users, "u3"), "other@example.test");
  // No email, or no such user, is none; two without one share nothing.
  assert.equal(uniqueEmail(users, "u4"), undefined);
  assert.equal(uniqueEmail(users, "nobody"), undefined);
});

/** A UI config with `google` (and the rest as given), and a state dir. */
function edgeFixture(extra: Record<string, unknown>) {
  mkdirSync(DATA_DIR, { recursive: true });
  const dir = mkdtempSync(join(DATA_DIR, "gateway-edge-google-"));
  const dist = join(dir, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "gateway.html"), "<!doctype html>");
  writeFileSync(join(dir, "cert.pem"), edgeTls.serverCertPem);
  writeFileSync(join(dir, "key.pem"), edgeTls.serverKeyPem, { mode: 0o600 });
  const uiConfig = join(dir, "ui.json");
  writeFileSync(
    uiConfig,
    JSON.stringify({
      port: 0,
      publicOrigin: "https://gateway.example.test",
      certFile: join(dir, "cert.pem"),
      keyFile: join(dir, "key.pem"),
      distDir: dist,
      oidc: {
        issuer: "https://issuer.example.test",
        clientId: "fake-oidc-client-id",
        clientSecret: "fake-oidc-client-secret",
      },
      allow: { emailDomains: ["example.test"] },
      ...extra,
    }),
    { mode: 0o600 },
  );
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  return { uiConfig, stateDir };
}

const ports = { port: 0, modelPort: 0, clientPort: 0, enrollPort: 0 };

test("an in-process edge refuses half a Google client before anything starts, naming no value", async () => {
  for (const google of [
    { clientId: GOOGLE_ID },
    { clientSecret: GOOGLE_SECRET },
  ]) {
    const { uiConfig, stateDir } = edgeFixture({ google });
    const lines: string[] = [];
    await assert.rejects(
      startEdge(
        { stateDir, ...ports, uiConfig },
        { log: (line) => lines.push(line) },
      ),
      (err: unknown) => err instanceof EdgeStartRefusal && err.message === HALF,
    );
    assert.deepEqual(readdirSync(stateDir), []);
    assert.doesNotMatch(lines.join("\n"), SECRETS);
  }
});

test("an in-process edge starts with Slack and Google clients together, with no warning", async () => {
  const { uiConfig, stateDir } = edgeFixture({
    slack: FAKE_SLACK_CLIENT,
    google: FAKE_GOOGLE_CLIENT,
  });
  const lines: string[] = [];
  const edge = await startEdge(
    { stateDir, ...ports, uiConfig },
    { log: (line) => lines.push(line) },
  );
  open.push(edge);
  assert.ok(edge.uiPort);
  assert.deepEqual(
    lines.filter((line) => line.includes("is ignored")),
    [],
  );
  assert.doesNotMatch(lines.join("\n"), SECRETS);
});
