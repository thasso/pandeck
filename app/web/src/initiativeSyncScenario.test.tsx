// @vitest-environment jsdom
/**
 * The `initiatives` topic through the real socket effect: a cold subscribe asks
 * for a snapshot and one over an answered list for a digest, the snapshot or
 * digest sets the sequence baseline, a continuing batch applies quietly, and a
 * gap or a failed catch-up resubscribes for a fresh snapshot.
 *   pnpm --filter @assistant/web test src/initiativeSyncScenario.test.tsx
 */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ClientMessage,
  InitiativeSummary,
  ServerMessage,
} from "@assistant/shared";
import { useAssistant, type UIState } from "./hooks/useAssistant.ts";
import { InitiativeDetailPage } from "./components/initiative/InitiativeDetailPage.tsx";
import { InitiativesIndexPage } from "./components/initiative/InitiativesIndexPage.tsx";
import { HOSTED_LABS_DETAIL } from "../component-preview/fixtures/initiatives.ts";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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

  constructor(_url: string) {
    ScenarioSocket.instances.push(this);
  }
  open() {
    this.readyState = ScenarioSocket.OPEN;
    this.onopen?.();
  }
  receive(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  send(source: string) {
    this.sent.push(JSON.parse(source) as ClientMessage);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function readyMessage(): ServerMessage {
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

function summary(id: string, title = `Initiative ${id}`): InitiativeSummary {
  return {
    id,
    title,
    state: "active",
    progress: { total: 1, done: 0, doing: 0, startable: 1, blocked: 0 },
    sessionIds: [],
    sessionCount: 0,
    coordinatorSessionIds: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

let latestState: UIState;
let latestActions: ReturnType<typeof useAssistant>["actions"];

/** Hold the topic while the Initiatives index is on screen, as App does. */
function IndexHarness({ shown = true }: { shown?: boolean }) {
  const { actions, state } = useAssistant();
  latestState = state;
  latestActions = actions;
  useEffect(
    () => actions.setTopics(shown ? ["initiatives"] : []),
    [actions, shown],
  );
  if (!shown) return null;
  return (
    <InitiativesIndexPage
      initiatives={state.initiatives}
      fresh={state.initiativesFresh}
      refreshing={state.initiativesRefreshing}
      error={state.initiativeListError}
      onRetry={actions.retryInitiatives}
      onOpen={() => {}}
    />
  );
}

function DetailHarness({ initiativeId }: { initiativeId: string | null }) {
  const { actions, state } = useAssistant();
  latestState = state;
  useEffect(() => actions.setTopics(["initiatives"]), [actions]);
  if (initiativeId === null) return null;
  return (
    <InitiativeDetailPage
      key={initiativeId}
      initiativeId={initiativeId}
      mobile
      connected={state.connected}
      summary={state.initiatives.find((item) => item.id === initiativeId)}
      detailState={state.initiativeDetails[initiativeId]}
      onLoadDetail={actions.requestInitiativeDetail}
      onOpenInitiative={actions.setOpenInitiative}
      liveTasks={null}
      sessions={[]}
      projectLabel={() => "Project"}
      selectedTaskId={null}
      onSelectTask={() => {}}
      onOpenIndex={() => {}}
    />
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  ScenarioSocket.instances = [];
  vi.stubGlobal("WebSocket", ScenarioSocket);
  // The index's list scroll watches its rows; jsdom has no layout.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const snapshotPair: ClientMessage[] = [
  { type: "unsubscribe", topics: ["initiatives"] },
  { type: "subscribe", topics: ["initiatives"] },
];

const subscribes = (socket: ScenarioSocket) =>
  socket.sent.filter(
    (message) =>
      message.type === "subscribe" && message.topics.includes("initiatives"),
  );
const unsubscribes = (socket: ScenarioSocket) =>
  socket.sent.filter(
    (message) =>
      message.type === "unsubscribe" && message.topics.includes("initiatives"),
  );

const refreshIndicators = () =>
  [...container.querySelectorAll('[role="status"]')].filter(
    (el) => el.textContent === "Refreshing Initiatives",
  );
const indexRows = () =>
  [...container.querySelectorAll("li[data-list-row-id]")].map((el) =>
    el.getAttribute("data-list-row-id"),
  );
const text = () => container.textContent ?? "";
const listFailure = "Failed to list Initiatives: database is locked";
function clickRetry() {
  const retries = [...container.querySelectorAll("button")].filter(
    (button) => button.textContent === "Retry",
  );
  expect(retries).toHaveLength(1);
  return act(async () => retries[0]!.click());
}

describe("Initiative socket/reducer scenario", () => {
  it("baselines on the snapshot and resubscribes on a sequence gap", async () => {
    await act(async () => root.render(<IndexHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    expect(text()).toContain("Loading Initiatives");
    const [subscribe] = subscribes(socket);
    expect(subscribe).toBeDefined();
    expect(
      subscribe?.type === "subscribe" &&
        subscribe.digests?.includes("initiatives"),
    ).toBeFalsy();

    await act(async () => {
      socket.receive({
        type: "initiativeList",
        items: [summary("1")],
        seq: 5,
        revisions: [{ id: "1", revision: 1 }],
      });
      socket.receive({
        type: "stateEvents",
        topic: "initiatives",
        seq: 6,
        events: [
          { kind: "upsert", id: "1", revision: 2, item: summary("1", "Moved") },
        ],
      });
    });
    expect(latestState.initiatives.map((item) => item.title)).toEqual([
      "Moved",
    ]);
    expect(indexRows()).toEqual(["1"]);
    expect(text()).toContain("Moved");
    expect(refreshIndicators()).toHaveLength(0);
    expect(unsubscribes(socket)).toHaveLength(0);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await act(async () => {
      socket.receive({
        type: "stateEvents",
        topic: "initiatives",
        seq: 8,
        events: [{ kind: "delete", id: "1", revision: 3 }],
      });
    });
    warn.mockRestore();
    expect(unsubscribes(socket)).toHaveLength(1);
    expect(subscribes(socket)).toHaveLength(2);
    // A gap never trusts the held list: the resubscribe asks for no digest.
    expect(socket.sent.slice(-2)).toEqual(snapshotPair);
    // The delete applies, but the list is not confirmed empty until the
    // resubscribe answers (F055).
    expect([
      latestState.initiativesFresh,
      latestState.initiativesRefreshing,
    ]).toEqual([false, true]);
    expect(indexRows()).toEqual([]);
    expect(refreshIndicators()).toHaveLength(1);
    expect(text()).not.toContain("No Initiatives yet");
    await act(async () =>
      socket.receive({
        type: "initiativeList",
        items: [],
        seq: 9,
        revisions: [],
      }),
    );
    expect(refreshIndicators()).toHaveLength(0);
    expect(text()).toContain("No Initiatives yet");
  });

  it("never revives the topic for a gap after the client dropped it", async () => {
    await act(async () => root.render(<IndexHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
      socket.receive({
        type: "initiativeList",
        items: [summary("1")],
        seq: 5,
        revisions: [{ id: "1", revision: 1 }],
      });
    });
    await act(async () => root.render(<IndexHarness shown={false} />));
    expect(socket.sent.at(-1)).toEqual(snapshotPair[0]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const beforeGap = socket.sent.length;
    await act(async () => {
      socket.receive({
        type: "stateEvents",
        topic: "initiatives",
        seq: 7,
        events: [{ kind: "delete", id: "1", revision: 2 }],
      });
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(socket.sent.slice(beforeGap)).toEqual([]);
    expect(latestState.initiativesRefreshing).toBe(false);
  });

  it("asks for a digest when it reconnects over an answered list", async () => {
    await act(async () => root.render(<IndexHarness />));
    const first = ScenarioSocket.instances[0]!;
    await act(async () => {
      first.open();
      first.receive(readyMessage());
      first.receive({
        type: "initiativeList",
        items: [summary("1")],
        seq: 5,
        revisions: [{ id: "1", revision: 1 }],
      });
    });
    vi.useFakeTimers();
    await act(async () => first.close());
    await act(async () => vi.advanceTimersByTime(1_000));
    const second = ScenarioSocket.instances[1]!;
    await act(async () => second.open());
    expect(subscribes(second)).toEqual([
      {
        type: "subscribe",
        topics: ["initiatives"],
        digests: ["initiatives"],
      },
    ]);
    await act(async () =>
      second.receive({
        type: "stateDigest",
        topic: "initiatives",
        seq: 9,
        entries: [{ id: "1", revision: 1 }],
      }),
    );
    expect(latestState.initiativesFresh).toBe(true);
    expect(indexRows()).toEqual(["1"]);
    expect(refreshIndicators()).toHaveLength(0);
    expect(
      second.sent.filter((message) => message.type === "getStateItems"),
    ).toEqual([]);
  });

  it("reads one Initiative by id, drops a superseded answer, and answers a lost read", async () => {
    await act(async () => root.render(<IndexHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    await act(async () => latestActions.requestInitiativeDetail("7"));
    // A second ask while the first is in flight sends nothing.
    await act(async () => latestActions.requestInitiativeDetail("7"));
    const reads = socket.sent.filter(
      (message) => message.type === "getInitiative",
    );
    expect(reads).toHaveLength(1);
    const first = reads[0]!;
    if (first.type !== "getInitiative") throw new Error("unreachable");
    expect(first.collapsed).toBeUndefined();
    expect(latestState.initiativeDetails["7"]?.status).toBe("loading");

    // An answer to a request this tab no longer waits on is ignored.
    await act(async () =>
      socket.receive({
        type: "initiativeDetail",
        id: "7",
        item: null,
        requestId: "someone-else",
      }),
    );
    expect(latestState.initiativeDetails["7"]?.status).toBe("loading");

    await act(async () => socket.close());
    expect(latestState.initiativeDetails["7"]).toEqual({
      status: "error",
      error: "Connection lost while loading this Initiative.",
    });
  });

  it("re-reads after an answer older than a revision received during the read (F026)", async () => {
    // The real page on the real socket effect and reducer: a refresh whose
    // answer predates an event that arrived while it ran must be followed by
    // another read, not left `refreshing` forever.
    await act(async () => root.render(<DetailHarness initiativeId="7" />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
      socket.receive({
        type: "initiativeList",
        items: [summary("7")],
        seq: 1,
        revisions: [{ id: "7", revision: 1 }],
      });
    });
    const reads = () =>
      socket.sent.flatMap((message) =>
        message.type === "getInitiative" ? [message] : [],
      );
    const answer = (requestId: string, revision: number) =>
      socket.receive({
        type: "initiativeDetail",
        id: "7",
        item: { ...HOSTED_LABS_DETAIL, id: "7", title: `Revision ${revision}` },
        revision,
        requestId,
      });
    const event = (seq: number, revision: number) =>
      socket.receive({
        type: "stateEvents",
        topic: "initiatives",
        seq,
        events: [{ kind: "upsert", id: "7", revision, item: summary("7") }],
      });

    expect(reads()).toHaveLength(1);
    await act(async () => answer(reads()[0]!.requestId, 1));
    expect(latestState.initiativeDetails["7"]?.status).toBe("ready");

    await act(async () => event(2, 2));
    expect(reads()).toHaveLength(2);
    // Revision 3 lands while the second read is in flight.
    await act(async () => event(3, 3));
    expect(reads()).toHaveLength(2);
    await act(async () => answer(reads()[1]!.requestId, 2));
    // The answer is older than revision 3: shown, and read again.
    expect(reads()).toHaveLength(3);
    await act(async () => answer(reads()[2]!.requestId, 3));
    const settled = latestState.initiativeDetails["7"];
    expect(settled?.status).toBe("ready");
    expect(settled && "data" in settled ? settled.data?.item.title : null).toBe(
      "Revision 3",
    );
    // Settled: no further reads. The page protects the read until it unmounts.
    expect(reads()).toHaveLength(3);
    expect(latestState.openInitiativeId).toBe("7");
    await act(async () => root.render(<DetailHarness initiativeId={null} />));
    expect(latestState.openInitiativeId).toBeNull();
    expect(latestState.initiativeDetails["7"]).toBe(settled);
  });

  it("reuses the oldest cached read when switching directly between Initiative pages (F001)", async () => {
    const visit = (initiativeId: string) =>
      act(async () =>
        root.render(<DetailHarness initiativeId={initiativeId} />),
      );
    await visit("1");
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    const reads = () =>
      socket.sent.filter((message) => message.type === "getInitiative");
    async function answerRead(id: string) {
      const request = reads().at(-1)!;
      expect(request.id).toBe(id);
      await act(async () =>
        socket.receive({
          type: "initiativeDetail",
          id,
          requestId: request.requestId,
          item: { ...HOSTED_LABS_DETAIL, id, title: `Read ${id}` },
          revision: Number(id),
        }),
      );
    }
    const visited = ["1", "2", "3", "4", "5", "6", "7"];
    for (const id of visited) {
      if (id !== "1") await visit(id);
      await answerRead(id);
    }
    expect(latestState.openInitiativeId).toBe("7");
    expect(latestState.initiativeDetailsLru).toEqual(visited);
    expect(reads().map((read) => read.id)).toEqual(visited);
    const held = latestState.initiativeDetails["1"];
    const revisions = latestState.initiativeDetailRevisions;
    expect(held?.status).toBe("ready");
    expect(revisions["1"]).toBe(1);

    // As in App, the keyed detail page runs the old page's cleanup before
    // mounting the next one. That handoff must not evict the destination.
    await visit("1");
    expect(latestState.openInitiativeId).toBe("1");
    expect(latestState.initiativeDetails["1"]?.status).toBe("ready");
    expect(latestState.initiativeDetails["1"]).toBe(held);
    expect(latestState.initiativeDetailRevisions).toEqual(revisions);
    expect(latestState.initiativeDetailsLru).toEqual(visited);
    expect(reads().map((read) => read.id)).toEqual(visited);
    expect(text()).toContain("Read 1");

    // A subsequent answer does prune. With 8 open, the former oldest page
    // is idle again and makes way for the new read.
    await visit("8");
    await answerRead("8");
    const kept = [...visited.slice(1), "8"];
    expect(latestState.openInitiativeId).toBe("8");
    expect(latestState.initiativeDetailsLru).toEqual(kept);
    expect(Object.keys(latestState.initiativeDetails)).toEqual(kept);
    expect(latestState.initiativeDetailRevisions).toEqual(
      Object.fromEntries(kept.map((id) => [id, Number(id)])),
    );
  });

  it("states a failed list read and recovers it on retry (F030)", async () => {
    await act(async () => root.render(<IndexHarness />));
    const socket = ScenarioSocket.instances[0]!;
    await act(async () => {
      socket.open();
      socket.receive(readyMessage());
    });
    expect(subscribes(socket)).toHaveLength(1);
    // The cold subscribe fails on the server.
    await act(async () =>
      socket.receive({
        type: "error",
        message: listFailure,
        target: { type: "initiative" },
      }),
    );
    expect(latestState.initiativeListError).toBe(listFailure);
    expect(latestState.initiativesFresh).toBe(false);
    expect(text()).toContain(listFailure);
    expect(text()).not.toContain("Loading Initiatives");
    expect(text()).not.toContain("No Initiatives yet");

    // Retry drops the held subscription and takes it again for a snapshot.
    await clickRetry();
    expect(unsubscribes(socket)).toHaveLength(1);
    expect(subscribes(socket)).toHaveLength(2);
    expect(latestState.initiativeListError).toBeNull();
    await act(async () =>
      socket.receive({
        type: "initiativeList",
        items: [summary("1")],
        seq: 1,
        revisions: [{ id: "1", revision: 1 }],
      }),
    );
    expect(latestState.initiativesFresh).toBe(true);
    expect(latestState.initiatives.map((item) => item.id)).toEqual(["1"]);
    expect(indexRows()).toEqual(["1"]);
    expect(container.querySelector('a[href="/initiatives/1"]')).not.toBeNull();
    expect(text()).not.toContain(listFailure);
  });

  describe("a topic dropped and taken again (F055)", () => {
    const snapshot = (socket: ScenarioSocket, items: InitiativeSummary[]) =>
      act(async () =>
        socket.receive({
          type: "initiativeList",
          items,
          seq: 4,
          revisions: items.map((item) => ({ id: item.id, revision: 1 })),
        }),
      );

    async function answeredThenTakenAgain(items: InitiativeSummary[]) {
      await act(async () => root.render(<IndexHarness />));
      const socket = ScenarioSocket.instances[0]!;
      await act(async () => {
        socket.open();
        socket.receive(readyMessage());
      });
      await snapshot(socket, items);
      expect(latestState.initiativesFresh).toBe(true);
      expect(refreshIndicators()).toHaveLength(0);
      // Leaving the index drops the topic; returning starts a new read.
      await act(async () => root.render(<IndexHarness shown={false} />));
      expect(unsubscribes(socket)).toHaveLength(1);
      await act(async () => root.render(<IndexHarness />));
      expect(subscribes(socket)).toHaveLength(2);
      expect(
        socket.sent.filter((message) =>
          JSON.stringify(message).includes("initiatives"),
        ),
        "subscribing is the read: nothing else asks for the list",
      ).toHaveLength(3);
      return socket;
    }

    it("keeps the held rows, marked refreshing, until the new snapshot answers", async () => {
      const socket = await answeredThenTakenAgain([summary("1")]);
      expect(indexRows()).toEqual(["1"]);
      expect(refreshIndicators()).toHaveLength(1);
      expect(latestState.initiativesFresh).toBe(false);
      expect(text()).not.toContain("Loading Initiatives");
      expect(text()).not.toContain("No Initiatives yet");

      await snapshot(socket, [summary("1", "Renamed"), summary("2")]);
      expect(indexRows().sort()).toEqual(["1", "2"]);
      expect(text()).toContain("Renamed");
      expect(refreshIndicators()).toHaveLength(0);
      expect(latestState.initiativesFresh).toBe(true);
    });

    it("keeps a held empty answer refreshing too: neither empty nor a first load until it answers", async () => {
      const socket = await answeredThenTakenAgain([]);
      expect(refreshIndicators()).toHaveLength(1);
      expect(text()).not.toContain("No Initiatives yet");
      expect(text()).not.toContain("Loading Initiatives");

      await snapshot(socket, []);
      expect(refreshIndicators()).toHaveLength(0);
      expect(text()).toContain("No Initiatives yet");
    });

    it("draws the rows a held empty answer's refresh brings", async () => {
      const socket = await answeredThenTakenAgain([]);
      expect(text()).not.toContain("No Initiatives yet");
      await snapshot(socket, [summary("3")]);
      expect(indexRows()).toEqual(["3"]);
      expect(refreshIndicators()).toHaveLength(0);
      expect(text()).not.toContain("No Initiatives yet");
    });

    it("keeps the held rows refreshing until a digest's catch-up draws the change", async () => {
      const socket = await answeredThenTakenAgain([summary("1")]);
      expect(subscribes(socket)[1]).toEqual({
        type: "subscribe",
        topics: ["initiatives"],
        digests: ["initiatives"],
      });
      await act(async () =>
        socket.receive({
          type: "stateDigest",
          topic: "initiatives",
          seq: 6,
          entries: [{ id: "1", revision: 2 }],
        }),
      );
      const fetches = socket.sent.filter(
        (message) => message.type === "getStateItems",
      );
      expect(fetches).toHaveLength(1);
      const fetch = fetches[0]!;
      if (fetch.type !== "getStateItems") throw new Error("unreachable");
      expect([fetch.topic, fetch.ids]).toEqual(["initiatives", ["1"]]);
      expect(indexRows()).toEqual(["1"]);
      expect(refreshIndicators()).toHaveLength(1);

      await act(async () =>
        socket.receive({
          type: "stateItems",
          topic: "initiatives",
          requestId: fetch.requestId,
          events: [
            {
              kind: "upsert",
              id: "1",
              revision: 2,
              item: summary("1", "Renamed"),
            },
          ],
        }),
      );
      expect(refreshIndicators()).toHaveLength(0);
      expect(text()).toContain("Renamed");
      expect(latestState.initiativesFresh).toBe(true);
    });

    it("takes a snapshot when a digest's catch-up answers incompletely", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const socket = await answeredThenTakenAgain([summary("1")]);
      await act(async () =>
        socket.receive({
          type: "stateDigest",
          topic: "initiatives",
          seq: 6,
          entries: [{ id: "1", revision: 2 }],
        }),
      );
      const fetch = socket.sent.at(-1);
      if (fetch?.type !== "getStateItems") throw new Error("no item fetch");
      const sentBefore = socket.sent.length;
      await act(async () =>
        socket.receive({
          type: "stateItems",
          topic: "initiatives",
          requestId: fetch.requestId,
          events: [],
        }),
      );
      expect(socket.sent.slice(sentBefore)).toEqual(snapshotPair);
      expect(warn).toHaveBeenCalledWith(
        "[state-sync] initiatives digest fallback: targeted item response was incomplete",
      );
      expect(refreshIndicators()).toHaveLength(1);
      await snapshot(socket, [summary("1", "Renamed")]);
      expect(refreshIndicators()).toHaveLength(0);
      expect(text()).toContain("Renamed");
      expect(latestState.initiativesFresh).toBe(true);
    });

    it("states a failed refresh over the held rows, and a retry reads again", async () => {
      const socket = await answeredThenTakenAgain([summary("1")]);
      await act(async () =>
        socket.receive({
          type: "error",
          message: listFailure,
          target: { type: "initiative" },
        }),
      );
      expect(latestState.initiativeListError).toBe(listFailure);
      expect(indexRows()).toEqual(["1"]);
      expect(text()).toContain(listFailure);
      expect(text()).not.toContain("No Initiatives yet");
      await clickRetry();
      expect(unsubscribes(socket)).toHaveLength(2);
      expect(subscribes(socket)).toHaveLength(3);
      await snapshot(socket, [summary("1")]);
      expect(latestState.initiativeListError).toBeNull();
      expect(latestState.initiativesFresh).toBe(true);
      expect(text()).not.toContain(listFailure);
      expect(refreshIndicators()).toHaveLength(0);
    });
  });
});
