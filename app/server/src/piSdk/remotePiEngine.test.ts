import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import type {
  ContextInfo,
  ServerMessage,
  SessionState,
} from "@assistant/shared";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { LeaseRecord } from "../gateway/leases.ts";
import type { PiEngineHandle } from "./piEngine.ts";

/**
 * Real pi through the in-process Worker: piStore's production opener, the
 * Worker's engine table and the remote handle's mirror. Turns run on a
 * scripted stream installed on the native session behind the Worker
 * (the turn-capable fixture of `sessionAccountSwitchEngines.test.ts`).
 */

const tmp = mkdtempSync(join(tmpdir(), "remote-pi-engine-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
const profiles = await import("../credentialProfiles.ts");
const { piStore } = await import("./piStore.ts");
const { nativePiSessionForTests, piToolActivationForTests } =
  await import("./piEngine.ts");
const { hostedPiEngine, createPiHostedEngineFactory } =
  await import("./piEngineHosted.ts");
const { serverPiModelPort } = await import("./piModelPort.ts");
const { compatProviderFeed } = await import("./compatProviderFeed.ts");
const piHostedEngineFactory = createPiHostedEngineFactory({
  models: serverPiModelPort,
  compat: compatProviderFeed,
});
const { UNUSED_TOOL_PRUNE_IDLE_MS } = await import("./toolActivation.ts");
const { piModelForAccount } = await import("../harnesses/models.ts");
const { createSession } = await import("../harnesses/create.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { ensureRuntimeSessionWithRuntime } =
  await import("../session/runtimePrompt.ts");
const { RuntimeTransport } = await import("../session/transport/gateway.ts");
const { SessionLogStore } = await import("../session/log/store.ts");
const { assistantTimeTools } = await import("../tools/core/timeTools.ts");
const inProcess = await import("../workers/inProcessWorker.ts");
const { startGatewayLinkForTests } = await import("../test/gatewayLink.ts");
await import("../hub.ts");

/** The Worker-side local handle of every engine piStore opened. */
const locals: PiEngineHandle[] = [];
/** Runs as the Worker's factory receives `engine.open`. */
let atOpen: (() => void) | undefined;
inProcess.registerInProcessEngineFactory("pi", async (spec, host) => {
  atOpen?.();
  const engine = await piHostedEngineFactory(spec, host);
  locals.push(hostedPiEngine(host.engineId)!);
  return engine;
});

afterAll(() => {
  inProcess.registerInProcessEngineFactory("pi", piHostedEngineFactory);
  rmSync(tmp, { recursive: true, force: true });
});

const created: string[] = [];
afterEach(async () => {
  for (const id of created.splice(0)) {
    await sessionRuntime.disposeSession(id);
    piStore.evict(id);
  }
});

function account(name: string): string {
  const p = profiles.createCredentialProfile({
    provider: "openai-codex",
    name,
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
  profiles.listCredentialProfiles();
  return p.id;
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Answer every turn with `text`; with `hold`, a turn streams its start and
 * waits there until the native session is disposed or aborted.
 */
function scriptTurns(session: AgentSession, options: { hold?: boolean } = {}) {
  session.setAutoRetryEnabled(false);
  session.agent.streamFunction = (model, _context, streamOptions) => {
    const message: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: "text", text: "Scripted answer" }],
      stopReason: "stop",
      timestamp: Date.now(),
      usage: ZERO_USAGE,
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      if (options.hold) {
        streamOptions?.signal?.addEventListener("abort", () => {
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...message, stopReason: "aborted" },
          });
          stream.end();
        });
        return;
      }
      stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta: "Scripted answer",
        partial: message,
      });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    });
    return stream;
  };
}

async function freshSession(name: string) {
  const profile = account(name);
  const opensBefore =
    inProcess.inProcessWorkerServedMethodForTests("engine.open");
  const live = await createSession({
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: profile,
    model: await piModelForAccount(profile, "openai-codex", "gpt-5.5"),
    thinkingLevel: "off",
    title: name,
  });
  created.push(live.id);
  const pi = live as import("./PiLiveSession.ts").PiLiveSession;
  assert.equal(
    inProcess.inProcessWorkerServedMethodForTests("engine.open"),
    opensBefore + 1,
    "piStore opened the engine through the Worker",
  );
  return { pi, profile, native: nativePiSessionForTests(pi.engine) };
}

/** Every synchronous read, as JSON (the mirror's form). */
function reads(engine: PiEngineHandle) {
  const leafId = engine.transcript.getLeafId();
  return JSON.parse(
    JSON.stringify({
      sessionId: engine.sessionId,
      sessionFile: engine.sessionFile,
      isStreaming: engine.isStreaming,
      sessionName: engine.sessionName,
      model: engine.model,
      thinkingLevel: engine.thinkingLevel,
      stats: engine.stats(),
      contextMessageCount: engine.contextMessageCount(),
      skills: engine.skills(),
      compactionWindowStatus: engine.compactionWindowStatus(),
      transcriptId: engine.transcript.getSessionId(),
      header: engine.transcript.getHeader(),
      entries: engine.transcript.getEntries(),
      branch: engine.transcript.getBranch(),
      leafId,
      leaf: leafId ? engine.transcript.getEntry(leafId) : null,
      toolBranch: engine.toolSessionManager().getBranch(),
    }),
  ) as Record<string, unknown>;
}

const run = (engine: PiEngineHandle, text: string, userTurnIdleMs = 0) =>
  engine.submit(text, [], { steer: false, steerOnly: false, userTurnIdleMs });

test("pi delivers reversed tool completions live and persists their cards on Stop", async () => {
  const small = JSON.stringify({ rows: ["pi small card"] });
  const large = JSON.stringify({ rows: ["é".repeat(9_000)] });
  const first = "call_pi_card_first";
  const second = "call_pi_card_second";
  const orphan = "call_pi_unreported_card";
  let returnOrphanPayload = true;
  let releaseFirst!: () => void;
  const firstWaits = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  // piStore freezes the tool's execute function into its binding when opening.
  const execute = vi
    .spyOn(assistantTimeTools[0]!, "execute")
    .mockImplementation(async (_params, ctx) => {
      if (ctx.toolCallId === first) await firstWaits;
      return {
        content: [{ type: "text", text: `digest for ${ctx.toolCallId}` }],
        ...(ctx.toolCallId !== orphan || returnOrphanPayload
          ? { cardPayload: ctx.toolCallId === second ? large : small }
          : {}),
      };
    });
  const { pi, native } = await freshSession("Card payloads");
  const { id } = pi;
  ensureRuntimeSessionWithRuntime(sessionRuntime, pi);
  const live = sessionRuntime.get(id)!;
  let waitingForStop = false;
  let modelResults: Array<{ toolCallId: string; content: unknown }> = [];
  let step = 0;
  native.setAutoRetryEnabled(false);
  native.agent.streamFunction = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const current = step++;
    const toolIds =
      current === 0 ? [first, second] : current === 2 ? [orphan] : [];
    const calls = toolIds.length > 0;
    const assistant: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: calls
        ? toolIds.map((toolCallId) => ({
            type: "toolCall",
            id: toolCallId,
            name: "current_time",
            arguments: {},
          }))
        : [{ type: "text", text: "Waiting for Stop" }],
      stopReason: calls ? "toolUse" : "stop",
      timestamp: Date.now(),
      usage: ZERO_USAGE,
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: assistant });
      if (calls) {
        stream.push({ type: "done", reason: "toolUse", message: assistant });
        stream.end();
        return;
      }
      if (current !== 1) {
        stream.push({ type: "done", reason: "stop", message: assistant });
        stream.end();
        return;
      }
      modelResults = context.messages.filter(
        (entry) => entry.role === "toolResult",
      );
      const stop = () => {
        stream.push({
          type: "error",
          reason: "aborted",
          error: { ...assistant, stopReason: "aborted" },
        });
        stream.end();
      };
      if (options?.signal?.aborted) stop();
      else options?.signal?.addEventListener("abort", stop, { once: true });
      waitingForStop = true;
    });
    return stream;
  };

  const sent: ServerMessage[] = [];
  const events = () =>
    sent.flatMap((f) => (f.type === "event" ? [f.event] : []));
  const toolResults = (entries: ReturnType<typeof live.clientTimeline>) =>
    entries.filter(
      (entry) => entry.type === "message" && entry.role === "toolResult",
    );
  const transport = new RuntimeTransport(
    id,
    live,
    {
      send: (frame) => {
        sent.push(frame);
        if (
          frame.type === "event" &&
          frame.event.type === "toolEnded" &&
          frame.event.streamId === second
        )
          releaseFirst();
      },
    },
    {
      buildState: () => ({ sessionId: id }) as SessionState,
      buildContextInfo: () => ({ sessionId: id }) as ContextInfo,
    },
  );
  transport.attach();
  const turn = sessionRuntime.prompt(id, "show both cards");
  void turn.catch(() => {});
  try {
    await vi.waitFor(() => assert.ok(waitingForStop), { timeout: 2_000 });
    assert.deepEqual(
      modelResults.map(({ toolCallId, content }) => [toolCallId, content]),
      [
        [first, [{ type: "text", text: `digest for ${first}` }]],
        [second, [{ type: "text", text: `digest for ${second}` }]],
      ],
    );
    const ended = events().filter((event) => event.type === "toolEnded");
    const key = {
      streamId: second,
      kind: "toolCardPayload",
      blockIndex: 0,
    } as const;
    assert.deepEqual(
      ended.map((event) => [event.streamId, event.cardPayload]),
      [
        [second, { ...key, length: large.length }],
        [first, small],
      ],
    );
    assert.ok(!events().some((event) => event.type === "messageCompleted"));
    const stream = live.liveStream(second);
    assert.ok(stream?.kind === "tool");
    assert.equal(stream.cardPayload, large);
    transport.setLiveBodySubscriptions([key]);
    assert.deepEqual(
      events().filter((event) => event.type === "liveBody"),
      [
        {
          type: "liveBody",
          key,
          mode: "replace",
          offset: 0,
          content: large,
          length: large.length,
        },
      ],
    );
    assert.ok(!JSON.stringify(modelResults).includes("cardPayload"));
    assert.ok(!JSON.stringify(modelResults).includes("pi small card"));
    assert.deepEqual(toolResults(live.clientTimeline()), []);
    const before = new SessionLogStore().open(id).rawEntries();
    // The host answers this call, but the scripted provider never reports its
    // completion to the driver before Stop.
    await inProcess.appToolExecutorFor(id)(
      "current_time",
      {},
      { toolCallId: orphan },
    );

    await sessionRuntime.abort(id);
    await turn;
    const after = live.clientTimeline();
    const raw = new SessionLogStore().open(id).rawEntries();
    assert.deepEqual(raw.slice(0, before.length), before, "Stop only appends");
    assert.ok(
      after.some(
        (entry) =>
          entry.type === "message" &&
          entry.role === "assistant" &&
          entry.stopReason === "aborted",
      ),
    );
    assert.deepEqual(
      toolResults(after).map((entry) => [entry.toolCallId, entry.cardPayload]),
      [
        [second, large],
        [first, small],
      ],
    );
    returnOrphanPayload = false;
    await sessionRuntime.prompt(id, "ordinary result after Stop");
    const ordinary = toolResults(live.clientTimeline()).at(-1);
    assert.equal(ordinary?.toolCallId, orphan);
    assert.equal(
      ordinary.cardPayload,
      undefined,
      "Stop drops unmatched payloads",
    );
  } finally {
    releaseFirst();
    transport.detach();
    if (live.isRunning) await sessionRuntime.abort(id);
    await turn.catch(() => {});
    execute.mockRestore();
  }
});

test("every mirror read equals the Worker's local handle after each command and turn", async () => {
  const { pi, native } = await freshSession("Mirror parity");
  const remote = pi.engine;
  const local = locals.at(-1)!;
  assert.notEqual(remote, local, "production holds the remote handle");
  assert.equal(nativePiSessionForTests(local), native);
  scriptTurns(native);
  assert.deepEqual(reads(remote), reads(local), "at open");

  let insideSettled: { streaming: boolean; entries: number } | undefined;
  const unsubscribe = remote.subscribe((event) => {
    if (event.type === "agent_settled")
      insideSettled = {
        streaming: remote.isStreaming,
        entries: remote.transcript.getEntries().length,
      };
  });
  const turn = run(remote, "First question");
  assert.equal(await turn.disposition, "started");
  await turn.settled;
  unsubscribe();
  assert.deepEqual(insideSettled, {
    streaming: false,
    entries: native.sessionManager.getEntries().length,
  });
  assert.ok(
    remote.transcript
      .getEntries()
      .some(
        (entry) =>
          entry.type === "message" && entry.message.role === "assistant",
      ),
  );
  assert.deepEqual(reads(remote), reads(local), "after a turn");

  await remote.setSessionName("Renamed through the Worker");
  assert.equal(native.sessionName, "Renamed through the Worker");
  assert.deepEqual(reads(remote), reads(local), "after setSessionName");

  await remote.setThinkingLevel("low");
  assert.equal(remote.thinkingLevel, native.thinkingLevel);
  assert.deepEqual(reads(remote), reads(local), "after setThinkingLevel");

  const entryId = await remote
    .toolSessionManager()
    .appendCustomEntry("remote-test", { value: 1 });
  assert.ok(entryId, "the append answers the entry's id");
  assert.equal(remote.transcript.getEntry(entryId)?.id, entryId);
  assert.deepEqual(
    remote.toolSessionManager().getEntry(entryId),
    native.sessionManager.getEntry(entryId),
  );
  assert.deepEqual(reads(remote), reads(local), "after appendCustomEntry");

  assert.equal(await remote.dropEncryptedReasoning(), false);
  assert.deepEqual(reads(remote), reads(local), "after dropEncryptedReasoning");

  const cleared = await remote.clearContext();
  assert.equal(cleared.kind, "cleared");
  assert.equal(remote.transcript.getLeafId(), null, "the leaf was reset");
  assert.equal(remote.contextMessageCount(), 0);
  assert.deepEqual(reads(remote), reads(local), "after clearContext");

  // The model crosses as provider and id and resolves in the Worker.
  const model = remote.model!;
  await remote.setModel(model);
  assert.deepEqual(reads(remote), reads(local), "after setModel");
});

test("a marked app tool survives the cold prune of the submit that follows it", async () => {
  const { pi, native } = await freshSession("Cold prune");
  scriptTurns(native);
  const activation = piToolActivationForTests(pi.engine);
  activation.initialize(["kb_read", "kb_search"]);
  const active = () => native.getActiveToolNames();
  assert.ok(active().includes("kb_read") && active().includes("kb_search"));
  // Sent without waiting; the Worker runs it before the submit.
  pi.engine.markToolUsed("kb_read");
  await run(pi.engine, "Cold question", UNUSED_TOOL_PRUNE_IDLE_MS).settled;
  assert.equal(active().includes("kb_read"), true, "the marked tool stays");
  assert.equal(active().includes("kb_search"), false, "the unmarked one goes");
});

test("PiStore.onEngineLost connection end", async () => {
  const { pi, native } = await freshSession("Connection end");
  scriptTurns(native);
  ensureRuntimeSessionWithRuntime(sessionRuntime, pi);
  // A first turn writes the transcript, so the session can reopen.
  await sessionRuntime.prompt(pi.id, "Before the end");
  await vi.waitFor(() => assert.equal(sessionRuntime.isRunning(pi.id), false));
  scriptTurns(native, { hold: true });
  void sessionRuntime.prompt(pi.id, "Running when the connection ends");
  await vi.waitFor(() => assert.equal(sessionRuntime.isRunning(pi.id), true));
  const disposed = vi.spyOn(native, "dispose");
  const epoch = inProcess.inProcessWorkerEpochForTests();
  const quiescent = inProcess.inProcessWorkerQuiescentForTests();
  assert.equal(inProcess.inProcessWorkerEnginesForTests(), 1);

  inProcess.writeAsInProcessWorkerForTests(new Uint8Array(8));
  await quiescent;
  await vi.waitFor(() => assert.equal(piStore.get(pi.id), undefined));
  assert.equal(disposed.mock.calls.length, 1, "the Worker disposed pi");
  assert.equal(sessionRuntime.isRunning(pi.id), false, "the run was closed");
  await assert.rejects(pi.engine.setSessionName("too late"), {
    code: "engine_gone",
  });

  // The next acquisition dials a fresh connection and reopens the session.
  const reopened = await piStore.acquireByRecordId(pi.id, "assistant");
  assert.ok(reopened);
  assert.notEqual(reopened, pi);
  assert.notEqual(inProcess.inProcessWorkerEpochForTests(), epoch);
  assert.equal(inProcess.inProcessWorkerEnginesForTests(), 1);
  assert.ok(
    reopened.engine.transcript
      .getEntries()
      .some(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "user" &&
          JSON.stringify(entry.message.content).includes("Before the end"),
      ),
  );
});

test("with a gateway link, piStore's new, fork and reopen each hold a lease their session owns", async () => {
  const gateway = await startGatewayLinkForTests();
  const live = () =>
    gateway.engineLeases().filter((record) => record.revoked === undefined);
  /** The owners `leases.json` holds, by lease id. */
  const persisted = () =>
    new Map(
      (
        JSON.parse(
          readFileSync(join(gateway.stateDir, "leases.json"), "utf8"),
        ) as { leases: LeaseRecord[] }
      ).leases.map((record) => [record.leaseId, record.owner]),
    );
  let atFactory: LeaseRecord[] = [];
  atOpen = () => (atFactory = live());
  try {
    // New: the Worker mints the id, so the lease is bound once it answers.
    const { pi, profile, native } = await freshSession("Leased");
    assert.equal(atFactory.length, 1);
    const [opened] = atFactory;
    assert.equal(opened!.profileId, profile);
    assert.deepEqual(opened!.owner, { workerId: "local" });
    assert.deepEqual(persisted().get(opened!.leaseId), {
      workerId: "local",
      sessionId: pi.id,
    });

    // Fork: a second lease, owned by the fork, not the parent.
    scriptTurns(native);
    ensureRuntimeSessionWithRuntime(sessionRuntime, pi);
    await sessionRuntime.prompt(pi.id, "Fork from here");
    await vi.waitFor(() =>
      assert.equal(sessionRuntime.isRunning(pi.id), false),
    );
    const nativeUser = native.sessionManager
      .getBranch()
      .find(
        (entry) => entry.type === "message" && entry.message.role === "user",
      );
    const appUser = sessionRuntime
      .get(pi.id)!
      .clientTimeline()
      .find((entry) => entry.type === "message" && entry.role === "user");
    assert.ok(nativeUser && appUser && pi.engine.sessionFile);
    const child = await piStore.forkSession(
      "assistant",
      pi.engine.sessionFile,
      nativeUser.id,
      "at",
      appUser.id,
    );
    created.push(child.id);
    assert.notEqual(child.id, pi.id);
    const forked = atFactory.find((r) => r.leaseId !== opened!.leaseId);
    assert.ok(forked);
    assert.equal(forked.profileId, profile);
    assert.deepEqual(persisted().get(forked.leaseId), {
      workerId: "local",
      sessionId: child.id,
    });

    // Connection end revokes both; the reopen's grant names its session.
    const quiescent = inProcess.inProcessWorkerQuiescentForTests();
    inProcess.writeAsInProcessWorkerForTests(new Uint8Array(8));
    await quiescent;
    await vi.waitFor(() => assert.equal(piStore.get(pi.id), undefined));
    await vi.waitFor(() => assert.equal(live().length, 0));
    const reopened = await piStore.acquireByRecordId(pi.id, "assistant");
    assert.ok(reopened);
    assert.equal(atFactory.length, 1);
    assert.deepEqual(atFactory[0]!.owner, {
      workerId: "local",
      sessionId: pi.id,
    });
    assert.ok(
      !gateway.lines.some((line) =>
        line.startsWith(
          `control leases.bindSession (lease ${atFactory[0]!.leaseId})`,
        ),
      ),
    );
  } finally {
    atOpen = undefined;
    await gateway.close();
  }
});
