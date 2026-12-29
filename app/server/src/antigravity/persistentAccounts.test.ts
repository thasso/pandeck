import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ServerMessage } from "@assistant/shared";
import { afterEach, expect, test, vi } from "vitest";
import {
  holdAutomaticTurns,
  resumeAutomaticTurns,
} from "../automaticTurnHold.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionListRevisions } from "../db/sessionListChanges.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { assertSessionDrive } from "../harnesses/sessionDrive.ts";
import { SessionLogStore } from "../session/log/store.ts";
import { SessionRuntime } from "../session/runtime/runtime.ts";
import { spawnBrokerPidForTests } from "../spawnBroker.ts";
import { deferred } from "../test/deferred.ts";
import { parseServerFrame } from "../test/serverFrames.ts";
import { ENGINE_METHODS } from "../workerProtocol/engineMethods.ts";
import {
  answerNextInProcessWorkerCallForTests,
  ensureInProcessWorker,
  inProcessWorkerEnginesForTests,
  inProcessWorkerEpochForTests,
  inProcessWorkerQuiescentForTests,
  inProcessWorkerServedForTests,
} from "../workers/inProcessWorker.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import { createBrokerAntigravityHost } from "./brokerHost.ts";
import {
  initializePersistentAntigravityAccounts as initialize,
  openPersistentAntigravityAccounts as acquire,
} from "./persistentAccounts.ts";
import { workerFixture } from "./workerFixture.ts";

// Fail only the intended filesystem transition. The assertions read the real
// bytes, marker and independent synthetic command traces after removing faults.
const io = vi.hoisted(() => ({
  rename: undefined as ((to: string) => void) | undefined,
  sync: undefined as ((fd: number) => void) | undefined,
  afterStatusQuiet: undefined as (() => void) | undefined,
  afterNativeQuiet: undefined as (() => boolean) | undefined,
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync(from: string, to: string) {
      io.rename?.(to);
      fs.renameSync(from, to);
    },
    fsyncSync(fd: number) {
      io.sync?.(fd);
      fs.fsyncSync(fd);
    },
  };
});

// Abort after a real completed status capture and the real host's positive
// quiet receipt, but before accounts.ts resumes from its own quiet check.
vi.mock("./brokerHost.ts", async (load) => {
  const actual = await load<typeof import("./brokerHost.ts")>();
  return {
    async createBrokerAntigravityHost(
      paths: Parameters<typeof createBrokerAntigravityHost>[0],
    ) {
      const host = await actual.createBrokerAntigravityHost(paths);
      return {
        adoptSlot(id: string) {
          const slot = host.adoptSlot(id);
          let completedStatus = false;
          let launched = false;
          return {
            ...slot,
            launch(command: Parameters<typeof slot.launch>[0]) {
              launched = true;
              return slot.launch(command);
            },
            async exec(command: Parameters<typeof slot.exec>[0]) {
              completedStatus = false;
              const result = await slot.exec(command);
              completedStatus = command.args.join(" ") === status;
              return result;
            },
            async confirmQuiet(
              limits: Parameters<typeof slot.confirmQuiet>[0],
            ) {
              const quiet = await slot.confirmQuiet(limits);
              if (completedStatus && quiet) {
                completedStatus = false;
                io.afterStatusQuiet?.();
              }
              if (launched && quiet) {
                launched = false;
                return io.afterNativeQuiet?.() ?? quiet;
              }
              return quiet;
            },
          };
        },
      };
    },
  };
});

const select = { model: "exact-model", effort: "exact-effort" };
const id = "logical-account";
const original = "original";
const email = "synthetic-private-email@example.test";
const status = "login --status";
const blocked = "requires offline reconciliation";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  io.rename = io.sync = io.afterStatusQuiet = io.afterNativeQuiet = undefined;
  const failures = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  closeDb();
  vi.unstubAllEnvs();
  if (failures.length)
    throw new AggregateError(failures, "Synthetic account cleanup failed.");
});

type TraceRow = {
  argv?: string[];
  home?: string;
  cwd?: string;
  env?: string[];
  parent?: number;
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
};

function groupPresent(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function fixture(bootstrap = true) {
  vi.stubEnv("ASSISTANT_SPAWN_BROKER", "1");
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "agy-recovery-"));
  const releases: (() => void)[] = [];
  const traceReaders: (() => TraceRow[])[] = [];
  const pending: Promise<unknown>[] = [];
  cleanups.push(async () => {
    try {
      releases.forEach((release) => release());
      await Promise.allSettled(pending);
    } finally {
      try {
        // Only groups launched by the broker for this synthetic CLI are in these traces.
        for (const trace of traceReaders)
          for (const { pid } of trace())
            if (pid && pid > 1 && groupPresent(pid))
              process.kill(-pid, "SIGKILL");
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  });
  const profileRoot = join(root, "profiles");
  const cli = join(root, "synthetic-peer.cjs");
  fs.mkdirSync(profileRoot, { mode: 0o700 });
  fs.writeFileSync(
    cli,
    `#!${fs.realpathSync(process.execPath)}\n${workerFixture}`,
    { mode: 0o700 },
  );
  const paths = { cli, profileRoot };
  if (bootstrap) initialize(paths);
  const provision = (slot = original, identity = email) => {
    const parent = join(profileRoot, slot);
    const home = join(parent, "home");
    const workspace = join(parent, "work");
    for (const dir of [parent, home, workspace])
      fs.mkdirSync(dir, { mode: 0o700 });
    const configure = (options = {}) =>
      fs.writeFileSync(
        join(home, "fixture.json"),
        JSON.stringify({ email: identity, group: slot, workspace, ...options }),
      );
    const release = (operation: string) =>
      fs.writeFileSync(join(home, `release-${operation}`), "");
    for (const operation of ["status", "logout", "initialize", "close"])
      releases.push(() => release(operation));
    configure();
    const trace = (): TraceRow[] => {
      const path = join(home, "trace");
      if (!fs.existsSync(path)) return [];
      return fs
        .readFileSync(path, "utf8")
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line) as TraceRow);
    };
    traceReaders.push(trace);
    function seen(predicate: (row: TraceRow) => boolean, after = 0) {
      return new Promise<TraceRow>((resolve, reject) => {
        const inspect = () => {
          const found = trace().slice(after).find(predicate);
          if (found) {
            watcher.close();
            clearTimeout(timer);
            resolve(found);
          }
        };
        const watcher = fs.watch(home, inspect);
        const timer = setTimeout(() => {
          watcher.close();
          reject(new Error("Synthetic process did not reach its barrier."));
        }, 5000);
        inspect();
      });
    }
    return {
      home,
      workspace,
      configure,
      release,
      trace,
      seen,
      observations: () =>
        trace().flatMap(({ argv }) => (argv ? [argv.join(" ")] : [])),
      methods: () => trace().flatMap(({ method }) => (method ? [method] : [])),
      signOut: () => fs.writeFileSync(join(home, "signed-out"), ""),
      restoreLogin() {
        fs.rmSync(join(home, "signed-out"), { force: true });
        configure();
      },
    };
  };
  const file = join(profileRoot, ".accounts.json");
  return {
    root,
    paths,
    provision,
    file,
    marker: join(profileRoot, ".owner"),
    read: () => fs.readFileSync(file, "utf8"),
    track<T>(promise: Promise<T>) {
      pending.push(promise);
      void promise.catch(() => undefined);
      return promise;
    },
    worker() {
      const connection = ensureInProcessWorker();
      const quiet = inProcessWorkerQuiescentForTests();
      cleanups.push(async () => {
        releases.forEach((release) => release());
        connection.end("synthetic recovery fixture complete");
        await quiet;
      });
      return connection;
    },
  };
}

async function enrolled<T = undefined>(
  setup?: (f: ReturnType<typeof fixture>) => T,
) {
  const f = fixture();
  const a = f.provision();
  const extra = setup?.(f);
  const owner = acquire(f.paths);
  await owner.enroll(id, original);
  return { f, a, owner, extra: extra as T };
}

function failBeforeRename(file: string) {
  io.rename = (to) => {
    if (to === file) throw new Error("synthetic-private-diagnostic");
  };
}

function abortAfterStatusQuiet(count = 1, afterAbort?: () => void) {
  const controller = new AbortController();
  io.afterStatusQuiet = () => {
    if (--count !== 0) return;
    io.afterStatusQuiet = undefined;
    controller.abort();
    afterAbort?.();
  };
  return controller.signal;
}

function runOwnerProcess(root: string) {
  const registry = new URL("./accountRegistry.ts", import.meta.url).href;
  const source = `
    import { realpathSync } from 'node:fs';
    import { openAccountRegistry } from ${JSON.stringify(registry)};
    let owner;
    try { owner = openAccountRegistry(realpathSync.native(process.argv[1]), false); }
    catch (error) { console.log(error.message); process.exit(2); }
    setTimeout(() => { owner.release(); process.exit(3); }, 8000);
    console.log("acquired");
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", source, root],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const output = createInterface({ input: child.stdout });
  const exited = once(child, "close");
  const first = once(output, "line", { signal: AbortSignal.timeout(5000) });
  void first.catch(() => undefined);
  cleanups.push(async () => {
    child.kill("SIGKILL");
    output.close();
    await exited;
  });
  return { child, first, exited };
}

test("recovers the original slot lazily with a new Worker generation and no replay", async () => {
  const { f, a, owner } = await enrolled();
  const c = f.worker();
  const view = await owner.resolve(id, original);
  expect(await view.readQuota()).toMatchObject({
    kind: "available",
    profileKey: view.profileKey,
    groups: [{ name: original, buckets: [{ usedPercent: 25 }] }],
  });
  const first = await view.open(select);
  expect(inProcessWorkerEnginesForTests()).toBe(1);
  expect(await first.adapter.prompt("first explicit turn")).toEqual({
    stopReason: "end",
  });
  await first.adapter.dispose();
  expect(inProcessWorkerEnginesForTests()).toBe(0);
  owner.close();
  expect(fs.existsSync(f.marker)).toBe(false);

  const bytes = f.read();
  expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(bytes)).toEqual({
    version: 1,
    salt: expect.stringMatching(/^[a-f0-9]{64}$/),
    accounts: [
      {
        accountId: id,
        tag: expect.stringMatching(/^[a-f0-9]{64}$/),
        slotId: original,
        retiredSlots: [],
        enabled: true,
      },
    ],
  });
  for (const sentinel of [
    email,
    a.home,
    a.workspace,
    f.paths.cli,
    view.profileKey,
    first.resume.sessionId,
    "first explicit turn",
    "Google OAuth",
    "connected",
  ])
    expect(bytes).not.toContain(sentinel);
  const before = a.trace();
  const fresh = acquire(f.paths);
  const marker = fs.lstatSync(f.marker);
  expect(marker.mode & 0o777).toBe(0o600);
  const configured = fresh.configured();
  expect(configured).toEqual([
    { accountId: id, slotId: original, enabled: true },
  ]);
  expect(Object.isFrozen(configured)).toBe(true);
  expect(Object.isFrozen(configured[0])).toBe(true);
  owner.close();
  expect(fs.lstatSync(f.marker).ino).toBe(marker.ino);
  await expect(view.status()).rejects.toThrow("closing or closed");
  await expect(fresh.resolve(id, "incorrect-slot")).rejects.toThrow(
    "unavailable",
  );
  expect(a.trace()).toEqual(before);
  const recovered = await fresh.resolve(id, original);
  expect(a.observations().at(-1)).toBe(status);
  expect(recovered.profileKey).not.toBe(view.profileKey);
  const verified = a.trace();
  await expect(
    recovered.open({ ...select, resume: first.resume }),
  ).rejects.toThrow("Invalid Antigravity engine open.");
  expect(a.trace()).toEqual(verified);
  expect(await recovered.readQuota()).toMatchObject({
    kind: "available",
    profileKey: recovered.profileKey,
    groups: [{ name: original }],
  });
  const second = await recovered.open(select);
  const deltas: string[] = [];
  const unsub = second.adapter.subscribe((event) => {
    if (event.type === "messageDelta") deltas.push(event.delta.text);
  });
  expect(await second.adapter.prompt("second explicit turn")).toEqual({
    stopReason: "end",
  });
  expect(deltas).toEqual(["🪶 ", "β!"]);
  unsub();
  expect(ensureInProcessWorker()).toBe(c);
  await second.adapter.dispose();
  fresh.close();
  expect(
    a
      .methods()
      .filter((method) =>
        ["session/new", "session/resume", "session/prompt"].includes(method),
      ),
  ).toEqual(["session/new", "session/prompt", "session/new", "session/prompt"]);
  const broker = await spawnBrokerPidForTests();
  for (const { argv, cwd, home, parent, env } of a
    .trace()
    .filter(({ argv }) => argv)) {
    expect({ home, parent, env, cwd }).toEqual({
      home: a.home,
      parent: broker,
      env: ["HOME"],
      cwd: argv?.[0] === "acp" ? a.workspace : a.home,
    });
  }
  expect(f.read()).toBe(bytes);
});

const pilotSelection = { accountId: id, slotId: original, ...select };
const nativeEffects = ["session/new", "session/resume", "session/prompt"];
type PilotHandle = Awaited<
  ReturnType<ReturnType<typeof acquire>["createConversation"]>
>;

async function runDiskTurn({ appId, adapter }: PilotHandle, text: string) {
  const log = new SessionLogStore();
  const runtime = new SessionRuntime(log);
  try {
    runtime.createSession(appId, adapter);
    const receipt = runtime.prompt(appId, text);
    await receipt;
    expect(receipt.outcome).toMatchObject({ stopReason: "end" });
    const seq = log.open(appId).rawEntries().at(-1)?.seq ?? 0;
    expect(seq).toBeGreaterThan(0);
    return seq;
  } finally {
    runtime.closeForTeardown(appId);
    await runtime.releaseHarness(appId);
    // Also covers a failure before createSession registered the adapter.
    await adapter.dispose();
  }
}

async function endPilotWorker(action: () => Promise<void>) {
  const connection = ensureInProcessWorker();
  const quiescent = inProcessWorkerQuiescentForTests();
  try {
    await action();
    expect(inProcessWorkerEnginesForTests()).toBe(0);
  } finally {
    connection.end("synthetic pilot phase ended");
    await quiescent;
  }
}

function logMessages(appId: string) {
  return new SessionLogStore()
    .open(appId)
    .rawEntries()
    .flatMap((entry) =>
      entry.type === "message"
        ? [{ role: entry.role, content: entry.content, seq: entry.seq }]
        : [],
    );
}

function expectNoGroups(trace: TraceRow[]) {
  for (const { pid } of trace) if (pid) expect(groupPresent(pid)).toBe(false);
}

test("explicit pilot reopen recovers the original native conversation and disk log after discarding the first generation", async () => {
  const { hub } = await import("../hub.ts");
  const { Connection } = await import("../connection.ts");
  const { sessionRuntime } = await import("../session/runtimeInstance.ts");
  const f = fixture();
  const a = f.provision();
  const nativeId = "native-cold-reopen";
  a.configure({ diskResume: true, nativeId, resumeEcho: "omitted" });
  const code = "synthetic-8d23-context";
  const firstText = `remember ${code}`;
  const secondText = "recall the earlier code";
  let appId = "";
  let firstProfile = "";
  let firstEpoch: number | undefined;
  let firstSeq = 0;
  let secondSeq = 0;

  await endPilotWorker(async () => {
    const owner = acquire(f.paths);
    try {
      await owner.enroll(id, original);
      firstProfile = (await owner.resolve(id, original)).profileKey;
      const created = await owner.createConversation(pilotSelection);
      appId = created.appId;
      try {
        expect(appId).not.toBe(nativeId);
        expect(created).not.toHaveProperty("resume");
        expect(created.adapter.getBinding()).toEqual({
          provider: "antigravity",
          nativeId,
        });
        expect(sessionStore.get(appId)).toMatchObject({
          scope: "user",
          purpose: "chat",
          agentType: "assistant",
          mode: "build",
          harness: "antigravity",
          providerSessionId: nativeId,
          messageCount: 0,
        });
        expect(sessionStore.get(appId)?.credentialProfileId).toBeUndefined();
        expect(sessionListRevisions([appId]).get(appId)).toBeGreaterThan(0);
        expect(
          a.methods().filter((method) => nativeEffects.includes(method)),
        ).toEqual(["session/new"]);
        firstEpoch = inProcessWorkerEpochForTests();
        expect(firstEpoch).toBeDefined();
        firstSeq = await runDiskTurn(created, firstText);
      } finally {
        await created.adapter.dispose();
      }
    } finally {
      owner.close();
    }
  });
  expectNoGroups(a.trace());
  expect(fs.existsSync(f.marker)).toBe(false);
  expect(sessionStore.get(appId)?.messageCount).toBe(2);
  expect(sessionStore.getUsageTotals(appId)).toMatchObject({
    inputTokens: 7,
    outputTokens: 2,
    usageTurns: 1,
    assistantTurns: 1,
  });
  const [binding] = sessionStore.bindings(appId);
  expect(binding).toMatchObject({
    seq: 1,
    startedSeq: 0,
    nativeSessionId: nativeId,
    model: select.model,
    thinkingLevel: select.effort,
  });
  const logPath = new SessionLogStore().pathFor(appId);
  const beforeLog = fs.readFileSync(logPath, "utf8");
  closeDb();

  const beforeView = a.trace();
  const served = inProcessWorkerServedForTests();
  const view = hub.viewById(appId);
  expect(view).toMatchObject({
    live: false,
    harness: "antigravity",
    id: appId,
  });
  expect(view?.sessionFile).toBeUndefined();
  const row = hub.listSessions().find(({ id: itemId }) => itemId === appId);
  expect(row).toMatchObject({
    id: appId,
    harness: "antigravity",
    messageCount: 2,
  });
  const sent: ServerMessage[] = [];
  const connection = new Connection({
    OPEN: 1,
    readyState: 1,
    send: (frame: string | Buffer) => sent.push(parseServerFrame(frame)),
  } as unknown as ConstructorParameters<typeof Connection>[0]);
  try {
    await connection.handle({ type: "loadSession", id: appId });
    const snapshot = sent.find(({ type }) => type === "snapshot");
    expect(snapshot).toBeDefined();
    expect(JSON.stringify(snapshot)).toContain(`Stored ${code}`);
    const projection = JSON.stringify({ row, sent });
    const persisted = sessionStore.readAntigravityBinding(appId)!;
    for (const value of [
      email,
      a.home,
      nativeId,
      firstProfile,
      id,
      original,
      persisted.installation,
    ])
      expect(projection).not.toContain(JSON.stringify(value));
    expect(() => assertSessionDrive(appId)).toThrow(
      "Antigravity is not available in Pandeck yet.",
    );
    await expect(hub.acquireById(appId)).rejects.toThrow(
      "Antigravity is not available in Pandeck yet.",
    );
  } finally {
    connection.dispose();
    await sessionRuntime.disposeSession(appId);
  }
  expect(a.trace()).toEqual(beforeView);
  expect(inProcessWorkerServedForTests()).toBe(served);
  expect(fs.readFileSync(logPath, "utf8")).toBe(beforeLog);

  await endPilotWorker(async () => {
    const owner = acquire(f.paths);
    try {
      expect(a.trace()).toEqual(beforeView);
      const reopened = await owner.resumeConversation(appId);
      try {
        expect(reopened.appId).toBe(appId);
        expect(reopened.adapter.getBinding().nativeId).toBe(nativeId);
        const generation = await owner.resolve(id, original);
        expect(generation.profileKey).not.toBe(firstProfile);
        expect(inProcessWorkerEpochForTests()).not.toBe(firstEpoch);
        expect(fs.readFileSync(logPath, "utf8")).toBe(beforeLog);
        expect(
          a.methods().filter((method) => nativeEffects.includes(method)),
        ).toEqual(["session/new", "session/prompt", "session/resume"]);
        expect(sessionStore.bindings(appId)).toEqual([binding]);
        secondSeq = await runDiskTurn(reopened, secondText);
        const verified = a.trace();
        await expect(
          generation.open({
            ...select,
            resume: { profileKey: firstProfile, sessionId: nativeId },
          }),
        ).rejects.toThrow("Invalid Antigravity engine open.");
        expect(a.trace()).toEqual(verified);
      } finally {
        await reopened.adapter.dispose();
      }
    } finally {
      owner.close();
    }
  });
  expect(secondSeq).toBeGreaterThan(firstSeq);
  expectNoGroups(a.trace());
  expect(fs.existsSync(f.marker)).toBe(false);
  const trace = a.trace();
  expect(
    trace.flatMap(({ method }) =>
      method && nativeEffects.includes(method) ? [method] : [],
    ),
  ).toEqual([
    "session/new",
    "session/prompt",
    "session/resume",
    "session/prompt",
  ]);
  expect(
    trace.find(({ method }) => method === "session/resume")?.params?.sessionId,
  ).toBe(nativeId);
  expect(
    trace
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => params),
  ).toEqual(
    [firstText, secondText].map((text) => ({
      sessionId: nativeId,
      prompt: [{ type: "text", text }],
    })),
  );
  for (const { index, pid } of trace.flatMap(({ argv, pid }, index) =>
    argv?.[0] === "acp" ? [{ index, pid }] : [],
  )) {
    expect(trace[index - 1]?.argv?.join(" ")).toBe(status);
    expect(pid).toBeGreaterThan(1);
  }
  expect(
    new Set(
      trace.filter(({ argv }) => argv?.[0] === "acp").map(({ pid }) => pid),
    ).size,
  ).toBe(2);
  expect(
    trace
      .filter(({ method }) => method === "session/set_config_option")
      .map(({ params }) => params),
  ).toEqual(
    [1, 2].flatMap(() => [
      { sessionId: nativeId, configId: "model", value: select.model },
      { sessionId: nativeId, configId: "thought_level", value: select.effort },
    ]),
  );
  closeDb();
  try {
    const messages = logMessages(appId);
    expect(messages.map(({ seq }) => seq)).toEqual(
      messages.map(({ seq }) => seq).sort((a, b) => a - b),
    );
    expect(new Set(messages.map(({ seq }) => seq)).size).toBe(4);
    expect(messages.map(({ role, content }) => [role, content])).toEqual([
      ["user", [{ type: "text", text: firstText }]],
      ["assistant", [{ type: "text", text: `Stored ${code}` }]],
      ["user", [{ type: "text", text: secondText }]],
      ["assistant", [{ type: "text", text: `Recovered ${code}` }]],
    ]);
    expect(sessionStore.get(appId)?.messageCount).toBe(4);
    expect(sessionStore.getUsageTotals(appId)).toMatchObject({
      inputTokens: 14,
      outputTokens: 4,
      usageTurns: 2,
      assistantTurns: 2,
    });
    expect(sessionStore.bindings(appId)).toEqual([binding]);
  } finally {
    closeDb();
  }
});

async function savedPilot() {
  const { f, a, owner } = await enrolled();
  cleanups.push(() => owner.close());
  const connection = f.worker();
  const nativeId = `synthetic-native-${randomUUID()}`;
  a.configure({ nativeId });
  const created = await owner.createConversation(pilotSelection);
  await created.adapter.dispose();
  return { f, a, owner, connection, appId: created.appId, nativeId };
}

test("same names and login in another installation or replacement slot never reach status", async () => {
  const { f, a, owner, appId } = await savedPilot();
  const copy = fixture();
  const copied = copy.provision();
  const other = acquire(copy.paths);
  try {
    await other.enroll(id, original);
    expect(other.configured()).toEqual(owner.configured());
    const before = copied.trace();
    await expect(other.resumeConversation(appId)).rejects.toThrow(
      "saved binding is unavailable",
    );
    expect(copied.trace()).toEqual(before);
  } finally {
    other.close();
  }
  const replacement = f.provision("replacement");
  owner.disconnect(id, original);
  const originalTrace = a.trace();
  await expect(owner.resumeConversation(appId)).rejects.toThrow(
    "association is unavailable",
  );
  await owner.enroll(id, "replacement");
  const before = replacement.trace();
  await expect(owner.resumeConversation(appId)).rejects.toThrow(
    "association is unavailable",
  );
  expect(replacement.trace()).toEqual(before);
  expect(a.trace()).toEqual(originalTrace);
  expect(sessionStore.readAntigravityBinding(appId)?.slotId).toBe(original);
});

test("the original slot must still exist, even if its association is enabled", async () => {
  const { f, a, owner, appId } = await savedPilot();
  const trace = a.trace();
  owner.close();
  fs.renameSync(
    join(f.paths.profileRoot, original),
    join(f.paths.profileRoot, "moved"),
  );
  const successor = acquire(f.paths);
  try {
    expect(successor.configured()).toEqual([
      { accountId: id, slotId: original, enabled: true },
    ]);
    await expect(successor.resumeConversation(appId)).rejects.toThrow();
    expect(
      fs
        .readFileSync(
          join(f.paths.profileRoot, "moved", "home", "trace"),
          "utf8",
        )
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as TraceRow),
    ).toEqual(trace);
  } finally {
    try {
      successor.close();
    } finally {
      fs.renameSync(
        join(f.paths.profileRoot, "moved"),
        join(f.paths.profileRoot, original),
      );
    }
  }
});

test.each(["signed out", "login drift"] as const)(
  "cached original profile still probes and durably disables %s",
  async (failure) => {
    const { f, a, owner, appId, nativeId } = await savedPilot();
    if (failure === "signed out") a.signOut();
    else a.configure({ nativeId, email: "different-synthetic@example.test" });
    const before = a.trace().length;
    await expect(owner.resumeConversation(appId)).rejects.toThrow(
      "could not open",
    );
    expect(
      a
        .trace()
        .slice(before)
        .map(({ argv }) => argv?.join(" ")),
    ).toEqual([status]);
    expect(owner.configured()).toEqual([
      { accountId: id, slotId: original, enabled: false },
    ]);
    owner.close();
    const successor = acquire(f.paths);
    try {
      const checked = a.trace();
      await expect(successor.resumeConversation(appId)).rejects.toThrow(
        "association is unavailable",
      );
      expect(a.trace()).toEqual(checked);
    } finally {
      successor.close();
    }
  },
);

test("pilot accepts only new selections or a known eligible app id; archive and pending stay untouched", async () => {
  const { a, owner, appId, nativeId } = await savedPilot();
  const initial = a.trace();
  for (const invalid of [
    Object.create(pilotSelection) as typeof pilotSelection,
    { ...pilotSelection, nativeId },
    { ...pilotSelection, slotId: "../relative" },
    { ...pilotSelection, model: "" },
    { ...pilotSelection, model: "model-\ud800" },
    { ...pilotSelection, effort: "\0" },
    { ...pilotSelection, effort: "effort-\udc00" },
  ])
    await expect(owner.createConversation(invalid)).rejects.toThrow(
      "Invalid Antigravity engine open",
    );
  for (const invalid of [nativeId, "not-an-app-id"])
    await expect(owner.resumeConversation(invalid)).rejects.toThrow(
      "saved binding is unavailable",
    );
  const lookup = vi.spyOn(sessionStore, "readAntigravityBinding");
  try {
    for (const invalid of ["", "\0", "app-\ud800", "app-\udc00"])
      await expect(owner.resumeConversation(invalid)).rejects.toThrow(
        "saved binding is unavailable",
      );
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
  const db = getDb();
  for (const [damage, restore] of [
    [
      "UPDATE session_index SET scope = 'internal'",
      "UPDATE session_index SET scope = 'user'",
    ],
    [
      "UPDATE session_index SET agent_type = 'developer'",
      "UPDATE session_index SET agent_type = 'assistant'",
    ],
    [
      "UPDATE session_index SET mode = 'plan'",
      "UPDATE session_index SET mode = 'build'",
    ],
    [
      "UPDATE session_index SET requires_enterprise = 1",
      "UPDATE session_index SET requires_enterprise = 0",
    ],
    [
      "UPDATE session_index SET model = 'contradictory'",
      "UPDATE session_index SET model = 'exact-model'",
    ],
    [
      "UPDATE session_engine_binding SET seq = 2",
      "UPDATE session_engine_binding SET seq = 1",
    ],
    [
      "UPDATE session_engine_binding SET ended_at_ms = 9",
      "UPDATE session_engine_binding SET ended_at_ms = NULL",
    ],
    [
      "UPDATE session_engine_binding SET antigravity_slot_id = 'bad/path'",
      "UPDATE session_engine_binding SET antigravity_slot_id = 'original'",
    ],
  ] as const) {
    const where = damage.includes("session_index")
      ? " WHERE id = ?"
      : " WHERE session_id = ?";
    db.prepare(damage + where).run(appId);
    try {
      await expect(owner.resumeConversation(appId)).rejects.toThrow(
        "saved binding is unavailable",
      );
    } finally {
      db.prepare(restore + where).run(appId);
    }
  }
  holdAutomaticTurns(appId);
  await expect(owner.resumeConversation(appId)).rejects.toThrow(
    "saved binding is unavailable",
  );
  expect(a.trace()).toEqual(initial);
  expect(resumeAutomaticTurns(appId)).toBe(true);
  sessionStore.setArchived(appId, true);
  const pending = {
    model: { provider: "claude-sdk", id: "sonnet" },
    thinkingLevel: "off",
    account: { kind: "automatic" },
    setBy: "user",
  } as const;
  sessionStore.setPendingRuntime(appId, pending);
  const reopened = await owner.resumeConversation(appId);
  try {
    expect(reopened.adapter.getBinding().nativeId).toBe(nativeId);
    expect(sessionStore.get(appId)?.pendingRuntime).toEqual(pending);
    expect(sessionStore.get(appId)?.archivedAt).toBeDefined();
  } finally {
    await reopened.adapter.dispose();
  }
  sessionStore.markDeleted(appId);
  const after = a.trace();
  await expect(owner.resumeConversation(appId)).rejects.toThrow(
    "saved binding is unavailable",
  );
  expect(a.trace()).toEqual(after);
});

test.each([
  [{ missingResume: true }, []],
  [{ rejectResume: true }, ["session/resume"]],
  [{ resumeEcho: "conflicting" }, ["session/resume"]],
  [{ missingModel: true }, ["session/resume"]],
] as const)(
  "native setup failure %j never falls back or changes the binding",
  async (options, effects) => {
    const { a, owner, appId, nativeId } = await savedPilot();
    a.configure({ nativeId, ...options });
    const before = a.methods().length;
    const saved = sessionStore.readAntigravityBinding(appId);
    await expect(owner.resumeConversation(appId)).rejects.toThrow(
      "could not open",
    );
    expect(
      a
        .methods()
        .slice(before)
        .filter((method) => nativeEffects.includes(method)),
    ).toEqual(effects);
    expectNoGroups(a.trace());
    expect(inProcessWorkerEnginesForTests()).toBe(0);
    expect(sessionStore.readAntigravityBinding(appId)).toEqual(saved);
  },
);

test.each(["Stop", "abort"] as const)(
  "%s during status prevents ACP launch",
  async (operation) => {
    const { f, a, owner, appId, nativeId } = await savedPilot();
    a.configure({ nativeId, holdStatus: true });
    const before = a.trace().length;
    const controller = new AbortController();
    const reopening = f.track(
      owner.resumeConversation(appId, controller.signal),
    );
    await a.seen(({ argv }) => argv?.join(" ") === status, before);
    if (operation === "Stop") holdAutomaticTurns(appId);
    else controller.abort();
    a.release("status");
    await expect(reopening).rejects.toThrow("could not open");
    expect(
      a
        .trace()
        .slice(before)
        .map(({ argv }) => argv?.join(" ")),
    ).toEqual([status]);
    expectNoGroups(a.trace());
  },
);

test.each([
  "enterprise upgrade",
  "tombstone",
  "binding changed",
  "owner closing",
  "Worker loss",
] as const)(
  "%s during initialize prevents native resume",
  async (operation) => {
    const { f, a, owner, appId, nativeId, connection } = await savedPilot();
    a.configure({ nativeId, holdInitialize: true });
    const before = a.trace().length;
    const reopening = f.track(owner.resumeConversation(appId));
    await a.seen(({ method }) => method === "initialize", before);
    if (operation === "enterprise upgrade")
      sessionStore.requireEnterprise(appId);
    if (operation === "tombstone") sessionStore.markDeleted(appId);
    if (operation === "binding changed") {
      const db = getDb();
      db.prepare(
        "UPDATE session_index SET provider_session_id = 'stale-capture' WHERE id = ?",
      ).run(appId);
      db.prepare(
        "UPDATE session_engine_binding SET native_session_id = 'stale-capture' WHERE session_id = ?",
      ).run(appId);
      expect(sessionStore.readAntigravityBinding(appId)?.nativeId).toBe(
        "stale-capture",
      );
    }
    if (operation === "owner closing")
      expect(() => owner.close()).toThrow("owner is busy");
    if (operation === "Worker loss")
      connection.end("synthetic loss during pilot initialize");
    a.release("initialize");
    await expect(reopening).rejects.toThrow("could not open");
    expect(
      a
        .trace()
        .slice(before)
        .flatMap(({ method }) => (method ? [method] : [])),
    ).toEqual(["initialize"]);
    expectNoGroups(a.trace());
    expect(fs.existsSync(f.marker)).toBe(true);
    owner.close();
  },
);

test("a stale Worker open answer closes the native session before giving up account ownership", async () => {
  const { f, a, owner, appId, nativeId } = await savedPilot();
  const answered = deferred<void>();
  const finishAnswer = deferred<void>();
  const disarm = answerNextInProcessWorkerCallForTests(
    ENGINE_METHODS.open,
    async (payload, signal, real) => {
      const answer = await real(payload, signal);
      answered.resolve();
      await finishAnswer.promise;
      return answer;
    },
  );
  a.configure({ nativeId, holdClose: true });
  const before = a.trace().length;
  const reopening = f.track(owner.resumeConversation(appId));
  try {
    await Promise.race([answered.promise, reopening]);
    expect(
      a
        .trace()
        .slice(before)
        .map(({ method }) => method),
    ).toContain("session/resume");
    holdAutomaticTurns(appId);
    finishAnswer.resolve();
    await a.seen(({ method }) => method === "session/close", before);
    expect(inProcessWorkerEnginesForTests()).toBe(1);
    expect(() => owner.close()).toThrow("owner is busy");
    expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
    a.release("close");
    await expect(reopening).rejects.toThrow("saved binding is unavailable");
    expectNoGroups(a.trace());
    expect(inProcessWorkerEnginesForTests()).toBe(0);
    owner.close();
  } finally {
    finishAnswer.resolve();
    a.release("close");
    disarm();
  }
});

test.each(["before Worker dispatch", "at native dispatch"] as const)(
  "Stop fences prompts %s on a returned pilot adapter",
  async (boundary) => {
    const { a, owner, appId } = await savedPilot();
    const handle = await owner.resumeConversation(appId);
    const before = a.trace().length;
    const release = deferred<void>();
    const entered = deferred<void>();
    const disarm =
      boundary === "at native dispatch"
        ? answerNextInProcessWorkerCallForTests(
            ENGINE_METHODS.command,
            async (payload, signal, real) => {
              entered.resolve();
              await release.promise;
              return real(payload, signal);
            },
          )
        : undefined;
    try {
      if (!disarm) holdAutomaticTurns(appId);
      const prompt = handle.adapter.prompt("must not reach the synthetic peer");
      if (disarm) {
        await Promise.race([entered.promise, prompt]);
        holdAutomaticTurns(appId);
        release.resolve();
      }
      await expect(prompt).resolves.toMatchObject({ stopReason: "error" });
    } finally {
      release.resolve();
      disarm?.();
      await handle.adapter.dispose();
    }
    expect(
      a
        .trace()
        .slice(before)
        .map(({ method }) => method),
    ).toEqual(["session/close"]);
    expectNoGroups(a.trace());
  },
);

test("a legacy registry account id remains readable but cannot be used for a pilot binding", async () => {
  const f = fixture();
  const a = f.provision();
  const accountId = "legacy-\ud800";
  const owner = acquire(f.paths);
  try {
    await owner.enroll(accountId, original);
  } finally {
    owner.close();
  }
  const registry = f.read();
  const before = a.trace();
  const successor = acquire(f.paths);
  try {
    expect(successor.configured()).toEqual([
      { accountId, slotId: original, enabled: true },
    ]);
    await expect(
      successor.createConversation({ ...pilotSelection, accountId }),
    ).rejects.toThrow("Invalid Antigravity engine open");
    expect(a.trace()).toEqual(before);
    expect(f.read()).toBe(registry);
  } finally {
    successor.close();
  }
});

test.each([
  ["high", "high-native-\ud800"],
  ["low", "low-native-\udc00"],
])(
  "a lone %s surrogate in the native id leaves no saved pilot authority",
  async (kind, nativeId) => {
    const { f, a, owner } = await enrolled();
    cleanups.push(() => owner.close());
    f.worker();
    a.configure({ nativeId });
    const durable = () => ({
      sessions: getDb()
        .prepare(
          "SELECT id, provider_session_id FROM session_index ORDER BY id",
        )
        .all(),
      bindings: getDb()
        .prepare(
          "SELECT * FROM session_engine_binding ORDER BY session_id, seq",
        )
        .all(),
      revisions: getDb()
        .prepare("SELECT * FROM session_list_revisions ORDER BY session_id")
        .all(),
      nextRevision: getDb()
        .prepare(
          "SELECT next_id FROM sequences WHERE entity_type = 'session_list_revision'",
        )
        .get(),
    });
    const before = durable();
    const published = vi.fn();
    const unsubscribe = sessionStore.subscribeLiveness(published);
    let failure: unknown;
    try {
      const opened = await owner.createConversation(pilotSelection);
      await opened.adapter.dispose();
    } catch (error) {
      failure = error;
    } finally {
      unsubscribe();
    }
    closeDb();
    expect(durable()).toEqual(before);
    expect(failure).toEqual(
      new Error("Antigravity session could not be saved."),
    );
    expect(published).not.toHaveBeenCalled();
    expect(a.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/close",
    ]);
    expect(inProcessWorkerEnginesForTests()).toBe(0);
    expectNoGroups(a.trace());

    // Reuse the same account and slot. The literal replacement character, an
    // astral character and the original spacing must survive creation and reopen.
    const validId = ` ${kind}-native-🚀-�-e\u0301 `;
    a.configure({ nativeId: validId });
    const created = await owner.createConversation(pilotSelection);
    await created.adapter.dispose();
    closeDb();
    expect(sessionStore.readAntigravityBinding(created.appId)?.nativeId).toBe(
      validId,
    );
    const reopened = await owner.resumeConversation(created.appId);
    try {
      expect(reopened.adapter.getBinding().nativeId).toBe(validId);
    } finally {
      await reopened.adapter.dispose();
    }
    expect(
      a
        .trace()
        .filter(({ method }) => method === "session/resume")
        .map(({ params }) => params?.sessionId),
    ).toEqual([validId]);
    expect(inProcessWorkerEnginesForTests()).toBe(0);
    expectNoGroups(a.trace());
  },
);

test("native creation followed by a duplicate native id closes without overwriting the first pilot binding", async () => {
  const { a, owner, appId, nativeId } = await savedPilot();
  const saved = sessionStore.readAntigravityBinding(appId);
  const before = a.methods().length;
  await expect(owner.createConversation(pilotSelection)).rejects.toThrow(
    "session could not be saved",
  );
  expect(a.methods().slice(before)).toEqual([
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/set_config_option",
    "session/close",
  ]);
  const rows = sessionStore
    .list()
    .filter((row) => row.providerSessionId === nativeId);
  expect(rows.map((row) => row.id)).toEqual([appId]);
  expect(sessionStore.readAntigravityBinding(appId)).toEqual(saved);
  expectNoGroups(a.trace());
});

test("lost quiet after a pilot reopen preserves the offline reconciliation fence", async () => {
  const { f, a, owner } = await enrolled();
  f.worker();
  a.configure({ nativeId: `synthetic-native-${randomUUID()}` });
  const created = await owner.createConversation(pilotSelection);
  await created.adapter.dispose();
  const reopened = await owner.resumeConversation(created.appId);
  io.afterNativeQuiet = () => false;
  await expect(reopened.adapter.dispose()).rejects.toThrow(
    "cleanup was not confirmed",
  );
  expectNoGroups(a.trace());
  const before = a.trace();
  expect(() => owner.close()).toThrow(blocked);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  await expect(owner.resumeConversation(created.appId)).rejects.toThrow(
    blocked,
  );
  expect(a.trace()).toEqual(before);
  expect(fs.existsSync(f.marker)).toBe(true);
});

test("one canonical owner across independent processes; a killed owner leaves custody blocked", async () => {
  const f = fixture();
  const a = f.provision();
  const alias = join(f.root, "alias");
  fs.symlinkSync(f.paths.profileRoot, alias);
  const hold = runOwnerProcess(alias);
  expect(await hold.first).toEqual(["acquired"]);
  const competing = runOwnerProcess(f.paths.profileRoot);
  expect(await competing.first).toEqual([
    "Antigravity account ownership could not be acquired.",
  ]);
  expect(await competing.exited).toEqual([2, null]);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(() => acquire({ ...f.paths, profileRoot: alias })).toThrow(
    "ownership could not be acquired",
  );
  hold.child.kill("SIGKILL");
  expect(await hold.exited).toEqual([null, "SIGKILL"]);
  expect(fs.existsSync(f.marker)).toBe(true);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(a.trace()).toEqual([]);
  // Offline operator simulation. The child never had a CLI, and there were no writes.
  expect(JSON.parse(f.read()).accounts).toEqual([]);
  fs.unlinkSync(f.marker);
  const recovered = acquire(f.paths);
  await recovered.enroll(id, original);
  expect(a.observations()).toEqual([status]);
  recovered.close();
});

test("does not infer or initialize a missing registry, or accept unsafe file or slot leaves", async () => {
  const f = fixture(false);
  const a = f.provision();
  expect(() => acquire(f.paths)).toThrow("registry is missing or invalid");
  expect(() => initialize(f.paths)).toThrow("empty private root");
  expect(fs.existsSync(f.file)).toBe(false);
  expect(fs.existsSync(f.marker)).toBe(false);
  expect(a.trace()).toEqual([]);

  const g = fixture();
  const b = g.provision();
  const owner = acquire(g.paths);
  await owner.enroll(id, original);
  owner.close();
  const bytes = g.read();
  fs.chmodSync(g.file, 0o644);
  expect(() => acquire(g.paths)).toThrow("registry is missing or invalid");
  fs.unlinkSync(g.file);
  const elsewhere = join(g.root, "elsewhere");
  fs.writeFileSync(elsewhere, bytes, { mode: 0o600 });
  fs.symlinkSync(elsewhere, g.file);
  expect(() => acquire(g.paths)).toThrow("registry is missing or invalid");
  expect(fs.readFileSync(elsewhere, "utf8")).toBe(bytes);
  fs.unlinkSync(g.file);
  fs.writeFileSync(g.file, bytes, { mode: 0o600 });
  fs.symlinkSync(elsewhere, g.marker);
  expect(() => acquire(g.paths)).toThrow("ownership could not be acquired");
  expect(fs.lstatSync(g.marker).isSymbolicLink()).toBe(true);
  fs.unlinkSync(g.marker);

  const relocated = join(g.root, "relocated-work");
  fs.renameSync(b.workspace, relocated);
  fs.symlinkSync(relocated, b.workspace);
  const fresh = acquire(g.paths);
  await expect(fresh.resolve(id, original)).rejects.toThrow(
    "Could not bind Antigravity local slot directories.",
  );
  expect(b.observations()).toEqual([status]);
  fresh.close();
});

test("rejects malformed, oversized and contradictory registry records before a probe", async () => {
  const { f, a, owner } = await enrolled();
  owner.close();
  const bytes = f.read();
  const data = JSON.parse(bytes);
  const row = data.accounts[0];
  const corrupt = [
    "{",
    " ".repeat(1024 * 1024 + 1),
    bytes.replace('"version":1', '"version":2'),
    bytes.replace('"enabled":true', '"enabled":false,"enabled":true'),
    ...[
      [row, { ...row, tag: "a".repeat(64), slotId: "another" }],
      [
        row,
        { ...row, accountId: "another", slotId: "another", enabled: false },
      ],
      [row, { ...row, accountId: "another", tag: "a".repeat(64) }],
      [
        row,
        {
          ...row,
          accountId: "another",
          slotId: "another",
          tag: "a".repeat(64),
          retiredSlots: [original],
        },
      ],
      [{ ...row, enabled: "yes" }],
      [{ ...row, retiredSlots: ["../escape"] }],
      [{ ...row, unknown: "synthetic-private-diagnostic" }],
      ...[
        null,
        [],
        { model: "gemini-helium" },
        { effort: "low" },
        { model: "gemini-helium", effort: "low", extra: "x" },
        { model: "helium", effort: "low" },
        { model: "gemini-4-hydrogen", effort: "HIGH" },
      ].map((preference) => [{ ...row, preference }]),
    ].map((accounts) => JSON.stringify({ ...data, accounts }) + "\n"),
    bytes.replace(
      '"retiredSlots":[]',
      '"retiredSlots":[],"preference":{"model":"gemini-helium","model":"gemini-helium","effort":"low"}',
    ),
  ];
  for (const text of corrupt) {
    fs.writeFileSync(f.file, text);
    expect(() => acquire(f.paths)).toThrow(
      "Antigravity account registry is missing or invalid.",
    );
    expect(f.read()).toBe(text);
    expect(fs.existsSync(f.marker)).toBe(false);
  }
  expect(a.observations()).toEqual([status]);
});

test("preferences are exact, association-local, immutable and do not probe or rewrite old rows on read", async () => {
  const {
    f,
    a,
    owner,
    extra: b,
  } = await enrolled((f) => f.provision("other", "other@example.test"));
  await owner.enroll("other", "other");
  owner.close();
  const before = f.read();
  const unselected = [
    { accountId: id, slotId: original, enabled: true },
    { accountId: "other", slotId: "other", enabled: true },
  ];
  const one = { accountId: id, slotId: original };
  const two = { accountId: "other", slotId: "other" };
  const local = acquire(f.paths);
  expect(local.configured()).toEqual(unselected);
  expect(f.read()).toBe(before);
  const first = { model: "gemini-helium", effort: "low" };
  const second = { model: "gemini-4-hydrogen", effort: "xhigh" };
  const mutable = { ...first };
  local.selectPreference(one, mutable);
  mutable.effort = "medium";
  const projection = local.configured();
  expect(projection).toContainEqual({ ...unselected[0], preference: first });
  const projected = projection.find(({ accountId }) => accountId === id)!;
  expect(Object.isFrozen(projection)).toBe(true);
  expect(Object.isFrozen(projected)).toBe(true);
  expect(Object.isFrozen(projected.preference)).toBe(true);
  local.selectPreference(two, second);
  for (const effort of ["medium", "high"]) {
    local.selectPreference(one, { ...first, effort });
    expect(local.configured()).toContainEqual({
      ...unselected[0],
      preference: { ...first, effort },
    });
  }
  expect(projected.preference).toEqual(first);
  expect(local.configured()).toContainEqual({
    ...unselected[1],
    preference: second,
  });
  const saved = f.read();
  for (const invalid of [
    { ...first, effort: "low " },
    { ...first, effort: "max" },
    { ...first, model: "gemini-helium-low" },
    { ...first, model: "Gemini-helium" },
    { ...first, extra: true },
    { ...first, effort: "" },
    Object.assign(Object.create({ extra: true }), first),
  ])
    expect(() => local.selectPreference(one, invalid)).toThrow(
      "Invalid Antigravity preference",
    );
  for (const missing of [
    { ...one, slotId: "other" },
    { ...one, accountId: "missing" },
  ])
    expect(() => local.selectPreference(missing, first)).toThrow(
      "association is unavailable",
    );
  expect(f.read()).toBe(saved);
  local.close();
  expect(() => local.selectPreference(one, first)).toThrow("closing or closed");
  const reopened = acquire(f.paths);
  expect(reopened.configured()).toEqual(local.configured());
  expect(f.read()).toBe(saved);
  reopened.disconnect(id, original);
  const disabled = f.read();
  expect(() => reopened.selectPreference(one, first)).toThrow(
    "association is unavailable",
  );
  expect(f.read()).toBe(disabled);
  expect(reopened.configured()).toContainEqual({
    ...one,
    enabled: false,
    preference: { ...first, effort: "high" },
  });
  reopened.close();
  const rawBefore = JSON.parse(before);
  const rawAfter = JSON.parse(saved);
  expect(rawAfter.salt).toBe(rawBefore.salt);
  expect(rawAfter.version).toBe(rawBefore.version);
  expect(rawAfter.accounts).toHaveLength(2);
  for (const { preference: _preference, ...row } of rawAfter.accounts)
    expect(rawBefore.accounts).toContainEqual(row);
  expect(a.observations()).toEqual([status]);
  expect(b.observations()).toEqual([status]);
});

test("definite preference save failure leaves the prior choice; uncertain publication fences the owner", async () => {
  const { f, a, owner } = await enrolled();
  const current = { accountId: id, slotId: original };
  const first = { model: "gemini-helium", effort: "low" };
  const next = { model: "gemini-4-hydrogen", effort: "xhigh" };
  owner.selectPreference(current, first);
  const before = f.read();
  failBeforeRename(f.file);
  expect(() => owner.selectPreference(current, next)).toThrow(
    "could not be saved",
  );
  io.rename = undefined;
  expect(f.read()).toBe(before);
  expect(owner.configured()[0]?.preference).toEqual(first);
  owner.close();

  const reopened = acquire(f.paths);
  let published = false;
  io.rename = (path) => {
    published ||= path === f.file;
  };
  io.sync = (fd) => {
    if (published && fs.fstatSync(fd).isDirectory())
      throw new Error("synthetic-private-diagnostic");
  };
  expect(() => reopened.selectPreference(current, next)).toThrow(
    "persistence is uncertain",
  );
  io.rename = io.sync = undefined;
  expect(JSON.parse(f.read()).accounts[0].preference).toEqual(next);
  expect(reopened.configured()[0]?.preference).toEqual(first);
  expect(() => reopened.selectPreference(current, first)).toThrow(blocked);
  await expect(reopened.createConfiguredConversation(current)).rejects.toThrow(
    blocked,
  );
  expect(() => reopened.close()).toThrow(blocked);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(a.observations()).toEqual([status]);
});

const probeOperations = ["recovery", "status", "quota", "logout"] as const;

async function probingOperation(
  owner: ReturnType<typeof acquire>,
  operation: (typeof probeOperations)[number],
) {
  if (operation === "recovery")
    return (signal: AbortSignal) => owner.resolve(id, original, signal);
  const view = await owner.resolve(id, original);
  switch (operation) {
    case "status":
      return (signal: AbortSignal) => view.status(signal);
    case "quota":
      return (signal: AbortSignal) => view.readQuota({ signal });
    case "logout":
      return (signal: AbortSignal) => owner.logout(id, original, signal);
  }
}

test.each(
  probeOperations.flatMap(
    (op) =>
      [
        [op, "signed out"],
        [op, "identity changed"],
      ] as const,
  ),
)(
  "late abort during %s still persists completed %s evidence",
  async (op, evidence) => {
    const { f, a, owner } = await enrolled();
    owner.close();
    const fresh = acquire(f.paths);
    const run = await probingOperation(fresh, op);
    const before = a.trace().length;
    if (evidence === "signed out") a.signOut();
    else a.configure({ email: "different@example.test" });
    const signal = abortAfterStatusQuiet();
    const failure: unknown = await run(signal).catch((error: unknown) => error);
    expect(signal.aborted).toBe(true);
    const rows = a.trace().slice(before);
    expect(rows.map(({ argv }) => argv?.join(" "))).toEqual([status]);
    expect(groupPresent(rows[0]!.pid!)).toBe(false);
    expect(JSON.parse(f.read()).accounts[0].enabled).toBe(false);
    // Recovery records a signed-out slot without throwing, so the caller's
    // abort is what it reports. The disable above is already committed.
    const reported =
      evidence === "identity changed"
        ? "login identity changed"
        : op === "recovery"
          ? "account operation was aborted"
          : "account is signed out";
    expect(failure).toEqual(new Error(`Antigravity ${reported}.`));
    fresh.close();
    a.restoreLogin();
    const successor = acquire(f.paths);
    const checked = a.trace();
    await expect(successor.resolve(id, original)).rejects.toThrow(
      "unavailable",
    );
    expect(a.trace()).toEqual(checked);
    successor.close();
  },
);

test.each(
  probeOperations.flatMap(
    (op) =>
      [
        [op, "matching"],
        [op, "offline"],
      ] as const,
  ),
)(
  "late abort during %s with %s evidence grants no authority or later effect",
  async (op, evidence) => {
    const { f, a, owner } = await enrolled();
    owner.close();
    const fresh = acquire(f.paths);
    const run = await probingOperation(fresh, op);
    const bytes = f.read();
    const before = a.trace().length;
    a.configure({ offline: evidence === "offline" });
    const signal = abortAfterStatusQuiet();
    await expect(run(signal)).rejects.toThrow("operation was aborted");
    expect(signal.aborted).toBe(true);
    expect(
      a
        .trace()
        .slice(before)
        .map(({ argv }) => argv?.join(" ")),
    ).toEqual([status]);
    expect(f.read()).toBe(bytes);
    fresh.close();
    a.restoreLogin();
    const successor = acquire(f.paths);
    expect(await successor.resolve(id, original)).toMatchObject({
      profileKey: expect.any(String),
    });
    successor.close();
  },
);

test("late abort while draining cannot bypass a failed required disable", async () => {
  const { f, a, owner } = await enrolled();
  owner.close();
  const fresh = acquire(f.paths);
  const bytes = f.read();
  a.signOut();
  const before = a.trace().length;
  failBeforeRename(f.file);
  const signal = abortAfterStatusQuiet(1, () => {
    expect(() => fresh.close()).toThrow("owner is busy");
  });
  await expect(fresh.resolve(id, original, signal)).rejects.toThrow(
    "Antigravity account registry could not be saved.",
  );
  expect(signal.aborted).toBe(true);
  const rows = a.trace().slice(before);
  expect(rows.map(({ argv }) => argv?.join(" "))).toEqual([status]);
  expect(groupPresent(rows[0]!.pid!)).toBe(false);
  expect(f.read()).toBe(bytes);
  io.rename = undefined;
  a.restoreLogin();
  await expect(fresh.resolve(id, original)).rejects.toThrow(blocked);
  expect(() => fresh.close()).toThrow(blocked);
  expect(fs.existsSync(f.marker)).toBe(true);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(a.trace().slice(before)).toEqual(rows);
});

test("late abort prevents publication of a verified replacement", async () => {
  const {
    f,
    a,
    owner,
    extra: candidate,
  } = await enrolled((f) => f.provision("candidate"));
  const bytes = f.read();
  const signal = abortAfterStatusQuiet();
  await expect(owner.enroll(id, "candidate", signal)).rejects.toThrow(
    "operation was aborted",
  );
  expect(signal.aborted).toBe(true);
  expect(candidate.observations()).toEqual([status]);
  expect(f.read()).toBe(bytes);
  owner.close();
  const successor = acquire(f.paths);
  await expect(successor.resolve(id, "candidate")).rejects.toThrow(
    "unavailable",
  );
  expect(await successor.resolve(id, original)).toMatchObject({
    profileKey: expect.any(String),
  });
  expect(a.observations()).toEqual([status, status]);
  successor.close();
});

test("abort after the logout confirmation probe leaves the committed disable intact", async () => {
  const { f, a, owner } = await enrolled();
  const signal = abortAfterStatusQuiet(2);
  await expect(owner.logout(id, original, signal)).rejects.toThrow(
    "logout was not confirmed",
  );
  expect(signal.aborted).toBe(true);
  expect(a.observations()).toEqual([status, status, "logout", status]);
  expect(JSON.parse(f.read()).accounts[0].enabled).toBe(false);
  owner.close();
  a.restoreLogin();
  const successor = acquire(f.paths);
  await expect(successor.resolve(id, original)).rejects.toThrow("unavailable");
  expect(a.observations()).toEqual([status, status, "logout", status]);
  successor.close();
});

test("ephemeral accounts still discard a probe cancelled during quiet", async () => {
  const f = fixture();
  const a = f.provision();
  const host = await createBrokerAntigravityHost(f.paths);
  const view = await createAntigravityAccounts().adopt(
    id,
    host.adoptSlot(original),
  );
  a.configure({ email: "different@example.test" });
  const signal = abortAfterStatusQuiet();
  await expect(view.status(signal)).rejects.toThrow("operation was aborted");
  expect(signal.aborted).toBe(true);
  a.restoreLogin();
  expect(await view.status()).toBe("connected");
  expect(a.observations()).toEqual([status, status, status]);
});

test("quiet cancelled and offline recovery are explicitly retryable without changing authority", async () => {
  const { f, a, owner } = await enrolled();
  owner.close();
  const bytes = f.read();
  const fresh = acquire(f.paths);
  a.configure({ holdStatus: true });
  const controller = new AbortController();
  const pending = f.track(fresh.resolve(id, original, controller.signal));
  const { pid } = await a.seen(({ argv }) => argv?.join(" ") === status, 1);
  await expect(fresh.resolve(id, original)).rejects.toThrow("owner is busy");
  controller.abort();
  await expect(pending).rejects.toThrow("operation was aborted");
  expect(groupPresent(pid!)).toBe(false);
  a.configure({ offline: true });
  await expect(fresh.resolve(id, original)).rejects.toThrow(
    "Antigravity login status is unavailable.",
  );
  expect(f.read()).toBe(bytes);
  a.configure();
  const view = await fresh.resolve(id, original);
  a.configure({ offline: true });
  await expect(view.status()).rejects.toThrow(
    "Antigravity login status is unavailable.",
  );
  a.configure();
  expect(await view.status()).toBe("connected");
  expect(a.observations()).toEqual(Array<string>(6).fill(status));
  fresh.close();
});

test("same-identity replacement retires the original incarnation and preserves the pin", async () => {
  const {
    f,
    a,
    owner,
    extra: { other, next, dupe },
  } = await enrolled((f) => ({
    other: f.provision("foreign", "foreign@example.test"),
    next: f.provision("fresh"),
    dupe: f.provision("third"),
  }));
  const view = await owner.resolve(id, original);
  await expect(owner.enroll("another-account", "fresh")).rejects.toThrow(
    "already enrolled",
  );
  await expect(owner.enroll(id, "foreign")).rejects.toThrow("identity changed");
  await expect(owner.enroll("foreign-account", original)).rejects.toThrow(
    "already committed",
  );
  expect(other.observations()).toEqual([status]);
  expect(await view.status()).toBe("connected");
  await owner.enroll(id, "fresh");
  await expect(view.readQuota()).rejects.toThrow("association is unavailable");
  owner.close();
  const before = a.trace();
  const fresh = acquire(f.paths);
  await expect(fresh.resolve(id, original)).rejects.toThrow("unavailable");
  await expect(fresh.enroll("reuse", original)).rejects.toThrow(
    "already committed",
  );
  expect(a.trace()).toEqual(before);
  expect(JSON.parse(f.read()).accounts[0]).toMatchObject({
    slotId: "fresh",
    enabled: true,
    retiredSlots: [original],
  });
  const current = await fresh.resolve(id, "fresh");
  expect(current.profileKey).not.toBe(view.profileKey);
  expect(next.observations()).toEqual([status, status, status]);
  const beforeDisconnect = next.trace();
  fresh.disconnect(id, "fresh");
  expect(next.trace()).toEqual(beforeDisconnect);
  await expect(current.status()).rejects.toThrow("unavailable");
  fresh.close();
  const successor = acquire(f.paths);
  await expect(successor.resolve(id, "fresh")).rejects.toThrow("unavailable");
  await expect(successor.enroll("foreign-account", "third")).rejects.toThrow(
    "already enrolled",
  );
  expect(dupe.observations()).toEqual([status]);
  expect(next.trace()).toEqual(beforeDisconnect);
  successor.close();
});

test("interrupted or definitively unpublished replacement leaves the previous association usable", async () => {
  const {
    f,
    a,
    owner,
    extra: candidate,
  } = await enrolled((f) => f.provision("candidate"));
  const previous = await owner.resolve(id, original);
  const bytes = f.read();
  candidate.configure({ holdStatus: true });
  const controller = new AbortController();
  const pending = f.track(owner.enroll(id, "candidate", controller.signal));
  const { pid } = await candidate.seen(
    ({ argv }) => argv?.join(" ") === status,
  );
  controller.abort();
  await expect(pending).rejects.toThrow("operation was aborted");
  expect(groupPresent(pid!)).toBe(false);
  candidate.configure();
  failBeforeRename(f.file);
  await expect(owner.enroll(id, "candidate")).rejects.toThrow(
    "Antigravity account registry could not be saved.",
  );
  io.rename = undefined;
  expect(f.read()).toBe(bytes);
  expect(fs.readdirSync(f.paths.profileRoot).sort()).toEqual([
    ".accounts.json",
    ".owner",
    "candidate",
    original,
  ]);
  expect(await previous.status()).toBe("connected");
  owner.close();
  const newOwner = acquire(f.paths);
  expect(await newOwner.resolve(id, original)).toMatchObject({
    profileKey: expect.any(String),
  });
  await expect(newOwner.resolve(id, "candidate")).rejects.toThrow(
    "unavailable",
  );
  expect(a.observations()).toEqual([status, status, status]);
  newOwner.close();
});

test.each([
  ["recovery", "signed out"],
  ["recovery", "identity changed"],
  ["later use", "signed out"],
  ["later use", "identity changed"],
] as const)(
  "durably disables conclusive %s evidence of %s",
  async (stage, evidence) => {
    const { f, a, owner } = await enrolled();
    owner.close();
    const fresh = acquire(f.paths);
    const view =
      stage === "later use" ? await fresh.resolve(id, original) : undefined;
    if (evidence === "signed out") a.signOut();
    else a.configure({ email: "different@example.test" });
    await expect(
      view ? view.readQuota() : fresh.resolve(id, original),
    ).rejects.toThrow(evidence);
    expect(JSON.parse(f.read()).accounts[0].enabled).toBe(false);
    expect(a.observations()).toEqual(Array<string>(view ? 3 : 2).fill(status));
    fresh.close();
    const successor = acquire(f.paths);
    const before = a.trace();
    await expect(successor.resolve(id, original)).rejects.toThrow(
      "unavailable",
    );
    expect(a.trace()).toEqual(before);
    successor.close();
  },
);

test.each([
  ["recovery", "signed out"],
  ["recovery", "identity changed"],
  ["later use", "signed out"],
  ["later use", "identity changed"],
] as const)(
  "failed %s disable on %s poisons the owner even before rename",
  async (stage, evidence) => {
    const {
      f,
      a,
      owner,
      extra: spare,
    } = await enrolled((f) => f.provision("spare", "spare@example.test"));
    await owner.enroll("spare", "spare");
    owner.close();
    const fresh = acquire(f.paths);
    const retained = await fresh.resolve("spare", "spare");
    const view =
      stage === "later use" ? await fresh.resolve(id, original) : undefined;
    const bytes = f.read();
    expect(
      JSON.parse(bytes).accounts.find(
        (row: { accountId: string }) => row.accountId === id,
      ).enabled,
    ).toBe(true);
    const before = a.trace().length;
    if (evidence === "signed out") a.signOut();
    a.configure({ email: "different@example.test", holdStatus: true });
    failBeforeRename(f.file);
    const check = view
      ? f.track(view.readQuota())
      : f.track(fresh.resolve(id, original));
    const { pid } = await a.seen(
      ({ argv }) => argv?.join(" ") === status,
      before,
    );
    expect(groupPresent(pid!)).toBe(true);
    expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
    // In one case start draining before the conclusive receipt is delivered.
    if (stage === "recovery" && evidence === "signed out")
      expect(() => fresh.close()).toThrow("owner is busy");
    a.release("status");
    await expect(check).rejects.toThrow(
      "Antigravity account registry could not be saved.",
    );
    expect(groupPresent(pid!)).toBe(false);
    expect(f.read()).toBe(bytes);
    expect(
      a
        .trace()
        .slice(before)
        .map(({ argv }) => argv?.join(" ")),
    ).toEqual([status]);
    io.rename = undefined;
    const after = a.trace();
    const spareAfter = spare.trace();
    await expect(retained.status()).rejects.toThrow(blocked);
    await expect(retained.open(select)).rejects.toThrow(blocked);
    if (view) await expect(view.status()).rejects.toThrow("retired");
    await expect(fresh.resolve(id, original)).rejects.toThrow(blocked);
    await expect(fresh.logout(id, original)).rejects.toThrow(blocked);
    expect(() => fresh.close()).toThrow(blocked);
    expect(() => fresh.close()).toThrow(blocked);
    expect(fs.existsSync(f.marker)).toBe(true);
    expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
    expect(a.trace()).toEqual(after);
    expect(spare.trace()).toEqual(spareAfter);
  },
);

test.each(["disconnect", "logout"] as const)(
  "a failed required %s write never releases or dispatches logout",
  async (operation) => {
    const { f, a, owner } = await enrolled();
    const view = await owner.resolve(id, original);
    const bytes = f.read();
    failBeforeRename(f.file);
    await expect(async () => owner[operation](id, original)).rejects.toThrow(
      "Antigravity account registry could not be saved.",
    );
    io.rename = undefined;
    expect(f.read()).toBe(bytes);
    const expected = operation === "disconnect" ? [status] : [status, status];
    expect(a.observations()).toEqual(expected);
    await expect(view.open(select)).rejects.toThrow(blocked);
    expect(() => owner.close()).toThrow(blocked);
    expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
    expect(a.observations()).toEqual(expected);
  },
);

test("a post-rename sync failure is uncertain and cannot publish a replacement view", async () => {
  const {
    f,
    a,
    owner,
    extra: candidate,
  } = await enrolled((f) => f.provision("candidate"));
  const previous = await owner.resolve(id, original);
  let published = false;
  io.rename = (path) => {
    if (path === f.file) published = true;
  };
  io.sync = (fd) => {
    if (published && fs.fstatSync(fd).isDirectory())
      throw new Error("synthetic-private-diagnostic");
  };
  await expect(owner.enroll(id, "candidate")).rejects.toThrow(
    "Antigravity account registry persistence is uncertain.",
  );
  io.rename = io.sync = undefined;
  expect(JSON.parse(f.read()).accounts[0]).toMatchObject({
    slotId: "candidate",
  });
  expect(owner.configured()).toEqual([
    { accountId: id, slotId: original, enabled: true },
  ]);
  await expect(owner.resolve(id, "candidate")).rejects.toThrow(blocked);
  await expect(previous.status()).rejects.toThrow(blocked);
  expect(() => owner.close()).toThrow(blocked);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(a.observations()).toEqual([status]);
  expect(candidate.observations()).toEqual([status]);
});

test.each(["confirmed", "failed", "aborted"] as const)(
  "%s logout keeps disable committed across restart",
  async (result) => {
    const { f, a, owner } = await enrolled();
    a.configure({ holdLogout: true, failedLogout: result === "failed" });
    const controller = new AbortController();
    const logout = f.track(owner.logout(id, original, controller.signal));
    const { pid } = await a.seen(({ argv }) => argv?.[0] === "logout");
    expect(JSON.parse(f.read()).accounts[0].enabled).toBe(false);
    expect(a.observations()).toEqual([status, status, "logout"]);
    expect(groupPresent(pid!)).toBe(true);
    expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
    if (result === "aborted") controller.abort();
    else a.release("logout");
    if (result === "confirmed") {
      await logout;
      expect(a.observations()).toEqual([status, status, "logout", status]);
    } else {
      await expect(logout).rejects.toThrow("logout was not confirmed");
      expect(a.observations()).toEqual([status, status, "logout"]);
    }
    expect(groupPresent(pid!)).toBe(false);
    owner.close();
    const fresh = acquire(f.paths);
    const before = a.trace();
    await expect(fresh.resolve(id, original)).rejects.toThrow("unavailable");
    expect(a.trace()).toEqual(before);
    fresh.close();
  },
);

test("new admissions are exclusive while distinct verified accounts can work in parallel", async () => {
  const {
    f,
    a,
    owner,
    extra: { b, c },
  } = await enrolled((f) => ({
    b: f.provision("other", "other@example.test"),
    c: f.provision("candidate", "candidate@example.test"),
  }));
  await owner.enroll("other", "other");
  owner.close();
  const fresh = acquire(f.paths);
  const first = await fresh.resolve(id, original);
  const before = b.trace();
  const connection = f.worker();
  const one = await first.open(select);
  await expect(fresh.resolve("other", "other")).rejects.toThrow(
    "owner is busy",
  );
  await expect(fresh.enroll("third", "candidate")).rejects.toThrow(
    "owner is busy",
  );
  expect(() => fresh.disconnect(id, original)).toThrow("owner is busy");
  for (const target of [
    { accountId: id, slotId: original },
    { accountId: "other", slotId: "other" },
  ]) {
    expect(() =>
      fresh.selectPreference(target, { model: "gemini-helium", effort: "low" }),
    ).toThrow("owner is busy");
  }
  expect(() => fresh.prepareSlot("fresh")).toThrow("owner is busy");
  expect(fs.existsSync(join(f.paths.profileRoot, "fresh"))).toBe(false);
  expect(b.trace()).toEqual(before);
  expect(c.trace()).toEqual([]);
  await one.adapter.dispose();
  const second = await fresh.resolve("other", "other");
  const [x, y] = await Promise.all([first.open(select), second.open(select)]);
  expect(ensureInProcessWorker()).toBe(connection);
  expect(inProcessWorkerEnginesForTests()).toBe(2);
  const [oneText, otherText] = await Promise.all([
    x.adapter.prompt("one"),
    y.adapter.prompt("other"),
  ]);
  expect([oneText, otherText]).toEqual([
    { stopReason: "end" },
    { stopReason: "end" },
  ]);
  await Promise.all([x.adapter.dispose(), y.adapter.dispose()]);
  fresh.close();
  expect(a.methods()).toContain("session/close");
  expect(b.methods()).toContain("session/close");
});

test("close fences retained methods through delayed initialization and native teardown", async () => {
  const { f, a, owner } = await enrolled();
  f.worker();
  const view = await owner.resolve(id, original);
  const capturedOpen = view.open;
  a.configure({ holdInitialize: true, holdClose: true });
  const pending = f.track(view.open(select));
  await a.seen(({ method }) => method === "initialize");
  const acp = a.trace().find(({ argv }) => argv?.[0] === "acp")!;
  expect(() => owner.close()).toThrow("owner is busy");
  await expect(capturedOpen(select)).rejects.toThrow("closing or closed");
  await expect(view.readQuota()).rejects.toThrow("closing or closed");
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  a.release("initialize");
  await a.seen(({ method }) => method === "session/close");
  expect(groupPresent(acp.pid!)).toBe(true);
  expect(() => owner.close()).toThrow("owner is busy");
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  a.release("close");
  await expect(pending).rejects.toThrow("engine could not open");
  expect(groupPresent(acp.pid!)).toBe(false);
  owner.close();
  expect(a.methods()).not.toContain("session/prompt");
  const fresh = acquire(f.paths);
  const before = a.trace();
  await expect(capturedOpen(select)).rejects.toThrow("closing or closed");
  expect(a.trace()).toEqual(before);
  fresh.close();
});

test("real broker loss before first recovery publication retains the root marker", async () => {
  const { f, a, owner } = await enrolled();
  owner.close();
  const fresh = acquire(f.paths);
  a.configure({ holdStatus: true });
  const pending = f.track(fresh.resolve(id, original));
  const { parent, pid } = await a.seen(
    ({ argv }) => argv?.join(" ") === status,
    1,
  );
  const broker = await spawnBrokerPidForTests();
  expect(parent).toBe(broker);
  expect(broker).toBeGreaterThan(1);
  expect(broker).not.toBe(process.pid);
  expect(groupPresent(pid!)).toBe(true);
  process.kill(broker!, "SIGKILL");
  await expect(pending).rejects.toThrow("cleanup was not confirmed");
  expect(() => fresh.close()).toThrow(blocked);
  a.configure();
  a.release("status");
  await expect(fresh.resolve(id, original)).rejects.toThrow(blocked);
  expect(() => fresh.close()).toThrow(blocked);
  expect(() => acquire(f.paths)).toThrow("ownership could not be acquired");
  expect(a.observations()).toEqual([status, status]);
});
