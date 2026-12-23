/**
 * The inspector's Runtime section: `listSessionAccountMoveTargets` answers the
 * eligible accounts; `setPendingRuntime` and `clearPendingRuntime` change the
 * selection the next turn starts on and answer once, with a refusal as the
 * error. Neither moves the session nor touches its engine.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { ServerMessage } from "@assistant/shared";

const offers = vi.hoisted(
  () => new Map<string, { provider: string; id: string }>(),
);
vi.mock("./harnesses/models.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./harnesses/models.ts")>();
  return {
    ...original,
    // Claude accounts answer from the real port and its listing snapshots.
    modelsForAccount: async (account: { id: string; provider: string }) =>
      account.provider === "claude"
        ? original.modelsForAccount(account as never)
        : offers.has(account.id)
          ? [
              {
                ...offers.get(account.id),
                name: "Test model",
                reasoning: false,
              },
            ]
          : [],
    pickerModels: () => [
      ...original.pickerModels(),
      ...[...offers.values()].map((model) => ({
        ...model,
        name: "Test model",
        reasoning: false,
      })),
    ],
  };
});

const { Connection } = await import("./connection.ts");
const { hub } = await import("./hub.ts");
const { pendingSwitchHandoffTokens } =
  await import("./sessionPendingRuntime.ts");
const profiles = await import("./credentialProfiles.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { validateClientMessage } = await import("./validateClientMessage.ts");
const { sessionRuntime } = await import("./session/runtimeInstance.ts");
const { FakeRuntimeDriver } = await import("./test/fakeRuntimeDriver.ts");
const { setAccountMoveHostForTests } = await import("./sessionAccountMove.ts");
const { setPendingRuntimeHostForTests } =
  await import("./sessionPendingRuntime.ts");
const wake = vi.fn();
setPendingRuntimeHostForTests({
  stateChanged: async () => {},
  publishRows: async () => {},
  wake,
});
const { resetClaudeAccountModelsForTests } =
  await import("./harnesses/claudeAccountModels.ts");
const { getSettings, updateSettings } = await import("./settings.ts");

const sessions: string[] = [];
const accounts: string[] = [];
let sequence = 0;

function account(name: string, enterprise = false): string {
  const p = profiles.createCredentialProfile({
    name,
    provider: "openai-codex",
  });
  writeFileSync(
    join(profiles.piAgentDir(p.id), "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "test-token",
        refresh: "test-refresh",
        expires: Date.now() + 86400_000,
      },
    }),
  );
  profiles.patchCredentialProfile(p.id, { enterprise });
  offers.set(p.id, { provider: "openai-codex", id: "gpt-5.5" });
  accounts.push(p.id);
  return p.id;
}

function session(
  from: string,
  scope: "user" | "internal" = "user",
  requiresEnterprise = false,
) {
  const id = `account-move-message-${sequence++}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "assistant",
    scope,
    credentialProfileId: from,
    ...(requiresEnterprise ? { requiresEnterprise } : {}),
  });
  sessions.push(id);
  const driver = new FakeRuntimeDriver(id) as InstanceType<
    typeof FakeRuntimeDriver
  > & {
    modelSelection(): {
      model: { provider: string; id: string };
      thinkingLevel: "off";
    };
    switchAccount(profileId: string, admit: () => void): Promise<void>;
  };
  // The model it runs is fixed at its start, whatever its account offers later.
  const model = offers.get(from)!;
  driver.modelSelection = () => ({ model, thinkingLevel: "off" });
  driver.switchAccount = async () => {
    throw new Error("setting a pending account never switches");
  };
  setAccountMoveHostForTests({ resident: async () => driver });
  return id;
}

function connect() {
  const sent: ServerMessage[] = [];
  const connection = new Connection({
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  } as never);
  return { sent, connection };
}

const answers = <T extends ServerMessage["type"]>(
  sent: ServerMessage[],
  type: T,
) =>
  sent.filter((msg) => msg.type === type) as Extract<
    ServerMessage,
    { type: T }
  >[];

afterEach(async () => {
  setAccountMoveHostForTests(undefined);
  for (const id of sessions.splice(0)) {
    await sessionRuntime.disposeSession(id);
    sessionStore.remove(id);
  }
  for (const id of accounts.splice(0))
    profiles.setCredentialProfileEnabled(id, false);
});

test("lists the eligible accounts; picking one makes it pending, a reset drops it", async () => {
  const a = account("Picker A");
  const b = account("Picker B");
  const work = account("Picker Work", true);
  const off = account("Picker Off");
  profiles.setCredentialProfileEnabled(off, false);
  const id = session(a);
  const { sent, connection } = connect();
  try {
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId: id,
      requestId: "list-1",
    });
    const [list] = answers(sent, "sessionAccountMoveTargets");
    assert.equal(list?.requestId, "list-1");
    assert.equal(list?.sessionId, id);
    const listed = list?.accounts ?? [];
    assert.deepEqual(
      listed.filter((target) => [a, b, work, off].includes(target.id)),
      [
        { id: b, name: "Picker B", enterprise: false },
        { id: work, name: "Picker Work", enterprise: true },
      ],
    );

    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      account: { kind: "account", id: work },
      requestId: "move-1",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer"), [
      { type: "pendingRuntimeAnswer", requestId: "move-1", sessionId: id },
    ]);
    // Pending until the next turn starts: the binding is unchanged.
    assert.equal(sessionStore.get(id)?.credentialProfileId, a);
    assert.deepEqual(sessionStore.get(id)?.pendingRuntime, {
      model: { provider: "openai-codex", id: "gpt-5.5" },
      thinkingLevel: "off",
      account: { kind: "account", id: work },
      setBy: "user",
    });
    await connection.handle({
      type: "clearPendingRuntime",
      sessionId: id,
      requestId: "reset-1",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "reset-1",
      sessionId: id,
    });
    assert.equal(sessionStore.get(id)?.pendingRuntime, undefined);
    assert.equal(answers(sent, "error").length, 0);
  } finally {
    connection.dispose();
  }
});

test("unavailable runtime changes and continuations keep the binding and pending selection", async () => {
  const from = account("Reserved source");
  const work = account("Reserved target", true);
  const id = session(from);
  const { sent, connection } = connect();
  const model = { provider: "antigravity", id: "gemini-fixture" };
  const error = "Antigravity is not available in Pandeck yet.";
  const acquire = vi.spyOn(hub, "acquireById");
  try {
    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      requestId: "ordinary",
      account: { kind: "account", id: work },
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "ordinary",
      sessionId: id,
    });
    const row = sessionStore.get(id);
    const bindings = sessionStore.bindings(id);
    assert.deepEqual(row?.pendingRuntime?.account, {
      kind: "account",
      id: work,
    });
    wake.mockClear();
    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      requestId: "unavailable",
      model,
    });
    await connection.handle({
      type: "continueOnModel",
      sessionId: id,
      requestId: "continue",
      model,
      failureAt: 123,
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "unavailable",
      sessionId: id,
      error,
    });
    assert.deepEqual(answers(sent, "continueOnModelAnswer"), [
      {
        type: "continueOnModelAnswer",
        requestId: "continue",
        sessionId: id,
        error,
      },
    ]);
    assert.deepEqual(sessionStore.get(id), row);
    assert.deepEqual(sessionStore.bindings(id), bindings);
    assert.equal(acquire.mock.calls.length, 0);
    assert.equal(wake.mock.calls.length, 0);

    const stale = { ...row!.pendingRuntime!, model };
    sessionStore.setPendingRuntime(id, stale);
    assert.equal(await pendingSwitchHandoffTokens(id), null);
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId: id,
      requestId: "stale-targets",
    });
    assert.deepEqual(
      answers(sent, "sessionAccountMoveTargets").at(-1)?.accounts,
      [],
    );
    assert.equal(
      answers(sent, "sessionAccountMoveTargets").at(-1)?.boundEligible,
      false,
    );
    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      requestId: "partial",
      thinkingLevel: "low",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "partial",
      sessionId: id,
      error,
    });
    assert.deepEqual(sessionStore.get(id)?.pendingRuntime, stale);
    assert.equal(wake.mock.calls.length, 0);
    await connection.handle({
      type: "clearPendingRuntime",
      sessionId: id,
      requestId: "reset",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "reset",
      sessionId: id,
    });
    assert.equal(sessionStore.get(id)?.pendingRuntime, undefined);
    assert.deepEqual(sessionStore.bindings(id), bindings);
  } finally {
    acquire.mockRestore();
    connection.dispose();
  }
});

test("the list says whether the bound account itself can run the next turn, by the rules a selection naming it applies with", async () => {
  const a = account("Bound A");
  const b = account("Bound B", true);
  const id = session(a);
  const { sent, connection } = connect();
  const verdict = async (sessionId: string, requestId: string) => {
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId,
      requestId,
    });
    const answer = answers(sent, "sessionAccountMoveTargets").at(-1);
    assert.equal(answer?.requestId, requestId);
    assert.equal(answer?.error, undefined);
    return {
      boundEligible: answer?.boundEligible,
      listed: (answer?.accounts ?? [])
        .map((target) => target.id)
        .filter((target) => [a, b].includes(target)),
    };
  };
  try {
    assert.deepEqual(await verdict(id, "ok"), {
      boundEligible: true,
      listed: [b],
    });
    // Disabled: B is the only account that can run it.
    profiles.setCredentialProfileEnabled(a, false);
    assert.deepEqual(await verdict(id, "disabled"), {
      boundEligible: false,
      listed: [b],
    });
    profiles.setCredentialProfileEnabled(a, true);
    // Its listing no longer offers the session's model.
    offers.set(a, { provider: "openai-codex", id: "gpt-other" });
    assert.deepEqual(await verdict(id, "lacks-model"), {
      boundEligible: false,
      listed: [b],
    });
    offers.set(a, { provider: "openai-codex", id: "gpt-5.5" });
    // A session requiring an enterprise account, bound to a personal one.
    const enterprise = session(a, "user", true);
    assert.deepEqual(await verdict(enterprise, "enterprise"), {
      boundEligible: false,
      listed: [b],
    });
  } finally {
    connection.dispose();
  }
});

test("answers a refusal as the change's error, nothing pending", async () => {
  const a = account("Refuse A");
  const off = account("Refuse Off");
  profiles.setCredentialProfileEnabled(off, false);
  const id = session(a);
  const internal = session(a, "internal");
  const deleted = session(a);
  sessionStore.markDeleted(deleted);
  const { sent, connection } = connect();
  try {
    for (const [sessionId, target, error] of [
      [id, off, "Refuse Off is disabled."],
      [internal, off, "Only a user session can change its model or account."],
      [deleted, off, "Session does not exist or was deleted."],
    ] as const) {
      await connection.handle({
        type: "setPendingRuntime",
        sessionId,
        account: { kind: "account", id: target },
        requestId: `refuse-${sessionId}`,
      });
      assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
        type: "pendingRuntimeAnswer",
        requestId: `refuse-${sessionId}`,
        sessionId,
        error,
      });
    }
    assert.equal(sessionStore.get(id)?.credentialProfileId, a);
    assert.equal(sessionStore.get(id)?.pendingRuntime, undefined);
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId: internal,
      requestId: "list-internal",
    });
    assert.deepEqual(answers(sent, "sessionAccountMoveTargets").at(-1), {
      type: "sessionAccountMoveTargets",
      requestId: "list-internal",
      sessionId: internal,
      error: "Only a user session can move to another account.",
    });
    assert.equal(answers(sent, "error").length, 0);
  } finally {
    connection.dispose();
  }
});

function claudeAccount(name: string): string {
  const p = profiles.createCredentialProfile({ name, provider: "claude" });
  // A fake credential file: only its presence keeps the login healthy.
  mkdirSync(profiles.claudeConfigDir(p.id), { recursive: true });
  writeFileSync(
    join(profiles.claudeConfigDir(p.id), ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "fake-access",
        refreshToken: "fake-refresh",
        expiresAt: Date.now() + 86400_000,
      },
    }),
  );
  accounts.push(p.id);
  return p.id;
}

test("a Claude account whose listing lacks the session's model is no target and is refused", async () => {
  const before = getSettings().claudeSdk;
  updateSettings({ claudeSdk: { ...before, enabled: true } });
  const from = claudeAccount("Claude From");
  const team = claudeAccount("Claude Team");
  const lacking = claudeAccount("Claude Private");
  resetClaudeAccountModelsForTests({
    read: async (id) =>
      id === lacking
        ? ["claude-opus-5-5", "claude-sonnet-5-5"]
        : ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  });
  const id = `account-move-message-${sequence++}`;
  sessionStore.upsert({
    id,
    harness: "claude-sdk",
    agentType: "assistant",
    credentialProfileId: from,
  });
  sessions.push(id);
  const driver = new FakeRuntimeDriver(id) as InstanceType<
    typeof FakeRuntimeDriver
  > & {
    modelSelection(): {
      model: { provider: string; id: string };
      thinkingLevel: "high";
    };
    switchAccount(profileId: string, admit: () => void): Promise<void>;
  };
  driver.modelSelection = () => ({
    model: { provider: "claude-sdk", id: "haiku" },
    thinkingLevel: "high",
  });
  driver.switchAccount = async () => {
    throw new Error("setting a pending account never switches");
  };
  setAccountMoveHostForTests({ resident: async () => driver });
  const { sent, connection } = connect();
  try {
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId: id,
      requestId: "claude-list",
    });
    const listed = answers(sent, "sessionAccountMoveTargets").at(-1)?.accounts;
    assert.ok(listed?.some((target) => target.id === team));
    assert.ok(!listed?.some((target) => target.id === lacking));

    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      account: { kind: "account", id: lacking },
      requestId: "claude-move",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "claude-move",
      sessionId: id,
      error:
        "Claude Private can't run Haiku. Refresh the model list or sign in again to retry.",
    });
    assert.equal(sessionStore.get(id)?.credentialProfileId, from);
    assert.equal(sessionStore.get(id)?.pendingRuntime, undefined);
  } finally {
    connection.dispose();
    resetClaudeAccountModelsForTests();
    updateSettings({ claudeSdk: before });
  }
});

/** PRIVATE minus `claude-fable-5-2`: the evidence file's Y listing. */
const Y_LISTING = [
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-fable-5",
];

test.each([
  {
    pinned: true,
    error:
      "Claude Y can't run claude-fable-5-2, the version this session is pinned to.",
  },
  { pinned: false, error: undefined },
])(
  "a 5-2-pinned fable session is refused an account without 5-2 (pinned: $pinned)",
  async ({ pinned, error }) => {
    const before = getSettings().claudeSdk;
    updateSettings({ claudeSdk: { ...before, enabled: true } });
    const from = claudeAccount("Claude From");
    const y = claudeAccount("Claude Y");
    resetClaudeAccountModelsForTests({
      read: async (id) =>
        id === y ? Y_LISTING : [...Y_LISTING, "claude-fable-5-2"],
    });
    const id = `account-move-message-${sequence++}`;
    sessionStore.upsert({
      id,
      harness: "claude-sdk",
      agentType: "assistant",
      credentialProfileId: from,
    });
    sessions.push(id);
    if (pinned)
      sessionStore.freezeAgent(
        id,
        JSON.stringify({
          name: "pinned-fable",
          blob: "0".repeat(40),
          persona: "assistant",
          provider: "claude-sdk",
          model: "fable",
          pinnedModel: "claude-fable-5-2",
          effort: "high",
          runtimeSource: "definition",
          denyTools: [],
          skills: [],
          body: "",
        }),
      );
    const driver = new FakeRuntimeDriver(id) as InstanceType<
      typeof FakeRuntimeDriver
    > & {
      modelSelection(): {
        model: { provider: string; id: string };
        thinkingLevel: "high";
      };
      switchAccount(profileId: string, admit: () => void): Promise<void>;
    };
    driver.modelSelection = () => ({
      model: { provider: "claude-sdk", id: "fable" },
      thinkingLevel: "high",
    });
    driver.switchAccount = async () => {
      throw new Error("setting a pending account never switches");
    };
    setAccountMoveHostForTests({ resident: async () => driver });
    const { sent, connection } = connect();
    try {
      await connection.handle({
        type: "setPendingRuntime",
        sessionId: id,
        account: { kind: "account", id: y },
        requestId: "pin-move",
      });
      assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
        type: "pendingRuntimeAnswer",
        requestId: "pin-move",
        sessionId: id,
        ...(error ? { error } : {}),
      });
      // Choosing an account never moves the session; the turn applies it.
      assert.equal(sessionStore.get(id)?.credentialProfileId, from);
      assert.deepEqual(
        sessionStore.get(id)?.pendingRuntime?.account,
        error ? undefined : { kind: "account", id: y },
      );
    } finally {
      connection.dispose();
      resetClaudeAccountModelsForTests();
      updateSettings({ claudeSdk: before });
    }
  },
);

test("an opus session pinned to claude-opus-5 lists and can choose an account offering that exact version", async () => {
  const before = getSettings().claudeSdk;
  updateSettings({ claudeSdk: { ...before, enabled: true } });
  const from = claudeAccount("Claude From");
  const legacy = claudeAccount("Claude Legacy");
  resetClaudeAccountModelsForTests({
    read: async (id) =>
      id === legacy
        ? ["claude-opus-5", "claude-sonnet-5-5"]
        : ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"],
  });
  const id = `account-move-message-${sequence++}`;
  sessionStore.upsert({
    id,
    harness: "claude-sdk",
    agentType: "assistant",
    credentialProfileId: from,
  });
  sessions.push(id);
  sessionStore.freezeAgent(
    id,
    JSON.stringify({
      name: "pinned-opus",
      blob: "0".repeat(40),
      persona: "assistant",
      provider: "claude-sdk",
      model: "opus",
      pinnedModel: "claude-opus-5",
      effort: "high",
      runtimeSource: "definition",
      denyTools: [],
      skills: [],
      body: "",
    }),
  );
  const driver = new FakeRuntimeDriver(id) as InstanceType<
    typeof FakeRuntimeDriver
  > & {
    modelSelection(): {
      model: { provider: string; id: string };
      thinkingLevel: "high";
    };
    switchAccount(profileId: string, admit: () => void): Promise<void>;
  };
  driver.modelSelection = () => ({
    model: { provider: "claude-sdk", id: "opus" },
    thinkingLevel: "high",
  });
  driver.switchAccount = async () => {
    throw new Error("setting a pending account never switches");
  };
  setAccountMoveHostForTests({ resident: async () => driver });
  const { sent, connection } = connect();
  try {
    await connection.handle({
      type: "listSessionAccountMoveTargets",
      sessionId: id,
      requestId: "legacy-list",
    });
    const listed = answers(sent, "sessionAccountMoveTargets").at(-1)?.accounts;
    assert.ok(listed?.some((target) => target.id === legacy));

    await connection.handle({
      type: "setPendingRuntime",
      sessionId: id,
      account: { kind: "account", id: legacy },
      requestId: "legacy-move",
    });
    assert.deepEqual(answers(sent, "pendingRuntimeAnswer").at(-1), {
      type: "pendingRuntimeAnswer",
      requestId: "legacy-move",
      sessionId: id,
    });
    assert.deepEqual(sessionStore.get(id)?.pendingRuntime?.account, {
      kind: "account",
      id: legacy,
    });
  } finally {
    connection.dispose();
    resetClaudeAccountModelsForTests();
    updateSettings({ claudeSdk: before });
  }
});

test("validates the messages before any effect", () => {
  for (const valid of [
    { type: "listSessionAccountMoveTargets", sessionId: "s", requestId: "r" },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      account: { kind: "account", id: "cp" },
    },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      model: { provider: "openai-codex", id: "gpt-5.5" },
      thinkingLevel: "high",
      account: { kind: "automatic" },
    },
    { type: "clearPendingRuntime", sessionId: "s", requestId: "r" },
  ])
    assert.ok(validateClientMessage(valid).ok, JSON.stringify(valid));
  for (const invalid of [
    { type: "listSessionAccountMoveTargets", sessionId: "s" },
    { type: "listSessionAccountMoveTargets", sessionId: 1, requestId: "r" },
    { type: "setPendingRuntime", sessionId: "s", requestId: "r" },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      account: { kind: "account" },
    },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      account: { kind: "endpoint", id: "x" },
    },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      model: { provider: "openai-codex" },
    },
    {
      type: "setPendingRuntime",
      sessionId: "s",
      requestId: "r",
      thinkingLevel: "maximal",
    },
    { type: "clearPendingRuntime", sessionId: "s" },
    {
      type: "moveSessionAccount",
      sessionId: "s",
      credentialProfileId: "cp",
      requestId: "r",
    },
  ])
    assert.equal(
      validateClientMessage(invalid).ok,
      false,
      JSON.stringify(invalid),
    );
});
