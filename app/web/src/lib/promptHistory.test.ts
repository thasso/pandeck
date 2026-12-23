import { describe, expect, it } from "vitest";
import type { DisplayMessage } from "@assistant/shared";
import type { PromptOrigin } from "@assistant/shared/session";
import { VOICE_REPLY_HINT } from "./conversationText.ts";
import { promptHistoryOf } from "./promptHistory.ts";
import { suggestibleReplyId } from "./suggestPrompt.ts";

const say = (
  role: DisplayMessage["role"],
  text: string,
  more: Partial<DisplayMessage> = {},
): DisplayMessage => ({
  id: `${role}-${text}`,
  role,
  blocks: [{ kind: "text", text }],
  ...more,
});

describe("promptHistoryOf", () => {
  it("keeps only what the user typed, once per run of repeats", () => {
    const from = (promptOrigin: PromptOrigin) => ({ promptOrigin });
    expect(
      promptHistoryOf([
        say("user", "first"),
        say("assistant", "reply"),
        say("user", "peer", from({ kind: "agent", agentId: "other" })),
        say("user", "job done", from({ kind: "system" })),
        say("user", "again", from({ kind: "human" })),
        say("user", "again"),
        say("user", "  "),
        say("user", `spoken\n\n${VOICE_REPLY_HINT}`),
      ]),
    ).toEqual(["first", "again", "spoken"]);
  });

  it("escapes a leading slash that was text, and keeps a skill's", () => {
    expect(
      promptHistoryOf([
        say("user", "/commit"),
        say("user", "/review the parser", { skillCommand: "review" }),
        say("user", "//two"),
      ]),
    ).toEqual(["//commit", "/review the parser", "///two"]);
  });
});

describe("suggestibleReplyId", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const recent = { createdAt: "2026-01-01T11:59:00Z" };

  it("names a recent finished reply", () => {
    expect(suggestibleReplyId([say("assistant", "a", recent)], now)).toBe(
      "assistant-a",
    );
  });

  it.each([
    ["a prompt is last", say("user", "a", recent)],
    [
      "the reply streams",
      say("assistant", "a", { ...recent, streaming: true }),
    ],
    ["it failed", say("assistant", "a", { ...recent, error: "limit" })],
    [
      "it was stopped",
      say("assistant", "a", { ...recent, stopReason: "aborted" }),
    ],
    ["it is old", say("assistant", "a", { createdAt: "2026-01-01T09:00:00Z" })],
    ["it is undated", say("assistant", "a")],
    ["it says nothing", say("assistant", " ", recent)],
  ])("names none when %s", (_why, last) => {
    expect(suggestibleReplyId([last], now)).toBeUndefined();
  });
});
