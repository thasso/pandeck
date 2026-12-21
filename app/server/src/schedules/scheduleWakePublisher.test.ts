import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getDb } from "../db/index.ts";
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  announceSettingsWritten,
  onSettingsChanged,
} from "../settingsService.ts";
import { deferred } from "../test/deferred.ts";
import { createScheduleClock } from "./scheduleClock.ts";
import {
  createScheduleWakePublisher,
  type ScheduleWakeLink,
} from "./scheduleWakePublisher.ts";

const now = Date.parse("2026-12-01T08:00:00Z");
const hour = 60 * 60_000;
const graceMs = 5 * 60_000;
const available = { status: { state: "available" } } as const;
const receipt = {
  buildId: "12345678-2222-4222-8222-123456789012",
  dueAtMs: now + hour,
  attended: false,
};
let user: string;
let fixtureCount = 0;
type Options = Parameters<typeof createScheduleWakePublisher>[0];
type Snapshot = Parameters<Options["publish"]>[0];
type Port = NonNullable<Parameters<ScheduleWakeLink["connected"]>[0]>;
type Answer = NonNullable<Awaited<ReturnType<Port["set"]>["answer"]>>;

let dataDir: string;
let file: string;
const stop: (() => void)[] = [];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "wake-bit-"));
  file = join(dataDir, "schedule-wake-attendance.json");
  user = `wake-user-${++fixtureCount}`;
  getDb().exec(
    "DELETE FROM schedule_occurrences; DELETE FROM schedules; DELETE FROM schedule_pause;",
  );
  sessionStore.upsert({
    id: user,
    scope: "user",
    agentType: "assistant",
    harness: "pi",
  });
});
afterEach(() => {
  while (stop.length) stop.pop()!();
  sessionStore.remove(user);
  rmSync(dataDir, { recursive: true, force: true });
});

function make(overrides: Partial<Options> = {}) {
  const snapshots: Snapshot[] = [];
  const log = vi.fn<(diagnostic: string) => void>();
  const publisher = createScheduleWakePublisher({
    enabled: true,
    clientMode: true,
    dataDir,
    log,
    store: scheduleStore,
    onSettingsChange: (listener) =>
      onSettingsChanged(({ sections }) => {
        if (sections.includes("schedules")) listener();
      }),
    publish: (snapshot) => snapshots.push(snapshot),
    ...overrides,
  });
  if (publisher) stop.push(publisher.stop);
  return {
    publisher: publisher!,
    snapshots,
    current: () => snapshots.at(-1),
    log,
  };
}

function create(time: string, agent = false) {
  return scheduleStore.create(
    {
      name: "Don't send this schedule name",
      prompt: "Don't send this prompt",
      target: { kind: "session", sessionId: user },
      timing: { kind: "daily", time, timeZone: "UTC" },
      createdBy: agent
        ? { kind: "session", sessionId: user }
        : { kind: "user" },
    },
    now,
  );
}

function fakePeer(answer: Answer = available) {
  const sets: Parameters<Port["set"]>[0][] = [];
  const methods: string[] = [];
  const attended = vi.fn<Port["attended"]>().mockImplementation(() => {
    methods.push("attended");
    return Promise.resolve(true);
  });
  const set = vi.fn<Port["set"]>().mockImplementation((input) => {
    sets.push(input);
    methods.push("set");
    return { answer: Promise.resolve(answer), retired: Promise.resolve() };
  });
  return {
    port: {
      set,
      attended,
      release: vi.fn<Port["release"]>().mockResolvedValue(true),
    },
    sets,
    methods,
    dues: () => sets.map(({ dueAtMs }) => dueAtMs),
  };
}

async function flushed() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("publishes only the local store minimum for human and agent Schedules, claims and clears", async () => {
  const { publisher, current } = make();
  const manual = create("10:00");
  const agent = create("09:00", true);
  const peer = fakePeer();
  publisher.link.connected(peer.port);
  expect(peer.sets).toEqual([]);
  publisher.start();
  await flushed();
  expect(peer.sets).toEqual([
    { dueAtMs: agent.nextDueAtMs, bootId: current()?.bootId },
  ]);
  const claimed = scheduleStore.claimDue(agent.id, now + hour, {
    graceMs,
  }).claimed!;
  await flushed();
  expect(peer.dues()).toEqual([agent.nextDueAtMs, manual.nextDueAtMs]);
  scheduleStore.settleOccurrence(claimed.id, "missed", {}, now + hour);
  await flushed();
  expect(peer.sets).toHaveLength(2);
  const edited = scheduleStore.update(
    manual.id,
    { timing: { kind: "daily", time: "11:00", timeZone: "UTC" } },
    { graceMs },
    now + hour,
  )!;
  await flushed();
  expect(peer.dues().at(-1)).toBe(edited.nextDueAtMs);
  scheduleStore.setEnabled(manual.id, false, now + hour, { graceMs });
  await flushed();
  expect(peer.dues().at(-1)).toBe(scheduleStore.earliestDueAtMs());
  scheduleStore.delete(agent.id, now + hour);
  scheduleStore.delete(manual.id, now + hour);
  await flushed();
  expect(peer.dues()).toEqual([
    agent.nextDueAtMs,
    manual.nextDueAtMs,
    edited.nextDueAtMs,
    now + 25 * hour,
    null,
  ]);
});

test("Pause all with no occurrences due publishes null via the settings announcement", async () => {
  const { publisher } = make();
  create("09:00");
  const peer = fakePeer();
  publisher.link.connected(peer.port);
  publisher.start();
  await flushed();
  expect(scheduleStore.setPaused(true, now, graceMs)).toMatchObject({
    claimed: [],
    missed: 0,
  });
  await flushed();
  expect(peer.dues()).toEqual([now + hour]);
  await announceSettingsWritten(["schedules"]);
  await flushed();
  scheduleStore.setPaused(false, now, graceMs);
  await announceSettingsWritten(["schedules"]);
  await flushed();
  expect(peer.dues()).toEqual([now + hour, null, now + hour]);
});

test("first publish follows the real boot tick; reconnect republishes, shutdown never clears", async () => {
  const { publisher, current } = make();
  const row = create("09:00");
  const clock = createScheduleClock({ now: () => now + hour });
  stop.push(clock.stop);
  const peer = fakePeer();
  publisher.link.connected(peer.port);
  clock.start();
  expect(scheduleStore.history(row.id)[0]?.state).toBe("claimed");
  expect(peer.sets).toEqual([]);
  publisher.start();
  await flushed();
  expect(peer.dues()).toEqual([now + 25 * hour]);
  publisher.link.disconnected();
  expect(current()?.status).toMatchObject({ reason: "gateway_unavailable" });
  const replacement = fakePeer();
  publisher.link.connected(replacement.port);
  await flushed();
  expect(replacement.sets).toEqual(peer.sets);
  publisher.stop();
  scheduleStore.delete(row.id, now + hour);
  publisher.link.connected(peer.port);
  expect(peer.sets).toHaveLength(1);
  expect(replacement.sets).toHaveLength(1);
});

test("coalesces A → B → A and ignores answers after desired change, timeout and reconnect", async () => {
  const { publisher, snapshots, current } = make();
  const old = fakePeer({ ...available, scheduledStart: receipt });
  const pending = deferred<Answer | undefined>();
  const retire = deferred<void>();
  old.port.set.mockReturnValueOnce({
    answer: pending.promise,
    retired: retire.promise,
  });
  publisher.link.connected(old.port);
  publisher.start();
  const initial = current()?.connection?.generation;
  const row = create("09:00");
  scheduleStore.delete(row.id, now);
  pending.resolve(undefined);
  await flushed();
  expect(old.port.set).toHaveBeenCalledTimes(1);
  expect(snapshots.some((s) => s.status?.state === "unavailable")).toBe(false);
  retire.resolve();
  await flushed();
  expect(old.port.set.mock.calls.map(([input]) => input.dueAtMs)).toEqual([
    null,
    null,
  ]);
  expect(current()?.connection).toMatchObject({
    generation: initial,
    scheduledStart: receipt,
  });

  const outdated = deferred<Answer>();
  old.port.set.mockReturnValueOnce({
    answer: outdated.promise,
    retired: Promise.resolve(),
  });
  create("10:00");
  expect(current()?.connection?.scheduledStart).toBeUndefined();
  publisher.link.disconnected();
  const replacement = fakePeer({
    status: { state: "unavailable", reason: "state_write", remembered: false },
  });
  publisher.link.connected(replacement.port);
  await flushed();
  expect(current()?.connection?.generation).not.toBe(initial);
  expect(replacement.dues()).toEqual([now + 2 * hour]);
  outdated.resolve({ ...available, scheduledStart: receipt });
  await flushed();
  expect(current()?.status).toEqual({
    state: "unavailable",
    reason: "state_write",
    remembered: false,
  });
  expect(current()?.connection?.scheduledStart).toBeUndefined();
});

test("a success for a superseded desired value cannot publish wake or release evidence", async () => {
  const { publisher, snapshots, current } = make();
  const old = deferred<Answer>();
  const latest = deferred<Answer>();
  const peer = fakePeer();
  peer.port.set
    .mockReturnValueOnce({ answer: old.promise, retired: Promise.resolve() })
    .mockReturnValueOnce({
      answer: latest.promise,
      retired: Promise.resolve(),
    });
  publisher.link.connected(peer.port);
  publisher.start();
  create("09:00");
  old.resolve({
    status: {
      ...available.status,
      lastWake: { dueAtMs: now, outcome: "uncertain" },
    },
    scheduledStart: receipt,
  });
  await flushed();
  expect(peer.port.set.mock.calls.map(([input]) => input.dueAtMs)).toEqual([
    null,
    now + hour,
  ]);
  expect(
    snapshots.every(
      (snapshot) =>
        snapshot.status === null && !snapshot.connection?.scheduledStart,
    ),
  ).toBe(true);
  latest.resolve(available);
  await flushed();
  expect(current()?.status).toEqual({ state: "available" });
});

test("reconnect reads the local due afresh after a failed sample", async () => {
  const earliestDueAtMs = vi.fn<Options["store"]["earliestDueAtMs"]>();
  earliestDueAtMs
    .mockImplementationOnce(() => {
      throw new Error("fixture read failed");
    })
    .mockReturnValue(now);
  const { publisher, current } = make({
    store: { ...scheduleStore, earliestDueAtMs },
  });
  const old = fakePeer();
  publisher.link.connected(old.port);
  publisher.start();
  expect(current()?.status).toMatchObject({
    reason: "local_state",
    remembered: false,
  });
  expect(old.sets).toEqual([]);
  publisher.link.disconnected();
  const peer = fakePeer();
  publisher.link.connected(peer.port);
  await flushed();
  expect(peer.dues()).toEqual([now]);
  expect(current()?.status).toEqual({ state: "available" });
});

test("no Coder slug or non-client mode leaves no attendance file or RPC", () => {
  const peer = fakePeer();
  const disabled = make({ enabled: false });
  expect(disabled.publisher).toBeUndefined();
  const local = make({ clientMode: false });
  local.publisher.link.connected(peer.port);
  local.publisher.start();
  local.publisher.noteDeliberateInteraction();
  expect(local.current()?.status).toMatchObject({ reason: "not_client_mode" });
  expect(peer.methods).toEqual([]);
  expect(() => readFileSync(file)).toThrow(/ENOENT/);
});

test("offline input survives restart and sends attendance before set; only a current valid ack clears the file", async () => {
  const first = make();
  first.publisher.noteDeliberateInteraction();
  expect(readFileSync(file, "utf8").trim()).toBe("true");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  first.publisher.stop();

  const restarted = make();
  const old = fakePeer({ ...available, scheduledStart: receipt });
  const late = deferred<boolean>();
  old.port.attended.mockImplementationOnce(() => {
    old.methods.push("attended");
    return late.promise;
  });
  restarted.publisher.link.connected(old.port);
  restarted.publisher.start();
  expect(old.methods).toEqual(["attended"]);
  expect(restarted.current()?.attendedThisBoot).toBe(true);
  restarted.publisher.link.disconnected();

  const peer = fakePeer({ ...available, scheduledStart: receipt });
  peer.port.attended.mockImplementationOnce(() => {
    peer.methods.push("attended");
    return Promise.resolve(false);
  });
  restarted.publisher.link.connected(peer.port);
  late.resolve(true);
  await flushed();
  expect(peer.methods).toEqual(["attended", "set"]);
  expect(readFileSync(file, "utf8").trim()).toBe("true");
  expect(restarted.current()).toMatchObject({
    attendedThisBoot: true,
    connection: { scheduledStart: receipt },
  });
  const valid = fakePeer();
  restarted.publisher.link.connected(valid.port);
  await flushed();
  expect(valid.methods).toEqual(["attended", "set"]);
  expect(valid.sets[0]?.bootId).toBe(peer.sets[0]?.bootId);
  expect(readFileSync(file, "utf8").trim()).toBe("false");
  expect(restarted.current()?.attendedThisBoot).toBe(true);
  restarted.publisher.stop();

  const unattended = make();
  const independent = fakePeer();
  unattended.publisher.link.connected(independent.port);
  unattended.publisher.start();
  expect(independent.methods).toEqual(["set"]);
  expect(independent.sets[0]?.bootId).not.toBe(peer.sets[0]?.bootId);
  expect(unattended.current()?.attendedThisBoot).toBe(false);
});

test("first interaction during drain persists for the next boot without using the link", async () => {
  const first = make();
  first.publisher.start();
  first.publisher.stop();
  const drainingPeer = fakePeer();
  first.publisher.link.connected(drainingPeer.port);
  first.publisher.noteDeliberateInteraction();
  await flushed();
  expect(drainingPeer.methods).toEqual([]);
  expect(readFileSync(file, "utf8").trim()).toBe("true");
  expect(first.current()?.attendedThisBoot).toBe(true);

  const restarted = make();
  const peer = fakePeer({ ...available, scheduledStart: receipt });
  const ack = deferred<boolean>();
  peer.port.attended.mockImplementationOnce(() => {
    peer.methods.push("attended");
    return ack.promise;
  });
  restarted.publisher.link.connected(peer.port);
  restarted.publisher.start();
  expect(peer.methods).toEqual(["attended"]);
  expect(readFileSync(file, "utf8").trim()).toBe("true");
  ack.resolve(true);
  await flushed();
  expect(peer.methods).toEqual(["attended", "set"]);
  expect(readFileSync(file, "utf8").trim()).toBe("false");
  expect(restarted.current()).toMatchObject({
    attendedThisBoot: true,
    connection: { scheduledStart: receipt },
  });
});

test("repairs an unreadable bit only after a valid acknowledgement", async () => {
  writeFileSync(file, "invalid JSON");
  const { publisher, current, log } = make();
  const peer = fakePeer();
  const ack = deferred<boolean>();
  peer.port.attended.mockReturnValueOnce(ack.promise);
  publisher.link.connected(peer.port);
  publisher.start();
  expect(log).toHaveBeenCalledWith("scheduleWake: attendance_state_read");
  expect(current()?.attendedThisBoot).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("invalid JSON");
  ack.resolve(true);
  await flushed();
  expect(readFileSync(file, "utf8").trim()).toBe("false");
  expect(current()?.attendedThisBoot).toBe(true);
});

test("an acknowledgement of inherited attendance cannot clear a fresh interaction", async () => {
  writeFileSync(file, "invalid JSON");
  const { publisher, current, log } = make();
  const peer = fakePeer();
  const carryOver = deferred<boolean>();
  const fresh = deferred<boolean>();
  peer.port.attended
    .mockReturnValueOnce(carryOver.promise)
    .mockReturnValueOnce(fresh.promise);
  publisher.link.connected(peer.port);
  publisher.start();
  expect(log).toHaveBeenCalledWith("scheduleWake: attendance_state_read");
  expect(current()?.attendedThisBoot).toBe(true);
  publisher.noteDeliberateInteraction();
  carryOver.resolve(true);
  await flushed();
  expect(readFileSync(file, "utf8").trim()).toBe("true");
  expect(peer.sets).toEqual([]);
  fresh.resolve(true);
  await flushed();
  expect(readFileSync(file, "utf8").trim()).toBe("false");
  expect(current()?.attendedThisBoot).toBe(true);
});

test("an admitted receipt loses its release authority immediately on interaction", async () => {
  const { publisher, current } = make();
  const peer = fakePeer({ ...available, scheduledStart: receipt });
  publisher.link.connected(peer.port);
  publisher.start();
  await flushed();
  const pinned = current()?.connection;
  expect(pinned?.scheduledStart).toEqual(receipt);
  if (!pinned?.scheduledStart) throw new Error("missing receipt");
  const ack = deferred<boolean>();
  peer.port.attended.mockReturnValueOnce(ack.promise);
  publisher.noteDeliberateInteraction();
  expect(peer.port.attended).toHaveBeenCalledTimes(1);
  expect(await pinned.release()).toBe(false);
  ack.resolve(true);
  await flushed();
  expect(await pinned.release()).toBe(false);
  expect(peer.port.release).not.toHaveBeenCalled();
});

test("attendance bypasses a blocked set and a failed bit write still vetoes release for this boot", async () => {
  mkdirSync(`${file}.tmp`);
  const { publisher, current, log } = make();
  const peer = fakePeer();
  const blocked = deferred<Answer>();
  peer.port.set.mockImplementationOnce(() => {
    peer.methods.push("set");
    return { answer: blocked.promise, retired: Promise.resolve() };
  });
  publisher.link.connected(peer.port);
  publisher.start();
  publisher.noteDeliberateInteraction();
  expect(peer.methods).toEqual(["set", "attended"]);
  expect(current()?.attendedThisBoot).toBe(true);
  expect(log).toHaveBeenCalledWith("scheduleWake: attendance_state_write");
  blocked.resolve({ ...available, scheduledStart: receipt });
  await flushed();
  expect(current()).toMatchObject({
    attendedThisBoot: true,
    connection: { scheduledStart: receipt },
  });
});
