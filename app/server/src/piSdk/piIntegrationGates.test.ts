/**
 * Integration gates reach pi engines as a command, and the Tools inspector
 * reads the engine's mirror (`docs/workers.md` "pi engine start resolution
 * (W9c-1)"): a settings flip changes a live session's active set and what
 * `find_tools` may load, a flip that lands while an open is in flight is
 * caught up before the acquisition resolves, a staged replacement commits
 * under the gates current at its commit, and the inspector and the native
 * loading facts equal the engine's own activation.
 *
 * Real pi sessions on the in-process Worker (real codec) and a local
 * OpenAI-compatible fixture provider; nothing here sends a prompt.
 *
 * Run: pnpm --filter @assistant/server test src/piSdk/piIntegrationGates.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "pi-integration-gates-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "openai-compatible.json"),
  JSON.stringify({
    enabled: true,
    name: "Fixture",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "fixture",
    models: [
      {
        id: "chosen",
        name: "chosen",
        input: ["text"],
        contextWindow: 100_000,
        maxTokens: 4_000,
        reasoning: false,
      },
    ],
  }),
);

await import("../hub.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { piStore } = await import("./piStore.ts");
const { findModelForProfile } = await import("./models.ts");
const { canonicalPiSessionPath } = await import("../sessionStorage.ts");
const { updateGithubSettings } = await import("../githubSettings.ts");
const { updateJiraSettings } = await import("../jiraSettings.ts");
const remoteTools = await import("../remoteTools.ts");
const { notifyIntegrationToolsChanged } =
  await import("../integrationToolChanges.ts");
const { sessionToolExposure } = await import("../tools/sessionToolExposure.ts");
const { saveSettings } = await import("../settingsService.ts");
const { getSettings } = await import("../settings.ts");
const {
  nativePiSessionForTests,
  piToolActivationForTests,
  syncPiEngineMirrorForTests,
} = await import("./piEngine.ts");
const { answerNextInProcessWorkerCallForTests } =
  await import("../workers/inProcessWorker.ts");
const { decodeEngineCommand, decodeEngineOpen, ENGINE_METHODS } =
  await import("../workerProtocol/engineMethods.ts");
type PiEngineHandle = import("./piEngine.ts").PiEngineHandle;
type PiEngineOpenSpec = import("./piEngineHost.ts").PiEngineOpenSpec;
type PiLiveSession = import("./PiLiveSession.ts").PiLiveSession;

/** A deferred tool behind the GitHub gate, in the assistant's catalog. */
const GATED = "github_list_notifications";

const lives: PiLiveSession[] = [];

/** Flip the gate as a settings save does: write, then notify. */
function setGithub(enabled: boolean): void {
  updateGithubSettings({ enabled });
  notifyIntegrationToolsChanged();
}

afterEach(async () => {
  for (const live of lives.splice(0)) piStore.evict(live.key);
  setGithub(false);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Whether the engine's own gates let `find_tools` load `name`. */
function usable(engine: PiEngineHandle, name = GATED): boolean {
  return (
    piToolActivationForTests(engine)
      .exposure()
      .tools.find((tool) => tool.name === name)?.usable ?? false
  );
}

/** Whether pi exposes `name` to the model right now. */
function active(engine: PiEngineHandle, name = GATED): boolean {
  return nativePiSessionForTests(engine).getActiveToolNames().includes(name);
}

/** Ask the engine's own `find_tools` to load `name`. */
async function load(engine: PiEngineHandle, name = GATED): Promise<void> {
  await nativePiSessionForTests(engine)
    .getToolDefinition("find_tools")!
    .execute(
      `call-${Math.random()}`,
      { names: [name] },
      undefined,
      undefined,
      {} as never,
    );
}

async function chosen() {
  const model = await findModelForProfile(
    "openai-compatible",
    "openai-compatible",
    "chosen",
  );
  assert.ok(model);
  return model;
}

/** A persisted assistant transcript on the fixture model. */
function transcript(id: string): string {
  const file = canonicalPiSessionPath(id);
  mkdirSync(dirname(file), { recursive: true });
  const at = new Date().toISOString();
  const message = (
    entryId: string,
    parentId: string,
    body: Record<string, unknown>,
  ) => ({
    type: "message",
    id: entryId,
    parentId,
    timestamp: at,
    message: { ...body, timestamp: Date.now() },
  });
  writeFileSync(
    file,
    [
      { type: "session", version: 3, id, timestamp: at, cwd: tmp },
      {
        type: "model_change",
        id: `${id}-model`,
        parentId: null,
        timestamp: at,
        provider: "openai-compatible",
        modelId: "chosen",
      },
      message(`${id}-user`, `${id}-model`, { role: "user", content: "hi" }),
      message(`${id}-reply`, `${id}-user`, {
        role: "assistant",
        content: [{ type: "text", text: "hello" }],
        api: "openai-completions",
        provider: "openai-compatible",
        model: "chosen",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
      }),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: "openai-compatible",
  });
  return file;
}

/**
 * Hold the next open: run the real handler, then flip the gate on and notify
 * while the server still awaits the answer, so nothing live hears the flip.
 */
function flipWhileOpening(): () => PiEngineOpenSpec {
  let spec: PiEngineOpenSpec | undefined;
  answerNextInProcessWorkerCallForTests(
    ENGINE_METHODS.open,
    async (payload, signal, real) => {
      spec = decodeEngineOpen(payload).spec as PiEngineOpenSpec;
      const answer = await real(payload, signal);
      setGithub(true);
      return answer;
    },
  );
  return () => {
    assert.ok(spec, "the Worker decoded an open");
    return spec;
  };
}

test("a settings flip changes a live session's active set and find_tools' usable set, and changes them back", async () => {
  setGithub(false);
  const live = await piStore.acquireNew("assistant", await chosen(), "off", {
    cwd: tmp,
    credentialProfileId: "openai-compatible",
  });
  lives.push(live);
  const { engine } = live;
  assert.equal(usable(engine), false);
  await load(engine);
  assert.equal(active(engine), false, "a gated-off tool does not load");

  setGithub(true);
  await vi.waitFor(() => assert.equal(usable(engine), true));
  // A flip makes a tool usable; only find_tools loads it.
  assert.equal(active(engine), false);
  await load(engine);
  assert.equal(active(engine), true);

  setGithub(false);
  await vi.waitFor(() => assert.equal(usable(engine), false));
  assert.equal(active(engine), false, "the gate hides a loaded tool");

  setGithub(true);
  await vi.waitFor(() => assert.equal(active(engine), true));
  assert.equal(usable(engine), true);
});

test("a flip that lands while a new, forked or reopened session is opening is caught up before it is returned", async () => {
  const opened: Array<[string, PiEngineOpenSpec, PiLiveSession]> = [];
  const parentFile = transcript("gates-parent");
  const reopenFile = transcript("gates-reopen");

  setGithub(false);
  let spec = flipWhileOpening();
  const created = await piStore.acquireNew("assistant", await chosen(), "off", {
    cwd: tmp,
    credentialProfileId: "openai-compatible",
  });
  lives.push(created);
  opened.push(["new", spec(), created]);
  // Read before any await: the acquisition itself carried the flip.
  const createdUsable = usable(created.engine);

  setGithub(false);
  spec = flipWhileOpening();
  const forked = await piStore.forkSession(
    "assistant",
    parentFile,
    "gates-parent-reply",
    "at",
    "app-entry-1",
  );
  lives.push(forked);
  opened.push(["fork", spec(), forked]);
  const forkedUsable = usable(forked.engine);

  setGithub(false);
  spec = flipWhileOpening();
  const reopened = await piStore.acquireExisting(
    "assistant",
    reopenFile,
    "gates-reopen",
  );
  lives.push(reopened);
  opened.push(["cold reopen", spec(), reopened]);
  const reopenedUsable = usable(reopened.engine);

  assert.deepEqual(
    [createdUsable, forkedUsable, reopenedUsable],
    [true, true, true],
  );
  for (const [label, openSpec, live] of opened) {
    assert.equal(
      openSpec.integrationGates.github,
      false,
      `${label}: opened under the old gates`,
    );
    await load(live.engine);
    assert.equal(active(live.engine), true, `${label}: find_tools loads it`);
  }
});

test("a summary cap saved while the open's catch-up awaits its gate command is the cap the engine keeps", async () => {
  const original = getSettings().models.compactionSummaryTokenCap;
  const saveCap = (compactionSummaryTokenCap: number) =>
    saveSettings({
      models: { ...getSettings().models, compactionSummaryTokenCap },
    });
  // Every cap the Worker receives, in order; the gate command saves the
  // newer cap, then lets the Worker take time over the gates.
  const caps: unknown[] = [];
  let holdGates: (() => Promise<void>) | undefined;
  let stopped = false;
  let unrecord: (() => void) | undefined;
  const record = (): void => {
    unrecord = answerNextInProcessWorkerCallForTests(
      ENGINE_METHODS.command,
      async (payload, signal, real) => {
        if (!stopped) record();
        const { command, args } = decodeEngineCommand(payload);
        if (command === "setCompactionSummaryTokenCap")
          caps.push((args as unknown[])[0]);
        const hold = command === "setIntegrationGates" ? holdGates : undefined;
        holdGates = undefined;
        if (hold) await hold();
        return real(payload, signal);
      },
    );
  };
  try {
    setGithub(false);
    await saveCap(20_000);
    answerNextInProcessWorkerCallForTests(
      ENGINE_METHODS.open,
      async (payload, signal, real) => {
        const answer = await real(payload, signal);
        // Nothing is live yet: both reach the session only by catch-up.
        setGithub(true);
        await saveCap(16_000);
        record();
        return answer;
      },
    );
    holdGates = async () => {
      await saveCap(12_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const live = await piStore.acquireNew("assistant", await chosen(), "off", {
      cwd: tmp,
      credentialProfileId: "openai-compatible",
    });
    lives.push(live);
    await vi.waitFor(() => assert.ok(caps.includes(12_000)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(caps, [16_000, 12_000]);
  } finally {
    stopped = true;
    unrecord?.();
    await saveCap(original);
  }
});

test("a flip while an account reopen is staged reaches the replacement at its commit, and the inspector moves to it only then", async () => {
  setGithub(false);
  const live = await piStore.acquireExisting(
    "assistant",
    transcript("gates-staged"),
    "gates-staged",
  );
  lives.push(live);
  const resident = live.engine;
  // piStore's own stage and commit, without the session's engine swap: the
  // resident stays `live.engine`, so the replacement is released here.
  let committed = false;
  const staged = await (
    live as unknown as {
      reopenForAccount(profileId: string): Promise<{
        engine: PiEngineHandle;
        commit(): Promise<void>;
        dispose(): Promise<void>;
      }>;
    }
  ).reopenForAccount("openai-compatible");
  try {
    setGithub(true);
    await vi.waitFor(() => assert.equal(usable(resident), true));
    // Nothing is sent to a staged engine: it is not live.
    assert.equal(usable(staged.engine), false);
    await load(resident);
    await syncPiEngineMirrorForTests(resident);
    assert.deepEqual(
      sessionToolExposure(live.sessionId),
      piToolActivationForTests(resident).exposure(),
      "the resident still answers the inspector",
    );

    await staged.commit();
    committed = true;
    assert.equal(usable(staged.engine), true);
    assert.deepEqual(
      sessionToolExposure(live.sessionId),
      piToolActivationForTests(staged.engine).exposure(),
      "the committed replacement answers the inspector",
    );
  } finally {
    await (committed ? staged.engine.dispose() : staged.dispose());
  }
});

test("the inspector and the native loading facts equal the engine's activation after a find_tools load, a gate flip and a Plan flip", async () => {
  setGithub(true);
  const live = await piStore.acquireNew("assistant", await chosen(), "off", {
    cwd: tmp,
    credentialProfileId: "openai-compatible",
  });
  lives.push(live);
  const { engine } = live;
  const activation = piToolActivationForTests(engine);
  const agree = (label: string) => {
    assert.deepEqual(
      sessionToolExposure(live.sessionId),
      activation.exposure(),
      `${label}: inspector`,
    );
    assert.deepEqual(
      live.nativeFacts().live?.toolLoading,
      activation.loading(),
      `${label}: native loading`,
    );
  };

  await load(engine);
  // The load ran inside pi, outside any command; the mirror learns it here.
  await syncPiEngineMirrorForTests(engine);
  assert.equal(active(engine), true);
  agree("find_tools load");

  setGithub(false);
  await vi.waitFor(() => assert.equal(usable(engine), false));
  await syncPiEngineMirrorForTests(engine);
  agree("gate flip");
  const exposed = sessionToolExposure(live.sessionId)!.tools.find(
    (tool) => tool.name === GATED,
  );
  // Loaded natively, hidden by the gate: the two sets stay apart.
  assert.equal(
    live.nativeFacts().live?.toolLoading?.loadedToolNames.has(GATED),
    true,
  );
  assert.deepEqual([exposed?.usable, exposed?.loaded], [false, false]);

  await live.setMode("plan");
  agree("Plan flip");
});

test("a normal Settings save of the raw browser MCP switch reaches a live developer session, on and off", async () => {
  const RAW = "browser_mcp_call";
  const setRawMcp = (rawMcpEnabled: boolean) =>
    saveSettings({
      browserTools: { ...getSettings().browserTools, rawMcpEnabled },
    });
  await setRawMcp(false);
  const live = await piStore.acquireNew("developer", await chosen(), "off", {
    cwd: tmp,
    credentialProfileId: "openai-compatible",
  });
  lives.push(live);
  const { engine } = live;
  const activation = piToolActivationForTests(engine);
  const inspected = () =>
    sessionToolExposure(live.sessionId)!.tools.find(
      (tool) => tool.name === RAW,
    );
  try {
    assert.equal(usable(engine, RAW), false);

    await setRawMcp(true);
    await vi.waitFor(() => assert.equal(usable(engine, RAW), true));
    await load(engine, RAW);
    assert.equal(active(engine, RAW), true, "find_tools loads it");
    // The load ran inside pi, outside any command; the mirror learns it here.
    await syncPiEngineMirrorForTests(engine);
    assert.deepEqual(
      sessionToolExposure(live.sessionId),
      activation.exposure(),
    );
    assert.deepEqual([inspected()?.usable, inspected()?.loaded], [true, true]);

    await setRawMcp(false);
    await vi.waitFor(() => assert.equal(usable(engine, RAW), false));
    assert.equal(active(engine, RAW), false, "the gate hides the loaded tool");
    await syncPiEngineMirrorForTests(engine);
    assert.deepEqual(
      sessionToolExposure(live.sessionId),
      activation.exposure(),
    );
    assert.deepEqual(
      [inspected()?.usable, inspected()?.loaded],
      [false, false],
    );
  } finally {
    await setRawMcp(false);
  }
});

test("client mode: the gateway's Jira, Slack and Confluence tools are in a pi universe, gated by connection and their toggles, and refused before dispatch once disconnected", async () => {
  const calls: string[] = [];
  const uninstall = remoteTools.installRemoteToolPort({
    callFile: () => Promise.reject(new Error("unused")),
    uploads: {
      open: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      release: () => {},
    },
    call: (name) => {
      calls.push(name);
      return Promise.resolve({ ok: true, text: '{"key":"OPS-1"}' });
    },
    prepare: (name) => {
      calls.push(`prepare ${name}`);
      return Promise.reject(new Error("unused"));
    },
    apply: (name) => {
      calls.push(`apply ${name}`);
      return Promise.reject(new Error("unused"));
    },
  });
  const slackSearch = {
    name: "slack_search",
    description: "Search Slack messages.",
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: "slack:read",
  };
  const confluenceSearch = {
    name: "confluence_search",
    description: "Search Confluence pages.",
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: "confluence:read",
  };
  try {
    await updateJiraSettings({ enabled: true });
    await saveSettings({ slack: { enabled: true } });
    await saveSettings({ confluence: { enabled: true } });
    remoteTools.applyListing(
      remoteTools.acceptRemoteTools([
        {
          name: "jira_get_issue",
          description: "Fetch one Jira issue.",
          inputSchema: { type: "object", properties: {} },
          effect: "read",
          actionKey: "jira:read",
        },
        slackSearch,
        confluenceSearch,
      ]),
    );
    const live = await piStore.acquireNew("assistant", await chosen(), "off", {
      cwd: tmp,
      credentialProfileId: "openai-compatible",
    });
    lives.push(live);
    const { engine } = live;
    assert.equal(usable(engine, "jira_get_issue"), true);
    await load(engine, "jira_get_issue");
    assert.equal(active(engine, "jira_get_issue"), true);
    const call = () =>
      nativePiSessionForTests(engine)
        .getToolDefinition("jira_get_issue")!
        .execute(`call-${Math.random()}`, {}, undefined, undefined, {} as never)
        .catch((err: unknown) => err);
    await call();
    assert.deepEqual(calls, ["jira_get_issue"]);

    // Slack's tool follows Settings → Slack in the same live session.
    assert.equal(usable(engine, "slack_search"), true);
    await load(engine, "slack_search");
    assert.equal(active(engine, "slack_search"), true);
    await saveSettings({ slack: { enabled: false } });
    await vi.waitFor(() => assert.equal(usable(engine, "slack_search"), false));
    assert.equal(active(engine, "slack_search"), false);
    assert.equal(usable(engine, "jira_get_issue"), true);
    await saveSettings({ slack: { enabled: true } });
    await vi.waitFor(() => assert.equal(active(engine, "slack_search"), true));

    // Confluence's reads follow Settings → Confluence (Task-1439).
    assert.equal(usable(engine, "confluence_search"), true);
    await load(engine, "confluence_search");
    assert.equal(active(engine, "confluence_search"), true);
    await saveSettings({ confluence: { enabled: false } });
    await vi.waitFor(() =>
      assert.equal(usable(engine, "confluence_search"), false),
    );
    assert.equal(active(engine, "confluence_search"), false);
    assert.equal(usable(engine, "jira_get_issue"), true);
    await saveSettings({ confluence: { enabled: true } });
    await vi.waitFor(() =>
      assert.equal(active(engine, "confluence_search"), true),
    );

    // The relay drops: the gate goes off, and a retained call never dispatches.
    remoteTools.markDisconnected();
    await vi.waitFor(() =>
      assert.equal(usable(engine, "jira_get_issue"), false),
    );
    assert.equal(active(engine, "jira_get_issue"), false);
    assert.equal(active(engine, "slack_search"), false);
    assert.equal(active(engine, "confluence_search"), false);
    await call();
    assert.deepEqual(calls, ["jira_get_issue"]);

    // The redial's listing turns it back on in the same live session.
    remoteTools.applyListing(
      remoteTools.acceptRemoteTools([
        {
          name: "jira_get_issue",
          description: "Fetch one Jira issue.",
          inputSchema: { type: "object", properties: {} },
          effect: "read",
          actionKey: "jira:read",
        },
      ]),
    );
    await vi.waitFor(() =>
      assert.equal(active(engine, "jira_get_issue"), true),
    );
  } finally {
    uninstall();
    await saveSettings({ slack: { enabled: false } });
    await saveSettings({ confluence: { enabled: false } });
  }
});
