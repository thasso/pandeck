/**
 * Standalone test for the headless one-shot Claude SDK runner.
 *
 * Run through the server Vitest suite:
 *   pnpm --filter @assistant/server test src/claudeSdk/oneShot.test.ts
 *
 * Drives a single no-tool run through a FAKE seam and asserts:
 *   1. Assistant text blocks are concatenated into `text` (thinking is ignored).
 *   2. Usage is mapped from the `result` message.
 *   3. The query options carry the custom system prompt, no tools, and no
 *      inherited setting sources.
 *   4. A non-success result with no text throws.
 */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { AgentTool } from "../mcp/tool.ts";
import type {
  ClaudeQueryParams,
  ClaudeSdkMessage,
  ClaudeSdkSeam,
} from "./sdkSeam.ts";
import {
  CLAUDE_SDK_HARNESS_SETTINGS,
  claudeSdkModelId,
} from "./modelSettings.ts";
import {
  OUTPUT_LIMIT_FAILURE,
  runClaudeSdkOneShot as runClaudeSdkOneShotOnAccount,
  setClaudeSdkOneShotSeam,
  type RunClaudeSdkOneShotInput,
} from "./oneShot.ts";
import { createCredentialProfile } from "../credentialProfiles.ts";
import { analyzeProviderError, runFailureFacts } from "../providerErrors.ts";
import {
  claudeRefusalMessages,
  claudeRefusalText,
  claudeRefusalThrown,
} from "../test/modelRefusalCaptures.ts";

const account = createCredentialProfile({
  name: "One-shot fixture",
  provider: "claude",
});
/** A run on the fixture's account unless the input names another. */
const runClaudeSdkOneShot = (
  input: Omit<RunClaudeSdkOneShotInput, "credentialProfileId"> & {
    credentialProfileId?: string;
  },
) =>
  runClaudeSdkOneShotOnAccount({
    ...input,
    credentialProfileId: input.credentialProfileId ?? account.id,
  });

function fakeSeam(
  messages: ClaudeSdkMessage[],
  onParams?: (p: ClaudeQueryParams) => void,
): ClaudeSdkSeam {
  return {
    query(params: ClaudeQueryParams) {
      onParams?.(params);
      return {
        async *[Symbol.asyncIterator]() {
          for (const m of messages) yield m;
        },
      };
    },
  };
}

function successScript(): ClaudeSdkMessage[] {
  return [
    {
      type: "assistant",
      uuid: "a1",
      session_id: "s1",
      message: {
        id: "m1",
        model: "claude-sonnet-4-6",
        content: [
          { type: "thinking", thinking: "thinking should be ignored" },
          { type: "text", text: "Refined " },
          { type: "text", text: "prompt." },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 3,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 0,
        },
      },
    } as unknown as ClaudeSdkMessage,
    {
      type: "result",
      subtype: "success",
      session_id: "s1",
      usage: {
        input_tokens: 50,
        output_tokens: 3,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 0,
      },
      total_cost_usd: 0.001,
    } as unknown as ClaudeSdkMessage,
  ];
}

async function main(): Promise<void> {
  // 1 + 2 + 3: success path, options carry our constraints.
  let captured: ClaudeQueryParams | undefined;
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(fakeSeam(successScript(), (p) => (captured = p))),
  );
  const out = await runClaudeSdkOneShot({
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-5",
    thinkingLevel: "off",
    systemPrompt: "SYS PROMPT",
    prompt: "Refine this",
  });
  assert.equal(
    out.text,
    "Refined prompt.",
    "concatenates assistant text, ignores thinking",
  );
  assert.equal(out.usage.inputTokens, 50, "maps input tokens from result");
  assert.equal(out.usage.outputTokens, 3, "maps output tokens from result");
  const opts = captured?.options as Record<string, unknown> | undefined;
  assert.ok(opts, "query received options");
  assert.equal(
    opts!.systemPrompt,
    "SYS PROMPT",
    "custom system prompt passed through",
  );
  assert.deepEqual(opts!.allowedTools, [], "no tools allowed");
  assert.deepEqual(opts!.settingSources, [], "no inherited setting sources");
  assert.deepEqual(
    opts!.settings,
    CLAUDE_SDK_HARNESS_SETTINGS,
    "one-shot runs carry the harness settings layer: native auto-memory off (our in-app Memory is authoritative) and PA-owned transcript retention",
  );
  assert.equal(opts!.maxTurns, 1, "single turn");
  assert.equal(
    opts!.model,
    "claude-sonnet-5-5",
    "the caller's resolved id reaches the SDK verbatim",
  );
  assert.equal(
    captured?.prompt,
    "Refine this",
    "prompt passed as plain string",
  );

  // Explicit app tools mount over MCP while native Claude tools stay disabled.
  const readTool = {
    name: "research_read",
    label: "Research",
    description: "Read context",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: [{ type: "text" as const, text: "context" }],
    }),
  } satisfies AgentTool;
  const toolCapture: { current?: ClaudeQueryParams } = {};
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(
      fakeSeam(successScript(), (p) => {
        toolCapture.current = p;
      }),
    ),
  );
  await runClaudeSdkOneShot({
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-5",
    thinkingLevel: "off",
    systemPrompt: "SYS",
    prompt: "Research",
    tools: [readTool],
    maxTurns: 6,
  });
  const toolOpts = toolCapture.current?.options as
    Record<string, unknown> | undefined;
  assert.ok(toolOpts?.mcpServers, "app-tool MCP server mounted");
  assert.deepEqual(toolOpts?.tools, [], "native tools remain disabled");
  assert.equal(toolOpts?.maxTurns, 6, "tool loop is explicitly bounded");
  assert.equal(
    typeof toolOpts?.canUseTool,
    "function",
    "MCP namespace permission is explicit",
  );
  assert.equal(
    toolOpts?.permissionMode,
    "default",
    "canUseTool decides tool calls, never a CLI-selected auto mode",
  );

  // documents: the prompt becomes a streaming user turn carrying a document block.
  const docCapture: { current?: ClaudeQueryParams } = {};
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(
      fakeSeam(successScript(), (p) => {
        docCapture.current = p;
      }),
    ),
  );
  await runClaudeSdkOneShot({
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-5",
    thinkingLevel: "off",
    systemPrompt: "SYS",
    prompt: "Transcribe",
    documents: [{ mimeType: "application/pdf", dataBase64: "QkFTRTY0" }],
  });
  const docPrompt = docCapture.current?.prompt;
  assert.notEqual(
    typeof docPrompt,
    "string",
    "documents switch the prompt to a streaming iterable",
  );
  const streamed: Array<Record<string, any>> = [];
  for await (const m of docPrompt as AsyncIterable<Record<string, any>>)
    streamed.push(m);
  assert.equal(streamed.length, 1, "one user message is streamed");
  assert.equal(streamed[0]!.type, "user");
  const content = streamed[0]!.message.content;
  assert.equal(content[0].type, "document", "first block is the document");
  assert.equal(content[0].source.media_type, "application/pdf");
  assert.equal(content[0].source.data, "QkFTRTY0");
  assert.equal(content[1].type, "text", "text prompt follows the document");
  assert.equal(content[1].text, "Transcribe");

  // 4: a non-success result is reported, not thrown.
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(
      fakeSeam([
        {
          type: "result",
          subtype: "error_during_execution",
          session_id: "s2",
        } as unknown as ClaudeSdkMessage,
      ]),
    ),
  );
  const failed = await runClaudeSdkOneShot({
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-5",
    thinkingLevel: "off",
    systemPrompt: "x",
    prompt: "y",
  });
  assert.equal(failed.text, "");
  assert.match(
    failed.failure ?? "",
    /error_during_execution/,
    "non-success result is reported as a failure",
  );

  console.log("Claude SDK one-shot test: PASS");
}

test("runs Claude SDK one-shot prompts through a fake seam", async () => {
  await main();
});

test("an API failure is reported as the failure, never as model text", async () => {
  const run = (messages: ClaudeSdkMessage[]) => {
    setClaudeSdkOneShotSeam(() => Promise.resolve(fakeSeam(messages)));
    return runClaudeSdkOneShot({
      modelId: "sonnet",
      sdkModelId: "claude-sonnet-5-5",
      thinkingLevel: "off",
      systemPrompt: "x",
      prompt: "y",
    });
  };

  // The CLI's synthetic assistant message carries the provider's wording.
  const spendLimit = await run([
    {
      type: "assistant",
      uuid: "a1",
      session_id: "s1",
      error: "billing_error",
      message: {
        id: "m1",
        model: "<synthetic>",
        content: [
          { type: "text", text: "You've hit your org's monthly spend limit" },
        ],
      },
    } as unknown as ClaudeSdkMessage,
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 402,
      session_id: "s1",
      result: "You've hit your org's monthly spend limit",
    } as unknown as ClaudeSdkMessage,
  ]);
  assert.equal(spendLimit.text, "");
  assert.equal(spendLimit.failure, "You've hit your org's monthly spend limit");

  // A result-only API failure still fails, named by its status.
  const rateLimited = await run([
    {
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 429,
      session_id: "s2",
    } as unknown as ClaudeSdkMessage,
  ]);
  assert.equal(rateLimited.text, "");
  assert.equal(rateLimited.failure, "Claude SDK run ended with: HTTP 429");
});

test.each([
  [
    "The request could not be processed",
    "opus",
    "rate_limit",
    undefined,
    undefined,
    429,
  ],
  [
    "API Error: 429 Unauthorized",
    "opus",
    "rate_limit",
    undefined,
    undefined,
    undefined,
  ],
  [
    "Opus weekly limit reached ∙ resets Oct 20, 3pm",
    "opus",
    "quota",
    "opus",
    undefined,
    429,
  ],
  [
    "You've hit your Opus limit · resets 3pm",
    "opus",
    "quota",
    "opus",
    undefined,
    429,
  ],
  [
    "You've hit your Opus limit · resets 3pm",
    "sonnet",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "Opus weekly limit reached ∙ resets Oct 20, 3pm",
    "sonnet",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "You've hit your session limit · resets 3pm",
    "opus",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "You've hit your weekly limit · resets Oct 20, 3pm",
    "opus",
    "quota",
    undefined,
    undefined,
    429,
  ],
  [
    "Claude AI usage limit reached|1900000000",
    "opus",
    "quota",
    undefined,
    1900000000000,
    429,
  ],
] as const)(
  "Claude one-shot retains exact CLI limit evidence: %s on %s",
  async (text, modelId, kind, limitModel, resetAtMs, status) => {
    setClaudeSdkOneShotSeam(() =>
      Promise.resolve(
        fakeSeam([
          {
            type: "assistant",
            error: "rate_limit",
            message: {
              model: "<synthetic>",
              content: [{ type: "text", text }],
            },
          },
          {
            type: "result",
            subtype: "success",
            is_error: true,
            ...(status === undefined ? {} : { api_error_status: status }),
            result: text,
            session_id: "limit-one-shot",
          },
        ] as unknown as ClaudeSdkMessage[]),
      ),
    );
    const run = await runClaudeSdkOneShot({
      modelId,
      sdkModelId: claudeSdkModelId(modelId),
      thinkingLevel: "off",
      systemPrompt: "x",
      prompt: "y",
    });
    assert.equal(run.text, "");
    assert.equal(run.failure, text);
    assert.equal(run.failureStatus, status);
    const facts = runFailureFacts(
      analyzeProviderError(run.failure!, {
        provider: "claude-sdk",
        model: modelId,
        ...(run.failureStatus === undefined
          ? {}
          : { statusCode: run.failureStatus }),
      }),
    );
    assert.equal(facts.kind, kind);
    assert.equal(facts.limitModel, limitModel);
    assert.equal(facts.resetAtMs, resetAtMs);
  },
);

test("a reply cut off at the output limit is reported as a failure", async () => {
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(
      fakeSeam([
        {
          type: "assistant",
          uuid: "a1",
          session_id: "s1",
          message: {
            id: "m1",
            model: "claude-haiku",
            stop_reason: "max_tokens",
            content: [{ type: "text", text: "**Half a card" }],
          },
        } as unknown as ClaudeSdkMessage,
        {
          type: "result",
          subtype: "success",
          session_id: "s1",
        } as unknown as ClaudeSdkMessage,
      ]),
    ),
  );

  const cut = await runClaudeSdkOneShot({
    modelId: "haiku",
    sdkModelId: "claude-haiku-5-5",
    thinkingLevel: "off",
    systemPrompt: "x",
    prompt: "y",
  });

  assert.equal(cut.text, "**Half a card");
  assert.equal(cut.failure, OUTPUT_LIMIT_FAILURE);
});

type Block = Record<string, unknown>;

/**
 * One assistant API message as the SDK streams it: a delivery per content
 * block, each carrying the API message's id (none when `id` is undefined).
 */
function apiMessage(
  id: string | undefined,
  blocks: Block[],
): ClaudeSdkMessage[] {
  return blocks.map(
    (block, index) =>
      ({
        type: "assistant",
        uuid: `${id ?? "no-id"}-${index}`,
        session_id: "s1",
        message: {
          ...(id !== undefined ? { id } : {}),
          model: "claude-sonnet-5-5",
          content: [block],
        },
      }) as unknown as ClaudeSdkMessage,
  );
}

const toolUse: Block = {
  type: "tool_use",
  id: "toolu_1",
  name: "mcp__pa__research_read",
  input: {},
};
const toolResult = {
  type: "user",
  session_id: "s1",
  parent_tool_use_id: null,
  message: {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "context" },
    ],
  },
} as unknown as ClaudeSdkMessage;
const success = {
  type: "result",
  subtype: "success",
  session_id: "s1",
  usage: { input_tokens: 10, output_tokens: 7 },
} as unknown as ClaudeSdkMessage;
const say = (text: string): Block => ({ type: "text", text });
const think: Block = { type: "thinking", thinking: "Done." };

/** The tool turn's orderings: commentary before, after, or around its tool call. */
const toolTurns: [string, Block[]][] = [
  [
    "commentary before the tool call",
    [say("I will look up the task."), toolUse],
  ],
  ["commentary after the tool call", [toolUse, say("I am checking the task.")]],
  [
    "commentary around the tool call",
    [say("Looking."), toolUse, say("I am checking the task.")],
  ],
];
/** Final turns and the answer each must give: its own text only. */
const finalTurns: [string, Block[], string][] = [
  ["only reasoning", [think], ""],
  ["only whitespace", [think, say(" \n")], " \n"],
  [
    "a whole answer in several blocks",
    [think, say('{"title":"T",'), say('"description":"D"}')],
    '{"title":"T","description":"D"}',
  ],
];

async function answerOf(messages: ClaudeSdkMessage[]) {
  setClaudeSdkOneShotSeam(() => Promise.resolve(fakeSeam(messages)));
  return runClaudeSdkOneShot({
    modelId: "sonnet",
    sdkModelId: "claude-sonnet-5-5",
    thinkingLevel: "off",
    systemPrompt: "x",
    prompt: "y",
  });
}

describe.each(toolTurns)(
  "a tool turn with %s is not the answer",
  (_turn, toolTurn) => {
    test.each(finalTurns)(
      "a final turn with %s answers its own text",
      async (_final, finalBlocks, answer) => {
        const out = await answerOf([
          ...apiMessage("m1", toolTurn),
          toolResult,
          ...apiMessage("m2", finalBlocks),
          success,
        ]);
        assert.equal(out.text, answer);
        assert.equal(out.failure, undefined);
        assert.equal(out.usage.outputTokens, 7);
      },
    );
  },
);

test("a tool result streamed before its message's last block keeps the turns apart", async () => {
  const [use, commentary] = apiMessage("m1", [toolUse, say("Checking.")]);
  const out = await answerOf([
    use!,
    toolResult,
    commentary!,
    ...apiMessage("m2", [think]),
    success,
  ]);
  assert.equal(out.text, "");
});

test("a message's blocks delivered one by one make one answer", async () => {
  const out = await answerOf([
    ...apiMessage("m1", [think, say("Refined "), say("prompt.")]),
    success,
  ]);
  assert.equal(out.text, "Refined prompt.");
});

test.each(finalTurns)(
  "without message ids, a tool result still ends the tool turn: a final turn with %s answers its own text",
  async (_final, finalBlocks, answer) => {
    const out = await answerOf([
      ...apiMessage(undefined, [toolUse, say("I am checking the task.")]),
      toolResult,
      ...apiMessage(undefined, finalBlocks),
      success,
    ]);
    assert.equal(out.text, answer);
  },
);

test("a run that ends on a tool call has no answer, only its failure", async () => {
  const out = await answerOf([
    ...apiMessage("m1", [say("I will look up the task."), toolUse]),
    {
      type: "result",
      subtype: "error_max_turns",
      session_id: "s1",
    } as unknown as ClaudeSdkMessage,
  ]);
  assert.equal(out.text, "");
  assert.match(out.failure ?? "", /error_max_turns/);
});

test("AC8: with a server lease the child's only credential is the lease at the gateway; without one the env is the profile's", async () => {
  const {
    DEFAULT_CLAUDE_PROFILE_ID,
    claudeConfigDir,
    claudeProfileEnvironment,
  } = await import("../credentialProfiles.ts");
  await (
    await import("../test/legacyDefaultAccounts.ts")
  ).seedLegacyDefaultAccounts();
  const gateway = {
    baseUrl: "http://127.0.0.1:9",
    leaseToken: "fake-server-lease",
  };
  const inherited = {
    ANTHROPIC_API_KEY: "fake-inherited-api-key",
    CLAUDE_CODE_OAUTH_TOKEN: "fake-inherited-oauth",
  };
  const saved = Object.fromEntries(
    Object.keys(inherited).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, inherited);
  const envOf = async (
    input: Pick<RunClaudeSdkOneShotInput, "credentialProfileId"> &
      Partial<RunClaudeSdkOneShotInput>,
  ): Promise<Record<string, string | undefined>> => {
    let captured: ClaudeQueryParams | undefined;
    setClaudeSdkOneShotSeam(() =>
      Promise.resolve(fakeSeam(successScript(), (p) => (captured = p))),
    );
    await runClaudeSdkOneShotOnAccount({
      modelId: "sonnet",
      sdkModelId: "claude-sonnet-5-5",
      thinkingLevel: "off",
      systemPrompt: "SYS",
      prompt: "P",
      ...input,
    });
    return captured!.options!.env as Record<string, string | undefined>;
  };
  try {
    for (const profileId of [account.id, DEFAULT_CLAUDE_PROFILE_ID]) {
      const env = await envOf({ credentialProfileId: profileId, gateway });
      assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:9/anthropic");
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "fake-server-lease");
      assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      // The default is a DATA_DIR account like any other, never ~/.claude.
      assert.equal(env.CLAUDE_CONFIG_DIR, claudeConfigDir(profileId));
      for (const value of Object.values(inherited))
        assert.ok(!Object.values(env).includes(value), profileId);

      // The switch off: exactly the profile's environment, as before.
      assert.deepEqual(
        await envOf({ credentialProfileId: profileId }),
        claudeProfileEnvironment(profileId),
      );
    }
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

// Task-1483: the captured model refusal reaches the caller with its status and
// the structured signal, so the harness classifies `model_unavailable`.
test("a model refusal rejects with status 404 and the signal when the SDK throws after it", async () => {
  const { assistant, result } = claudeRefusalMessages("claude-fable-5-2", "s1");
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve({
      query() {
        return {
          async *[Symbol.asyncIterator]() {
            yield assistant;
            yield result;
            throw new Error(claudeRefusalThrown("claude-fable-5-2"));
          },
        };
      },
    }),
  );
  await assert.rejects(
    runClaudeSdkOneShot({
      modelId: "fable",
      sdkModelId: "claude-fable-5-2",
      thinkingLevel: "off",
      systemPrompt: "x",
      prompt: "y",
    }),
    (err: Error & { status?: number; modelUnavailable?: boolean }) => {
      assert.equal(err.message, claudeRefusalText("claude-fable-5-2"));
      assert.equal(err.status, 404);
      assert.equal(err.modelUnavailable, true);
      return true;
    },
  );
});

test("a model refusal the SDK returns carries failureStatus 404 and the signal", async () => {
  const { assistant, result } = claudeRefusalMessages("claude-fable-5-2", "s1");
  setClaudeSdkOneShotSeam(() => Promise.resolve(fakeSeam([assistant, result])));
  const run = await runClaudeSdkOneShot({
    modelId: "fable",
    sdkModelId: "claude-fable-5-2",
    thinkingLevel: "off",
    systemPrompt: "x",
    prompt: "y",
  });
  assert.equal(run.text, "");
  assert.equal(run.failure, claudeRefusalText("claude-fable-5-2"));
  assert.equal(run.failureStatus, 404);
  assert.equal(run.failureModelUnavailable, true);
  // Another API failure carries no signal.
  setClaudeSdkOneShotSeam(() =>
    Promise.resolve(
      fakeSeam([
        {
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 404,
          session_id: "s2",
        } as unknown as ClaudeSdkMessage,
      ]),
    ),
  );
  const bare = await runClaudeSdkOneShot({
    modelId: "fable",
    sdkModelId: "claude-fable-5-2",
    thinkingLevel: "off",
    systemPrompt: "x",
    prompt: "y",
  });
  assert.equal(bare.failureStatus, 404);
  assert.equal(bare.failureModelUnavailable, undefined);
});
