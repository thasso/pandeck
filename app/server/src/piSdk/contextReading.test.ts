/**
 * The pi context reading anchored on the provider's last count
 * (`contextReading.ts`), against pi's own reading on the same session.
 */
import assert from "node:assert/strict";
import {
  estimateTokens,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { anchoredContextTokens, piSessionStats } from "./contextReading.ts";

type Message = Parameters<SessionManager["appendMessage"]>[0];

const text = (chars: number) => "x".repeat(chars);

function user(chars: number): Message {
  return { role: "user", content: text(chars), timestamp: 0 } as Message;
}

function toolResult(chars: number): Message {
  return {
    role: "toolResult",
    toolCallId: "t1",
    toolName: "read",
    content: [{ type: "text", text: text(chars) }],
    isError: false,
    timestamp: 0,
  } as Message;
}

/** A reply whose provider counted `prompt` input tokens and wrote `output`. */
function reply(
  prompt: number,
  output: number,
  stopReason = "stop",
  chars = 40,
): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text: text(chars) }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "gpt-test",
    stopReason,
    timestamp: 0,
    usage: {
      input: 100,
      cacheRead: prompt - 100,
      cacheWrite: 0,
      output,
      totalTokens: prompt + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as Message;
}

function stats(manager: SessionManager, contextTokens: number | null) {
  return {
    sessionManager: manager,
    getSessionStats: () =>
      ({
        contextUsage: {
          tokens: contextTokens,
          contextWindow: 272_000,
          percent: null,
        },
      }) as never,
  };
}

test("without edits it is pi's reading: the last count plus what came after", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user(400));
  manager.appendMessage(reply(200_000, 500));
  const next = user(4_000);
  manager.appendMessage(next);
  assert.equal(
    anchoredContextTokens({ sessionManager: manager }),
    200_500 + estimateTokens(next as never),
  );
});

test("an edit after the count subtracts only what it removed, not the provider's number", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user(400));
  manager.appendMessage(reply(269_000, 300, "toolUse"));
  const result = toolResult(2_000);
  const resultId = manager.appendMessage(result);
  // The count that saw the result; then a cut-off call pi refuses, with its
  // result, both omitted from context after the fact.
  manager.appendMessage(reply(270_000, 16, "length"));
  const cutId = manager.appendMessage(reply(270_016, 16, "length"));
  const cutResultId = manager.appendMessage(toolResult(800));
  manager.appendContextEdit(cutId, null);
  manager.appendContextEdit(cutResultId, null);
  manager.appendContextEdit(resultId, {
    content: [{ type: "text", text: text(400) }],
  });
  // pi gives up on the count after an edit and estimates the whole context.
  const tokens = anchoredContextTokens({ sessionManager: manager });
  // The cut-off reply was the last count: its prompt side stands, its own
  // output is gone, and the shrunk result takes off what it lost.
  const shrunk =
    estimateTokens(result as never) -
    estimateTokens({
      ...result,
      content: [{ type: "text", text: text(400) }],
    } as never);
  assert.equal(tokens, 270_016 - shrunk);
});

test("an edit that shrinks the counted reply itself takes off what it removed", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user(400));
  // Signed reasoning a recovery drops, keeping the reply's text.
  const counted = {
    ...reply(200_000, 1_500, "stop", 400),
    content: [
      { type: "thinking", thinking: text(4_000), thinkingSignature: "sig" },
      { type: "text", text: text(400) },
    ],
  } as Message;
  const countedId = manager.appendMessage(counted);
  const kept = [{ type: "text" as const, text: text(400) }];
  manager.appendContextEdit(countedId, { content: kept });
  const failed = reply(0, 0, "error");
  manager.appendMessage(failed);
  const removed =
    estimateTokens(counted as never) -
    estimateTokens({ ...counted, content: kept } as never);
  assert.ok(removed > 900);
  assert.equal(
    anchoredContextTokens({ sessionManager: manager }),
    201_500 - removed + estimateTokens(failed as never),
  );
});

test("an errored or aborted reply is no count to anchor on", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user(400));
  manager.appendMessage(reply(150_000, 200));
  manager.appendMessage(user(400));
  manager.appendMessage(reply(0, 0, "error"));
  manager.appendMessage(reply(0, 0, "aborted"));
  assert.equal(
    anchoredContextTokens({ sessionManager: manager }),
    // Still in the projected context, so estimated like any later message.
    150_200 +
      estimateTokens(user(400) as never) +
      estimateTokens(reply(0, 0, "error") as never) +
      estimateTokens(reply(0, 0, "aborted") as never),
  );
});

test("with no count since the latest compaction pi's reading stands", () => {
  const manager = SessionManager.inMemory();
  const first = manager.appendMessage(user(400));
  manager.appendMessage(reply(200_000, 500));
  manager.appendCompaction("summary", first, 200_500);
  manager.appendMessage(user(400));
  assert.equal(anchoredContextTokens({ sessionManager: manager }), undefined);
  // pi reports an unknown context then, and the stats keep it.
  assert.equal(piSessionStats(stats(manager, null)).contextUsage?.tokens, null);
  manager.appendMessage(reply(9_000, 400));
  assert.equal(anchoredContextTokens({ sessionManager: manager }), 9_400);
});

test("the stats carry the anchored reading and its share of the window", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user(400));
  manager.appendMessage(reply(271_000, 0, "length"));
  manager.appendMessage(reply(0, 0, "error"));
  const usage = piSessionStats(stats(manager, 217_310)).contextUsage;
  const tokens = 271_000 + estimateTokens(reply(0, 0, "error") as never);
  assert.equal(usage?.tokens, tokens);
  assert.equal(usage?.contextWindow, 272_000);
  assert.equal(usage?.percent, (tokens / 272_000) * 100);
});

test("an edit to an extension's custom message before the count takes off what it removed", () => {
  const custom = (chars: number) => ({
    role: "custom",
    customType: "memo",
    content: text(chars),
    display: false,
    timestamp: 0,
  });
  for (const replacement of [null, { content: text(400) }]) {
    const manager = SessionManager.inMemory();
    manager.appendMessage(user(400));
    const memo = manager.appendCustomMessageEntry("memo", text(8_000), false);
    manager.appendMessage(reply(200_000, 500));
    manager.appendContextEdit(memo, replacement);
    const removed =
      estimateTokens(custom(8_000) as never) -
      (replacement ? estimateTokens(custom(400) as never) : 0);
    assert.ok(removed > 1_500);
    assert.equal(
      anchoredContextTokens({ sessionManager: manager }),
      200_500 - removed,
    );
  }
});

test("an edit to an entry compaction already summarized away changes nothing", () => {
  const manager = SessionManager.inMemory();
  const memo = manager.appendCustomMessageEntry("memo", text(8_000), false);
  const first = manager.appendMessage(user(400));
  manager.appendCompaction("summary", first, 200_500);
  manager.appendMessage(reply(9_000, 400));
  manager.appendContextEdit(memo, null);
  assert.equal(anchoredContextTokens({ sessionManager: manager }), 9_400);
});
