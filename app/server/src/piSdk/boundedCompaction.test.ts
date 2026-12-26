/**
 * Bounded compaction summaries (`boundedCompaction.ts`): the request each
 * summary makes, the file lists an entry carries, the failures it refuses to
 * save, the threshold pause, and the engine reporting a failure pi would
 * otherwise show as a silent cancellation. The real pi path, across the
 * Worker, is pinned in `compactionPreconditions.test.ts`.
 */
import assert from "node:assert/strict";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as bedrockStreamSimple } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { test } from "vitest";
import {
  boundedCompaction,
  compactionFileLists,
  createPiBoundedCompactionExtension,
  PI_THRESHOLD_COMPACTION_FAILURE_LIMIT,
  summaryTargetTokens,
  withoutFileLists,
  type BoundedCompactionInput,
  type PiBoundedCompactionState,
} from "./boundedCompaction.ts";
import { localPiEngine } from "./piEngine.ts";

const USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 120,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
};

const MODEL = {
  provider: "openai-codex",
  id: "gpt-test",
  api: "openai-codex-responses",
  reasoning: true,
  maxTokens: 128_000,
} as unknown as BoundedCompactionInput["model"];

type Answer =
  | string
  | { stopReason: "length" | "error"; errorMessage?: string }
  | { toolCall: true };

interface Request {
  model: unknown;
  prompt: string;
  systemPrompt: string | undefined;
  options: Record<string, unknown>;
}

/** A stream that answers each request with the next scripted answer. */
function scriptedStream(answers: Answer[]) {
  const requests: Request[] = [];
  const stream = ((model, context, options) => {
    const first = context.messages[0];
    const prompt =
      first && first.role === "user" && Array.isArray(first.content)
        ? first.content.map((b) => (b.type === "text" ? b.text : "")).join("")
        : "";
    requests.push({
      model,
      prompt,
      systemPrompt: context.systemPrompt,
      options: { ...options },
    });
    const answer = answers.shift() ?? "## Goal\nScripted";
    const base = { role: "assistant", usage: USAGE, timestamp: 0 };
    const message =
      typeof answer === "string"
        ? {
            ...base,
            stopReason: "stop",
            content: [{ type: "text", text: answer }],
          }
        : "toolCall" in answer
          ? {
              ...base,
              stopReason: "toolUse",
              content: [
                { type: "toolCall", id: "t", name: "x", arguments: {} },
              ],
            }
          : { ...base, ...answer, content: [] };
    return { result: async () => message };
  }) as BoundedCompactionInput["stream"];
  return { stream, requests };
}

function user(text: string) {
  return { role: "user" as const, content: text, timestamp: 0 };
}

type Preparation = BoundedCompactionInput["event"]["preparation"];

function preparation(overrides: Partial<Preparation> = {}): Preparation {
  return {
    firstKeptEntryId: "kept",
    messagesToSummarize: [user("Fix the parser in src/parse.ts")],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 250_000,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: {
      enabled: true,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    },
    ...overrides,
  } as Preparation;
}

function input(
  answers: Answer[],
  overrides: Partial<BoundedCompactionInput> & {
    preparation?: Preparation;
    branchEntries?: BoundedCompactionInput["event"]["branchEntries"];
  } = {},
) {
  const scripted = scriptedStream(answers);
  const { preparation: prep, branchEntries, ...rest } = overrides;
  const value: BoundedCompactionInput = {
    event: {
      preparation: prep ?? preparation(),
      branchEntries: branchEntries ?? [],
      signal: new AbortController().signal,
    },
    model: MODEL,
    thinkingLevel: "high",
    tokenCap: 32_000,
    stream: scripted.stream,
    ...rest,
  };
  return { value, requests: scripted.requests };
}

/** A provider model on `api`, as pi's registry would hand it over. */
function providerModel(api: string, provider: string, id: string, name = id) {
  return {
    ...MODEL,
    provider,
    id,
    name,
    api,
    baseUrl: "https://provider.invalid",
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as unknown as BoundedCompactionInput["model"];
}

/**
 * The request body pi-ai's real `adapter` would send for one summary at
 * `tokenCap`, after the summary's own payload hook, stopped before it leaves.
 */
async function sentPayload(
  adapter: typeof anthropicStreamSimple | typeof bedrockStreamSimple,
  model: BoundedCompactionInput["model"],
  tokenCap: number,
): Promise<Record<string, unknown>> {
  let sent: Record<string, unknown> | undefined;
  const { value } = input([], {
    model,
    tokenCap,
    stream: (m, c, o) =>
      adapter(m as never, c as never, {
        ...o,
        apiKey: "placeholder",
        onPayload: async (payload, hooked) => {
          sent = ((await o?.onPayload?.(payload, hooked)) ?? payload) as Record<
            string,
            unknown
          >;
          throw new Error("payload captured");
        },
      }),
  });
  await assert.rejects(boundedCompaction(value), /payload captured/);
  assert.ok(sent);
  return sent;
}

test("a budget-thinking Anthropic model keeps reasoning inside the cap in the payload it sends", async () => {
  const model = providerModel(
    "anthropic-messages",
    "anthropic",
    "claude-budget-test",
  );
  // pi alone would send 4,096 plus the 16,384 high budget.
  const small = await sentPayload(anthropicStreamSimple, model, 4_096);
  assert.equal(small.max_tokens, 4_096);
  assert.deepEqual(
    (small.thinking as { budget_tokens?: number }).budget_tokens,
    2_048,
  );
  const large = await sentPayload(anthropicStreamSimple, model, 32_000);
  assert.equal(large.max_tokens, 32_000);
  assert.equal(
    (large.thinking as { budget_tokens?: number }).budget_tokens,
    16_000,
  );
  // Adaptive thinking adds no budget: the body is sent as pi-ai built it.
  const adaptive = await sentPayload(
    anthropicStreamSimple,
    {
      ...model,
      compat: { forceAdaptiveThinking: true },
    } as BoundedCompactionInput["model"],
    32_000,
  );
  assert.equal(adaptive.max_tokens, 32_000);
  assert.equal((adaptive.thinking as { type?: string }).type, "adaptive");
});

test("on Bedrock only budget-thinking Claude is clamped back to the cap; adaptive Claude and other families keep it", async () => {
  const response = (payload: Record<string, unknown>) => ({
    maxTokens: (payload.inferenceConfig as { maxTokens?: number }).maxTokens,
    budget: (
      payload.additionalModelRequestFields as
        { thinking?: { budget_tokens?: number } } | undefined
    )?.thinking?.budget_tokens,
  });
  const bedrock = (id: string) =>
    providerModel("bedrock-converse-stream", "amazon-bedrock", id);
  assert.deepEqual(
    response(
      await sentPayload(
        bedrockStreamSimple,
        bedrock("anthropic.claude-3-7-sonnet-20250219-v1:0"),
        32_000,
      ),
    ),
    { maxTokens: 32_000, budget: 16_000 },
  );
  assert.deepEqual(
    response(
      await sentPayload(
        bedrockStreamSimple,
        bedrock("anthropic.claude-sonnet-4-6"),
        32_000,
      ),
    ),
    { maxTokens: 32_000, budget: undefined },
  );
  assert.deepEqual(
    response(
      await sentPayload(
        bedrockStreamSimple,
        bedrock("amazon.nova-2-lite-v1:0"),
        32_000,
      ),
    ),
    { maxTokens: 32_000, budget: undefined },
  );
});

test("a model whose output maximum is below the setting caps the summary at its maximum", async () => {
  const { value, requests } = input(["## Goal\nParser fixed"], {
    model: { ...MODEL, maxTokens: 8_192 },
  });
  await boundedCompaction(value);
  assert.equal(requests[0]!.options.maxTokens, 8_192);
  assert.match(requests[0]!.prompt, /under about 2,048 tokens/);
});

test("a first summary asks for the structured format under a quarter of the cap, capped and at the session's effort", async () => {
  const { value, requests } = input(["## Goal\nParser fixed"]);
  const result = await boundedCompaction(value);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.match(request!.prompt, /<conversation>\n[\s\S]*src\/parse\.ts/);
  assert.match(request!.prompt, /under about 8,000 tokens/);
  assert.doesNotMatch(request!.prompt, /<previous-summary>/);
  assert.match(
    request!.systemPrompt ?? "",
    /ONLY output the structured summary/,
  );
  assert.equal(request!.options.maxTokens, 32_000);
  assert.equal(request!.options.reasoning, "high");
  assert.equal(request!.options.cacheRetention, "none");
  assert.equal(typeof request!.options.sessionId, "string");
  assert.equal(result.summary, "## Goal\nParser fixed");
  assert.equal(result.firstKeptEntryId, "kept");
  assert.equal(result.tokensBefore, 250_000);
  assert.deepEqual(result.usage, USAGE);
});

test("an update merges into the previous summary, without its file lists, under the target", async () => {
  const previous =
    "## Goal\nOld goal\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>";
  const { value, requests } = input(["## Goal\nMerged"], {
    preparation: preparation({ previousSummary: previous }),
    tokenCap: 16_000,
  });
  await boundedCompaction(value);
  const prompt = requests[0]!.prompt;
  assert.match(
    prompt,
    /<previous-summary>\n## Goal\nOld goal\n<\/previous-summary>/,
  );
  assert.doesNotMatch(prompt, /read-files|modified-files/);
  assert.match(prompt, /ONE updated summary/);
  assert.match(prompt, /under about 4,000 tokens/);
  assert.doesNotMatch(prompt, /PRESERVE all existing information/);
});

test("the session's effort is left out when it is off or the model does not reason", async () => {
  for (const [thinkingLevel, reasoning] of [
    ["off", true],
    [undefined, true],
    ["high", false],
  ] as const) {
    const { value, requests } = input([], {
      thinkingLevel,
      model: { ...MODEL, reasoning } as BoundedCompactionInput["model"],
    });
    await boundedCompaction(value);
    assert.equal("reasoning" in requests[0]!.options, false);
  }
});

test("custom instructions are passed on as the summary's focus", async () => {
  const { value, requests } = input([]);
  value.event = { ...value.event, customInstructions: "the parser bug" };
  await boundedCompaction(value);
  assert.match(requests[0]!.prompt, /Additional focus: the parser bug$/);
});

test("a split turn summarizes the history and the turn prefix, each capped, and merges them", async () => {
  const { value, requests } = input(["History", "Prefix"], {
    preparation: preparation({
      isSplitTurn: true,
      turnPrefixMessages: [user("Start of the long turn")],
    }),
  });
  const result = await boundedCompaction(value);
  assert.equal(requests.length, 2);
  assert.match(
    requests[1]!.prompt,
    /# Conversation\n[\s\S]*Start of the long turn/,
  );
  assert.equal(requests[1]!.options.maxTokens, 32_000);
  assert.equal(
    result.summary,
    "History\n\n---\n\n**Turn Context (split turn):**\n\nPrefix",
  );
  assert.equal(result.usage?.totalTokens, 240);
  assert.equal(result.usage?.cost.total, 6);
});

test("a split turn with nothing before it keeps the previous summary as its history", async () => {
  const { value, requests } = input(["Prefix"], {
    preparation: preparation({
      isSplitTurn: true,
      messagesToSummarize: [],
      turnPrefixMessages: [user("Start")],
      previousSummary: "Earlier\n\n<read-files>\nx.ts\n</read-files>",
    }),
  });
  const result = await boundedCompaction(value);
  assert.equal(requests.length, 1);
  assert.match(result.summary, /^Earlier\n\n---\n\n/);
});

test("file lists combine the summarized messages with a previous bounded compaction's, which pi skips", () => {
  const prep = preparation({
    fileOps: {
      read: new Set(["src/a.ts", "src/b.ts"]),
      edited: new Set(["src/b.ts"]),
      written: new Set(["src/new.ts"]),
    },
  });
  const entries = [
    {
      type: "compaction",
      fromHook: true,
      details: { readFiles: ["docs/x.md", 7], modifiedFiles: ["src/old.ts"] },
    },
  ] as unknown as BoundedCompactionInput["event"]["branchEntries"];
  assert.deepEqual(compactionFileLists(prep, entries), {
    readFiles: ["docs/x.md", "src/a.ts"],
    modifiedFiles: ["src/b.ts", "src/new.ts", "src/old.ts"],
  });
  // A pi-written compaction's lists are already in pi's own file operations.
  const piWritten = [
    { type: "compaction", fromHook: false, details: { readFiles: ["z.ts"] } },
  ] as unknown as BoundedCompactionInput["event"]["branchEntries"];
  assert.deepEqual(compactionFileLists(prep, piWritten).readFiles, [
    "src/a.ts",
  ]);
});

test("the entry appends the file lists after the summary and keeps them in details", async () => {
  const { value } = input(["## Goal\nDone"], {
    preparation: preparation({
      fileOps: {
        read: new Set(["r.ts"]),
        edited: new Set(["m.ts"]),
        written: new Set(),
      },
    }),
  });
  const result = await boundedCompaction(value);
  assert.equal(
    result.summary,
    "## Goal\nDone\n\n<read-files>\nr.ts\n</read-files>\n\n<modified-files>\nm.ts\n</modified-files>",
  );
  assert.deepEqual(result.details, {
    readFiles: ["r.ts"],
    modifiedFiles: ["m.ts"],
  });
  assert.equal(withoutFileLists(result.summary), "## Goal\nDone");
});

test("a summary that stops at the cap, fails, calls a tool or is empty is never saved", async () => {
  const cases: Array<[Answer, RegExp]> = [
    [{ stopReason: "length" }, /reached the limit of 32,000 output tokens/],
    [
      { stopReason: "error", errorMessage: "socket closed" },
      /Summarization failed: socket closed/,
    ],
    [{ toolCall: true }, /tried to call a tool/],
    ["   ", /summary was empty/],
  ];
  for (const [answer, message] of cases) {
    const { value } = input([answer]);
    await assert.rejects(() => boundedCompaction(value), message);
  }
});

test("the target is a quarter of the cap, never below 1,000 tokens", () => {
  assert.equal(summaryTargetTokens(32_000), 8_000);
  assert.equal(summaryTargetTokens(4_096), 1_024);
  assert.equal(summaryTargetTokens(2_000), 1_000);
});

/** The extension over a fake pi API: its handlers and a context to call them with. */
function extension(state: PiBoundedCompactionState, answers: Answer[]) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  void createPiBoundedCompactionExtension(state)({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
  } as never);
  const scripted = scriptedStream(answers);
  const ctx = {
    model: MODEL,
    thinkingLevel: "medium",
    modelRegistry: { streamSimple: scripted.stream },
  };
  const compact = (
    reason: "manual" | "threshold" | "overflow",
    signal = new AbortController().signal,
  ) =>
    handlers.get("session_before_compact")!(
      {
        type: "session_before_compact",
        preparation: preparation(),
        branchEntries: [],
        reason,
        willRetry: false,
        signal,
      },
      ctx,
    ) as Promise<{ cancel?: boolean; compaction?: { summary: string } }>;
  const prompt = () => handlers.get("input")!({ type: "input" }, ctx);
  return { compact, prompt, requests: scripted.requests };
}

function freshState(): PiBoundedCompactionState {
  return { tokenCap: 20_000, thresholdFailures: 0 };
}

test("the extension answers with its own compaction, capped from the live state", async () => {
  const state = freshState();
  const { compact, requests } = extension(state, ["## Goal\nOK"]);
  state.tokenCap = 12_000;
  const result = await compact("threshold");
  assert.equal(result.compaction?.summary, "## Goal\nOK");
  assert.equal(requests[0]!.options.maxTokens, 12_000);
  assert.equal(requests[0]!.options.reasoning, "medium");
  assert.equal(state.failure, undefined);
});

test("a failed summary cancels instead of letting pi write an unbounded one, and leaves its reason", async () => {
  const state = freshState();
  const { compact } = extension(state, [{ stopReason: "length" }]);
  assert.deepEqual(await compact("manual"), { cancel: true });
  assert.match(
    state.failure ?? "",
    /reached the limit of 20,000 output tokens/,
  );
  assert.equal(state.thresholdFailures, 0, "only threshold failures count");
});

test("threshold compaction pauses after repeated failures until the next prompt; manual and overflow still run", async () => {
  const state = freshState();
  const answers: Answer[] = [];
  const { compact, prompt, requests } = extension(state, answers);
  for (let i = 0; i < PI_THRESHOLD_COMPACTION_FAILURE_LIMIT; i++) {
    answers.push({ stopReason: "error", errorMessage: "socket closed" });
    assert.deepEqual(await compact("threshold"), { cancel: true });
  }
  assert.match(state.failure ?? "", /paused after 2 failures in a row/);
  assert.equal(requests.length, PI_THRESHOLD_COMPACTION_FAILURE_LIMIT);

  // Paused: no request, and no new failure to report.
  assert.deepEqual(await compact("threshold"), { cancel: true });
  assert.equal(requests.length, PI_THRESHOLD_COMPACTION_FAILURE_LIMIT);
  assert.equal(state.failure, undefined);

  // Overflow recovery and /compact are not paused.
  assert.ok((await compact("overflow")).compaction);
  assert.ok((await compact("manual")).compaction);

  // A success resets the count; so does a prompt.
  assert.equal(state.thresholdFailures, 0);
  state.thresholdFailures = PI_THRESHOLD_COMPACTION_FAILURE_LIMIT;
  prompt();
  assert.equal(state.thresholdFailures, 0);
  assert.ok((await compact("threshold")).compaction);
});

test("an aborted compaction cancels without a failure to report", async () => {
  const state = freshState();
  const controller = new AbortController();
  const { compact } = extension(state, [
    { stopReason: "error", errorMessage: "aborted" },
  ]);
  controller.abort();
  assert.deepEqual(await compact("threshold", controller.signal), {
    cancel: true,
  });
  assert.equal(state.failure, undefined);
  assert.equal(state.thresholdFailures, 0);
});

/** A pi session as far as the engine's event policy and `compact` reach. */
function fakeSession(compact: () => Promise<unknown>) {
  let listener: ((event: unknown) => void) | undefined;
  return {
    session: {
      sessionId: "S1",
      sessionFile: "/tmp/S1.jsonl",
      isStreaming: false,
      model: undefined,
      settingsManager: { getRetrySettings: () => ({}), applyOverrides() {} },
      subscribe(next: (event: unknown) => void) {
        listener = next;
        return () => (listener = undefined);
      },
      compact,
      dispose() {},
    },
    emit: (event: unknown) => listener?.(event),
  };
}

test("the engine reports a failed automatic summary where pi would report a silent cancellation", () => {
  const state: PiBoundedCompactionState = {
    tokenCap: 32_000,
    thresholdFailures: 1,
    failure: "Summarization failed: socket closed",
  };
  const fake = fakeSession(async () => undefined);
  const engine = localPiEngine(
    fake.session as never,
    undefined,
    undefined,
    state,
  );
  const seen: unknown[] = [];
  engine.subscribe((event) => seen.push(event));
  const end = { type: "compaction_end", result: undefined, willRetry: false };
  fake.emit({ ...end, reason: "threshold", aborted: true });
  state.failure = "Summarization failed: too long";
  fake.emit({ ...end, reason: "overflow", aborted: true });
  // A real abort, with nothing pending, stays an abort.
  fake.emit({ ...end, reason: "threshold", aborted: true });
  assert.deepEqual(seen, [
    {
      ...end,
      reason: "threshold",
      aborted: false,
      errorMessage:
        "Auto-compaction failed: Summarization failed: socket closed",
    },
    {
      ...end,
      reason: "overflow",
      aborted: false,
      errorMessage:
        "Context overflow recovery failed: Summarization failed: too long",
    },
    { ...end, reason: "threshold", aborted: true },
  ]);
  assert.equal(state.failure, undefined);
});

test("a failed manual summary rejects /compact with its reason, not pi's cancellation", async () => {
  const state: PiBoundedCompactionState = {
    tokenCap: 32_000,
    thresholdFailures: 0,
  };
  const fake = fakeSession(async () => {
    state.failure = "Summarization failed: socket closed";
    fake.emit({
      type: "compaction_end",
      reason: "manual",
      result: undefined,
      aborted: true,
      willRetry: false,
    });
    throw new Error("Compaction cancelled");
  });
  const engine = localPiEngine(
    fake.session as never,
    undefined,
    undefined,
    state,
  );
  const seen: Array<{ errorMessage?: string }> = [];
  engine.subscribe((event) => seen.push(event as { errorMessage?: string }));
  await assert.rejects(
    () => engine.compact(),
    /^Error: Summarization failed: socket closed$/,
  );
  assert.equal(
    seen[0]?.errorMessage,
    "Compaction failed: Summarization failed: socket closed",
  );
  assert.equal(state.failure, undefined);
});

test("the cap command and a staged commit update the live state", async () => {
  const state: PiBoundedCompactionState = {
    tokenCap: 32_000,
    thresholdFailures: 0,
  };
  const engine = localPiEngine(
    fakeSession(async () => undefined).session as never,
    undefined,
    undefined,
    state,
  );
  await engine.setCompactionSummaryTokenCap(12_000);
  assert.equal(state.tokenCap, 12_000);
  await engine.commitStaged({
    mode: "build",
    integrationGates: {} as never,
    compactionSummaryTokenCap: 9_000,
  });
  assert.equal(state.tokenCap, 9_000);
});
