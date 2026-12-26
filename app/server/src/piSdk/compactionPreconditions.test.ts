import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { PiEngineHandle } from "./piEngine.ts";

/**
 * The contract `compactionPreconditions.ts` rests on, pinned against the
 * installed pi package: real pi through piStore's production opener and the
 * in-process Worker, so every compaction also crosses the remote handle. An
 * upgrade that moves a refusal past `session_before_compact`, or auth or the
 * provider call before it, fails here.
 */
const tmp = mkdtempSync(join(tmpdir(), "pi-compaction-preconditions-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
const profiles = await import("../credentialProfiles.ts");
const { piStore } = await import("./piStore.ts");
const { nativePiSessionForTests } = await import("./piEngine.ts");
const { hostedPiEngine, createPiHostedEngineFactory } =
  await import("./piEngineHosted.ts");
const { serverPiModelPort } = await import("./piModelPort.ts");
const { compatProviderFeed } = await import("./compatProviderFeed.ts");
const { piModelForAccount } = await import("../harnesses/models.ts");
const { createSession } = await import("../harnesses/create.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { promptRuntimeSessionWithRuntime } =
  await import("../session/runtimePrompt.ts");
const { HostCommandRefusalError } =
  await import("../sessionKit/hostCommandTurn.ts");
const inProcess = await import("../workers/inProcessWorker.ts");
await import("../hub.ts");

const piHostedEngineFactory = createPiHostedEngineFactory({
  models: serverPiModelPort,
  compat: compatProviderFeed,
});
/** The Worker-side local handle of every engine piStore opened. */
const locals: PiEngineHandle[] = [];
inProcess.registerInProcessEngineFactory("pi", async (spec, host) => {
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

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Synthetic fixture values; none is a real credential. */
async function freshSession(name: string) {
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
  const live = await createSession({
    harness: "pi",
    agentType: "assistant",
    credentialProfileId: p.id,
    model: await piModelForAccount(p.id, "openai-codex", "gpt-5.5"),
    thinkingLevel: "off",
    title: name,
  });
  created.push(live.id);
  const pi = live as import("./PiLiveSession.ts").PiLiveSession;
  assert.notEqual(
    pi.engine,
    locals.at(-1),
    "production holds the remote handle",
  );
  return { pi, native: nativePiSessionForTests(pi.engine) };
}

/**
 * Record, on the real session, when pi emits `session_before_compact` and
 * when a summary reaches the provider. Turns answer through the agent's
 * stream function; the bounded summaries (`boundedCompaction.ts`) through
 * the session's model runtime, which also resolves their request auth. Each
 * summary answers with `answers.shift()`: a text, or `{ error }` as the
 * provider's failure.
 */
function instrument(
  native: AgentSession,
  answers: Array<string | { error: string }>,
) {
  const order: string[] = [];
  const internals = native as unknown as {
    _extensionRunner: {
      emit(event: { type: string }): Promise<unknown>;
      // This session's own registry: the profile's runtime is shared.
      modelRegistry: { streamSimple: AgentSession["agent"]["streamFunction"] };
    };
  };
  const runner = internals._extensionRunner;
  const emit = runner.emit.bind(runner);
  runner.emit = (event) => {
    if (event.type === "session_before_compact") order.push("hook");
    return emit(event);
  };
  native.setAutoRetryEnabled(false);
  native.agent.streamFunction = (model) =>
    scriptedStream(model, "Scripted answer");
  runner.modelRegistry.streamSimple = (model) => {
    order.push("provider");
    return scriptedStream(model, answers.shift() ?? "Scripted summary");
  };
  return order;
}

function scriptedStream(
  model: { api: string; provider: string; id: string },
  answer: string | { error: string },
) {
  {
    const failed = typeof answer !== "string";
    const message: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: "text", text: failed ? "" : answer }],
      stopReason: failed ? "error" : "stop",
      ...(failed ? { errorMessage: answer.error } : {}),
      timestamp: Date.now(),
      usage: ZERO_USAGE,
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push(
        failed
          ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: "stop", message },
      );
      stream.end();
    });
    return stream;
  }
}

/** Turns with history enough that pi has something to summarize. */
async function withHistory(
  pi: import("./PiLiveSession.ts").PiLiveSession,
  native: AgentSession,
  order: string[],
) {
  native.settingsManager.applyOverrides({
    compaction: { keepRecentTokens: 1 },
  });
  for (const text of ["First question", "Second question", "Third question"])
    await promptRuntimeSessionWithRuntime(sessionRuntime, pi, text);
  order.splice(0);
}

/** The hook, then only summary requests (one or more). */
function assertHookProvider(order: string[]) {
  assert.deepEqual(order.slice(0, 2), ["hook", "provider"]);
  assert.ok(
    order.slice(2).every((step) => step === "provider"),
    order.join(", "),
  );
}

test("pi refuses an empty session before session_before_compact: refused, with no auth or provider call", async () => {
  const { pi, native } = await freshSession("Empty");
  const order = instrument(native, []);
  // pi 1.6.0's exact text; an upgrade that rewords it fails here, loudly.
  assert.deepEqual(await pi.engine.compact(), {
    kind: "refused",
    reason: "Nothing to compact (session too small)",
  });
  assert.deepEqual(order, []);
  // The structured refusal crossed the Worker; the live session types it.
  await assert.rejects(
    () => pi.compactContext(),
    (err: unknown) =>
      err instanceof HostCommandRefusalError &&
      err.message === "Nothing to compact (session too small)",
  );
});

test("pi refuses without a model before session_before_compact", async () => {
  const { pi, native } = await freshSession("No model");
  const order = instrument(native, []);
  native.agent.state.model = undefined as never;
  const outcome = await pi.engine.compact();
  assert.equal(outcome.kind, "refused");
  assert.match((outcome as { reason: string }).reason, /^No model selected\./);
  assert.deepEqual(order, []);
});

test("pi compacts after session_before_compact, then the bounded summary; a repeat is refused before the hook", async () => {
  const { pi, native } = await freshSession("Compacts");
  const order = instrument(native, []);
  await withHistory(pi, native, order);
  const outcome = await pi.engine.compact();
  assert.equal(outcome.kind, "compacted");
  assertHookProvider(order);
  const entry = native.sessionManager
    .getEntries()
    .findLast((e) => e.type === "compaction");
  assert.equal(entry?.type === "compaction" && entry.fromHook, true);
  order.splice(0);
  assert.deepEqual(await pi.engine.compact(), {
    kind: "refused",
    reason: "Already compacted",
  });
  assert.deepEqual(order, []);
});

test("a summarization provider failure follows the hook and rejects as pi raised it, across the Worker", async () => {
  const { pi, native } = await freshSession("Provider fails");
  const answers: Array<string | { error: string }> = [];
  const order = instrument(native, answers);
  await withHistory(pi, native, order);
  answers.push({ error: "Usage limit reached" });
  await assert.rejects(
    () => pi.compactContext(),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof HostCommandRefusalError) &&
      /Usage limit reached/.test(err.message),
  );
  assertHookProvider(order);
});

test("request auth fails after the hook, so its refusal rejects as pi raised it and is not a local refusal", async () => {
  const { pi, native } = await freshSession("Auth fails");
  const order = instrument(native, []);
  await withHistory(pi, native, order);
  // The registry resolves a summary's auth as it streams it.
  const internals = native as unknown as {
    _extensionRunner: { modelRegistry: { streamSimple(): never } };
  };
  internals._extensionRunner.modelRegistry.streamSimple = () => {
    order.push("auth");
    throw new Error("No API key found for openai-codex.");
  };
  await assert.rejects(
    () => pi.compactContext(),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof HostCommandRefusalError) &&
      err.message === "No API key found for openai-codex.",
  );
  assert.deepEqual(order, ["hook", "auth"]);
});
