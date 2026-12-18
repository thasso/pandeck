/**
 * Task intake through the real Claude one-shot engine and `runOneShot`, with
 * only the SDK's message stream replaced: the answer is the final turn's text,
 * never the research commentary written before a tool call.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "vitest";
import { setClaudeSdkOneShotSeam } from "./claudeSdk/oneShot.ts";
import type { ClaudeSdkMessage } from "./claudeSdk/sdkSeam.ts";
import { EmptyAnswerError } from "./harnesses/oneShot.ts";
import { curateTaskIntake } from "./taskIntakeAgent.ts";
import { enableClaudeSdkForTests } from "./test/claudeSdkEnabled.ts";
import { seedLegacyDefaultAccounts } from "./test/legacyDefaultAccounts.ts";

await seedLegacyDefaultAccounts();

beforeEach(async () => {
  await enableClaudeSdkForTests();
});

const input = {
  title: "Raw Slack title",
  description: "Raw Slack context",
  sourceUrl: "https://example.slack.com/archives/C1/p1",
  projectId: "personal-assistant",
};
const settings = {
  provider: "claude-sdk",
  modelId: "sonnet",
  thinkingLevel: "medium" as const,
  projectId: "personal-assistant",
  additionalInstructions: "",
};

const toolCall = {
  type: "tool_use",
  id: "toolu_1",
  name: "mcp__pa__task_read",
  input: {},
};
/** Research turns whose commentary comes before or after their tool call. */
const researchTurns: [string, Record<string, unknown>[]][] = [
  ["before", [{ type: "text", text: "I will look up the task." }, toolCall]],
  ["after", [toolCall, { type: "text", text: "I am checking the task." }]],
];

/**
 * A synthetic, reachable research run as the SDK streams it (one delivery per
 * content block): the research turn, the tool's result, then the final turn.
 */
function researchRun(
  researchBlocks: Record<string, unknown>[],
  finalBlocks: Record<string, unknown>[],
): ClaudeSdkMessage[] {
  const assistant = (id: string, block: Record<string, unknown>) =>
    ({
      type: "assistant",
      uuid: `${id}-${String(block.type)}`,
      session_id: "s1",
      message: { id, model: "claude-sonnet-5-5", content: [block] },
    }) as unknown as ClaudeSdkMessage;
  return [
    ...researchBlocks.map((block) => assistant("m1", block)),
    {
      type: "user",
      session_id: "s1",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "context" },
        ],
      },
    } as unknown as ClaudeSdkMessage,
    ...finalBlocks.map((block) => assistant("m2", block)),
    {
      type: "result",
      subtype: "success",
      session_id: "s1",
      usage: { input_tokens: 10, output_tokens: 7 },
    } as unknown as ClaudeSdkMessage,
  ];
}

function streams(messages: ClaudeSdkMessage[]): void {
  setClaudeSdkOneShotSeam(async () => ({
    query: () => ({
      async *[Symbol.asyncIterator]() {
        for (const message of messages) yield message;
      },
    }),
  }));
}

/** Final turns without answer text. */
const emptyFinals: [string, Record<string, unknown>[]][] = [
  ["only reasoning", [{ type: "thinking", thinking: "Enough context." }]],
  ["only whitespace", [{ type: "text", text: "  \n" }]],
];

test.each(
  researchTurns.flatMap(([order, research]) =>
    emptyFinals.map(([shape, final]) => [shape, order, research, final]),
  ) as [string, string, Record<string, unknown>[], Record<string, unknown>[]][],
)(
  "a final turn with %s after research commentary %s its tool call fails naming the model, with its usage, never as invalid JSON",
  async (_shape, _order, research, finalBlocks) => {
    streams(researchRun(research, finalBlocks));
    await assert.rejects(
      curateTaskIntake(input, settings),
      (err: unknown) =>
        err instanceof EmptyAnswerError &&
        /^claude-sdk\/sonnet\b/.test(err.message) &&
        err.usage.outputTokens === 7,
    );
  },
);

test.each(researchTurns)(
  "a researched answer is the final turn's JSON, without commentary %s the tool call",
  async (_order, research) => {
    streams(
      researchRun(research, [
        { type: "thinking", thinking: "Enough context." },
        { type: "text", text: '{"title":"Curated task",' },
        { type: "text", text: '"description":"## Action\\n\\nDo it."}' },
      ]),
    );
    assert.deepEqual(await curateTaskIntake(input, settings), {
      title: "Curated task",
      description: "## Action\n\nDo it.",
    });
  },
);
