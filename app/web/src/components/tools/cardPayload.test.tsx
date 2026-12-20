// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import type {
  ClientRuntimeEvent,
  ClientTimelineEntry,
} from "@assistant/shared/runtime";
import { bodyContentHash } from "@assistant/shared/session";
import {
  createInitialState,
  reduceAssistantState,
} from "../../hooks/useAssistant.ts";
import { renderToolBlock, type ToolBlock } from "./registry.tsx";
import busyWeek from "./calendarBusyWeek.fixture.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sessionId = "s1";
const name = "mcp__pa__google_calendar_list_events";
const toolCallId = "calendar-call";
const input = { render: true };
const digest =
  '{"cardShown":true,"eventCount":1,"days":{"2026-12-17":[["09:00","10:00","Digest title"]]}}';
const calendar =
  '{"calendarSummary":"Team calendar","events":[{"title":"Live event"}]}';
const corrected =
  '{"calendarSummary":"Team calendar","events":[{"title":"Next event"}]}';
const liveKey = {
  streamId: toolCallId,
  blockIndex: 0,
  kind: "toolCardPayload",
} as const;
const liveRef = { ...liveKey, length: calendar.length };
const outputRef = {
  streamId: toolCallId,
  blockIndex: 0,
  kind: "toolOutput",
  length: digest.length,
} as const;
const assistant: ClientTimelineEntry = {
  type: "message",
  role: "assistant",
  id: "assistant",
  seq: 2,
  createdAt: "t",
  content: [{ type: "toolCall", toolCallId, name, input }],
};
const unrelated: ClientTimelineEntry = {
  type: "message",
  role: "user",
  id: "user",
  seq: 1,
  createdAt: "t",
  origin: { kind: "human" },
  content: [{ type: "text", text: "Show my calendar" }],
};
const result = {
  type: "message",
  role: "toolResult",
  id: "result",
  seq: 3,
  createdAt: "t",
  toolCallId,
  content: [{ type: "text", text: digest }],
} satisfies ClientTimelineEntry;
const durableKey = {
  entryId: result.id,
  blockIndex: 0,
  kind: "toolCardPayload",
} as const;
function lazyResult(body: string): ClientTimelineEntry {
  return {
    ...result,
    cardPayloadLazy: {
      ...durableKey,
      fullLength: body.length,
      previewLength: 0,
      contentHash: bodyContentHash(body),
    },
  };
}

function snapshot(
  timeline: ClientTimelineEntry[],
  streaming: Extract<
    ServerMessage,
    { type: "snapshot" }
  >["snapshot"]["streaming"] = [],
): ServerMessage {
  return {
    type: "snapshot",
    contextInfo: {
      sessionId,
      updatedAt: 1,
      messageCounts: {
        user: 0,
        assistant: 0,
        toolCalls: 0,
        toolResults: 0,
        total: 0,
      },
      tokenUsage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
      cost: 0,
    },
    state: {
      sessionId,
      harness: "pi",
      agentType: "assistant",
      thinkingLevel: "off",
    },
    snapshot: {
      sessionId,
      timelineStart: 0,
      totalEntryCount: timeline.length,
      timeline,
      streaming,
      runState: streaming.length ? "running" : "idle",
    },
  };
}

function apply(msg: ServerMessage, state = createInitialState()) {
  return reduceAssistantState(state, { kind: "server", msg });
}
function stream(event: ClientRuntimeEvent, state: ReturnType<typeof apply>) {
  return apply({ type: "event", sessionId, event }, state);
}
function tool(state: ReturnType<typeof apply>): ToolBlock {
  const block = state.messages
    .flatMap((message) => message.blocks)
    .find((b) => b.kind === "tool");
  if (!block) throw new Error("Missing projected tool");
  return block;
}

let root: Root;
let container: HTMLDivElement;
const onLoadTimelineBlock = vi.fn();
const onLiveBodyDemand = vi.fn();
let ctx: {
  showTools: boolean;
  expandTools: boolean;
  onLoadTimelineBlock: typeof onLoadTimelineBlock;
  onLiveBodyDemand: typeof onLiveBodyDemand;
};
beforeEach(() => {
  onLoadTimelineBlock.mockClear();
  onLiveBodyDemand.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  ctx = {
    showTools: false,
    expandTools: true,
    onLoadTimelineBlock,
    onLiveBodyDemand,
  };
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// Load the real module so the registry's lazy import settles inside act.
await import("../GoogleWorkspaceToolCard.tsx");
async function render(block: ToolBlock, showTools = false) {
  await act(async () =>
    root.render(renderToolBlock(block, { ...ctx, showTools })),
  );
}

function expectLoading() {
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Loading…",
  );
  expect(container.querySelector("table")).toBeNull();
  expect(container.textContent).not.toContain("0 events");
}

function expectCalendar(eventTitle: string) {
  expect(container.querySelectorAll("table")).toHaveLength(1);
  expect(container.querySelector("tbody")?.textContent).toContain(eventTitle);
  expect(container.textContent).not.toContain("Digest title");
}

function liveCompletion(body: string | typeof liveRef) {
  let state = apply(snapshot([unrelated]));
  state = stream({ type: "messageStarted", streamId: "message" }, state);
  state = stream(
    { type: "toolStarted", streamId: toolCallId, toolCallId, name, input },
    state,
  );
  return stream(
    {
      type: "toolEnded",
      streamId: toolCallId,
      card: true,
      isError: false,
      output: outputRef,
      cardPayload: body,
    },
    state,
  );
}

function hydrateLive(state: ReturnType<typeof apply>) {
  return stream(
    {
      type: "liveBody",
      key: liveKey,
      mode: "replace",
      offset: 0,
      content: calendar,
      length: calendar.length,
    },
    state,
  );
}

function hydrateDurable(
  state: ReturnType<typeof apply>,
  content: string,
  id = sessionId,
) {
  return apply(
    { type: "timelineBlockLoaded", sessionId: id, ...durableKey, content },
    state,
  );
}

describe("card payloads through the production tool registry", () => {
  it("renders the 39-event busy-week payload as one complete Calendar card", async () => {
    const state = apply(
      snapshot([
        assistant,
        {
          ...result,
          content: [{ type: "text", text: JSON.stringify(busyWeek.digest) }],
          cardPayload: JSON.stringify(busyWeek.card),
        },
      ]),
    );
    await render(tool(state));
    expect(container.querySelectorAll("table")).toHaveLength(1);
    expect(container.querySelectorAll("tbody > tr")).toHaveLength(39);
    expect(container.textContent).toContain("39 events");
    expect(container.textContent).not.toMatch(
      /Events 1–|More events|continues from event/,
    );
    expect(
      container.querySelectorAll('tbody a[href*="calendar/event?eid="]'),
    ).toHaveLength(39);
    expect(container.textContent).not.toContain("cardShown");
  });
  it("renders an inline payload in the live or durable result, with tools hidden", async () => {
    const live = liveCompletion(calendar);
    expect(tool(live)).toMatchObject({
      cardPayload: calendar,
      outputLive: outputRef,
    });
    await render(tool(live));
    expectCalendar("Live event");
    const durable = apply(
      snapshot([unrelated, assistant, { ...result, cardPayload: calendar }]),
    );
    await render(tool(durable));
    expectCalendar("Live event");
    expect(onLoadTimelineBlock).not.toHaveBeenCalled();
    expect(onLiveBodyDemand).not.toHaveBeenCalled();
  });

  it("renders an old output-backed card but never treats a payload-less digest as a card", async () => {
    const old = apply(
      snapshot([
        assistant,
        { ...result, content: [{ type: "text", text: calendar }] },
      ]),
    );
    await render(tool(old));
    expectCalendar("Live event");
    const dropped = tool(apply(snapshot([assistant, result])));
    expect(renderToolBlock(dropped, ctx)).toBeNull();
    await render(dropped, true);
    expect(container.querySelector("table")).toBeNull();
    expect(
      container.querySelector("button[aria-expanded]")?.textContent,
    ).toContain("google_calendar_list_events");
    expect(container.textContent).toContain("cardShown");
  });

  it.each(["timelineDelta", "snapshot"] as const)(
    "keeps a live-hydrated payload across a matching %s without another fetch",
    async (handoff) => {
      // Reconnect before messageCompleted: this snapshot has only a live ref.
      let state = liveCompletion(liveRef);
      state = apply(
        snapshot([unrelated], state.liveStreams),
        createInitialState(),
      );
      const unchanged = state.messages[0];
      await render(tool(state));
      expectLoading();
      expect(onLiveBodyDemand.mock.calls).toEqual([[liveKey, true]]);

      state = hydrateLive(state);
      expect(state.messages[0]).toBe(unchanged);
      expect(tool(state)).toMatchObject({
        cardPayload: calendar,
        output: "",
        outputLive: outputRef,
      });
      await render(tool(state));
      expectCalendar("Live event");
      expect(onLiveBodyDemand.mock.calls).toEqual([
        [liveKey, true],
        [liveKey, false],
      ]);

      const entry = lazyResult(calendar);
      state =
        handoff === "snapshot"
          ? apply(snapshot([unrelated, assistant, entry]), state)
          : stream(
              { type: "timelineDelta", entries: [assistant, entry] },
              state,
            );
      expect(state.messages[0]).toBe(unchanged);
      expect(tool(state).cardPayloadLazy).toBeUndefined();
      await render(tool(state));
      expectCalendar("Live event");
      expect(onLoadTimelineBlock).not.toHaveBeenCalled();
    },
  );

  it.each(["timelineDelta", "snapshot"] as const)(
    "discards a same-length live payload on a mismatching %s and fetches the durable body",
    async (handoff) => {
      let state = hydrateLive(liveCompletion(liveRef));
      const unchanged = state.messages[0];
      await render(tool(state));
      expectCalendar("Live event");
      expect(corrected.length).toBe(calendar.length);
      const entry = lazyResult(corrected);
      state =
        handoff === "snapshot"
          ? apply(snapshot([unrelated, assistant, entry]), state)
          : stream(
              { type: "timelineDelta", entries: [assistant, entry] },
              state,
            );
      expect(tool(state).cardPayload).toBeUndefined();
      await render(tool(state));
      expectLoading();
      expect(onLoadTimelineBlock.mock.calls).toEqual([
        [result.id, 0, "toolCardPayload"],
      ]);
      expect(hydrateDurable(state, calendar, "other-session")).toBe(state);
      state = hydrateDurable(state, corrected);
      expect(state.messages[0]).toBe(unchanged);
      await render(tool(state));
      expectCalendar("Next event");
      expect(onLoadTimelineBlock).toHaveBeenCalledTimes(1);
    },
  );

  it("requests a lazy result after reload, and renders a read failure instead of the digest", async () => {
    const initial = snapshot([unrelated, assistant, lazyResult(calendar)]);
    let state = apply(initial);
    const unchanged = state.messages[0];
    await render(tool(state));
    expectLoading();
    expect(onLoadTimelineBlock.mock.calls).toEqual([
      [result.id, 0, "toolCardPayload"],
    ]);

    const failure = "That timeline block is no longer available.";
    state = apply(
      {
        type: "timelineBlockFailed",
        sessionId,
        ...durableKey,
        reason: "unavailable",
        message: failure,
      },
      state,
    );
    expect(state.messages[0]).toBe(unchanged);
    await render(tool(state));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      failure,
    );
    expect(container.querySelector("table, [role=status]")).toBeNull();
    expect(onLoadTimelineBlock).toHaveBeenCalledTimes(1);

    state = apply(initial, state);
    await render(tool(state));
    expectLoading();
    state = hydrateDurable(state, calendar);
    await render(tool(state));
    expectCalendar("Live event");
    // Same-session resync after hydration needs no repeat request.
    await render(tool(apply(initial, state)));
    expectCalendar("Live event");
    expect(onLoadTimelineBlock).toHaveBeenCalledTimes(2);
  });

  it("does not invent a result when a crash discards the live streams before append", () => {
    const live = hydrateLive(liveCompletion(liveRef));
    expect(tool(live).cardPayload).toBe(calendar);
    const recovered = apply(snapshot([unrelated]), live);
    expect(recovered.timeline).toEqual([unrelated]);
    expect(recovered.liveStreams).toEqual([]);
    expect(
      recovered.messages
        .flatMap((row) => row.blocks)
        .some((b) => b.kind === "tool"),
    ).toBe(false);
  });
});
