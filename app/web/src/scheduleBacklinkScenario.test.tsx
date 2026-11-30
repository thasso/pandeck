// @vitest-environment jsdom
/**
 * The session inspector's Schedule back-link (`docs/schedules.md`, Web), through
 * the real `useAssistant` reducer, effects and socket:
 * - `Started by Schedule {name}` from the session state's `startedBySchedule`,
 *   the name from the held Schedule summary, or its id as data when none is
 *   held;
 * - `· interrupted` ONLY when the occurrence whose `sessionId` is this session
 *   failed with exactly the interrupted-start reason, read from
 *   `lastOccurrence` when it is that occurrence, otherwise from the per-Schedule
 *   history read the detail page uses;
 * - any other failure, or no matching occurrence, keeps the plain back-link;
 * - the history read is shared: another holder closing it keeps the
 *   back-link's read open.
 *   cd app/web && pnpm exec vitest run src/scheduleBacklinkScenario.test.tsx
 */
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, ServerMessage } from "@assistant/shared";
import {
  SCHEDULE_INTERRUPTED_START_REASON,
  type ScheduleOccurrenceSummary,
  type ScheduleSummary,
} from "@assistant/shared/schedules";
import { FakeSocket } from "./test/fakeSocket.ts";
import { useAssistant } from "./hooks/useAssistant.ts";
import { resetFailureHomes } from "./lib/messageArrival.ts";
import { ScheduleBacklink } from "./components/schedules/ScheduleBacklink.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const opened: string[] = [];
let actionsRef: ReturnType<typeof useAssistant>["actions"] | undefined;
let stateRef: ReturnType<typeof useAssistant>["state"] | undefined;
let setShown: (shown: boolean) => void = () => {};

function Owner({ scheduleId }: { scheduleId: string }) {
  const { actions, state } = useAssistant();
  const [shown, setShownState] = useState(true);
  actionsRef = actions;
  stateRef = state;
  setShown = setShownState;
  useEffect(() => actions.setTopics(["sessions", "schedules"]), [actions]);
  return (
    <aside data-testid="inspector">
      {shown ? (
        <ScheduleBacklink
          sessionId="s9"
          startedBy={{ scheduleId }}
          schedule={state.schedules.find((item) => item.id === scheduleId)}
          history={state.scheduleHistory[scheduleId]}
          onOpenHistory={actions.openScheduleHistory}
          onCloseHistory={actions.closeScheduleHistory}
          onOpen={(path) => opened.push(path)}
        />
      ) : null}
    </aside>
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  FakeSocket.instances = [];
  opened.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
  window.localStorage.clear();
  resetFailureHomes();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  resetFailureHomes();
});

function occurrence(
  overrides: Partial<ScheduleOccurrenceSummary> = {},
): ScheduleOccurrenceSummary {
  return {
    id: "occ-1",
    scheduleId: "a",
    state: "started",
    dueAtMs: 1,
    claimedAtMs: 1,
    endedAtMs: 2,
    sessionId: "s9",
    ...overrides,
  };
}

function summary(overrides: Partial<ScheduleSummary> = {}): ScheduleSummary {
  return {
    id: "a",
    name: "Roadmap update",
    prompt: "Update the roadmap",
    enabled: true,
    timing: { kind: "daily", time: "11:00", timeZone: "Europe/Berlin" },
    target: {
      kind: "newSession",
      agentType: "assistant",
      projectId: "pandeck",
    },
    createdBy: { kind: "user" },
    controlledBy: { kind: "user" },
    cardless: false,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  } as ScheduleSummary;
}

async function boot(
  items: ScheduleSummary[],
  scheduleId = "a",
): Promise<FakeSocket> {
  await act(async () => root.render(<Owner scheduleId={scheduleId} />));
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
      items,
      seq: 1,
      revisions: items.map((item) => ({ id: item.id, revision: 2 })),
    });
  });
  return socket;
}

function historyRequests(socket: FakeSocket) {
  return socket.sent.filter(
    (
      message,
    ): message is Extract<ClientMessage, { type: "getScheduleHistory" }> =>
      message.type === "getScheduleHistory",
  );
}

async function answerHistory(
  socket: FakeSocket,
  items: ScheduleOccurrenceSummary[],
) {
  const request = historyRequests(socket).at(-1)!;
  await act(async () =>
    socket.receive({
      type: "scheduleHistory",
      id: request.id,
      requestId: request.requestId,
      revision: 2,
      items,
    }),
  );
}

const text = () =>
  document
    .querySelector('[data-testid="inspector"]')
    ?.textContent?.replace(/\s+/g, " ")
    .trim();

describe("Schedule back-link from lastOccurrence", () => {
  it("names the Schedule, links its detail, and reads no history", async () => {
    const socket = await boot([
      summary({ lastOccurrence: occurrence({ state: "started" }) }),
    ]);
    expect(text()).toBe("Started by Schedule Roadmap update");
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-testid="inspector"] a',
    )!;
    expect(link.getAttribute("href")).toBe("/schedules/a");
    await act(async () => link.click());
    expect(opened).toEqual(["/schedules/a"]);
    expect(historyRequests(socket)).toEqual([]);
  });

  it("adds · interrupted for this session's failed occurrence with exactly the interrupted reason", async () => {
    const socket = await boot([
      summary({
        lastOccurrence: occurrence({
          state: "failed",
          error: SCHEDULE_INTERRUPTED_START_REASON,
        }),
      }),
    ]);
    expect(text()).toBe("Started by Schedule Roadmap update · interrupted");
    expect(historyRequests(socket)).toEqual([]);
  });

  it("keeps the plain back-link for any other failure reason", async () => {
    await boot([
      summary({
        lastOccurrence: occurrence({
          state: "failed",
          error: "The Project pandeck no longer exists.",
        }),
      }),
    ]);
    expect(text()).toBe("Started by Schedule Roadmap update");
  });

  it("shows the Schedule id as data when no summary is held, and reads no history", async () => {
    const socket = await boot([summary()], "sch-gone");
    expect(text()).toBe("Started by Schedule sch-gone");
    expect(historyRequests(socket)).toEqual([]);
  });
});

describe("Schedule back-link from the history read", () => {
  const newer = occurrence({ id: "occ-2", sessionId: "s10", dueAtMs: 5 });

  it("reads the history when lastOccurrence is another session's, and marks this session's interrupted start", async () => {
    const socket = await boot([summary({ lastOccurrence: newer })]);
    expect(historyRequests(socket).map((request) => request.id)).toEqual(["a"]);
    // Nothing is claimed before the read answers.
    expect(text()).toBe("Started by Schedule Roadmap update");
    await answerHistory(socket, [
      newer,
      occurrence({ state: "failed", error: SCHEDULE_INTERRUPTED_START_REASON }),
    ]);
    expect(text()).toBe("Started by Schedule Roadmap update · interrupted");
  });

  it("keeps the plain back-link for another failure, or when no occurrence names this session", async () => {
    const socket = await boot([summary({ lastOccurrence: newer })]);
    await answerHistory(socket, [
      newer,
      occurrence({ state: "failed", error: "Something else went wrong." }),
    ]);
    expect(text()).toBe("Started by Schedule Roadmap update");

    await act(async () => actionsRef!.retryScheduleHistory("a"));
    await answerHistory(socket, [newer]);
    expect(text()).toBe("Started by Schedule Roadmap update");
  });

  it("keeps its read open when another holder of the same history closes it", async () => {
    const socket = await boot([summary({ lastOccurrence: newer })]);
    // The detail page opening and closing the same Schedule's history.
    await act(async () => actionsRef!.openScheduleHistory("a"));
    await answerHistory(socket, [
      newer,
      occurrence({ state: "failed", error: SCHEDULE_INTERRUPTED_START_REASON }),
    ]);
    await act(async () => actionsRef!.closeScheduleHistory("a"));
    expect(stateRef!.scheduleHistory.a).toBeDefined();
    expect(text()).toBe("Started by Schedule Roadmap update · interrupted");

    // The back-link leaving releases the last hold.
    await act(async () => setShown(false));
    expect(stateRef!.scheduleHistory.a).toBeUndefined();
  });
});
