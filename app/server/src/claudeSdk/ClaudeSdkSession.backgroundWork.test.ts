import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { enableClaudeSdkForTests } from "../test/claudeSdkEnabled.ts";
import type {
  ClaudeQuery,
  ClaudeQueryParams,
  ClaudeSdkMessage,
  ClaudeSdkSeam,
  ClaudeSdkUserMessage,
} from "./sdkSeam.ts";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

const dataDir = mkdtempSync(join(tmpdir(), "claude-background-test-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { ClaudeSdkSession } = await import("../test/claudeSdkSession.ts");
const { backgroundWorkStore } = await import("../db/backgroundWorkStore.ts");
const { backgroundWorkSupervisor } =
  await import("../backgroundWork/supervisor.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { updateSettings } = await import("../settings.ts");
const { sessionSkills } = await import("../sessionSkills.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { setHubForTests } = await import("../peerPrompt.ts");
const { installDeliveryTestScheduler } =
  await import("../test/deliveryScheduler.ts");
const { setDeliveryWake } = await import("../deliveryWake.ts");
const { peerPromptStore } = await import("../db/peerPromptStore.ts");
const { holdAutomaticTurns, resumeAutomaticTurns } =
  await import("../automaticTurnHold.ts");
const { claudeBackgroundWorkBackend } =
  await import("./backgroundWorkBackend.ts");
const { sessionHookCallsServedForTests } =
  await import("../workers/sessionHookHost.ts");
const { SESSION_HOOK_METHODS } =
  await import("../workerProtocol/sessionHookMethods.ts");

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

// These suites drive Claude runs; the integration is off by default.
beforeEach(enableClaudeSdkForTests);

afterEach(() => {
  setHubForTests(undefined);
  setDeliveryWake(undefined);
});

class OutputQueue implements AsyncIterable<ClaudeSdkMessage> {
  private readonly values: ClaudeSdkMessage[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<ClaudeSdkMessage>) => void
  > = [];
  private closed = false;

  emit(message: ClaudeSdkMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.values.push(message);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

class FakeRetainedQuery implements ClaudeQuery {
  readonly output = new OutputQueue();
  readonly inputs: ClaudeSdkUserMessage[] = [];
  readonly stopped: string[] = [];
  closeCalls = 0;
  interruptCalls = 0;
  abortObserved = false;

  constructor(
    readonly params: ClaudeQueryParams,
    private readonly hangOnClose = false,
  ) {
    params.options?.abortController?.signal.addEventListener("abort", () => {
      this.abortObserved = true;
      this.output.close();
    });
    void this.consumeInput();
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage> {
    return this.output[Symbol.asyncIterator]();
  }

  close(): void {
    this.closeCalls += 1;
    if (!this.hangOnClose) this.output.close();
  }

  async interrupt(): Promise<void> {
    this.interruptCalls += 1;
  }

  /** Queued messages the session asked the CLI to drop, in order. */
  readonly cancelled: string[] = [];

  async cancelAsyncMessage(uuid: string): Promise<boolean> {
    this.cancelled.push(uuid);
    return true;
  }

  async stopTask(taskId: string): Promise<void> {
    this.stopped.push(taskId);
  }

  async setModel(): Promise<void> {}
  async setMaxThinkingTokens(): Promise<void> {}
  async applyFlagSettings(): Promise<void> {}

  private async consumeInput(): Promise<void> {
    if (typeof this.params.prompt === "string") return;
    for await (const message of this.params.prompt) this.inputs.push(message);
  }
}

function result(uuid: string): ClaudeSdkMessage {
  return {
    type: "result",
    subtype: "success",
    session_id: "provider-background",
    uuid,
    is_error: false,
    result: "done",
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      server_tool_use: {},
      service_tier: "standard",
    },
    modelUsage: {},
    permission_denials: [],
    stop_reason: null,
  } as unknown as ClaudeSdkMessage;
}

function chargedResult(uuid: string): ClaudeSdkMessage {
  return {
    ...(result(uuid) as unknown as Record<string, unknown>),
    total_cost_usd: 0.5,
    modelUsage: {
      "claude-sonnet-5": {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.5,
        contextWindow: 200_000,
      },
    },
  } as unknown as ClaudeSdkMessage;
}

/**
 * A result whose `modelUsage`/`total_cost_usd` are the RUNNING TOTAL for its
 * `query()` epoch so far — what the SDK says a streaming-input session reports.
 */
function runningTotalResult(uuid: string, scale: number): ClaudeSdkMessage {
  return {
    ...(result(uuid) as unknown as Record<string, unknown>),
    total_cost_usd: 0.5 * scale,
    modelUsage: {
      "claude-sonnet-5": {
        inputTokens: 10 * scale,
        outputTokens: 5 * scale,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.5 * scale,
        contextWindow: 200_000,
      },
    },
  } as unknown as ClaudeSdkMessage;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition was not reached");
}

function preToolHook(query: FakeRetainedQuery) {
  const hooks = query.params.options?.hooks;
  assert.ok(hooks?.PreToolUse?.[0]?.hooks[0]);
  return hooks.PreToolUse[0]!.hooks[0]!;
}

let serial = 0;
function makeHarness(
  graceSeconds = 30,
  options: {
    hangFirstQueryOnClose?: boolean;
    processCloseTimeoutMs?: number;
    credentialProfileId?: string;
  } = {},
): {
  session: InstanceType<typeof ClaudeSdkSession>;
  queries: FakeRetainedQuery[];
} {
  serial += 1;
  const id = `claude-background-${serial}`;
  sessionStore.upsert({
    id,
    scope: "user",
    harness: "claude-sdk",
    agentType: "developer",
  });
  if (options.credentialProfileId)
    sessionStore.upsert({
      id,
      harness: "claude-sdk",
      agentType: "developer",
      credentialProfileId: options.credentialProfileId,
    });
  updateSettings({
    backgroundWork: {
      enabled: true,
      ownerSessionCap: 20,
      taskLifetimeMinutes: 60,
      claudeEmptyHostGraceSeconds: graceSeconds,
    },
  });
  const queries: FakeRetainedQuery[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      const query = new FakeRetainedQuery(
        params,
        options.hangFirstQueryOnClose === true && queries.length === 0,
      );
      queries.push(query);
      return query;
    },
  };
  return {
    session: new ClaudeSdkSession(id, {
      seam: async () => seam,
      agentType: "developer",
      ...(options.credentialProfileId
        ? { credentialProfileId: options.credentialProfileId }
        : {}),
      ...(options.processCloseTimeoutMs !== undefined
        ? { processCloseTimeoutMs: options.processCloseTimeoutMs }
        : {}),
    }),
    queries,
  };
}

/**
 * Run a turn that launches background work and then fails, so the session is
 * left idle on a retained host whose background job is still running.
 */
async function idleOnRetainedBackgroundWork(
  session: InstanceType<typeof ClaudeSdkSession>,
  queries: ReturnType<typeof makeHarness>["queries"],
) {
  const turn = session
    .createRuntimeAdapter()
    .prompt("launch background work then fail");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "held-background-job", run_in_background: true },
      tool_use_id: "switch-bg-tool",
    },
    "switch-bg-tool",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "switch-bg-task",
    tool_use_id: "switch-bg-tool",
    description: "held job",
    task_type: "shell",
    uuid: "switch-bg-start",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(
    () =>
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
        ?.state === "running",
  );
  query.output.emit({
    ...result("switch-failure"),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Usage limit reached"],
    api_error_status: 429,
  } as unknown as ClaudeSdkMessage);
  await turn;
  return query;
}

test("account switching refuses a retained host with active background work without killing it", async () => {
  const profiles = await import("../credentialProfiles.ts");
  const a = profiles.createCredentialProfile({
    name: "Retained A",
    provider: "claude",
  }).id;
  const b = profiles.createCredentialProfile({
    name: "Retained B",
    provider: "claude",
  }).id;
  const { session, queries } = makeHarness(30, { credentialProfileId: a });
  try {
    const query = await idleOnRetainedBackgroundWork(session, queries);
    await assert.rejects(
      session.switchAccount(b, () => {}),
      /Background work still holds/,
    );
    assert.equal(session.credentialProfileId, a);
    assert.equal(sessionStore.get(session.id)?.credentialProfileId, a);
    assert.equal(query.closeCalls, 0);
    assert.equal(query.abortObserved, false);
    assert.equal(backgroundWorkStore.hostForOwner(session.id)?.state, "live");
    assert.equal(
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]?.state,
      "running",
    );
  } finally {
    session.dispose();
    profiles.setCredentialProfileEnabled(a, false);
    profiles.setCredentialProfileEnabled(b, false);
  }
});

test("an engine switch refuses a retained host with active background work without killing it", async () => {
  const { AccountSwitchBlockedError } =
    await import("../session/runtime/accountRecoveryAdmission.ts");
  const { session, queries } = makeHarness(30);
  try {
    const query = await idleOnRetainedBackgroundWork(session, queries);
    const refused = await session
      .closeForEngineSwitch(() => {})
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    // The switching turn holds on this error ("Waiting for background work").
    assert.ok(refused instanceof AccountSwitchBlockedError);
    assert.match(refused.message, /Stop it before switching engines/);
    assert.equal(query.closeCalls, 0);
    assert.equal(query.abortObserved, false);
    assert.equal(backgroundWorkStore.hostForOwner(session.id)?.state, "live");
    assert.equal(
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]?.state,
      "running",
    );
  } finally {
    session.dispose();
  }
});

test("ordinary Claude turns close their transient process at result", async () => {
  const { session, queries } = makeHarness();
  const turn = session.createRuntimeAdapter().prompt("hello");
  await until(() => queries.length === 1);
  queries[0]!.output.emit(result("ordinary-result"));
  await turn;
  assert.equal(queries[0]!.closeCalls, 1);
  session.dispose();
});

test("a closing ordinary process cannot finish the next prompt", async () => {
  const { session, queries } = makeHarness(30, {
    hangFirstQueryOnClose: true,
    processCloseTimeoutMs: 5,
  });
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("first");
  await until(() => queries.length === 1);
  queries[0]!.output.emit(result("stuck-first-result"));
  await first;

  let secondSettled = false;
  const second = adapter.prompt("second").then((value) => {
    secondSettled = true;
    return value;
  });
  await until(() => queries.length === 2);
  assert.equal(
    queries[0]!.abortObserved,
    true,
    "the bounded close wait falls back to the epoch abort controller",
  );
  assert.equal(
    secondSettled,
    false,
    "the old query finalizer must not complete the new turn while its prompt is still unanswered",
  );
  queries[1]!.output.emit(result("second-after-abort"));
  await second;
  session.dispose();
});

test("a query construction throw unregisters its background host", async () => {
  serial += 1;
  const id = `claude-background-${serial}`;
  sessionStore.upsert({
    id,
    scope: "user",
    harness: "claude-sdk",
    agentType: "developer",
  });
  const session = new ClaudeSdkSession(id, {
    seam: async () => ({
      query() {
        throw new Error("query construction failed");
      },
    }),
    agentType: "developer",
  });
  await session.createRuntimeAdapter().prompt("fail before query exists");
  assert.equal(claudeBackgroundWorkBackend.registeredHostCount(id), 0);
  session.dispose();
});

test("an unknown provider task is durably observed despite disabled policy", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const blockerId = `observed-cap-blocker-${serial}`;
  sessionStore.upsert({
    id: blockerId,
    scope: "user",
    harness: "claude-sdk",
    agentType: "developer",
  });
  updateSettings({
    backgroundWork: {
      enabled: true,
      ownerSessionCap: 1,
      taskLifetimeMinutes: 60,
      claudeEmptyHostGraceSeconds: 30,
    },
  });
  const blocker = backgroundWorkSupervisor.admit({
    ownerSessionId: blockerId,
    backend: "claude-query",
    kind: "shell",
    label: "capacity blocker",
    sourceRequestId: "capacity-blocker",
    hostEpochKey: "capacity-blocker-epoch",
  });
  assert.equal(blocker.admitted, true);
  updateSettings({
    backgroundWork: {
      enabled: false,
      ownerSessionCap: 1,
      taskLifetimeMinutes: 60,
      claudeEmptyHostGraceSeconds: 30,
    },
  });

  const turn = session.createRuntimeAdapter().prompt("observe unknown work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  query.output.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "vendor-observed",
        task_type: "future-native-background",
        description: "unexpected provider work",
      },
    ],
    uuid: "observed-level",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-observed",
    tool_use_id: "unadmitted-tool-use",
    description: "unexpected provider work",
    task_type: "future-native-background",
    uuid: "observed-started",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(
    () =>
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
        ?.providerTaskId === "vendor-observed",
  );
  const observed = backgroundWorkStore.listItems({
    ownerSessionId: session.id,
  })[0]!;
  assert.equal(observed.provenance, "observed-over-cap");
  assert.equal(
    blocker.admitted
      ? backgroundWorkStore.getItem(blocker.item.id)?.state
      : undefined,
    "pending-launch",
    "the over-cap observation never evicts the existing slot holder",
  );
  assert.equal(query.closeCalls, 0, "observation lazily retains the query");

  query.output.emit(result("observed-result"));
  await turn;
  query.output.emit({
    type: "system",
    subtype: "task_notification",
    task_id: "vendor-observed",
    tool_use_id: "unadmitted-tool-use",
    status: "completed",
    output_file: "",
    summary: "observed work finished",
    uuid: "observed-notification",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  if (blocker.admitted) await backgroundWorkSupervisor.launch(blocker);
  session.dispose();
});

test("background admission lazily retains one query and binds after the level signal", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("start background work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  const pre = preToolHook(query);
  const hookResult = await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 1", run_in_background: true },
      tool_use_id: "tool-bg-1",
    },
    "tool-bg-1",
    { signal: new AbortController().signal },
  );
  assert.equal((hookResult as { continue?: boolean }).continue, true);
  assert.equal(
    backgroundWorkStore.listItems({ ownerSessionId: session.id }).length,
    1,
  );
  // The row says what the job IS, from the tool input: no description was
  // given, so the command's first line is the title and the command travels.
  const admitted = backgroundWorkStore.listItems({
    ownerSessionId: session.id,
  })[0]!;
  assert.equal(admitted.label, "sleep 1");
  assert.equal(admitted.command, "sleep 1");
  assert.equal(admitted.description, undefined);
  // The model learns the job's PA id beside the call, and how to say nobody
  // waits on it: Claude's own task id is not one background_tasks accepts.
  const context = (
    hookResult as { hookSpecificOutput?: { additionalContext?: string } }
  ).hookSpecificOutput?.additionalContext;
  assert.match(context ?? "", new RegExp(`task ${admitted.id} `));
  assert.match(context ?? "", /set_intent/);

  query.output.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "vendor-1", task_type: "shell", description: "sleep" }],
    uuid: "level-1",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(
    () =>
      backgroundWorkStore.listItems({ ownerSessionId: session.id }).length ===
      1,
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-1",
    tool_use_id: "tool-bg-1",
    description: "sleep",
    task_type: "shell",
    uuid: "started-1",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("first-result"));
  await first;
  assert.equal(query.closeCalls, 0, "the admitted task retains its process");
  assert.equal(
    backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
      ?.providerTaskId,
    "vendor-1",
  );

  const second = adapter.prompt("status please");
  await until(() => query.inputs.length === 2);
  query.output.emit(result("second-result"));
  await second;
  assert.equal(queries.length, 1, "later input uses the retained process");

  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  const compact = session.compactContext();
  await until(() => query.inputs.length === 3);
  query.output.emit({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: {
      trigger: "manual",
      pre_tokens: 10_000,
      post_tokens: 2_000,
    },
    uuid: "compact-boundary",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("compact-result"));
  const compacted = await compact;
  assert.equal(compacted.kind, "compacted");
  assert.equal(
    queries.length,
    1,
    "in-band compact does not start a second query",
  );
  session.discardSyntheticTool();

  const tmpDir = query.params.options?.env?.TMPDIR;
  assert.ok(tmpDir);
  const taskOutputRoot = join(
    tmpDir,
    `claude-${process.getuid?.() ?? 0}`,
    "cwd-slug",
    "provider-session",
    "tasks",
  );
  mkdirSync(taskOutputRoot, { recursive: true });
  const taskOutputFile = join(taskOutputRoot, "vendor-1.output");
  writeFileSync(taskOutputFile, "captured background output\n");
  query.output.emit({
    type: "system",
    subtype: "task_notification",
    task_id: "vendor-1",
    tool_use_id: "tool-bg-1",
    status: "completed",
    output_file: taskOutputFile,
    summary: "background shell finished",
    uuid: "notification-1",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  const retainedHost = backgroundWorkStore.hostForOwner(session.id);
  assert.ok(retainedHost);
  const retainedOriginItemId = claudeBackgroundWorkBackend.firstActiveItemId(
    session.id,
    retainedHost.epochKey,
  );
  assert.ok(
    retainedOriginItemId,
    "the completed task remains the provider-turn origin during quiet grace",
  );
  await until(
    () =>
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
        ?.state === "completed",
  );
  const completedItem = backgroundWorkStore.listItems({
    ownerSessionId: session.id,
  })[0]!;
  assert.ok(completedItem.evidence?.artifactId);
  assert.equal(completedItem.evidence?.originalBytes, 27);
  assert.equal(completedItem.evidence?.capturedBytes, 27);
  assert.equal(completedItem.evidence?.text, true);
  assert.equal(completedItem.evidence?.truncated, false);
  assert.equal(JSON.stringify(completedItem).includes(taskOutputFile), false);
  const stopHook = query.params.options?.hooks?.Stop?.[0]?.hooks[0];
  assert.ok(stopHook);
  const stopsServed = sessionHookCallsServedForTests(SESSION_HOOK_METHODS.stop);
  await stopHook(
    {
      hook_event_name: "Stop",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      stop_hook_active: false,
      background_tasks: [
        {
          id: "vendor-1",
          type: "shell",
          status: "completed",
          description: "stale completion snapshot",
        },
      ],
    },
    undefined,
    { signal: new AbortController().signal },
  );
  assert.equal(
    sessionHookCallsServedForTests(SESSION_HOOK_METHODS.stop),
    stopsServed + 1,
    "the Stop reconciliation ran on the server",
  );
  assert.equal(
    backgroundWorkStore.listItems({ ownerSessionId: session.id }).length,
    1,
    "a stale Stop snapshot does not resurrect the completed row",
  );

  query.output.emit({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Background follow-up." },
    },
    parent_tool_use_id: null,
    uuid: "provider-stream",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => session.isRunning);
  backgroundWorkSupervisor.setOrdinaryTurnActiveHandler(
    (ownerSessionId) => ownerSessionId === session.id && session.isRunning,
  );
  await backgroundWorkSupervisor.stopAllOwner({
    ownerSessionId: session.id,
    sourceRequestId: "human-stop-all",
    reason: "the human stopped all background work",
  });
  assert.equal(
    query.interruptCalls,
    1,
    "Stop-all interrupts a provider-origin turn despite the ordinary boundary",
  );
  query.output.emit({
    type: "assistant",
    uuid: "provider-assistant",
    session_id: "provider-background",
    parent_tool_use_id: null,
    message: {
      id: "provider-message",
      model: "claude-sonnet-5",
      content: [{ type: "text", text: "Background follow-up." }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("provider-result"));
  await until(() => !session.isRunning);
  const providerText = session
    .snapshot()
    .flatMap((message) => message.blocks)
    .filter(
      (block) =>
        block.kind === "text" && block.text === "Background follow-up.",
    );
  assert.equal(providerText.length, 1, "the provider turn is normalized once");
  const providerEntry = session
    .toRecord()
    .entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.role === "assistant" &&
        entry.content.some(
          (block) =>
            block.type === "text" && block.text === "Background follow-up.",
        ),
    );
  assert.equal(
    providerEntry?.type === "message" && providerEntry.role === "assistant"
      ? providerEntry.stopReason
      : undefined,
    "aborted",
    "Stop-all records the interrupted provider-origin turn as aborted",
  );
  const durableProviderEntry = sessionRuntime
    .get(session.id)
    ?.getSnapshot()
    .entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.role === "assistant" &&
        entry.content.some(
          (block) =>
            block.type === "text" && block.text === "Background follow-up.",
        ),
    );
  assert.deepEqual(
    durableProviderEntry?.type === "message" &&
      durableProviderEntry.role === "assistant"
      ? durableProviderEntry.origin
      : undefined,
    {
      kind: "system",
      source: `claude-background:${completedItem.id}`,
      label: completedItem.label,
    },
    "the provider turn names the job whose report woke it, by its title",
  );
  assert.equal(retainedOriginItemId, completedItem.id);
  backgroundWorkSupervisor.setOrdinaryTurnActiveHandler(() => false);
  session.dispose();
});

test("compact refuses an outstanding denied provider result and drops its usage", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("retain for compact");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-compact-race",
    },
    "tool-compact-race",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("compact-race-initial"));
  await turn;
  const host = backgroundWorkStore.hostForOwner(session.id);
  assert.ok(host);
  await claudeBackgroundWorkBackend.stopAll({
    ownerSessionId: session.id,
    sourceRequestId: "prepare-denied-provider-turn",
    attempt: 1,
    reason: "prepare denied provider turn",
    itemIds: activeItemIds(session.id),
    protectOrdinaryTurn: true,
  });
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "denied-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1);

  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  const attempt = session.compactContext().then(
    () => ({ kind: "resolved" as const, message: "" }),
    (error: unknown) => ({
      kind: "rejected" as const,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  const beforeStaleResult = await Promise.race([
    attempt,
    new Promise<{ kind: "timeout"; message: string }>((resolve) =>
      setTimeout(() => resolve({ kind: "timeout", message: "" }), 20),
    ),
  ]);
  query.output.emit(chargedResult("denied-provider-result"));
  const finalAttempt = await attempt;
  assert.equal(beforeStaleResult.kind, "rejected");
  assert.match(
    finalAttempt.message,
    /still settling an interrupted background/,
  );
  assert.equal(
    session.toRecord().usage?.cost,
    0,
    "a denied provider result has no owning turn and contributes no usage",
  );
  session.discardSyntheticTool();
  session.dispose();
});

test("a missing foreign result leaves a reload-visible durable error entry", async () => {
  const { session, queries } = makeHarness(30, { processCloseTimeoutMs: 10 });
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain for timer failure");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-timer-failure",
    },
    "tool-timer-failure",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("timer-failure-initial"));
  await first;
  await claudeBackgroundWorkBackend.stopAll({
    ownerSessionId: session.id,
    sourceRequestId: "timer-failure-stop-all",
    attempt: 1,
    reason: "test timer failure",
    itemIds: activeItemIds(session.id),
    protectOrdinaryTurn: true,
  });
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "timer-failure-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1);
  const prompted = adapter.prompt("this prompt must get an explanation");
  await prompted;
  const entries = session.timelineEntries();
  const marker = entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.role === "assistant" &&
      entry.content.some(
        (block) =>
          block.type === "text" &&
          block.text.includes("did not establish a new turn"),
      ),
  );
  assert.ok(marker, "the timer failure survives a reload");
  session.dispose();
});

test("compact stays loudly refused while armed and guarded auto-compaction is retained", async () => {
  const { session, queries } = makeHarness(30, {
    processCloseTimeoutMs: 50,
  });
  await sessionSkills(session.id, session.agentType);
  const turn = session
    .createRuntimeAdapter()
    .prompt("retain for compact reset");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-compact-reset",
    },
    "tool-compact-reset",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("compact-reset-initial"));
  await turn;
  await claudeBackgroundWorkBackend.stopAll({
    ownerSessionId: session.id,
    sourceRequestId: "prepare-compact-reset",
    attempt: 1,
    reason: "prepare compact reset",
    itemIds: activeItemIds(session.id),
    protectOrdinaryTurn: true,
  });
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "compact-reset-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1);

  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  // PA's own refusal, typed so `/compact` never reads it as the provider's.
  await assert.rejects(session.compactContext(), {
    name: "HostCommandRefusalError",
    message: /still settling an interrupted background/,
  });
  session.discardSyntheticTool();
  await new Promise<void>((resolve) => setTimeout(resolve, 75));
  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  await assert.rejects(
    session.compactContext(),
    /still settling an interrupted background/,
    "timeout must not turn a safe refusal into a pending compact",
  );
  session.discardSyntheticTool();

  query.output.emit({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: {
      trigger: "auto",
      pre_tokens: 9_000,
      post_tokens: 2_500,
    },
    uuid: "guarded-auto-compact-boundary",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => session.contextInfo().context?.tokens === 2_500);
  query.output.emit(chargedResult("compact-reset-late-foreign-result"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    session.toRecord().usage?.cost,
    0,
    "the expired compact guard still excludes a late foreign result",
  );

  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  const retry = session.compactContext();
  await until(() => query.inputs.length === 2);
  // The retained query's own PostCompact hook reports the summary, through
  // the session's Worker to the session's binding, in this query's epoch.
  const compactsServed = sessionHookCallsServedForTests(
    SESSION_HOOK_METHODS.postCompact,
  );
  const postCompact = query.params.options?.hooks?.PostCompact?.[0]?.hooks[0];
  assert.ok(postCompact);
  assert.deepEqual(
    await postCompact(
      {
        hook_event_name: "PostCompact",
        session_id: "provider-background",
        transcript_path: "/tmp/transcript",
        cwd: dataDir,
        trigger: "manual",
        compact_summary: "W8 retained summary",
      },
      undefined,
      { signal: new AbortController().signal },
    ),
    { continue: true },
  );
  assert.equal(
    sessionHookCallsServedForTests(SESSION_HOOK_METHODS.postCompact),
    compactsServed + 1,
  );
  query.output.emit({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: {
      trigger: "manual",
      pre_tokens: 8_000,
      post_tokens: 2_000,
    },
    uuid: "compact-reset-boundary",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("compact-reset-result"));
  const compacted = await retry;
  assert.equal(compacted.kind, "compacted");
  assert.equal(
    compacted.kind === "compacted" && compacted.summary,
    "W8 retained summary",
  );
  session.discardSyntheticTool();
  session.dispose();
});

test("a peer turn is not swallowed when a denied provider result never arrives", async () => {
  const { session, queries } = makeHarness(30, {
    processCloseTimeoutMs: 1_000,
  });
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain for peer priority");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-peer-priority",
    },
    "tool-peer-priority",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("peer-priority-initial"));
  await first;

  const senderId = `peer-priority-sender-${serial}`;
  sessionStore.upsert({
    id: senderId,
    scope: "user",
    harness: "claude-sdk",
    agentType: "developer",
    title: "Peer sender",
  });
  setHubForTests({
    getLiveById: (id) => (id === session.id ? session : undefined),
    acquireById: async (id) => (id === session.id ? session : undefined),
    broadcastPeerPromptCardUpdate: () => undefined,
  });
  const scheduler = installDeliveryTestScheduler({
    live: (id) => (id === session.id ? session : undefined),
    acquire: async (id) => (id === session.id ? session : undefined),
  });
  const chainId = peerPromptStore.createChain();
  peerPromptStore.enqueue({
    conversationId: `peer-priority-conversation-${serial}`,
    chainId,
    hop: peerPromptStore.reserveHop(chainId),
    senderSessionId: senderId,
    recipientSessionId: session.id,
    prompt: "peer work must run",
    responseRequested: false,
    senderLabel: "Peer sender",
  });
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "peer-priority-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1 && query.inputs.length === 2);
  const drain = scheduler.drain(session.id);
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "peer-priority-prompted-turn-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "assistant",
    uuid: "peer-priority-assistant",
    session_id: "provider-background",
    parent_tool_use_id: null,
    message: {
      id: "peer-priority-message",
      model: "claude-sonnet-5",
      content: [{ type: "text", text: "peer turn completed" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("peer-priority-result"));
  const drained = await Promise.race([
    drain.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 250)),
  ]);
  assert.equal(
    drained,
    true,
    "peer delivery settles even when the denied provider result is absent",
  );
  setHubForTests(undefined);
  session.dispose();
});

test("a Stop's hold denies the CLI's own background follow-up turn", async () => {
  const { session, queries } = makeHarness(30, {
    processCloseTimeoutMs: 1_000,
  });
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain for a stopped session");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-stop-hold",
    },
    "tool-stop-hold",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("stop-hold-initial"));
  await first;

  holdAutomaticTurns(session.id);
  // The retained CLI wakes itself for its background task, after the Stop.
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "stop-hold-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1);
  assert.equal(
    session.isRunning,
    false,
    "no turn opened for the stopped session",
  );
  resumeAutomaticTurns(session.id);
  session.dispose();
});

test("trailing denied-provider content and result cannot corrupt a prompted turn", async () => {
  const { session, queries } = makeHarness(30, {
    processCloseTimeoutMs: 1_000,
  });
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain for late result");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-late-result",
    },
    "tool-late-result",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("late-result-initial"));
  await first;
  await claudeBackgroundWorkBackend.stopAll({
    ownerSessionId: session.id,
    sourceRequestId: "prepare-late-result",
    attempt: 1,
    reason: "prepare late denied result",
    itemIds: activeItemIds(session.id),
    protectOrdinaryTurn: true,
  });
  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "late-result-provider-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.interruptCalls === 1);

  const prompted = adapter.prompt("user follow-up");
  await until(() => query.inputs.length === 2);
  query.output.emit({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "FOREIGN TRAILING" },
    },
    parent_tool_use_id: null,
    uuid: "late-foreign-trailing-stream",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(chargedResult("late-foreign-result"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    session.isRunning,
    true,
    "the foreign result does not finish the prompted turn",
  );
  assert.equal(
    session.toRecord().usage?.cost,
    0,
    "the foreign result is not charged to the prompted turn",
  );
  assert.equal(
    session
      .snapshot()
      .flatMap((message) => message.blocks)
      .some(
        (block) => block.kind === "text" && block.text === "FOREIGN TRAILING",
      ),
    false,
    "trailing foreign content never enters the prompted turn",
  );

  query.output.emit({
    type: "system",
    subtype: "session_state_changed",
    state: "running",
    uuid: "late-result-prompted-turn-running",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "the user's own answer" },
    },
    parent_tool_use_id: null,
    uuid: "late-result-own-stream",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "assistant",
    uuid: "late-result-own-assistant",
    session_id: "provider-background",
    parent_tool_use_id: null,
    message: {
      id: "late-result-own-message",
      model: "claude-sonnet-5",
      content: [{ type: "text", text: "the user's own answer" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("late-result-own-result"));
  await prompted;
  assert.ok(
    session
      .snapshot()
      .flatMap((message) => message.blocks)
      .some(
        (block) =>
          block.kind === "text" && block.text === "the user's own answer",
      ),
  );
  session.dispose();
});

test("Stop-all protects an ordinary retained turn", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain ordinary host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-protected-ordinary",
    },
    "tool-protected-ordinary",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("protected-first"));
  await first;

  const ordinary = adapter.prompt("ordinary retained follow-up");
  await until(() => query.inputs.length === 2);
  backgroundWorkSupervisor.setOrdinaryTurnActiveHandler(
    (ownerSessionId) => ownerSessionId === session.id && session.isRunning,
  );
  await backgroundWorkSupervisor.stopAllOwner({
    ownerSessionId: session.id,
    sourceRequestId: "protect-ordinary-stop-all",
    reason: "test ordinary protection",
  });
  assert.equal(
    query.interruptCalls,
    0,
    "Stop-all never interrupts an ordinary prompted turn",
  );
  query.output.emit(result("protected-second"));
  await ordinary;
  backgroundWorkSupervisor.setOrdinaryTurnActiveHandler(() => false);
  // The hosted query's end crosses the Worker: let its epoch end first.
  await until(() => !backgroundWorkStore.hostForOwner(session.id));
  session.dispose();
});

test("an owner Stop-all spares the work the owner starts after it", async () => {
  // The owner stops its superseded run, starts the next one in the same turn
  // and ends the turn. The settled Stop-all must not close the host at that
  // boundary, or the new run dies seconds after it started.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("restart the test run");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  const startBackground = async (toolUseId: string, taskId: string) => {
    await preToolHook(query)(
      {
        hook_event_name: "PreToolUse",
        session_id: "provider-background",
        transcript_path: "/tmp/transcript",
        cwd: dataDir,
        tool_name: "Bash",
        tool_input: { command: "sleep 10", run_in_background: true },
        tool_use_id: toolUseId,
      },
      toolUseId,
      { signal: new AbortController().signal },
    );
    query.output.emit({
      type: "system",
      subtype: "task_started",
      task_id: taskId,
      tool_use_id: toolUseId,
      description: "sleep",
      task_type: "shell",
      uuid: `started-${taskId}`,
      session_id: "provider-background",
    } as unknown as ClaudeSdkMessage);
    await until(() =>
      backgroundWorkStore
        .listItems({ ownerSessionId: session.id })
        .some((item) => item.providerTaskId === taskId),
    );
  };

  await startBackground("tool-superseded", "vendor-superseded");
  const results = await backgroundWorkSupervisor.stopAllOwner({
    ownerSessionId: session.id,
    callerSessionId: session.id,
    sourceRequestId: "owner-stop-all-superseded",
    reason: "superseded run",
  });
  assert.deepEqual(
    results.map((result) => result.state),
    ["stopped"],
  );
  assert.deepEqual(query.stopped, ["vendor-superseded"]);

  await startBackground("tool-next", "vendor-next");
  query.output.emit(result("restarted"));
  await turn;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(query.closeCalls, 0, "the host stays up for the new run");
  const next = backgroundWorkStore
    .listItems({ ownerSessionId: session.id })
    .find((item) => item.providerTaskId === "vendor-next");
  assert.equal(next?.state, "running");
  session.dispose();
});

test("an owner Stop-all whose Stop never answers closes the host when the turn ends", async () => {
  // The supervisor gives up on the silent Stop at its deadlines and reserves
  // the host close; the turn boundary must honour that reservation even
  // though no Stop ever settled in the backend.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("stop the hung run");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  query.stopTask = () => new Promise<void>(() => undefined);
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-hung",
    },
    "tool-hung",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-hung",
    tool_use_id: "tool-hung",
    description: "sleep",
    task_type: "shell",
    uuid: "started-vendor-hung",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() =>
    backgroundWorkStore
      .listItems({ ownerSessionId: session.id })
      .some((item) => item.providerTaskId === "vendor-hung"),
  );

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let results;
  try {
    const stopping = backgroundWorkSupervisor.stopAllOwner({
      ownerSessionId: session.id,
      callerSessionId: session.id,
      sourceRequestId: "owner-stop-all-hung",
      reason: "hung run",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    results = await stopping;
  } finally {
    vi.useRealTimers();
  }
  assert.deepEqual(
    results.map((result) => result.state),
    ["stop-unconfirmed"],
  );
  assert.equal(query.closeCalls, 0, "not before the owner's turn ends");

  query.output.emit(result("hung-turn-end"));
  await turn;
  await until(() => query.closeCalls === 1);
  // The hosted query's end crosses the Worker: let its epoch end first.
  await until(() => !backgroundWorkStore.hostForOwner(session.id));
  session.dispose();
});

test("an owner Stop-all whose Stop never answers closes the host even after a Stop ended its turn", async () => {
  // The user stops the turn while its Stop-all still waits on the silent
  // Stop: the turn boundary passes before the close is reserved, so the
  // reservation itself must close the idle host.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("stop the hung run");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  query.stopTask = () => new Promise<void>(() => undefined);
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-hung-stopped",
    },
    "tool-hung-stopped",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-hung-stopped",
    tool_use_id: "tool-hung-stopped",
    description: "sleep",
    task_type: "shell",
    uuid: "started-vendor-hung-stopped",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() =>
    backgroundWorkStore
      .listItems({ ownerSessionId: session.id })
      .some((item) => item.providerTaskId === "vendor-hung-stopped"),
  );
  query.output.emit(result("hung-stopped-retained"));
  await turn;

  const again = session.createRuntimeAdapter().prompt("stop it all");
  await until(() => query.inputs.length === 2);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const stopping = backgroundWorkSupervisor.stopAllOwner({
      ownerSessionId: session.id,
      callerSessionId: session.id,
      sourceRequestId: "owner-stop-all-hung-stopped",
      reason: "hung run",
    });
    session.abort();
    await again;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await stopping;
  } finally {
    vi.useRealTimers();
  }
  await until(() => query.closeCalls === 1);
  // The hosted query's end crosses the Worker: let its epoch end first.
  await until(() => !backgroundWorkStore.hostForOwner(session.id));
  session.dispose();
});

test("a Stop-all reserved while a slash command runs closes the host when it finishes", async () => {
  // As above, but a slash command is running when the late reservation
  // lands: its end is the boundary the close waits for.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("stop the hung run");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  query.stopTask = () => new Promise<void>(() => undefined);
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-hung-slash",
    },
    "tool-hung-slash",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-hung-slash",
    tool_use_id: "tool-hung-slash",
    description: "sleep",
    task_type: "shell",
    uuid: "started-vendor-hung-slash",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() =>
    backgroundWorkStore
      .listItems({ ownerSessionId: session.id })
      .some((item) => item.providerTaskId === "vendor-hung-slash"),
  );
  query.output.emit(result("hung-slash-retained"));
  await turn;

  const again = session.createRuntimeAdapter().prompt("stop it all");
  await until(() => query.inputs.length === 2);
  let synthetic!: { toolId: string };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const stopping = backgroundWorkSupervisor.stopAllOwner({
      ownerSessionId: session.id,
      callerSessionId: session.id,
      sourceRequestId: "owner-stop-all-hung-slash",
      reason: "hung run",
    });
    session.abort();
    await again;
    synthetic = session.beginSyntheticTool("/commit", {
      command: "/commit",
      rawArgs: "",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await stopping;
  } finally {
    vi.useRealTimers();
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(query.closeCalls, 0, "not while the slash command runs");
  session.finishSyntheticTool(synthetic.toolId, "committed");
  await until(() => query.closeCalls === 1);
  // The hosted query's end crosses the Worker: let its epoch end first.
  await until(() => !backgroundWorkStore.hostForOwner(session.id));
  session.dispose();
});

test("Stop withdraws a retained prompt the CLI has not started yet", async () => {
  // A plain interrupt keeps queued commands: left queued, the stopped prompt
  // would run next as a turn nobody asked for.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain the host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-retain-for-stop",
    },
    "tool-retain-for-stop",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("retain-first"));
  await first;

  const queued = adapter.prompt("queued behind a notice");
  await until(() => query.inputs.length === 2);
  const uuid = (query.inputs[1] as { uuid: string }).uuid;
  session.abort();
  await queued;
  await until(() => query.interruptCalls === 1);
  assert.deepEqual(query.cancelled, [uuid]);

  // The dropped prompt never ran, so no result of it is owed: the next
  // prompt's own result ends the next turn, with no optional running hint.
  const next = adapter.prompt("after the withdrawn prompt");
  await until(() => query.inputs.length === 3);
  const nextUuid = (query.inputs[2] as { uuid: string }).uuid;
  query.output.emit({
    type: "command_lifecycle",
    command_uuid: nextUuid,
    state: "started",
    uuid: "lifecycle-after-withdrawn",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    ...(result("after-withdrawn") as unknown as Record<string, unknown>),
    user_message_uuids: [nextUuid],
  } as unknown as ClaudeSdkMessage);
  assert.equal((await next).stopReason, "end");
  session.dispose();
});

test("without command starts, a withdrawn idle prompt leaves the next turn its response", async () => {
  // A CLI that reports no command starts cannot retire the discard at the
  // next prompt's start: armed, it would drop that turn's whole stream.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain the host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-retain-no-starts",
    },
    "tool-retain-no-starts",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("retain-first"));
  await first;

  const queued = adapter.prompt("queued behind a notice");
  await until(() => query.inputs.length === 2);
  const uuid = (query.inputs[1] as { uuid: string }).uuid;
  session.abort();
  await queued;
  await until(() => query.interruptCalls === 1);
  assert.deepEqual(query.cancelled, [uuid]);

  // The dropped prompt never ran, so no result of it is owed: the next
  // prompt's own result ends the next turn, with no optional running hint.
  const next = adapter.prompt("after the withdrawn prompt");
  await until(() => query.inputs.length === 3);
  const nextUuid = (query.inputs[2] as { uuid: string }).uuid;
  query.output.emit({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "The next turn's answer." },
    },
    parent_tool_use_id: null,
    uuid: "no-starts-stream",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "assistant",
    uuid: "no-starts-assistant",
    session_id: "provider-background",
    parent_tool_use_id: null,
    message: {
      id: "no-starts-message",
      model: "claude-sonnet-5",
      content: [{ type: "text", text: "The next turn's answer." }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    ...(result("after-no-starts") as unknown as Record<string, unknown>),
    user_message_uuids: [nextUuid],
  } as unknown as ClaudeSdkMessage);
  assert.equal((await next).stopReason, "end");
  assert.ok(
    session
      .snapshot()
      .some((message) =>
        message.blocks.some(
          (block) =>
            block.kind === "text" && block.text === "The next turn's answer.",
        ),
      ),
    "the next turn kept its response",
  );
  session.dispose();
});

test("the interrupted run a withdrawn prompt queued behind cannot fail the next turn", async () => {
  // The prompt waited behind a run the CLI started itself (an orphaned-task
  // notice). Stop drops the prompt and interrupts that run, whose error
  // result arrives only after the next prompt opened: it is owed, not the
  // next turn's.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain the host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-retain-for-notice",
    },
    "tool-retain-for-notice",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("retain-first"));
  await first;
  // This CLI reports command starts, which is what retires the discard.
  query.output.emit({
    type: "system",
    subtype: "init",
    capabilities: ["msg_lifecycle_v1"],
    uuid: "init-notice",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);

  const queued = adapter.prompt("queued behind a notice");
  await until(() => query.inputs.length === 2);
  const uuid = (query.inputs[1] as { uuid: string }).uuid;
  session.abort();
  await queued;
  await until(() => query.interruptCalls === 1);
  assert.deepEqual(query.cancelled, [uuid]);

  // The dropped prompt never ran, so no result of it is owed: the next
  // prompt's own result ends the next turn, with no optional running hint.
  const next = adapter.prompt("after the withdrawn prompt");
  await until(() => query.inputs.length === 3);
  const nextUuid = (query.inputs[2] as { uuid: string }).uuid;
  query.output.emit({
    ...(result("interrupted-notice") as unknown as Record<string, unknown>),
    subtype: "error_during_execution",
    is_error: true,
    errors: ["interrupted"],
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    type: "command_lifecycle",
    command_uuid: nextUuid,
    state: "started",
    uuid: "lifecycle-after-notice",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit({
    ...(result("after-notice") as unknown as Record<string, unknown>),
    user_message_uuids: [nextUuid],
  } as unknown as ClaudeSdkMessage);
  assert.equal((await next).stopReason, "end");
  session.dispose();
});

test("abort interrupts but does not close a retained epoch", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("retain abort host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-retained-abort",
    },
    "tool-retained-abort",
    { signal: new AbortController().signal },
  );
  query.output.emit(result("abort-first"));
  await first;

  const aborted = adapter.prompt("abort this retained turn");
  await until(() => query.inputs.length === 2);
  // The CLI is already running this prompt, so Stop has nothing to withdraw.
  query.output.emit({
    type: "command_lifecycle",
    command_uuid: (query.inputs[1] as { uuid: string }).uuid,
    state: "started",
    uuid: "lifecycle-abort-retained",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await new Promise<void>((resolve) => setImmediate(resolve));
  session.abort();
  await aborted;
  assert.equal(query.interruptCalls, 1);
  assert.equal(query.closeCalls, 0);

  let survivorSettled = false;
  const survivor = adapter.prompt("same process survived").then((value) => {
    survivorSettled = true;
    return value;
  });
  await until(() => query.inputs.length === 3);
  assert.equal(queries.length, 1);
  query.output.emit(result("aborted-turn-settled"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    survivorSettled,
    false,
    "the retained host's delayed interrupt result must not finish the next turn",
  );
  query.output.emit(result("surviving-turn"));
  await survivor;
  session.dispose();
});

test("a Plan session returns to Build on its retained process", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  session.setMode("plan");
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("start a dev server while planning");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  const pre = preToolHook(query);
  const call = (toolName: string, toolInput: Record<string, unknown>) =>
    pre(
      {
        hook_event_name: "PreToolUse",
        session_id: "provider-background",
        transcript_path: "/tmp/transcript",
        cwd: dataDir,
        tool_name: toolName,
        tool_input: toolInput,
        tool_use_id: `tool-${toolName}`,
      },
      `tool-${toolName}`,
      { signal: new AbortController().signal },
    ) as Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
  await call("Bash", { command: "sleep 10", run_in_background: true });
  query.output.emit(result("plan-first"));
  await first;
  assert.equal(query.closeCalls, 0, "the background shell retains the query");
  assert.ok(
    (query.params.options!.tools as string[]).includes("Edit"),
    "the retained process was started with Edit on its tool list",
  );
  assert.equal(
    (await call("Edit", { file_path: "a.ts" })).hookSpecificOutput
      ?.permissionDecision,
    "deny",
    "Plan refuses Edit on the retained process",
  );

  session.setMode("build");
  assert.equal(session.sessionMode, "build");
  assert.notEqual(
    (await call("Edit", { file_path: "a.ts" })).hookSpecificOutput
      ?.permissionDecision,
    "deny",
    "Build lets the same retained process edit again",
  );
  assert.equal(queries.length, 1, "returning to Build restarts nothing");
  assert.equal(query.closeCalls, 0);
  session.dispose();
});

test("a completed last task closes the retained query after frozen quiet grace", async () => {
  const { session, queries } = makeHarness(0);
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("start short work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "true", run_in_background: true },
      tool_use_id: "tool-quiet",
    },
    "tool-quiet",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-quiet",
    tool_use_id: "tool-quiet",
    description: "true",
    task_type: "shell",
    uuid: "started-quiet",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("quiet-turn-result"));
  await turn;
  query.output.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [],
    uuid: "level-empty-quiet",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(
    () =>
      query.closeCalls === 1 &&
      backgroundWorkStore.hostForOwner(session.id) === undefined,
  );
  assert.equal(
    backgroundWorkStore.hostForOwner(session.id),
    undefined,
    "the durable live host closes with the process",
  );
  assert.match(
    backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
      ?.outcomeSummary ?? "",
    /final status notification was not received/,
  );
  session.dispose();
});

test("a Stop waiting for task_started fires after tool_use_id binding", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("start then stop");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-awaiting-binding",
    },
    "tool-awaiting-binding",
    { signal: new AbortController().signal },
  );
  const item = backgroundWorkStore.listItems({
    ownerSessionId: session.id,
  })[0]!;
  const reservedStop = await backgroundWorkSupervisor.stopOne({
    itemId: item.id,
    ownerSessionId: session.id,
    sourceRequestId: "stop-before-binding",
    reason: "test targeted Stop",
  });
  assert.equal(reservedStop.state, "awaiting-binding");
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-awaiting-binding",
    tool_use_id: "tool-awaiting-binding",
    description: "sleep",
    task_type: "shell",
    uuid: "started-awaiting-binding",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  await until(() => query.stopped.includes("vendor-awaiting-binding"));
  query.output.emit({
    type: "system",
    subtype: "task_notification",
    task_id: "vendor-awaiting-binding",
    tool_use_id: "tool-awaiting-binding",
    status: "stopped",
    output_file: "",
    summary: "stopped",
    uuid: "notification-awaiting-binding",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("awaiting-binding-result"));
  await turn;
  session.dispose();
});

test("fatal retained-process loss marks its active task and host lost", async () => {
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("start doomed work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-lost",
    },
    "tool-lost",
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-lost",
    tool_use_id: "tool-lost",
    description: "sleep",
    task_type: "shell",
    uuid: "started-lost",
    session_id: "provider-background",
  } as unknown as ClaudeSdkMessage);
  query.output.emit(result("lost-turn-result"));
  await turn;
  query.output.close();
  await until(
    () =>
      backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
        ?.state === "lost",
  );
  assert.equal(backgroundWorkStore.hostForOwner(session.id), undefined);
  session.dispose();
});

test("Monitor denial at disabled policy creates no row and foreground Bash is unchanged", async () => {
  const { session, queries } = makeHarness();
  updateSettings({
    backgroundWork: {
      enabled: false,
      ownerSessionCap: 20,
      taskLifetimeMinutes: 60,
      claudeEmptyHostGraceSeconds: 30,
    },
  });
  const turn = session.createRuntimeAdapter().prompt("try tools");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  const pre = preToolHook(query);
  const denied = await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Monitor",
      tool_input: {
        description: "watch",
        timeout_ms: 1_000,
        persistent: true,
        command: "echo ready",
      },
      tool_use_id: "monitor-disabled",
    },
    "monitor-disabled",
    { signal: new AbortController().signal },
  );
  assert.equal(
    (
      denied as {
        hookSpecificOutput?: { permissionDecision?: string };
      }
    ).hookSpecificOutput?.permissionDecision,
    "deny",
  );
  const foreground = await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "pwd" },
      tool_use_id: "foreground-1",
    },
    "foreground-1",
    { signal: new AbortController().signal },
  );
  assert.deepEqual(foreground, { continue: true });
  assert.equal(
    backgroundWorkStore.listItems({ ownerSessionId: session.id }).length,
    0,
  );
  query.output.emit(result("disabled-result"));
  await turn;
  session.dispose();
});

test("a retained epoch's running totals are rebased across turns, not summed", async () => {
  // The bug this pins: background work keeps ONE query() open across turns, and
  // each result restates the epoch's running total. PA used to ADD them, so turn
  // N re-billed every earlier turn of the epoch — a real session reported 2.45B
  // cache-read tokens where the CLI's own per-request transcript had 143.9M.
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const perTurn: Array<number | undefined> = [];
  adapter.subscribe((event) => {
    if (event.type === "messageCompleted") perTurn.push(event.usage?.costUSD);
  });

  const first = adapter.prompt("retain the host");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await preToolHook(query)(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-background",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 10", run_in_background: true },
      tool_use_id: "tool-usage-epoch",
    },
    "tool-usage-epoch",
    { signal: new AbortController().signal },
  );
  query.output.emit(runningTotalResult("epoch-turn-1", 1));
  await first;

  const second = adapter.prompt("second turn on the same host");
  await until(() => query.inputs.length === 2);
  query.output.emit(runningTotalResult("epoch-turn-2", 2));
  await second;

  assert.equal(queries.length, 1, "both turns ran in one query epoch");
  assert.ok(
    perTurn[0] !== undefined && Math.abs(perTurn[0] - 0.5) < 1e-9,
    `turn 1 bills its own run (${perTurn[0]})`,
  );
  assert.ok(
    perTurn[1] !== undefined && Math.abs(perTurn[1] - 0.5) < 1e-9,
    `turn 2 bills the delta, not the running total (${perTurn[1]})`,
  );
  assert.ok(
    Math.abs((session.toRecord().usage?.cost ?? 0) - 1) < 1e-9,
    `the session total is the epoch's LAST report, not the sum of its reports (${session.toRecord().usage?.cost})`,
  );
  session.dispose();
});

test("retained Claude controls, retry and follow-up callbacks report independent full public rows", async () => {
  const { assertSessionRowsReported: oracle } =
    await import("../test/sessionListPublicOracle.ts");
  const { claudeSdkStore } = await import("./claudeSdkStore.ts");
  const { createSession } = await import("../harnesses/create.ts");
  const { ensureRuntimeSessionWithRuntime } =
    await import("../session/runtimePrompt.ts");
  const { installSessionActivityTracking } =
    await import("../sessionActivity.ts");
  const { getSettings } = await import("../settings.ts");
  updateSettings({
    sessionNaming: { ...getSettings().sessionNaming, enabled: false },
  });
  const stopTracking = installSessionActivityTracking();
  const profiles = await import("../credentialProfiles.ts");
  const profile = profiles.createCredentialProfile({
    name: "Retained oracle account",
    provider: "claude",
  }).id;
  const queries: FakeRetainedQuery[] = [];
  let contextUsage: ClaudeQuery["getContextUsage"];
  claudeSdkStore.setSeam(async () => ({
    query(params) {
      const query = new FakeRetainedQuery(params);
      (query as ClaudeQuery).getContextUsage = (opts) =>
        contextUsage ? contextUsage(opts) : Promise.reject(new Error("unread"));
      queries.push(query);
      return query;
    },
  }));
  const session = (await createSession({
    harness: "claude-sdk",
    agentType: "assistant",
    modelId: "sonnet",
    credentialProfileId: profile,
  })) as import("./ClaudeSdkSession.ts").ClaudeSdkSession;
  ensureRuntimeSessionWithRuntime(sessionRuntime, session);
  try {
    const adapter = session.createRuntimeAdapter();
    const turn = adapter.prompt("retained first turn");
    await until(() => queries[0]?.inputs.length === 1);
    const query = queries[0]!;
    await preToolHook(query)(
      {
        hook_event_name: "PreToolUse",
        session_id: "provider-background",
        transcript_path: "/tmp/transcript",
        cwd: dataDir,
        tool_name: "Bash",
        tool_input: { command: "held-oracle-job", run_in_background: true },
        tool_use_id: "oracle-bg-tool",
      },
      "oracle-bg-tool",
      { signal: new AbortController().signal },
    );
    query.output.emit({
      type: "system",
      subtype: "task_started",
      task_id: "oracle-bg-task",
      tool_use_id: "oracle-bg-tool",
      description: "held oracle job",
      task_type: "shell",
      uuid: "oracle-bg-start",
      session_id: "provider-background",
    } as unknown as ClaudeSdkMessage);
    await until(
      () =>
        backgroundWorkStore.listItems({ ownerSessionId: session.id })[0]
          ?.state === "running",
    );
    await oracle(
      "Claude api_retry callback",
      () =>
        new Promise<void>((resolve) => {
          const unsubscribe = sessionRuntime.subscribeEvents((id, event) => {
            if (id === session.id && event.type === "runProgress") {
              unsubscribe();
              resolve();
            }
          });
          query.output.emit({
            type: "system",
            subtype: "api_retry",
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 1000,
            error_status: 429,
            uuid: "oracle-retry",
            session_id: "provider-background",
          } as unknown as ClaudeSdkMessage);
        }),
      {
        equal:
          "Claude's current live list overlay does not expose provider retry progress; the runtime progress does change",
      },
    );
    assert.equal(sessionRuntime.runProgress(session.id)?.retry?.attempt, 1);
    const steer = adapter.prompt("follow-up the first reply will miss", {
      steer: true,
      clientRequestId: "oracle-follow-up",
    });
    await until(() => query.inputs.length === 2);
    const uuid = query.inputs[1]!.uuid!;
    const folded = adapter.prompt("accepted by native command lifecycle", {
      steer: true,
      clientRequestId: "oracle-native-fold",
    });
    await until(() => query.inputs.length === 3);
    const foldedUuid = query.inputs[2]!.uuid!;
    await oracle(
      "Claude.acceptSteer command-lifecycle callback",
      async () => {
        query.output.emit({
          type: "command_lifecycle",
          state: "started",
          command_uuid: foldedUuid,
        } as unknown as ClaudeSdkMessage);
        assert.equal((await folded).steerDelivery, "steer");
      },
      { changed: [session.id] },
    );
    for (const event of [
      { type: "message_start", message: { id: "oracle-assistant" } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "first answer" },
      },
      { type: "content_block_stop", index: 0 },
    ])
      query.output.emit({
        type: "stream_event",
        session_id: "provider-background",
        uuid: "oracle-stream",
        event,
      } as unknown as ClaudeSdkMessage);
    query.output.emit({
      type: "assistant",
      session_id: "provider-background",
      uuid: "oracle-assistant",
      message: {
        id: "oracle-assistant",
        model: "claude-sonnet-5",
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as unknown as ClaudeSdkMessage);
    await oracle(
      "Claude continueWithFollowUps callback",
      async () => {
        query.output.emit({
          ...result("oracle-first-result"),
          user_message_uuids: [query.inputs[0]!.uuid!],
        } as unknown as ClaudeSdkMessage);
        assert.equal((await steer).steerDelivery, "followUp");
      },
      { changed: [session.id] },
    );
    assert.equal(session.isRunning, true);
    assert.ok(session.listItem(0).messageCount >= 3);
    await oracle(
      "Claude native assistant-model callback",
      () =>
        (
          session as unknown as {
            handleAssistantMessage(message: ClaudeSdkMessage): void;
          }
        ).handleAssistantMessage({
          type: "assistant",
          session_id: "provider-background",
          uuid: "oracle-observed-model",
          message: {
            id: "oracle-observed-model",
            model: "claude-haiku-4-5",
            role: "assistant",
            content: [],
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        } as unknown as ClaudeSdkMessage),
      { changed: [session.id] },
    );
    assert.equal(session.modelSelection().model?.id, "haiku");
    await oracle(
      "Claude follow-up terminal callback",
      async () => {
        query.output.emit({
          ...result("oracle-follow-result"),
          user_message_uuids: [uuid],
        } as unknown as ClaudeSdkMessage);
        await turn;
      },
      { changed: [session.id] },
    );
    assert.equal(session.isRunning, false);
    assert.equal(query.closeCalls, 0);
    let releaseModel!: () => void;
    query.setModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseModel = resolve;
        }),
    );
    await oracle(
      "Claude.setModel retained control",
      async () => {
        const changing = session.setModel("claude-opus-4-6");
        assert.equal(session.modelSelection().model?.id, "haiku");
        await until(() => typeof releaseModel === "function");
        releaseModel();
        await changing;
      },
      { changed: [session.id] },
    );
    assert.equal(session.modelSelection().model?.id, "opus");
    assert.equal(sessionStore.get(session.id)?.model, "opus");
    assert.equal(vi.mocked(query.setModel).mock.calls.length, 1);
    let releaseThinking!: () => void;
    query.setMaxThinkingTokens = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseThinking = resolve;
        }),
    );
    await oracle(
      "Claude.setThinkingLevel retained control",
      async () => {
        const changing = session.setThinkingLevel("high");
        assert.notEqual(session.toRecord().thinkingLevel, "high");
        await until(() => typeof releaseThinking === "function");
        releaseThinking();
        await changing;
      },
      { changed: [session.id] },
    );
    assert.equal(session.toRecord().thinkingLevel, "high");
    assert.equal(vi.mocked(query.setMaxThinkingTokens).mock.calls.length, 1);
    contextUsage = async () => ({
      isAutoCompactEnabled: true,
      autoCompactThreshold: 180000,
      mcpTools: [],
    });
    const lowered = await oracle(
      "Claude.lowerCompactionWindow",
      () =>
        session.lowerCompactionWindow(120000, (value) =>
          sessionStore.setCompactionWindow(session.id, value),
        ),
      {
        equal:
          "the running provider threshold bounds a persisted cap, not a list field",
      },
    );
    assert.equal(lowered.ok, true);
    assert.equal(sessionStore.get(session.id)?.compactionWindow, 120000);
    await oracle(
      "Claude.openProviderTurn callback",
      async () => {
        query.output.emit({
          type: "stream_event",
          session_id: "provider-background",
          uuid: "oracle-late-start",
          event: {
            type: "message_start",
            message: { id: "oracle-late-message" },
          },
        } as unknown as ClaudeSdkMessage);
        await until(() => session.isRunning);
      },
      { changed: [session.id] },
    );
    await oracle(
      "Claude provider-initiated terminal callback",
      async () => {
        query.output.emit(result("oracle-late-result"));
        await until(() => !session.isRunning);
      },
      { changed: [session.id] },
    );
    await oracle(
      "Claude.openProviderTurn before Stop",
      async () => {
        query.output.emit({
          type: "stream_event",
          session_id: "provider-background",
          uuid: "oracle-stop-start",
          event: {
            type: "message_start",
            message: { id: "oracle-stop-message" },
          },
        } as unknown as ClaudeSdkMessage);
        await until(() => session.isRunning);
      },
      { changed: [session.id] },
    );
    await oracle("Claude.abort retained turn", () => session.abort(), {
      changed: [session.id],
    });
    assert.equal(session.isRunning, false);
    await until(() => query.interruptCalls > 0);
    query.setModel = async () => {
      throw new Error("control rejected");
    };
    await oracle(
      "Claude retained control rejection",
      () =>
        assert.rejects(() => session.setModel("sonnet"), /control rejected/),
      {
        equal:
          "a rejected native control leaves the selected public model unchanged",
      },
    );
    assert.equal(session.modelSelection().model?.id, "opus");
  } finally {
    claudeSdkStore.remove(session.id);
    await sessionRuntime.disposeSession(session.id);
    stopTracking();
    profiles.setCredentialProfileEnabled(profile, false);
  }
});

/** Every active item the owner has: what a supervisor Stop-all would reserve. */
function activeItemIds(ownerSessionId: string): string[] {
  return backgroundWorkStore
    .listItems({ ownerSessionId, state: "active", limit: 200 })
    .map((item) => item.id);
}
