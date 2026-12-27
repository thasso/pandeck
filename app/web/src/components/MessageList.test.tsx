// @vitest-environment jsdom
import { act, useCallback, useState } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppearanceSettings, DisplayMessage } from "@assistant/shared";
import type { ClientTimelineEntry } from "@assistant/shared/runtime";
import type {
  GithubActionsRunConclusion,
  GithubReviewEventRef,
  GithubReviewThreadReplyEventRef,
} from "@assistant/shared/watches";
import type { TurnStatsSeed } from "@assistant/shared/turnStats";
import type { PromptQueueState } from "../hooks/useAssistant.ts";
import type {
  NewPendingChatComment,
  PendingChatCommentsController,
} from "../hooks/usePendingChatComments.ts";
import { placeCardRows } from "@assistant/shared/cardPlacement";
import { mount } from "../test/mount.tsx";
import { chatToolCommentTargets, MessageList } from "./MessageList.tsx";
import type { TranscriptViewPrefs } from "./transcriptView.ts";

describe("MessageList chat comments", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  let root: Root;
  let container: HTMLDivElement;
  let comments: PendingChatCommentsController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
    comments = {
      comments: [],
      activeCommentId: null,
      add: vi.fn(() => true),
      update: vi.fn(async () => ({ status: "saved" as const })),
      remove: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
    };
  });

  afterEach(() => {
    // Unmount before removing the popovers React portaled into the body.
    act(() => root.unmount());
    document.body
      .querySelectorAll("[data-popover-panel]")
      .forEach((node) => node.remove());
    window.getSelection()?.removeAllRanges();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function CommentBridge({
    messages,
    sessionId,
    timeline,
  }: {
    messages: DisplayMessage[];
    sessionId: string;
    timeline?: ClientTimelineEntry[] | undefined;
  }) {
    const [selection, setSelection] = useState<{
      quote: string;
      onComment: () => void;
    } | null>(null);
    const [draft, setDraft] = useState<Omit<
      NewPendingChatComment,
      "body"
    > | null>(null);
    const [body, setBody] = useState("");
    const changeDraft = useCallback(
      (next: Omit<NewPendingChatComment, "body"> | null) => {
        setDraft(next);
        if (!next) setBody("");
      },
      [],
    );
    return (
      <>
        <MessageList
          sessionId={sessionId}
          messages={messages}
          timeline={timeline}
          view={view}
          chatComments={comments}
          commentDraft={draft}
          onCommentDraftChange={changeDraft}
          onCommentSelectionChange={setSelection}
        />
        {selection ? (
          <div data-comment-bar>
            <button
              onPointerDown={(event) => event.preventDefault()}
              onClick={selection.onComment}
            >
              Comment on “{selection.quote}”
            </button>
          </div>
        ) : null}
        {draft ? (
          <div data-comment-bar>
            <span>Comment on “{draft.quote}”</span>
            <textarea
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
            <button
              onClick={() => {
                comments.add({ ...draft, body });
                setDraft(null);
                setBody("");
              }}
            >
              Attach comment
            </button>
          </div>
        ) : null}
      </>
    );
  }

  function render(
    messages: DisplayMessage[],
    options: {
      sessionId?: string;
      timeline?: ClientTimelineEntry[];
    } = {},
  ) {
    const dated = messages.map((message, index) => ({
      ...message,
      createdAt:
        message.createdAt ??
        new Date(Date.UTC(2026, 7, 20, 14, index, 0)).toISOString(),
    }));
    act(() =>
      root.render(
        <CommentBridge
          sessionId={options.sessionId ?? "s1"}
          messages={dated}
          timeline={options.timeline}
        />,
      ),
    );
  }

  function textNodeContaining(value: string): Text {
    const walker = document.createTreeWalker(container, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (node.textContent?.includes(value)) return node as Text;
    throw new Error(`Text node not found: ${value}`);
  }

  async function capture(range: Range) {
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await act(async () => vi.advanceTimersByTime(150));
  }

  describe("transcript chat comments", () => {
    it("does not scan or observe streaming DOM when no comments are pending", () => {
      let observerCount = 0;
      vi.stubGlobal(
        "MutationObserver",
        class {
          constructor() {
            observerCount += 1;
          }
          observe(): void {}
          disconnect(): void {}
          takeRecords(): MutationRecord[] {
            return [];
          }
        },
      );
      const queryAll = vi.spyOn(Element.prototype, "querySelectorAll");

      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [{ kind: "text", text: "A steady-state response" }],
        },
      ]);

      expect(observerCount).toBe(0);
      expect(queryAll).not.toHaveBeenCalledWith("[data-chat-comment-target]");
    });

    it("captures an assistant text block and attaches the composed body", async () => {
      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [{ kind: "text", text: "Before selected passage after." }],
        },
      ]);
      const text = textNodeContaining("Before selected");
      const range = document.createRange();
      range.setStart(text, 7);
      range.setEnd(text, 23);
      await capture(range);

      const action = container.querySelector<HTMLButtonElement>(
        "[data-comment-bar] button",
      )!;
      expect(action.textContent).toContain("selected passage");
      act(() => action.click());
      expect(container.textContent).toContain("Attach comment");

      const editor = container.querySelector<HTMLTextAreaElement>(
        "[data-comment-bar] textarea",
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(editor, "Clarify this");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const attach = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Attach comment",
      )!;
      act(() => attach.click());

      expect(comments.add).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s1",
          entryId: "entry-a",
          blockIndex: 0,
          quote: "selected passage",
          body: "Clarify this",
          transcriptPosition: {
            rowCreatedAt: "2026-08-20T14:00:00.000Z",
            rowId: "entry-a",
            blockIndex: 0,
          },
        }),
      );
    });

    it.each([
      { lastCreatedAt: "2026-08-20T14:02:00.000Z" },
      { lastCreatedAt: undefined },
    ])(
      "reads the current last matching row's timestamp on action: $lastCreatedAt",
      async ({ lastCreatedAt }) => {
        const message: DisplayMessage = {
          id: "entry-a",
          role: "assistant",
          createdAt: "2026-08-20T14:00:00.000Z",
          blocks: [{ kind: "text", text: "Selected passage" }],
        };
        act(() =>
          root.render(<CommentBridge sessionId="s1" messages={[message]} />),
        );
        const range = document.createRange();
        range.selectNodeContents(textNodeContaining("Selected passage"));
        await capture(range);

        // A newer matching row may not be visible. The old timestamp map still
        // took its value, including when it was missing.
        const hiddenDuplicate: DisplayMessage = {
          id: message.id,
          role: "assistant",
          blocks: [{ kind: "thinking", text: "Hidden" }],
        };
        const readTimestamp = vi.fn(() => lastCreatedAt);
        Object.defineProperty(hiddenDuplicate, "createdAt", {
          get: readTimestamp,
        });
        act(() =>
          root.render(
            <CommentBridge
              sessionId="s1"
              messages={[message, hiddenDuplicate]}
            />,
          ),
        );
        expect(readTimestamp).not.toHaveBeenCalled();
        act(() =>
          container
            .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
            .click(),
        );
        expect(readTimestamp).toHaveBeenCalledTimes(1);

        const attach = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Attach comment",
        );
        if (lastCreatedAt === undefined) {
          expect(attach).toBeUndefined();
          expect(comments.add).not.toHaveBeenCalled();
        } else {
          act(() => attach!.click());
          expect(comments.add).toHaveBeenCalledWith(
            expect.objectContaining({
              entryCreatedAt: lastCreatedAt,
              transcriptPosition: {
                rowCreatedAt: lastCreatedAt,
                rowId: message.id,
                blockIndex: 0,
              },
            }),
          );
        }
      },
    );

    it("captures again after comment mode closes", async () => {
      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [
            {
              kind: "text",
              text: "First selected passage, then another passage.",
            },
          ],
        },
      ]);
      const text = textNodeContaining("First selected");
      const first = document.createRange();
      first.setStart(text, 6);
      first.setEnd(text, 22);
      await capture(first);
      act(() =>
        container
          .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
          .click(),
      );
      // Closing the bridge's comment mode follows the same null draft transition
      // as Composer attach/cancel and must release useSelectionAnchor's hold.
      act(() =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Attach comment")!
          .click(),
      );

      const second = document.createRange();
      second.setStart(text, 29);
      second.setEnd(text, 44);
      await capture(second);
      expect(
        container.querySelector("[data-comment-bar]")?.textContent,
      ).toContain("another passage");
    });

    it("clamps a cross-message selection to the block containing its start", async () => {
      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [{ kind: "text", text: "Start here and finish." }],
        },
        {
          id: "entry-b",
          role: "assistant",
          blocks: [{ kind: "text", text: "Do not include this." }],
        },
      ]);
      const first = textNodeContaining("Start here");
      const second = textNodeContaining("Do not include");
      const range = document.createRange();
      range.setStart(first, 6);
      range.setEnd(second, 7);
      await capture(range);
      act(() =>
        container
          .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
          .click(),
      );

      expect(
        container.querySelector("[data-comment-bar]")?.textContent,
      ).toContain("here and finish.");
      expect(
        container.querySelector("[data-comment-bar]")?.textContent,
      ).not.toContain("Do not include");
    });

    it("uses the drag origin when a cross-message selection runs backwards", async () => {
      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [{ kind: "text", text: "Do not use this beginning." }],
        },
        {
          id: "entry-b",
          role: "assistant",
          blocks: [
            { kind: "text", text: "Finish here in the second message." },
          ],
        },
      ]);
      const first = textNodeContaining("Do not use");
      const second = textNodeContaining("Finish here");
      const selection = window.getSelection()!;
      selection.setBaseAndExtent(second, 11, first, 7);
      document.dispatchEvent(new Event("selectionchange"));
      await act(async () => vi.advanceTimersByTime(150));
      act(() =>
        container
          .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
          .click(),
      );

      expect(
        container.querySelector("[data-comment-bar]")?.textContent,
      ).toContain("Finish here");
      expect(
        container.querySelector("[data-comment-bar]")?.textContent,
      ).not.toContain("Do not use");
    });

    it("uses one rendered row/block coordinate for mixed text and tool targets", () => {
      render(
        [
          {
            id: "assistant-entry",
            role: "assistant",
            createdAt: "2026-08-20T14:31:00.000Z",
            blocks: [
              { kind: "text", text: "Opening text" },
              {
                kind: "tool",
                toolId: "tc1",
                name: "read",
                args: {},
                output: "tool body",
                isError: false,
                done: true,
              },
              { kind: "text", text: "Final text" },
            ],
          },
        ],
        {
          timeline: [
            {
              id: "assistant-entry",
              seq: 10,
              createdAt: "2026-08-20T14:31:00.000Z",
              type: "message",
              role: "assistant",
              content: [
                { type: "text", text: "Opening text" },
                {
                  type: "toolCall",
                  toolCallId: "tc1",
                  name: "read",
                  input: {},
                },
                { type: "text", text: "Final text" },
              ],
            },
            {
              id: "tool-result",
              seq: 11,
              createdAt: "2026-08-20T14:31:01.000Z",
              type: "message",
              role: "toolResult",
              toolCallId: "tc1",
              content: [{ type: "text", text: "tool body" }],
            },
          ] as ClientTimelineEntry[],
        },
      );

      const targets = Array.from(
        container.querySelectorAll<HTMLElement>(
          "[data-chat-comment-target], [data-chat-comment-named-target]",
        ),
      );
      expect(
        targets.map((target) => ({
          entryId: target.dataset.chatEntryId,
          anchorBlock: Number(target.dataset.chatBlockIndex),
          renderedBlock: Number(
            target.closest<HTMLElement>("[data-chat-render-block-index]")
              ?.dataset.chatRenderBlockIndex,
          ),
        })),
      ).toEqual([
        { entryId: "assistant-entry", anchorBlock: 0, renderedBlock: 0 },
        { entryId: "tool-result", anchorBlock: 0, renderedBlock: 1 },
        { entryId: "assistant-entry", anchorBlock: 2, renderedBlock: 2 },
      ]);
    });

    it("keeps entry coordinates on a turn split around a card", () => {
      const entry: DisplayMessage = {
        id: "assistant-entry",
        role: "assistant",
        createdAt: "2026-08-20T14:31:00.000Z",
        blocks: [
          { kind: "text", text: "Opening text" },
          {
            kind: "tool",
            toolId: "tc1",
            name: "read",
            args: {},
            output: "tool body",
            isError: false,
            done: true,
          },
          { kind: "text", text: "Final text" },
        ],
      };
      const card: DisplayMessage = {
        id: "pull-request-card-p1",
        role: "assistant",
        createdAt: "2026-08-20T14:30:30.000Z",
        blocks: [
          {
            kind: "pullRequest",
            pullRequest: {
              renderKind: "pullRequest",
              id: "p1",
              sessionId: "s1",
              status: "open",
              createdAt: Date.parse("2026-08-20T14:30:30.000Z"),
              updatedAt: Date.parse("2026-08-20T14:30:30.000Z"),
              sourceToolCallId: "tc1",
              title: "Ship it",
              headBranch: "feature",
              baseBranch: "main",
              warnings: [],
            },
          },
        ],
      };
      render(placeCardRows([entry], [card]), {
        timeline: [
          {
            id: "assistant-entry",
            seq: 10,
            createdAt: "2026-08-20T14:31:00.000Z",
            type: "message",
            role: "assistant",
            content: [
              { type: "text", text: "Opening text" },
              { type: "toolCall", toolCallId: "tc1", name: "read", input: {} },
              { type: "text", text: "Final text" },
            ],
          },
          {
            id: "tool-result",
            seq: 11,
            createdAt: "2026-08-20T14:31:01.000Z",
            type: "message",
            role: "toolResult",
            toolCallId: "tc1",
            content: [{ type: "text", text: "tool body" }],
          },
        ] as ClientTimelineEntry[],
      });

      const targets = Array.from(
        container.querySelectorAll<HTMLElement>(
          "[data-chat-comment-target], [data-chat-comment-named-target]",
        ),
      );
      expect(
        targets.map((target) => ({
          row: target.closest<HTMLElement>("[data-message-id]")?.dataset
            .messageId,
          entryId: target.dataset.chatEntryId,
          anchorBlock: Number(target.dataset.chatBlockIndex),
        })),
      ).toEqual([
        { row: "assistant-entry", entryId: "assistant-entry", anchorBlock: 0 },
        { row: "assistant-entry", entryId: "tool-result", anchorBlock: 0 },
        {
          row: "assistant-entry~tc1",
          entryId: "assistant-entry",
          anchorBlock: 2,
        },
      ]);
    });

    it("uses the same row coordinate before and after timeline hydration", async () => {
      const messages: DisplayMessage[] = [
        {
          id: "entry-a",
          role: "assistant",
          createdAt: "2026-08-20T14:31:00.000Z",
          blocks: [{ kind: "text", text: "Before hydration" }],
        },
        {
          id: "entry-b",
          role: "assistant",
          createdAt: "2026-08-20T14:32:00.000Z",
          blocks: [{ kind: "text", text: "After hydration" }],
        },
      ];
      const submitEditor = () => {
        expect(container.textContent).toContain("Attach comment");
        const editor = container.querySelector<HTMLTextAreaElement>(
          "[data-comment-bar] textarea",
        )!;
        act(() => {
          Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value",
          )?.set?.call(editor, "Comment");
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        act(() =>
          [...container.querySelectorAll("button")]
            .find((button) => button.textContent === "Attach comment")!
            .click(),
        );
      };

      render(messages);
      const beforeText = textNodeContaining("Before hydration");
      const beforeRange = document.createRange();
      beforeRange.selectNodeContents(beforeText);
      await capture(beforeRange);
      act(() =>
        container
          .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
          .click(),
      );
      submitEditor();
      const timeline = messages.map((message, index) => ({
        id: message.id,
        seq: 100 + index,
        createdAt: message.createdAt!,
        type: "message" as const,
        role: "assistant" as const,
        content: [
          {
            type: "text" as const,
            text:
              message.blocks[0]?.kind === "text" ? message.blocks[0].text : "",
          },
        ],
      }));
      render(messages, { timeline });
      const afterRow = Array.from(
        container.querySelectorAll<HTMLElement>("[data-message-id]"),
      ).find((row) => row.dataset.messageId === "entry-b")!;
      act(() =>
        afterRow
          .querySelector<HTMLButtonElement>(
            'button[title="More message actions"]',
          )!
          .click(),
      );
      const namedAction = [
        ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].find((button) =>
        button.textContent?.includes("Comment on this message"),
      )!;
      act(() => namedAction.click());
      submitEditor();

      const calls = vi.mocked(comments.add).mock.calls;
      expect(calls[0]?.[0].transcriptPosition).toEqual({
        rowCreatedAt: "2026-08-20T14:31:00.000Z",
        rowId: "entry-a",
        blockIndex: 0,
      });
      expect(calls[1]?.[0].transcriptPosition).toEqual({
        rowCreatedAt: "2026-08-20T14:32:00.000Z",
        rowId: "entry-b",
        blockIndex: 0,
      });
    });

    it("does not expose optimistic prompt rows as session comment targets", async () => {
      render([
        {
          id: "creq-optimistic",
          role: "user",
          blocks: [{ kind: "text", text: "Optimistic prompt" }],
        },
      ]);

      expect(container.querySelector("[data-chat-comment-target]")).toBeNull();
      expect(
        container.querySelector('button[title="More message actions"]'),
      ).toBeNull();
      const text = textNodeContaining("Optimistic prompt");
      const range = document.createRange();
      range.selectNodeContents(text);
      await capture(range);
      container
        .querySelector<HTMLButtonElement>("[data-comment-bar] button")
        ?.click();
      expect(comments.add).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Attach comment");
    });

    it("closes an in-progress comment editor when the session changes", async () => {
      render([
        {
          id: "entry-a",
          role: "assistant",
          blocks: [{ kind: "text", text: "Session A passage" }],
        },
      ]);
      const text = textNodeContaining("Session A passage");
      const range = document.createRange();
      range.selectNodeContents(text);
      await capture(range);
      act(() =>
        container
          .querySelector<HTMLButtonElement>("[data-comment-bar] button")!
          .click(),
      );
      expect(container.textContent).toContain("Attach comment");

      render(
        [
          {
            id: "entry-b",
            role: "assistant",
            blocks: [{ kind: "text", text: "Session B passage" }],
          },
        ],
        { sessionId: "s2" },
      );

      expect(container.textContent).not.toContain("Attach comment");
      expect(comments.add).not.toHaveBeenCalled();
    });

    it("offers the named message action when selection is awkward", () => {
      render([
        {
          id: "entry-u",
          role: "user",
          blocks: [{ kind: "text", text: "A previous prompt" }],
        },
      ]);
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            'button[title="More message actions"]',
          )!
          .click(),
      );
      const named = [
        ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].find((button) =>
        button.textContent?.includes("Comment on this message"),
      )!;
      act(() => named.click());
      expect(container.textContent).toContain("Comment on “A previous prompt”");
    });
  });

  describe("chatToolCommentTargets", () => {
    it("maps a rendered tool block to its separate tool-result entry", () => {
      const timeline = [
        {
          id: "assistant-entry",
          seq: 1,
          createdAt: "2026-08-20T14:31:00.000Z",
          type: "message",
          role: "assistant",
          content: [
            { type: "thinking", text: "hmm" },
            { type: "toolCall", toolCallId: "tc1", name: "read", input: {} },
          ],
        },
        {
          id: "result-entry",
          seq: 2,
          createdAt: "2026-08-20T14:32:00.000Z",
          type: "message",
          role: "toolResult",
          toolCallId: "tc1",
          content: [{ type: "text", text: "rendered body" }],
        },
      ] as ClientTimelineEntry[];

      const projection = chatToolCommentTargets(timeline);
      expect(
        projection.targetsByMessage.get("assistant-entry")?.get(1),
      ).toEqual({
        entryId: "result-entry",
        blockIndex: 0,
      });
    });
  });
});

/**
 * The fork-boundary marker: a forked session shows its inherited prefix, and one
 * quiet rule says where that prefix ends and links back to the session it came
 * from.
 *
 * Without it the copied rows are indistinguishable from this session's own work
 * — the reader sees a conversation that never happened here and no way back to
 * where it did.
 */
describe("fork boundary marker", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  const inherited = (id: string, text: string): DisplayMessage => ({
    id,
    role: id.startsWith("u") ? "user" : "assistant",
    blocks: [{ kind: "text", text }],
    inheritedFrom: { sessionId: "parent-1", entryId: id },
  });

  const own = (id: string, text: string): DisplayMessage => ({
    id,
    role: id.startsWith("u") ? "user" : "assistant",
    blocks: [{ kind: "text", text }],
  });

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function render(props: {
    messages: DisplayMessage[];
    forkBoundary?: { parentTitle: string; onOpen: () => void };
  }) {
    act(() =>
      root.render(
        <MessageList
          sessionId="s1"
          messages={props.messages}
          view={view}
          {...(props.forkBoundary ? { forkBoundary: props.forkBoundary } : {})}
        />,
      ),
    );
  }

  /** The row ids in render order, with the marker in its place. */
  function layout(): string[] {
    return [
      ...container.querySelectorAll("[data-message-id], [data-fork-boundary]"),
    ].map((el) =>
      el.hasAttribute("data-fork-boundary")
        ? "«boundary»"
        : (el.getAttribute("data-message-id") ?? ""),
    );
  }

  it("draws one marker after the last inherited row", () => {
    const onOpen = vi.fn();
    render({
      messages: [
        inherited("u1", "parent prompt"),
        inherited("a1", "parent answer"),
        own("u2", "my prompt"),
        own("a2", "my answer"),
      ],
      forkBoundary: { parentTitle: "Parent chat", onOpen },
    });

    expect(layout()).toEqual(["u1", "a1", "«boundary»", "u2", "a2"]);
    const marker = container.querySelector("[data-fork-boundary] button")!;
    expect(marker.textContent).toContain("Forked from Parent chat");

    act(() => (marker as HTMLButtonElement).click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("draws it at the very end when nothing has been added yet", () => {
    // The state right after forking: the child holds only what it inherited, so
    // the boundary is the bottom of the transcript.
    render({
      messages: [inherited("u1", "parent prompt")],
      forkBoundary: { parentTitle: "Parent chat", onOpen: vi.fn() },
    });
    expect(layout()).toEqual(["u1", "«boundary»"]);
  });

  it("draws nothing in a session that is not a fork", () => {
    render({ messages: [own("u1", "hello"), own("a1", "hi")] });
    expect(layout()).toEqual(["u1", "a1"]);
  });

  it("stays hidden when the window opens past the inherited prefix", () => {
    // A long fork renders a bounded window of recent rows; with no inherited row
    // on screen there is nothing for the marker to sit under, and drawing it at
    // the top would claim the wrong rows came from the parent.
    render({
      messages: [own("u2", "my prompt"), own("a2", "my answer")],
      forkBoundary: { parentTitle: "Parent chat", onOpen: vi.fn() },
    });
    expect(layout()).toEqual(["u2", "a2"]);
  });
});

/**
 * A message sent while a turn was running says how it reached the model: a
 * steer where the turn read it, a follow-up as having come after the reply, so
 * the transcript never implies the model saw it before answering.
 */
describe("MessageList prompt delivery", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const user = (
    id: string,
    text: string,
    promptDelivery?: DisplayMessage["promptDelivery"],
  ): DisplayMessage => ({
    id,
    role: "user",
    blocks: [{ kind: "text", text }],
    ...(promptDelivery ? { promptDelivery } : {}),
  });

  function rowText(id: string): string {
    return (
      container.querySelector(`[data-message-id="${id}"]`)?.textContent ?? ""
    );
  }

  it("labels steers and follow-ups, and leaves ordinary prompts alone", () => {
    act(() =>
      root.render(
        <MessageList
          sessionId="s"
          view={view}
          messages={[
            user("u1", "fix the test"),
            user("u2", "check the lock key", "steer"),
            user("u3", "add a regression test", "followUp"),
          ]}
        />,
      ),
    );
    expect(rowText("u1")).not.toMatch(/Steered|after the reply/);
    expect(rowText("u2")).toContain("Steered");
    expect(rowText("u3")).toContain("Arrived after the reply");
  });

  // A row revealed only on hover hides what a turn offers, and is no tap
  // target at all on a device without hover.
  it("always shows message actions, whatever the pointer", () => {
    act(() =>
      root.render(
        <MessageList
          sessionId="s"
          view={view}
          messages={[user("u1", "fix the test")]}
        />,
      ),
    );
    const bar = container
      .querySelector('[data-message-id="u1"] [aria-label="Copy message text"]')
      ?.closest("div");
    expect(bar).toBeTruthy();
    expect(bar?.className).not.toContain("opacity-0");
  });

  // A saved prompt's image is kept by attachment id only (no bytes, no URL), so
  // after a reload the picture comes from the session's attachment store.
  it("loads a by-reference prompt image from the session attachment store", () => {
    act(() =>
      root.render(
        <MessageList
          sessionId="s 1"
          view={view}
          messages={[
            {
              id: "u1",
              role: "user",
              blocks: [
                {
                  kind: "attachment",
                  attachment: {
                    id: "1700000000000-abc",
                    name: "shot.png",
                    mimeType: "image/png",
                    size: 2048,
                  },
                },
                {
                  kind: "attachment",
                  attachment: {
                    id: "att-pdf",
                    name: "report.pdf",
                    mimeType: "application/pdf",
                    size: 4096,
                  },
                },
              ],
            },
          ]}
        />,
      ),
    );
    const images = container.querySelectorAll<HTMLImageElement>(
      '[data-message-id="u1"] img',
    );
    expect(images).toHaveLength(1);
    expect(images[0]!.getAttribute("src")).toContain(
      "/api/session-attachment/s%201/1700000000000-abc",
    );
    // The name and size are the tile's accessible name, not text under it.
    expect(
      container.querySelector(
        '[data-message-id="u1"] [aria-label="Open shot.png · 2 KB"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-message-id="u1"] [aria-label="report.pdf · 4 KB"]',
      ),
    ).not.toBeNull();

    // A picture the server cannot answer falls back to the file tile, still
    // named, not to a broken image that opens an empty lightbox.
    act(() => {
      images[0]!.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector('[data-message-id="u1"] img')).toBeNull();
    expect(
      container.querySelector(
        '[data-message-id="u1"] [aria-label="shot.png · 2 KB"]',
      ),
    ).not.toBeNull();
  });

  it("loads an inherited prompt image from its originating session attachment store", () => {
    act(() =>
      root.render(
        <MessageList
          sessionId="child-session"
          view={view}
          messages={[
            {
              id: "inherited-prompt",
              role: "user",
              inheritedFrom: {
                sessionId: "parent-session",
                entryId: "original-prompt",
              },
              blocks: [
                {
                  kind: "attachment",
                  attachment: {
                    id: "1700000000000-inherited",
                    name: "inherited.png",
                    mimeType: "image/png",
                    size: 1024,
                  },
                },
              ],
            },
          ]}
        />,
      ),
    );

    const image = container.querySelector<HTMLImageElement>(
      '[data-message-id="inherited-prompt"] img',
    );
    expect(image?.getAttribute("src")).toContain(
      "/api/session-attachment/parent-session/1700000000000-inherited",
    );
    expect(image?.getAttribute("src")).not.toContain("child-session");
  });
});

describe("MessageList prompt origins", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function render(
    message: DisplayMessage,
    onOpenBackgroundWork?: (taskId: string) => void,
    onOpenSchedule?: (scheduleId: string) => void,
  ): void {
    act(() =>
      root.render(
        <MessageList
          sessionId="session-1"
          messages={[message]}
          view={view}
          {...(onOpenBackgroundWork ? { onOpenBackgroundWork } : {})}
          {...(onOpenSchedule ? { onOpenSchedule } : {})}
        />,
      ),
    );
  }

  function originChip(promptOrigin: DisplayMessage["promptOrigin"]) {
    render({
      id: "provider-turn",
      role: "assistant",
      ...(promptOrigin ? { promptOrigin } : {}),
      blocks: [{ kind: "text", text: "Background work finished." }],
    });
    expect(container.textContent).toContain("Background work finished.");
    const chip = container.querySelector<HTMLElement>('[class*="group/badge"]');
    return { text: chip?.textContent, title: chip?.title };
  }

  it("names the background job that started a provider turn, never its id", () => {
    const title = "Score CVVDP and BusterNet on the plateau run";
    expect(
      originChip({
        kind: "system",
        source: "claude-background:item-1",
        label: title,
      }),
    ).toEqual({
      text: `Background job · ${title}`,
      // The chip truncates on a phone; hover keeps the whole title.
      title: `Background job · ${title}`,
    });
    expect(container.textContent).not.toContain("item-1");
  });

  it("says how many jobs might have started a turn it cannot attribute", () => {
    expect(
      originChip({
        kind: "system",
        source: "claude-background",
        label: "3 running",
      }).text,
    ).toBe("Background jobs · 3 running");
    // A row recorded before labels existed still reads as words.
    expect(
      originChip({ kind: "system", source: "claude-background:item-1" }).text,
    ).toBe("Background job");
  });

  it("turns other system source ids into words", () => {
    expect(originChip({ kind: "system", source: "worktree-merge" }).text).toBe(
      "System prompt · Worktree merge",
    );
    expect(originChip({ kind: "system", source: "spawn-hand-back" }).text).toBe(
      "System prompt · Peer hand-back",
    );
  });

  it("labels a Slack Watch turn and only links valid reply locators from its origin", () => {
    const reply = {
      kind: "slackThreadReply",
      channelId: "C123",
      threadTs: "1717426730.000001",
      ts: "1717426730.000002",
      userId: "U123",
    } as const;
    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Assess the reply." }],
      promptOrigin: {
        kind: "watch",
        watchId: "w1",
        eventId: "b1",
        name: "Thread response",
        count: 2,
        replies: [reply, { ...reply, channelId: "https://untrusted.test" }],
      },
    });
    const row = [...container.querySelectorAll("button")].find((button) =>
      button
        .getAttribute("aria-label")
        ?.startsWith("Slack Watch: Thread response:"),
    )!;
    expect(row).toBeDefined();
    act(() => row.click());
    expect(container.textContent).toContain("2 Slack replies matched");
    expect(
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      ),
    ).toEqual([
      "https://app.slack.com/archives/C123/p1717426730000002?thread_ts=1717426730.000001&cid=C123",
    ]);
  });

  it("labels a GitHub Watch turn and links only a valid pull request locator", () => {
    const pullRequest = {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "merged",
      current: false,
    } as const;
    const origin = {
      kind: "watch",
      watchId: "w1",
      eventId: "b1",
      name: "Release merge",
      count: 1,
      pullRequest,
    } as const;
    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Start the release notes." }],
      promptOrigin: origin,
    });
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub Watch: Release merge:"),
      );
    expect(row()).toBeDefined();
    act(() => row()!.click());
    expect(container.textContent).toContain("Pull request observed");
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    expect(links()).toEqual(["https://github.com/acme/web/pull/7"]);

    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Start the release notes." }],
      promptOrigin: {
        ...origin,
        pullRequest: { ...pullRequest, repo: "https://untrusted.test/x" },
      },
    });
    if (!container.textContent?.includes("Pull request observed"))
      act(() => row()!.click());
    expect(links()).toEqual([]);
  });

  it("links a head change turn's commits and drops a malformed one", () => {
    const previousHeadSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const pullRequest = {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "headChanged",
      current: false,
      previousHeadSha,
      headSha,
    } as const;
    const origin = {
      kind: "watch",
      watchId: "w1",
      eventId: "b1",
      name: "Head moves",
      count: 1,
      pullRequest,
    } as const;
    const turn = (promptOrigin: unknown) =>
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Rerun the review." }],
        promptOrigin: promptOrigin as typeof origin,
      });
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub Watch: Head moves:"),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    turn(origin);
    act(() => row()!.click());
    expect(container.textContent).toContain("Head commit changed");
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7",
      `https://github.com/acme/web/commit/${previousHeadSha}`,
      `https://github.com/acme/web/commit/${headSha}`,
    ]);

    turn({
      ...origin,
      pullRequest: {
        ...pullRequest,
        event: "conflict",
        previousHeadSha: undefined,
      },
    });
    if (!container.textContent?.includes("Pull request observed"))
      act(() => row()!.click());
    expect(container.textContent).toContain("Merge conflict");
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7",
      `https://github.com/acme/web/commit/${headSha}`,
    ]);

    for (const bad of [
      { ...pullRequest, headSha: "javascript:alert(1)" },
      { ...pullRequest, event: { toString: 0 } },
      { ...pullRequest, event: ["conflict"] },
      { ...pullRequest, event: ["headChanged"] },
    ]) {
      turn({ ...origin, pullRequest: bad });
      if (!container.textContent?.includes("Pull request observed"))
        act(() => row()!.click());
      expect(container.textContent).toContain("Pull request observed");
      expect(links()).toEqual([]);
    }
  });

  it("labels a GitHub CI Watch turn and links only a valid observed commit", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const ci = {
      kind: "githubCi",
      repo: "acme/web",
      number: 7,
      sha,
      event: "completed",
      outcome: "failure",
      current: true,
    } as const;
    const origin = {
      kind: "watch",
      watchId: "w1",
      eventId: "b1",
      name: "CI done",
      count: 1,
      ci,
    } as const;
    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Look at the failing job." }],
      promptOrigin: origin,
    });
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub CI Watch: CI done:"),
      );
    expect(row()).toBeDefined();
    act(() => row()!.click());
    expect(container.textContent).toContain("CI observed");
    expect(container.textContent).toContain(
      "Finished with a failure at 0123456789ab (when created)",
    );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    expect(links()).toEqual([
      `https://github.com/acme/web/commit/${sha}`,
      "https://github.com/acme/web/pull/7",
    ]);

    for (const bad of [
      { ...ci, sha: "main" },
      { ...ci, repo: "https://untrusted.test/x" },
      { ...ci, outcome: "pending" },
    ]) {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Look at the failing job." }],
        promptOrigin: { ...origin, ci: bad as unknown as typeof ci },
      });
      if (!container.textContent?.includes("CI observed"))
        act(() => row()!.click());
      expect(links()).toEqual([]);
    }
  });

  it("labels a GitHub review Watch turn with its count and links only valid review anchors", () => {
    const ref: GithubReviewEventRef = {
      kind: "githubPullRequestReview",
      repo: "acme/web",
      number: 7,
      reviewId: 3_520_011_234,
      verdict: "approved",
      submittedAtMs: 1_700_000_000_000,
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Approvals",
      count: 2,
      reviews: [
        ref,
        { ...ref, reviewId: 9, verdict: "changesRequested" as const },
      ],
    };
    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Merge once approved." }],
      promptOrigin: origin,
    });
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub review Watch: Approvals:"),
      );
    expect(row()).toBeDefined();
    act(() => row()!.click());
    expect(container.textContent).toContain("2 reviews matched");
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) => [
        link.getAttribute("href"),
        link.textContent,
      ]);
    expect(links()).toEqual([
      [
        "https://github.com/acme/web/pull/7#pullrequestreview-3520011234",
        "acme/web#7 Approved",
      ],
      [
        "https://github.com/acme/web/pull/7#pullrequestreview-9",
        "acme/web#7 Changes requested",
      ],
    ]);

    for (const bad of [
      { ...ref, reviewId: -1 },
      { ...ref, repo: "https://untrusted.test/x" },
      { ...ref, verdict: "dismissed" },
      { ...ref, kind: "githubCi" },
    ]) {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Merge once approved." }],
        promptOrigin: {
          ...origin,
          reviews: [bad] as unknown as typeof origin.reviews,
        },
      });
      if (!container.textContent?.includes("matched"))
        act(() => row()!.click());
      expect(links()).toEqual([]);
    }
  });

  it("labels a GitHub discussion resolution Watch turn and links only an exact resolution ref", () => {
    const ref = {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    } as const;
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Parser resolved",
      count: 1,
      threadResolution: ref,
    };
    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Continue." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("Resolution observed"))
        act(() => row()!.click());
    };
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub discussion resolution Watch: Parser resolved:"),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    show({});
    expect(container.textContent).toContain("Resolution observed");
    expect(container.textContent).toContain("acme/web#7 Discussion resolved");
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7#discussion_r51",
    ]);
    for (const fields of [
      { count: 2 },
      { threadResolution: { ...ref, rootCommentId: 0 } },
      { threadResolution: { ...ref, repo: "https://untrusted.test/x" } },
      { threadResolution: { ...ref, threadId: "PRRT_x" } },
      { threadReplies: [] },
    ]) {
      show(fields);
      expect([fields, links()]).toEqual([fields, []]);
    }
  });

  it("labels a GitHub issue Watch turn and links only an exact issue ref to the issue", () => {
    const issue = {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      current: false,
    } as const;
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Fix shipped",
      count: 1,
      issue,
    };
    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Ship the notes." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("Issue change observed"))
        act(() => row()!.click());
    };
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub issue Watch: Fix shipped:"),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) => [
        link.getAttribute("href"),
        link.textContent,
      ]);
    show({});
    expect(container.textContent).toContain("GitHub issue Watch: Fix shipped");
    expect(container.textContent).toContain("Issue change observed");
    expect(links()).toEqual([
      ["https://github.com/acme/web/issues/26242", "acme/web#26242 Closed"],
    ]);
    show({ issue: { ...issue, event: "reopened" } });
    expect(links()).toEqual([
      ["https://github.com/acme/web/issues/26242", "acme/web#26242 Reopened"],
    ]);
    show({ issue: { ...issue, current: true } });
    expect(links()).toEqual([
      [
        "https://github.com/acme/web/issues/26242",
        "acme/web#26242 Already closed when the Watch started",
      ],
    ]);
    for (const fields of [
      { count: 2 },
      { issue: { ...issue, number: 0 } },
      { issue: { ...issue, repo: "https://untrusted.test/x" } },
      { issue: { ...issue, url: "https://x.test" } },
      { issue: { ...issue, event: "reopened", current: true } },
      { issue: { ...issue, kind: "githubPullRequestState" } },
      { prComments: [] },
      { pullRequest: { ...issue, kind: "githubPullRequestState" } },
    ]) {
      show(fields);
      expect([fields, links()]).toEqual([fields, []]);
    }
  });

  it("labels a GitHub review request Watch turn and links every pull request it names, nothing for a malformed or mixed origin", () => {
    const reviewRequests = {
      kind: "githubReviewRequest" as const,
      repo: "acme/web",
      recipient: "both" as const,
      numbers: [2, 5, 6, 9, 11],
      current: true,
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Review queue",
      count: 5,
      reviewRequests,
    };
    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Review." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("Review requests"))
        act(() => row()!.click());
    };
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.match(/^(GitHub (issue|review request) )?Watch: Review queue:/),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    show({});
    expect(container.textContent).toContain(
      "Review requests on 5 pull requests",
    );
    expect(container.textContent).toContain("Pending when the Watch started");
    expect(links()).toEqual(
      [2, 5, 6, 9, 11].map((n) => `https://github.com/acme/web/pull/${n}`),
    );
    for (const fields of [
      { count: 2 },
      { reviewRequests: { ...reviewRequests, numbers: [5, 2] }, count: 2 },
      { reviewRequests: { ...reviewRequests, url: "https://x.test" } },
      { reviewRequests: { ...reviewRequests, recipient: "everyone" } },
      { issueComments: [] },
      { issue: {} },
    ]) {
      show(fields);
      expect([fields, links()]).toEqual([fields, []]);
    }
  });

  it("states a review request match only from a valid origin, else a neutral Watch row in every label and the expanded row", () => {
    const reviewRequests = {
      kind: "githubReviewRequest" as const,
      repo: "acme/web",
      recipient: "me" as const,
      numbers: [2, 5, 6],
      current: true,
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Inbox",
      count: 3,
      reviewRequests,
    };
    const prompt = "Look now.";
    // A fresh root per origin, so each row starts collapsed and is opened
    // here: the facts below are read from the expanded row itself.
    const open = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: prompt }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      const toggle = container.querySelector<HTMLElement>(
        "[data-activity-toggle]",
      )!;
      const collapsed = {
        label: toggle.getAttribute("aria-label"),
        title: container.querySelector("span[title]")?.getAttribute("title"),
      };
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const panel = container.querySelector("div.border-l")!;
      return {
        ...collapsed,
        heading: panel.querySelector("p")?.textContent,
        text: panel.textContent,
        links: [...panel.querySelectorAll("a[href]")].map((link) =>
          link.getAttribute("href"),
        ),
      };
    };
    const badge = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-reply",
        role: "assistant",
        blocks: [{ kind: "text", text: "Done." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      return [...container.querySelectorAll("[title]")]
        .map((node) => node.getAttribute("title"))
        .filter((title) => title?.includes("Inbox"));
    };

    const plural = open({});
    expect(plural.label).toBe(`GitHub review request Watch: Inbox: ${prompt}`);
    expect(plural.title).toBe("GitHub review request Watch: Inbox");
    expect(plural.heading).toBe("GitHub review request Watch: Inbox");
    expect(plural.text).toContain("Review requests on 3 pull requests");
    expect(plural.text).toContain("Pending when the Watch started");
    expect(plural.text).toContain(prompt);
    expect(plural.links).toEqual(
      [2, 5, 6].map((n) => `https://github.com/acme/web/pull/${n}`),
    );
    const singular = open({
      count: 1,
      reviewRequests: { ...reviewRequests, numbers: [7], current: false },
    });
    expect(singular.text).toContain("Review requests on 1 pull request");
    expect(singular.text).not.toContain("pull requests");
    expect(singular.text).not.toContain("Pending when the Watch started");
    expect(singular.links).toEqual(["https://github.com/acme/web/pull/7"]);
    expect(badge({})).toEqual(["GitHub review request Watch: Inbox"]);

    const issue = {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      current: false,
    };
    const issueComment = {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: 26_242,
      commentId: 203,
      createdAtMs: 1_700_000_000_000,
    };
    const thousandAndOne = Array.from({ length: 1001 }, (_, i) => i + 1);
    for (const fields of [
      { count: 2 },
      { count: -1 },
      { count: 1001 },
      {
        count: 1001,
        reviewRequests: { ...reviewRequests, numbers: thousandAndOne },
      },
      { count: "3" },
      { count: Number.NaN },
      { count: undefined },
      { reviewRequests: null },
      { reviewRequests: [] },
      { reviewRequests: "acme/web#2" },
      { reviewRequests: { ...reviewRequests, url: "https://x.test" } },
      { reviewRequests: { ...reviewRequests, current: undefined } },
      { reviewRequests: { ...reviewRequests, kind: "githubIssueState" } },
      { reviewRequests: { ...reviewRequests, recipient: "everyone" } },
      { reviewRequests: { ...reviewRequests, numbers: [5, 2, 6] } },
      { reviewRequests: { ...reviewRequests, numbers: [2, 2, 6] } },
      { reviewRequests: { ...reviewRequests, numbers: [0, 2, 6] } },
      { reviewRequests: { ...reviewRequests, numbers: [2, 5, 6.5] } },
      { reviewRequests: { ...reviewRequests, numbers: ["2", 5, 6] } },
      { count: 1, issue },
      { count: 1, issueComments: [issueComment] },
      { comments: [] },
      { replies: [] },
    ]) {
      const shown = open(fields);
      expect([fields, shown.label, shown.title, shown.heading]).toEqual([
        fields,
        `Watch: Inbox: ${prompt}`,
        "Watch: Inbox",
        "Watch: Inbox",
      ]);
      expect([fields, shown.text]).toEqual([fields, `Watch: Inbox${prompt}`]);
      expect([fields, shown.links]).toEqual([fields, []]);
      expect([fields, badge(fields)]).toEqual([fields, ["Watch: Inbox"]]);
    }
  });

  it("states an Actions run completion only from a valid origin, linking the run page, else a neutral Watch row in every label and the expanded row", () => {
    const actionsRun = {
      kind: "githubActionsRun" as const,
      repo: "acme/web",
      runId: 51_288_089_270,
      attempt: 2,
      conclusion: "timed_out" as const,
      current: true,
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Release build",
      count: 1,
      actionsRun,
    };
    const prompt = "Report the outcome.";
    const open = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: prompt }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      const toggle = container.querySelector<HTMLElement>(
        "[data-activity-toggle]",
      )!;
      const collapsed = {
        label: toggle.getAttribute("aria-label"),
        title: container.querySelector("span[title]")?.getAttribute("title"),
      };
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const panel = container.querySelector("div.border-l")!;
      return {
        ...collapsed,
        heading: panel.querySelector("p")?.textContent,
        text: panel.textContent,
        links: [...panel.querySelectorAll("a[href]")].map((link) => [
          link.getAttribute("href"),
          link.textContent,
        ]),
      };
    };
    const badge = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-reply",
        role: "assistant",
        blocks: [{ kind: "text", text: "Done." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      return [...container.querySelectorAll("[title]")]
        .map((node) => node.getAttribute("title"))
        .filter((title) => title?.includes("Release build"));
    };

    const shown = open({});
    expect(shown.label).toBe(
      `GitHub Actions run Watch: Release build: ${prompt}`,
    );
    expect(shown.title).toBe("GitHub Actions run Watch: Release build");
    expect(shown.heading).toBe("GitHub Actions run Watch: Release build");
    expect(shown.text).toContain("Run finished");
    expect(shown.text).toContain(prompt);
    expect(shown.links).toEqual([
      [
        "https://github.com/acme/web/actions/runs/51288089270",
        "acme/web run 51288089270 Timed out, attempt 2 (finished when the Watch started)",
      ],
    ]);
    expect(
      open({ actionsRun: { ...actionsRun, attempt: 1, current: false } }).links,
    ).toEqual([
      [
        "https://github.com/acme/web/actions/runs/51288089270",
        "acme/web run 51288089270 Timed out",
      ],
    ]);
    expect(badge({})).toEqual(["GitHub Actions run Watch: Release build"]);

    for (const fields of [
      { count: 2 },
      { count: 0 },
      { count: "1" },
      { count: undefined },
      { actionsRun: null },
      { actionsRun: [] },
      { actionsRun: { ...actionsRun, attempt: 0 } },
      { actionsRun: { ...actionsRun, conclusion: "in_progress" } },
      { actionsRun: { ...actionsRun, runId: "51288089270" } },
      { actionsRun: { ...actionsRun, repo: "https://untrusted.test/x" } },
      { actionsRun: { ...actionsRun, url: "https://x.test" } },
      { actionsRun: { ...actionsRun, current: undefined } },
      { actionsRun: { ...actionsRun, kind: "githubIssueState" } },
      {
        issue: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 26_242,
          event: "closed",
          current: false,
        },
      },
      {
        reviewRequests: {
          kind: "githubReviewRequest",
          repo: "acme/web",
          recipient: "me",
          numbers: [2],
          current: false,
        },
      },
      { issueComments: [] },
      { replies: [] },
    ]) {
      const neutral = open(fields);
      expect([fields, neutral.label, neutral.title, neutral.heading]).toEqual([
        fields,
        `Watch: Release build: ${prompt}`,
        "Watch: Release build",
        "Watch: Release build",
      ]);
      expect([fields, neutral.text]).toEqual([
        fields,
        `Watch: Release build${prompt}`,
      ]);
      expect([fields, neutral.links]).toEqual([fields, []]);
      expect([fields, badge(fields)]).toEqual([
        fields,
        ["Watch: Release build"],
      ]);
    }
  });

  it("states a Gmail match only from a valid origin, as its thread and count with no link, sender or message, else a neutral Watch row in every label and the expanded row", () => {
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "QA reply",
      count: 2,
      gmailThread: {
        kind: "gmailThreadReply" as const,
        threadId: "18c2f0a1b2c3d4e5",
      },
    };
    const prompt = "Answer QA.";
    const open = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: prompt }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      const toggle = container.querySelector<HTMLElement>(
        "[data-activity-toggle]",
      )!;
      const collapsed = {
        label: toggle.getAttribute("aria-label"),
        title: container.querySelector("span[title]")?.getAttribute("title"),
      };
      act(() => toggle.click());
      const panel = container.querySelector("div.border-l")!;
      return {
        ...collapsed,
        heading: panel.querySelector("p")?.textContent,
        text: panel.textContent,
        links: panel.querySelectorAll("a[href]").length,
      };
    };

    const shown = open({});
    expect(shown.label).toBe(`Gmail Watch: QA reply: ${prompt}`);
    expect(shown.title).toBe("Gmail Watch: QA reply");
    expect(shown.heading).toBe("Gmail Watch: QA reply");
    expect(shown.text).toContain(
      "Gmail thread 18c2f0a1b2c3d4e5: 2 new messages",
    );
    expect(shown.links).toBe(0);
    expect(open({ count: 1 }).text).toContain(": 1 new message");

    for (const fields of [
      { count: 0 },
      { count: 1_001 },
      { count: "2" },
      { gmailThread: null },
      { gmailThread: { kind: "gmailThreadReply", threadId: "bad id" } },
      {
        gmailThread: {
          ...origin.gmailThread,
          senderEmail: "qa@example.com",
        },
      },
      { gmailThread: { ...origin.gmailThread, messageId: "m1" } },
      { gmailThread: { ...origin.gmailThread, kind: "slackThreadReply" } },
      { replies: [] },
    ]) {
      const neutral = open(fields);
      expect([fields, neutral.label, neutral.title, neutral.heading]).toEqual([
        fields,
        `Watch: QA reply: ${prompt}`,
        "Watch: QA reply",
        "Watch: QA reply",
      ]);
      expect([fields, neutral.text]).toEqual([
        fields,
        `Watch: QA reply${prompt}`,
      ]);
      expect(neutral.text).not.toContain("qa@example.com");
    }
  });

  it("states a workflow batch only from a valid origin, linking up to three runs with how many more, else a neutral Watch row in every label and the expanded row", () => {
    const run = (
      runNumber: number,
      conclusion: GithubActionsRunConclusion = "failure",
      attempt = 1,
    ) => ({
      runNumber,
      runId: 9_000_000_000 + runNumber,
      attempt,
      conclusion,
    });
    const actionsWorkflow = {
      kind: "githubActionsWorkflow" as const,
      repo: "acme/web",
      workflowFile: "deploy.yml",
      event: "failures" as const,
      runs: [run(9, "startup_failure", 2), run(8), run(7, "timed_out")],
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Deploys",
      count: 5,
      actionsWorkflow,
    };
    const prompt = "Look into the failures.";
    const open = (fields: Record<string, unknown>) => {
      act(() => root.unmount());
      ({ container, root } = mount());
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: prompt }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      const toggle = container.querySelector<HTMLElement>(
        "[data-activity-toggle]",
      )!;
      const collapsed = {
        label: toggle.getAttribute("aria-label"),
        title: container.querySelector("span[title]")?.getAttribute("title"),
      };
      act(() => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      const panel = container.querySelector("div.border-l")!;
      return {
        ...collapsed,
        heading: panel.querySelector("p")?.textContent,
        text: panel.textContent,
        links: [...panel.querySelectorAll("a[href]")].map((link) => [
          link.getAttribute("href"),
          link.textContent,
        ]),
      };
    };
    const href = (n: number) =>
      `https://github.com/acme/web/actions/runs/${9_000_000_000 + n}`;

    const shown = open({});
    expect(shown.label).toBe(
      `GitHub Actions workflow Watch: Deploys: ${prompt}`,
    );
    expect(shown.title).toBe("GitHub Actions workflow Watch: Deploys");
    expect(shown.heading).toBe("GitHub Actions workflow Watch: Deploys");
    expect(shown.text).toContain("5 workflow runs matched");
    expect(shown.text).toContain("deploy.yml in acme/web");
    expect(shown.text).toContain("and 2 more");
    expect(shown.text).toContain(prompt);
    expect(shown.links.map(([link]) => link)).toEqual([
      href(9),
      href(8),
      href(7),
    ]);
    expect(shown.links[0]![1]).toContain("Run #9");
    expect(shown.links[0]![1]).toContain("attempt 2");
    const single = open({
      count: 1,
      actionsWorkflow: { ...actionsWorkflow, runs: [run(4)] },
    });
    expect(single.text).toContain("1 workflow run matched");
    expect(single.links.map(([link]) => link)).toEqual([href(4)]);

    for (const fields of [
      { count: 2 },
      { count: 0 },
      { count: 1_001 },
      { count: "5" },
      { actionsWorkflow: null },
      { actionsWorkflow: [] },
      { actionsWorkflow: { ...actionsWorkflow, runs: [] } },
      {
        actionsWorkflow: {
          ...actionsWorkflow,
          runs: [...actionsWorkflow.runs].reverse(),
        },
      },
      {
        actionsWorkflow: {
          ...actionsWorkflow,
          runs: [run(9, "success"), run(8), run(7)],
        },
      },
      { actionsWorkflow: { ...actionsWorkflow, workflowFile: "../x.yml" } },
      { actionsWorkflow: { ...actionsWorkflow, url: "https://x.test" } },
      { actionsWorkflow: { ...actionsWorkflow, kind: "githubActionsRun" } },
      {
        actionsRun: {
          kind: "githubActionsRun",
          repo: "acme/web",
          runId: 51_288_089_270,
          attempt: 1,
          conclusion: "failure",
          current: false,
        },
      },
    ]) {
      const neutral = open(fields);
      expect([fields, neutral.label, neutral.title, neutral.heading]).toEqual([
        fields,
        `Watch: Deploys: ${prompt}`,
        "Watch: Deploys",
        "Watch: Deploys",
      ]);
      expect([fields, neutral.text]).toEqual([
        fields,
        `Watch: Deploys${prompt}`,
      ]);
      expect([fields, neutral.links]).toEqual([fields, []]);
    }
  });

  it("labels a GitHub issue comment Watch turn with its count and links each comment on the issue page", () => {
    const ref = (commentId: number, createdAtMs: number) =>
      ({
        kind: "githubIssueComment",
        repo: "acme/web",
        number: 26_242,
        commentId,
        createdAtMs,
      }) as const;
    const issueComments = [
      ref(203, 1_700_000_000_000),
      ref(201, 1_700_000_060_000),
      ref(3_520_011_299, 1_700_000_060_000),
    ];
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Triage comments",
      count: 4,
      issueComments,
    };
    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Answer." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("matched"))
        act(() => row()!.click());
    };
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.match(/^GitHub issue (comment )?Watch: Triage comments:/),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    show({});
    expect(container.textContent).toContain("4 comments matched");
    expect(links()).toEqual([
      "https://github.com/acme/web/issues/26242#issuecomment-203",
      "https://github.com/acme/web/issues/26242#issuecomment-201",
      "https://github.com/acme/web/issues/26242#issuecomment-3520011299",
    ]);
    for (const fields of [
      { count: 2 },
      { issueComments: [...issueComments].reverse() },
      { issueComments: [{ ...issueComments[0], commentId: 0 }], count: 1 },
      {
        issueComments: [
          { ...issueComments[0], kind: "githubPullRequestComment" },
        ],
        count: 1,
      },
      {
        issueComments: [{ ...issueComments[0], url: "https://x.test" }],
        count: 1,
      },
      { prComments: [] },
      { issue: { ...issueComments[0], kind: "githubIssueState" } },
    ]) {
      show(fields);
      expect([fields, links()]).toEqual([fields, []]);
    }
  });

  it("labels a GitHub pull request comment Watch turn with its count and links only valid comment anchors", () => {
    const ref = (commentId: number, createdAtMs: number) =>
      ({
        kind: "githubPullRequestComment",
        repo: "acme/web",
        number: 7,
        commentId,
        createdAtMs,
      }) as const;
    // As a check writes a Continuous batch of five: its newest three, oldest
    // first by creation time, then ID.
    const prComments = [
      ref(103, 1_700_000_000_000),
      ref(101, 1_700_000_060_000),
      ref(3_520_011_234, 1_700_000_060_000),
    ];
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Parser comments",
      count: 5,
      prComments,
    };
    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Answer." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("matched"))
        act(() => row()!.click());
    };
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub pull request comment Watch: Parser comments:"),
      );
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    show({});
    expect(container.textContent).toContain("5 comments matched");
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7#issuecomment-103",
      "https://github.com/acme/web/pull/7#issuecomment-101",
      "https://github.com/acme/web/pull/7#issuecomment-3520011234",
    ]);
    show({ count: 1, prComments: [prComments[0]] });
    expect(container.textContent).toContain("1 comment matched");
    for (const fields of [
      { count: 2 },
      { prComments: [...prComments].reverse() },
      { prComments: [{ ...prComments[0], commentId: 0 }], count: 1 },
      {
        prComments: [{ ...prComments[0], repo: "https://untrusted.test/x" }],
        count: 1,
      },
      { prComments: [{ ...prComments[0], url: "https://x.test" }], count: 1 },
      { threadReplies: [] },
    ]) {
      show(fields);
      expect([fields, links()]).toEqual([fields, []]);
    }
  });

  it("labels a GitHub review discussion Watch turn with its count and links only valid reply anchors", () => {
    const ref: GithubReviewThreadReplyEventRef = {
      kind: "githubReviewThreadReply",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
      replyId: 3_520_011_234,
      createdAtMs: 1_700_000_000_000,
    };
    const origin = {
      kind: "watch" as const,
      watchId: "w1",
      eventId: "b1",
      name: "Parser replies",
      // As a check writes a Continuous batch of four: its newest three,
      // oldest first by creation time, then ID.
      count: 4,
      threadReplies: [
        { ...ref, replyId: 9 },
        ref,
        { ...ref, replyId: 3_520_011_240, createdAtMs: 1_700_000_060_000 },
      ],
    };
    render({
      id: "watch-turn",
      role: "user",
      blocks: [{ kind: "text", text: "Answer the reviewer." }],
      promptOrigin: origin,
    });
    const row = () =>
      [...container.querySelectorAll("button")].find((button) =>
        button
          .getAttribute("aria-label")
          ?.startsWith("GitHub review discussion Watch: Parser replies:"),
      );
    expect(row()).toBeDefined();
    act(() => row()!.click());
    expect(container.textContent).toContain("4 replies matched");
    const links = () =>
      [...container.querySelectorAll('a[href^="https://"]')].map((link) =>
        link.getAttribute("href"),
      );
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7#discussion_r9",
      "https://github.com/acme/web/pull/7#discussion_r3520011234",
      "https://github.com/acme/web/pull/7#discussion_r3520011240",
    ]);
    expect(container.textContent).toContain("acme/web#7 Reply");

    const show = (fields: Record<string, unknown>) => {
      render({
        id: "watch-turn",
        role: "user",
        blocks: [{ kind: "text", text: "Answer the reviewer." }],
        promptOrigin: { ...origin, ...fields } as typeof origin,
      });
      if (!container.textContent?.includes("matched"))
        act(() => row()!.click());
    };
    // One clean reply of a Once batch links.
    show({ count: 1, threadReplies: [ref] });
    expect(links()).toEqual([
      "https://github.com/acme/web/pull/7#discussion_r3520011234",
    ]);

    const second = { ...ref, replyId: 3_520_011_235 };
    const { rootCommentId: _root, ...noRoot } = ref;
    const { createdAtMs: _time, ...noTime } = ref;
    const invalid: Array<Record<string, unknown>> = [
      { count: 1, threadReplies: [{ ...ref, replyId: -1 }] },
      { count: 1, threadReplies: [{ ...ref, replyId: 51 }] },
      {
        count: 1,
        threadReplies: [{ ...ref, repo: "https://untrusted.test/x" }],
      },
      {
        count: 1,
        threadReplies: [{ ...ref, kind: "githubPullRequestReview" }],
      },
      { count: 1, threadReplies: [noRoot] },
      { count: 1, threadReplies: [{ ...ref, rootCommentId: -7 }] },
      { count: 1, threadReplies: [{ ...ref, rootCommentId: "51" }] },
      { count: 1, threadReplies: [{ ...ref, number: 1_000_000_000_000 }] },
      { count: 1, threadReplies: [noTime] },
      { count: 1, threadReplies: [{ ...ref, createdAtMs: -1 }] },
      { count: 1, threadReplies: [{ ...ref, createdAtMs: 1e17 }] },
      { count: 1, threadReplies: [{ ...ref, createdAtMs: 1.5 }] },
      { count: 1, threadReplies: [{ ...ref, author: "someone" }] },
      { count: 1, threadReplies: [ref], reviews: [] },
      { count: 2, threadReplies: [ref, { ...second, rootCommentId: 52 }] },
      { count: 2, threadReplies: [ref, { ...second, repo: "acme/other" }] },
      { count: 2, threadReplies: [ref, { ...second, number: 8 }] },
      { count: 2, threadReplies: [second, ref] },
      { count: 2, threadReplies: [ref, ref] },
      { count: 4, threadReplies: [ref, second] },
      { count: 1, threadReplies: [ref, second] },
      { count: 0, threadReplies: [ref] },
      {
        count: 1000,
        threadReplies: [ref, second, { ...second, replyId: 9e9 }],
      },
      { count: "1", threadReplies: [ref] },
      { count: 1, threadReplies: [] },
      {
        count: 5,
        threadReplies: [
          ref,
          second,
          { ...second, replyId: 9e9 },
          { ...second, replyId: 9e10 },
        ],
      },
    ];
    for (const fields of invalid) {
      show(fields);
      expect(links()).toEqual([]);
    }
  });

  function scheduledMessage(scheduleId: string): DisplayMessage {
    return {
      id: `scheduled-turn-${scheduleId}`,
      role: "user",
      promptOrigin: {
        kind: "schedule",
        scheduleId,
        occurrenceId: "occ_7",
        dueAtMs: Date.UTC(2026, 10, 25, 14, 45),
      },
      blocks: [{ kind: "text", text: "Check PR CI." }],
    };
  }

  /** The label link, opening the collapsed row first when it hides it. */
  function scheduleLink(): HTMLAnchorElement | null {
    const shown = container.querySelector<HTMLAnchorElement>(
      'a[href^="/schedules/"]',
    );
    if (shown) return shown;
    const row = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("⏰ Scheduled prompt"),
    );
    if (row)
      act(() => {
        row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    return container.querySelector<HTMLAnchorElement>('a[href^="/schedules/"]');
  }

  it("labels a scheduled prompt ⏰ Scheduled prompt, linked to its Schedule (AC13)", () => {
    const onOpenSchedule = vi.fn();
    render(scheduledMessage("sch_12"), undefined, onOpenSchedule);
    expect(container.textContent).toContain("⏰ Scheduled prompt");
    expect(container.textContent).not.toContain("System prompt");
    expect(container.textContent).not.toContain("User prompt");
    const link = scheduleLink()!;
    expect(link.textContent).toBe("⏰ Scheduled prompt");
    expect(link.getAttribute("href")).toBe("/schedules/sch_12");
    expect(container.textContent).toContain("Check PR CI.");
    act(() => {
      link.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenSchedule).toHaveBeenCalledWith("sch_12");
  });

  it("takes the href from the origin alone: no Schedule list, a deleted or unloaded id still links", () => {
    // MessageList holds no Schedules at all, so a deleted or not-yet-loaded
    // Schedule renders exactly as a held one does.
    render(scheduledMessage("sch_gone"));
    expect(scheduleLink()?.getAttribute("href")).toBe("/schedules/sch_gone");
  });

  it("leaves a modified click to the browser", () => {
    const onOpenSchedule = vi.fn();
    render(scheduledMessage("sch_12"), undefined, onOpenSchedule);
    const link = scheduleLink()!;
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    act(() => {
      link.dispatchEvent(event);
    });
    expect(onOpenSchedule).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  function backgroundMessage(
    update: Record<string, unknown>,
    omittedCount?: number,
  ): DisplayMessage {
    return {
      id: "background-turn",
      role: "user",
      promptOrigin: {
        kind: "system",
        source: "background-completion",
        presentation: {
          kind: "background-work",
          updates: [
            {
              taskId: "bgw_d7372bf0-c886-4282-8b6d-483b872d8872",
              label: "Build web bundle",
              humanLink:
                "/background-tasks?task=bgw_d7372bf0-c886-4282-8b6d-483b872d8872",
              ...update,
            },
          ],
          ...(omittedCount !== undefined ? { omittedCount } : {}),
        },
      },
      blocks: [
        {
          kind: "text",
          text: "Background work updated. Agent-only detail must stay hidden.",
        },
      ],
    } as DisplayMessage;
  }

  it("rests as one line: the job, and which way it ended as a glyph", () => {
    render(
      backgroundMessage({
        description: "Build web bundle",
        command: "cd app/web && pnpm run build",
        status: "completed",
        exitCode: 0,
        outcomeSummary: "Exited with code 0",
        output: {
          url: "/api/session-artifacts/session-1/output.txt",
          capturedBytes: 12,
        },
      }),
    );

    expect(container.textContent).toContain("Build web bundle");
    // The card only ever appears for a delivered update, and for a supervised
    // process the state IS the exit code: neither word adds anything.
    expect(container.textContent).not.toContain("Completed · exit 0");
    expect(container.textContent).not.toContain("Background work updated");
    expect(container.textContent).not.toContain("Agent-only detail");
    // Everything else waits behind the disclosure, including the output panel,
    // so a closed card fetches nothing.
    expect(container.textContent).not.toContain("cd app/web && pnpm run build");
    expect(container.textContent).not.toContain("Output · 12 B");
    expect(container.textContent).not.toContain("Open in registry");
    // The shared row exposes status even when the phone hides its visual label.
    expect(
      container
        .querySelector("button[aria-expanded]")
        ?.getAttribute("aria-label"),
    ).toContain("Completed");
  });

  it("opens to the command, the output and the registry without moving its top line", () => {
    const onOpenBackgroundWork = vi.fn();
    render(
      backgroundMessage({
        description: "Build web bundle",
        command: "cd app/web && pnpm run build",
        status: "completed",
        exitCode: 0,
        output: {
          url: "/api/session-artifacts/session-1/output.txt",
          capturedBytes: 12,
        },
      }),
      onOpenBackgroundWork,
    );

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[title="Build web bundle"]',
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle?.click());

    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    // The line the reader clicked is still the line they clicked.
    expect(container.textContent).toContain("Build web bundle");
    expect(container.textContent).toContain("cd app/web && pnpm run build");
    expect(container.textContent).toContain("Output · 12 B");
    expect(container.textContent).not.toContain("Loading output");
    expect(
      container.querySelector('a[href^="/background-tasks?task="]'),
    ).toBeNull();
    const taskButton = container.querySelector<HTMLButtonElement>(
      'button[title="bgw_d7372bf0-c886-4282-8b6d-483b872d8872"]',
    );
    expect(taskButton).not.toBeNull();
    act(() => taskButton?.click());
    expect(onOpenBackgroundWork).toHaveBeenCalledWith(
      "bgw_d7372bf0-c886-4282-8b6d-483b872d8872",
    );
  });

  it("says how a failure ended once it is opened, and never twice", () => {
    render(
      backgroundMessage({
        label: "Run the gate",
        description: "Run the gate",
        command: "pnpm run test",
        status: "failed",
        exitCode: 2,
        outcomeSummary: "Exited with code 2",
      }),
    );

    expect(
      container
        .querySelector("button[aria-expanded]")
        ?.getAttribute("aria-label"),
    ).toContain("Failed");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="Run the gate"]')
        ?.click(),
    );
    expect(container.textContent).toContain("Exited with code 2");
    // The server's sentence already carries the code; the card adds no second one.
    expect(container.textContent).not.toContain("exit 2");
  });

  it("drops the outcome summary that only repeats the job's own title", () => {
    render(
      backgroundMessage({
        label: "Find lucide install anywhere",
        description: "Find lucide install anywhere",
        command: "find / -name lucide-react",
        status: "stopped",
        outcomeSummary: "Find lucide install anywhere",
      }),
    );

    expect(
      container
        .querySelector("button[aria-expanded]")
        ?.getAttribute("aria-label"),
    ).toContain("Stopped");
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[title="Find lucide install anywhere"]',
        )
        ?.click(),
    );
    expect(container.textContent).toContain("find / -name lucide-react");
    expect(
      container.textContent?.match(/Find lucide install anywhere/g)?.length,
    ).toBe(1);
  });

  it("opens to the whole command even where the title was cut from it", () => {
    const command =
      "for pkg in shared server web; do pnpm --filter @assistant/$pkg run build; done";
    render(
      backgroundMessage({
        // No description: the label IS the command's first line, cut at the cap
        // and ellipsized on screen. The body still has to be readable.
        label: command.slice(0, 40),
        command,
        status: "completed",
      }),
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          `button[title="${command.slice(0, 40)}"]`,
        )
        ?.click(),
    );
    expect(container.textContent).toContain(command);
  });

  it("does not repeat a short command the visible top line already carries", () => {
    render(
      backgroundMessage({
        // No description, one short line: the title IS the command, and the row
        // shows it whole. Printing it again in the body would say it twice.
        label: "pnpm test",
        command: "pnpm test",
        status: "completed",
      }),
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="pnpm test"]')
        ?.click(),
    );
    expect(container.textContent?.match(/pnpm test/g)?.length).toBe(1);
  });

  it("repeats a command the top line had to ellipsize", () => {
    const command =
      "pnpm --filter @assistant/web exec vitest run src/components";
    render(backgroundMessage({ label: command, command, status: "completed" }));

    const toggle = container.querySelector<HTMLButtonElement>(
      `button[title="${command}"]`,
    );
    const title = toggle?.querySelector("span.truncate");
    // jsdom has no layout: state the overflow the browser would have measured.
    Object.defineProperty(title!, "scrollWidth", { value: 600 });
    Object.defineProperty(title!, "clientWidth", { value: 200 });
    act(() => toggle?.click());

    expect(container.textContent?.match(/pnpm --filter/g)?.length).toBe(2);
  });

  it("repeats a description the top line had to ellipsize, wrapped", () => {
    const description =
      "Watch the deploy log until the systemd unit reports the new release active";
    render(
      backgroundMessage({
        label: description,
        description,
        command: "journalctl -u personal-assistant -f",
        status: "completed",
      }),
    );

    const toggle = container.querySelector<HTMLButtonElement>(
      `button[title="${description}"]`,
    );
    const title = toggle?.querySelector("span.truncate");
    // jsdom has no layout: state the overflow the browser would have measured.
    Object.defineProperty(title!, "scrollWidth", { value: 600 });
    Object.defineProperty(title!, "clientWidth", { value: 200 });
    act(() => toggle?.click());

    // Once in the stable top line, once wrapped in the body — the command block
    // carries the command, and nothing else on the card carries the title.
    expect(
      container.textContent?.match(/until the systemd unit/g)?.length,
    ).toBe(2);
  });

  it("leaves a description the row showed whole out of the body", () => {
    render(
      backgroundMessage({
        label: "Build web bundle",
        description: "Build web bundle",
        command: "pnpm run build",
        status: "completed",
      }),
    );

    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title="Build web bundle"]')
        ?.click(),
    );
    expect(container.textContent).toContain("pnpm run build");
    expect(container.textContent?.match(/Build web bundle/g)?.length).toBe(1);
  });

  it("keeps dropped updates visible while the card is closed", () => {
    render(
      backgroundMessage({ status: "completed", command: "pnpm run build" }, 2),
    );

    expect(container.textContent).toContain("2 more updates omitted");
  });

  it("does not add an origin badge to an ordinary assistant turn", () => {
    render({
      id: "ordinary-turn",
      role: "assistant",
      blocks: [{ kind: "text", text: "Ordinary answer." }],
    });

    expect(container.textContent).toBe("Ordinary answer.");
  });
});

/**
 * A prompt waiting in the permanent Assistant's queue says so ON ITSELF.
 *
 * `queued` and `working` are conditions, not events (`docs/messaging.md`): they
 * are states that one message is IN until the next update replaces them, so
 * they belong on that message's row and are never announced. They each used to
 * raise an info toast, which is the shape this closed.
 */
describe("MessageList queued prompts", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  /** The echo of a send, keyed the way `useAssistant` keys one. */
  const echo = (clientRequestId: string, text: string): DisplayMessage => ({
    id: `creq-${clientRequestId}`,
    role: "user",
    blocks: [{ kind: "text", text }],
  });

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function render(
    messages: DisplayMessage[],
    promptQueueStates?: Record<string, PromptQueueState>,
  ) {
    act(() =>
      root.render(
        <MessageList
          sessionId="pa"
          messages={messages}
          view={view}
          {...(promptQueueStates ? { promptQueueStates } : {})}
        />,
      ),
    );
  }

  /** What each row says about its own queue state, by row id. */
  function conditions(): Record<string, string> {
    const found: Record<string, string> = {};
    for (const row of container.querySelectorAll("[data-message-id]")) {
      const id = row.getAttribute("data-message-id") ?? "";
      for (const label of ["Queued", "Working"])
        if (row.textContent?.includes(label)) found[id] = label;
    }
    return found;
  }

  it("renders a queued prompt's condition on that prompt's own row", () => {
    const messages = [
      echo("c1", "what is on today?"),
      echo("c2", "and after?"),
    ];

    render(messages, { "creq-c1": "working", "creq-c2": "queued" });
    expect(conditions()).toEqual({ "creq-c1": "Working", "creq-c2": "Queued" });

    // Replaced by the next state, and gone once nothing is unresolved: the
    // condition is retired by what resolves it, never by a timer.
    render(messages, { "creq-c2": "working" });
    expect(conditions()).toEqual({ "creq-c2": "Working" });

    render(messages);
    expect(conditions()).toEqual({});
  });

  // The condition is per-message, not per-session: an ordinary row in the same
  // transcript says nothing, which is what stops it drifting into a second
  // working indicator for the whole chat.
  it("says nothing on a row that is not the one waiting", () => {
    render(
      [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "hi" }] }],
      {
        "creq-c1": "queued",
      },
    );
    expect(conditions()).toEqual({});
  });
});

/**
 * What a WINDOWED transcript renders (Task-436): the reader must be able to walk
 * backwards past what the snapshot carried, and the turn stats over a suffix must
 * read as the continuation they are rather than a session that just started.
 *
 * Both fail silently — a missing control just looks like a short session, and an
 * unseeded Session line just looks like a cheap one.
 */
describe("windowed transcript rendering", () => {
  const view: TranscriptViewPrefs = {
    showThinking: false,
    showTools: true,
    expandThinking: false,
    expandTools: false,
    wrapToolLines: false,
  };

  const appearance: AppearanceSettings = {
    separatorAtTurnEnd: false,
    turnStatsRow: true,
    turnStatsPerRequest: false,
  } as AppearanceSettings;

  /** One complete turn: a prompt and an answer that reported usage. */
  function turn(n: number, input: number, context: number): DisplayMessage[] {
    return [
      {
        id: `u${n}`,
        role: "user",
        blocks: [{ kind: "text", text: `ask ${n}` }],
      },
      {
        id: `a${n}`,
        role: "assistant",
        blocks: [{ kind: "text", text: `answer ${n}` }],
        model: "opus",
        usage: {
          inputTokens: input,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUSD: 0.02,
          contextTokens: context,
        },
      },
    ];
  }

  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    // jsdom has no ResizeObserver; the transcript's scroll controller observes the
    // content box. A no-op is enough — nothing here depends on layout.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    ({ container, root } = mount());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function render(props: {
    messages?: DisplayMessage[];
    seed?: TurnStatsSeed;
    hasOlderMessages?: boolean;
    loadingOlderMessages?: boolean;
    onLoadOlderMessages?: () => void;
  }) {
    act(() =>
      root.render(
        <MessageList
          sessionId="s1"
          messages={props.messages ?? [...turn(9, 1_000, 50_000)]}
          view={view}
          appearance={appearance}
          {...(props.seed ? { turnStatsSeed: props.seed } : {})}
          hasOlderMessages={props.hasOlderMessages ?? false}
          loadingOlderMessages={props.loadingOlderMessages ?? false}
          {...(props.onLoadOlderMessages
            ? { onLoadOlderMessages: props.onLoadOlderMessages }
            : {})}
        />,
      ),
    );
  }

  function button(label: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes(label),
    ) as HTMLButtonElement | undefined;
  }

  it("marks rows for the platform-specific visibility policy", () => {
    render({});
    const rows = container.querySelectorAll("[data-message-id]");
    expect(rows).toHaveLength(2);
    expect(
      [...rows].every((row) => row.classList.contains("transcript-row")),
    ).toBe(true);
  });

  it("offers the server fetch only when older entries exist", () => {
    render({});
    expect(button("Load earlier messages")).toBeUndefined();

    const onLoadOlderMessages = vi.fn();
    render({ hasOlderMessages: true, onLoadOlderMessages });
    const control = button("Load earlier messages");
    expect(control).toBeDefined();
    act(() => control!.click());
    expect(onLoadOlderMessages).toHaveBeenCalledTimes(1);
  });

  it("still offers it with NO rows at all (Task-450)", () => {
    // A window can project to zero display rows (a slice of orphan tool results,
    // or a cached range that was one). The reader's only way back into the
    // session is this control, so the empty transcript must still draw it — App
    // mounts the transcript for exactly that case rather than the new-session
    // surface.
    const onLoadOlderMessages = vi.fn();
    render({ messages: [], hasOlderMessages: true, onLoadOlderMessages });
    const control = button("Load earlier messages");
    expect(control).toBeDefined();
    act(() => control!.click());
    expect(onLoadOlderMessages).toHaveBeenCalledTimes(1);
  });

  it("shows the request in flight instead of a second one", () => {
    render({ hasOlderMessages: true, loadingOlderMessages: true });
    expect(button("Loading earlier messages…")?.disabled).toBe(true);
  });

  it("draws no turn row for a leading FRAGMENT, and one for the turn after it", () => {
    // The window opened inside a turn (a tool loop longer than the wire budget),
    // so its first rows are that turn's tail: `partialTurn` says so, and the row
    // must not be drawn — its numbers are a fraction of the turn's and would
    // change the moment the rest of the turn is loaded.
    const fragment: DisplayMessage = {
      id: "a-frag",
      role: "assistant",
      blocks: [{ kind: "text", text: "…still working" }],
      model: "opus",
      usage: {
        inputTokens: 1_300,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUSD: 0.03,
        contextTokens: 60_000,
      },
    };
    const seed: TurnStatsSeed = {
      cumulative: {
        input: 500_000,
        output: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 12.5,
      },
      prevContextSize: 48_000,
      usageTurnCount: 7,
      partialTurn: true,
    };

    render({ messages: [fragment, ...turn(9, 1_000, 70_000)], seed });
    const rows = container.querySelectorAll("[data-turn-stats-row]");
    expect(rows).toHaveLength(1);
    // The one row belongs to the COMPLETE turn after the fragment: its turn
    // input is that turn's 1.0k, never the fragment's 1.3k.
    expect(rows[0]!.textContent).toContain("Turn1.0k in");

    // Without the flag the same fragment would be drawn as if it were a turn.
    render({
      messages: [fragment, ...turn(9, 1_000, 70_000)],
      seed: { ...seed, partialTurn: false },
    });
    expect(container.querySelectorAll("[data-turn-stats-row]")).toHaveLength(2);
  });

  it("continues the Session cumulative and the context delta from the seed", () => {
    // Unseeded, one usage turn: no Session line to draw yet, and the turn claims
    // the whole context as its own growth.
    render({});
    expect(container.textContent).not.toContain("Session");
    expect(container.textContent).toContain("+50k");

    render({
      seed: {
        cumulative: {
          input: 500_000,
          output: 1_000,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 12.5,
        },
        prevContextSize: 48_000,
        usageTurnCount: 7,
      },
    });
    const seededText = container.textContent ?? "";
    // 500k + this turn's 1k, $12.50 + $0.02, and a context delta measured from
    // the seed's 48k rather than from zero.
    expect(seededText).toContain("Session501k in");
    expect(seededText).toContain("$12.52");
    expect(seededText).toContain("Context50k·+2.0k");
  });
});
