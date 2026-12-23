import type { ServerMessage } from "@assistant/shared";
import { expect, test, vi } from "vitest";
import { Connection } from "../connection.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { harnessRegistry } from "../harnesses/registry.ts";
import { hub } from "../hub.ts";
import { sessionRuntime } from "../session/runtimeInstance.ts";
import { promptRuntimeSession } from "../session/runtimePrompt.ts";
import { FakeRuntimeDriver } from "../test/fakeRuntimeDriver.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import type { updateAppStatus } from "./agentSocket.ts";
import { followCoderActivity } from "./coderActivityReporter.ts";
import { publishScheduleWakeStatus } from "../schedules/scheduleWakeStatus.ts";

function connection() {
  const conn = new Connection({
    OPEN: 1,
    readyState: 1,
    send: () => {},
  } as unknown as ConstructorParameters<typeof Connection>[0]);
  const spy = vi.spyOn(conn, "send");
  const messages = () => spy.mock.calls.map(([message]) => message);
  return {
    conn,
    messages,
    activity: () =>
      messages().filter(
        (
          message,
        ): message is Extract<ServerMessage, { type: "coderActivity" }> =>
          message.type === "coderActivity",
      ),
  };
}

test("an ordinary server's ready sends no Coder status", async () => {
  const browser = connection();
  try {
    await browser.conn.init();
    expect(browser.messages().some(({ type }) => type === "ready")).toBe(true);
    expect(browser.activity()).toEqual([]);
  } finally {
    browser.conn.dispose();
  }
});

test("Schedule wake status broadcasts only changes and replays after ready", async () => {
  const live = connection();
  const joined = connection();
  const status = {
    state: "unavailable",
    reason: "state_write",
    remembered: false,
  } as const;
  try {
    await live.conn.init();
    const wakeMessages = () =>
      live.messages().filter(({ type }) => type === "scheduleWake");
    expect(wakeMessages()).toEqual([]);
    publishScheduleWakeStatus(status);
    publishScheduleWakeStatus({ ...status });
    expect(wakeMessages()).toEqual([{ type: "scheduleWake", status }]);
    await joined.conn.init();
    const messages = joined.messages();
    const replay = messages.findIndex(({ type }) => type === "scheduleWake");
    expect(replay).toBeGreaterThan(
      messages.findIndex(({ type }) => type === "ready"),
    );
    expect(messages[replay]).toEqual({ type: "scheduleWake", status });
    publishScheduleWakeStatus(null);
    expect(wakeMessages().at(-1)).toEqual({
      type: "scheduleWake",
      status: null,
    });
  } finally {
    live.conn.dispose();
    joined.conn.dispose();
    publishScheduleWakeStatus(null);
  }
});

test("runtime-first turn start reaches Coder and unaffiliated browsers without waiting for the sampler", async () => {
  const id = "coder-workspace-held-turn";
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "assistant",
    scope: "user",
    messageCount: 2,
  });
  const entered = deferred<void>();
  // Match real harness ordering: native activity is published AFTER the
  // runtime running event, when the adapter actually accepts the prompt.
  class Driver extends FakeRuntimeDriver {
    private nativeRunning = false;

    override get isRunning() {
      return this.nativeRunning;
    }

    override createRuntimeAdapter() {
      const adapter = super.createRuntimeAdapter();
      const prompt = adapter.prompt.bind(adapter);
      adapter.prompt = async (...args) => {
        this.nativeRunning = true;
        entered.resolve();
        try {
          return await prompt(...args);
        } finally {
          this.nativeRunning = false;
        }
      };
      return adapter;
    }
  }
  const driver = new Driver(id);
  const release = driver.holdTurns();
  const resident = vi
    .spyOn(harnessRegistry, "resident")
    .mockReturnValue([
      driver as unknown as ReturnType<typeof harnessRegistry.resident>[number],
    ]);
  const send = vi.fn<typeof updateAppStatus>().mockResolvedValue(undefined);
  const stop = followCoderActivity(
    { slug: "pandeck", socketPath: "/tmp/synthetic-coder-agent.sock" },
    () => hub.runningCount({ includeRuntime: true }),
    send,
  );
  const browser = connection();
  let turn: ReturnType<typeof promptRuntimeSession> | undefined;
  const observed: number[][] = [];
  const acceptedStates = () =>
    send.mock.calls.map(([request]) => request.state);
  const unsubscribe = sessionRuntime.subscribeEvents((sessionId, event) => {
    if (sessionId === id && event.type === "runStateChanged")
      observed.push([
        hub.runningCount(),
        hub.runningCount({ includeRuntime: true }),
      ]);
  });
  try {
    await browser.conn.init();
    const types = browser.messages().map(({ type }) => type);
    expect(types.indexOf("ready")).toBeLessThan(types.indexOf("coderActivity"));
    expect(browser.activity().at(-1)?.status).toMatchObject({
      busy: false,
      report: { state: "reported", as: "idle" },
    });
    const releaseAdmission = sessionRuntime.admitPrompt(id);
    try {
      expect(hub.runningCount({ includeRuntime: true })).toBe(0);
    } finally {
      releaseAdmission();
    }

    turn = promptRuntimeSession(driver, "Synthetic long turn");
    await Promise.race([entered.promise, turn]);
    expect(observed).toEqual([[0, 1]]);
    expect(acceptedStates()).toEqual(["idle", "working"]);
    expect(hub.runningCount()).toBe(1);
    expect(hub.runningCount({ includeRuntime: true })).toBe(1);
    expect(sessionRuntime.runProgress(id)?.awaitingModelSince).toBeDefined();
    expect(browser.activity().at(-1)?.status).toMatchObject({
      busy: true,
      reasons: { turns: 1 },
    });

    release();
    await turn;
    expect(observed).toEqual([
      [0, 1],
      [0, 0],
    ]);
    expect(acceptedStates()).toEqual(["idle", "working", "idle"]);
    expect(browser.activity().at(-1)?.status).toMatchObject({
      busy: false,
      reasons: { turns: 0 },
      report: { state: "reported", as: "idle" },
    });
  } finally {
    unsubscribe();
    stop?.();
    release();
    await turn?.catch(() => {});
    resident.mockRestore();
    browser.conn.dispose();
    await sessionRuntime.disposeSession(id);
    sessionStore.remove(id);
  }
});
