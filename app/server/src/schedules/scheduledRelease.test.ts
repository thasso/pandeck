import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { backgroundWorkStore } from "../db/backgroundWorkStore.ts";
import {
  touchStateTopic,
  withChangeSet,
  type StateTopicWrites,
} from "../db/changeSet.ts";
import { getDb, withDbTransaction } from "../db/index.ts";
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore } from "../db/watchStore.ts";
import { harnessRegistry } from "../harnesses/registry.ts";
import { hub } from "../hub.ts";
import { readInstanceActivity } from "../instanceActivity.ts";
import { sessionRuntime } from "../session/runtimeInstance.ts";
import { promptRuntimeSession } from "../session/runtimePrompt.ts";
import {
  announceSettingsWritten,
  onSettingsChanged,
} from "../settingsService.ts";
import {
  flushStateTopicsForTests,
  onStateTopicCommitted,
} from "../stateTopics.ts";
import { deferred } from "../test/deferred.ts";
import { FakeRuntimeDriver } from "../test/fakeRuntimeDriver.ts";
import { createScheduledRelease } from "./scheduledRelease.ts";

const MN = 60_000;
const DUE = Date.parse("2026-12-01T08:00:00Z");
const GRACE = 60 * MN;
const bootId = "a".repeat(32);
const buildId = "12345678-2222-4222-8222-123456789012";
let sequence = 0;
let sessionId: string;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  sessionId = `scheduled-release-${++sequence}`;
  sessionStore.upsert({
    id: sessionId,
    scope: "user",
    agentType: "assistant",
    harness: "pi",
  });
});
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  flushStateTopicsForTests();
  getDb().exec(
    "DELETE FROM schedule_occurrences; DELETE FROM schedules; DELETE FROM schedule_pause; DELETE FROM background_work_items; DELETE FROM session_watches;",
  );
  sessionStore.remove(sessionId);
  vi.restoreAllMocks();
});

function schedule(time: string, now: number) {
  return scheduleStore.create(
    {
      name: "Fixture Schedule",
      prompt: "Check the fixture",
      target: { kind: "session", sessionId },
      timing: { kind: "daily", time, timeZone: "UTC" },
      createdBy: { kind: "user" },
    },
    now,
  );
}

function watch(now: number, expiresAtMs?: number) {
  return watchStore.create(
    sessionId,
    {
      name: "Fixture Watch",
      source: {
        kind: "jiraComment",
        site: "fixture.invalid",
        issueKey: "TEST-42",
        issueId: "42",
        start: { kind: "now" },
      },
      reaction: { kind: "promptSession", prompt: "Check the fixture" },
      frequency: "once",
      authority: { mode: "local", accountId: "self" },
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    },
    { createdAtMs: now },
    now,
  );
}

type Options = Parameters<typeof createScheduledRelease>[0];
function fixture(wall = DUE, overrides: Partial<Options> = {}) {
  let tick = 0;
  let pending: { at: number; fire: () => void } | undefined;
  const send = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const log = vi.fn();
  const now = () => wall + tick;
  const release = createScheduledRelease({
    store: scheduleStore,
    readActivity: (at) =>
      readInstanceActivity({
        now: at,
        runningTurns: () => hub.runningCount({ includeRuntime: true }),
      }),
    now,
    elapsed: () => tick,
    after(delay, fire) {
      const entry = { at: tick + delay, fire };
      expect(pending).toBeUndefined();
      pending = entry;
      return () => {
        if (pending === entry) pending = undefined;
      };
    },
    onWorkChange: (sample) =>
      onStateTopicCommitted(["background", "watches"], sample),
    onTurnChange: (sample) =>
      sessionRuntime.subscribeEvents((_id, event) => {
        if (event.type === "runStateChanged") sample();
      }),
    onSettingsChange: (sample) =>
      onSettingsChanged(({ sections }) => {
        if (sections.includes("schedules")) sample();
      }),
    log,
    ...overrides,
  });
  release.start();
  cleanup.push(release.stop);
  return {
    release,
    send,
    log,
    now,
    pending: () => pending,
    jumpWall: (delta: number) => {
      wall += delta;
    },
    found(generation = 1, start = { buildId, dueAtMs: DUE, attended: false }) {
      release.update({
        status: { state: "available" },
        bootId,
        attendedThisBoot: false,
        connection: { generation, scheduledStart: start, release: send },
      });
    },
    lost(generation?: number) {
      release.update({
        status: null,
        bootId,
        attendedThisBoot: false,
        ...(generation !== undefined && { connection: { generation } }),
      });
    },
    advance(delta: number) {
      const end = tick + delta;
      for (let count = 0; pending && pending.at <= end; count++) {
        if (count > 1000) throw new Error("release timer spins");
        tick = pending.at;
        pending.fire();
      }
      tick = end;
    },
  };
}

test("no receipt, including a live link without a scheduled start, gives no stop authority", () => {
  const f = fixture();
  f.lost(1);
  f.advance(180 * MN);
  expect(f.pending()).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
});

test("the startup lead and wall-clock jumps give no idle credit", () => {
  const f = fixture(DUE - 5 * MN);
  f.found();
  f.advance(5 * MN);
  f.jumpWall(60 * MN);
  f.advance(5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a real claimed occurrence keeps the gate closed even while paused", async () => {
  const f = fixture();
  const row = schedule("08:00", DUE - MN);
  const occurrence = scheduleStore.claimDue(row.id, DUE, {
    graceMs: GRACE,
  }).claimed!;
  scheduleStore.setPaused(true, f.now(), GRACE);
  await announceSettingsWritten(["schedules"]);
  f.found();
  f.advance(12 * MN);
  expect(f.send).not.toHaveBeenCalled();
  scheduleStore.settleOccurrence(occurrence.id, "missed", {}, f.now());
  f.advance(5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("the exact 10 minute boundary closes the gate, and pause-only changes reset idle", async () => {
  const f = fixture();
  const row = schedule("08:14", f.now());
  f.found();
  f.advance(4 * MN); // next due is now exactly ten minutes away
  scheduleStore.setPaused(true, f.now(), GRACE);
  await announceSettingsWritten(["schedules"]);
  f.advance(4 * MN);
  expect(f.send).not.toHaveBeenCalled();
  scheduleStore.setPaused(false, f.now(), GRACE);
  await announceSettingsWritten(["schedules"]);
  f.advance(3 * MN);
  expect(f.send).not.toHaveBeenCalled();
  scheduleStore.setEnabled(row.id, false, f.now(), { graceMs: GRACE });
  f.advance(5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test.each(["shell", "monitor-websocket"] as const)(
  "a real committed short %s between samples resets idle, as does a short Watch",
  (kind) => {
    const f = fixture();
    f.found();
    f.advance(4 * MN + 1);
    const job = backgroundWorkStore.reserveItem({
      ownerSessionId: sessionId,
      backend: "host-process",
      kind,
      label: "synthetic work",
      sourceRequestId: sessionId,
      lifetimeMs: MN,
      settingsGeneration: 1,
      bootEpoch: "test",
      ownerLimit: 20,
      now: f.now(),
    });
    f.advance(1);
    backgroundWorkStore.terminalize({
      itemId: job.id,
      state: "completed",
      now: f.now(),
    });
    f.advance(5 * MN - 1);
    expect(f.send).not.toHaveBeenCalled();
    const watchId = watch(f.now());
    f.advance(1);
    expect(f.send).not.toHaveBeenCalled();
    expect(watchStore.remove(watchId, sessionId)).toBe(true);
    f.advance(5 * MN - 1);
    expect(f.send).not.toHaveBeenCalled();
    f.advance(1);
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

test("the periodic sample observes Watch expiry without changing its state", () => {
  const f = fixture();
  const id = watch(f.now(), f.now() + 4 * MN + 1);
  f.found();
  f.advance(9.5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(watchStore.get(id)?.state).toBe("active");
});

test("a runtime turn that starts and ends between samples resets idle", async () => {
  const f = fixture();
  f.found();
  f.advance(4 * MN + 1);
  const driver = new FakeRuntimeDriver(sessionId);
  vi.spyOn(harnessRegistry, "resident").mockReturnValue([
    driver as unknown as ReturnType<typeof harnessRegistry.resident>[number],
  ]);
  const events: number[] = [];
  const off = sessionRuntime.subscribeEvents((id, event) => {
    if (id === sessionId && event.type === "runStateChanged")
      events.push(hub.runningCount({ includeRuntime: true }));
  });
  try {
    await promptRuntimeSession(driver, "Synthetic turn");
    expect(events).toEqual([1, 0]);
  } finally {
    off();
    await sessionRuntime.disposeSession(sessionId);
  }
  f.advance(5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("a failed database read resets idle and a final second sample can still veto dispatch", () => {
  const read = vi
    .fn<Options["readActivity"]>()
    .mockReturnValue({ busy: false });
  const f = fixture(DUE, { readActivity: read });
  f.found();
  f.advance(4 * MN);
  read.mockImplementationOnce(() => {
    throw new Error("fixture read failed");
  });
  f.advance(30_000);
  f.advance(5 * MN + 30_000 - 1);
  expect(f.send).not.toHaveBeenCalled();
  read.mockReturnValueOnce({ busy: false }).mockReturnValueOnce({ busy: true });
  f.advance(1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(5 * MN + 30_000);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test("losing current evidence resets idle and stale timers cannot act on a reconnect", () => {
  const f = fixture();
  f.found();
  f.advance(4.5 * MN);
  const staleTimer = f.pending()!;
  f.lost();
  f.found(2);
  f.advance(30_000);
  staleTimer.fire();
  f.advance(4.5 * MN - 1);
  expect(f.send).not.toHaveBeenCalled();
  f.advance(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

test.each(["attended", "different build", "stop"] as const)(
  "%s disarms release for the boot even if a later receipt looks usable",
  (cause) => {
    const f = fixture();
    f.found();
    f.advance(4.5 * MN);
    const staleTimer = f.pending()!;
    if (cause === "stop") f.release.stop();
    else
      f.found(2, {
        buildId: cause === "different build" ? "another-build" : buildId,
        dueAtMs: DUE,
        attended: cause === "attended",
      });
    f.found(3);
    staleTimer.fire();
    f.advance(10 * MN);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.pending()).toBeUndefined();
    if (cause === "different build")
      expect(f.log).toHaveBeenCalledWith(
        "scheduleWake: release_receipt_changed",
      );
  },
);

test.each(["released", "refused", "lost"] as const)(
  "release is used before the call yields; %s is terminal",
  async (outcome) => {
    const f = fixture();
    const result = deferred<void>();
    f.send.mockImplementationOnce(() => {
      // A reentrant observation during dispatch must not start another timer.
      f.found();
      expect(f.pending()).toBeUndefined();
      return result.promise.then(() => {
        if (outcome === "lost") throw new Error("unconfirmed reply");
        return outcome === "released";
      });
    });
    f.found();
    f.advance(5 * MN);
    expect(f.send).toHaveBeenCalledTimes(1);
    result.resolve();
    await Promise.resolve();
    f.lost();
    f.found(2);
    f.advance(20 * MN);
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

test("committed observer failures do not affect revisions, rollback, other observers or Watch publishing", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = vi.fn();
  const viewer = { send, wantsTopic: (topic: string) => topic === "watches" };
  hub.register(viewer);
  cleanup.push(() => hub.unregister(viewer));
  cleanup.push(
    onStateTopicCommitted(["watches"], () => {
      throw new Error("observer failed");
    }),
  );
  const seen: boolean[] = [];
  cleanup.push(
    onStateTopicCommitted(["watches"], () => {
      expect(getDb().isTransaction).toBe(false);
      seen.push(readInstanceActivity({ now: DUE, runningTurns: () => 0 }).busy);
    }),
  );
  const id = watch(DUE);
  const row = watchStore.get(id)!;
  expect(row.revision).toBeGreaterThan(0);
  expect(seen).toEqual([true]);
  expect(warn).toHaveBeenCalledWith("[watches] committed observer failed");
  flushStateTopicsForTests();
  expect(send.mock.calls).toEqual([
    [expect.objectContaining({ type: "stateEvents", topic: "watches" })],
  ]);

  const writes: StateTopicWrites = {
    topic: "watches",
    sequence: "watch_revision",
    stamp(_ids, revision) {
      getDb()
        .prepare(
          "UPDATE session_watches SET state = 'paused', revision = ? WHERE id = ?",
        )
        .run(revision, id);
    },
  };
  function rollback() {
    throw new Error("roll back");
  }
  expect(() =>
    withChangeSet((changes) => {
      changes.touch(writes, [id]);
      rollback();
    }),
  ).toThrow("roll back");
  // The documented non-change-set exception can enqueue a flush, but it
  // never exposes the uncommitted paused state to a commit observer.
  expect(() =>
    withDbTransaction(() => {
      touchStateTopic(writes, [id]);
      rollback();
    }),
  ).toThrow("roll back");
  expect(seen).toEqual([true]);
  expect(watchStore.get(id)).toEqual(row);
  expect(watchStore.remove(id, sessionId)).toBe(true);
  expect(seen).toEqual([true, false]);
});
