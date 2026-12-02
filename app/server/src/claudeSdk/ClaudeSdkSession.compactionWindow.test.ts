/**
 * The Claude compaction window (`docs/compaction-window.md`): a query starts
 * with the stored window, a running or retained process keeps the window it
 * started with (nothing is sent live), the next start applies a change, and
 * the agent's lowering checks run against the running process, known in its
 * own epoch, and against what the next process would use.
 *   pnpm --filter @assistant/server test src/claudeSdk/ClaudeSdkSession.compactionWindow.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { enableClaudeSdkForTests } from "../test/claudeSdkEnabled.ts";
import type { SessionState } from "@assistant/shared";
import type { Viewer } from "../harness.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  ClaudeQuery,
  ClaudeQueryParams,
  ClaudeSdkMessage,
  ClaudeSdkSeam,
  ClaudeSdkUserMessage,
} from "./sdkSeam.ts";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

const dataDir = mkdtempSync(join(tmpdir(), "claude-compaction-window-test-"));
process.env.DATA_DIR = dataDir;
process.env.ASSISTANT_CWD = dataDir;

const { ClaudeSdkSession } = await import("../test/claudeSdkSession.ts");
const { CLAUDE_AUTO_COMPACT_WINDOW_ENV } = await import("./options.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { backgroundWorkStore } = await import("../db/backgroundWorkStore.ts");
const { updateSettings } = await import("../settings.ts");
const { sessionSkills } = await import("../sessionSkills.ts");
const { SessionRuntime } = await import("../session/runtime/runtime.ts");
const { SessionLogStore } = await import("../session/log/store.ts");
const { promptRuntimeSessionWithRuntime } =
  await import("../session/runtimePrompt.ts");
const { inProcessWorkerEnginesForTests } =
  await import("../workers/inProcessWorker.ts");

const ENV_BEFORE = process.env[CLAUDE_AUTO_COMPACT_WINDOW_ENV];
// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

// These suites drive Claude runs; the integration is off by default.
beforeEach(enableClaudeSdkForTests);

afterEach(() => {
  vi.useRealTimers();
  if (ENV_BEFORE === undefined)
    delete process.env[CLAUDE_AUTO_COMPACT_WINDOW_ENV];
  else process.env[CLAUDE_AUTO_COMPACT_WINDOW_ENV] = ENV_BEFORE;
});

class OutputQueue implements AsyncIterable<ClaudeSdkMessage> {
  private readonly values: ClaudeSdkMessage[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<ClaudeSdkMessage>) => void
  > = [];
  private closed = false;
  private terminalFailure: Error | undefined;

  /** Once the queued messages are read, the iterator throws `error`. */
  failAfterQueued(error: Error): void {
    this.terminalFailure = error;
  }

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
        if (this.terminalFailure) return Promise.reject(this.terminalFailure);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

type Usage = Awaited<ReturnType<NonNullable<ClaudeQuery["getContextUsage"]>>>;

/**
 * A query whose threshold follows its START settings only, like the CLI:
 * `applyFlagSettings` is recorded and has no effect. `summary` intercepts the
 * agent path's summary reads only; the result-time refresh is never held.
 */
class FakeQuery implements ClaudeQuery {
  readonly output = new OutputQueue();
  readonly inputs: ClaudeSdkUserMessage[] = [];
  readonly flagCalls: Record<string, unknown>[] = [];
  readonly usageReads: string[] = [];
  enabled = true;
  closeCalls = 0;
  summary?: (usage: Usage) => Promise<Usage>;

  constructor(readonly params: ClaudeQueryParams) {
    void this.consumeInput();
  }

  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage> {
    return this.output[Symbol.asyncIterator]();
  }

  close(): void {
    this.closeCalls += 1;
    this.output.close();
  }

  async interrupt(): Promise<void> {}
  async stopTask(): Promise<void> {}

  async mcp(): Promise<Client> {
    const pa = (
      this.params.options?.mcpServers as
        | Record<
            string,
            {
              instance: {
                connect(transport: InMemoryTransport): Promise<void>;
              };
            }
          >
        | undefined
    )?.pa;
    assert.ok(pa);
    const client = new Client({ name: "fake-cli", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      pa.instance.connect(serverSide),
      client.connect(clientSide),
    ]);
    return client;
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    this.flagCalls.push(settings);
  }

  readonly modelCalls: Array<string | undefined> = [];
  async setModel(model?: string): Promise<void> {
    this.modelCalls.push(model);
  }

  async getContextUsage(opts?: { detail?: "summary" | "full" }) {
    const detail = opts?.detail ?? "full";
    this.usageReads.push(detail);
    const settings = this.params.options?.settings as
      { autoCompactWindow?: number } | undefined;
    const window = Math.min(
      settings?.autoCompactWindow ?? 1_000_000,
      1_000_000,
    );
    const usage: Usage = {
      mcpTools: [],
      autoCompactThreshold: window - 33_000,
      isAutoCompactEnabled: this.enabled,
    };
    return detail === "summary" && this.summary ? this.summary(usage) : usage;
  }

  private async consumeInput(): Promise<void> {
    if (typeof this.params.prompt === "string") return;
    for await (const message of this.params.prompt) this.inputs.push(message);
  }
}

function result(uuid: string): ClaudeSdkMessage {
  return {
    type: "result",
    subtype: "success",
    session_id: "provider-window",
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition was not reached");
}

let serial = 0;
function makeHarness(stored?: number) {
  serial += 1;
  const id = `claude-window-${serial}`;
  sessionStore.upsert({
    id,
    scope: "user",
    harness: "claude-sdk",
    agentType: "developer",
  });
  if (stored !== undefined) sessionStore.setCompactionWindow(id, stored);
  const queries: FakeQuery[] = [];
  const seam: ClaudeSdkSeam = {
    query(params) {
      const query = new FakeQuery(params);
      queries.push(query);
      return query;
    },
  };
  const make = () =>
    new ClaudeSdkSession(id, {
      seam: async () => seam,
      agentType: "developer",
      modelId: "opus",
      providerSessionId: "provider-window",
    });
  return { id, session: make(), make, queries };
}

/** A harness whose first turn is running, and a recording `persist`. */
async function midTurn(stored?: number) {
  const harness = makeHarness(stored);
  const adapter = harness.session.createRuntimeAdapter();
  const turn = adapter.prompt("hello");
  await until(() => harness.queries.length === 1);
  const persisted: number[] = [];
  const persist = (tokens: number) => {
    persisted.push(tokens);
    sessionStore.setCompactionWindow(harness.id, tokens);
  };
  return {
    ...harness,
    adapter,
    turn,
    query: harness.queries[0]!,
    persisted,
    persist,
  };
}

/** Starts a background shell in the running turn, so its process is kept. */
async function startBackgroundShell(
  query: FakeQuery,
  toolUseId = "tool-bg-1",
): Promise<void> {
  const pre = query.params.options?.hooks?.PreToolUse?.[0]?.hooks[0];
  assert.ok(pre);
  await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-window",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: "Bash",
      tool_input: { command: "sleep 300", run_in_background: true },
      tool_use_id: toolUseId,
    },
    toolUseId,
    { signal: new AbortController().signal },
  );
  query.output.emit({
    type: "system",
    subtype: "task_started",
    task_id: "vendor-1",
    tool_use_id: toolUseId,
    description: "sleep",
    task_type: "shell",
    uuid: "started-1",
    session_id: "provider-window",
  } as unknown as ClaudeSdkMessage);
}

function completeBackgroundShell(
  query: FakeQuery,
  toolUseId = "tool-bg-1",
): void {
  query.output.emit({
    type: "system",
    subtype: "task_notification",
    task_id: "vendor-1",
    tool_use_id: toolUseId,
    status: "completed",
    output_file: "",
    summary: "done",
    uuid: "completed-1",
    session_id: "provider-window",
  } as unknown as ClaudeSdkMessage);
}

async function retainedWindow(stored?: number) {
  enableBackgroundWork();
  const harness = await midTurn(stored);
  await startBackgroundShell(harness.query);
  harness.query.output.emit(result("retained-first"));
  await harness.turn;
  return harness;
}

async function disposeRetained(
  harness: Awaited<ReturnType<typeof retainedWindow>>,
) {
  vi.useRealTimers();
  if (harness.query.closeCalls > 0)
    await until(() => !backgroundWorkStore.hostForOwner(harness.id));
  harness.session.dispose();
}

async function storeWindow(
  harness: ReturnType<typeof makeHarness>,
  tokens: number | null,
) {
  sessionStore.setCompactionWindow(harness.id, tokens);
  return harness.session.applyCompactionWindow(tokens);
}

function enableBackgroundWork(): void {
  updateSettings({
    backgroundWork: {
      enabled: true,
      ownerSessionCap: 20,
      taskLifetimeMinutes: 60,
      claudeEmptyHostGraceSeconds: 30,
    },
  });
}

const startWindow = (query: FakeQuery) =>
  (query.params.options?.settings as { autoCompactWindow?: number } | undefined)
    ?.autoCompactWindow;

const { buildSessionState } = await import("../sessionState.ts");

const window = (session: InstanceType<typeof ClaudeSdkSession>) =>
  buildSessionState(session.id, session.nativeFacts()).compactionWindow;

test("a query starts with the stored window and confirms it", async () => {
  const { session, queries } = makeHarness(200_000);
  assert.deepEqual(window(session), {
    applied: "pending",
    pendingReason: "next-turn",
    tokens: 200_000,
    range: { min: 100_000, max: 1_000_000 },
    effectiveTokens: 200_000,
  });
  const turn = session.createRuntimeAdapter().prompt("hello");
  await until(() => queries.length === 1);
  assert.equal(startWindow(queries[0]!), 200_000);
  assert.equal(window(session)?.applied, "confirmed");
  assert.equal(window(session)?.appliedTokens, 200_000);
  queries[0]!.output.emit(result("r1"));
  await turn;
  assert.equal(
    window(session)?.providerTrigger,
    167_000,
    "the last report is kept for the next start",
  );
  assert.equal(window(session)?.pendingReason, "next-turn");
  session.dispose();
});

test("a change during a running turn is stored, never sent, and applies at the next start", async () => {
  const { id, session, queries } = makeHarness();
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("first");
  await until(() => queries.length === 1);
  assert.equal(startWindow(queries[0]!), undefined);
  assert.equal(window(session)?.applied, "confirmed");
  assert.equal(window(session)?.appliedTokens, null);

  sessionStore.setCompactionWindow(id, 150_000);
  assert.deepEqual(await session.applyCompactionWindow(150_000), {
    pendingReason: "process-restart",
  });
  assert.equal(window(session)?.applied, "pending");
  assert.equal(window(session)?.pendingReason, "process-restart");
  queries[0]!.output.emit(result("r1"));
  await first;

  const second = adapter.prompt("second");
  await until(() => queries.length === 2);
  assert.equal(startWindow(queries[1]!), 150_000);
  assert.equal(window(session)?.applied, "confirmed");
  assert.equal(window(session)?.appliedTokens, 150_000);
  queries[1]!.output.emit(result("r2"));
  await second;
  assert.deepEqual(
    queries.flatMap((query) => query.flagCalls),
    [],
    "nothing reaches a running process",
  );
  session.dispose();
});

test("a background-retained process keeps its window across turns; a restart applies the stored one", async () => {
  enableBackgroundWork();
  const { id, session, make, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("start background work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await startBackgroundShell(query);
  query.output.emit(result("r1"));
  await first;

  sessionStore.setCompactionWindow(id, 100_000);
  assert.deepEqual(await session.applyCompactionWindow(100_000), {
    pendingReason: "process-restart",
  });
  const second = adapter.prompt("status please");
  await until(() => query.inputs.length === 2);
  query.output.emit(result("r2"));
  await second;
  assert.equal(queries.length, 1, "the retained process took the turn");
  assert.equal(window(session)?.pendingReason, "process-restart");
  assert.equal(window(session)?.providerTrigger, 967_000);
  assert.deepEqual(query.flagCalls, []);
  session.dispose();

  // A restart (or resume) builds the next process from the row.
  const restarted = make();
  const third = restarted.createRuntimeAdapter().prompt("after restart");
  await until(() => queries.length === 2);
  assert.equal(startWindow(queries[1]!), 100_000);
  assert.equal(window(restarted)?.applied, "confirmed");
  queries[1]!.output.emit(result("r3"));
  await third;
  restarted.dispose();
});

for (const boundary of ["last task", "turn"] as const) {
  test(`the attached inspector receives next-turn at ${boundary} restart close before stream termination`, async () => {
    const h = await retainedWindow();
    const states: SessionState[] = [];
    const viewer: Viewer = {
      send(message) {
        if (message.type === "state") states.push(message.state);
      },
    };
    h.session.addViewer(viewer);
    // A close request is not stream termination. Hold the latter until the
    // viewer has received the authoritative closing projection.
    h.query.close = () => {
      h.query.closeCalls += 1;
    };
    try {
      const turn =
        boundary === "turn"
          ? h.adapter.prompt("finish before restart")
          : undefined;
      if (turn) await until(() => h.query.inputs.length === 2);
      await storeWindow(h, 100_000);
      h.session.broadcastState();
      assert.equal(
        states.at(-1)?.compactionWindow?.pendingReason,
        "process-restart",
      );
      completeBackgroundShell(h.query);
      if (turn) {
        // The background task is gone, but the live turn still owns the host.
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(h.query.closeCalls, 0);
        h.query.output.emit(result("viewer-turn-boundary"));
        await turn;
      }
      await until(() => h.query.closeCalls === 1);
      assert.equal(window(h.session)?.pendingReason, "next-turn");
      assert.equal(
        states.at(-1)?.compactionWindow?.pendingReason,
        "next-turn",
        "the attached inspector updates without waiting for the terminal event",
      );
      assert.equal(h.session.isRunning, false);

      const next = h.adapter.prompt("wait for the closing epoch");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        h.queries.length,
        1,
        "publication does not permit premature process reuse",
      );
      assert.equal(h.query.inputs.length, boundary === "turn" ? 2 : 1);
      assert.equal(
        h.query.closeCalls,
        1,
        "reentrant boundary scheduling does not close twice",
      );
      h.query.output.close();
      await until(() => h.queries.length === 2);
      const fresh = h.queries[1]!;
      assert.equal(startWindow(fresh), 100_000);
      fresh.output.emit(result("viewer-fresh-query"));
      await next;
    } finally {
      h.session.removeViewer(viewer);
      h.query.output.close();
      await disposeRetained(h);
    }
  });
}

test("a pending start-time setting closes immediately after the last task and the next turn starts fresh", async () => {
  const h = await retainedWindow();
  try {
    assert.deepEqual(await storeWindow(h, 100_000), {
      pendingReason: "process-restart",
    });
    assert.equal(
      h.query.closeCalls,
      0,
      "active background work keeps its host",
    );
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
    assert.equal(window(h.session)?.pendingReason, "next-turn");
    const next = h.adapter.prompt("use the stored window");
    await until(() => h.queries.length === 2);
    assert.equal(startWindow(h.queries[1]!), 100_000);
    assert.equal(window(h.session)?.applied, "confirmed");
    h.queries[1]!.output.emit(result("fresh-window"));
    await next;
    assert.equal(h.query.closeCalls, 1, "reentrant turn-end checks close once");
  } finally {
    await disposeRetained(h);
  }
});

test("a model switch on a retained process keeps the stored window and restarts it at the new model's clamp", async () => {
  const h = await retainedWindow(900_000);
  try {
    assert.equal(startWindow(h.query), 900_000);
    await h.session.setModel("sonnet");
    assert.deepEqual(h.query.modelCalls, ["claude-sonnet-5-5"]);
    assert.equal(sessionStore.get(h.id)?.compactionWindow, 900_000);
    assert.equal(window(h.session)?.effectiveTokens, 200_000);
    assert.equal(window(h.session)?.pendingReason, "process-restart");
    assert.equal(h.query.closeCalls, 0, "background work keeps its host");
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
    const next = h.adapter.prompt("on the smaller model");
    await until(() => h.queries.length === 2);
    const fresh = h.queries[1]!;
    assert.equal(fresh.params.options?.model, "claude-sonnet-5-5");
    assert.equal(startWindow(fresh), 200_000);
    assert.equal(window(h.session)?.applied, "confirmed");
    fresh.output.emit(result("smaller-model"));
    await next;
  } finally {
    await disposeRetained(h);
  }
});

const usageEntry = (work: number, contextWindow: number) => ({
  inputTokens: work,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  costUSD: 0,
  contextWindow,
});

test("F001: after a retained switch, the epoch's cumulative report keeps the new model's window and its pending restart", async () => {
  const h = await retainedWindow(900_000);
  try {
    await h.session.setModel("sonnet");
    const next = h.adapter.prompt("on sonnet");
    await until(() => h.query.inputs.length === 2);
    // The running total still leads with the Opus work before the switch.
    h.query.output.emit({
      ...result("mixed-models"),
      modelUsage: {
        "claude-opus-5-5": usageEntry(100_000, 1_000_000),
        "claude-sonnet-5-5": usageEntry(1_000, 200_000),
      },
    } as unknown as ClaudeSdkMessage);
    await next;
    assert.equal(h.session.compactionWindowStatus().contextWindow, 200_000);
    assert.equal(window(h.session)?.effectiveTokens, 200_000);
    assert.equal(window(h.session)?.pendingReason, "process-restart");
  } finally {
    await disposeRetained(h);
  }
});

test("F001 sibling: a retained switch drops the old model's reported threshold, so lowering reads it again", async () => {
  const h = await retainedWindow();
  try {
    await h.session.setModel("sonnet");
    const next = h.adapter.prompt("on sonnet");
    await until(() => h.query.inputs.length === 2);
    const reads = h.query.usageReads.length;
    h.query.summary = async (usage) => ({
      ...usage,
      autoCompactThreshold: 150_000,
    });
    const outcome = await h.session.lowerCompactionWindow(180_000, () => {
      throw new Error("must not store");
    });
    assert.deepEqual(h.query.usageReads.slice(reads), ["summary"]);
    assert.equal(!outcome.ok && outcome.largestAcceptable, 162_999);
    h.query.output.emit(result("after-lowering"));
    await next;
  } finally {
    await disposeRetained(h);
  }
});

test("F002: a prompt waits for a retained model change's native controls, then runs on the new selection", async () => {
  const h = await retainedWindow();
  try {
    await h.session.setThinkingLevel("off");
    const ack = deferred<void>();
    let started = false;
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      started = true;
      await ack.promise;
    };
    const effortWhileRunning: boolean[] = [];
    h.query.applyFlagSettings = async (settings) => {
      h.query.flagCalls.push(settings);
      effortWhileRunning.push(h.session.isRunning);
    };
    const change = h.session.setModel("fable");
    await until(() => started);
    const turn = h.adapter.prompt("racing the change");
    assert.throws(
      () => h.session.beginSyntheticTool("compact", {}),
      /model, effort or account changes/,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.session.isRunning, false, "admission waits");
    assert.equal(h.query.inputs.length, 1);
    ack.resolve();
    await change;
    await until(() => h.query.inputs.length === 2);
    assert.deepEqual(effortWhileRunning, [false]);
    assert.equal(h.session.modelSelection().model?.id, "fable");
    assert.equal(h.session.toRecord().thinkingLevel, "low");
    h.query.output.emit(result("after-change"));
    await turn;
  } finally {
    await disposeRetained(h);
  }
});

test("F002: a change queues behind one in flight and applies to the new model", async () => {
  const h = await retainedWindow();
  try {
    const ack = deferred<void>();
    const controls: string[] = [];
    h.query.setModel = async (model?: string) => {
      controls.push(`model ${model}`);
      await ack.promise;
    };
    h.query.applyFlagSettings = async (settings) => {
      controls.push(`effort ${String(settings.effortLevel)}`);
    };
    const first = h.session.setModel("sonnet");
    const second = h.session.setThinkingLevel("high");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(controls, ["model claude-sonnet-5-5"], "second waits");
    ack.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(controls, ["model claude-sonnet-5-5", "effort high"]);
    assert.equal(h.session.toRecord().modelId, "sonnet");
    assert.equal(h.session.toRecord().thinkingLevel, "high");
  } finally {
    await disposeRetained(h);
  }
});

test("F002 (a): a prompt queued behind two changes opens only after both settle, never under their controls", async () => {
  const h = await retainedWindow();
  try {
    const modelAck = deferred<void>();
    const effortAck = deferred<void>();
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      await modelAck.promise;
    };
    const runningDuringControls: boolean[] = [];
    h.query.applyFlagSettings = async (settings) => {
      h.query.flagCalls.push(settings);
      await effortAck.promise;
      runningDuringControls.push(h.session.isRunning);
    };
    const first = h.session.setModel("sonnet");
    const second = h.session.setThinkingLevel("high");
    const turn = h.adapter.prompt("behind both changes");
    modelAck.resolve();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.session.isRunning, false, "the effort control is pending");
    assert.equal(h.query.inputs.length, 1);
    effortAck.resolve();
    await second;
    await until(() => h.query.inputs.length === 2);
    assert.ok(runningDuringControls.length > 0);
    assert.ok(runningDuringControls.every((running) => !running));
    assert.equal(h.session.toRecord().thinkingLevel, "high");
    h.query.output.emit(result("after-both"));
    assert.equal((await turn).stopReason, "end");
  } finally {
    await disposeRetained(h);
  }
});

test("F002 (b): queued changes apply in request order without overlapping controls, and the latest wins", async () => {
  const h = await retainedWindow();
  try {
    const modelAck = deferred<void>();
    const highAck = deferred<void>();
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      await modelAck.promise;
    };
    const calls: string[] = [];
    let inFlight = 0;
    let overlap = false;
    h.query.applyFlagSettings = async (settings) => {
      const level = String(settings.effortLevel);
      calls.push(level);
      inFlight += 1;
      if (inFlight > 1) overlap = true;
      if (level === "high") await highAck.promise;
      inFlight -= 1;
    };
    const changes = [
      h.session.setModel("sonnet"),
      h.session.setThinkingLevel("high"),
      h.session.setThinkingLevel("low"),
    ];
    modelAck.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls.slice(-1), ["high"], "low waits behind high");
    highAck.resolve();
    await Promise.all(changes);
    assert.equal(overlap, false);
    assert.deepEqual(calls.slice(-2), ["high", "low"]);
    assert.equal(h.session.toRecord().modelId, "sonnet");
    assert.equal(h.session.toRecord().thinkingLevel, "low");
  } finally {
    await disposeRetained(h);
  }
});

test("F004: Stop cancels a prompt waiting for admission; it ends stopped and never reaches the process", async () => {
  const h = await retainedWindow();
  try {
    const ack = deferred<void>();
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      await ack.promise;
    };
    const change = h.session.setModel("sonnet");
    const turn = h.adapter.prompt("stop before admission", {
      clientRequestId: "stopped-waiter",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    void h.adapter.abort();
    // Stopped at once, while the change still holds the queue.
    assert.deepEqual(await turn, { stopReason: "aborted" });
    ack.resolve();
    await change;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.query.inputs.length, 1, "the stopped prompt was never sent");
    assert.equal(h.session.isRunning, false);
    // The queue moved on: the next prompt (even the same request) runs.
    const next = h.adapter.prompt("after the stop", {
      clientRequestId: "stopped-waiter",
    });
    await until(() => h.query.inputs.length === 2);
    h.query.output.emit(result("after-stop"));
    assert.equal((await next).stopReason, "end");
  } finally {
    await disposeRetained(h);
  }
});

test("F004: the runtime's Stop cancels a prompt that passed runtime admission and waits behind a change", async () => {
  const h = await retainedWindow();
  try {
    const runtime = new SessionRuntime(new SessionLogStore(true));
    const driver = h.session as unknown as Parameters<
      typeof promptRuntimeSessionWithRuntime
    >[1];
    const ack = deferred<void>();
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      await ack.promise;
    };
    const change = h.session.setModel("sonnet");
    const turn = promptRuntimeSessionWithRuntime(runtime, driver, "held");
    await until(() => runtime.isRunning(h.id));
    const live = runtime.get(h.id)!;
    const stopsBefore = live.stopGeneration;
    await live.abort();
    assert.equal(live.stopGeneration, stopsBefore + 1);
    await turn;
    assert.equal(runtime.isRunning(h.id), false);
    ack.resolve();
    await change;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.query.inputs.length, 1, "never reached native input");
    assert.equal(h.session.isRunning, false);
    const entries = live.getSnapshot().entries;
    assert.deepEqual(
      entries.map((entry) => entry.role),
      ["user"],
      "the prompt stays in the log; no assistant turn ran",
    );
  } finally {
    await disposeRetained(h);
  }
});

test("F002: a provider-started turn waits for a change in flight, then opens on its model", async () => {
  const h = await retainedWindow();
  try {
    const ack = deferred<void>();
    h.query.setModel = async (model?: string) => {
      h.query.modelCalls.push(model);
      await ack.promise;
    };
    const change = h.session.setModel("sonnet");
    h.query.output.emit({
      type: "stream_event",
      session_id: "provider-window",
      uuid: "provider-turn",
      event: { type: "message_start", message: { id: "provider-start" } },
    } as unknown as ClaudeSdkMessage);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(h.session.isRunning, false);
    ack.resolve();
    await change;
    await until(() => h.session.isRunning);
    assert.equal(h.session.modelSelection().model?.id, "sonnet");
    // A change asked for now finds the provider turn running.
    await assert.rejects(
      h.session.setThinkingLevel("high"),
      /running; change its effort/,
    );
    h.query.output.emit(result("provider-finished"));
    await until(() => !h.session.isRunning);
  } finally {
    await disposeRetained(h);
  }
});

test("F002: a failed change releases the queue for the changes and prompt behind it", async () => {
  const h = await retainedWindow();
  try {
    const ack = deferred<void>();
    h.query.setModel = async () => {
      await ack.promise;
      throw new Error("model control failed");
    };
    const failing = h.session.setModel("sonnet");
    const effort = h.session.setThinkingLevel("high");
    const turn = h.adapter.prompt("behind a failure");
    ack.resolve();
    await assert.rejects(failing, /model control failed/);
    await effort;
    await until(() => h.query.inputs.length === 2);
    assert.equal(h.session.toRecord().modelId, "opus");
    assert.equal(h.session.toRecord().thinkingLevel, "high");
    h.query.output.emit(result("after-failure"));
    assert.equal((await turn).stopReason, "end");
  } finally {
    await disposeRetained(h);
  }
});

test("F002: disposal releases every waiter behind a change that never settles", async () => {
  const h = await retainedWindow();
  const ack = deferred<void>();
  try {
    h.query.setModel = async () => ack.promise;
    void h.session.setModel("sonnet").catch(() => undefined);
    const effort = h.session.setThinkingLevel("high");
    const turn = h.adapter.prompt("behind a hung control");
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.session.dispose();
    await assert.rejects(effort, /released from memory/);
    await assert.rejects(turn, /released from memory/);
    assert.equal(h.query.inputs.length, 1);
  } finally {
    ack.resolve();
    vi.useRealTimers();
    if (h.query.closeCalls > 0)
      await until(() => !backgroundWorkStore.hostForOwner(h.id));
  }
});

test("F002: while an account switch runs, the session opens no prompt or host-command turn", async () => {
  const h = makeHarness();
  h.session.dispose();
  // Bound to an account, so the switch reaches its admission checks.
  const session = new ClaudeSdkSession(h.id, {
    seam: async () => ({
      query(params) {
        const query = new FakeQuery(params);
        h.queries.push(query);
        return query;
      },
    }),
    agentType: "developer",
    modelId: "opus",
    providerSessionId: "provider-window",
    credentialProfileId: "bound-account",
  });
  h.session = session;
  const adapter = session.createRuntimeAdapter();
  try {
    let during: Promise<unknown> | undefined;
    let slash: unknown;
    const switching = h.session.switchAccount("no-such-account", () => {
      if (during) return;
      during = adapter.prompt("during the switch");
      try {
        h.session.beginSyntheticTool("compact", {});
      } catch (error) {
        slash = error;
      }
    });
    await switching.catch(() => undefined);
    assert.ok(during, "the switch reached its admission check");
    await assert.rejects(during, /account is changing/);
    assert.match(String(slash), /account changes/);
    assert.equal(h.queries.length, 0, "no process opened for the prompt");
  } finally {
    h.session.dispose();
  }
});

test("F003: a failed effort control after the model switched stores model and clamped effort together and restarts the process once quiet", async () => {
  const h = await retainedWindow();
  try {
    await h.session.setThinkingLevel("off");
    h.query.applyFlagSettings = async () => {
      throw new Error("control failed");
    };
    await assert.rejects(
      h.session.setModel("fable"),
      /did not take the low effort \(control failed\)/,
    );
    // No listing is known: fable runs its newest candidate (`modelResolution.ts`).
    assert.deepEqual(h.query.modelCalls, ["claude-fable-5-2"]);
    assert.equal(h.session.toRecord().modelId, "fable");
    assert.equal(h.session.toRecord().thinkingLevel, "low");
    assert.equal(h.query.closeCalls, 0, "background work keeps its host");
    // No start-time setting changed; only the stale effort restarts it.
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
  } finally {
    await disposeRetained(h);
  }
});

test("F003 sibling: a failed effort control keeps the stored effort and restarts the process once quiet", async () => {
  const h = await retainedWindow();
  try {
    h.query.applyFlagSettings = async () => {
      throw new Error("control failed");
    };
    const before = h.session.toRecord().thinkingLevel;
    await assert.rejects(h.session.setThinkingLevel("xhigh"), /control failed/);
    assert.notEqual(before, "xhigh");
    assert.equal(h.session.toRecord().thinkingLevel, before);
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
  } finally {
    await disposeRetained(h);
  }
});

test("last-task completion during a turn waits for that turn's boundary", async () => {
  const h = await retainedWindow();
  try {
    const next = h.adapter.prompt("still running");
    await until(() => h.query.inputs.length === 2);
    await storeWindow(h, 100_000);
    completeBackgroundShell(h.query);
    await until(
      () =>
        backgroundWorkStore.listItems({ ownerSessionId: h.id })[0]?.state ===
        "completed",
    );
    assert.equal(h.query.closeCalls, 0, "the open turn keeps the empty host");
    h.query.output.emit(result("running-finished"));
    await next;
    assert.equal(h.query.closeCalls, 1);
    assert.equal(window(h.session)?.pendingReason, "next-turn");
    assert.equal(h.queries.length, 1);
  } finally {
    await disposeRetained(h);
  }
});

test("a setting changed during empty-host grace cancels the timer and closes now", async () => {
  const h = await retainedWindow();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    completeBackgroundShell(h.query);
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(h.query.closeCalls, 0);
    assert.deepEqual(await storeWindow(h, 100_000), {
      pendingReason: "next-turn",
    });
    assert.equal(h.query.closeCalls, 1);
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(h.query.closeCalls, 1, "the old grace cannot close it twice");
    assert.equal(window(h.session)?.pendingReason, "next-turn");
  } finally {
    await disposeRetained(h);
  }
});

for (const revert of [false, true]) {
  test(`an empty host keeps frozen grace with ${revert ? "a setting reverted to its epoch value" : "no pending setting"}`, async () => {
    const h = await retainedWindow(200_000);
    try {
      if (revert) {
        await storeWindow(h, 100_000);
        assert.deepEqual(await storeWindow(h, 200_000), {});
      }
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      completeBackgroundShell(h.query);
      await vi.advanceTimersByTimeAsync(29_999);
      assert.equal(h.query.closeCalls, 0);
      assert.equal(window(h.session)?.applied, "confirmed");
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(h.query.closeCalls, 1);
    } finally {
      await disposeRetained(h);
    }
  });
}

test("a restart does not skip missing-task reconciliation grace", async () => {
  const h = await retainedWindow();
  try {
    await storeWindow(h, 100_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.query.output.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "missing-task",
      session_id: "provider-window",
    } as unknown as ClaudeSdkMessage);
    await vi.advanceTimersByTimeAsync(29_999);
    assert.equal(h.query.closeCalls, 0, "absence is not terminal evidence yet");
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(h.query.closeCalls, 1);
  } finally {
    await disposeRetained(h);
  }
});

test("a start-time change waits for retained compaction to finish", async () => {
  const h = await retainedWindow();
  try {
    completeBackgroundShell(h.query);
    const compact = h.session.compactContext();
    await until(() => h.query.inputs.length === 2);
    await storeWindow(h, 100_000);
    assert.equal(h.query.closeCalls, 0, "compaction keeps the process open");
    h.query.output.emit(result("compact-finished"));
    await compact;
    assert.equal(h.query.closeCalls, 1);
    assert.equal(window(h.session)?.pendingReason, "next-turn");
  } finally {
    await disposeRetained(h);
  }
});

test("a start-time change waits for a delayed Stop interrupt and closes when it settles", async () => {
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  try {
    const next = h.adapter.prompt("stop this turn");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await next;
    completeBackgroundShell(h.query);
    await storeWindow(h, 100_000);
    // A timely acknowledgement arrives before the active Stop's four-second bound.
    await vi.advanceTimersByTimeAsync(3_999);
    assert.equal(h.query.closeCalls, 0, "Stop owns the process until its ack");
    interrupted.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(h.query.closeCalls, 1);
    assert.equal(window(h.session)?.pendingReason, "next-turn");
  } finally {
    interrupted.resolve(undefined);
    await disposeRetained(h);
  }
});

for (const pending of [false, true]) {
  test(`an unanswered Stop quarantines its empty host and retires it ${pending ? "for the pending restart" : "after ordinary grace"}`, async () => {
    await until(() => inProcessWorkerEnginesForTests() === 0);
    const h = await retainedWindow();
    const interrupted = deferred<void>();
    try {
      const next = h.adapter.prompt("Stop will not answer");
      await until(() => h.query.inputs.length === 2);
      h.query.interrupt = () => interrupted.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      h.session.abort();
      await next;
      h.query.output.emit(result("stopped-without-ack"));
      completeBackgroundShell(h.query);
      if (pending) await storeWindow(h, 100_000);
      await vi.advanceTimersByTimeAsync(3_999);
      assert.equal(h.query.closeCalls, 0, "an active Stop still owns the host");
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(h.query.closeCalls, pending ? 1 : 0);
      if (!pending) {
        await vi.advanceTimersByTimeAsync(29_999);
        assert.equal(
          h.query.closeCalls,
          0,
          "failed Stop still keeps normal grace",
        );
        await vi.advanceTimersByTimeAsync(1);
      }
      assert.equal(
        h.query.closeCalls,
        1,
        "unconfirmed Stop cannot retain an empty host forever",
      );
      assert.equal(window(h.session)?.pendingReason, "next-turn");
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(
        inProcessWorkerEnginesForTests(),
        0,
        "retirement releases the abandoned control's Worker engine",
      );
      vi.useRealTimers();
      const fresh = h.adapter.prompt("only a fresh process may take this");
      await until(() => h.queries.length === 2);
      assert.equal(startWindow(h.queries[1]!), pending ? 100_000 : undefined);
      interrupted.resolve(undefined);
      await Promise.resolve();
      assert.equal(
        h.queries[1]!.closeCalls,
        0,
        "old acknowledgement cannot close the fresh epoch",
      );
      h.queries[1]!.output.emit(result("fresh-after-unconfirmed-stop"));
      await fresh;
    } finally {
      interrupted.resolve(undefined);
      await disposeRetained(h);
    }
  });
}

test("a failed Stop keeps active work but refuses all new input on the quarantined epoch", async () => {
  const { runCompactForHost } = await import("../hostSlashCommands.ts");
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  try {
    const next = h.adapter.prompt("Stop with active background work");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await next;
    h.query.output.emit(result("stopped-with-active-work"));
    await storeWindow(h, 100_000);
    await vi.advanceTimersByTimeAsync(999);
    const refused = h.adapter.prompt("must not reach the unconfirmed process");
    await vi.advanceTimersByTimeAsync(3_001);
    assert.equal(
      h.query.closeCalls,
      0,
      "background work outlives an unanswered Stop",
    );
    assert.equal(
      h.query.inputs.length,
      2,
      "no prompt reaches the quarantined CLI",
    );
    await refused;
    assert.equal(h.session.isRunning, false);
    vi.useRealTimers();
    await runCompactForHost(h.session, "");
    assert.equal(
      h.session.isRunning,
      false,
      "refused compaction settles its synthetic turn",
    );
    assert.equal(
      h.query.inputs.length,
      2,
      "no /compact reaches the quarantined CLI",
    );
    // A late acknowledgement must not revive this process even before it closes.
    interrupted.resolve(undefined);
    await h.adapter.prompt("late acknowledgement still cannot permit reuse");
    assert.equal(h.query.inputs.length, 2);
    h.query.output.emit({
      type: "system",
      subtype: "session_state_changed",
      state: "running",
      uuid: "quarantined-provider-turn",
      session_id: "provider-window",
    } as unknown as ClaudeSdkMessage);
    // A terminal frame after the attempted provider wake proves it was consumed.
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
    assert.equal(
      h.session.isRunning,
      false,
      "provider work cannot reopen a quarantined turn",
    );
    assert.equal(window(h.session)?.pendingReason, "next-turn");
  } finally {
    interrupted.resolve(undefined);
    await disposeRetained(h);
  }
});

async function toolAdmission(
  query: FakeQuery,
  name: string,
  input: Record<string, unknown>,
  id: string,
) {
  const pre = query.params.options?.hooks?.PreToolUse?.[0]?.hooks[0];
  assert.ok(pre);
  const output = await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "provider-window",
      transcript_path: "/tmp/transcript",
      cwd: dataDir,
      tool_name: name,
      tool_input: input,
      tool_use_id: id,
    },
    id,
    { signal: new AbortController().signal },
  );
  const specific =
    "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
  return {
    hookSpecificOutput: {
      permissionDecision:
        specific && "permissionDecision" in specific
          ? specific.permissionDecision
          : undefined,
    },
  };
}

for (const pending of [false, true]) {
  test(`quarantine fences native and MCP tools while existing work drains ${pending ? "for an immediate restart" : "with ordinary grace"}`, async () => {
    const { appToolCallsServedForTests } =
      await import("../workers/appToolHost.ts");
    const h = await retainedWindow();
    const interrupted = deferred<void>();
    const client = await h.query.mcp();
    try {
      assert.notEqual(
        (await client.callTool({ name: "current_time", arguments: {} }))
          .isError,
        true,
      );
      const next = h.adapter.prompt("Stop before further tools");
      await until(() => h.query.inputs.length === 2);
      h.query.interrupt = () => interrupted.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      h.session.abort();
      await next;
      h.query.output.emit(result("stopped-tool-admission"));
      if (pending) await storeWindow(h, 100_000);
      await vi.advanceTimersByTimeAsync(4_000);
      vi.useRealTimers();
      const before = backgroundWorkStore.listItems({ ownerSessionId: h.id });
      h.query.output.emit({
        type: "system",
        subtype: "session_state_changed",
        state: "running",
        uuid: "unwanted-provider-turn",
        session_id: "provider-window",
      } as unknown as ClaudeSdkMessage);
      for (const [name, input] of [
        ["Bash", { command: "sleep 600", run_in_background: true }],
        ["Monitor", { command: "tail -f /tmp/no", timeout_ms: 60_000 }],
        ["Bash", { command: "touch /tmp/must-not-run" }],
        ["Write", { file_path: "/tmp/must-not-write", content: "no" }],
        [
          "Edit",
          { file_path: "/tmp/must-not-edit", old_string: "a", new_string: "b" },
        ],
        ["mcp__pa__task_manage", { operations: [] }],
      ] as const) {
        const verdict = await toolAdmission(
          h.query,
          name,
          input,
          `denied-${name}`,
        );
        assert.equal(
          verdict.hookSpecificOutput?.permissionDecision,
          "deny",
          name,
        );
      }
      assert.deepEqual(
        backgroundWorkStore.listItems({ ownerSessionId: h.id }),
        before,
        "refused tools create no background rows or reservations",
      );
      const served = appToolCallsServedForTests();
      const mutating = await client.callTool({
        name: "task_manage",
        arguments: {
          operations: [{ operation: "create", title: "must not be created" }],
        },
      });
      assert.equal(
        mutating.isError,
        true,
        "MCP cannot bypass the native hook fence",
      );
      assert.match(JSON.stringify(mutating.content), /Stop/);
      assert.equal(
        appToolCallsServedForTests(),
        served,
        "no app tool executes",
      );
      interrupted.resolve(undefined);
      assert.equal(
        (await toolAdmission(h.query, "Write", {}, "late-ack-write"))
          .hookSpecificOutput?.permissionDecision,
        "deny",
        "late acknowledgement cannot unquarantine tools",
      );
      assert.equal(h.query.closeCalls, 0, "existing shell stays alive");
      assert.equal(h.session.isRunning, false);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      completeBackgroundShell(h.query);
      await vi.advanceTimersByTimeAsync(0);
      if (!pending) {
        assert.equal(h.query.closeCalls, 0);
        await vi.advanceTimersByTimeAsync(29_999);
        assert.equal(h.query.closeCalls, 0);
        await vi.advanceTimersByTimeAsync(1);
      }
      assert.equal(h.query.closeCalls, 1);
      assert.equal(
        backgroundWorkStore.listItems({ ownerSessionId: h.id })[0]?.state,
        "completed",
        "existing-job terminal evidence survives quarantine",
      );
    } finally {
      interrupted.resolve(undefined);
      await client.close();
      await disposeRetained(h);
    }
  });
}

test("MCP app execution refuses quarantine even without a PreToolUse call", async () => {
  const { appToolCallsServedForTests } =
    await import("../workers/appToolHost.ts");
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  const client = await h.query.mcp();
  try {
    const next = h.adapter.prompt("Stop before MCP execution");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await next;
    h.query.output.emit(result("stopped-before-mcp"));
    await vi.advanceTimersByTimeAsync(4_000);
    vi.useRealTimers();
    const served = appToolCallsServedForTests();
    const called = await client.callTool({
      name: "task_manage",
      arguments: {
        operations: [{ operation: "create", title: "must not be created" }],
      },
    });
    assert.equal(called.isError, true);
    assert.match(JSON.stringify(called.content), /Stop/);
    assert.equal(appToolCallsServedForTests(), served);
  } finally {
    interrupted.resolve(undefined);
    await client.close();
    await disposeRetained(h);
  }
});

test("late app-tool calls carry their own epoch and cannot execute against a successor", async () => {
  const { WorkerRegistry } = await import("../workers/workerRegistry.ts");
  const { startWorker } = await import("../worker/worker.ts");
  const { appToolHandlers } = await import("../workers/appToolHost.ts");
  const { createInProcessTransport } =
    await import("../workerProtocol/inProcessTransport.ts");
  const { DEFAULT_WORKER_ID } = await import("../workers/placement.ts");
  const h = await retainedWindow();
  const oldEpoch = backgroundWorkStore.hostForOwner(h.id)!.epochKey;
  const oldClient = await h.query.mcp();
  const registry = new WorkerRegistry();
  const [serverEnd, workerEnd] = createInProcessTransport();
  const connection = registry.accept(serverEnd, {
    quiescence: () => Promise.resolve(),
    handlers: appToolHandlers(() => {
      const workerId = registry.admittedAs(connection);
      return workerId === undefined ? undefined : { connection, workerId };
    }),
  });
  const worker = startWorker({
    workerId: DEFAULT_WORKER_ID,
    transport: workerEnd,
    childEnv: () => process.env,
  });
  const call = (queryEpoch?: string) =>
    worker.callAppTool(
      {
        sessionId: h.id,
        ...(queryEpoch ? { queryEpoch } : {}),
        tool: "current_time",
        toolCallId: "late-app",
        args: {},
      },
      {},
    );
  try {
    await call(oldEpoch);
    await assert.rejects(call(), /no longer accepts tool calls/);
    await storeWindow(h, 100_000);
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
    const fresh = h.adapter.prompt("fresh epoch for app tools");
    await until(() => h.queries.length === 2);
    await startBackgroundShell(h.queries[1]!, "fresh-background");
    const freshEpoch = backgroundWorkStore.hostForOwner(h.id)!.epochKey;
    assert.notEqual(freshEpoch, oldEpoch);
    await assert.rejects(call(oldEpoch), /no longer accepts tool calls/);
    await call(freshEpoch);
    await assert.rejects(
      oldClient.callTool({ name: "current_time", arguments: {} }),
      /closed|not connected/i,
      "the old MCP connection cannot take a successor executor",
    );
    const freshClient = await h.queries[1]!.mcp();
    assert.notEqual(
      (await freshClient.callTool({ name: "current_time", arguments: {} }))
        .isError,
      true,
    );
    await freshClient.close();
    h.queries[1]!.output.emit(result("fresh-app-tools"));
    await fresh;
    completeBackgroundShell(h.queries[1]!, "fresh-background");
    await storeWindow(h, 200_000);
    await until(() => h.queries[1]!.closeCalls === 1);
  } finally {
    connection.end("test done");
    await oldClient.close();
    h.session.dispose();
  }
});

test("tool admission rechecks quarantine after asynchronous background reservation", async () => {
  const { backgroundWorkSupervisor } =
    await import("../backgroundWork/supervisor.ts");
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  const launched = deferred<void>();
  const release = deferred<void>();
  const originalLaunch = backgroundWorkSupervisor.launch.bind(
    backgroundWorkSupervisor,
  );
  const spy = vi
    .spyOn(backgroundWorkSupervisor, "launch")
    .mockImplementation(async (admission) => {
      const item = await originalLaunch(admission);
      launched.resolve(undefined);
      await release.promise;
      return item;
    });
  try {
    const next = h.adapter.prompt("a tool races Stop");
    await until(() => h.query.inputs.length === 2);
    const verdict = toolAdmission(
      h.query,
      "Bash",
      { command: "sleep 600", run_in_background: true },
      "racing-background",
    );
    await launched.promise;
    h.query.interrupt = () => interrupted.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await next;
    h.query.output.emit(result("stopped-racing-tool"));
    await vi.advanceTimersByTimeAsync(4_000);
    release.resolve(undefined);
    assert.equal(
      (await verdict).hookSpecificOutput?.permissionDecision,
      "deny",
    );
    const rows = backgroundWorkStore.listItems({ ownerSessionId: h.id });
    assert.equal(
      rows.find((row) => row.sourceRequestId === "racing-background")?.state,
      "failed",
      "an unexecuted reservation cannot retain a phantom job",
    );
    assert.equal(
      rows.find((row) => row.sourceRequestId === "tool-bg-1")?.state,
      "running",
    );
    await storeWindow(h, 100_000);
    completeBackgroundShell(h.query);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(
      h.query.closeCalls,
      1,
      "the refused reservation does not pin the host",
    );
  } finally {
    release.resolve(undefined);
    interrupted.resolve(undefined);
    spy.mockRestore();
    await disposeRetained(h);
  }
});

test("a timely Stop only fences tools until acknowledgement; ended epochs stay fenced", async () => {
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  try {
    const next = h.adapter.prompt("a normal Stop");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    h.session.abort();
    await next;
    h.query.output.emit(result("timely-stop"));
    assert.equal(
      (await toolAdmission(h.query, "Write", {}, "pending-stop-write"))
        .hookSpecificOutput?.permissionDecision,
      "deny",
    );
    interrupted.resolve(undefined);
    const resumed = h.adapter.prompt("a normal next turn");
    await until(() => h.query.inputs.length === 3);
    assert.notEqual(
      (await toolAdmission(h.query, "Write", {}, "resumed-write"))
        .hookSpecificOutput?.permissionDecision,
      "deny",
    );
    h.query.output.emit(result("resumed-tools"));
    await resumed;
    await storeWindow(h, 100_000);
    completeBackgroundShell(h.query);
    await until(() => h.query.closeCalls === 1);
    const fresh = h.adapter.prompt("fresh epoch");
    await until(() => h.queries.length === 2);
    assert.equal(
      (
        await toolAdmission(
          h.query,
          "Bash",
          { command: "sleep 600", run_in_background: true },
          "stale-background",
        )
      ).hookSpecificOutput?.permissionDecision,
      "deny",
    );
    assert.equal(
      (await toolAdmission(h.query, "Write", {}, "stale-write"))
        .hookSpecificOutput?.permissionDecision,
      "deny",
    );
    assert.notEqual(
      (await toolAdmission(h.queries[1]!, "Write", {}, "fresh-write"))
        .hookSpecificOutput?.permissionDecision,
      "deny",
    );
    h.queries[1]!.output.emit(result("fresh-tools"));
    await fresh;
  } finally {
    interrupted.resolve(undefined);
    await disposeRetained(h);
  }
});

test("an old quarantined Stop's late acknowledgement cannot clear a fresh epoch's Stop", async () => {
  const h = await retainedWindow();
  const oldStop = deferred<void>();
  const freshStop = deferred<void>();
  try {
    const stopped = h.adapter.prompt("old Stop");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => oldStop.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await stopped;
    h.query.output.emit(result("old-quarantined-stop"));
    completeBackgroundShell(h.query);
    await storeWindow(h, 100_000);
    await vi.advanceTimersByTimeAsync(4_000);
    assert.equal(h.query.closeCalls, 1);
    vi.useRealTimers();
    const fresh = h.adapter.prompt("fresh background work");
    await until(() => h.queries.length === 2);
    const query = h.queries[1]!;
    await startBackgroundShell(query);
    query.output.emit(result("fresh-background-work"));
    await fresh;
    const freshTurn = h.adapter.prompt("fresh Stop");
    await until(() => query.inputs.length === 2);
    query.interrupt = () => freshStop.promise;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.session.abort();
    await freshTurn;
    completeBackgroundShell(query);
    await storeWindow(h, 200_000);
    oldStop.resolve(undefined);
    await vi.advanceTimersByTimeAsync(3_999);
    assert.equal(query.closeCalls, 0, "the fresh Stop still owns its epoch");
    freshStop.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(query.closeCalls, 1);
  } finally {
    oldStop.resolve(undefined);
    freshStop.resolve(undefined);
    await disposeRetained(h);
  }
});

for (const firstAcknowledgesFirst of [false, true]) {
  test(`superseded Stops protect an epoch until both acknowledge, ${firstAcknowledgesFirst ? "first" : "last"} Stop acknowledges first`, async () => {
    const h = await retainedWindow();
    const first = deferred<void>();
    const second = deferred<void>();
    try {
      const next = h.adapter.prompt("first Stop");
      await until(() => h.query.inputs.length === 2);
      h.query.interrupt = () => first.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      h.session.abort();
      await next;
      await vi.advanceTimersByTimeAsync(0);
      const { toolId } = h.session.beginSyntheticTool("/compact", {
        command: "/compact",
      });
      h.query.interrupt = () => second.promise;
      h.session.abort();
      h.session.finishSyntheticTool(toolId, "stopped", true);
      await vi.advanceTimersByTimeAsync(0);
      completeBackgroundShell(h.query);
      await storeWindow(h, 100_000);
      (firstAcknowledgesFirst ? first : second).resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(
        h.query.closeCalls,
        0,
        "one acknowledgement cannot clear the other Stop",
      );
      (firstAcknowledgesFirst ? second : first).resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(h.query.closeCalls, 1);
    } finally {
      first.resolve(undefined);
      second.resolve(undefined);
      await disposeRetained(h);
    }
  });
}

test("a second Stop during synthetic compaction's Stop wait settles without dispatching /compact", async () => {
  const { runCompactForHost } = await import("../hostSlashCommands.ts");
  const h = await retainedWindow();
  const first = deferred<void>();
  let compact: Promise<void> | undefined;
  const entered = vi.spyOn(h.session, "compactContext");
  try {
    const next = h.adapter.prompt("Stop before synthetic compaction");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => first.promise;
    h.session.abort();
    await next;
    h.query.output.emit(result("stopped-before-synthetic-compact"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    let settled = false;
    compact = runCompactForHost(h.session, "").then(() => {
      settled = true;
    });
    await until(() => entered.mock.calls.length === 1);
    h.query.interrupt = async () => {};
    h.session.abort();
    first.resolve(undefined);
    await until(() => settled);
    assert.equal(
      h.session.isRunning,
      false,
      "the canceled synthetic turn settles",
    );
    assert.equal(
      h.query.inputs.length,
      2,
      "canceled compaction never enters the queue",
    );
  } finally {
    first.resolve(undefined);
    h.session.abort();
    await compact;
    entered.mockRestore();
    await disposeRetained(h);
  }
});

test("an aborted compaction wait cannot clear its successor's reservation", async () => {
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  let oldCompact: Promise<unknown> | undefined;
  let newCompact: Promise<unknown> | undefined;
  try {
    const next = h.adapter.prompt("Stop before competing compactions");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    h.session.abort();
    await next;
    h.query.output.emit(result("stopped-before-competing-compacts"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const { toolId } = h.session.beginSyntheticTool("/compact", {
      command: "/compact",
    });
    oldCompact = h.session.compactContext().then(
      () => "completed",
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
    h.query.interrupt = async () => {};
    h.session.abort();
    h.query.output.emit(result("second-stop-before-successor"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    newCompact = h.session.compactContext().then(
      (outcome) => outcome,
      (error: unknown) => error,
    );
    interrupted.resolve(undefined);
    assert.equal(await oldCompact, "Compaction was stopped.");
    await until(() => h.query.inputs.length === 3);
    // PA's own refusal, typed so `/compact` never reads it as the provider's.
    await assert.rejects(h.session.compactContext(), {
      name: "HostCommandRefusalError",
      message: /already running/,
    });
    h.query.output.emit(result("successor-compact-result"));
    assert.equal(((await newCompact) as { kind?: string }).kind, "skipped");
    h.session.finishSyntheticTool(toolId, "settled", false);
    assert.equal(h.session.isRunning, false);
  } finally {
    interrupted.resolve(undefined);
    h.session.abort();
    await oldCompact;
    await newCompact?.catch(() => undefined);
    await disposeRetained(h);
  }
});

test("a start-time change cannot close a provider turn awaiting admission", async () => {
  const runtimePrompt = await import("../session/runtimePrompt.ts");
  const admitted = deferred<() => void>();
  const admit = vi
    .spyOn(runtimePrompt, "beginRuntimeProviderTurn")
    .mockImplementation(() => admitted.promise);
  const h = await retainedWindow();
  try {
    completeBackgroundShell(h.query);
    h.query.output.emit({
      type: "system",
      subtype: "session_state_changed",
      state: "running",
      uuid: "provider-turn-start",
      session_id: "provider-window",
    } as unknown as ClaudeSdkMessage);
    await until(() => admit.mock.calls.length === 1);
    await storeWindow(h, 100_000);
    assert.equal(
      h.query.closeCalls,
      0,
      "admission owns the epoch before running",
    );
    admitted.resolve(() => {});
    await until(() => h.session.isRunning);
    h.query.output.emit(result("provider-turn-finished"));
    await until(() => h.query.closeCalls === 1);
  } finally {
    admitted.resolve(() => {});
    admit.mockRestore();
    await disposeRetained(h);
  }
});

test("compaction awaiting Stop owns the epoch when Stop acknowledges", async () => {
  const h = await retainedWindow();
  const interrupted = deferred<void>();
  try {
    const next = h.adapter.prompt("stop before compacting");
    await until(() => h.query.inputs.length === 2);
    h.query.interrupt = () => interrupted.promise;
    h.session.abort();
    await next;
    // Retire the aborted result before requesting manual compaction.
    h.query.output.emit(result("stopped-before-compact"));
    completeBackgroundShell(h.query);
    await until(
      () =>
        backgroundWorkStore.listItems({ ownerSessionId: h.id })[0]?.state ===
        "completed",
    );
    await storeWindow(h, 100_000);
    const compact = h.session.compactContext();
    await assert.rejects(h.session.compactContext(), /already running/);
    await assert.rejects(h.session.clearContext(), /compaction is running/);
    interrupted.resolve(undefined);
    await until(() => h.query.inputs.length === 3);
    assert.equal(
      h.query.closeCalls,
      0,
      "compaction's Stop wait kept the epoch",
    );
    h.query.output.emit(result("compact-after-stop"));
    await compact;
    assert.equal(h.query.closeCalls, 1);
  } finally {
    interrupted.resolve(undefined);
    await disposeRetained(h);
  }
});

test("an unbound start runs with the default account's scrub: the server's variable never reaches it, a stored window still applies", async () => {
  process.env[CLAUDE_AUTO_COMPACT_WINDOW_ENV] = "150000";
  const { id, session, queries } = makeHarness();
  const adapter = session.createRuntimeAdapter();
  const first = adapter.prompt("first");
  await until(() => queries.length === 1);
  assert.equal(
    Object.hasOwn(
      queries[0]!.params.options?.env ?? {},
      CLAUDE_AUTO_COMPACT_WINDOW_ENV,
    ),
    false,
  );
  assert.equal(window(session)?.appliedTokens, null);
  queries[0]!.output.emit(result("r1"));
  await first;

  sessionStore.setCompactionWindow(id, 100_000);
  const second = adapter.prompt("second");
  await until(() => queries.length === 2);
  assert.equal(
    Object.hasOwn(
      queries[1]!.params.options?.env ?? {},
      CLAUDE_AUTO_COMPACT_WINDOW_ENV,
    ),
    false,
  );
  assert.equal(startWindow(queries[1]!), 100_000);
  queries[1]!.output.emit(result("r2"));
  await second;
  session.dispose();
});

test("a stored window above the model's range is clamped at start", async () => {
  const { session, queries } = makeHarness(150_000);
  await session.setModel("sonnet");
  assert.equal(window(session)?.effectiveTokens, 150_000);
  session.dispose();
  const { session: big, queries: bigQueries } = makeHarness(900_000);
  await big.setModel("sonnet");
  assert.equal(window(big)?.effectiveTokens, 200_000);
  const turn = big.createRuntimeAdapter().prompt("hello");
  await until(() => bigQueries.length === 1);
  assert.equal(startWindow(bigQueries[0]!), 200_000);
  bigQueries[0]!.output.emit(result("r1"));
  await turn;
  big.dispose();
  assert.equal(queries.length, 0);
});

test("agent lowering, first turn with nothing stored: one summary read, then floor, range and the reported threshold", async () => {
  const { id, session, adapter, turn, query, queries, persisted, persist } =
    await midTurn();
  // With no stored window the threshold read now (967 000) bounds it.
  const tooHigh = await session.lowerCompactionWindow(980_000, persist);
  assert.equal(!tooHigh.ok && tooHigh.largestAcceptable, 979_999);
  for (const tokens of [90_000, 1_200_000]) {
    const outcome = await session.lowerCompactionWindow(tokens, persist);
    assert.equal(outcome.ok, false, `${tokens} is refused`);
  }
  assert.deepEqual(await session.lowerCompactionWindow(400_000, persist), {
    ok: true,
    previous: null,
    applied: 400_000,
    pendingReason: "process-restart",
  });
  // Now the stored window bounds it.
  const raise = await session.lowerCompactionWindow(400_000, persist);
  assert.equal(!raise.ok && raise.largestAcceptable, 399_999);
  const failed = await session.lowerCompactionWindow(300_000, () => {
    throw new Error("disk full");
  });
  assert.match(!failed.ok ? failed.message : "", /disk full/);
  assert.deepEqual(
    query.usageReads,
    ["summary"],
    "one read for the epoch, never repeated",
  );
  assert.deepEqual(persisted, [400_000]);
  assert.equal(window(session)?.pendingReason, "process-restart");

  query.output.emit(result("r1"));
  await turn;
  const next = adapter.prompt("next");
  await until(() => queries.length === 2);
  assert.equal(startWindow(queries[1]!), 400_000);
  queries[1]!.output.emit(result("r2"));
  await next;
  assert.equal(sessionStore.get(id)?.compactionWindow, 400_000);
  assert.deepEqual(
    queries.flatMap((each) => each.flagCalls),
    [],
  );
  session.dispose();
});

test("agent lowering, stored start: the switch is still read, and the stored value bounds it", async () => {
  const { id, session, turn, query, persisted, persist } =
    await midTurn(300_000);
  const same = await session.lowerCompactionWindow(300_000, persist);
  assert.equal(!same.ok && same.largestAcceptable, 299_999);
  assert.deepEqual(query.usageReads, ["summary"]);
  assert.deepEqual(persisted, []);
  assert.deepEqual(await session.lowerCompactionWindow(200_000, persist), {
    ok: true,
    previous: 300_000,
    applied: 200_000,
    pendingReason: "process-restart",
  });
  assert.equal(sessionStore.get(id)?.compactionWindow, 200_000);
  query.output.emit(result("r1"));
  await turn;
  session.dispose();
});

test("agent lowering, stored start with the provider's compaction off: refused after the read", async () => {
  const { id, session, turn, query, persisted, persist } =
    await midTurn(300_000);
  query.enabled = false;
  const first = await session.lowerCompactionWindow(200_000, persist);
  assert.match(!first.ok ? first.message : "", /turned off/);
  const again = await session.lowerCompactionWindow(200_000, persist);
  assert.match(!again.ok ? again.message : "", /turned off/);
  assert.deepEqual(query.usageReads, ["summary"], "known off is not re-read");
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, 300_000);
  assert.deepEqual(query.flagCalls, []);
  query.output.emit(result("r1"));
  await turn;
  session.dispose();
});

test("agent lowering: a failed read refuses even after another report for the epoch arrived", async () => {
  const { id, session, turn, query, persisted, persist } = await midTurn();
  const held = deferred<Usage>();
  query.summary = () => held.promise;
  const outcome = session.lowerCompactionWindow(400_000, persist);
  await until(() => query.usageReads.includes("summary"));
  query.output.emit(result("r1"));
  await until(() => query.usageReads.includes("full"));
  held.reject(new Error("control channel closed"));
  const refused = await outcome;
  assert.match(!refused.ok ? refused.message : "", /Could not read/);
  await turn;
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
  session.dispose();
});

test("agent lowering: a read that never answers refuses at its bound", async () => {
  const { id, session, turn, query, persisted, persist } = await midTurn();
  query.summary = () => new Promise<Usage>(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const outcome = session.lowerCompactionWindow(400_000, persist);
    await vi.advanceTimersByTimeAsync(10_001);
    const refused = await outcome;
    assert.match(!refused.ok ? refused.message : "", /Could not read/);
  } finally {
    vi.useRealTimers();
  }
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
  query.output.emit(result("r1"));
  await turn;
  session.dispose();
});

test("agent lowering: a read that answers after its process ended refuses, despite the ended report", async () => {
  const { id, session, turn, query, persisted, persist } = await midTurn();
  const held = deferred<Usage>();
  query.summary = () => held.promise;
  const outcome = session.lowerCompactionWindow(400_000, persist);
  await until(() => query.usageReads.includes("summary"));
  query.output.emit(result("r1"));
  await turn;
  assert.equal(
    window(session)?.providerTrigger,
    967_000,
    "the ended epoch's report is saved",
  );
  held.resolve({
    mcpTools: [],
    autoCompactThreshold: 967_000,
    isAutoCompactEnabled: true,
  });
  const refused = await outcome;
  assert.match(!refused.ok ? refused.message : "", /changed while checking/);
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
  session.dispose();
});

test("agent lowering: a read that answers after a replacement process started refuses", async () => {
  const { id, session, adapter, turn, query, queries, persisted, persist } =
    await midTurn(300_000);
  const held = deferred<Usage>();
  query.summary = () => held.promise;
  const outcome = session.lowerCompactionWindow(200_000, persist);
  await until(() => query.usageReads.includes("summary"));
  query.output.emit(result("r1"));
  await turn;
  const next = adapter.prompt("next");
  await until(() => queries.length === 2);
  assert.equal(startWindow(queries[1]!), 300_000);
  held.resolve({
    mcpTools: [],
    autoCompactThreshold: 267_000,
    isAutoCompactEnabled: true,
  });
  const refused = await outcome;
  assert.match(!refused.ok ? refused.message : "", /changed while checking/);
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, 300_000);
  assert.deepEqual(queries[1]!.usageReads, []);
  queries[1]!.output.emit(result("r2"));
  await next;
  assert.deepEqual(
    queries.flatMap((each) => each.flagCalls),
    [],
  );
  session.dispose();
});

test("agent lowering: a read missing the switch, or the threshold of a no-value start, refuses", async () => {
  for (const missing of ["isAutoCompactEnabled", "autoCompactThreshold"]) {
    const { id, session, turn, query, persisted, persist } = await midTurn();
    query.summary = async (usage) => {
      const partial: Record<string, unknown> = { ...usage };
      delete partial[missing];
      return partial as Usage;
    };
    const refused = await session.lowerCompactionWindow(400_000, persist);
    assert.match(
      !refused.ok ? refused.message : "",
      /Could not read/,
      `without ${missing}`,
    );
    assert.deepEqual(persisted, []);
    assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
    query.output.emit(result("r1"));
    await turn;
    session.dispose();
  }
});

test("agent lowering: partial reads never add up to an answer", async () => {
  const { id, session, turn, query, persisted, persist } = await midTurn();
  const replies: Array<Partial<Usage>> = [
    { mcpTools: [], isAutoCompactEnabled: true },
    { mcpTools: [], autoCompactThreshold: 967_000 },
  ];
  query.summary = async () => replies.shift() as Usage;
  for (const attempt of ["switch only", "threshold only"]) {
    const refused = await session.lowerCompactionWindow(400_000, persist);
    assert.match(!refused.ok ? refused.message : "", /Could not read/, attempt);
  }
  assert.deepEqual(query.usageReads, ["summary", "summary"]);
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
  query.output.emit(result("r1"));
  await turn;
  session.dispose();
});

test("agent lowering: an empty read refuses even when the epoch reported fully meanwhile", async () => {
  enableBackgroundWork();
  const { id, session, turn, query, persisted, persist } = await midTurn();
  await sessionSkills(session.id, session.agentType);
  await startBackgroundShell(query);
  const held = deferred<Usage>();
  query.summary = () => held.promise;
  const outcome = session.lowerCompactionWindow(400_000, persist);
  await until(() => query.usageReads.includes("summary"));
  query.output.emit(result("r1"));
  await turn;
  assert.equal(
    window(session)?.providerTrigger,
    967_000,
    "the retained epoch reported in full",
  );
  held.resolve({ mcpTools: [] });
  const refused = await outcome;
  assert.match(!refused.ok ? refused.message : "", /Could not read/);
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, undefined);
  session.dispose();
});

test("agent lowering: a pending stored raise never lifts the running window's bound", async () => {
  const { id, session, turn, query, persisted, persist } =
    await midTurn(200_000);
  // The process runs with 200 000; the user then stored a raise to 500 000.
  sessionStore.setCompactionWindow(id, 500_000);
  const raise = await session.lowerCompactionWindow(400_000, persist);
  assert.equal(!raise.ok && raise.largestAcceptable, 199_999);
  assert.deepEqual(persisted, []);
  assert.equal(sessionStore.get(id)?.compactionWindow, 500_000);
  const lower = await session.lowerCompactionWindow(150_000, persist);
  assert.equal(lower.ok, true);
  assert.deepEqual(persisted, [150_000]);
  assert.deepEqual(query.usageReads, ["summary"]);
  query.output.emit(result("r1"));
  await turn;
  session.dispose();
});

test("agent lowering on a retained process uses its epoch's report; reported off refuses with no read", async () => {
  enableBackgroundWork();
  const { session, queries } = makeHarness();
  await sessionSkills(session.id, session.agentType);
  const turn = session.createRuntimeAdapter().prompt("start background work");
  await until(() => queries.length === 1);
  const query = queries[0]!;
  await startBackgroundShell(query);
  query.enabled = false;
  query.output.emit(result("r1"));
  await turn;
  assert.equal(window(session)?.disabled, true);
  const persisted: number[] = [];
  const outcome = await session.lowerCompactionWindow(150_000, (tokens) =>
    persisted.push(tokens),
  );
  assert.match(!outcome.ok ? outcome.message : "", /turned off/);
  assert.deepEqual(query.usageReads, ["full"]);
  assert.deepEqual(persisted, []);
  session.dispose();
});

test("agent lowering with no running process refuses without reading", async () => {
  const { session, turn, query, persisted, persist } = await midTurn();
  query.output.emit(result("r1"));
  await turn;
  const outcome = await session.lowerCompactionWindow(400_000, persist);
  assert.match(!outcome.ok ? outcome.message : "", /during a turn/);
  assert.deepEqual(query.usageReads, ["full"]);
  assert.deepEqual(persisted, []);
  session.dispose();
});

test("the standalone /compact query starts with the stored window too", async () => {
  const { session, queries } = makeHarness(120_000);
  session.beginSyntheticTool("/compact", { command: "/compact", rawArgs: "" });
  const compact = session.compactContext().catch(() => undefined);
  await until(() => queries.length === 1);
  assert.equal(startWindow(queries[0]!), 120_000);
  assert.equal(
    window(session)?.pendingReason,
    "next-turn",
    "the /compact query is not a session epoch",
  );
  queries[0]!.output.emit(result("compact"));
  queries[0]!.output.close();
  await compact;
  session.dispose();
});

/* ------- a compaction's error result is the provider's failure (F001) ------- */

/** A result reporting a provider failure, with its structured fields. */
function errorResult(
  uuid: string,
  fields: { status: number; type?: string; text: string },
): ClaudeSdkMessage {
  return {
    ...(result(uuid) as object),
    is_error: true,
    api_error_status: fields.status,
    ...(fields.type !== undefined ? { api_error_type: fields.type } : {}),
    result: fields.text,
  } as unknown as ClaudeSdkMessage;
}

/** How the synthetic `/compact` turn ended, as the runtime hears it. */
function compactEnd(session: InstanceType<typeof ClaudeSdkSession>) {
  const finish = vi.spyOn(session, "finishSyntheticTool");
  const completed: Array<{ error: string | undefined; failure: unknown }> = [];
  session.subscribeAdapterEvents((event) => {
    if (event.type === "messageCompleted")
      completed.push({ error: event.error, failure: event.failure });
  });
  return { finish, completed };
}

test("a retained /compact answered with an error result fails with the result's provider facts, not a skip", async () => {
  const { runCompactForHost } = await import("../hostSlashCommands.ts");
  const h = await retainedWindow();
  const { finish, completed } = compactEnd(h.session);
  try {
    const compact = runCompactForHost(h.session, "");
    await until(() => h.query.inputs.length === 2);
    h.query.output.emit(
      errorResult("quota-compact", {
        status: 429,
        text: "Claude AI usage limit reached, try again later.",
      }),
    );
    // The SDK's generic wrapper, thrown after the result was read.
    h.query.output.failAfterQueued(
      new Error(
        "Claude Code returned an error result: Claude AI usage limit reached, try again later.",
      ),
    );
    await compact;
    assert.equal(finish.mock.calls.length, 1);
    const [, output, isError, failure] = finish.mock.calls[0]!;
    assert.equal(output, "Claude AI usage limit reached, try again later.");
    assert.equal(isError, true);
    assert.equal((failure as { kind?: string })?.kind, "quota");
    assert.equal((failure as { localPolicy?: true })?.localPolicy, undefined);
    assert.deepEqual(completed.at(-1)?.failure, failure);
  } finally {
    await disposeRetained(h);
  }
});

for (const ending of ["ends", "throws its wrapper"] as const) {
  test(`a standalone /compact whose error result the iterator ${ending} after keeps its structured facts`, async () => {
    const { runCompactForHost } = await import("../hostSlashCommands.ts");
    const { session, queries } = makeHarness();
    const { finish, completed } = compactEnd(session);
    const compact = runCompactForHost(session, "");
    await until(() => queries.length === 1);
    // Only the status and type say this account cannot run the model: the
    // wording alone reads as nothing in particular.
    queries[0]!.output.emit(
      errorResult("not-found-compact", {
        status: 404,
        type: "not_found_error",
        text: "Request failed.",
      }),
    );
    if (ending === "ends") queries[0]!.output.close();
    else
      queries[0]!.output.failAfterQueued(
        new Error("Claude Code returned an error result: Request failed."),
      );
    await compact;
    assert.equal(finish.mock.calls.length, 1);
    const [, output, isError, failure] = finish.mock.calls[0]!;
    assert.equal(output, "Request failed.");
    assert.equal(isError, true);
    assert.equal((failure as { kind?: string })?.kind, "model_unavailable");
    assert.equal((failure as { localPolicy?: true })?.localPolicy, undefined);
    assert.deepEqual(completed.at(-1)?.failure, failure);
    session.dispose();
  });
}

/* ---- a failure stated before a compaction's result is kept (F003) ---- */

/**
 * Frames an ordinary turn already reads as a provider failure, arriving before
 * a compaction's generic error result. Whether `/compact` itself emits them is
 * not observable from outside the CLI; the SDK's message union allows them.
 */
const compactSignals = [
  {
    name: "a structured cyber refusal",
    frame: {
      type: "system",
      subtype: "model_refusal_no_fallback",
      api_refusal_category: "cyber",
      content: "Request declined.",
      session_id: "provider-window",
      uuid: "compact-refusal",
    },
    output: "Request declined.",
    expect: { kind: "content_policy", cyberRefusal: true },
  },
  {
    name: "a synthetic assistant model_not_found",
    frame: {
      type: "assistant",
      error: "model_not_found",
      parent_tool_use_id: null,
      session_id: "provider-window",
      uuid: "compact-assistant-error",
      message: {
        model: "<synthetic>",
        content: [{ type: "text", text: "Request failed." }],
        stop_reason: "stop_sequence",
      },
    },
    output: "Request failed.",
    expect: {
      kind: "model_unavailable",
      unavailableModelId: "claude-opus-5-5",
    },
  },
  {
    name: "a streamed refusal",
    frame: {
      type: "assistant",
      parent_tool_use_id: null,
      session_id: "provider-window",
      uuid: "compact-streamed-refusal",
      // A concrete model a turn would reconcile to; a compaction must not.
      message: {
        model: "claude-haiku-4-5",
        content: [{ type: "text", text: "I can't summarize this." }],
        stop_reason: "refusal",
      },
    },
    output: "I can't summarize this.",
    expect: { kind: "content_policy" },
  },
] as const;

for (const path of ["retained", "standalone"] as const)
  for (const ending of ["ends", "throws its wrapper"] as const)
    for (const signal of compactSignals)
      test(`a ${path} /compact keeps ${signal.name} before its error result when the iterator ${ending}`, async () => {
        const { runCompactForHost } = await import("../hostSlashCommands.ts");
        const retained =
          path === "retained" ? await retainedWindow() : undefined;
        const standalone = retained ? undefined : makeHarness();
        const session = (retained ?? standalone)!.session;
        const { finish, completed } = compactEnd(session);
        const events: string[] = [];
        session.subscribeAdapterEvents((event) => events.push(event.type));
        try {
          const compact = runCompactForHost(session, "");
          await until(() =>
            retained
              ? retained.query.inputs.length === 2
              : standalone!.queries.length === 1,
          );
          const output = (retained?.query ?? standalone!.queries[0]!).output;
          const modelBefore = session.toRecord().modelId;
          output.emit(signal.frame as unknown as ClaudeSdkMessage);
          output.emit({
            ...(result(`compact-${signal.name}`) as object),
            is_error: true,
            result: "Request failed.",
          } as unknown as ClaudeSdkMessage);
          if (ending === "ends") output.close();
          else
            output.failAfterQueued(
              new Error(
                "Claude Code returned an error result: Request failed.",
              ),
            );
          await compact;
          assert.equal(finish.mock.calls.length, 1);
          const [, text, isError, failure] = finish.mock.calls[0]!;
          assert.equal(text, signal.output);
          assert.equal(isError, true);
          assert.partialDeepStrictEqual(failure, signal.expect);
          assert.equal(
            (failure as { localPolicy?: true })?.localPolicy,
            undefined,
          );
          assert.deepEqual(completed.at(-1)?.failure, failure);
          // Only the failure is read: the frame reaches no transcript or model.
          assert.ok(!events.includes("messageDelta"), events.join(", "));
          assert.equal(session.toRecord().modelId, modelBefore);
        } finally {
          if (retained) await disposeRetained(retained);
          else session.dispose();
        }
      });

/* ---- preserved history replayed after the boundary is not new (F004) ---- */

/** A manual boundary preserving `uuids`, which the CLI then replays. */
function preservingBoundary(uuids: string[]): ClaudeSdkMessage {
  return {
    type: "system",
    subtype: "compact_boundary",
    session_id: "provider-window",
    uuid: "compact-boundary",
    compact_metadata: {
      trigger: "manual",
      pre_tokens: 1000,
      post_tokens: 500,
      preserved_messages: { anchor_uuid: "compact-boundary", uuids },
    },
  } as unknown as ClaudeSdkMessage;
}

/** An assistant message from history: answer, refusal or model error. */
function historyAssistant(
  uuid: string,
  kind: "answer" | "refusal" | "model error",
): ClaudeSdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    session_id: "provider-window",
    uuid,
    ...(kind === "model error" ? { error: "model_not_found" } : {}),
    message: {
      model: kind === "model error" ? "<synthetic>" : "claude-haiku-4-5",
      content: [{ type: "text", text: `Earlier ${kind}.` }],
      stop_reason: kind === "refusal" ? "refusal" : "end_turn",
    },
  } as unknown as ClaudeSdkMessage;
}

async function startCompaction(path: "retained" | "standalone") {
  const { runCompactForHost } = await import("../hostSlashCommands.ts");
  const retained = path === "retained" ? await retainedWindow() : undefined;
  const standalone = retained ? undefined : makeHarness();
  const session = (retained ?? standalone)!.session;
  const card = vi.spyOn(session, "finishSyntheticCard");
  const { finish, completed } = compactEnd(session);
  const compact = runCompactForHost(session, "");
  await until(() =>
    retained
      ? retained.query.inputs.length === 2
      : standalone!.queries.length === 1,
  );
  return {
    session,
    card,
    finish,
    completed,
    compact,
    output: (retained?.query ?? standalone!.queries[0]!).output,
    dispose: () =>
      retained ? disposeRetained(retained) : Promise.resolve(session.dispose()),
  };
}

for (const path of ["retained", "standalone"] as const) {
  for (const kind of ["answer", "refusal", "model error"] as const)
    test(`a ${path} /compact that replays a preserved ${kind} after its boundary is the compaction card`, async () => {
      const c = await startCompaction(path);
      try {
        const modelBefore = c.session.toRecord().modelId;
        c.output.emit(preservingBoundary(["kept-user", "kept-assistant"]));
        c.output.emit(historyAssistant("kept-assistant", kind));
        c.output.emit(result(`replay-${kind}`));
        c.output.close();
        await c.compact;
        assert.equal(
          c.finish.mock.calls.length,
          0,
          JSON.stringify(c.finish.mock.calls),
        );
        assert.equal(c.card.mock.calls.length, 1);
        assert.equal(c.card.mock.calls[0]?.[0].kind, "compaction");
        assert.ok(c.completed.every((end) => end.failure === undefined));
        assert.equal(c.session.toRecord().modelId, modelBefore);
      } finally {
        await c.dispose();
      }
    });

  test(`a ${path} /compact still fails on a new model error after its boundary`, async () => {
    const c = await startCompaction(path);
    try {
      c.output.emit(preservingBoundary(["kept-assistant"]));
      c.output.emit(historyAssistant("kept-assistant", "refusal"));
      // Not among the preserved uuids: this compaction's own failure.
      c.output.emit(historyAssistant("fresh-error", "model error"));
      c.output.emit({
        ...(result("fresh-error-result") as object),
        is_error: true,
        result: "Request failed.",
      } as unknown as ClaudeSdkMessage);
      c.output.close();
      await c.compact;
      assert.equal(c.card.mock.calls.length, 0);
      assert.equal(c.finish.mock.calls.length, 1);
      const [, text, isError, failure] = c.finish.mock.calls[0]!;
      assert.equal(text, "Earlier model error.");
      assert.equal(isError, true);
      assert.partialDeepStrictEqual(failure, {
        kind: "model_unavailable",
        unavailableModelId: "claude-opus-5-5",
      });
    } finally {
      await c.dispose();
    }
  });
}
