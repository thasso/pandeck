import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { DEFAULT_SCHEDULE_SETTINGS } from "@assistant/shared/schedules";
import { afterAll, beforeEach, onTestFinished, test, vi } from "vitest";
import { closeDb, getDb } from "./db/index.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "./db/scheduleStore.ts";
import { startClientListener } from "./gateway/clientListener.ts";
import { CLIENT_METHODS } from "./gateway/clientMethods.ts";
import { encodeCoderTokenRecord } from "./gateway/coderToken.ts";
import { createCompatUpstream } from "./gateway/compatUpstream.ts";
import { LeaseTable } from "./gateway/leases.ts";
import { ProfileRegistry } from "./gateway/profiles.ts";
import { readInstanceActivity } from "./instanceActivity.ts";
import { enrollRelay, startRelay } from "./relay/relay.ts";
import { createScheduleClock } from "./schedules/scheduleClock.ts";
import {
  createScheduleWakePublisher,
  type ScheduleWakeSnapshot,
} from "./schedules/scheduleWakePublisher.ts";
import { createScheduledRelease } from "./schedules/scheduledRelease.ts";
import { onStateTopicCommitted } from "./stateTopics.ts";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "./test/coderFake.ts";
import {
  BUILD,
  BUILDS,
  NEW_BUILD,
  PATH,
  SOURCE,
  WS,
  queued,
  uuid,
  workspace,
} from "./test/coderWriteFixture.ts";
import { FrameDecoder } from "./workerProtocol/codec.ts";

const home = mkdtempSync(join(tmpdir(), "wh-"));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { startGatewayClientLink } = await import("./gatewayClientLink.ts");

afterAll(() => {
  closeDb();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const MINUTE = 60_000;
const DUE = Date.parse("2026-12-01T09:00:00Z");
const FIRE = DUE - 5 * MINUTE;
const IDLE = 5 * MINUTE;
const PROBE = 10_000;
const TARGET = "wake-chain-target";
const USER = "wake-user";
const LOOKUP = `/api/v2/users/${CODER_OWNER}/workspace/old-box?include_deleted=false`;
const STOP_BUILD = uuid(30);
const START_POST = {
  method: "POST",
  path: BUILDS,
  body: { transition: "start", template_version_id: SOURCE },
};
const STOP_POST = {
  method: "POST",
  path: BUILDS,
  body: { transition: "stop" },
};
const lookup = { method: "GET", path: LOOKUP };
const read = { method: "GET", path: PATH };
const noSettingsChange = () => () => {};
const wait = (check: () => void) =>
  vi.waitFor(check, { timeout: 4_000, interval: 10 });

function manualTime() {
  let now = FIRE - MINUTE;
  const pending = new Map<
    number,
    { at: number; kind: string; fire: () => void }
  >();
  let id = 0;
  function after(kind: string, delay: number, fire: () => void): () => void {
    const key = id++;
    pending.set(key, { at: now + delay, kind, fire });
    return () => {
      pending.delete(key);
    };
  }
  return {
    now: () => now,
    after,
    next(kind: string) {
      return [...pending.values()].find((timer) => timer.kind === kind)?.at;
    },
    advance(to: number) {
      assert.ok(to >= now);
      for (let steps = 0; ; steps++) {
        assert.ok(steps < 1_000, "timer spun");
        const next = [...pending]
          .filter(([, timer]) => timer.at <= to)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [key, timer] = next;
        pending.delete(key);
        now = timer.at;
        timer.fire();
      }
      now = to;
    },
  };
}

/** Lose edge-to-app bytes without closing the existing relay connection. */
async function interruptibleSocket(path: string, relayPath: string) {
  let silent = false;
  let silentProbes = 0;
  const sockets = new Set<Socket>();
  const server = createServer((app) => {
    const relay = createConnection(relayPath);
    sockets.add(app).add(relay);
    const end = () => {
      app.destroy();
      relay.destroy();
    };
    app.on("error", end);
    relay.on("error", end);
    app.on("close", () => {
      sockets.delete(app);
      relay.destroy();
    });
    relay.on("close", () => {
      sockets.delete(relay);
      app.destroy();
    });
    app.pipe(relay);
    const decoder = new FrameDecoder();
    relay
      .pipe(
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            decoder.push(chunk, (frame) => {
              if (
                silent &&
                frame.type === "request" &&
                frame.method === CLIENT_METHODS.scheduleWakeProbe
              )
                silentProbes++;
            });
            done(null, silent ? undefined : chunk);
          },
        }),
      )
      .pipe(app);
  });
  server.listen(path);
  await once(server, "listening");
  return {
    blackout() {
      silent = true;
    },
    probes: () => silentProbes,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The fixture reads these fields from the actual private edge file. */
type Durable = {
  clients: Record<
    string,
    {
      dueAtMs: number | null;
      workspaceId: string;
      inFlight?: { dueAtMs: number; attended: boolean };
      scheduledStart?: {
        buildId: string;
        bootId?: string;
        queuedAt: number;
        attended: boolean;
        release: string;
        outcome?: string;
      };
    }
  >;
  attempts: Record<string, number>;
};

beforeEach(() => {
  getDb().exec(
    "DELETE FROM schedule_occurrences; DELETE FROM schedules; DELETE FROM schedule_pause;",
  );
});

async function chain() {
  const dir = mkdtempSync(join(tmpdir(), "wc-"));
  const cleanup: (() => unknown)[] = [
    () => rmSync(dir, { recursive: true, force: true }),
  ];
  onTestFinished(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });
  const fake = await startCoderFake();
  cleanup.push(fake.close);
  const time = manualTime();
  const row = workspace();
  row.latest_build.status = "stopped";
  row.latest_build.transition = "stop";
  const buildReads: { at: number; buildId: string }[] = [];
  fake.respond((req, res) => {
    const reply = (status: number, body: unknown) =>
      coderReply(status, body)(req, res);
    if (req.token !== CODER_TOKEN) return reply(401, {});
    if (req.method === "GET" && req.path === LOOKUP) return reply(200, row);
    if (req.method === "GET" && req.path === PATH) {
      buildReads.push({ at: time.now(), buildId: row.latest_build.id });
      return reply(200, row);
    }
    if (req.method === "POST" && req.path === BUILDS) {
      if (
        req.body === JSON.stringify(START_POST.body) &&
        row.latest_build.status === "stopped"
      ) {
        const build = queued("start");
        row.latest_build = { ...build, status: "running" };
        return reply(201, build);
      }
      if (
        req.body === JSON.stringify(STOP_POST.body) &&
        row.latest_build.id === NEW_BUILD &&
        row.latest_build.status === "running"
      ) {
        const build = { ...queued("stop"), id: STOP_BUILD, build_number: 9 };
        row.latest_build = { ...build, status: "stopping" };
        return reply(201, build);
      }
    }
    reply(404, {});
  });
  const credential = encodeCoderTokenRecord({
    deploymentUrl: CODER_ORIGIN,
    coderUserId: CODER_OWNER,
    username: "fixture-owner",
    token: CODER_TOKEN,
    addedAt: 1,
  });
  const logs: string[] = [];
  const log = (line: string) => {
    logs.push(line);
  };
  const edgeDir = join(dir, "e");
  const edge = await startClientListener(
    {
      stateDir: edgeDir,
      leases: new LeaseTable(),
      profiles: new ProfileRegistry(),
      compat: createCompatUpstream(),
      needsLogin: () => [],
      forwarder: () => ({
        handleRequest: (_req, res) => res.end(),
        observeLocal: () => ({ refuse: () => {} }),
        observeRaw: () => {
          throw new Error("no push route in this test");
        },
        refuseConnect: (_req, socket) => socket.destroy(),
      }),
      log,
      vault: {
        login: () => undefined,
        newTokenFile: () => {
          throw new Error("no token files in this test");
        },
        discardCredential: () => {},
        integrationPut: async () => ({ ok: false, unavailable: true }),
        integrationClear: async () => ({ ok: false, unavailable: true }),
        integrationConnect: async () => ({ ok: false, unavailable: true }),
        githubToken: async () => ({ ok: false, unavailable: true }),
        integrationGet: async (user, service) =>
          user === USER && service === "coder"
            ? { ok: true, credential }
            : { ok: false, absent: true },
      },
      coderEndpoint: fake.endpoint,
      now: time.now,
      scheduleWakeTimer: (fire, delay) => time.after("wake", delay, fire),
      coderDeadline(ms) {
        const controller = new AbortController();
        time.after(`deadline:${ms}`, ms, () => controller.abort());
        return controller.signal;
      },
    },
    { coderDeploymentUrl: CODER_ORIGIN },
  );
  cleanup.push(edge.close);
  edge.registry.addUser(USER);
  const relayDir = join(dir, "r");
  const clientId = await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: edge.enrollPort,
    caPem: edge.caPem,
    code: edge.registry.createCode(USER, "fixture-owner/old-box"),
  });
  // This listener has no relay observation sink and the test serves no models.
  const relay = await startRelay({
    stateDir: relayDir,
    port: 0,
    socketPath: join(dir, "r.sock"),
    drainMs: 0,
    flushMs: 0,
    log,
  });
  cleanup.push(relay.close);
  const schedule = scheduleStore.create(
    {
      name: "Wake chain",
      prompt: "synthetic due work",
      timing: {
        kind: "once",
        date: "2026-12-01",
        time: "09:00",
        timeZone: "UTC",
      },
      target: { kind: "session", sessionId: TARGET },
      createdBy: { kind: "user" },
    },
    time.now(),
  );
  const disk = () =>
    JSON.parse(
      readFileSync(join(edgeDir, "schedule-wakes.json"), "utf8"),
    ) as Durable;
  const requests = () =>
    fake.seen.map(({ method, path, body }) => ({
      method,
      path,
      ...(body ? { body: JSON.parse(body) as unknown } : {}),
    }));
  const lifecycle = () => requests().filter(({ method }) => method !== "GET");
  const releaseCalls = () =>
    logs.filter((line) =>
      line.startsWith(`client ${clientId} scheduleWake.release:`),
    ).length;

  async function boot(socketPath = relay.socketPath) {
    let last: ScheduleWakeSnapshot | undefined;
    let turns = 0;
    let onTurn = () => {};
    const claimed: { target: string; occurrence: ScheduleOccurrenceRecord }[] =
      [];
    const clock = createScheduleClock({
      now: time.now,
      timers: {
        set: (fire, delay) => time.after("schedule", delay, fire),
        clear: (cancel) => {
          if (typeof cancel === "function") cancel();
        },
      },
      settings: {
        read: () => DEFAULT_SCHEDULE_SETTINGS,
        onChange: noSettingsChange,
      },
      claimed: (target, occurrence) => claimed.push({ target, occurrence }),
    });
    const release = createScheduledRelease({
      store: scheduleStore,
      now: time.now,
      elapsed: time.now,
      after: (delay, fire) => time.after("release", delay, fire),
      readActivity: (now) =>
        readInstanceActivity({ now, runningTurns: () => turns }),
      onWorkChange: (listener) =>
        onStateTopicCommitted(["background", "watches"], listener),
      onTurnChange: (listener) => {
        onTurn = listener;
        return () => {
          onTurn = () => {};
        };
      },
      onSettingsChange: noSettingsChange,
      log,
    });
    const publisher = createScheduleWakePublisher({
      enabled: true,
      clientMode: true,
      dataDir: dir,
      store: scheduleStore,
      onSettingsChange: noSettingsChange,
      log,
      publish(snapshot) {
        last = snapshot;
        release.update(snapshot);
      },
    });
    assert.ok(publisher);
    const link = startGatewayClientLink({
      socketPath,
      relayPort: relay.port,
      log,
      scheduleWake: publisher.link,
    });
    const close = async () => {
      release.stop();
      publisher.stop();
      clock.stop();
      await link.close();
    };
    cleanup.push(close);
    clock.start();
    release.start();
    publisher.start();
    await wait(() => assert.deepEqual(last?.status, { state: "available" }));
    assert.equal(await link.ready, true);
    return {
      close,
      snapshot: () => {
        assert.ok(last);
        return last;
      },
      interact: publisher.noteDeliberateInteraction,
      setTurns(value: number) {
        turns = value;
        onTurn();
      },
      claimed,
    };
  }

  return {
    time,
    disk,
    requests,
    lifecycle,
    buildReads,
    boot,
    row,
    logs,
    binding: () => disk().clients[clientId]!,
    releaseCalls,
    async blackoutSocket() {
      const wire = await interruptibleSocket(
        join(dir, "b.sock"),
        relay.socketPath,
      );
      cleanup.push(wire.close);
      return { ...wire, path: join(dir, "b.sock") };
    },
    assertPublished() {
      assert.equal(scheduleStore.get(schedule.id)?.nextDueAtMs, DUE);
      assert.equal(disk().clients[clientId]?.workspaceId, WS);
      assert.equal(disk().clients[clientId]?.dueAtMs, DUE);
      assert.deepEqual(disk().attempts, {});
      assert.equal(time.next("wake"), FIRE);
      assert.deepEqual(requests(), [lookup]);
    },
    async assertStarted(at: number) {
      await wait(() =>
        assert.equal(
          disk().clients[clientId]?.scheduledStart?.buildId,
          NEW_BUILD,
        ),
      );
      assert.deepEqual(disk().attempts, { [WS]: DUE });
      assert.equal(disk().clients[clientId]?.scheduledStart?.queuedAt, at);
      assert.deepEqual(requests(), [lookup, read, START_POST]);
      assert.deepEqual(buildReads, [{ at: FIRE, buildId: BUILD }]);
    },
    assertUntouchedBuild(attended: boolean) {
      assert.equal(row.latest_build.id, NEW_BUILD);
      assert.equal(row.latest_build.status, "running");
      assert.deepEqual(lifecycle(), [START_POST]);
      assert.equal(
        disk().clients[clientId]?.scheduledStart?.attended,
        attended,
      );
      assert.equal(disk().clients[clientId]?.scheduledStart?.release, "unused");
      assert.equal(releaseCalls(), 0);
    },
  };
}

type Chain = Awaited<ReturnType<typeof chain>>;
type Boot = Awaited<ReturnType<Chain["boot"]>>;

async function wakeAndReconnect(f: Chain) {
  const before = await f.boot();
  f.assertPublished();
  await before.close();
  assert.equal(
    f.binding().dueAtMs,
    DUE,
    "drain did not clear the remembered wake",
  );
  f.time.advance(FIRE - 1);
  assert.deepEqual(f.requests(), [lookup]);
  f.time.advance(FIRE);
  await f.assertStarted(FIRE);
  assert.equal(
    f.time.next(`deadline:${PROBE}`),
    undefined,
    "no connected client at fire",
  );
  f.time.advance(FIRE + 1); // The next TLS connection opens strictly after the start.
  const after = await f.boot();
  assert.notEqual(after.snapshot().bootId, before.snapshot().bootId);
  assert.equal(f.binding().scheduledStart?.bootId, after.snapshot().bootId);
  assert.deepEqual(after.snapshot().connection?.scheduledStart, {
    buildId: NEW_BUILD,
    dueAtMs: DUE,
    attended: false,
  });
  assert.ok(
    f.time.next("release"),
    "the controller is evaluating an owned build",
  );
  return after;
}

async function giveWorkItsChance(f: Chain, boot: Boot) {
  f.time.advance(DUE - 1);
  assert.equal(boot.claimed.length, 0);
  f.assertUntouchedBuild(boot.snapshot().attendedThisBoot);
  f.time.advance(DUE);
  assert.equal(boot.claimed.length, 1);
  const { target, occurrence } = boot.claimed[0]!;
  assert.equal(target, TARGET);
  assert.equal(occurrence.dueAtMs, DUE);
  assert.equal(occurrence.claimedAtMs, DUE);
  // The actual clock consumed this one-shot due. Wait for the new receipt
  // before holding the occurrence open, so a missing receipt cannot mask a stop.
  await wait(() =>
    assert.deepEqual(boot.snapshot().status, { state: "available" }),
  );
  assert.equal(f.binding().dueAtMs, null);
  f.time.advance(DUE + 6 * MINUTE);
  assert.deepEqual(
    scheduleStore.claimedOccurrences().map(({ id }) => id),
    [occurrence.id],
  );
  f.assertUntouchedBuild(boot.snapshot().attendedThisBoot);
  assert.ok(
    scheduleStore.settleOccurrence(
      occurrence.id,
      "delivered",
      {},
      f.time.now(),
    ),
  );
  assert.deepEqual(scheduleStore.claimedOccurrences(), []);
  assert.equal(scheduleStore.earliestDueAtMs(), undefined);
  assert.equal(
    readInstanceActivity({ now: f.time.now(), runningTurns: () => 0 }).busy,
    false,
  );
}

test("AC20(a): a wake from stopped gives the local occurrence its chance, then stops the same build after continuous idle", async () => {
  const f = await chain();
  const waking = await wakeAndReconnect(f);
  await giveWorkItsChance(f, waking);
  // A turn entirely between regular samples breaks the first idle window.
  f.time.advance(f.time.now() + 4 * MINUTE + 1);
  waking.setTurns(1);
  waking.setTurns(0);
  const idleSince = f.time.now();
  f.time.advance(idleSince + IDLE - 1);
  f.assertUntouchedBuild(false);
  f.time.advance(idleSince + IDLE);
  await wait(() =>
    assert.equal(f.binding().scheduledStart?.outcome, "released"),
  );
  f.time.advance(idleSince + 3 * IDLE);
  assert.deepEqual(f.requests(), [
    lookup,
    read,
    START_POST,
    read,
    read,
    read,
    STOP_POST,
  ]);
  assert.deepEqual(f.buildReads.at(-1), {
    at: idleSince + IDLE,
    buildId: NEW_BUILD,
  });
  assert.equal(f.binding().scheduledStart?.release, "claimed");
  assert.equal(f.row.latest_build.id, STOP_BUILD);
  assert.equal(f.releaseCalls(), 1);
  assert.ok(
    !f.logs.join("\n").includes(CODER_TOKEN) &&
      !f.logs.join("\n").includes(CODER_CANARY),
  );
});

test("AC20(b): deliberate interaction cancels an otherwise armed release", async () => {
  const f = await chain();
  const waking = await wakeAndReconnect(f);
  await giveWorkItsChance(f, waking);
  const idleSince = f.time.now();
  f.time.advance(idleSince + IDLE - 1);
  assert.equal(f.time.next("release"), idleSince + IDLE);
  f.assertUntouchedBuild(false);
  waking.interact();
  assert.equal(waking.snapshot().attendedThisBoot, true);
  assert.equal(f.time.next("release"), undefined);
  await wait(() => assert.equal(f.binding().scheduledStart?.attended, true));
  f.time.advance(idleSince + 2 * IDLE);
  f.assertUntouchedBuild(true);
  assert.deepEqual(f.requests(), [lookup, read, START_POST, read, read]);
});

test("AC20(c): a new process after first pin cannot release the otherwise eligible start", async () => {
  const f = await chain();
  const pinned = await wakeAndReconnect(f);
  await giveWorkItsChance(f, pinned);
  const idleSince = f.time.now();
  f.time.advance(idleSince + IDLE - 1);
  assert.equal(f.time.next("release"), idleSince + IDLE);
  f.assertUntouchedBuild(false);
  const firstBoot = pinned.snapshot().bootId;
  await pinned.close();
  const restarted = await f.boot();
  assert.notEqual(restarted.snapshot().bootId, firstBoot);
  assert.equal(restarted.snapshot().attendedThisBoot, false);
  assert.ok(restarted.snapshot().connection);
  assert.equal(restarted.snapshot().connection?.scheduledStart, undefined);
  assert.equal(f.binding().scheduledStart?.bootId, firstBoot);
  assert.equal(f.time.next("release"), undefined);
  f.time.advance(f.time.now() + 2 * IDLE);
  assert.deepEqual(restarted.claimed, []);
  f.assertUntouchedBuild(false);
  assert.deepEqual(f.requests(), [lookup, read, START_POST, read, read, read]);
});

test("AC20(d): a silent old connection is closed at the probe bound, then one start is queued", async () => {
  const f = await chain();
  const wire = await f.blackoutSocket();
  const old = await f.boot(wire.path);
  f.assertPublished();
  wire.blackout();
  f.time.advance(FIRE);
  await wait(() => {
    assert.equal(f.time.next(`deadline:${PROBE}`), FIRE + PROBE);
    assert.equal(wire.probes(), 1);
  });
  assert.ok(
    old.snapshot().connection,
    "the old connection has not closed on its own",
  );
  assert.deepEqual(f.binding().inFlight, { dueAtMs: DUE, attended: false });
  f.time.advance(FIRE + PROBE - 1);
  assert.deepEqual(f.requests(), [lookup, read]);
  assert.equal(f.binding().scheduledStart, undefined);
  f.time.advance(FIRE + PROBE);
  await f.assertStarted(FIRE + PROBE);
  await wait(() => assert.equal(old.snapshot().connection, undefined));
  await old.close();
  f.time.advance(DUE + IDLE);
  f.assertUntouchedBuild(false);
  assert.deepEqual(f.requests(), [lookup, read, START_POST]);
});
