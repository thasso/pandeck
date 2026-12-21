import { describe, expect, it, vi } from "vitest";
import type { DisplayMessage } from "@assistant/shared";
import { mentionedPaUris, mentionedSessionIds } from "./transcriptMentions.ts";

/**
 * The scan the transcript's link references are narrowed against. Its failure
 * mode is a link that renders without its title, which nothing else catches —
 * so every Markdown-bearing field a row can render is asserted here by name.
 */

const SESSION_A = "11111111-2222-3333-4444-555555555555";
const SESSION_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function message(blocks: DisplayMessage["blocks"], id = "m1"): DisplayMessage {
  return { id, role: "assistant", blocks };
}

function textBlock(text: string) {
  return { kind: "text" as const, text };
}

function compactionBlock(summary: string) {
  return {
    kind: "compaction" as const,
    compaction: { tokensBefore: 100, summary },
  };
}

function countedText(text: string) {
  const read = vi.fn(() => text);
  return {
    read,
    block: {
      kind: "text" as const,
      get text() {
        return read();
      },
    },
  };
}

function expectMentions(
  messages: readonly DisplayMessage[],
  sessionIds: string[],
  paUris: string[],
) {
  expect(mentionedPaUris(messages)).toEqual(paUris);
  expect([...mentionedSessionIds(messages)]).toEqual(sessionIds);
}

describe("mentionedSessionIds", () => {
  it("reads a text block", () => {
    expect([
      ...mentionedSessionIds([message([textBlock(`see ${SESSION_A}`)])]),
    ]).toEqual([SESSION_A]);
  });

  it("reads a compaction summary, which renders Markdown with the same references", () => {
    expect([
      ...mentionedSessionIds([
        message([compactionBlock(`carried over from ${SESSION_B}`)]),
      ]),
    ]).toEqual([SESSION_B]);
  });

  it("matches case-insensitively, as the autolink's lookup does", () => {
    expect([
      ...mentionedSessionIds([
        message([textBlock(`see ${SESSION_A.toUpperCase()}`)]),
      ]),
    ]).toEqual([SESSION_A]);
  });

  it("is empty for a message that names none", () => {
    expect(
      mentionedSessionIds([message([textBlock("no ids here")])]).size,
    ).toBe(0);
  });
});

describe("mentionedPaUris", () => {
  it("reads both a text block and a compaction summary", () => {
    expect(
      mentionedPaUris([
        message([
          textBlock("see [](pa://task/42)"),
          compactionBlock("kept pa://project/pa"),
        ]),
      ]),
    ).toEqual(["pa://task/42", "pa://project/pa"]);
  });

  it("de-duplicates across blocks", () => {
    expect(
      mentionedPaUris([
        message([
          textBlock("pa://task/42"),
          compactionBlock("still pa://task/42"),
        ]),
      ]),
    ).toEqual(["pa://task/42"]);
  });

  it("keeps URI case, validation and first-occurrence order across all text blocks", () => {
    expectMentions(
      [
        message([
          textBlock(`${SESSION_B.toUpperCase()} [](pa://Task/42)`),
          compactionBlock(`pa://task/42, ${SESSION_A}`),
          textBlock(
            `${SESSION_B} pa://task/42 pa://knowledge/notes/my%20plan.md#intro. ` +
              "pa://task/bad/path pa://task/%ZZ PA://task/unmatched",
          ),
        ]),
        message([textBlock("pa://Task/42")], "m2"),
      ],
      [SESSION_B, SESSION_A],
      [
        "pa://Task/42",
        "pa://task/42",
        "pa://knowledge/notes/my%20plan.md#intro",
      ],
    );
  });
});

describe("transcript mention cache", () => {
  it("reads retained text blocks once across both callers and successive live tails", () => {
    const stable = countedText(`${SESSION_A} pa://task/42`);
    const empty = countedText("no references");
    const history = [message([stable.block]), message([empty.block], "m2")];
    const initialTail = countedText(
      `streaming ${SESSION_B.slice(0, -1)} pa://task/`,
    );
    const activeTail = countedText(`streaming ${SESSION_B} pa://task/99`);

    expectMentions(
      [...history, message([initialTail.block], "live")],
      [SESSION_A],
      ["pa://task/42"],
    );
    expectMentions(
      [...history, message([activeTail.block], "live")],
      [SESSION_A, SESSION_B],
      ["pa://task/42", "pa://task/99"],
    );
    for (const { read } of [stable, empty, initialTail, activeTail])
      expect(read).toHaveBeenCalledTimes(1);
  });

  it("merges in current history order after a prepend, same-id replacement, removal and session switch", () => {
    const current = message([textBlock(`${SESSION_A} pa://task/42`)]);
    const earlier = message(
      [compactionBlock(`${SESSION_B} pa://task/99`)],
      "earlier",
    );
    expectMentions([current], [SESSION_A], ["pa://task/42"]);
    expectMentions(
      [earlier, current],
      [SESSION_B, SESSION_A],
      ["pa://task/99", "pa://task/42"],
    );

    const edited = { ...current, blocks: [textBlock("pa://task/84")] };
    expectMentions(
      [earlier, edited],
      [SESSION_B],
      ["pa://task/99", "pa://task/84"],
    );
    expectMentions([edited], [], ["pa://task/84"]);
    const otherSession = message([textBlock(`${SESSION_B} pa://project/new`)]);
    expectMentions([otherSession], [SESSION_B], ["pa://project/new"]);
  });

  it("excludes peer prompt and thinking text and gives each caller its own result", () => {
    const rows = [
      message([
        textBlock(`${SESSION_A} pa://task/42`),
        { kind: "thinking", text: `${SESSION_B} pa://task/hidden` },
        {
          kind: "peerPrompt",
          peerPrompt: {
            direction: "received",
            messageKey: "peer",
            senderTitle: "Sender",
            message: `${SESSION_B} pa://task/peer`,
            responseRequested: false,
            state: "completed",
          },
        },
      ]),
    ];
    expectMentions(rows, [SESSION_A], ["pa://task/42"]);
    (mentionedSessionIds(rows) as Set<string>).clear();
    mentionedPaUris(rows).push("pa://task/added-by-caller");
    expectMentions(rows, [SESSION_A], ["pa://task/42"]);
  });
});
