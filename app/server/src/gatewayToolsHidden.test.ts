/**
 * Hidden gateway tools in both harnesses (Task-1551 V6). The link's latest
 * listing hides a previously listed edge read (`slack_search`), an edge write
 * (`jira_mutate_issue`) and a turned-off Pandeck-hosted write
 * (`github_mutate_issue`): Claude's per-call active set and pi's snapshot
 * lose them (pi's `find_tools` too), each change notifies once, a stale call
 * is refused before its execute (Claude: `resolveSessionTool`; pi: the
 * server binding, Plan first), and a reset restores all three. Fake values.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test } from "vitest";
import type { ToolCallContext } from "./mcp/tool.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-tools-hidden-"));
process.env.HOME = home;

const remoteTools = await import("./remoteTools.ts");
const { subscribeIntegrationToolChanges } =
  await import("./integrationToolChanges.ts");
const { currentIntegrationToolGates, sameIntegrationGates } =
  await import("./tools/toolPolicy.ts");
const { agentToolsFor, eagerToolNamesFor, integrationGatedActiveToolNames } =
  await import("./tools/catalog.ts");
const { resolveSessionTool } = await import("./mcp/sessionToolServer.ts");
const { createPiToolActivation } = await import("./piSdk/toolActivation.ts");
const { piAppToolUnavailableReason } = await import("./piSdk/piStore.ts");
const { piAppToolBinding, toPiToolDefinitions } =
  await import("./piSdk/agentToolAdapter.ts");
const { registerAppToolSession } = await import("./workers/appToolHost.ts");
const { appToolExecutorFor } = await import("./workers/inProcessWorker.ts");
const { defineAgentTool } = await import("./mcp/tool.ts");
const { updateGithubSettings } = await import("./githubSettings.ts");
const { updateJiraSettings } = await import("./jiraSettings.ts");
const { updateSlackSettings } = await import("./slackSettings.ts");

updateGithubSettings({ enabled: true, token: "ghp_fake" });
await updateJiraSettings({ enabled: true });
updateSlackSettings({ enabled: true });

const HIDDEN = ["github_mutate_issue", "jira_mutate_issue", "slack_search"];
const NO_LONGER = (name: string) => `The gateway no longer offers ${name}.`;

/** The edge read, offered by a 1.11 listing, as the link applies it. */
const SLACK_SEARCH = remoteTools.acceptRemoteTools([
  {
    name: "slack_search",
    description: "A stub read.",
    inputSchema: { type: "object", properties: {} },
    effect: "read",
    actionKey: "slack:read",
  },
]);
const JIRA_WRITE = remoteTools.acceptRemoteTools([
  {
    name: "jira_mutate_issue",
    description: "A stub write.",
    inputSchema: { type: "object", properties: {} },
    effect: "write",
    actionKey: "jira:write",
    twoPhase: true,
  },
]);
const offered = [...SLACK_SEARCH, ...JIRA_WRITE];

const uninstall = remoteTools.installRemoteToolPort({} as never);
afterEach(() => remoteTools.applyListing(offered, []));
afterAll(() => {
  uninstall();
  rmSync(home, { recursive: true, force: true });
});

function hideAll(): void {
  // The edge read and write drop out of the listing; the GitHub write is off.
  remoteTools.applyListing([], ["github_mutate_issue"]);
}

test("the link's hidden names: known minus current plus the turned-off ones", () => {
  assert.equal(offered.length, 2, "both stub tools are accepted");
  remoteTools.applyListing(offered, []);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), []);
  hideAll();
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), HIDDEN);
  assert.deepEqual(currentIntegrationToolGates().gatewayToolsHidden, HIDDEN);
});

test("Claude: hidden names leave the active set and are refused before execute; one change notice each; reset restores", () => {
  remoteTools.applyListing(offered, []);
  const tools = agentToolsFor("assistant");
  const all = new Set(tools.map((tool) => tool.name));
  const config = {
    tools: () => tools,
    activeToolNames: () =>
      integrationGatedActiveToolNames("assistant", tools, all),
  };
  for (const name of HIDDEN)
    assert.ok(config.activeToolNames().has(name), `${name} before`);

  let notices = 0;
  const unsubscribe = subscribeIntegrationToolChanges(() => (notices += 1));
  hideAll();
  assert.equal(notices, 1);
  for (const name of HIDDEN) {
    assert.equal(config.activeToolNames().has(name), false, name);
    assert.throws(
      () => resolveSessionTool(config, name),
      new RegExp(`Tool ${name} is not enabled for this session`),
    );
  }
  remoteTools.applyListing(offered, []);
  assert.equal(notices, 2);
  unsubscribe();
  for (const name of HIDDEN) {
    assert.ok(config.activeToolNames().has(name), `${name} after reset`);
    assert.equal(resolveSessionTool(config, name).name, name);
  }
});

const CTX: ToolCallContext = {
  toolCallId: "hidden-1",
  session: { sessionId: "sess-hidden", harness: "pi", agentType: "assistant" },
};

test("pi: the snapshot hides them from the active set and find_tools; equal snapshots are the same; reset restores", async () => {
  remoteTools.applyListing(offered, []);
  const applied: Array<ReadonlySet<string>> = [];
  const open = currentIntegrationToolGates();
  const activation = createPiToolActivation({
    sessionId: `hidden-${Date.now()}`,
    agentType: "assistant",
    integrationGates: open,
    agentTools: agentToolsFor("assistant"),
    eagerToolNames: eagerToolNamesFor("assistant"),
    deferToolLoading: true,
    applyActiveToolNames: (names) => applied.push(new Set(names)),
  });
  try {
    activation.initialize(HIDDEN);
    for (const name of HIDDEN) assert.ok(applied.at(-1)!.has(name), name);

    hideAll();
    const hidden = currentIntegrationToolGates();
    assert.equal(sameIntegrationGates(open, hidden), false);
    // A copy of the same names compares equal: catch-up stays a no-op.
    assert.ok(
      sameIntegrationGates(hidden, {
        ...hidden,
        gatewayToolsHidden: [...hidden.gatewayToolsHidden],
      }),
    );
    activation.setIntegrationGates(hidden);
    for (const name of HIDDEN)
      assert.equal(applied.at(-1)!.has(name), false, name);
    const findTools = activation.piToolUniverse.find(
      (tool) => tool.name === "find_tools",
    )!;
    const result = await findTools.execute({ names: HIDDEN }, CTX);
    const payload = JSON.parse(
      (result.content[0] as { text: string }).text,
    ) as { loaded?: string[] };
    assert.deepEqual(payload.loaded ?? [], []);

    remoteTools.applyListing(offered, []);
    activation.setIntegrationGates(currentIntegrationToolGates());
    for (const name of HIDDEN)
      assert.ok(applied.at(-1)!.has(name), `${name} after reset`);
  } finally {
    activation.dispose();
  }
});

test("pi: a stale appTools.call to a hidden tool never reaches its execute, config or transport; Plan keeps precedence; reset admits it", async () => {
  remoteTools.applyListing(offered, []);
  const counts = { executed: 0, configs: 0, sent: 0 };
  const transport = () => (counts.sent += 1);
  const resolveConfig = () => {
    counts.configs += 1;
    return transport;
  };
  // Stands in for the real tool: its execute resolves the config, then sends.
  const tool = defineAgentTool({
    name: "github_mutate_issue",
    label: "Stub GitHub write",
    description: "stub",
    sideEffects: "external",
    parameters: { type: "object", properties: {} },
    async execute() {
      counts.executed += 1;
      resolveConfig()();
      return { content: [{ type: "text", text: "sent" }] };
    },
  });
  const sessionId = `sess-hidden-pi-${Date.now()}`;
  let mode: "build" | "plan" = "build";
  const config = {
    session: () => ({ ...CTX.session, sessionId }),
    unavailableReason: (t: typeof tool) => piAppToolUnavailableReason(mode, t),
  };
  const defs = toPiToolDefinitions([tool], {
    ...config,
    appTools: {
      routes: new Set([tool]),
      execute: appToolExecutorFor(sessionId),
    },
  });
  const dispose = registerAppToolSession(
    sessionId,
    piAppToolBinding([tool], config),
  );
  const call = () =>
    defs[0]!.execute(
      "stale-1",
      {},
      undefined as never,
      undefined as never,
      undefined as never,
    );
  try {
    hideAll();
    await assert.rejects(call(), { message: NO_LONGER("github_mutate_issue") });
    assert.deepEqual(counts, { executed: 0, configs: 0, sent: 0 });

    mode = "plan";
    await assert.rejects(call(), /not available in Plan mode/);
    assert.deepEqual(counts, { executed: 0, configs: 0, sent: 0 });
    mode = "build";

    remoteTools.applyListing(offered, []);
    const result = await call();
    assert.deepEqual(result.content, [{ type: "text", text: "sent" }]);
    assert.deepEqual(counts, { executed: 1, configs: 1, sent: 1 });
  } finally {
    dispose();
  }
});

test("pi cold sessions: one opened while a known tool was hidden regains it on reset; a tool first listed later is only in a newer session's universe", () => {
  hideAll();
  const applied: Array<ReadonlySet<string>> = [];
  const activation = createPiToolActivation({
    sessionId: `hidden-cold-${Date.now()}`,
    agentType: "assistant",
    integrationGates: currentIntegrationToolGates(),
    agentTools: agentToolsFor("assistant"),
    eagerToolNames: eagerToolNamesFor("assistant"),
    deferToolLoading: false,
    applyActiveToolNames: (names) => applied.push(new Set(names)),
  });
  try {
    activation.initialize([]);
    assert.equal(applied.at(-1)!.has("slack_search"), false);
    remoteTools.applyListing(offered, []);
    activation.setIntegrationGates(currentIntegrationToolGates());
    assert.ok(applied.at(-1)!.has("slack_search"), "regained on reset");

    // A read no listing offered this boot is not in the running universe.
    const universe = () =>
      new Set(activation.piToolUniverse.map((tool) => tool.name));
    assert.equal(universe().has("jira_stub_late"), false);
    remoteTools.applyListing(
      [
        ...offered,
        ...remoteTools.acceptRemoteTools([
          {
            name: "jira_stub_late",
            description: "A stub read.",
            inputSchema: { type: "object", properties: {} },
            effect: "read",
            actionKey: "jira:read",
          },
        ]),
      ],
      [],
    );
    activation.setIntegrationGates(currentIntegrationToolGates());
    assert.equal(universe().has("jira_stub_late"), false);
    assert.equal(applied.at(-1)!.has("jira_stub_late"), false);
    assert.ok(
      agentToolsFor("assistant").some((tool) => tool.name === "jira_stub_late"),
      "a session opened now registers it",
    );
  } finally {
    activation.dispose();
  }
});
