// @vitest-environment jsdom
/**
 * A Watch's detail page and the `watches` topic over the real socket/reducer
 * seam (`docs/watches.md`, Web): the edit form takes its settings and version
 * from one detail read even when that read beats the reconnect catch-up,
 * preserves edits through interrupted saves, and retries failed list snapshots.
 *   cd app/web && pnpm exec vitest run src/watchDetailScenario.test.tsx
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientMessage, ServerMessage } from "@assistant/shared";
import type { WatchDetail, WatchSummary } from "@assistant/shared/watches";
import { useAssistant } from "./hooks/useAssistant.ts";
import { FakeSocket } from "./test/fakeSocket.ts";
import { DialogProvider } from "./components/common/dialogs.tsx";
import { WatchDetailPage } from "./components/watches/WatchDetailPage.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SOURCE = {
  kind: "jiraComment" as const,
  site: "fake.atlassian.net",
  issueKey: "TEST-1",
  issueId: "1",
};
const summary = (frequency: WatchSummary["frequency"]): WatchSummary => ({
  id: "w1",
  sessionId: "s1",
  name: "QA reply",
  source: SOURCE,
  frequency,
  state: "active",
});
const detail = (
  version: number,
  frequency: WatchDetail["frequency"],
): WatchDetail => ({
  id: "w1",
  version,
  name: "QA reply",
  frequency,
  source: { ...SOURCE, start: { kind: "now" } },
  prompt: "Assess the reply.",
  history: [],
});

const READY = {
  type: "ready",
  serverBuild: { version: "0.0.0-test" },
  state: null,
  models: [],
  agents: [],
  settings: {},
  slashCommands: [],
  contextInfo: null,
  speechToText: {
    configured: false,
    availableModelIds: [],
    maxUtteranceSeconds: 120,
  },
} as unknown as ServerMessage;

let root: Root;
let host: HTMLDivElement;
let assistant!: ReturnType<typeof useAssistant>;

function Harness() {
  assistant = useAssistant();
  const { state, actions } = assistant;
  return (
    <DialogProvider>
      <WatchDetailPage
        id="w1"
        watch={state.watches.find((item) => item.id === "w1")}
        revision={state.stateEventRevisions.watches?.w1}
        answered={state.stateEventRevisions.watches !== undefined}
        listError={state.watchListError}
        onRetry={actions.retryWatches}
        detail={state.watchDetails.w1}
        connected={state.connected}
        mutations={state.watchMutations}
        actions={actions}
        onOpen={() => {}}
      />
    </DialogProvider>
  );
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function sentOf<T extends ClientMessage["type"]>(
  socket: FakeSocket,
  type: T,
): Array<Extract<ClientMessage, { type: T }>> {
  return socket.sent.filter(
    (message): message is Extract<ClientMessage, { type: T }> =>
      message.type === type,
  );
}

const field = <T extends HTMLElement>(label: string) => {
  const labelled = Array.from(host.querySelectorAll("label")).find(
    (item) => item.textContent?.trim() === label,
  );
  const found = labelled?.htmlFor
    ? document.getElementById(labelled.htmlFor)
    : null;
  if (!found) throw new Error(`Missing field: ${label}`);
  return found as T;
};

function buttonNamed(name: string) {
  const found = Array.from(host.querySelectorAll("button")).find(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(element),
    "value",
  )!.set!;
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openWatch() {
  vi.useFakeTimers();
  await act(async () => root.render(<Harness />));
  const first = FakeSocket.instances[0]!;
  await act(async () => {
    first.open();
    first.receive(READY);
    first.receive({
      type: "watchList",
      items: [summary("once")],
      seq: 1,
      revisions: [{ id: "w1", revision: 2 }],
    });
  });
  await answerDetail(first, detail(2, "once"));
  return first;
}

async function answerDetail(socket: FakeSocket, data: WatchDetail) {
  const read = sentOf(socket, "getWatchDetail").at(-1)!;
  await act(async () =>
    socket.receive({
      type: "watchDetail",
      id: "w1",
      requestId: read.requestId,
      detail: data,
    }),
  );
}

async function publishDetail(socket: FakeSocket, data: WatchDetail) {
  const before = sentOf(socket, "getWatchDetail").length;
  await act(async () =>
    socket.receive({
      type: "watchList",
      items: [{ ...summary(data.frequency), name: data.name }],
      seq: data.version,
      revisions: [{ id: "w1", revision: data.version }],
    }),
  );
  expect(sentOf(socket, "getWatchDetail")).toHaveLength(before + 1);
  await answerDetail(socket, data);
}

async function reconnect(first: FakeSocket, beforeClose?: () => void) {
  await act(async () => {
    beforeClose?.();
    first.close();
  });
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  const second = FakeSocket.instances[1]!;
  await act(async () => {
    second.open();
    second.receive(READY);
  });
  return second;
}

it("edits the settings of the version it read when the detail beats the reconnect catch-up", async () => {
  const first = await openWatch();
  expect(field<HTMLSelectElement>("Run").value).toBe("once");

  // Changed elsewhere while offline: the reconnect re-reads the detail, and
  // that answer lands before the digest's changed row does.
  const second = await reconnect(first);
  await answerDetail(second, detail(3, "continuous"));
  expect(assistant.state.watches[0]?.frequency).toBe("once");
  expect(field<HTMLSelectElement>("Run").value).toBe("continuous");
  typeInto(field<HTMLInputElement>("Name"), "QA answer");
  act(() => buttonNamed("Save changes").click());
  expect(sentOf(second, "changeWatch").at(-1)!.command).toEqual({
    kind: "update",
    id: "w1",
    version: 3,
    edit: { name: "QA answer" },
  });
});

const firstEdit = {
  frequency: "continuous",
  prompt: "First edit",
} as const;
const v3 = { ...detail(3, "continuous"), prompt: firstEdit.prompt };
const draftPrompt = "Assess the reply.\n";
const run = () => field<HTMLSelectElement>("Run");
const prompt = () => field<HTMLTextAreaElement>("Prompt for the session");

function pickRun(value: string) {
  act(() => {
    run().value = value;
    run().dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function editWhileSaving(socket: FakeSocket) {
  pickRun(firstEdit.frequency);
  typeInto(prompt(), firstEdit.prompt);
  act(() => buttonNamed("Save changes").click());
  const update = sentOf(socket, "changeWatch").at(-1)!;
  expect(update.command).toEqual({
    kind: "update",
    id: "w1",
    version: 2,
    edit: firstEdit,
  });
  pickRun("once");
  typeInto(prompt(), draftPrompt);
  return update.requestId;
}

function acknowledge(socket: FakeSocket, requestId: string) {
  socket.receive({ type: "watchSaved", requestId, id: "w1", version: 3 });
}

for (const readFirst of [true, false]) {
  for (const gotAck of [true, false]) {
    it(`keeps the later edit across a disconnect (read first: ${readFirst}, acknowledged: ${gotAck})`, async () => {
      const first = await openWatch();
      const requestId = editWhileSaving(first);
      if (readFirst) await publishDetail(first, v3);
      // If watchSaved does arrive, the socket closes before the reply can
      // commit to React state. mutationSettled never reaches this client.
      const second = await reconnect(first, () => {
        if (gotAck) acknowledge(first, requestId);
      });
      await answerDetail(second, v3);
      if (!readFirst) await publishDetail(second, v3);
      expect(run().value).toBe("once");
      expect(prompt().value).toBe(draftPrompt);
      expect(sentOf(second, "changeWatch")).toHaveLength(0);
      if (!gotAck) {
        expect(host.textContent).toContain("No confirmation received");
        expect(buttonNamed("Save changes").disabled).toBe(true);
        act(() => buttonNamed("Review saved settings").click());
        expect(buttonNamed("Keep draft").disabled).toBe(true);
        await answerDetail(second, v3);
        expect(run().value).toBe("continuous");
        expect(prompt().value).toBe(firstEdit.prompt);
        act(() => buttonNamed("Keep draft").click());
        expect(run().value).toBe("once");
        expect(prompt().value).toBe(draftPrompt);
        expect(sentOf(second, "changeWatch")).toHaveLength(0);
      }
      expect(host.textContent).not.toContain("No confirmation received");
      act(() => buttonNamed("Save changes").click());
      expect(
        sentOf(second, "changeWatch").map(({ command }) => command),
      ).toEqual([
        {
          kind: "update",
          id: "w1",
          version: 3,
          edit: { frequency: "once", prompt: draftPrompt },
        },
      ]);
    });
  }
}

it("accepts a delayed acknowledgement after timeout without guessing an external version", async () => {
  const socket = await openWatch();
  const requestId = editWhileSaving(socket);
  await act(async () => vi.advanceTimersByTimeAsync(55_000));
  expect(host.textContent).toContain("No confirmation received");
  // This read includes someone else's changes. It isn't our acknowledgement.
  await publishDetail(socket, {
    ...v3,
    version: 4,
    name: "Their name",
    prompt: "Their prompt",
  });
  expect(run().value).toBe("once");
  expect(prompt().value).toBe(draftPrompt);
  expect(field<HTMLInputElement>("Name").value).toBe("Their name");
  expect(buttonNamed("Save changes").disabled).toBe(true);
  await act(async () => acknowledge(socket, "some-other-request"));
  expect(buttonNamed("Save changes").disabled).toBe(true);
  await act(async () => acknowledge(socket, requestId));
  expect(host.textContent).not.toContain("No confirmation received");
  expect(host.textContent).toContain("changed elsewhere");
  act(() => buttonNamed("Save changes").click());
  expect(sentOf(socket, "changeWatch").at(-1)!.command).toEqual({
    kind: "update",
    id: "w1",
    version: 3,
    edit: { frequency: "once", prompt: draftPrompt },
  });
  await act(async () =>
    socket.receive({
      type: "error",
      watchChange: true,
      requestId: sentOf(socket, "changeWatch").at(-1)!.requestId,
      message:
        "This Watch was changed elsewhere. Review the current settings and save again.",
    }),
  );
  expect(host.textContent).toContain(
    "Review the current settings and save again",
  );
  expect(run().value).toBe("once");
  expect(prompt().value).toBe(draftPrompt);
});

it("requires a successful read and an explicit choice before keeping a draft against external settings", async () => {
  const first = await openWatch();
  editWhileSaving(first);
  const second = await reconnect(first);
  // The write didn't apply; another client made a different edit instead.
  const theirs = { ...v3, name: "Their name", prompt: "Their prompt" };
  await answerDetail(second, theirs);
  expect(prompt().value).toBe(draftPrompt);
  expect(field<HTMLInputElement>("Name").value).toBe(theirs.name);
  const review = () => act(() => buttonNamed("Review saved settings").click());
  review();
  await act(async () =>
    second.receive({
      type: "watchDetail",
      id: "w1",
      requestId: sentOf(second, "getWatchDetail").at(-1)!.requestId,
      error: "Couldn't open this Watch. Try again.",
    }),
  );
  expect(buttonNamed("Keep draft").disabled).toBe(true);
  act(() => buttonNamed("Back to draft").click());
  expect(prompt().value).toBe(draftPrompt);
  expect(buttonNamed("Save changes").disabled).toBe(true);
  review();
  await answerDetail(second, theirs);
  expect(prompt().value).toBe(theirs.prompt);
  act(() => buttonNamed("Keep draft").click());
  expect(prompt().value).toBe(draftPrompt);
  expect(sentOf(second, "changeWatch")).toHaveLength(0);
  act(() => buttonNamed("Save changes").click());
  expect(sentOf(second, "changeWatch").at(-1)!.command).toEqual({
    kind: "update",
    id: "w1",
    version: 3,
    edit: { frequency: "once", prompt: draftPrompt },
  });
});

it("does not hold a reverted field against an external edit after an explicit refusal", async () => {
  const socket = await openWatch();
  const requestId = editWhileSaving(socket);
  const theirs = { ...v3, prompt: "Their prompt" };
  await publishDetail(socket, theirs);
  await act(async () =>
    socket.receive({
      type: "error",
      watchChange: true,
      requestId,
      message:
        "This Watch was changed elsewhere. Review the current settings and save again.",
    }),
  );
  expect(host.textContent).toContain(
    "Review the current settings and save again",
  );
  expect(run().value).toBe("continuous");
  expect(prompt().value).toBe("Their prompt");
  expect(buttonNamed("Save changes").disabled).toBe(true);
});

it("retries a failed Watches snapshot every time it fails", async () => {
  await act(async () => root.render(<Harness />));
  const socket = FakeSocket.instances[0]!;
  await act(async () => {
    socket.open();
    socket.receive(READY);
  });
  const watchSubscribes = () =>
    sentOf(socket, "subscribe").filter((msg) => msg.topics.includes("watches"))
      .length;
  const fail = () =>
    act(async () =>
      socket.receive({
        type: "error",
        message: "Failed to list Watches: database is locked",
        watchList: true,
      }),
    );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await fail();
    expect(host.textContent).toContain("database is locked");
    const before = watchSubscribes();
    await act(async () => buttonNamed("Retry").click());
    expect(watchSubscribes()).toBe(before + 1);
  }
});
