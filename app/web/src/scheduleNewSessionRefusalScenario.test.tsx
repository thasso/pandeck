// @vitest-environment jsdom
/**
 * A new-session Schedule's detail save driven through the REAL client:
 * `useAssistant` reducer, mutation lifecycle, arrival claims and the
 * `updateSchedule` send. The FakeSocket supplies only what the server would:
 * the `ready`/`scheduleList` answers and, for a refusal, the stamped error
 * envelope `connection.ts:3799` builds (`{type:"error", requestId, message:
 * "Failed to update Schedule: …", target:{type:"schedule", id}}`, server test
 * `scheduleUserConnection.test.ts:106`). The refusal text itself is the
 * server's `SCHEDULE_TARGET_KIND_CHANGED_PENDING_COPY`
 * (`scheduleUserCommands.ts:58`, tests `scheduleUserCommands.test.ts:314`),
 * approved verbatim (`approved-copy-final.md`).
 *
 * What this proves on the web side: a legitimate generated patch carries only
 * keys the strict server validator accepts (`validateClientMessage.ts`
 * `validateUpdateSchedule`, its own tests `clientMessageValidation.test.ts:
 * 226-292`), and an ordinary race shows the approved refusal on the Schedule,
 * never a field diagnostic, toast or banner. Fixtures are disposable.
 *   cd app/web && pnpm exec vitest run src/scheduleNewSessionRefusalScenario.test.tsx
 */
import { act, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AccountModelOption,
  ClientMessage,
  EntryLibraryList,
  ProjectSummary,
  ServerMessage,
} from "@assistant/shared";
import type { ScheduleSummary } from "@assistant/shared/schedules";
import { FakeSocket } from "./test/fakeSocket.ts";
import { useAssistant } from "./hooks/useAssistant.ts";
import { dismissToast, getToasts } from "./lib/toast.ts";
import { resetFailureHomes, setFailureHomes } from "./lib/messageArrival.ts";
import { ready } from "./lib/loadState.ts";
import { ScheduleDetailPage } from "./components/schedules/ScheduleDetailPage.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const STALE_KIND =
  "This Schedule's target changed while you were editing it. Nothing was saved — reload it and try again.";

const models: AccountModelOption[] = [
  {
    provider: "claude-sdk",
    id: "sonnet",
    name: "Claude Sonnet",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 200_000,
    credentialProfileId: "work",
    accountName: "Work",
  },
];
const listed = (modelId: string) => ({
  spec: `claude-sdk/${modelId}`,
  provider: "claude-sdk",
  modelId,
  thinkingLevel: "high" as const,
});
const library: EntryLibraryList = {
  libraryPath: "/disposable/agents",
  entries: ["reviewer", "writer"].map((name) => ({
    name,
    description: "",
    path: `${name}.md`,
  })),
  diagnostics: [],
  agentRuntimes: {
    reviewer: {
      persona: "assistant",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
      models: [listed("sonnet")],
    },
    writer: {
      persona: "assistant",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "medium",
      models: [listed("sonnet")],
    },
  },
} as EntryLibraryList;
const projects = [{ id: "p1", name: "Pandeck", key: "PD" }] as ProjectSummary[];
const ARCHIVED = { sessions: [], loaded: true, pending: false, error: null };

function summary(): ScheduleSummary {
  return {
    id: "a",
    name: "Roadmap update",
    prompt: "Update the roadmap",
    enabled: true,
    timing: {
      kind: "weekly",
      days: ["mon"],
      time: "11:00",
      timeZone: "Europe/Berlin",
    },
    target: {
      kind: "newSession",
      agentType: "assistant",
      agent: "reviewer",
      projectId: "p1",
      runtime: { thinkingLevel: "high" },
    },
    createdBy: { kind: "user" },
    controlledBy: { kind: "user" },
    cardless: false,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function Owner() {
  const { actions, state } = useAssistant();
  const [claims, setClaims] = useState<readonly string[]>([]);
  const claim = useCallback((keys: readonly string[]) => setClaims(keys), []);
  useEffect(() => actions.setTopics(["sessions", "schedules"]), [actions]);
  useEffect(() => {
    setFailureHomes({
      viewedSessionId: null,
      stagedSend: null,
      openObjects: { project: [], task: [], schedule: ["a"] },
      controls: claims,
    });
  }, [claims]);
  return (
    <ScheduleDetailPage
      id="a"
      schedule={state.schedules.find((item) => item.id === "a")}
      answered={state.stateEventRevisions.schedules !== undefined}
      listError={state.scheduleListError}
      onRetry={actions.retrySchedules}
      history={state.scheduleHistory.a}
      mutations={state.scheduleMutations}
      attempts={state.scheduleAttempts}
      failure={state.objectFailures.schedule.a}
      liveSessions={state.liveSessions}
      archived={ARCHIVED}
      onRequestArchived={actions.loadArchivedSessions}
      onSave={actions.updateSchedule}
      onDelete={actions.deleteSchedule}
      onOpenHistory={actions.openScheduleHistory}
      onCloseHistory={actions.closeScheduleHistory}
      onRetryHistory={actions.retryScheduleHistory}
      onOpen={() => {}}
      onClaimControls={claim}
      agentTypes={["assistant", "developer", "workshop"]}
      agentLibrary={ready(library)}
      projects={projects}
      tasks={[]}
      accountModelsState={ready(models)}
    />
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  FakeSocket.instances = [];
  for (const toast of getToasts()) dismissToast(toast.id);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView)
    Element.prototype.scrollIntoView = () => {};
  window.localStorage.clear();
  resetFailureHomes();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  for (const toast of getToasts()) dismissToast(toast.id);
  vi.unstubAllGlobals();
  resetFailureHomes();
});

async function boot(): Promise<FakeSocket> {
  await act(async () => root.render(<Owner />));
  const socket = FakeSocket.instances[0]!;
  await act(async () => {
    socket.open();
    socket.receive({
      type: "ready",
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
    } as unknown as ServerMessage);
    socket.receive({
      type: "scheduleList",
      items: [summary()],
      seq: 1,
      revisions: [{ id: "a", revision: 2 }],
    });
  });
  return socket;
}

function sentUpdates(socket: FakeSocket) {
  return socket.sent.filter(
    (message): message is Extract<ClientMessage, { type: "updateSchedule" }> =>
      message.type === "updateSchedule",
  );
}

function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === name ||
      element.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

async function pickAgent(name: string) {
  const trigger = document.body.querySelector<HTMLElement>(
    '[aria-label="Agent"]',
  )!;
  await act(async () => trigger.click());
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((element) => element.textContent?.trim().startsWith(name))!;
  await act(async () => option.click());
}

const text = () => document.body.textContent ?? "";

it("a target-only save sends exactly the new target, and a stale-kind race refuses on the Schedule alone", async () => {
  const socket = await boot();
  await pickAgent("writer");
  await act(async () => button("Save").click());

  const [sent] = sentUpdates(socket);
  // def → def keeps the runtime, so no runtime group travels (D11).
  expect(sent!.patch).toEqual({
    newSessionTarget: {
      agentType: "assistant",
      agent: "writer",
      projectId: "p1",
    },
  });

  await act(async () =>
    socket.receive({
      type: "error",
      requestId: sent!.requestId,
      message: `Failed to update Schedule: ${STALE_KIND}`,
      target: { type: "schedule", id: "a" },
    }),
  );
  expect(text()).toContain(`Couldn't save: ${STALE_KIND}`);
  // Never a field diagnostic, and no toast: the Schedule claims its failure.
  expect(text()).not.toMatch(/patch\.|is not editable|must be/);
  expect(getToasts()).toEqual([]);
});

it("a runtime-only save sends the whole runtime and no target", async () => {
  const socket = await boot();
  const thinking = document.body.querySelector<HTMLElement>(
    '[role="group"][aria-label="Thinking level"]',
  )!;
  const useDefault = [...thinking.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === "Use agent default",
  )!;
  await act(async () => useDefault.click());
  await act(async () => button("Save").click());
  expect(sentUpdates(socket)[0]!.patch).toEqual({ runtime: {} });
});
