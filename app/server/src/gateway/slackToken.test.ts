/**
 * The pasted Slack user token on the edge (Task-1620): only an `xoxp-` token
 * has the shape and nothing else reaches the network; `auth.test` goes only
 * to `slack.com` with the token as Bearer, follows no redirect and answers
 * fixed kinds, classified like the vault's OAuth client; the record the edge
 * writes is exactly what the Slack tools decode. Every token, id and name
 * here is fake, and no token is shaped like a real one beyond its prefix.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { decodeSlackAccessView } from "../gatewayTools/slack.ts";
import {
  AUTH_TEST_OK,
  FAKE_TEAM_ID,
  FAKE_TEAM_NAME,
  FAKE_USER_ID,
  FAKE_WORKSPACE_HOST,
  slackJson,
  startSlackFake,
  type SlackFake,
} from "../test/slackFake.ts";
import {
  encodeSlackTokenRecord,
  isSlackUserToken,
  slackTokenIdentity,
} from "./slackToken.ts";

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const PASTED = "xoxp-t1620-paste-0001";
const SCOPES = "search:read,channels:history,users:read.email";

let fake: SlackFake;
beforeAll(async () => {
  fake = await startSlackFake();
}, 60_000);
afterEach(() => fake.reset());
afterAll(() => fake.close());

const identity = (token = PASTED, signal?: AbortSignal) =>
  slackTokenIdentity(token, fake.endpoint, signal);

test("only a non-rotating user token has the shape (OD3)", () => {
  assert.equal(isSlackUserToken(PASTED), true);
  assert.equal(isSlackUserToken(`xoxp-${"a".repeat(250)}`), true);
  for (const bad of [
    "xoxe.xoxp-t1620-rotating",
    "xoxe-fake-t1620-refresh-01",
    "xoxb-fake-t1620-bot-0001",
    "xoxc-fake-t1620-client-01",
    "xoxd-fake-t1620-cookie-01",
    "xoxp-short",
    "xoxp-fake t1620 space",
    `xoxp-${"a".repeat(251)}`,
    "XOXP-fake-t1620-upper-01",
    "",
    undefined,
    42,
  ])
    assert.equal(isSlackUserToken(bad), false, String(bad));
});

test("a wrong shape is invalid before any request", async () => {
  for (const bad of ["xoxb-fake-t1620-bot-0001", "xoxe.xoxp-t1620-rot"])
    assert.deepEqual(await identity(bad), { kind: "invalid" });
  assert.equal(fake.seen.length, 0);
});

test("auth.test names the token's team, user, workspace and scopes", async () => {
  fake.authTest = (_seen, res) => {
    res.raw.writeHead(200, {
      "content-type": "application/json",
      "x-oauth-scopes": SCOPES,
    });
    res.raw.end(JSON.stringify(AUTH_TEST_OK));
  };
  assert.deepEqual(await identity(), {
    kind: "ok",
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    userId: FAKE_USER_ID,
    workspaceHost: FAKE_WORKSPACE_HOST,
    scope: SCOPES,
  });
  assert.equal(fake.seen.length, 1);
  const [seen] = fake.seen;
  assert.equal(seen!.route, "authTest");
  assert.equal(seen!.method, "POST");
  assert.equal(seen!.servername, "slack.com");
  assert.equal(seen!.headers.host, "slack.com");
  assert.equal(seen!.headers.authorization, `Bearer ${PASTED}`);
  assert.equal(seen!.body, "");
});

test("a missing or unprintable scope header is an empty scope; a missing team name is dropped", async () => {
  const { team: _team, ...noTeamName } = AUTH_TEST_OK;
  fake.authTest = slackJson(200, noTeamName);
  assert.deepEqual(await identity(), {
    kind: "ok",
    teamId: FAKE_TEAM_ID,
    userId: FAKE_USER_ID,
    workspaceHost: FAKE_WORKSPACE_HOST,
    scope: "",
  });
  fake.authTest = (_seen, res) => {
    res.raw.writeHead(200, {
      "content-type": "application/json",
      "x-oauth-scopes": "a".repeat(2_049),
    });
    res.raw.end(JSON.stringify(AUTH_TEST_OK));
  };
  const long = await identity();
  assert.equal(long.kind === "ok" && long.scope, "");
});

test("Slack refusing the token is rejected", async () => {
  for (const responder of [
    slackJson(200, { ok: false, error: "invalid_auth" }),
    slackJson(200, { ok: false, error: "token_revoked" }),
    slackJson(401, { ok: false }),
    slackJson(403, "forbidden"),
  ]) {
    fake.authTest = responder;
    assert.deepEqual(await identity(), { kind: "rejected" });
  }
});

test("no usable answer is unreachable", async () => {
  for (const responder of [
    slackJson(200, { ok: false, error: "ratelimited" }),
    slackJson(200, { ok: false, error: "internal_error" }),
    slackJson(429, { ok: false, error: "ratelimited" }),
    slackJson(500, "boom"),
    slackJson(503, "busy"),
    slackJson(302, ""),
    slackJson(200, "not json"),
    slackJson(200, [1, 2]),
    slackJson(200, { team_id: FAKE_TEAM_ID }),
    (_seen: unknown, res: { raw: { destroy(): void } }) => res.raw.destroy(),
  ]) {
    fake.authTest = responder as SlackFake["authTest"];
    assert.deepEqual(await identity(), { kind: "unreachable" });
  }
});

test("an oversize answer is unreachable", async () => {
  fake.authTest = slackJson(200, { ...AUTH_TEST_OK, pad: "x".repeat(70_000) });
  assert.deepEqual(await identity(), { kind: "unreachable" });
});

test("the deadline is unreachable", async () => {
  const held = fake.hold("authTest");
  const controller = new AbortController();
  const pending = identity(PASTED, controller.signal);
  await held.arrived;
  controller.abort();
  assert.deepEqual(await pending, { kind: "unreachable" });
  held.release();
});

test("an ok answer without a valid identity is invalid", async () => {
  for (const body of [
    { ...AUTH_TEST_OK, team_id: "not-a-team" },
    { ...AUTH_TEST_OK, user_id: "BFAKE0001" },
    { ...AUTH_TEST_OK, url: `http://${FAKE_WORKSPACE_HOST}/` },
    { ...AUTH_TEST_OK, url: "https://evil.example.test/" },
    { ...AUTH_TEST_OK, url: undefined },
  ]) {
    fake.authTest = slackJson(200, body);
    assert.deepEqual(await identity(), { kind: "invalid" });
  }
});

test("the record decodes as the Slack tools' view, with no expiry", () => {
  const text = encodeSlackTokenRecord({
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    workspaceHost: FAKE_WORKSPACE_HOST,
    userId: FAKE_USER_ID,
    scope: SCOPES,
    accessToken: PASTED,
    addedAt: 1_900_000_000_000,
  });
  assert.deepEqual(JSON.parse(text), {
    kind: "slack-user-token",
    v: 1,
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    workspaceHost: FAKE_WORKSPACE_HOST,
    userId: FAKE_USER_ID,
    scope: SCOPES,
    accessToken: PASTED,
    addedAt: 1_900_000_000_000,
  });
  assert.deepEqual(decodeSlackAccessView(text), {
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    workspaceHost: FAKE_WORKSPACE_HOST,
    userId: FAKE_USER_ID,
    scope: SCOPES,
    accessToken: PASTED,
  });
});
