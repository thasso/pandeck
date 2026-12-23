// @vitest-environment jsdom
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, ServerMessage } from "@assistant/shared";
import { describeTimelineCache } from "@assistant/shared/runtime";
import { bodyContentHash } from "@assistant/shared/session";
import type { SessionTimelineCacheRecord } from "./lib/sessionTimelineCache.ts";

/**
 * What opening a chat COSTS, in counts (Task-435). Never durations: this file
 * exists to keep the switch from growing a second transcript read or a second
 * `loadSession`, both of which are invisible until a phone on a slow disk shows
 * the pending panel for a beat too long.
 *
 * A row tap warms the optional timeline read that `loadSession` joins. A
 * timely hit offers its range descriptor; a stall must not stop navigation.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const reads: string[] = [];
const deferredReads: { resolve: () => void; reject: () => void }[] = [];

function record(sessionId: string): SessionTimelineCacheRecord {
  return {
    version: 2,
    sessionId,
    timeline: [
      { id: "e1", seq: 1 } as SessionTimelineCacheRecord["timeline"][number],
    ],
    descriptor: {
      projectionVersion: 1,
      startIndex: 0,
      entryCount: 1,
      lastEntryId: "e1",
      lastEntrySeq: 1,
      fingerprint: `fp-${sessionId}`,
    },
    savedAt: 1,
  };
}

const deletes: string[] = [];
const persisted = new Map<string, SessionTimelineCacheRecord>();

vi.mock(import("./lib/sessionTimelineCache.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadSessionTimelineCache: (sessionId: string) => {
    reads.push(sessionId);
    const cached = persisted.get(sessionId) ?? record(sessionId);
    return new Promise<SessionTimelineCacheRecord>((resolve, reject) => {
      deferredReads.push({
        resolve: () => resolve(cached),
        reject: () => reject(new Error("IndexedDB read failed")),
      });
    });
  },
  saveSessionTimelineCache: async (record: SessionTimelineCacheRecord) => {
    persisted.set(record.sessionId, record);
  },
  deleteSessionTimelineCache: async (sessionId: string) => {
    deletes.push(sessionId);
    persisted.delete(sessionId);
  },
}));

const { useAssistant } = await import("./hooks/useAssistant.ts");
const { useSessionRouting } = await import("./hooks/useSessionRouting.ts");

class ScenarioSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static instances: ScenarioSocket[] = [];

  readyState = ScenarioSocket.CONNECTING;
  sent: ClientMessage[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    ScenarioSocket.instances.push(this);
  }

  open(): void {
    this.readyState = ScenarioSocket.OPEN;
    this.onopen?.();
  }

  receive(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  send(source: string): void {
    this.sent.push(JSON.parse(source) as ClientMessage);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function readyMessage(): Extract<ServerMessage, { type: "ready" }> {
  return {
    type: "ready",
    onboarding: "complete",
    serverBuild: { version: "0.0.0-test" },
    state: null,
    models: [],
    agents: [],
    settings: {},
    speechToText: {
      configured: false,
      availableModelIds: [],
      maxUtteranceSeconds: 120,
    },
    slashCommands: [],
    contextInfo: null,
  };
}

let actions: ReturnType<typeof useAssistant>["actions"] | null = null;
let uiState: ReturnType<typeof useAssistant>["state"] | null = null;

function AssistantHarness({ isolated = false }: { isolated?: boolean }) {
  const assistant = useAssistant({ isolated });
  actions = assistant.actions;
  uiState = assistant.state;
  return null;
}

async function connect(isolated = false) {
  await act(async () => root!.render(<AssistantHarness isolated={isolated} />));
  const socket = ScenarioSocket.instances[0]!;
  await act(async () => socket.open());
  return socket;
}

const loads = (socket: ScenarioSocket) =>
  socket.sent.filter((message) => message.type === "loadSession");

const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const go = (id: string) => {
  window.history.replaceState(null, "", `/sessions/${id}`);
  return act(async () => actions!.loadSession(id));
};

function entry(seq: number): SessionTimelineCacheRecord["timeline"][number] {
  return {
    id: `e${seq}`,
    seq,
    createdAt: "2026-01-01T00:00:00.000Z",
    type: "message",
    role: "user",
    origin: { kind: "human" },
    content: [{ type: "text", text: "hi" }],
  };
}

function windowedSnapshot(
  sessionId: string,
  timelineStart = 400,
): Extract<ServerMessage, { type: "snapshot" }> {
  return {
    type: "snapshot",
    state: {
      sessionId,
      harness: "pi",
      agentType: "assistant",
      thinkingLevel: "off",
    },
    contextInfo: null as never,
    snapshot: {
      sessionId,
      runState: "idle",
      timeline: [entry(timelineStart + 1)],
      timelineStart,
      totalEntryCount: timelineStart + 1,
      streaming: [],
    },
  };
}

const OUTPUT = {
  entryId: "result",
  blockIndex: 0,
  kind: "toolOutput",
} as const;

function lazyOutputSnapshot(sessionId: string, full: string) {
  const msg = windowedSnapshot(sessionId, 0);
  msg.snapshot.timeline = [
    {
      id: OUTPUT.entryId,
      seq: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      type: "message",
      role: "toolResult",
      toolCallId: "call",
      content: [
        {
          type: "text",
          text: full.slice(0, 8),
          lazy: {
            ...OUTPUT,
            contentHash: bodyContentHash(full),
            fullLength: full.length,
            previewLength: 8,
          },
        },
      ],
    },
  ];
  return msg;
}

const outputReads = (socket: ScenarioSocket) =>
  socket.sent.filter((msg) => msg.type === "loadTimelineBlock");

const loadOutput = () =>
  actions!.loadTimelineBlock(OUTPUT.entryId, OUTPUT.blockIndex, OUTPUT.kind);

function answerOutput(
  socket: ScenarioSocket,
  sessionId: string,
  content: string,
) {
  socket.receive({
    type: "timelineBlockLoaded",
    sessionId,
    ...OUTPUT,
    content,
  });
}

function currentOutput() {
  const row = uiState!.timeline[0];
  const block = row?.type === "message" ? row.content[0] : undefined;
  if (block?.type !== "text") throw new Error("Missing tool output");
  return block;
}

/** An accepted base plus one new entry, with the server's whole-range check. */
function appendTo(base: SessionTimelineCacheRecord) {
  const start = base.descriptor.startIndex + base.descriptor.entryCount;
  const answer = windowedSnapshot(base.sessionId, start);
  answer.snapshot.timelineBase = base.descriptor;
  answer.snapshot.timelineCache = describeTimelineCache(
    [...base.timeline, ...answer.snapshot.timeline],
    base.descriptor.startIndex,
  );
  return answer;
}

async function warm(count: number, prefix = "warm") {
  const first = deferredReads.length;
  await act(async () => {
    for (let i = 0; i < count; i++)
      actions!.warmSessionTimeline(`${prefix}-${i}`);
    for (const read of deferredReads.slice(first)) read.resolve();
  });
}

/** The route→server half of the app: the one caller of `loadSession`. */
function RoutingHarness({
  path,
  currentId,
  loadSession,
}: {
  path: string;
  currentId?: string;
  loadSession: (id: string) => void;
}) {
  const { navigate } = useSessionRouting({
    connected: true,
    hydrated: true,
    sessions: [],
    currentId,
    hasMessages: false,
    sessionListFresh: true,
    viewedIdentity: false,
    loadSession,
    openPermanentAssistant: () => {},
  });
  useEffect(() => {
    if (location.pathname !== path) navigate(path);
  }, [navigate, path]);
  return null;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/sessions/create");
  reads.length = 0;
  deletes.length = 0;
  persisted.clear();
  deferredReads.length = 0;
  vi.useFakeTimers();
  actions = null;
  uiState = null;
  ScenarioSocket.instances = [];
  vi.stubGlobal("WebSocket", ScenarioSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ profiles: [], modelsByProfile: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("durable block reuse across sessions", () => {
  it("keeps the active body and pending read through byte pressure, then reads an evicted ref once on reopen", async () => {
    const socket = await connect();
    const full = "x".repeat(768 * 1024);
    const a = lazyOutputSnapshot("s-a", full);
    const b = lazyOutputSnapshot("s-b", full);
    await act(async () => socket.receive(a));
    await act(async () => loadOutput());
    await act(async () => answerOutput(socket, "s-a", full));
    const hydrated = currentOutput();
    expect(hydrated.text).toBe(full);
    expect(hydrated.lazy).toBeUndefined();

    // Late answers still belong to their own session. Enough cache pressure
    // to evict A must not strip its currently rendered body.
    await act(async () => {
      answerOutput(socket, "s-b", full);
      answerOutput(socket, "s-c", full);
    });
    expect(currentOutput()).toBe(hydrated);
    await act(async () => socket.receive(a));
    expect(currentOutput().text).toBe(full);
    expect(currentOutput().lazy).toBeUndefined();

    // A real switch discards A's reducer-held view. B can replay its answer.
    await act(async () => socket.receive(b));
    await act(async () => loadOutput());
    expect(outputReads(socket)).toHaveLength(1);
    expect(currentOutput().lazy).toBeUndefined();
    await act(async () => socket.receive(a));
    await act(async () => loadOutput());
    expect(outputReads(socket)).toHaveLength(2);
    expect(currentOutput().lazy).toBeDefined();

    await act(async () => {
      answerOutput(socket, "s-d", full);
      answerOutput(socket, "s-e", full);
      loadOutput();
    });
    expect(outputReads(socket)).toHaveLength(2);
    await act(async () => answerOutput(socket, "s-a", full));
    expect(currentOutput().text).toBe(full);
    expect(currentOutput().lazy).toBeUndefined();
  });

  it("settles a scheduled retry on oversized success without losing another session's hit", async () => {
    const socket = await connect();
    const full = "x".repeat(2 * 1024 * 1024 + 1);
    const a = lazyOutputSnapshot("s-a", full);
    const b = lazyOutputSnapshot("s-b", "small reusable output");
    await act(async () => socket.receive(a));
    await act(async () => loadOutput());
    await act(async () =>
      socket.receive({
        type: "timelineBlockFailed",
        sessionId: "s-a",
        ...OUTPUT,
        reason: "error",
        message: "Transient failure",
      }),
    );
    // An effect can ask again before the delayed retry. The success answers
    // both, even if it can't leave a cache entry for the timer to see.
    await act(async () => loadOutput());
    expect(outputReads(socket)).toHaveLength(2);
    await act(async () => {
      answerOutput(socket, "s-b", "small reusable output");
      answerOutput(socket, "s-a", full);
    });
    expect(currentOutput().text).toBe(full);
    expect(currentOutput().lazy).toBeUndefined();
    await tick(2_000);
    expect(outputReads(socket)).toHaveLength(2);
    await act(async () => socket.receive(b));
    await act(async () => loadOutput());
    expect(outputReads(socket)).toHaveLength(2);
    expect(currentOutput().text).toBe("small reusable output");
    await act(async () => socket.receive(a));
    await act(async () => {
      loadOutput();
      loadOutput();
    });
    expect(outputReads(socket)).toHaveLength(3);
    expect(currentOutput().lazy).toBeDefined();
  });

  it("replays every body kind by its own key and keeps unchanged refs hydrated on resnapshot", async () => {
    const socket = await connect();
    const full = "the entire output";
    const a = lazyOutputSnapshot("s-a", full);
    const result = a.snapshot.timeline[0];
    if (result?.type !== "message" || result.role !== "toolResult")
      throw new Error("Missing result");
    const card = '{"title":"not the model output"}';
    const cardRef = { ...OUTPUT, kind: "toolCardPayload" } as const;
    const reasoning = "complete reasoning";
    const thinkingRef = {
      entryId: "call-entry",
      blockIndex: 0,
      kind: "thinking",
    } as const;
    const inputRef = {
      entryId: "call-entry",
      blockIndex: 1,
      kind: "toolInput",
    } as const;
    const lazy = <
      T extends typeof cardRef | typeof thinkingRef | typeof inputRef,
    >(
      ref: T,
      value: string,
    ) => ({
      ...ref,
      contentHash: bodyContentHash(value),
      fullLength: value.length,
      previewLength: 0,
    });
    a.snapshot.totalEntryCount = 2;
    a.snapshot.timeline = [
      { ...result, cardPayloadLazy: lazy(cardRef, card) },
      {
        id: "call-entry",
        seq: 2,
        createdAt: result.createdAt,
        type: "message",
        role: "assistant",
        content: [
          { type: "thinking", text: "", lazy: lazy(thinkingRef, reasoning) },
          {
            type: "toolCall",
            toolCallId: "call",
            name: "tool",
            input: null,
            inputLazy: lazy(inputRef, "false"),
          },
        ],
      },
    ];
    const bodies = [
      [OUTPUT, full],
      [cardRef, card],
      [thinkingRef, reasoning],
      [inputRef, false],
    ] as const;
    function expectHydrated() {
      expect(uiState!.timeline).toMatchObject([
        { cardPayload: card, content: [{ text: full }] },
        { content: [{ text: reasoning }, { input: false }] },
      ]);
      expect(currentOutput().lazy).toBeUndefined();
    }

    await act(async () => socket.receive(a));
    await act(async () => {
      for (const [ref] of bodies)
        actions!.loadTimelineBlock(ref.entryId, ref.blockIndex, ref.kind);
    });
    expect(outputReads(socket)).toHaveLength(4);
    await act(async () => {
      for (const [ref, content] of bodies)
        socket.receive({
          type: "timelineBlockLoaded",
          sessionId: "s-a",
          ...ref,
          content,
        });
    });
    expectHydrated();
    await act(async () => socket.receive(windowedSnapshot("s-b", 0)));
    await act(async () => socket.receive(a));
    await act(async () => {
      for (const [ref] of bodies)
        actions!.loadTimelineBlock(ref.entryId, ref.blockIndex, ref.kind);
    });
    expect(outputReads(socket)).toHaveLength(4);
    expectHydrated();
    await act(async () => socket.receive(a));
    expectHydrated();

    await act(async () =>
      socket.receive(lazyOutputSnapshot("s-a", "new body for this output")),
    );
    expect(currentOutput().lazy).toBeDefined();
  });
});

describe("session switch request counts", () => {
  it("boots with one cache read, and connects with the descriptor it answers", async () => {
    window.history.replaceState(null, "", "/sessions/s-boot");
    await act(async () =>
      root!.render(
        <StrictMode>
          <AssistantHarness />
        </StrictMode>,
      ),
    );

    // The read is started by the first render, and the socket waits for it:
    // the descriptor rides on the connection URL, which is what makes the
    // server's first snapshot a tail.
    expect(reads).toEqual(["s-boot"]);
    expect(ScenarioSocket.instances).toHaveLength(0);

    await act(async () => deferredReads[0]!.resolve());
    const socket = ScenarioSocket.instances[0]!;
    expect(socket.url).toContain("sessionId=s-boot");
    expect(socket.url).toContain("tlf=fp-s-boot");

    // Viewing the session the app booted on reuses that read.
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    await act(async () => actions!.loadSession("s-boot"));
    expect(reads).toEqual(["s-boot"]);
    expect(
      socket.sent.filter((message) => message.type === "loadSession"),
    ).toHaveLength(1);

    // R2 across a dropped socket: the prefix is in memory, so the reconnect
    // re-attaches against it — no second read, and the answer is still a tail,
    // which is what lets the rows on screen stay there.
    await act(async () => socket.close());
    await tick(1_000);
    expect(reads).toEqual(["s-boot"]);
    expect(ScenarioSocket.instances[1]!.url).toContain("tlf=fp-s-boot");
  });

  it("reads a switched-to session's cache once across warm and load", async () => {
    await act(async () => root!.render(<AssistantHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    expect(reads).toEqual([]);

    // Tapping the row warms the read; the navigation that follows joins it.
    await act(async () => actions!.warmSessionTimeline("s-b"));
    window.history.replaceState(null, "", "/sessions/s-b");
    await act(async () => actions!.loadSession("s-b"));
    expect(reads).toEqual(["s-b"]);

    await tick(299);
    expect(loads(socket)).toEqual([]);
    await act(async () => deferredReads[0]!.resolve());
    expect(loads(socket)).toEqual([
      {
        type: "loadSession",
        id: "s-b",
        timelineCache: record("s-b").descriptor,
      },
    ]);

    // Re-viewing it later answers from memory: no second read, no second load
    // without one.
    await act(async () => actions!.loadSession("s-b"));
    expect(reads).toEqual(["s-b"]);
    expect(
      socket.sent.filter((message) => message.type === "loadSession"),
    ).toHaveLength(2);
  });

  it("connects a deep link once at the deadline, ignoring a late hit on reconnect", async () => {
    window.history.replaceState(null, "", "/sessions/s-boot");
    await act(async () =>
      root!.render(
        <StrictMode>
          <AssistantHarness />
        </StrictMode>,
      ),
    );
    expect(reads).toEqual(["s-boot"]);
    await tick(299);
    expect(ScenarioSocket.instances).toHaveLength(0);
    await tick(1);
    expect(ScenarioSocket.instances).toHaveLength(1);
    const socket = ScenarioSocket.instances[0]!;
    expect(socket.url).toMatch(/\?sessionId=s-boot$/);

    await act(async () => deferredReads[0]!.resolve());
    expect(ScenarioSocket.instances).toHaveLength(1);
    await act(async () => socket.close());
    await tick(1_000);
    expect(ScenarioSocket.instances).toHaveLength(2);
    expect(ScenarioSocket.instances[1]!.url).toMatch(/\?sessionId=s-boot$/);
    expect(reads).toEqual(["s-boot"]);
  });

  it.each(["resolve", "reject"] as const)(
    "keeps a fresh read independent of a late %s after a joined deadline",
    async (settle) => {
      const socket = await connect();
      await act(async () => actions!.warmSessionTimeline("s-b"));
      await tick(250);
      await go("s-b");
      await tick(49);
      expect(reads).toEqual(["s-b"]);
      expect(loads(socket)).toEqual([]);
      await tick(1);
      expect(loads(socket)).toEqual([{ type: "loadSession", id: "s-b" }]);

      // Revisit while the original IndexedDB request is still stuck.
      await go("s-b");
      expect(reads).toEqual(["s-b", "s-b"]);
      await act(async () => deferredReads[0]![settle]());
      await act(async () => actions!.warmSessionTimeline("s-b"));
      expect(reads).toEqual(["s-b", "s-b"]);
      expect(loads(socket)).toHaveLength(1);
      await act(async () => deferredReads[1]!.resolve());
      expect(loads(socket).slice(1)).toEqual([
        {
          type: "loadSession",
          id: "s-b",
          timelineCache: record("s-b").descriptor,
        },
      ]);
    },
  );

  it("loads once without a descriptor on an early read rejection", async () => {
    const socket = await connect();
    const before = vi.getTimerCount();
    await go("s-b");
    await act(async () => deferredReads[0]!.reject());
    expect(loads(socket)).toEqual([{ type: "loadSession", id: "s-b" }]);
    expect(vi.getTimerCount()).toBe(before);
    await tick(300);
    expect(loads(socket)).toHaveLength(1);
  });

  it.each([0, 300])(
    "keeps an accepted window when disk answers after it (after %d ms)",
    async (delay) => {
      const socket = await connect();
      await go("s-b");
      await tick(delay);
      await act(async () => socket.receive(windowedSnapshot("s-b")));
      await act(async () => deferredReads[0]!.resolve());
      // A matching snapshot does not necessarily attach the pending view.
      // Before the deadline it supplies the base for that one deferred load;
      // after the deadline the load is already sent. Disk cannot replace it.
      expect(loads(socket)).toHaveLength(1);
      if (!delay)
        expect(loads(socket)[0]?.timelineCache).toMatchObject({
          startIndex: 400,
          lastEntryId: "e401",
        });
      expect(uiState!.timelineStart).toBe(400);
      await go("s-b");
      expect(loads(socket).at(-1)?.timelineCache).toMatchObject({
        startIndex: 400,
        entryCount: 1,
        lastEntryId: "e401",
      });
    },
  );

  it("does not replace a retained older range when disk answers late", async () => {
    const socket = await connect(true);
    await act(async () => actions!.loadSession("s-panel"));
    await tick(300);
    await act(async () => socket.receive(windowedSnapshot("s-panel")));
    await act(async () => actions!.loadOlderTimeline());
    await act(async () =>
      socket.receive({
        type: "timelineRange",
        sessionId: "s-panel",
        beforeSeq: 401,
        timelineStart: 399,
        entries: [entry(400)],
        totalEntryCount: 401,
      }),
    );
    await act(async () => actions!.loadSession("s-panel"));
    const base = loads(socket).at(-1)?.timelineCache;
    expect(base).toMatchObject({
      startIndex: 399,
      entryCount: 2,
      lastEntryId: "e401",
    });
    await act(async () => deferredReads[0]!.resolve());
    const next = windowedSnapshot("s-panel", 401);
    if (base) next.snapshot.timelineBase = base;
    await act(async () => socket.receive(next));
    expect(uiState!.timeline.map(({ id }) => id)).toEqual([
      "e400",
      "e401",
      "e402",
    ]);
    expect(loads(socket)).toHaveLength(2);
    expect(deletes).toEqual([]);
  });

  it.each(["archiveSession", "deleteSession"] as const)(
    "does not resurrect a read invalidated by %s",
    async (invalidate) => {
      const socket = await connect();
      await go("s-b");
      await act(async () => actions![invalidate]("s-b"));
      await act(async () => deferredReads[0]!.resolve());
      expect(loads(socket)).toEqual([]);
      expect(deletes).toEqual(["s-b"]);
      await go("s-b");
      expect(reads).toEqual(["s-b", "s-b"]);
      await tick(300);
      expect(loads(socket)).toEqual([{ type: "loadSession", id: "s-b" }]);
    },
  );

  it("does not resurrect a pending read when corrupt recovery sends its own load", async () => {
    const socket = await connect();
    await go("s-b");
    const corrupt = windowedSnapshot("s-b", 1);
    corrupt.snapshot.timelineBase = record("s-b").descriptor;
    await act(async () => socket.receive(corrupt));
    await act(async () => deferredReads[0]!.resolve());
    expect(loads(socket)).toHaveLength(1);
    expect(loads(socket)[0]?.timelineCache?.entryCount).toBe(0);
    expect(deletes).toEqual(["s-b"]);
    await go("s-b");
    expect(reads).toEqual(["s-b", "s-b"]);
  });

  it("drops superseded A and B waits and loads only C", async () => {
    const socket = await connect();
    await go("s-a");
    await go("s-b");
    await go("s-c");
    await act(async () => deferredReads[0]!.resolve());
    await tick(300);
    await act(async () => deferredReads[1]!.resolve());
    expect(loads(socket)).toEqual([{ type: "loadSession", id: "s-c" }]);
  });

  it("sends the final X load even when the first X reply arrives during its read", async () => {
    const socket = await connect();
    await go("s-x");
    await act(async () => deferredReads[0]!.reject());
    await go("s-y");
    await act(async () => deferredReads[1]!.reject());
    expect(loads(socket)).toEqual([
      { type: "loadSession", id: "s-x" },
      { type: "loadSession", id: "s-y" },
    ]);

    await go("s-x");
    expect(reads).toEqual(["s-x", "s-y", "s-x"]);
    // These are replies to the first two requests, not the new X navigation.
    await act(async () => {
      socket.receive(windowedSnapshot("s-x"));
      socket.receive(windowedSnapshot("s-y"));
    });
    await act(async () => deferredReads[2]!.resolve());
    await tick(300);
    expect(loads(socket).map(({ id }) => id)).toEqual(["s-x", "s-y", "s-x"]);
    expect(loads(socket)[2]?.timelineCache).toMatchObject({
      startIndex: 400,
      lastEntryId: "e401",
    });
  });

  it("reattaches a reopened panel even when the released view's reply arrives first", async () => {
    const socket = await connect(true);
    await act(async () => actions!.loadSession("s-x"));
    await act(async () => deferredReads[0]!.reject());
    expect(loads(socket)).toEqual([{ type: "loadSession", id: "s-x" }]);
    await act(async () => actions!.releaseSessionView("s-x"));
    await act(async () => actions!.loadSession("s-x"));
    expect(reads).toEqual(["s-x", "s-x"]);

    await act(async () => socket.receive(windowedSnapshot("s-x")));
    await act(async () => deferredReads[1]!.resolve());
    await tick(300);
    const viewCommands = socket.sent.filter(
      (message) =>
        message.type === "loadSession" || message.type === "releaseSessionView",
    );
    expect(viewCommands).toEqual([
      { type: "loadSession", id: "s-x" },
      { type: "releaseSessionView", sessionId: "s-x" },
      {
        type: "loadSession",
        id: "s-x",
        timelineCache: expect.objectContaining({
          startIndex: 400,
          lastEntryId: "e401",
        }),
      },
    ]);
  });

  it("does not load a main route that was left without selecting another session", async () => {
    const socket = await connect();
    await go("s-b");
    window.history.replaceState(null, "", "/sessions/create");
    await tick(300);
    expect(loads(socket)).toEqual([]);
  });

  it("drops a pending load when an isolated panel releases the view", async () => {
    const socket = await connect(true);
    await act(async () => actions!.loadSession("s-panel"));
    await act(async () => actions!.releaseSessionView("s-panel"));
    await act(async () => socket.receive(windowedSnapshot("s-panel")));
    await tick(300);
    await act(async () => deferredReads[0]!.resolve());
    expect(loads(socket)).toEqual([]);
    expect(socket.sent).toContainEqual({
      type: "releaseSessionView",
      sessionId: "s-panel",
    });
  });

  it.each([true, false])(
    "lets the reconnect URL restore the route without a queued load (cache hit: %s)",
    async (hit) => {
      const socket = await connect();
      await go("s-b");
      await act(async () => socket.close());
      if (hit) await act(async () => deferredReads[0]!.resolve());
      await tick(1_000);
      const reconnected = ScenarioSocket.instances[1]!;
      const params = new URL(reconnected.url).searchParams;
      expect(params.get("sessionId")).toBe("s-b");
      expect(params.get("tlf")).toBe(hit ? "fp-s-b" : null);
      await act(async () => reconnected.open());
      expect(loads(reconnected)).toEqual([]);
    },
  );

  it("does not repeat the reconnect URL's own attachment", async () => {
    const socket = await connect();
    await act(async () => socket.receive(readyMessage()));
    await act(async () => socket.close());
    window.history.replaceState(null, "", "/sessions/s-b");
    await tick(1_000);
    const reconnected = ScenarioSocket.instances[1]!;
    expect(reconnected.url).toMatch(/\?sessionId=s-b$/);
    await act(async () => reconnected.open());
    await go("s-b");
    expect(reads).toEqual(["s-b"]);

    await act(async () => {
      reconnected.receive(windowedSnapshot("s-b"));
      reconnected.receive(readyMessage());
    });
    await act(async () => deferredReads[0]!.resolve());
    await tick(300);
    expect(loads(reconnected)).toEqual([]);
    expect(uiState!.timelineStart).toBe(400);
  });

  it("unmounts during boot without a timer or a later connection", async () => {
    window.history.replaceState(null, "", "/sessions/s-boot");
    await act(async () => root!.render(<AssistantHarness />));
    await act(async () => {
      root!.unmount();
      root = null;
    });
    expect(vi.getTimerCount()).toBe(0);
    await tick(300);
    await act(async () => deferredReads[0]!.resolve());
    expect(ScenarioSocket.instances).toEqual([]);
  });

  it("asks for older entries only when the reader does, and once", async () => {
    await act(async () => root!.render(<AssistantHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });

    await act(async () => socket.receive(windowedSnapshot("s-w")));
    const ranges = () =>
      socket.sent.filter((message) => message.type === "loadTimelineRange");
    // Opening it is ONE snapshot and nothing else: older entries are not
    // speculatively fetched.
    expect(ranges()).toHaveLength(0);

    await act(async () => actions!.loadOlderTimeline());
    expect(ranges()).toHaveLength(1);

    // A second tap while the first is in flight is not a second request.
    await act(async () => actions!.loadOlderTimeline());
    expect(ranges()).toHaveLength(1);
  });

  it("re-requests a window when the cached range renders nothing", async () => {
    // Task 450: the server accepted the browser's anchor, so the answer is only
    // the tail after it — and here that tail plus the cached range projects to
    // ZERO rows (a range of orphan tool results). Rendering it would leave a
    // blank transcript, and the same record would be re-saved on every open, so
    // the load is retried with an empty descriptor: an authoritative window.
    window.history.replaceState(null, "", "/sessions/s-boot");
    await act(async () => root!.render(<AssistantHarness />));
    await act(async () => deferredReads[0]!.resolve());
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });

    await act(async () =>
      socket.receive({
        type: "snapshot",
        state: {
          sessionId: "s-boot",
          harness: "pi",
          agentType: "assistant",
          thinkingLevel: "off",
        },
        contextInfo: null as never,
        snapshot: {
          sessionId: "s-boot",
          runState: "idle",
          timeline: [
            {
              id: "e2",
              seq: 2,
              createdAt: "2026-01-01T00:00:00.000Z",
              type: "message",
              role: "toolResult",
              toolCallId: "tc-2",
              content: [{ type: "text", text: "output" }],
              isError: false,
            },
          ],
          timelineStart: 1,
          totalEntryCount: 2,
          timelineBase: record("s-boot").descriptor,
          streaming: [],
        },
      }),
    );

    const loads = socket.sent.filter(
      (message): message is Extract<ClientMessage, { type: "loadSession" }> =>
        message.type === "loadSession",
    );
    expect(loads).toHaveLength(1);
    expect(loads[0]!.id).toBe("s-boot");
    expect(loads[0]!.timelineCache?.entryCount).toBe(0);
    expect(deletes).toEqual(["s-boot"]);
    // Nothing was rendered from the poisoned splice while the retry is in flight.
    expect(uiState!.timeline).toEqual([]);
  });

  it("keeps eight recent timelines through 24 switches and rereads an evicted one", async () => {
    const socket = await connect();
    const show = async (id: string) => {
      await go(id);
      await act(async () => deferredReads.at(-1)!.reject());
      await act(async () => socket.receive(windowedSnapshot(id)));
    };
    for (let i = 0; i < 16; i++) await show(`s-${i}`);

    // The eighth newest hits. Moving it to the front makes it survive a
    // further switch; its next-oldest neighbour leaves the in-memory cache.
    const recent = persisted.get("s-8")!;
    await go("s-8");
    expect(reads).toHaveLength(16);
    expect(loads(socket).at(-1)?.timelineCache).toEqual(recent.descriptor);
    await act(async () => socket.receive(appendTo(recent)));
    await show("s-16");
    expect(reads).toHaveLength(17);
    await go("s-9");
    expect(reads.at(-1)).toBe("s-9");
    await act(async () => deferredReads.at(-1)!.reject());
    await act(async () => socket.receive(windowedSnapshot("s-9")));
    for (let i = 17; i < 24; i++) await show(`s-${i}`);

    const original = persisted.get("s-0")!;
    await go("s-0");
    expect(reads).toEqual([
      ...Array.from({ length: 17 }, (_, i) => `s-${i}`),
      "s-9",
      ...Array.from({ length: 7 }, (_, i) => `s-${17 + i}`),
      "s-0",
    ]);
    expect(loads(socket)).toHaveLength(26);
    await act(async () => deferredReads.at(-1)!.resolve());
    expect(loads(socket).at(-1)?.timelineCache).toEqual(original.descriptor);
    await act(async () => socket.receive(appendTo(original)));
    expect(uiState!.timelineStart).toBe(400);
    expect(uiState!.timeline.map(({ id }) => id)).toEqual(["e401", "e402"]);
    expect(loads(socket)).toHaveLength(27);
    expect(deletes).toEqual([]);
  });

  it("holds the viewed record and both promises of the same base under pressure", async () => {
    const socket = await connect();
    await act(async () => socket.receive(windowedSnapshot("view")));
    const base = persisted.get("view")!;
    await warm(12);
    await go("view");
    await go("view");
    expect(loads(socket).map((load) => load.timelineCache)).toEqual([
      base.descriptor,
      base.descriptor,
    ]);

    // A window for the same id does not answer either promise. A third load
    // now advertises a different record for that id.
    await act(async () => socket.receive(windowedSnapshot("view", 500)));
    const newer = persisted.get("view")!;
    await go("view");
    expect(loads(socket).at(-1)?.timelineCache).toEqual(newer.descriptor);
    await act(async () => socket.receive(windowedSnapshot("other")));
    await warm(12, "another");

    for (const promised of [base, base, newer]) {
      await act(async () => socket.receive(appendTo(promised)));
      expect(uiState!.timelineStart).toBe(promised.descriptor.startIndex);
      expect(uiState!.timeline).toEqual([
        ...promised.timeline,
        entry(promised.descriptor.lastEntrySeq! + 1),
      ]);
    }
    expect(loads(socket)).toHaveLength(3);
    expect(deletes).toEqual([]);
  });

  it("omits new promises at capacity and admits them again after matched replies", async () => {
    const socket = await connect();
    const bases: SessionTimelineCacheRecord[] = [];
    for (let i = 0; i < 9; i++) {
      const id = `offered-${i}`;
      await act(async () => socket.receive(windowedSnapshot(id, 400 + i)));
      bases.push(persisted.get(id)!);
      await go(id);
    }
    expect(loads(socket).map((load) => load.timelineCache)).toEqual([
      ...bases.slice(0, 8).map((base) => base.descriptor),
      undefined,
    ]);
    // A decline must match both the session and every descriptor field.
    for (const [id, rejected] of [
      ["offered-0", { ...bases[0]!.descriptor, fingerprint: "different" }],
      ["offered-8", bases[0]!.descriptor],
    ] as const) {
      const standalone = windowedSnapshot(id);
      await act(async () =>
        socket.receive({
          ...standalone,
          snapshot: { ...standalone.snapshot, timelineRejectedBase: rejected },
        }),
      );
    }
    await go("offered-8");
    expect(loads(socket).at(-1)?.timelineCache).toBeUndefined();
    await warm(12);
    await act(async () => socket.receive(appendTo(bases[0]!)));
    expect(uiState!.timelineStart).toBe(400);
    await go("offered-0");
    expect(loads(socket).at(-1)?.timelineCache?.entryCount).toBe(2);
    for (const base of bases.slice(1, 8)) {
      await act(async () => socket.receive(appendTo(base)));
      expect(uiState!.timelineStart).toBe(base.descriptor.startIndex);
    }
    expect(loads(socket)).toHaveLength(11);
    expect(deletes).toEqual([]);
  });

  it.each(["loadSession", "openPermanentAssistant"] as const)(
    "preserves loaded older pages on %s after eight completed declines",
    async (reopen) => {
      const socket = await connect(true);
      const history = Array.from({ length: 800 }, (_, i) => entry(i + 1));
      const tail = history.slice(400);
      const id = "stale-7";
      const answer = (sessionId: string) => {
        const window = windowedSnapshot(sessionId);
        if (sessionId === id && reopen === "openPermanentAssistant")
          window.state.agentType = "personal-assistant";
        return {
          ...window,
          snapshot: {
            ...window.snapshot,
            timeline: tail,
            totalEntryCount: history.length,
            timelineCache: describeTimelineCache(tail, 400),
          },
        };
      };
      for (let i = 0; i < 8; i++) {
        const sessionId = `stale-${i}`;
        await act(async () => actions!.loadSession(sessionId));
        await act(async () => deferredReads.at(-1)!.resolve());
        const offered = record(sessionId).descriptor;
        expect(loads(socket).at(-1)?.timelineCache).toEqual(offered);
        const window = answer(sessionId);
        await act(async () =>
          socket.receive({
            ...window,
            snapshot: { ...window.snapshot, timelineRejectedBase: offered },
          }),
        );
        expect(uiState!.timelineStart).toBe(400);
      }
      await act(async () => actions!.loadOlderTimeline());
      await act(async () =>
        socket.receive({
          type: "timelineRange",
          sessionId: id,
          beforeSeq: 401,
          timelineStart: 200,
          entries: history.slice(200, 400),
          totalEntryCount: history.length,
        }),
      );
      expect(uiState!.timeline).toHaveLength(600);
      await act(async () => actions!.releaseSessionView(id));
      const before = socket.sent.length;
      await act(async () => actions![reopen](id));
      const command = socket.sent
        .slice(before)
        .find((message) => message.type === reopen);
      const offered =
        command && "timelineCache" in command
          ? command.timelineCache
          : undefined;
      const fullRange = describeTimelineCache(history.slice(200), 200);
      const response = answer(id);
      // A server can splice only if the reopened panel actually offered its
      // retained range. Otherwise the standalone response drops older pages.
      if (offered?.fingerprint === fullRange.fingerprint) {
        response.snapshot.timelineBase = offered;
        response.snapshot.timelineCache = fullRange;
        response.snapshot.timelineStart = history.length;
        response.snapshot.timeline = [];
      }
      await act(async () => socket.receive(response));
      expect(uiState!.timelineStart).toBe(200);
      expect(uiState!.timeline).toEqual(history.slice(200));
      expect(offered).toEqual(fullRange);
      expect(deletes).toEqual([]);
    },
  );

  it("retires only the echoed URL offer and one of two identical command offers", async () => {
    const id = "same-base";
    const { timeline, timelineStart } = windowedSnapshot(id).snapshot;
    const base = {
      ...record(id),
      timeline,
      descriptor: describeTimelineCache(timeline, timelineStart),
    };
    persisted.set(id, base);
    window.history.replaceState(null, "", `/sessions/${id}`);
    await act(async () => root!.render(<AssistantHarness />));
    await act(async () => deferredReads[0]!.resolve());
    const socket = ScenarioSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.get("tlf")).toBe(
      base.descriptor.fingerprint,
    );
    await act(async () => socket.open());
    await go(id);
    await go(id);
    expect(loads(socket).map((load) => load.timelineCache)).toEqual([
      base.descriptor,
      base.descriptor,
    ]);
    const standalone = windowedSnapshot(id, 500);
    const decline = {
      ...standalone,
      snapshot: {
        ...standalone.snapshot,
        timelineRejectedBase: base.descriptor,
      },
    };
    await act(async () => {
      socket.receive(decline); // URL reply
      socket.receive({ ...readyMessage(), state: standalone.state });
      socket.receive(decline); // first command reply
    });
    // Replace the recent range and fill exactly the seven available slots.
    await act(async () => socket.receive(windowedSnapshot("other")));
    await warm(12);
    for (let i = 5; i < 12; i++) await go(`warm-${i}`);
    await go("warm-11");
    expect(
      loads(socket)
        .slice(2)
        .map((load) => !!load.timelineCache),
    ).toEqual([true, true, true, true, true, true, true, false]);
    await act(async () => socket.receive(appendTo(base)));
    expect(uiState!.timeline).toEqual([...base.timeline, entry(402)]);
    expect(loads(socket)).toHaveLength(10);
    expect(deletes).toEqual([]);
  });

  it("releases a declined invalidated offer without retaining or retrying its window", async () => {
    const socket = await connect();
    const id = "archived";
    await act(async () => socket.receive(windowedSnapshot(id)));
    const base = persisted.get(id)!;
    await go(id);
    await act(async () => actions!.archiveSession(id));
    await warm(7);
    for (let i = 0; i < 7; i++) await go(`warm-${i}`);
    await go("warm-6");
    expect(loads(socket).at(-1)?.timelineCache).toBeUndefined();

    const standalone = windowedSnapshot(id, 500);
    await act(async () =>
      socket.receive({
        ...standalone,
        snapshot: {
          ...standalone.snapshot,
          timelineCache: describeTimelineCache(
            standalone.snapshot.timeline,
            500,
          ),
          timelineRejectedBase: base.descriptor,
        },
      }),
    );
    expect(uiState!.timeline).toEqual(standalone.snapshot.timeline);
    expect(persisted.has(id)).toBe(false);
    expect(deletes).toEqual([id]);
    expect(loads(socket)).toHaveLength(9);
    await go("warm-6");
    expect(loads(socket).at(-1)?.timelineCache).toEqual(
      record("warm-6").descriptor,
    );
  });

  it("keeps the URL base after a newer view intent and cache pressure before ready", async () => {
    const { timeline, timelineStart } = windowedSnapshot("boot").snapshot;
    const base = {
      ...record("boot"),
      timeline,
      descriptor: describeTimelineCache(timeline, timelineStart),
    };
    persisted.set("boot", base);
    window.history.replaceState(null, "", "/sessions/boot");
    await act(async () => root!.render(<AssistantHarness />));
    await act(async () => deferredReads[0]!.resolve());
    const socket = ScenarioSocket.instances[0]!;
    expect(new URL(socket.url).searchParams.get("tlf")).toBe(
      base.descriptor.fingerprint,
    );
    await act(async () => socket.open());

    await go("new-view");
    await act(async () => deferredReads.at(-1)!.reject());
    await warm(12);
    await act(async () => socket.receive(appendTo(base)));
    expect(uiState!.timeline).toEqual([...base.timeline, entry(402)]);
    expect(loads(socket)).toEqual([{ type: "loadSession", id: "new-view" }]);
    expect(deletes).toEqual([]);
  });

  it.each(["loadSession", "openPermanentAssistant"] as const)(
    "splices the older retained panel range offered by %s after the record is replaced",
    async (reopen) => {
      const socket = await connect(true);
      const id = "retained";
      const initial = windowedSnapshot(id);
      if (reopen === "openPermanentAssistant")
        initial.state.agentType = "personal-assistant";
      await act(async () => socket.receive(initial));
      await act(async () => actions!.loadOlderTimeline());
      await act(async () =>
        socket.receive({
          type: "timelineRange",
          sessionId: id,
          beforeSeq: 401,
          timelineStart: 399,
          entries: [entry(400)],
          totalEntryCount: 401,
        }),
      );
      await act(async () => actions!.releaseSessionView(id));
      await warm(12);
      const retained = uiState!.timeline;
      await act(async () => actions![reopen](id));
      const request = socket.sent.findLast(
        (message) => message.type === reopen,
      );
      const descriptor =
        request && "timelineCache" in request
          ? request.timelineCache
          : undefined;
      expect(descriptor).toEqual(describeTimelineCache(retained, 399));
      expect(retained.map(({ id }) => id)).toEqual(["e400", "e401"]);

      await act(async () => socket.receive(windowedSnapshot(id, 500)));
      await act(async () => socket.receive(windowedSnapshot("other")));
      await warm(12, "another");
      const answer = appendTo({
        ...persisted.get(id)!,
        timeline: retained,
        descriptor: descriptor!,
      });
      await act(async () => socket.receive(answer));
      expect(uiState!.timelineStart).toBe(399);
      expect(uiState!.timeline).toEqual([...retained, entry(402)]);
      expect(deletes).toEqual([]);
      expect(loads(socket)).toHaveLength(reopen === "loadSession" ? 1 : 0);
    },
  );

  it("admits a held load on the new socket after retiring the old episode's unanswered offers", async () => {
    const socket = await connect(true);
    for (let i = 0; i < 8; i++) {
      const id = `unanswered-${i}`;
      await act(async () => socket.receive(windowedSnapshot(id)));
      await act(async () => actions!.loadSession(id));
    }
    expect(loads(socket).filter((load) => load.timelineCache)).toHaveLength(8);
    const held = "held";
    await act(async () => socket.receive(windowedSnapshot(held)));
    const base = persisted.get(held)!;
    window.dispatchEvent(new Event("online"));
    await act(async () => actions!.loadSession(held));
    expect(loads(socket)).toHaveLength(8);

    await warm(12);
    await tick(1_500);
    const fresh = ScenarioSocket.instances[1]!;
    expect(fresh).toBeDefined();
    await act(async () => fresh.open());
    expect(loads(fresh)).toEqual([
      { type: "loadSession", id: held, timelineCache: base.descriptor },
    ]);
    await act(async () => fresh.receive(windowedSnapshot("other")));
    await warm(12, "another");
    await act(async () => fresh.receive(appendTo(base)));
    expect(uiState!.timeline).toEqual([...base.timeline, entry(402)]);
    expect(loads(fresh)).toHaveLength(1);
    expect(deletes).toEqual([]);
  });

  it.each(["archiveSession", "deleteSession"] as const)(
    "can splice a sent answer after %s without caching it again",
    async (invalidate) => {
      const socket = await connect();
      const id = "invalidated";
      await act(async () => socket.receive(windowedSnapshot(id)));
      const base = persisted.get(id)!;
      await go(id);
      await act(async () => actions![invalidate](id));
      await warm(12);
      await act(async () => socket.receive(appendTo(base)));
      expect(uiState!.timeline).toEqual([...base.timeline, entry(402)]);
      expect(persisted.has(id)).toBe(false);
      expect(deletes).toEqual([id]);
      expect(loads(socket)).toHaveLength(1);
      await go(id);
      expect(reads.at(-1)).toBe(id);
      await tick(299);
      expect(loads(socket)).toHaveLength(1);
      await tick(1);
      expect(loads(socket).at(-1)).toEqual({ type: "loadSession", id });
    },
  );

  it("issues exactly one loadSession per navigation", async () => {
    const loadSession = vi.fn();
    await act(async () =>
      root!.render(
        <RoutingHarness path="/sessions/s-a" loadSession={loadSession} />,
      ),
    );
    expect(loadSession.mock.calls).toEqual([["s-a"]]);

    // Re-rendering the same route (a broadcast, a prop change) is not a
    // navigation and must not re-request the transcript.
    await act(async () =>
      root!.render(
        <RoutingHarness
          path="/sessions/s-a"
          currentId="s-a"
          loadSession={loadSession}
        />,
      ),
    );
    expect(loadSession.mock.calls).toEqual([["s-a"]]);

    await act(async () =>
      root!.render(
        <RoutingHarness
          path="/sessions/s-b"
          currentId="s-a"
          loadSession={loadSession}
        />,
      ),
    );
    expect(loadSession.mock.calls).toEqual([["s-a"], ["s-b"]]);
  });
});
