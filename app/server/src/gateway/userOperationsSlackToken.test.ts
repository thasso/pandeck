/**
 * The pasted Slack user token's user operations (Task-1620): with the page
 * config's `slack.userTokens` switch, a set checks the shape before anything
 * else (no Slack request, no put on a wrong one), asks `auth.test` once,
 * enforces the deployment's workspace and puts the sealed `slack-token`
 * record once; status and clear use only that record, and with the switch
 * off only the `slack` OAuth one (ruling OD2: no fallback). Slack's writer
 * slot is shared with the OAuth writes. Over a stub vault and the loopback
 * Slack fake; every token, id and name is fake.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { describeSlackAccessView } from "../gatewayTools/slack.ts";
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
import { createCompatUpstream } from "./compatUpstream.ts";
import type { EdgeTools } from "./edgeTools.ts";
import {
  createUserOperations,
  UserOperationRefusal,
  type UserOperations,
} from "./userOperations.ts";
import type {
  Integration,
  IntegrationRecord,
  IntegrationWrite,
  VaultPort,
} from "./vaultPort.ts";

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const PASTED = "xoxp-t1620-paste-0001";
const ADDED_AT = 1_900_000_000_000;

type UserOpsVault = Pick<
  VaultPort,
  | "login"
  | "newTokenFile"
  | "discardCredential"
  | "integrationPut"
  | "integrationGet"
  | "integrationClear"
  | "integrationConnect"
>;

/** A vault recording every call; a put answers as told. */
function stubVault() {
  const calls: string[] = [];
  const puts: { integration: Integration; credential: string }[] = [];
  const stub = {
    calls,
    puts,
    putAnswer: { ok: true } as IntegrationWrite,
    getAnswer: { ok: false, absent: true } as IntegrationRecord,
  };
  const vault: UserOpsVault = {
    login: () => undefined,
    newTokenFile: () => "",
    discardCredential: () => {},
    integrationPut: (userId, integration, credential) => {
      calls.push(`put ${integration} ${userId}`);
      puts.push({ integration, credential });
      return Promise.resolve(stub.putAnswer);
    },
    integrationGet: (userId, integration) => {
      calls.push(`get ${integration} ${userId}`);
      return Promise.resolve(stub.getAnswer);
    },
    integrationClear: (userId, integration) => {
      calls.push(`clear ${integration} ${userId}`);
      return Promise.resolve({ ok: true });
    },
    integrationConnect: (userId, integration) => {
      calls.push(`connect ${integration} ${userId}`);
      return Promise.resolve({ ok: true, teamId: FAKE_TEAM_ID } as never);
    },
  };
  return { stub, vault };
}

const tools: EdgeTools["integrations"] = {
  atlassian: {
    parse: () => ({ ok: false }),
    check: () => Promise.resolve({ ok: true }),
    describe: () => undefined,
  },
  slack: { describe: describeSlackAccessView },
};

let fake: SlackFake;
beforeAll(async () => {
  fake = await startSlackFake();
}, 60_000);
afterAll(() => fake.close());

const open: UserOperations[] = [];
const logged: string[] = [];
afterEach(() => {
  while (open.length) open.pop()!.close();
  logged.length = 0;
  fake.reset();
});

function operations(
  vault: UserOpsVault,
  slackUserTokens: boolean,
  checkSignal: () => AbortSignal = () => new AbortController().signal,
): UserOperations {
  const ops = createUserOperations({
    vault,
    compat: createCompatUpstream(),
    atlassianSignIn: false,
    githubPersonalTokens: false,
    slackUserTokens,
    slackEndpoint: fake.endpoint,
    now: () => ADDED_AT,
    integrations: () => tools,
    checkSignal,
    registry: {
      clients: () => [],
      createCode: () => "",
      revoke: () => {},
      setMcpToken: () => {},
      clearMcpToken: () => {},
      enrollmentRequest: () => undefined,
      decide: () => undefined,
    } as never,
    clientRevoked: () => {},
    profiles: { get: () => undefined },
    ownerOf: () => undefined,
    accountsOf: () => [],
    needsLogin: () => [],
    putAccount: () => {},
    removeAccount: () => {},
    send: () => {},
    log: (line) => logged.push(line),
  });
  open.push(ops);
  return ops;
}

const refused =
  (code: string) =>
  (err: unknown): boolean => {
    assert.ok(err instanceof UserOperationRefusal, String(err));
    assert.equal(err.code, code);
    assert.ok(!err.message.includes(PASTED), "no token in a refusal");
    return true;
  };

test("a set checks auth.test once and puts exactly one sealed slack-token record", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  assert.deepEqual(await ops.setSlackToken("u1", { token: PASTED }), {
    connected: true,
    teamName: FAKE_TEAM_NAME,
  });
  assert.equal(fake.on("authTest").length, 1);
  assert.equal(
    fake.on("authTest")[0]!.headers.authorization,
    `Bearer ${PASTED}`,
  );
  assert.deepEqual(stub.calls, ["put slack-token u1"]);
  assert.equal(stub.puts.length, 1);
  assert.deepEqual(JSON.parse(stub.puts[0]!.credential), {
    kind: "slack-user-token",
    v: 1,
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    workspaceHost: FAKE_WORKSPACE_HOST,
    userId: FAKE_USER_ID,
    scope: "",
    accessToken: PASTED,
    addedAt: ADDED_AT,
  });
  assert.deepEqual(logged, []);
});

test("the deployment's workspace matches: stored; another workspace: team mismatch, nothing put", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  await ops.setSlackToken("u1", { token: PASTED, team: FAKE_TEAM_ID });
  assert.equal(stub.puts.length, 1);
  await ops
    .setSlackToken("u1", { token: PASTED, team: "TOTHER0001" })
    .then(() => assert.fail("a token of another workspace was stored"))
    .catch(refused("integration_team_mismatch"));
  assert.equal(stub.puts.length, 1);
  assert.equal(fake.on("authTest").length, 2);
});

test("a wrong shape is invalid with no Slack request and no put (OD3, F1)", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  for (const token of [
    "xoxe.xoxp-t1620-rotating",
    "xoxb-fake-t1620-bot-0001",
    "xoxc-fake-t1620-client-01",
    "xoxd-fake-t1620-cookie-01",
    "xoxp-short",
    "xoxp-fake t1620 space",
    "",
    42,
    undefined,
  ])
    await ops
      .setSlackToken("u1", { token })
      .then(() => assert.fail(`${String(token)} was taken`))
      .catch(refused("integration_invalid"));
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(stub.calls, []);
});

test("Slack's answer maps to fixed codes and never to a put", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  const cases: [SlackFake["authTest"], string][] = [
    [
      slackJson(200, { ok: false, error: "invalid_auth" }),
      "integration_rejected",
    ],
    [slackJson(401, { ok: false }), "integration_rejected"],
    [slackJson(500, "boom"), "integration_unreachable"],
    [slackJson(429, "slow down"), "integration_unreachable"],
    [
      slackJson(200, { ok: false, error: "ratelimited" }),
      "integration_unreachable",
    ],
    [
      slackJson(200, { ...AUTH_TEST_OK, team_id: undefined }),
      "integration_invalid",
    ],
    [
      slackJson(200, { ...AUTH_TEST_OK, user_id: undefined }),
      "integration_invalid",
    ],
    [
      slackJson(200, { ...AUTH_TEST_OK, url: "http://fake.slack.com/" }),
      "integration_invalid",
    ],
  ];
  for (const [responder, code] of cases) {
    fake.authTest = responder;
    await ops
      .setSlackToken("u1", { token: PASTED })
      .then(() => assert.fail(`${code} stored`))
      .catch(refused(code));
  }
  assert.equal(fake.on("authTest").length, cases.length);
  assert.deepEqual(stub.calls, []);
});

test("a check past its deadline is unreachable, nothing put", async () => {
  const { stub, vault } = stubVault();
  const controller = new AbortController();
  const ops = operations(vault, true, () => controller.signal);
  const held = fake.hold("authTest");
  const pending = ops.setSlackToken("u1", { token: PASTED });
  await held.arrived;
  controller.abort();
  await pending
    .then(() => assert.fail("stored after its deadline"))
    .catch(refused("integration_unreachable"));
  held.release();
  assert.deepEqual(stub.calls, []);
});

test("the vault's write refusals are their fixed codes", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  const cases: [IntegrationWrite, string][] = [
    [{ ok: false, unsealed: true }, "vault_unsealed"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ];
  for (const [answer, code] of cases) {
    stub.putAnswer = answer;
    await ops
      .setSlackToken("u1", { token: PASTED })
      .then(() => assert.fail(`${code} answered connected`))
      .catch(refused(code));
  }
});

test("switch off: a set is not configured before any request; status and clear use the OAuth record", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, false);
  await ops
    .setSlackToken("u1", { token: PASTED })
    .then(() => assert.fail("stored with the switch off"))
    .catch(refused("integration_not_configured"));
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(stub.calls, []);
  await ops.slackStatus("u1");
  await ops.clearSlack("u1");
  assert.deepEqual(stub.calls, ["get slack u1", "clear slack u1"]);
});

test("switch on: status and clear use only the slack-token record; a connect is not configured", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  assert.deepEqual(await ops.slackStatus("u1"), { connected: false });
  stub.getAnswer = {
    ok: true,
    credential: JSON.stringify({
      kind: "slack-user-token",
      v: 1,
      teamId: FAKE_TEAM_ID,
      teamName: FAKE_TEAM_NAME,
      workspaceHost: FAKE_WORKSPACE_HOST,
      userId: FAKE_USER_ID,
      scope: "",
      accessToken: PASTED,
      addedAt: ADDED_AT,
    }),
  };
  assert.deepEqual(await ops.slackStatus("u1"), {
    connected: true,
    teamName: FAKE_TEAM_NAME,
  });
  stub.getAnswer = { ok: true, credential: '{"kind":"slack-user-token"}' };
  assert.deepEqual(await ops.slackStatus("u1"), {
    connected: false,
    problem: "invalid",
  });
  // A pasted token is never refreshed, so its record is never rejected.
  stub.getAnswer = { ok: false, rejected: true };
  assert.deepEqual(await ops.slackStatus("u1"), {
    connected: false,
    problem: "vault_unavailable",
  });
  stub.getAnswer = { ok: false, locked: true };
  assert.deepEqual(await ops.slackStatus("u1"), {
    connected: false,
    problem: "vault_locked",
  });
  await ops.clearSlack("u1");
  await ops
    .connectSlack("u1", {
      code: "FAKE-T1620-CODE",
      redirectUri: "https://gateway.test/auth/slack/callback",
    })
    .then(() => assert.fail("an OAuth connect beside a pasted token"))
    .catch(refused("integration_not_configured"));
  assert.deepEqual(stub.calls, [
    "get slack-token u1",
    "get slack-token u1",
    "get slack-token u1",
    "get slack-token u1",
    "get slack-token u1",
    "clear slack-token u1",
  ]);
});

test("a running set makes the user's Slack set and clear busy, not another user's", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault, true);
  const held = fake.hold("authTest");
  const first = ops.setSlackToken("u1", { token: PASTED });
  await held.arrived;
  await ops
    .setSlackToken("u1", { token: PASTED })
    .then(() => assert.fail("an overlapping set ran"))
    .catch(refused("integration_busy"));
  await ops
    .clearSlack("u1")
    .then(() => assert.fail("an overlapping clear ran"))
    .catch(refused("integration_busy"));
  // Another user's slot is their own; it is refused only for the shape here.
  await ops
    .setSlackToken("u2", { token: "xoxb-fake-t1620-bot-0001" })
    .catch(refused("integration_invalid"));
  held.release();
  await first;
  assert.deepEqual(stub.calls, ["put slack-token u1"]);
  assert.equal(fake.on("authTest").length, 1);
});
