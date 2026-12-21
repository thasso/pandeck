import {
  mkdtemp,
  mkdir,
  readFile,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { deferred } from "../test/deferred.ts";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OTHER,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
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
} from "../test/coderWriteFixture.ts";
import { createCoderApi } from "./coderApi.ts";
import { encodeCoderTokenRecord } from "./coderToken.ts";
import { openScheduleWakes } from "./scheduleWakes.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const LEAD = 300_000;
const DUE = 1_900_000_000_000;
const BOOT = "01".repeat(16);
const OTHER_BOOT = "ab".repeat(16);
const BOX = { id: "client-a", userId: "u1", label: "Fixture-Owner/old-box" };
const OTHER_BOX = { ...BOX, id: "client-b" };
const SECOND_BOX = { ...OTHER_BOX, label: "Fixture-Owner/new-box" };
const SECOND_WS = uuid(41);
const SECOND_PATH = `/api/v2/workspaces/${SECOND_WS}`;
const SECOND_BUILDS = `${SECOND_PATH}/builds`;
const LOOKUP = `/api/v2/users/${CODER_OWNER}/workspace/old-box?include_deleted=false`;

const tokenRecord = (coderUserId = CODER_OWNER) =>
  encodeCoderTokenRecord({
    deploymentUrl: CODER_ORIGIN,
    token: CODER_TOKEN,
    coderUserId,
    username: "fixture-owner",
    addedAt: 1,
  });
const signal = () => new AbortController().signal;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(deadline?: (ms: number) => AbortSignal) {
  await mkdir(DATA_DIR, { recursive: true });
  const stateDir = await mkdtemp(join(DATA_DIR, "schedule-wakes-"));
  const path = join(stateDir, "schedule-wakes.json");
  const fake = await startCoderFake();
  cleanups.push(fake.close);
  const logs: string[] = [];
  const active = new Set([BOX.id, OTHER_BOX.id]);
  const clock = {
    now: DUE - LEAD - 123,
    delay: -1,
    callback: undefined as (() => void) | undefined,
  };
  const row = workspace();
  row.latest_build.status = "stopped";
  row.latest_build.transition = "stop";
  const second = workspace(SECOND_WS);
  second.name = "new-box";
  second.latest_build.status = "stopped";
  second.latest_build.transition = "stop";
  let named = row;
  let readStatus = 200;
  let writeStatus = 201;
  let startBuildId = NEW_BUILD;
  let vault: IntegrationRecord = { ok: true, credential: tokenRecord() };
  let holdVault: (() => Promise<IntegrationRecord>) | undefined;
  let getReads = 0;
  let holdRead: ((reply: () => void) => void) | undefined;
  let holdLookup: ((reply: () => void) => void) | undefined;
  let holdWrite: ((reply: () => void) => void) | undefined;
  let probe: () => Promise<boolean> = () => Promise.resolve(false);
  let connected = false;
  fake.respond((request, res) => {
    const reply = (status: number, body: unknown) =>
      coderReply(status, body)(request, res);
    if (request.path === LOOKUP) {
      const answer = () => reply(200, named);
      if (holdLookup) holdLookup(answer);
      else answer();
    } else if (request.path === PATH && request.method === "GET") {
      const answer = () => reply(readStatus, row);
      if (holdRead) holdRead(answer);
      else answer();
    } else if (request.path === BUILDS && request.method === "POST") {
      const transition = (JSON.parse(request.body) as { transition: string })
        .transition;
      const build = {
        ...queued(transition),
        id: transition === "stop" ? uuid(20) : startBuildId,
      };
      const answer = () => reply(writeStatus, build);
      if (holdWrite) holdWrite(answer);
      else answer();
    } else if (
      request.path ===
        `/api/v2/users/${CODER_OWNER}/workspace/new-box?include_deleted=false` ||
      (request.path === SECOND_PATH && request.method === "GET")
    ) {
      reply(200, second);
    } else if (request.path === SECOND_BUILDS && request.method === "POST") {
      reply(201, { ...queued("start", SECOND_WS), id: uuid(42) });
    } else reply(404, { message: CODER_CANARY });
  });
  function open(deploymentUrl: string | null = CODER_ORIGIN) {
    const coder = createCoderApi({
      deploymentUrl: deploymentUrl ?? undefined,
      endpoint: fake.endpoint,
      deadline,
      log: (line) => logs.push(line),
      vault: {
        async integrationGet() {
          getReads++;
          return holdVault ? await holdVault() : vault;
        },
      },
      users: { coderStatus: () => Promise.resolve({ configured: false }) },
    });
    const wakes = openScheduleWakes({
      stateDir,
      coder,
      now: () => clock.now,
      log: (line) => logs.push(line),
      active: ({ id }) => active.has(id),
      probe: () => probe(),
      connected: () => connected,
      timer(callback, delay) {
        clock.callback = callback;
        clock.delay = delay;
        return () => {
          if (clock.callback === callback) clock.callback = undefined;
        };
      },
    });
    wakes.start();
    cleanups.push(wakes.close);
    return { wakes, coder };
  }
  let { wakes, coder } = open();
  return {
    row,
    fake,
    clock,
    active,
    path,
    logs,
    get wakes() {
      return wakes;
    },
    get coder() {
      return coder;
    },
    get vaultReads() {
      return getReads;
    },
    vault(answer: IntegrationRecord) {
      vault = answer;
    },
    waitVault(block: typeof holdVault) {
      holdVault = block;
    },
    waitRead(block: typeof holdRead) {
      holdRead = block;
    },
    waitLookup(block: typeof holdLookup) {
      holdLookup = block;
    },
    waitWrite(block: typeof holdWrite) {
      holdWrite = block;
    },
    named(next: typeof row) {
      named = next;
    },
    readStatus(status: number) {
      readStatus = status;
    },
    writeStatus(status: number) {
      writeStatus = status;
    },
    startBuildId(id: string) {
      startBuildId = id;
    },
    connected(next: boolean) {
      connected = next;
    },
    probe(next: () => Promise<boolean>) {
      probe = next;
    },
    reopen(deploymentUrl?: string | null) {
      wakes.close();
      ({ wakes, coder } = open(deploymentUrl));
    },
    set(
      dueAtMs: number | null,
      client = BOX,
      bootId = BOOT,
      openedAt = clock.now,
    ) {
      return wakes.set(client, { dueAtMs, bootId }, openedAt, signal());
    },
    release(
      client = BOX,
      bootId = BOOT,
      openedAt = clock.now,
      buildId = NEW_BUILD,
      caller = signal(),
    ) {
      return wakes.release(client, { buildId, bootId }, openedAt, caller);
    },
    fire(at = DUE - LEAD) {
      clock.now = at;
      clock.callback?.();
    },
    done(code: string) {
      return vi.waitFor(() =>
        expect(logs).toContain(`scheduleWake: wake ${code}`),
      );
    },
    posts: () =>
      fake.seen
        .filter((request) => request.method === "POST")
        .map(({ path, body }) => [path, JSON.parse(body) as unknown]),
    state: async () =>
      JSON.parse(await readFile(path, "utf8")) as {
        clients: Record<
          string,
          {
            dueAtMs: number | null;
            scheduledStart?: object;
            inFlight?: object;
            lastWake?: object;
            state: string;
            voidReason?: string;
          }
        >;
        attempts: Record<string, number>;
      },
  };
}

test("two stopped workspaces of one user due together both start exactly once", async () => {
  const f = await fixture();
  expect(await f.set(DUE)).toMatchObject({ stored: true });
  expect(await f.set(DUE, SECOND_BOX)).toMatchObject({ stored: true });
  const fire = f.clock.callback;
  f.fire();
  fire?.();
  await vi.waitFor(() =>
    expect(
      f.logs.filter((line) => line.startsWith("scheduleWake: wake ")),
    ).toHaveLength(2),
  );
  expect(f.posts()).toEqual([
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
    [SECOND_BUILDS, { transition: "start", template_version_id: SOURCE }],
  ]);
  expect((await f.state()).attempts).toEqual({ [WS]: DUE, [SECOND_WS]: DUE });
});

async function readyToReleaseWhileSecondWakes(
  f: Awaited<ReturnType<typeof fixture>>,
) {
  await f.set(DUE);
  f.fire();
  await f.done("queued");
  f.row.latest_build = { ...queued("start"), status: "running" };
  // Pin the first build's boot on a post-start connection.
  f.clock.now++;
  expect((await f.set(null)).scheduledStart?.buildId).toBe(NEW_BUILD);
  await f.set(DUE + LEAD, SECOND_BOX);
  const probing = deferred<void>();
  const finish = deferred<boolean>();
  f.probe(() => {
    probing.resolve();
    return finish.promise;
  });
  f.fire(DUE);
  await probing.promise;
  return finish;
}

test("a release waits for the user's active wake and stops the exact eligible build once", async () => {
  const deadlines = vi.fn((_ms: number) => signal());
  const f = await fixture(deadlines);
  const finish = await readyToReleaseWhileSecondWakes(f);
  const reads = f.vaultReads;
  deadlines.mockClear();
  const release = f.release();
  expect(await f.release()).toEqual({ refused: "used" });
  expect(f.vaultReads).toBe(reads);
  expect(deadlines).not.toHaveBeenCalled();
  expect(f.posts()).toHaveLength(1);
  finish.resolve(false);
  expect(await release).toEqual({ released: true });
  // Wake write, then the release's fresh read and independent write deadlines.
  expect(deadlines.mock.calls).toEqual([[30_000], [15_000], [30_000]]);
  expect(await f.release()).toEqual({ refused: "used" });
  expect(f.posts()).toEqual([
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
    [SECOND_BUILDS, { transition: "start", template_version_id: SOURCE }],
    [BUILDS, { transition: "stop" }],
  ]);
});

test.each(["attended", "replaced"] as const)(
  "a release queued behind a wake still refuses when the start is %s",
  async (reason) => {
    const f = await fixture();
    const finish = await readyToReleaseWhileSecondWakes(f);
    const reads = f.vaultReads;
    const release = f.release();
    if (reason === "attended") {
      expect(f.wakes.attended(BOX)).toEqual({ applied: true });
    } else {
      f.row.latest_build.id = uuid(43);
    }
    finish.resolve(false);
    expect(await release).toEqual({ refused: reason });
    expect(f.vaultReads - reads).toBe(reason === "attended" ? 0 : 1);
    expect(f.posts().map(([path]) => path)).toEqual([BUILDS, SECOND_BUILDS]);
  },
);

test.each(["caller abort", "edge shutdown"] as const)(
  "%s cancels a release before the active wake finishes",
  async (reason) => {
    const f = await fixture();
    const finish = await readyToReleaseWhileSecondWakes(f);
    const caller = new AbortController();
    const reads = f.vaultReads;
    const release = f.release(BOX, BOOT, f.clock.now, NEW_BUILD, caller.signal);
    if (reason === "caller abort") caller.abort();
    else f.wakes.close();
    expect(await release).toEqual({ refused: "failed" });
    if (reason === "caller abort")
      expect(await f.release()).toEqual({ refused: "used" });
    finish.resolve(false);
    await vi.waitFor(() =>
      expect(
        f.logs.filter((line) => line.startsWith("scheduleWake: wake")),
      ).toHaveLength(2),
    );
    expect(f.vaultReads).toBe(reads);
    expect(f.posts()).toHaveLength(reason === "caller abort" ? 2 : 1);
  },
);

test.each(["clear and republish", "revoke"] as const)(
  "a queued wake does not read or start after %s",
  async (change) => {
    const f = await fixture();
    await f.set(DUE);
    await f.set(DUE, SECOND_BOX);
    const probing = deferred<void>();
    const finish = deferred<boolean>();
    f.probe(() => {
      probing.resolve();
      return finish.promise;
    });
    f.fire();
    await probing.promise;
    expect((await f.state()).attempts[SECOND_WS]).toBe(DUE);
    expect(f.vaultReads).toBe(3); // Two binds and only the admitted wake.
    if (change === "revoke") f.wakes.revoke(SECOND_BOX.id);
    else {
      expect(await f.set(null, SECOND_BOX)).toMatchObject({ stored: true });
      expect(await f.set(DUE, SECOND_BOX)).toMatchObject({ stored: true });
    }
    const reads = f.vaultReads;
    finish.resolve(false);
    await vi.waitFor(() =>
      expect(f.logs).toContain(
        change === "revoke"
          ? "scheduleWake: wake_discarded"
          : "scheduleWake: wake cancelled",
      ),
    );
    expect(f.vaultReads).toBe(reads);
    expect(f.posts().map(([path]) => path)).toEqual([BUILDS]);
    expect((await f.state()).attempts[SECOND_WS]).toBe(DUE);
    expect(f.clock.callback).toBeUndefined();
  },
);

test("a failed scheduled write frees the same user's next writer without retry", async () => {
  const f = await fixture();
  await f.set(DUE);
  await f.set(DUE, SECOND_BOX);
  f.writeStatus(503);
  f.fire();
  await vi.waitFor(() => expect(f.posts()).toHaveLength(2));
  await f.done("queued");
  const { clients } = await f.state();
  expect(clients[BOX.id]?.lastWake).toMatchObject({ outcome: "uncertain" });
  expect(clients[SECOND_BOX.id]?.lastWake).toMatchObject({
    outcome: "started",
  });
  expect(f.posts().map(([path]) => path)).toEqual([BUILDS, SECOND_BUILDS]);
  expect(f.clock.callback).toBeUndefined();
});

test("an admitted wake excludes manual writers but does not block another gateway user", async () => {
  const f = await fixture();
  await f.set(DUE);
  await f.set(DUE, { ...SECOND_BOX, userId: "u2" });
  const reading = deferred<() => void>();
  f.waitRead(reading.resolve);
  f.fire();
  const respond = await reading.promise;
  await f.done("queued");
  expect(f.posts().map(([path]) => path)).toEqual([SECOND_BUILDS]);
  expect(
    await f.coder.call(BOX.userId, { op: "start", workspaceId: WS }),
  ).toEqual({
    ok: false,
    code: "coder_busy",
    effects: "none",
  });
  respond();
  await vi.waitFor(() =>
    expect(
      f.logs.filter((line) => line === "scheduleWake: wake queued"),
    ).toHaveLength(2),
  );
  expect(f.posts().map(([path]) => path)).toEqual([SECOND_BUILDS, BUILDS]);
});

test("a wake refuses immediately if a manual writer already holds the user's lock", async () => {
  const f = await fixture();
  await f.set(DUE, SECOND_BOX);
  const reading = deferred<() => void>();
  f.waitRead(reading.resolve);
  const manual = f.coder.call(BOX.userId, { op: "start", workspaceId: WS });
  const respond = await reading.promise;
  f.fire();
  await f.done("coder_busy");
  expect(f.posts()).toEqual([]);
  respond();
  expect(await manual).toMatchObject({ ok: true, outcome: "queued" });
  await f.set(DUE, SECOND_BOX);
  expect(f.clock.callback).toBeUndefined();
  expect(f.posts().map(([path]) => path)).toEqual([BUILDS]);
});

test("durable lead, boot pin, exact single-use release, and next due after stop", async () => {
  const f = await fixture();
  expect(await f.set(DUE)).toEqual({ support: "available", stored: true });
  expect(f.fake.seen.map(({ path }) => path)).toEqual([LOOKUP]);
  expect((await stat(f.path)).mode & 0o777).toBe(0o600);
  expect((await f.state()).clients[BOX.id]).toMatchObject({
    workspaceId: WS,
    deploymentOrigin: CODER_ORIGIN,
    coderUserId: CODER_OWNER,
  });
  const preStart = f.clock.now;
  f.reopen();
  expect(f.clock.delay).toBe(123);
  f.fire(DUE - LEAD - 1);
  expect(f.clock.delay).toBe(1);
  expect(f.posts()).toEqual([]);
  const staleTimer = f.clock.callback;
  f.fire();
  staleTimer?.();
  await f.done("queued");
  expect(f.posts()).toEqual([
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
  ]);
  f.row.latest_build = { ...queued("start"), status: "running" };
  f.clock.now++;
  expect(
    (await f.set(null, BOX, BOOT, preStart)).scheduledStart,
  ).toBeUndefined();
  expect(await f.release(BOX, BOOT, preStart)).toEqual({
    refused: "not_releasable",
  });
  expect((await f.set(null)).scheduledStart).toEqual({
    buildId: NEW_BUILD,
    dueAtMs: DUE,
    attended: false,
  });
  expect((await f.set(null, BOX, OTHER_BOOT)).scheduledStart).toBeUndefined();
  expect(await f.release(BOX, OTHER_BOOT)).toEqual({
    refused: "not_releasable",
  });
  expect(await f.release(OTHER_BOX)).toEqual({ refused: "not_owner" });
  expect(await f.release(BOX, BOOT, f.clock.now, BUILD)).toEqual({
    refused: "not_owner",
  });
  expect(await f.release()).toEqual({ released: true });
  f.reopen();
  expect(await f.release()).toEqual({ refused: "used" });
  expect(f.posts()).toEqual([
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
    [BUILDS, { transition: "stop" }],
  ]);
  expect(await f.set(DUE)).toMatchObject({ stored: true });
  expect(f.clock.callback).toBeUndefined();
  f.row.latest_build = {
    ...workspace().latest_build,
    status: "stopped",
    transition: "stop",
  };
  await f.set(DUE + 600_000);
  f.fire(DUE + 600_000 - LEAD);
  await vi.waitFor(() => expect(f.posts()).toHaveLength(3));
  await vi.waitFor(() =>
    expect(
      f.logs.filter((line) => line === "scheduleWake: wake queued"),
    ).toHaveLength(2),
  );
  const serialized = (await readFile(f.path, "utf8")) + JSON.stringify(f.logs);
  expect(serialized).not.toContain(CODER_TOKEN);
  expect(serialized).not.toContain(CODER_CANARY);
});

test.each([
  ["start", "pending", false, false, "running", "running", "pending"],
  ["start", "starting", false, false, "running", "running", "starting"],
  ["start", "running", false, false, "running", "running", "running"],
  ["stop", "stopping", false, false, "failed", "coder_not_stopped", "stopping"],
  [
    "start",
    "canceling",
    false,
    false,
    "failed",
    "coder_not_stopped",
    "canceling",
  ],
  [
    "delete",
    "deleting",
    false,
    false,
    "failed",
    "coder_not_stopped",
    "deleting",
  ],
  ["stop", "failed", false, false, "failed", "coder_not_stopped", "failed"],
  ["stop", "canceled", false, false, "failed", "coder_not_stopped", "canceled"],
  ["stop", "stopped", true, false, "failed", "coder_not_stopped", "dormant"],
  [
    "start",
    "failed",
    false,
    false,
    "failed",
    "coder_start_needs_stop",
    "failed",
  ],
  [
    "start",
    "canceled",
    false,
    false,
    "failed",
    "coder_start_needs_stop",
    "canceled",
  ],
  [
    "stop",
    "stopped",
    false,
    true,
    "failed",
    "coder_start_would_update",
    "stopped",
  ],
] as const)(
  "classifies %s/%s (dormant %s, update %s) without writing",
  async (
    transition,
    status,
    dormant,
    forced,
    outcome,
    code,
    workspaceStatus,
  ) => {
    const f = await fixture();
    f.row.latest_build.transition = transition;
    f.row.latest_build.status = status;
    f.row.dormant_at = dormant ? f.row.latest_build.created_at : null;
    f.row.outdated = forced;
    f.row.template_require_active_version = forced;
    await f.set(DUE);
    f.fire();
    await f.done(code);
    expect((await f.state()).clients[BOX.id]!.lastWake).toEqual({
      dueAtMs: DUE,
      outcome,
      workspaceStatus,
      ...(outcome === "failed" ? { code } : {}),
    });
    expect(f.posts()).toEqual([]);
  },
);

test("loads the in-flight marker as uncertain, and never starts it again after revoke and replacement", async () => {
  const f = await fixture();
  const read = deferred<void>();
  f.waitRead(() => read.resolve());
  await f.set(DUE);
  f.fire();
  await read.promise;
  expect((await f.state()).clients[BOX.id]!.inFlight).toEqual({
    dueAtMs: DUE,
    attended: false,
  });
  f.reopen();
  expect((await f.state()).clients[BOX.id]!.lastWake).toEqual({
    outcome: "uncertain",
    dueAtMs: DUE,
  });
  f.waitRead(undefined);
  await f.set(null);
  await f.set(DUE);
  expect(f.clock.callback).toBeUndefined();
  expect(await f.set(DUE, OTHER_BOX)).toEqual({
    support: "unavailable",
    reason: "conflict",
    stored: false,
  });
  f.wakes.revoke(BOX.id);
  await f.set(DUE, OTHER_BOX);
  expect(f.clock.callback).toBeUndefined();
  expect((await f.state()).attempts).toEqual({ [WS]: DUE });
  expect(f.posts()).toEqual([]);
});

test("does not own or replay a start whose HTTP write result is uncertain", async () => {
  const f = await fixture();
  f.writeStatus(503);
  await f.set(DUE);
  f.fire();
  await f.done("coder_unavailable");
  f.reopen();
  const answer = await f.set(DUE);
  expect(answer.lastWake).toEqual({
    dueAtMs: DUE,
    outcome: "uncertain",
    code: "coder_unavailable",
  });
  expect(answer.scheduledStart).toBeUndefined();
  expect(f.posts()).toHaveLength(1);
  expect(f.clock.callback).toBeUndefined();
});

test("a reused start receipt cannot create scheduled ownership", async () => {
  const f = await fixture();
  f.startBuildId(BUILD);
  await f.set(DUE);
  f.fire();
  await f.done("coder_unexpected");
  expect(f.posts()).toHaveLength(1);
  expect((await f.state()).clients[BOX.id]).toMatchObject({
    lastWake: { outcome: "uncertain", dueAtMs: DUE, code: "coder_unexpected" },
  });
  expect(await f.release()).toEqual({ refused: "not_owner" });
});

test("revoking a client during a submitted start discards the receipt without moving ownership", async () => {
  const f = await fixture();
  const posted = deferred<() => void>();
  f.waitWrite(posted.resolve);
  await f.set(DUE);
  f.fire();
  const send = await posted.promise;
  f.active.delete(BOX.id);
  f.wakes.revoke(BOX.id);
  await f.set(null, OTHER_BOX);
  send();
  await vi.waitFor(() =>
    expect(f.logs).toContain("scheduleWake: wake_discarded"),
  );
  const state = await f.state();
  expect(state.clients[BOX.id]).toBeUndefined();
  expect(state.clients[OTHER_BOX.id]!.scheduledStart).toBeUndefined();
  expect(state.attempts).toEqual({ [WS]: DUE });
  expect(await f.release(OTHER_BOX)).toEqual({ refused: "not_owner" });
  expect(f.posts()).toHaveLength(1);
});

test("the first eligible boot pins on arrival, not after its confirm finishes", async () => {
  const f = await fixture();
  await f.set(DUE);
  f.fire();
  await f.done("queued");
  f.clock.now++;
  const read = deferred<() => void>();
  f.waitRead(read.resolve);
  const first = f.set(null);
  const send = await read.promise;
  f.waitRead(undefined);
  expect((await f.set(null, BOX, OTHER_BOOT)).scheduledStart).toBeUndefined();
  send();
  expect((await first).scheduledStart?.buildId).toBe(NEW_BUILD);
});

test("a clear during the probe spends the attempt without dispatching even if the due returns", async () => {
  const f = await fixture();
  const probing = deferred<void>();
  const answer = deferred<boolean>();
  f.probe(() => {
    probing.resolve();
    return answer.promise;
  });
  await f.set(DUE);
  f.fire();
  await probing.promise;
  await f.set(null);
  await f.set(DUE);
  answer.resolve(false);
  await f.done("cancelled");
  expect(f.posts()).toEqual([]);
  expect(f.clock.callback).toBeUndefined();
});

test("the final connection scan catches a new connection not in the probe snapshot", async () => {
  const f = await fixture();
  const probing = deferred<void>();
  const answer = deferred<boolean>();
  f.probe(() => {
    probing.resolve();
    return answer.promise;
  });
  await f.set(DUE);
  f.fire();
  await probing.promise;
  f.connected(true);
  answer.resolve(false);
  await f.done("client_online");
  expect(f.posts()).toEqual([]);
  expect((await f.state()).clients[BOX.id]!.lastWake).toMatchObject({
    outcome: "failed",
    code: "client_online",
  });
});

test("bound sets persist and re-arm before any vault read, including when locked, unavailable or unconfigured", async () => {
  const f = await fixture();
  await f.set(DUE);
  const reading = deferred<void>();
  const reply = deferred<IntegrationRecord>();
  f.waitVault(() => {
    reading.resolve();
    return reply.promise;
  });
  const clears = f.set(null);
  await reading.promise;
  expect((await f.state()).clients[BOX.id]!.dueAtMs).toBeNull();
  f.fire();
  expect(f.fake.seen.map(({ path }) => path)).toEqual([LOOKUP]);
  reply.resolve({ ok: false, locked: true });
  expect(await clears).toEqual({
    stored: true,
    support: "unavailable",
    reason: "vault_unavailable",
  });
  f.waitVault(undefined);
  f.vault({ ok: false, unavailable: true });
  expect(await f.set(DUE + 99)).toEqual({
    stored: true,
    support: "unavailable",
    reason: "vault_unavailable",
  });
  expect(f.clock.delay).toBe(99);
  f.reopen(null);
  const before = f.vaultReads;
  expect(await f.set(DUE + 100)).toEqual({
    stored: true,
    support: "unavailable",
    reason: "not_configured",
  });
  expect(f.clock.delay).toBe(100);
  expect(f.vaultReads).toBe(before);
});

test("latest set wins both during first resolution and during slow confirms", async () => {
  const f = await fixture();
  const lookup = deferred<() => void>();
  f.waitLookup(lookup.resolve);
  const first = f.set(DUE);
  const allow = await lookup.promise;
  const second = f.set(DUE + 100);
  allow();
  expect(await first).toMatchObject({ stored: false });
  expect(await second).toMatchObject({ stored: true });
  expect(f.fake.seen.map(({ path }) => path)).toEqual([LOOKUP]);
  const old = deferred<() => void>();
  f.waitRead(old.resolve);
  const stale = f.set(DUE + 200);
  const sendStale = await old.promise;
  f.waitRead(undefined);
  await f.set(null);
  f.readStatus(404);
  sendStale();
  await stale;
  expect((await f.state()).clients[BOX.id]).toMatchObject({
    state: "bound",
    dueAtMs: null,
  });
  expect(f.clock.callback).toBeUndefined();
});

test("enrollment owner and owner-scoped response are checked; a reused name never moves the pinned client", async () => {
  const f = await fixture();
  expect(await f.set(DUE, { ...BOX, label: "other/old-box" })).toMatchObject({
    reason: "not_bound",
    stored: false,
  });
  expect(f.fake.seen).toEqual([]);
  f.named(workspace(WS, CODER_OTHER));
  expect(await f.set(DUE)).toMatchObject({
    reason: "not_bound",
    stored: false,
  });
  f.named(f.row);
  await f.set(DUE);
  const replacement = uuid(21);
  f.named(workspace(replacement));
  f.readStatus(410);
  expect(await f.set(DUE)).toMatchObject({
    reason: "rebind_needed",
    stored: false,
  });
  expect(await f.release()).toEqual({ refused: "not_owner" });
  expect(await f.set(DUE)).toMatchObject({
    reason: "rebind_needed",
    stored: false,
  });
  expect(await f.set(null, OTHER_BOX)).toEqual({
    support: "available",
    stored: true,
  });
  const { clients } = await f.state();
  expect(clients[BOX.id]).toMatchObject({
    workspaceId: WS,
    voidReason: "workspace_gone",
    dueAtMs: null,
  });
  expect(clients[OTHER_BOX.id]).toMatchObject({
    workspaceId: replacement,
    dueAtMs: null,
  });
  expect(clients[OTHER_BOX.id]!.scheduledStart).toBeUndefined();
  expect(f.posts()).toEqual([]);
  expect(f.fake.seen.map(({ path }) => path)).toEqual([
    LOOKUP,
    LOOKUP,
    PATH,
    LOOKUP,
  ]);
});

test.each(["confirm", "wake", "release"] as const)(
  "%s voids either origin or owner drift before a workspace request",
  async (operation) => {
    for (const drift of ["origin", "owner"]) {
      const f = await fixture();
      await f.set(DUE);
      if (operation === "release") {
        f.fire();
        await f.done("queued");
        f.row.latest_build = { ...queued("start"), status: "running" };
        f.clock.now++;
        await f.set(null);
      }
      if (drift === "origin") f.reopen("https://different.example.test");
      else f.vault({ ok: true, credential: tokenRecord(CODER_OTHER) });
      const reads = f.vaultReads;
      f.fake.seen.length = 0;
      if (operation === "confirm")
        expect(await f.set(DUE)).toMatchObject({
          reason: "rebind_needed",
          stored: false,
        });
      if (operation === "wake") {
        f.fire();
        await f.done("binding_changed");
      }
      if (operation === "release")
        expect(await f.release()).toEqual({ refused: "failed" });
      expect(f.vaultReads - reads).toBe(drift === "origin" ? 0 : 1);
      expect(f.fake.seen).toEqual([]);
      expect((await f.state()).clients[BOX.id]).toMatchObject({
        state: "void",
        voidReason: "binding_changed",
        dueAtMs: null,
      });
    }
  },
);

test.each([
  "attended",
  "replaced",
  "not_running",
  "claimed",
  "uncertain",
] as const)(
  "release %s never retries or sends a stop of the wrong build",
  async (scenario) => {
    const f = await fixture();
    await f.set(DUE);
    f.fire();
    await f.done("queued");
    f.row.latest_build = { ...queued("start"), status: "running" };
    f.clock.now++;
    await f.set(null);
    if (scenario === "replaced") f.row.latest_build.id = BUILD;
    if (scenario === "not_running") f.row.latest_build.status = "starting";
    const read = deferred<() => void>();
    if (scenario === "attended" || scenario === "claimed")
      f.waitRead(read.resolve);
    if (scenario === "uncertain") f.writeStatus(503);
    const release = f.release();
    if (scenario === "attended" || scenario === "claimed") {
      const send = await read.promise;
      expect((await f.state()).clients[BOX.id]!.scheduledStart).toMatchObject({
        release: "claimed",
      });
      if (scenario === "attended") {
        expect(f.wakes.attended(BOX)).toEqual({ applied: true });
        send();
      } else f.reopen();
    }
    if (scenario !== "claimed")
      expect(await release).toEqual({ refused: scenario });
    else await release;
    f.reopen();
    expect(await f.release()).toEqual({
      refused: scenario === "attended" ? "attended" : "used",
    });
    expect(f.posts()).toHaveLength(scenario === "uncertain" ? 2 : 1);
  },
);

test("attendance during a dispatched start sticks to the resulting build, but manual-run attendance does not", async () => {
  const f = await fixture();
  await f.set(DUE);
  expect(f.wakes.attended(BOX)).toEqual({ applied: false });
  const written = deferred<() => void>();
  f.waitWrite(written.resolve);
  f.fire();
  const send = await written.promise;
  expect(f.wakes.attended(BOX)).toEqual({ applied: true });
  send();
  await f.done("queued");
  f.reopen();
  f.clock.now++;
  expect((await f.set(null)).scheduledStart?.attended).toBe(true);
  expect(await f.release()).toEqual({ refused: "attended" });
  expect(f.posts()).toHaveLength(1);
});

test("an unreadable wake file and a marker write failure both fail closed", async () => {
  const f = await fixture();
  await f.set(DUE);
  await mkdir(`${f.path}.tmp`);
  f.fire();
  expect(f.fake.seen.map(({ path }) => path)).toEqual([LOOKUP]);
  expect(f.logs).toContain("scheduleWake: state_write");
  expect(f.clock.callback).toBeUndefined();
  await rmdir(`${f.path}.tmp`);
  const attempted = {
    stored: false,
    support: "unavailable",
    reason: "state_write",
    lastWake: { dueAtMs: DUE, outcome: "failed", code: "state_write" },
  };
  expect(await f.set(null)).toEqual(attempted);
  expect(await f.set(DUE, { ...BOX, userId: "u2" })).toEqual({
    stored: false,
    support: "unavailable",
    reason: "state_write",
  });
  expect(f.clock.callback).toBeUndefined();
  expect(f.vaultReads).toBe(1);
  f.wakes.close();
  await expect(f.set(DUE)).rejects.toThrow(
    "Schedule wake state is unavailable",
  );
  await writeFile(f.path, "synthetic-invalid-state");
  f.reopen();
  await expect(f.set(DUE)).rejects.toThrow(
    "Schedule wake state is unavailable",
  );
  expect(await readFile(f.path, "utf8")).toBe("synthetic-invalid-state");
  expect(f.posts()).toEqual([]);
});

test.each(["set", "attendance", "release"])(
  "Schedule wake persistence fence hides prior success after a failed %s write",
  async (source) => {
    const f = await fixture();
    await f.set(DUE);
    f.fire();
    await f.done("queued");
    f.clock.now++;
    expect(await f.set(null)).toMatchObject({
      scheduledStart: { buildId: NEW_BUILD, attended: false },
      lastWake: { outcome: "started" },
    });
    const persisted = await readFile(f.path, "utf8");
    const seen = f.fake.seen.length;
    const vaultReads = f.vaultReads;
    await mkdir(`${f.path}.tmp`);
    if (source === "set")
      await expect(f.set(DUE + LEAD)).rejects.toThrow("could not be saved");
    else if (source === "attendance")
      expect(() => f.wakes.attended(BOX)).toThrow("could not be saved");
    else expect(await f.release()).toEqual({ refused: "failed" });
    await rmdir(`${f.path}.tmp`);
    expect(await f.set(DUE)).toEqual({
      stored: false,
      support: "unavailable",
      reason: "state_write",
    });
    expect(f.clock.callback).toBeUndefined();
    expect(() => f.wakes.attended(BOX)).toThrow("state is unavailable");
    expect(await f.release()).toEqual({ refused: "failed" });
    expect(f.fake.seen).toHaveLength(seen);
    expect(f.vaultReads).toBe(vaultReads);
    expect(await readFile(f.path, "utf8")).toBe(persisted);
  },
);

test("internal methods are not Coder public operations", async () => {
  const f = await fixture();
  for (const op of [
    "resolveWorkspace",
    "confirm",
    "wakeStart",
    "scheduledStop",
  ]) {
    expect(await f.coder.call(BOX.userId, { op, workspaceId: WS })).toEqual({
      ok: false,
      code: "invalid_params",
    });
  }
  expect(f.vaultReads).toBe(0);
  expect(f.fake.seen).toEqual([]);
});
