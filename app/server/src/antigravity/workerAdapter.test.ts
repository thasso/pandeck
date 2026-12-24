import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type {
  AdapterEvent,
  PromptableAdapter,
} from "../session/adapters/contract.ts";
import { SessionLogStore } from "../session/log/store.ts";
import { SessionBusyError } from "../session/runtime/errors.ts";
import type { RuntimeEvent } from "../session/runtime/events.ts";
import {
  setHumanPromptHook,
  setSessionIdleHook,
  subscribeSessionRunStarted,
  subscribeSessionUserEntry,
} from "../session/runtime/liveSession.ts";
import { PromptDeliveryReceipt } from "../session/runtime/promptDelivery.ts";
import { SessionRuntime } from "../session/runtime/runtime.ts";
import { deferred } from "../test/deferred.ts";
import { startWorker } from "../worker/worker.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import { WorkerConnection } from "../workerProtocol/connection.ts";
import {
  ENGINE_METHODS,
  decodeEngineCommand,
  decodeEngineCommandAnswer,
  decodeEngineEvents,
  decodeEngineOpen,
  decodeEngineOpened,
  encodeEngineCommand,
  encodeEngineCommandAnswer,
  encodeEngineEvents,
  encodeEngineOpen,
  encodeEngineOpened,
  type EngineEvents,
  type HostedEngineFactory,
} from "../workerProtocol/engineMethods.ts";
import { createInProcessTransport } from "../workerProtocol/inProcessTransport.ts";
import { engineDeliveries } from "../workers/engineClient.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createAntigravityHostedFactory } from "./hostedEngine.ts";
import { createLocalAntigravityHost } from "./localHost.ts";
import { openAntigravityAdapter } from "./remoteAdapter.ts";
import { workerFixture } from "./workerFixture.ts";

type Slot = ReturnType<
  ReturnType<typeof createLocalAntigravityHost>["adoptSlot"]
>;
const SELECT = { model: "exact-model", effort: "exact-effort" };
const APP_ID = "test-app-session";
const NATIVE_ID = "synthetic-native-session";
const OPEN_FAILED = "Antigravity engine could not open.";
const NO_QUIET = "Antigravity cleanup was not confirmed.";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

type TraceRow = {
  argv?: string[];
  cwd?: string;
  env?: string[];
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
  permission?: unknown;
};

async function local(customize = (slot: Slot) => slot) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agy-worker-test-"));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const profiles = join(root, "profiles");
  mkdirSync(profiles, { mode: 0o700 });
  const cli = join(root, "peer.cjs");
  writeFileSync(cli, `#!${realpathSync(process.execPath)}\n${workerFixture}`, {
    mode: 0o700,
  });
  const host = createLocalAntigravityHost({ cli, profileRoot: profiles });
  const slot = host.createSlot("one");
  const other = host.createSlot("other");
  const setEmail = (email: string) =>
    writeFileSync(
      join(slot.home, "fixture.json"),
      JSON.stringify({ email, workspace: slot.workspace }),
    );
  setEmail("synthetic@example.test");
  const owner = createAntigravityAccounts();
  const view = await owner.adopt("test-account", customize(slot));
  const spec = { profileKey: view.profileKey, ...SELECT };
  const trace = () =>
    readFileSync(join(slot.home, "trace"), "utf8")
      .trimEnd()
      .split("\n")
      .map((row) => JSON.parse(row) as TraceRow);
  return {
    view,
    spec,
    trace,
    setEmail,
    slot,
    other,
    factory: createAntigravityHostedFactory(view),
  };
}

function wire(
  factory?: HostedEngineFactory,
  options: {
    onRequest?: Parameters<typeof startWorker>[0]["onRequest"];
    deliver?: (
      events: EngineEvents,
      apply: (events?: EngineEvents) => Promise<Payload>,
    ) => Promise<Payload>;
  } = {},
) {
  const [serverEnd, workerEnd] = createInProcessTransport();
  const deliveries = engineDeliveries(() => server);
  const deliver = deliveries[ENGINE_METHODS.events]!;
  const server = new WorkerConnection(serverEnd, {
    handshake: { role: "server", admit: () => undefined },
    handlers: {
      ...deliveries,
      [ENGINE_METHODS.events]: (payload, signal) =>
        options.deliver
          ? options.deliver(decodeEngineEvents(payload), (events) =>
              deliver(events ? encodeEngineEvents(events) : payload, signal),
            )
          : deliver(payload, signal),
    },
  });
  let engineId = 0;
  const worker = startWorker({
    workerId: "synthetic-Worker",
    transport: workerEnd,
    childEnv: () => {
      throw new Error("Synthetic Worker environment must not be used");
    },
    ...(factory
      ? {
          engines: (harness) =>
            harness === "antigravity" ? factory : undefined,
        }
      : {}),
    onRequest: (method) => {
      const substitute = options.onRequest?.(method);
      if (method !== ENGINE_METHODS.open) return substitute;
      return (payload, signal, real) => {
        engineId = decodeEngineOpen(payload).engineId;
        return substitute
          ? substitute(payload, signal, real)
          : real(payload, signal);
      };
    },
  });
  cleanup.push(async () => {
    server.end("synthetic test completed");
    await worker.quiescent;
    expect(worker.engines()).toBe(0);
  });
  return {
    server,
    worker,
    rawOpen(spec: unknown, gateway?: { baseUrl: string; leaseToken: string }) {
      return server
        .request(
          ENGINE_METHODS.open,
          encodeEngineOpen({
            engineId: 100_000,
            harness: "antigravity",
            spec,
            ...(gateway ? { gateway } : {}),
          }),
        )
        .then(decodeEngineOpened);
    },
    command(commandId: number, command: string, args: unknown) {
      return server
        .request(
          ENGINE_METHODS.command,
          encodeEngineCommand({ engineId, commandId, command, args }),
        )
        .then(decodeEngineCommandAnswer);
    },
  };
}

function runtimeOn(adapter: PromptableAdapter) {
  const store = new SessionLogStore(true);
  const runtime = new SessionRuntime(store);
  const session = runtime.createSession(APP_ID, adapter);
  cleanup.push(async () => {
    runtime.closeForTeardown(APP_ID);
    await runtime.releaseHarness(APP_ID).catch(() => undefined);
  });
  const log = () => store.open(APP_ID).rawEntries();
  const messages = () => log().filter((entry) => entry.type === "message");
  return { runtime, session, log, messages };
}

function nextDelta(adapter: PromptableAdapter) {
  const delta = deferred<string>();
  const unsubscribe = adapter.subscribe((event) => {
    if (event.type !== "messageDelta") return;
    unsubscribe();
    delta.resolve(event.delta.text);
  });
  return delta.promise;
}

test("runs and reenters at idle over sequenced Worker delivery, then resumes cold without replay", async () => {
  const r = await local();
  const firstItem = deferred<void>();
  const releaseAck = deferred<void>();
  const firstAnswer = deferred<number>();
  const deliveries: EngineEvents[] = [];
  const link = wire(r.factory, {
    onRequest(method) {
      if (method !== ENGINE_METHODS.command) return;
      return async (payload, signal, real) => {
        const answer = await real(payload, signal);
        if (decodeEngineCommand(payload).commandId === 1)
          firstAnswer.resolve(decodeEngineCommandAnswer(answer).seq);
        return answer;
      };
    },
    async deliver(events, apply) {
      deliveries.push(events);
      const reply = await apply();
      if (events.items[0]?.seq === 1 && deliveries.length === 1) {
        firstItem.resolve();
        await releaseAck.promise;
      }
      return reply;
    },
  });
  const { adapter, resume } = await openAntigravityAdapter(link.server, r.spec);
  expect(Object.isFrozen(resume)).toBe(true);
  expect(adapter.getBinding()).toEqual({
    provider: "antigravity",
    nativeId: NATIVE_ID,
  });
  const normalized: AdapterEvent[] = [];
  adapter.subscribe(() => {
    throw new Error("synthetic broken observer");
  });
  adapter.subscribe((event) => normalized.push(event));
  const { runtime, session, log, messages } = runtimeOn(adapter);
  const events: RuntimeEvent[] = [];
  let second: PromptDeliveryReceipt | undefined;
  const stream = runtime.openSessionStream(APP_ID, (event) => {
    events.push(event);
    if (
      event.type === "runStateChanged" &&
      event.runState === "idle" &&
      !second
    ) {
      // Starts while the first adapter's runCompleted is still on the stack.
      second = runtime.prompt(APP_ID, "hold");
      void second.catch(() => undefined);
    }
  });
  expect(stream.snapshot.runState).toBe("idle");
  const first = runtime.prompt(APP_ID, "  first 🧪\n", {
    clientRequestId: "exact-r1",
  });
  void first.catch(() => undefined);
  try {
    await firstItem.promise;
    expect(await firstAnswer.promise).toBe(2);
    expect(deliveries.map(({ items }) => items)).toEqual([
      [{ seq: 1, promptId: 1, kind: "text", text: "🪶 " }],
    ]);
    expect(
      events
        .filter((event) => event.type === "messageDelta")
        .map(({ delta }) => delta.text),
    ).toEqual(["🪶 "]);
    expect(first.settled).toBe(false);
    expect(first.provider).toBe("called");
    expect(runtime.isRunning(APP_ID)).toBe(true);
    expect(messages()).toMatchObject([
      { role: "user", content: [{ type: "text", text: "  first 🧪\n" }] },
    ]);
    await expect(runtime.prompt(APP_ID, "overlap")).rejects.toBeInstanceOf(
      SessionBusyError,
    );
  } finally {
    releaseAck.resolve();
  }
  const partial = deferred<void>();
  const unsubscribe = adapter.subscribe((event) => {
    if (event.type === "messageDelta" && event.run === 2) partial.resolve();
    // Late Stop cannot rewrite a terminal message. It must not reach run 2.
    if (event.type === "messageCompleted" && event.run === 1)
      void adapter.abort();
  });
  await first;
  expect(first).toMatchObject({
    provider: "called",
    outcome: { stopReason: "end" },
  });
  expect(second).toBeDefined();
  await partial.promise;
  await expect(
    link.command(99, "stop", { promptId: 1 }),
  ).resolves.toMatchObject({ result: null });
  expect(second?.settled).toBe(false);
  await Promise.all([session.abort(), session.abort()]);
  await second;
  expect(second?.outcome).toMatchObject({
    stopReason: "aborted",
    abortRequested: true,
  });
  expect(runtime.isRunning(APP_ID)).toBe(false);
  expect(session.getSnapshot().streaming).toEqual([]);
  expect(messages()).toMatchObject([
    { role: "user", content: [{ type: "text", text: "  first 🧪\n" }] },
    {
      role: "assistant",
      model: SELECT.model,
      stopReason: "end",
      content: [{ type: "text", text: "🪶 β!" }],
      usage: {
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheCreationTokens: 1,
      },
    },
    { role: "user", content: [{ type: "text", text: "hold" }] },
    {
      role: "assistant",
      stopReason: "aborted",
      content: [{ type: "text", text: "partial" }],
    },
  ]);
  expect(messages()[1]).toHaveProperty("usage", {
    inputTokens: 7,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheCreationTokens: 1,
  });
  expect(messages().every((row) => row.providerMessageId === undefined)).toBe(
    true,
  );
  expect(normalized.map(({ type }) => type)).toEqual([
    "messageStarted",
    "messageDelta",
    "messageDelta",
    "messageCompleted",
    "runCompleted",
    "messageStarted",
    "messageDelta",
    "messageCompleted",
    "runCompleted",
  ]);
  const starts = normalized.filter((event) => event.type === "messageStarted");
  expect(starts.map(({ run }) => run)).toEqual([1, 2]);
  expect(new Set(starts.map(({ streamId }) => streamId)).size).toBe(2);
  expect(
    log()
      .filter(
        (entry) =>
          entry.type === "run.started" ||
          entry.type === "run.ended" ||
          entry.type === "run.aborted",
      )
      .map((entry) => entry.type),
  ).toEqual(["run.started", "run.ended", "run.started", "run.aborted"]);
  const original = log().slice();
  await expect(r.view.status()).rejects.toThrow("account is busy");
  await expect(openAntigravityAdapter(link.server, r.spec)).rejects.toThrow(
    OPEN_FAILED,
  );
  expect(link.worker.engines()).toBe(1);
  unsubscribe();
  stream.unsubscribe();
  runtime.closeForTeardown(APP_ID);
  await runtime.releaseHarness(APP_ID);
  expect(link.worker.engines()).toBe(0);
  const beforeView = r.trace();
  expect(runtime.openForView(APP_ID).isDetached).toBe(true);
  expect(log()).toEqual(original);
  expect(r.trace()).toEqual(beforeView);
  await runtime.disposeSession(APP_ID);
  const reopened = await openAntigravityAdapter(link.server, {
    ...r.spec,
    resume,
  });
  expect(reopened.resume).toEqual(resume);
  runtime.createSession(APP_ID, reopened.adapter);
  await runtime.prompt(APP_ID, "resumed");
  expect(log().slice(0, original.length)).toEqual(original);
  expect(messages().slice(-2)).toMatchObject([
    { role: "user", content: [{ type: "text", text: "resumed" }] },
    { role: "assistant", content: [{ type: "text", text: "🪶 β!" }] },
  ]);
  runtime.closeForTeardown(APP_ID);
  await runtime.releaseHarness(APP_ID);
  const trace = r.trace();
  expect(
    trace
      .filter(({ argv }) => argv)
      .map(({ argv, cwd, env }) => [argv, cwd, env]),
  ).toEqual([
    [["login", "--status"], r.slot.home, ["HOME"]],
    [["login", "--status"], r.slot.home, ["HOME"]],
    [
      ["acp", "--disable-telemetry", "--process-per-session"],
      r.slot.workspace,
      ["HOME"],
    ],
    [["login", "--status"], r.slot.home, ["HOME"]],
    [
      ["acp", "--disable-telemetry", "--process-per-session"],
      r.slot.workspace,
      ["HOME"],
    ],
  ]);
  expect(
    new Set(
      trace.filter(({ argv }) => argv?.[0] === "acp").map(({ pid }) => pid),
    ).size,
  ).toBe(2);
  expect(
    trace.filter(({ method }) => method).map(({ method }) => method),
  ).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
    "session/prompt",
    "session/cancel",
    "session/close",
    "initialize",
    "session/resume",
    "session/set_config_option",
    "session/set_config_option",
    "session/prompt",
    "session/close",
  ]);
  expect(
    trace
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params?.prompt),
  ).toEqual(
    ["  first 🧪\n", "hold", "resumed"].map((text) => [{ type: "text", text }]),
  );
});

test("binds one verified view, validates before effects and never falls back from resume", async () => {
  const r = await local();
  const defaultWorker = wire();
  await expect(defaultWorker.rawOpen(r.spec)).rejects.toMatchObject({
    code: "unknown_harness",
  });
  const link = wire(r.factory);
  const before = r.trace();
  const foreign = { profileKey: "other-generation", sessionId: NATIVE_ID };
  for (const invalid of [
    { ...r.spec, profileKey: foreign.profileKey },
    { ...r.spec, effort: " " },
    { ...r.spec, model: [] },
    { ...r.spec, resume: null },
    {
      ...r.spec,
      resume: { ...foreign, profileKey: r.spec.profileKey, home: r.other.home },
    },
    {
      ...r.spec,
      resume: { ...foreign, profileKey: r.spec.profileKey, sessionId: "\0" },
    },
    { ...r.spec, resume: foreign },
    {
      ...r.spec,
      cli: r.other.cli,
      home: r.other.home,
      cwd: r.other.workspace,
      env: { HOME: r.other.home },
      deadlines: { setupMs: 1 },
    },
  ]) {
    await expect(link.rawOpen(invalid)).rejects.toThrow(
      "Invalid Antigravity engine open.",
    );
  }
  await expect(
    openAntigravityAdapter(link.server, { ...r.spec, resume: foreign }),
  ).rejects.toThrow("Invalid Antigravity engine open.");
  await expect(
    link.rawOpen(r.spec, {
      baseUrl: "http://127.0.0.1:1234",
      leaseToken: "fixture.only.value",
    }),
  ).rejects.toThrow("Invalid Antigravity engine open.");
  expect(r.trace()).toEqual(before);
  expect(() => readFileSync(join(r.other.home, "trace"))).toThrow();
  expect(link.worker.engines()).toBe(0);

  await expect(
    openAntigravityAdapter(link.server, { ...r.spec, model: "not-offered" }),
  ).rejects.toThrow(OPEN_FAILED);
  expect(await r.view.status()).toBe("connected");
  const n = r.trace().length;
  await expect(
    openAntigravityAdapter(link.server, {
      ...r.spec,
      resume: { profileKey: r.spec.profileKey, sessionId: "absent" },
    }),
  ).rejects.toThrow(OPEN_FAILED);
  expect(
    r
      .trace()
      .slice(n)
      .flatMap(({ method }) => method ?? []),
  ).toEqual(["initialize", "session/resume"]);
  expect(link.worker.engines()).toBe(0);
  const m = r.trace().length;
  r.setEmail("replacement@example.test");
  await expect(openAntigravityAdapter(link.server, r.spec)).rejects.toThrow(
    OPEN_FAILED,
  );
  expect(r.trace().slice(m)).toMatchObject([{ argv: ["login", "--status"] }]);
  await expect(r.view.status()).rejects.toThrow("retired");
});

test("refuses unsupported commands and settings without dispatch; Stop stays with its prompt", async () => {
  const r = await local();
  const stopped = vi.fn();
  const link = wire(
    createAntigravityHostedFactory({
      profileKey: r.view.profileKey,
      async open(options) {
        const native = await r.view.open(options);
        return {
          ...native,
          prompt(text, onEvent) {
            const turn = native.prompt(text, onEvent);
            return {
              result: turn.result,
              stop() {
                stopped();
                turn.stop();
              },
            };
          },
        };
      },
    }),
  );
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { session, log } = runtimeOn(adapter);
  const before = r.trace();
  await expect(
    session.setModel({ provider: "antigravity", id: "other" }),
  ).rejects.toThrow("fixed");
  await expect(session.setReasoning("other")).rejects.toThrow("fixed");
  for (const options of [
    { steerOnly: true },
    { steer: true },
    { continuation: true },
    { turnContext: "structured" },
    { skillCommand: "foo" },
    {
      attachments: [
        {
          id: "file",
          name: "file.png",
          data: "RA==",
          mimeType: "image/png",
          size: 1,
        },
      ],
    },
  ])
    await expect(
      adapter.prompt("must stay local", options),
    ).resolves.toMatchObject({ stopReason: "error" });
  for (const [command, args] of [
    ["other", {}],
    ["prompt", { text: "ignored", x: true }],
    ["stop", { promptId: -1 }],
    ["close", { discard: true }],
  ] as const) {
    await expect(link.command(5, command, args)).resolves.toEqual({
      seq: 0,
      error: { message: "Invalid Antigravity engine command." },
    });
  }
  expect(r.trace()).toEqual(before);
  expect(log()).toEqual([]);
  const partial = nextDelta(adapter);
  const pending = adapter.prompt("hold");
  expect(await partial).toBe("partial");
  await expect(adapter.prompt("overlap")).resolves.toMatchObject({
    stopReason: "error",
  });
  await expect(
    link.command(9, "prompt", { text: "direct overlap" }),
  ).resolves.toMatchObject({
    error: { message: "Antigravity engine cannot start this turn." },
  });
  await expect(
    link.command(10, "stop", { promptId: 2 }),
  ).resolves.toMatchObject({ result: null });
  expect(stopped).not.toHaveBeenCalled();
  await Promise.all([adapter.abort(), adapter.abort()]);
  await expect(pending).resolves.toEqual({ stopReason: "aborted" });
  expect(stopped).toHaveBeenCalledTimes(1);
  const next = nextDelta(adapter);
  const later = adapter.prompt("hold");
  void later.catch(() => undefined);
  await next;
  await expect(
    link.command(11, "stop", { promptId: 1 }),
  ).resolves.toMatchObject({ result: null });
  expect(stopped).toHaveBeenCalledTimes(1);
  const duplicates = await Promise.all([
    link.command(12, "stop", { promptId: 3 }),
    link.command(13, "stop", { promptId: 3 }),
  ]);
  expect(duplicates).toEqual([
    { seq: 2, result: null },
    { seq: 2, result: null },
  ]);
  await expect(later).resolves.toEqual({ stopReason: "aborted" });
  expect(stopped).toHaveBeenCalledTimes(2);
  await expect(adapter.prompt("ordinary after Stop")).resolves.toEqual({
    stopReason: "end",
  });
});

test("denial and incomplete replies never become successful answers; native cancellation is not Stop", async () => {
  const r = await local();
  const link = wire(r.factory);
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, messages } = runtimeOn(adapter);
  const observed: AdapterEvent[] = [];
  adapter.subscribe((event) => observed.push(event));
  const denial = runtime.prompt(APP_ID, "deny");
  await expect(denial).rejects.toThrow("Antigravity returned no reply text.");
  expect(denial.outcome).toMatchObject({ stopReason: "error" });
  expect(messages().map(({ role }) => role)).toEqual(["user"]);
  expect(observed.map(({ type }) => type)).toEqual([
    "providerActivity",
    "runCompleted",
  ]);
  expect(r.trace().find(({ permission }) => permission)?.permission).toEqual({
    outcome: { outcome: "selected", optionId: "reject" },
  });
  for (const [text, stopReason] of [
    ["refusal", "error"],
    ["max_turn_requests", "error"],
    ["max_tokens", "maxTokens"],
    ["cancelled", "aborted"],
  ] as const) {
    const receipt = runtime.prompt(APP_ID, text);
    if (stopReason === "aborted") await receipt;
    else
      await expect(receipt).rejects.toThrow(
        "Antigravity did not complete the reply.",
      );
    expect(receipt.outcome?.stopReason).toBe(
      stopReason === "aborted" ? "aborted" : "error",
    );
    expect(receipt.outcome?.abortRequested).toBe(false);
    expect(messages().at(-1)).toMatchObject({
      role: "assistant",
      stopReason,
      content: [{ type: "text", text: "partial" }],
    });
  }
  await runtime.prompt(APP_ID, "ordinary after failures");
  expect(
    messages()
      .map(({ role }) => role)
      .every((role) => role === "user" || role === "assistant"),
  ).toBe(true);
});

test.each([
  ["failure", "partial"],
  ["flood", "accepted prefix"],
])(
  "keeps accepted text on %s and cleans up without a successful truncation",
  async (prompt, text) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const { runtime, messages } = runtimeOn(adapter);
    await expect(runtime.prompt(APP_ID, prompt)).rejects.toThrow(
      "Antigravity turn failed.",
    );
    expect(messages().at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [{ type: "text", text }],
    });
    await adapter.dispose();
    expect(link.worker.engines()).toBe(0);
    expect(await r.view.status()).toBe("connected");
  },
);

test("Stop with no native reply times out, preserves partial text as aborted and awaits release", async () => {
  const r = await local();
  const link = wire(r.factory);
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, session, messages } = runtimeOn(adapter);
  const delta = nextDelta(adapter);
  const receipt = runtime.prompt(APP_ID, "timeout");
  void receipt.catch(() => undefined);
  expect(await delta).toBe("partial");
  await session.abort();
  await expect(r.view.status()).rejects.toThrow("busy");
  await receipt;
  expect(receipt.outcome).toMatchObject({
    stopReason: "aborted",
    abortRequested: true,
  });
  expect(messages().at(-1)).toMatchObject({
    stopReason: "aborted",
    content: [{ type: "text", text: "partial" }],
  });
  await adapter.dispose();
  expect(link.worker.engines()).toBe(0);
  expect(await r.view.status()).toBe("connected");
});

test("rejects malformed or mismatched open metadata without exposing or leaking the opened engine", async () => {
  const r = await local();
  for (const patch of [
    { profileKey: "wrong" },
    { model: "wrong" },
    { effort: "wrong" },
    { sessionId: "" },
    { privatePath: "synthetic-private-diagnostic" },
    { snapshot: {} },
  ]) {
    const link = wire(r.factory, {
      onRequest: (method) =>
        method === ENGINE_METHODS.open
          ? async (payload, signal, real) => {
              const answer = decodeEngineOpened(await real(payload, signal));
              return encodeEngineOpened(
                "snapshot" in patch
                  ? { ...answer, snapshot: patch.snapshot }
                  : {
                      ...answer,
                      info: { ...(answer.info as object), ...patch },
                    },
              );
            }
          : undefined,
    });
    await expect(openAntigravityAdapter(link.server, r.spec)).rejects.toThrow(
      OPEN_FAILED,
    );
    expect(link.worker.engines()).toBe(0);
    expect(await r.view.status()).toBe("connected");
  }
});

test.each([
  "wrong-command",
  "malformed-item",
  "malformed-terminal",
  "wrong-terminal-command",
])("fails closed on %s after partial output", async (fault) => {
  const r = await local();
  const link = wire(r.factory, {
    async deliver(events, apply) {
      return apply({
        ...events,
        items: events.items.map((item) =>
          item.seq !== 2
            ? item
            : fault === "wrong-command"
              ? { ...item, promptId: 444 }
              : fault === "malformed-item"
                ? { ...item, debug: "synthetic-private-diagnostic" }
                : item,
        ),
      });
    },
    onRequest: (method) =>
      method === ENGINE_METHODS.command
        ? async (payload, signal, real) => {
            const answer = await real(payload, signal);
            if (
              decodeEngineCommand(payload).command !== "prompt" ||
              !fault.includes("terminal")
            )
              return answer;
            return encodeEngineCommandAnswer({
              seq: decodeEngineCommandAnswer(answer).seq,
              result:
                fault === "malformed-terminal"
                  ? {
                      promptId: 1,
                      stopReason: "end_turn",
                      usage: { inputTokens: -1 },
                      debug: "synthetic-private-diagnostic",
                    }
                  : { promptId: 10, stopReason: "end_turn" },
            });
          }
        : undefined,
  });
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, messages } = runtimeOn(adapter);
  const completed = vi.fn();
  adapter.subscribe((event) => {
    if (event.type === "runCompleted") completed(event);
  });
  const receipt = runtime.prompt(APP_ID, "ordinary");
  await expect(receipt).rejects.toThrow("Invalid Antigravity engine data.");
  expect(receipt.outcome).toMatchObject({ stopReason: "error" });
  expect(messages().at(-1)).toMatchObject({
    content: [
      { type: "text", text: fault.includes("terminal") ? "🪶 β!" : "🪶 " },
    ],
    stopReason: "error",
  });
  expect(completed).toHaveBeenCalledTimes(1);
  await adapter.dispose();
  expect(link.worker.engines()).toBe(0);
});

test.each([true, false])(
  "explicit release keeps account busy until cleanup receipt (quiet=%s)",
  async (quiet) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    let began = false;
    const r = await local((slot) => ({
      ...slot,
      launch(command) {
        began = true;
        return slot.launch(command);
      },
      async confirmQuiet(limits) {
        const confirmed = await slot.confirmQuiet(limits);
        if (!began) return confirmed;
        entered.resolve();
        await release.promise;
        return quiet && confirmed;
      },
    }));
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const dispose = adapter.dispose();
    expect(adapter.dispose()).toBe(dispose);
    void Promise.resolve(dispose).catch(() => undefined);
    try {
      await entered.promise;
      expect(link.worker.engines()).toBe(1);
      await expect(r.view.status()).rejects.toThrow("busy");
      await expect(openAntigravityAdapter(link.server, r.spec)).rejects.toThrow(
        OPEN_FAILED,
      );
    } finally {
      began = false;
      release.resolve();
    }
    if (quiet) {
      await dispose;
      expect(await r.view.status()).toBe("connected");
    } else {
      await expect(dispose).rejects.toThrow(NO_QUIET);
      await expect(r.view.status()).rejects.toThrow("retired");
    }
    expect(link.worker.engines()).toBe(0);
    expect(
      r.trace().filter(({ method }) => method === "session/close"),
    ).toHaveLength(1);
  },
);

test.each([
  "runtime release",
  "explicit adapter disposal",
  "Stop racing teardown",
  "settled Stop",
])(
  "F001: active teardown preserves partial text before run.aborted with %s",
  async (order) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const { runtime, log } = runtimeOn(adapter);
    const delta = nextDelta(adapter);
    const receipt = runtime.prompt(APP_ID, "hold");
    void receipt.catch(() => undefined);
    const ended = vi.fn(() => log().map((entry) => entry.type));
    receipt.observe((event) => {
      if (event.type === "run-ended") ended();
    });
    expect(await delta).toBe("partial");
    const stopping = order.includes("Stop") ? runtime.abort(APP_ID) : undefined;
    if (order === "settled Stop") await receipt;
    runtime.closeForTeardown(APP_ID);
    runtime.closeForTeardown(APP_ID);
    if (order === "explicit adapter disposal") await adapter.dispose();
    await stopping;
    await runtime.releaseHarness(APP_ID);
    await receipt;
    expect(log()).toMatchObject([
      { type: "run.started", runId: receipt.runId },
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "hold" }],
      },
      {
        type: "message",
        role: "assistant",
        model: SELECT.model,
        stopReason: "aborted",
        content: [{ type: "text", text: "partial" }],
      },
      { type: "run.aborted", runId: receipt.runId },
    ]);
    expect(receipt.outcome).toMatchObject({
      stopReason: "aborted",
      abortRequested: true,
    });
    expect(ended.mock.results.map(({ value }) => value)).toEqual([
      ["run.started", "message", "message", "run.aborted"],
    ]);
    expect(
      r
        .trace()
        .filter(
          ({ method }) =>
            method === "session/prompt" || method === "session/cancel",
        )
        .map(({ method }) => method),
    ).toEqual(["session/prompt", "session/cancel"]);
    expect(link.worker.engines()).toBe(0);
    expect(await r.view.status()).toBe("connected");
  },
);

test("synchronous disposal from a live delta hands off text before native cleanup finishes", async () => {
  const quiet = deferred<void>();
  const allowQuiet = deferred<void>();
  let holdQuiet = false;
  const r = await local((slot) => ({
    ...slot,
    async confirmQuiet(limits) {
      const confirmed = await slot.confirmQuiet(limits);
      if (holdQuiet) {
        quiet.resolve();
        await allowQuiet.promise;
      }
      return confirmed;
    },
  }));
  const link = wire(r.factory);
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, log } = runtimeOn(adapter);
  const events: RuntimeEvent[] = [];
  let released: Promise<void> | undefined;
  runtime.openSessionStream(APP_ID, (event) => {
    events.push(event);
    if (event.type === "messageDelta") {
      released = runtime.disposeSession(APP_ID);
      void released.catch(() => undefined);
    }
  });
  holdQuiet = true;
  try {
    const receipt = runtime.prompt(APP_ID, "hold");
    await receipt;
    expect(receipt.outcome).toMatchObject({
      stopReason: "aborted",
      abortRequested: true,
    });
    expect(log()).toMatchObject([
      { type: "run.started" },
      { type: "message", role: "user" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "partial" }],
        stopReason: "aborted",
      },
      { type: "run.aborted" },
    ]);
    expect(
      events.filter(({ type }) => type === "messageCompleted"),
    ).toHaveLength(1);
    await quiet.promise;
    expect(released).toBeDefined();
    expect(link.worker.engines()).toBe(1);
    await expect(r.view.status()).rejects.toThrow("busy");
    await expect(adapter.prompt("must not run")).resolves.toMatchObject({
      stopReason: "error",
    });
  } finally {
    holdQuiet = false;
    allowQuiet.resolve();
  }
  await released;
  expect(link.worker.engines()).toBe(0);
  expect(await r.view.status()).toBe("connected");
});

test("teardown of an empty pending prompt creates no assistant message", async () => {
  const dispatched = deferred<void>();
  const r = await local();
  const link = wire(r.factory, {
    onRequest: (method) =>
      method === ENGINE_METHODS.command
        ? (payload, signal, real) => {
            const answer = real(payload, signal);
            if (decodeEngineCommand(payload).command === "prompt")
              dispatched.resolve();
            return answer;
          }
        : undefined,
  });
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, log } = runtimeOn(adapter);
  const receipt = runtime.prompt(APP_ID, "silent");
  void receipt.catch(() => undefined);
  await dispatched.promise;
  await runtime.disposeSession(APP_ID);
  await receipt;
  expect(log().map((entry) => entry.type)).toEqual([
    "run.started",
    "message",
    "run.aborted",
  ]);
  expect(receipt.outcome).toMatchObject({
    stopReason: "aborted",
    abortRequested: true,
  });
  expect(
    r
      .trace()
      .filter(
        ({ method }) =>
          method === "session/prompt" || method === "session/cancel",
      )
      .map(({ method }) => method),
  ).toEqual(["session/prompt", "session/cancel"]);
});

test("an undelivered terminal answer cannot replace the aborted handoff", async () => {
  const terminalReady = deferred<void>();
  const allowAnswer = deferred<void>();
  const allText = deferred<void>();
  const r = await local();
  const link = wire(r.factory, {
    onRequest: (method) =>
      method === ENGINE_METHODS.command
        ? async (payload, signal, real) => {
            const answer = await real(payload, signal);
            if (decodeEngineCommand(payload).command === "prompt") {
              terminalReady.resolve();
              await allowAnswer.promise;
            }
            return answer;
          }
        : undefined,
  });
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, log } = runtimeOn(adapter);
  adapter.subscribe((event) => {
    if (event.type === "messageDelta" && event.delta.text === "β!")
      allText.resolve();
  });
  const receipt = runtime.prompt(APP_ID, "ordinary");
  void receipt.catch(() => undefined);
  try {
    await Promise.all([terminalReady.promise, allText.promise]);
    runtime.closeForTeardown(APP_ID);
    await receipt;
    expect(receipt.outcome).toMatchObject({
      stopReason: "aborted",
      abortRequested: true,
    });
  } finally {
    allowAnswer.resolve();
  }
  await runtime.releaseHarness(APP_ID);
  expect(log()).toMatchObject([
    { type: "run.started" },
    { type: "message", role: "user" },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "🪶 β!" }],
      stopReason: "aborted",
    },
    { type: "run.aborted" },
  ]);
  expect(log()[2]).not.toHaveProperty("usage");
  expect(link.worker.engines()).toBe(0);
});

test.each([
  ["ordinary", "end", "running", true],
  ["ordinary", "end", "running", false],
  ["max_tokens", "error", "running", true],
  ["cancelled", "aborted", "running", true],
  ["deny", "error", "running", true],
  ["ordinary", "end", "started", true],
] as const)(
  "F002: prior %s (%s) cannot answer a prompt closed at %s (nested=%s)",
  async (text, stopReason, edge, nested) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const { runtime, session, log } = runtimeOn(adapter);
    let starts = 0;
    let running = 0;
    let second: PromptDeliveryReceipt | undefined;
    const send = () => {
      second = runtime.prompt(APP_ID, "never sent");
    };
    session.subscribeRuns((event) => {
      if (event.type === "started" && ++starts === 2 && edge === "started")
        runtime.closeForTeardown(APP_ID);
    });
    runtime.openSessionStream(APP_ID, (event) => {
      if (event.type !== "runStateChanged") return;
      if (event.runState === "running") {
        if (++running === 2 && edge === "running")
          runtime.closeForTeardown(APP_ID);
      } else if (running === 1 && nested && !second) send();
    });
    const first = runtime.prompt(APP_ID, text);
    if (stopReason === "error")
      await expect(first).rejects.toThrow(
        text === "deny"
          ? "Antigravity returned no reply text."
          : "Antigravity did not complete the reply.",
      );
    else await first;
    if (!nested) send();
    await second;
    await runtime.releaseHarness(APP_ID);
    expect(await r.view.status()).toBe("connected");
    expect(
      r.trace().filter((row) => row.method === "session/prompt"),
    ).toMatchObject([{ params: { prompt: [{ type: "text", text }] } }]);
    expect(first.runId).toBeTruthy();
    expect(second?.runId).toBeTruthy();
    expect(second?.runId).not.toBe(first.runId);
    const messages = log().flatMap((row) =>
      row.type === "message"
        ? [
            {
              role: row.role,
              content: row.content,
              usage: row.role === "assistant" ? row.usage : undefined,
            },
          ]
        : [],
    );
    const user = (input: string) => ({
      role: "user",
      content: [{ type: "text", text: input }],
      usage: undefined,
    });
    const reply =
      text === "deny"
        ? []
        : [
            {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: text === "ordinary" ? "🪶 β!" : "partial",
                },
              ],
              usage:
                text === "ordinary"
                  ? {
                      inputTokens: 7,
                      outputTokens: 2,
                      cacheReadTokens: 0,
                      cacheCreationTokens: 1,
                    }
                  : undefined,
            },
          ];
    expect({ first: first.outcome, second: second?.outcome, messages }).toEqual(
      {
        first: { runId: first.runId, stopReason, abortRequested: false },
        second: {
          runId: second?.runId,
          stopReason: "aborted",
          abortRequested: true,
        },
        messages: [user(text), ...reply, user("never sent")],
      },
    );
    expect(second).toMatchObject({ provider: "not-called", exposure: "none" });
    expect(
      log().map((row) =>
        row.type === "message"
          ? row.role
          : [row.type, "runId" in row ? row.runId : undefined],
      ),
    ).toEqual([
      ["run.started", first.runId],
      "user",
      ...(text === "deny" ? [] : ["assistant"]),
      [stopReason === "aborted" ? "run.aborted" : "run.ended", first.runId],
      ["run.started", second?.runId],
      "user",
      ["run.aborted", second?.runId],
    ]);
  },
);

test.each([
  ["local started", "release"],
  ["global started", "dispose"],
  ["visible user", "dispose"],
  ["global user", "release"],
  ["human prompt hook", "dispose"],
  ["receipt append", "release"],
  ["running", "release"],
] as const)(
  "F003: %s can close during admission before %s",
  async (edge, mode) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const { runtime, session, log } = runtimeOn(adapter);
    const close = vi.fn(() => {
      if (mode === "release") runtime.closeForTeardown(APP_ID);
      return mode === "dispose" ? runtime.disposeSession(APP_ID) : undefined;
    });
    let disposing: Promise<void> | undefined;
    let admitted: ReturnType<typeof log> | undefined;
    const stop = () => {
      admitted = log().slice();
      disposing = close();
    };
    const userNotice = vi.fn();
    cleanup.push(
      subscribeSessionUserEntry((id) => {
        if (id === APP_ID) userNotice();
      }),
    );
    const idle = vi.fn();
    setSessionIdleHook(idle);
    cleanup.push(() => setSessionIdleHook(undefined));
    if (edge === "local started")
      session.subscribeRuns((event) => {
        if (event.type === "started") stop();
      });
    if (edge === "global started")
      cleanup.push(
        subscribeSessionRunStarted((id) => {
          if (id === APP_ID) stop();
        }),
      );
    if (edge === "global user")
      cleanup.push(
        subscribeSessionUserEntry((id) => {
          if (id === APP_ID) stop();
        }),
      );
    if (edge === "human prompt hook") {
      setHumanPromptHook(stop);
      cleanup.push(() => setHumanPromptHook(undefined));
    }
    runtime.openSessionStream(APP_ID, (event) => {
      if (
        (edge === "visible user" &&
          event.type === "entryAppended" &&
          event.entry.role === "user") ||
        (edge === "running" &&
          event.type === "runStateChanged" &&
          event.runState === "running")
      )
        stop();
    });
    const states: string[] = [];
    runtime.openSessionStream(APP_ID, (event) => {
      if (event.type === "runStateChanged") states.push(event.runState);
    });
    const events: string[] = [];
    const receipt = new PromptDeliveryReceipt((opened) => {
      if (edge === "receipt append")
        opened.observe((event) => {
          if (event.type === "appended") stop();
        });
      opened.observe((event) => events.push(event.type));
      return runtime.deliverPrompt(APP_ID, "never sent", {}, opened);
    });
    await receipt;
    const running = session.isRunning;
    await disposing;
    await runtime.releaseHarness(APP_ID);
    expect(await r.view.status()).toBe("connected");
    expect(r.trace().filter((row) => row.method === "session/prompt")).toEqual(
      [],
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(userNotice).toHaveBeenCalledTimes(1);
    expect(admitted).toMatchObject([
      { type: "run.started", runId: receipt.runId },
      { type: "message", role: "user", id: receipt.append?.entryId },
    ]);
    expect(idle).not.toHaveBeenCalled();
    expect({
      running,
      outcome: receipt.outcome,
      order: log().map((row) => (row.type === "message" ? row.role : row.type)),
    }).toEqual({
      running: false,
      outcome: {
        runId: receipt.runId,
        stopReason: "aborted",
        abortRequested: true,
      },
      order: ["run.started", "user", "run.aborted"],
    });
    expect(receipt).toMatchObject({ provider: "not-called", exposure: "none" });
    expect(receipt.runId).toBeTruthy();
    expect(log()).toMatchObject([
      { type: "run.started", runId: receipt.runId },
      {
        type: "message",
        role: "user",
        id: receipt.append?.entryId,
        content: [{ type: "text", text: "never sent" }],
      },
      { type: "run.aborted", runId: receipt.runId },
    ]);
    expect(events).toEqual(["appended", "run-ended", "settled"]);
    expect(states).toEqual(edge === "running" ? ["idle"] : []);
  },
);

test("F003: an append hook failure does not consume another prompt's admission", async () => {
  const r = await local();
  const link = wire(r.factory);
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, session, log } = runtimeOn(adapter);
  let duplicate: PromptDeliveryReceipt | undefined;
  let nested: PromptDeliveryReceipt | undefined;
  let nestedResult: Promise<unknown> | undefined;
  const off = session.subscribeRuns((event) => {
    if (event.type !== "started") return;
    off();
    duplicate = runtime.prompt(APP_ID, "duplicate", { clientRequestId: "one" });
    nested = runtime.prompt(APP_ID, "nested", { clientRequestId: "two" });
    nestedResult = nested.catch((error: unknown) => error);
  });
  cleanup.push(() => setHumanPromptHook(undefined));
  setHumanPromptHook(() => {
    throw new Error("fixture human prompt hook failed");
  });
  const failed = runtime.prompt(APP_ID, "recorded", { clientRequestId: "one" });
  await expect(failed).rejects.toThrow("fixture human prompt hook failed");
  expect(failed).toMatchObject({
    provider: "not-called",
    exposure: "none",
    outcome: {
      runId: failed.runId,
      stopReason: "error",
      abortRequested: false,
    },
    append: { runId: failed.runId },
  });
  await duplicate;
  expect(duplicate).toMatchObject({ duplicate: true, provider: "not-called" });
  expect(await nestedResult).toBeInstanceOf(SessionBusyError);
  expect(nested).toMatchObject({
    refusedBeforeAppend: true,
    provider: "not-called",
  });
  expect(session.isRunning).toBe(false);
  setHumanPromptHook(undefined);
  const next = runtime.prompt(APP_ID, "ordinary", { clientRequestId: "two" });
  await next;
  await runtime.releaseHarness(APP_ID);
  expect(next).toMatchObject({
    provider: "called",
    exposure: "accepted",
    outcome: { stopReason: "end" },
  });
  expect(next.runId).not.toBe(failed.runId);
  expect(
    r.trace().filter((row) => row.method === "session/prompt"),
  ).toMatchObject([
    { params: { prompt: [{ type: "text", text: "ordinary" }] } },
  ]);
  expect(log()).toMatchObject([
    { type: "run.started", runId: failed.runId },
    {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "recorded" }],
    },
    { type: "run.ended", runId: failed.runId },
    { type: "run.started", runId: next.runId },
    {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "ordinary" }],
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "🪶 β!" }],
      usage: { outputTokens: 2 },
    },
    { type: "run.ended", runId: next.runId },
  ]);
});

test.each([
  ["runtime completion", "ordinary", "end", "end"],
  ["adapter completion", "ordinary", "end", "end"],
  ["runtime completion", "max_tokens", "error", "maxTokens"],
  ["runtime status", "cancelled", "aborted", "aborted"],
] as const)(
  "teardown from %s preserves the sealed %s outcome",
  async (where, text, outcome, assistantStop) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const closed = vi.fn();
    const close = () => {
      closed();
      runtime.closeForTeardown(APP_ID);
    };
    if (where === "adapter completion") {
      // Subscribe before the runtime, so the hook must return the sealed row.
      adapter.subscribe((event) => {
        if (event.type === "messageCompleted") close();
      });
    }
    const { runtime, log } = runtimeOn(adapter);
    runtime.openSessionStream(APP_ID, (event) => {
      if (
        (where === "runtime completion" && event.type === "messageCompleted") ||
        (where === "runtime status" && event.type === "runStatus")
      )
        close();
    });
    const receipt = runtime.prompt(APP_ID, text);
    if (outcome === "error")
      await expect(receipt).rejects.toThrow(
        "Antigravity did not complete the reply.",
      );
    else await receipt;
    expect(closed).toHaveBeenCalledTimes(1);
    expect(receipt.outcome).toMatchObject({
      stopReason: outcome,
      abortRequested: false,
    });
    await runtime.releaseHarness(APP_ID);
    expect(log()).toMatchObject([
      { type: "run.started" },
      { type: "message", role: "user" },
      {
        type: "message",
        role: "assistant",
        stopReason: assistantStop,
        content: [
          { type: "text", text: text === "ordinary" ? "🪶 β!" : "partial" },
        ],
      },
      { type: outcome === "aborted" ? "run.aborted" : "run.ended" },
    ]);
    expect(link.worker.engines()).toBe(0);
  },
);

test("disposing a pending adapter closes its turn once before removing the engine", async () => {
  const r = await local();
  const link = wire(r.factory);
  const { adapter } = await openAntigravityAdapter(link.server, r.spec);
  const { runtime, messages } = runtimeOn(adapter);
  const ignored = vi.fn();
  const unsubscribe = adapter.subscribe(ignored);
  const delta = nextDelta(adapter);
  const receipt = runtime.prompt(APP_ID, "hold");
  void receipt.catch(() => undefined);
  expect(await delta).toBe("partial");
  unsubscribe();
  ignored.mockClear();
  await adapter.dispose();
  await expect(receipt).rejects.toThrow("Antigravity engine was closed.");
  expect(ignored).not.toHaveBeenCalled();
  expect(receipt.outcome).toMatchObject({
    stopReason: "error",
    abortRequested: false,
  });
  expect(messages().at(-1)).toMatchObject({
    stopReason: "error",
    content: [{ type: "text", text: "partial" }],
  });
  expect(link.worker.engines()).toBe(0);
  expect(
    r.trace().filter(({ method }) => method === "session/cancel"),
  ).toHaveLength(1);
  expect(await r.view.status()).toBe("connected");
});

test("an interrupted startup still disposes its late native session before quiescence", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  let hold = false;
  const r = await local((slot) => ({
    ...slot,
    async exec(command) {
      if (hold) {
        entered.resolve();
        await release.promise;
      }
      return slot.exec(command);
    },
  }));
  hold = true;
  const link = wire(r.factory);
  const opening = openAntigravityAdapter(link.server, r.spec);
  void opening.catch(() => undefined);
  try {
    await entered.promise;
    expect(link.worker.engines()).toBe(1);
    link.server.end("synthetic loss while opening");
    await expect(opening).rejects.toThrow(OPEN_FAILED);
    await expect(r.view.status()).rejects.toThrow("busy");
  } finally {
    hold = false;
    release.resolve();
  }
  await link.worker.quiescent;
  expect(link.worker.engines()).toBe(0);
  expect(
    r.trace().filter(({ method }) => method === "session/close"),
  ).toHaveLength(1);
  expect(await r.view.status()).toBe("connected");
});

test.each(["idle", "running", "stopped"])(
  "connection loss while %s retires without replay or quiet receipt",
  async (state) => {
    const r = await local();
    const link = wire(r.factory);
    const { adapter } = await openAntigravityAdapter(link.server, r.spec);
    const { runtime, session, messages } = runtimeOn(adapter);
    const completed = vi.fn();
    adapter.subscribe((event) => {
      if (event.type === "runCompleted") completed(event);
    });
    const delta = nextDelta(adapter);
    const receipt =
      state === "idle" ? undefined : runtime.prompt(APP_ID, "hold");
    void receipt?.catch(() => undefined);
    if (receipt) expect(await delta).toBe("partial");
    if (state === "stopped") {
      // Mark requested Stop, but end the connection before its answer arrives.
      void session.abort();
    }
    link.server.end("synthetic connection loss");
    if (state === "running")
      await expect(receipt).rejects.toThrow(
        "Antigravity Worker connection was lost.",
      );
    else await receipt;
    if (state === "stopped")
      expect(receipt?.outcome).toMatchObject({
        stopReason: "aborted",
        abortRequested: true,
      });
    await expect(adapter.prompt("never replay")).resolves.toMatchObject({
      stopReason: "error",
    });
    await expect(adapter.dispose()).rejects.toThrow(NO_QUIET);
    await link.worker.quiescent;
    expect(link.worker.engines()).toBe(0);
    expect(completed).toHaveBeenCalledTimes(receipt ? 1 : 0);
    if (receipt)
      expect(messages().at(-1)).toMatchObject({
        role: "assistant",
        stopReason: state === "stopped" ? "aborted" : "error",
        content: [{ type: "text", text: "partial" }],
      });
    else expect(messages()).toEqual([]);
    expect(
      r.trace().filter(({ method }) => method === "session/prompt"),
    ).toHaveLength(receipt ? 1 : 0);
    expect(await r.view.status()).toBe("connected");
  },
);
