// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import type { SessionWatch } from "@assistant/shared/watches";
import { useAssistant } from "../hooks/useAssistant.ts";
import { FakeSocket } from "../test/fakeSocket.ts";
import { failed, ready, type LoadState } from "../lib/loadState.ts";
import { DialogProvider } from "./common/dialogs.tsx";
import { SessionWatchesSection } from "./SessionWatchesSection.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
const changeWatch = vi.fn(() => "request-1");
const requestWatches = vi.fn();
const claimWatchControls = vi.fn();
const watch: SessionWatch = {
  id: "watch-1",
  name: "QA response",
  source: {
    kind: "jiraComment",
    site: "fake.atlassian.net",
    issueId: "42",
    issueKey: "TEST-42",
    start: { kind: "afterComment", commentId: "11" },
  },
  reaction: { kind: "promptSession", prompt: "Assess the reply." },
  state: "active",
  frequency: "once",
  lastCheckedAtMs: 42,
  lastMatch: {
    id: "event",
    count: 1,
    matchedAtMs: 42,
    comments: [
      {
        kind: "jiraComment",
        site: "fake.atlassian.net",
        issueKey: "TEST-42",
        issueId: "42",
        commentId: "12",
        createdAtMs: 30,
      },
    ],
  },
  delivery: {
    state: "pending",
    atMs: 42,
    detail: "Waiting for the target session to become available.",
  },
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  window.sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(
  list?: LoadState<SessionWatch[]>,
  mutation?: { requestId: string; load: LoadState<true> },
) {
  act(() =>
    root.render(
      <DialogProvider>
        <SessionWatchesSection
          sessionId="session-1"
          connected
          list={list}
          mutation={mutation}
          requestWatches={requestWatches}
          changeWatch={changeWatch}
          claimWatchControls={claimWatchControls}
        />
      </DialogProvider>,
    ),
  );
}

function button(name: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (item) =>
      item.getAttribute("aria-label") === name ||
      item.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

it("waits for the list, distinguishes no Watches, and displays a match and delivery state", () => {
  render();
  expect(requestWatches).toHaveBeenCalledWith("session-1");
  expect(host.textContent).toContain("Loading Watches");
  expect(host.textContent).not.toContain("when a Jira comment arrives");
  render(ready([]));
  expect(host.textContent).toContain("when a Jira comment arrives");
  render(ready([watch]));
  expect(host.textContent).toContain("Waiting to prompt this session");
  expect(host.querySelector("a")?.getAttribute("href")).toBe(
    "https://fake.atlassian.net/browse/TEST-42?focusedCommentId=12",
  );
  act(() => button("Pause QA response").click());
  expect(changeWatch).toHaveBeenLastCalledWith("session-1", {
    kind: "setPaused",
    id: "watch-1",
    paused: true,
  });
  render(ready([{ ...watch, state: "paused" }]));
  act(() => button("Resume QA response").click());
  expect(changeWatch).toHaveBeenLastCalledWith("session-1", {
    kind: "setPaused",
    id: "watch-1",
    paused: false,
  });
});

it("sends the form's exact anchor, keeps it open on refusal, and closes on acknowledged success", () => {
  render(ready([]));
  act(() => button("Add Watch").click());
  const form = document.querySelector("form")!;
  expect(form).not.toBeNull();
  for (const [name, value] of Object.entries({
    name: "QA response",
    issue: "TEST-42",
    author: "person-1",
    anchor: "11",
    prompt: "Assess the reply.",
  })) {
    const field = form.elements.namedItem(name) as HTMLInputElement;
    field.value = value;
  }
  act(() => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  expect(changeWatch).toHaveBeenLastCalledWith("session-1", {
    kind: "create",
    name: "QA response",
    issueKey: "TEST-42",
    authorAccountId: "person-1",
    afterCommentId: "11",
    frequency: "once",
    prompt: "Assess the reply.",
  });
  render(ready([]), {
    requestId: "request-1",
    load: failed("Jira couldn't see the anchor."),
  });
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "Jira couldn't see the anchor.",
  );
  expect((form.elements.namedItem("anchor") as HTMLInputElement).value).toBe(
    "11",
  );
  render(ready([watch]), { requestId: "request-1", load: ready(true) });
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(host.textContent).toContain("QA response");

  changeWatch.mockReturnValueOnce("pause-2");
  act(() => button("Pause QA response").click());
  render(ready([{ ...watch, state: "paused" }]), {
    requestId: "pause-2",
    load: ready(true),
  });
  expect(document.querySelector("[role=dialog]")).toBeNull();
  act(() => button("Add Watch").click());
  expect(document.querySelector("[role=dialog]")).not.toBeNull();
});

it("uses the viewed session's wire list and correlates refusals without changing chat state", async () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  let assistant!: ReturnType<typeof useAssistant>;
  function Harness() {
    assistant = useAssistant();
    const { state, actions } = assistant;
    return state.session ? (
      <DialogProvider>
        <SessionWatchesSection
          sessionId={state.session.sessionId}
          connected={state.connected}
          list={state.watchList?.load}
          mutation={state.watchMutation ?? undefined}
          requestWatches={actions.requestWatches}
          changeWatch={actions.changeWatch}
          claimWatchControls={actions.claimWatchControls}
        />
      </DialogProvider>
    ) : null;
  }
  await act(async () => root.render(<Harness />));
  const socket = FakeSocket.instances.at(-1)!;
  await act(async () => {
    socket.open();
    socket.receive({
      type: "ready",
      serverBuild: { version: "0.0.0-test" },
      state: { sessionId: "session-1", agentType: "assistant", harness: "pi" },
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
    } as unknown as ServerMessage);
    socket.receive({
      type: "sessionWatches",
      sessionId: "session-1",
      watches: [watch],
    });
    socket.receive({
      type: "sessionWatches",
      sessionId: "another-session",
      watches: [],
    });
  });
  expect(socket.sent).toContainEqual({
    type: "getSessionWatches",
    sessionId: "session-1",
  });
  expect(host.textContent).toContain(watch.name);
  act(() => button("Pause QA response").click());
  const command = socket.sent.find((msg) => msg.type === "changeSessionWatch")!;
  expect(command.command).toEqual({
    kind: "setPaused",
    id: watch.id,
    paused: true,
  });
  await act(async () =>
    socket.receive({
      type: "error",
      requestId: command.requestId,
      watchChange: true,
      target: { type: "session", id: "session-1" },
      message: "Watch could not pause.",
    }),
  );
  expect(host.textContent).toContain("Watch could not pause.");
  expect(assistant.state.error).toBeNull();
  expect(assistant.state.sessionFailures).toEqual({});
});
