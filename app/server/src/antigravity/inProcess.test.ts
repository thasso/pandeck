import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { PromptableAdapter } from "../session/adapters/contract.ts";
import { SessionLogStore } from "../session/log/store.ts";
import { SessionRuntime } from "../session/runtime/runtime.ts";
import { deferred } from "../test/deferred.ts";
import type { WorkerConnection } from "../workerProtocol/connection.ts";
import {
  decodeEngineOpen,
  decodeEngineOpened,
  encodeEngineOpen,
  ENGINE_METHODS,
  type EngineOpen,
} from "../workerProtocol/engineMethods.ts";
import {
  openEngineChannel,
  type EngineChannel,
} from "../workers/engineClient.ts";
import {
  answerNextInProcessWorkerCallForTests,
  ensureInProcessWorker,
  inProcessWorkerEnginesForTests,
  inProcessWorkerEpochForTests,
  inProcessWorkerQuiescentForTests,
  inProcessWorkerServedMethodForTests,
  registerInProcessEngineFactory,
} from "../workers/inProcessWorker.ts";
import { createAntigravityAccounts } from "./accounts.ts";
import type { openInProcessAntigravity } from "./inProcess.ts";
import { createLocalAntigravityHost } from "./localHost.ts";
import { workerFixture } from "./workerFixture.ts";

const SELECT = { model: "exact-model", effort: "exact-effort" };
const NATIVE_ID = "synthetic-native-session";
const INVALID = "Invalid Antigravity engine open.";
const OPEN_FAILED = "Antigravity engine could not open.";
const NO_QUIET = "Antigravity cleanup was not confirmed.";
const LOST = "Antigravity Worker connection was lost.";
const APP_ID = "synthetic-app-session";
const barriers: (() => void)[] = [];
const links = new Map<WorkerConnection, Promise<void>>();
const opening = new Set<ReturnType<typeof openInProcessAntigravity>>();
const adapters = new Set<PromptableAdapter>();
const channels = new Set<EngineChannel>();
const runtimes: SessionRuntime[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const release of barriers.splice(0).reverse()) release();
  for (const runtime of runtimes.splice(0)) runtime.closeForTeardown(APP_ID);
  await Promise.allSettled(opening);
  opening.clear();
  await Promise.allSettled(
    [...adapters].map(async (adapter) => {
      await adapter.dispose();
    }),
  );
  adapters.clear();
  await Promise.allSettled([...channels].map((channel) => channel.dispose()));
  channels.clear();
  for (const connection of links.keys())
    connection.end("synthetic test completed");
  await Promise.all(links.values());
  links.clear();
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

function shared() {
  const connection = ensureInProcessWorker();
  links.set(connection, inProcessWorkerQuiescentForTests());
  return connection;
}

async function composition() {
  const { openInProcessAntigravity } = await import("./inProcess.ts");
  return (...args: Parameters<typeof openInProcessAntigravity>) => {
    const pending = openInProcessAntigravity(...args).then((opened) => {
      adapters.add(opened.adapter);
      return opened;
    });
    opening.add(pending);
    void pending.catch(() => undefined);
    return pending;
  };
}

function gate<T = void>() {
  const entered = deferred<T>();
  const released = deferred<void>();
  barriers.push(released.resolve);
  return {
    entered: entered.promise,
    release: released.resolve,
    async hold(value: T) {
      entered.resolve(value);
      await released.promise;
    },
  };
}

function holdOpen() {
  const pending = gate<EngineOpen>();
  barriers.push(
    answerNextInProcessWorkerCallForTests(
      ENGINE_METHODS.open,
      async (payload, signal, real) => {
        await pending.hold(decodeEngineOpen(payload));
        return real(payload, signal);
      },
    ),
  );
  return pending;
}

let rawId = 100_000;
function rawOpen(
  connection: WorkerConnection,
  spec: unknown,
  gateway?: EngineOpen["gateway"],
) {
  return connection
    .request(
      ENGINE_METHODS.open,
      encodeEngineOpen({
        engineId: rawId++,
        harness: "antigravity",
        spec,
        ...(gateway ? { gateway } : {}),
      }),
    )
    .then(decodeEngineOpened);
}

type Slot = ReturnType<
  ReturnType<typeof createLocalAntigravityHost>["createSlot"]
>;
type TraceRow = {
  argv?: string[];
  pid?: number;
  method?: string;
  params?: Record<string, unknown>;
};

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agy-shared-test-"));
  roots.push(root);
  const profileRoot = join(root, "profiles");
  mkdirSync(profileRoot, { mode: 0o700 });
  const cli = join(root, "peer.cjs");
  writeFileSync(cli, `#!${realpathSync(process.execPath)}\n${workerFixture}`, {
    mode: 0o700,
  });
  const host = createLocalAntigravityHost({ cli, profileRoot });
  const owner = createAntigravityAccounts();
  return async (
    id: string,
    customize = (slot: Slot) => slot,
    accountId = id,
  ) => {
    const slot = host.createSlot(id);
    const email = `synthetic-${accountId}@example.test`;
    const configure = (rejectResume = false) =>
      writeFileSync(
        join(slot.home, "fixture.json"),
        JSON.stringify({ email, workspace: slot.workspace, rejectResume }),
      );
    configure();
    const view = await owner.adopt(accountId, customize(slot));
    const trace = () =>
      readFileSync(join(slot.home, "trace"), "utf8")
        .trimEnd()
        .split("\n")
        .map((row) => JSON.parse(row) as TraceRow);
    const calls = (method: string) =>
      trace().filter((row) => row.method === method);
    const children = () =>
      trace()
        .filter(({ argv }) => argv?.[0] === "acp")
        .map(({ pid }) => pid);
    return { view, trace, calls, children, configure, email, root };
  };
}

function runtimeOn(adapter: PromptableAdapter) {
  const store = new SessionLogStore(true);
  const runtime = new SessionRuntime(store);
  runtime.createSession(APP_ID, adapter);
  runtimes.push(runtime);
  return {
    runtime,
    log: () => store.open(APP_ID).rawEntries(),
    async release() {
      runtime.closeForTeardown(APP_ID);
      await runtime.releaseHarness(APP_ID);
    },
  };
}

function firstDelta(adapter: PromptableAdapter) {
  const delta = deferred<string>();
  const unsubscribe = adapter.subscribe((event) => {
    if (event.type !== "messageDelta") return;
    unsubscribe();
    delta.resolve(event.delta.text);
  });
  return delta.promise;
}

registerInProcessEngineFactory("scripted-peer", async () => ({
  info: {},
  snapshot: () => ({}),
  onItem() {},
  async command(name) {
    return name;
  },
  async dispose() {},
}));

test("runs and logs native ACP on the already dialed Worker beside another engine", async () => {
  const connection = shared();
  const { value: peer } = await openEngineChannel(
    connection,
    "scripted-peer",
    {},
    (_answer, channel) => ({
      value: channel,
      sink: { apply() {}, onLost() {} },
    }),
  );
  channels.add(peer);
  expect(await peer.command(1, "before", {})).toBe("before");
  const epoch = inProcessWorkerEpochForTests();
  expect(epoch).toBeDefined();
  const quiet = gate();
  let holdQuiet = false;
  const account = await fixture()("one", (slot) => ({
    ...slot,
    async confirmQuiet(limits) {
      const confirmed = await slot.confirmQuiet(limits);
      if (holdQuiet) await quiet.hold();
      return confirmed;
    },
  }));
  const before = account.trace();
  const count = inProcessWorkerServedMethodForTests;
  const openCount = count(ENGINE_METHODS.open);
  const commandCount = count(ENGINE_METHODS.command);
  const disposeCount = count(ENGINE_METHODS.dispose);

  const open = await composition();
  expect(account.trace()).toEqual(before);
  expect(inProcessWorkerEpochForTests()).toBe(epoch);
  expect(ensureInProcessWorker()).toBe(connection);
  expect(count(ENGINE_METHODS.open)).toBe(openCount);
  expect(inProcessWorkerEnginesForTests()).toBe(1);
  const { adapter } = await open(account.view, SELECT);
  expect(adapter.getBinding()).toEqual({
    provider: "antigravity",
    nativeId: NATIVE_ID,
  });
  expect(inProcessWorkerEnginesForTests()).toBe(2);
  expect(count(ENGINE_METHODS.open)).toBe(openCount + 1);

  const answer = gate();
  barriers.push(
    answerNextInProcessWorkerCallForTests(
      ENGINE_METHODS.command,
      async (payload, signal, real) => {
        const result = await real(payload, signal);
        await answer.hold();
        return result;
      },
    ),
  );
  const delta = firstDelta(adapter);
  const run = runtimeOn(adapter);
  const receipt = run.runtime.prompt(APP_ID, "  first 🧪\n");
  void receipt.catch(() => undefined);
  expect(await delta).toBe("🪶 ");
  await answer.entered;
  expect(receipt.settled).toBe(false);
  expect(run.log()).toMatchObject([
    { type: "run.started" },
    {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "  first 🧪\n" }],
    },
  ]);
  expect(await peer.command(2, "during", {})).toBe("during");
  answer.release();
  await receipt;
  expect(receipt.outcome).toMatchObject({ stopReason: "end" });
  expect(run.log()).toMatchObject([
    { type: "run.started" },
    { type: "message", role: "user" },
    {
      type: "message",
      role: "assistant",
      model: SELECT.model,
      stopReason: "end",
      content: [{ type: "text", text: "🪶 β!" }],
      usage: {
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheCreationTokens: 1,
      },
    },
    { type: "run.ended" },
  ]);
  expect(run.log()[2]).toHaveProperty("usage", {
    inputTokens: 7,
    outputTokens: 2,
    cacheReadTokens: 0,
    cacheCreationTokens: 1,
  });
  holdQuiet = true;
  const releasing = run.release();
  void releasing.catch(() => undefined);
  await quiet.entered;
  expect(inProcessWorkerEnginesForTests()).toBe(2);
  expect(count(ENGINE_METHODS.dispose)).toBe(disposeCount);
  expect(await peer.command(3, "during close", {})).toBe("during close");
  quiet.release();
  await releasing;
  expect(inProcessWorkerEnginesForTests()).toBe(1);
  expect(count(ENGINE_METHODS.command)).toBe(commandCount + 4);
  expect(count(ENGINE_METHODS.dispose)).toBe(disposeCount + 1);
  expect(account.calls("session/close")).toHaveLength(1);
  expect(await peer.command(4, "after", {})).toBe("after");
  await peer.dispose();
  expect(inProcessWorkerEnginesForTests()).toBe(0);
  expect(ensureInProcessWorker()).toBe(connection);
  expect(inProcessWorkerEpochForTests()).toBe(epoch);
});

test("admits only a matching unleased loan and spends it before a held account open", async () => {
  const connection = shared();
  const open = await composition();
  const account = await fixture()("one");
  const first = await open(account.view, SELECT);
  await first.adapter.dispose();

  const factory = gate();
  const originalOpen = vi.fn(
    async (...args: Parameters<typeof account.view.open>) => {
      await factory.hold();
      return account.view.open(...args);
    },
  );
  const view = { profileKey: account.view.profileKey, open: originalOpen };
  const options = { ...SELECT, resume: first.resume };
  const hold = holdOpen();
  const before = account.trace();
  const pending = open(view, options);
  options.model = "changed-model";
  options.effort = "changed-effort";
  options.resume = { profileKey: view.profileKey, sessionId: "changed-native" };
  view.profileKey = "00000000-0000-4000-8000-000000000000";
  view.open = vi.fn(() =>
    Promise.reject(new Error("synthetic-private-diagnostic")),
  );
  const { spec, gateway } = await hold.entered;
  expect(gateway).toBeUndefined();
  const selection = {
    profileKey: account.view.profileKey,
    ...SELECT,
    resume: first.resume,
  };
  expect(spec).toEqual({ openId: expect.any(String), selection });
  const { openId } = spec as { openId: string };
  const wireText = JSON.stringify(spec);
  for (const privateText of [
    account.root,
    account.email,
    "synthetic-private-diagnostic",
  ])
    expect(wireText).not.toContain(privateText);

  const bad = [
    selection,
    { selection },
    { openId: "unissued", selection },
    { openId, selection, home: account.root },
    { openId, selection: { ...selection, profileKey: "foreign-generation" } },
    { openId, selection: { ...selection, model: "wrong-model" } },
    { openId, selection: { ...selection, effort: "wrong-effort" } },
    { openId, selection: { profileKey: selection.profileKey, ...SELECT } },
    {
      openId,
      selection: {
        ...selection,
        resume: { ...first.resume, sessionId: "different" },
      },
    },
    {
      openId,
      selection: {
        ...selection,
        resume: { ...first.resume, profileKey: "different" },
      },
    },
    {
      openId,
      selection: {
        ...selection,
        resume: { ...first.resume, cwd: account.root },
      },
    },
    { openId, selection: { ...selection, resume: null } },
    { openId, selection: { ...selection, effort: [SELECT.effort] } },
  ];
  for (const invalid of bad)
    await expect(rawOpen(connection, invalid)).rejects.toHaveProperty(
      "message",
      INVALID,
    );
  await expect(
    rawOpen(connection, spec, {
      baseUrl: "http://127.0.0.1:1234",
      leaseToken: "fixture.lease.value",
    }),
  ).rejects.toHaveProperty("message", INVALID);
  expect(originalOpen).not.toHaveBeenCalled();
  expect(account.trace()).toEqual(before);

  hold.release();
  await factory.entered;
  await expect(rawOpen(connection, spec)).rejects.toHaveProperty(
    "message",
    INVALID,
  );
  expect(originalOpen).toHaveBeenCalledExactlyOnceWith({
    ...SELECT,
    resume: first.resume,
  });
  expect(view.open).not.toHaveBeenCalled();
  expect(account.trace()).toEqual(before);
  factory.release();
  const { adapter } = await pending;
  await adapter.dispose();
  const after = account.trace();
  await expect(rawOpen(connection, spec)).rejects.toHaveProperty(
    "message",
    INVALID,
  );

  const refused = deferred<EngineOpen>();
  barriers.push(
    answerNextInProcessWorkerCallForTests(
      ENGINE_METHODS.open,
      async (payload) => {
        refused.resolve(decodeEngineOpen(payload));
        throw new Error("synthetic-private-diagnostic");
      },
    ),
  );
  await expect(open(account.view, SELECT)).rejects.toHaveProperty(
    "message",
    OPEN_FAILED,
  );
  await expect(
    rawOpen(connection, (await refused.promise).spec),
  ).rejects.toHaveProperty("message", INVALID);
  expect(account.trace()).toEqual(after);
  expect(inProcessWorkerEnginesForTests()).toBe(0);
});

test("interleaves accounts, keeps exclusivity through close, and resumes only an issued same-generation handle", async () => {
  const connection = shared();
  const open = await composition();
  const slot = fixture();
  const probe = gate();
  const close = gate();
  let holdProbe = false;
  let holdClose = false;
  let noQuiet = false;
  const a = await slot("a", (slot) => ({
    ...slot,
    async exec(command) {
      if (holdProbe) {
        holdProbe = false;
        await probe.hold();
      }
      return slot.exec(command);
    },
    async confirmQuiet(limits) {
      const quiet = await slot.confirmQuiet(limits);
      if (holdClose) {
        holdClose = false;
        await close.hold();
      }
      return quiet;
    },
  }));
  const b = await slot("b", (slot) => ({
    ...slot,
    async confirmQuiet(limits) {
      return (await slot.confirmQuiet(limits)) && !noQuiet;
    },
  }));
  const dispatch = holdOpen();
  const aBefore = a.trace();
  const aOpening = open(a.view, SELECT);
  await dispatch.entered;
  const openedB = await open(b.view, SELECT);
  expect(a.trace()).toEqual(aBefore);
  holdProbe = true;
  dispatch.release();
  await probe.entered;
  await expect(open(a.view, SELECT)).rejects.toHaveProperty(
    "message",
    OPEN_FAILED,
  );
  expect(a.trace()).toEqual(aBefore);
  probe.release();
  const openedA = await aOpening;
  expect(ensureInProcessWorker()).toBe(connection);
  expect(inProcessWorkerEnginesForTests()).toBe(2);
  expect(openedA.resume.sessionId).toBe(openedB.resume.sessionId);
  expect(openedA.resume.profileKey).not.toBe(openedB.resume.profileKey);
  expect(Object.isFrozen(openedA.resume)).toBe(true);
  await expect(open(a.view, SELECT)).rejects.toHaveProperty(
    "message",
    OPEN_FAILED,
  );
  await expect(
    Promise.all([
      openedA.adapter.prompt("A first"),
      openedB.adapter.prompt("B first"),
    ]),
  ).resolves.toEqual([{ stopReason: "end" }, { stopReason: "end" }]);
  const prompts = (account: typeof a) =>
    account.calls("session/prompt").map(({ params }) => params?.prompt);
  expect(prompts(a)).toEqual([[{ type: "text", text: "A first" }]]);
  expect(prompts(b)).toEqual([[{ type: "text", text: "B first" }]]);

  holdClose = true;
  const closing = Promise.resolve(openedA.adapter.dispose());
  void closing.catch(() => undefined);
  await close.entered;
  await expect(open(a.view, SELECT)).rejects.toHaveProperty(
    "message",
    OPEN_FAILED,
  );
  await expect(openedB.adapter.prompt("B while A closes")).resolves.toEqual({
    stopReason: "end",
  });
  close.release();
  await closing;

  const beforeInvalid = a.trace();
  const count = inProcessWorkerServedMethodForTests(ENGINE_METHODS.open);
  const malformed = [
    { ...SELECT, resume: openedB.resume },
    { ...SELECT, resume: { ...openedA.resume } },
    { ...SELECT, resume: { ...openedA.resume, sessionId: "invented" } },
    { ...SELECT, resume: undefined },
    { ...SELECT, [Symbol("field")]: true },
    { ...SELECT, profileKey: b.view.profileKey },
    { ...SELECT, signal: new AbortController().signal },
    { model: SELECT.model },
    { ...SELECT, effort: null },
  ];
  for (const options of malformed)
    await expect(open(a.view, options as typeof SELECT)).rejects.toHaveProperty(
      "message",
      INVALID,
    );
  expect(inProcessWorkerServedMethodForTests(ENGINE_METHODS.open)).toBe(count);
  expect(a.trace()).toEqual(beforeInvalid);

  const reopened = await open(a.view, { ...SELECT, resume: openedA.resume });
  expect(reopened.resume).toEqual(openedA.resume);
  expect(new Set(a.children()).size).toBe(2);
  expect(a.calls("session/new")).toHaveLength(1);
  expect(a.calls("session/resume")).toMatchObject([
    { params: { sessionId: NATIVE_ID } },
  ]);
  expect(prompts(a)).toEqual([[{ type: "text", text: "A first" }]]);
  await reopened.adapter.dispose();
  a.configure(true);
  await expect(
    open(a.view, { ...SELECT, resume: openedA.resume }),
  ).rejects.toHaveProperty("message", OPEN_FAILED);
  expect(a.calls("session/resume")).toHaveLength(2);
  expect(a.calls("session/new")).toHaveLength(1);
  a.view.disconnect();
  const replacement = await slot("fresh", undefined, "a");
  const retiredTrace = a.trace();
  const replacementTrace = replacement.trace();
  await expect(
    open(a.view, { ...SELECT, resume: openedA.resume }),
  ).rejects.toHaveProperty("message", OPEN_FAILED);
  await expect(
    open(replacement.view, { ...SELECT, resume: openedA.resume }),
  ).rejects.toHaveProperty("message", INVALID);
  expect(a.trace()).toEqual(retiredTrace);
  expect(replacement.trace()).toEqual(replacementTrace);

  noQuiet = true;
  await expect(openedB.adapter.dispose()).rejects.toHaveProperty(
    "message",
    NO_QUIET,
  );
  const fencedTrace = b.trace();
  expect(b.calls("session/close")).toHaveLength(1);
  await expect(
    open(b.view, { ...SELECT, resume: openedB.resume }),
  ).rejects.toHaveProperty("message", OPEN_FAILED);
  expect(b.trace()).toEqual(fencedTrace);
  const fresh = await open(replacement.view, SELECT);
  await expect(fresh.adapter.prompt("new generation")).resolves.toEqual({
    stopReason: "end",
  });
  await fresh.adapter.dispose();
  expect(inProcessWorkerEnginesForTests()).toBe(0);
});

test.each(["same-generation getter", "foreign-generation property"])(
  "rejects an inherited resume (%s) before dispatch or account work",
  async (kind) => {
    shared();
    const open = await composition();
    const slot = fixture();
    const account = await slot("origin");
    const first = await open(account.view, SELECT);
    await first.adapter.dispose();
    const readResume = vi.fn(() => first.resume);
    class Selection {
      model = SELECT.model;
      effort = SELECT.effort;
      get resume() {
        return readResume();
      }
    }
    const getter = kind === "same-generation getter";
    const target = getter ? account : await slot("foreign");
    const selection = getter
      ? new Selection()
      : Object.setPrototypeOf({ ...SELECT }, { resume: first.resume });
    const trace = target.trace();
    const count = inProcessWorkerServedMethodForTests(ENGINE_METHODS.open);
    const [result] = await Promise.allSettled([open(target.view, selection)]);
    expect(readResume).not.toHaveBeenCalled();
    expect(inProcessWorkerServedMethodForTests(ENGINE_METHODS.open)).toBe(
      count,
    );
    expect(target.trace()).toEqual(trace);
    expect(result).toMatchObject({
      status: "rejected",
      reason: { message: INVALID },
    });
  },
);

test("expires an unclaimed loan on connection end before either epoch can dispatch it", async () => {
  const old = shared();
  const open = await composition();
  const account = await fixture()("one");
  const before = account.trace();
  const held = holdOpen();
  const pending = open(account.view, SELECT);
  const { spec } = await held.entered;
  const quiescent = inProcessWorkerQuiescentForTests();
  const oldEpoch = inProcessWorkerEpochForTests();
  old.end("synthetic loss before dispatch");

  const next = shared();
  expect(next).not.toBe(old);
  await expect(rawOpen(next, spec)).rejects.toHaveProperty("message", INVALID);
  expect(inProcessWorkerEpochForTests()).not.toBe(oldEpoch);
  expect(account.trace()).toEqual(before);
  // The old sent request cannot reject until its held handler settles.
  held.release();
  await expect(pending).rejects.toHaveProperty("message", OPEN_FAILED);
  await quiescent;
  expect(account.trace()).toEqual(before);
  await expect(rawOpen(next, spec)).rejects.toHaveProperty("message", INVALID);
  expect(inProcessWorkerEnginesForTests()).toBe(0);
});

test("disposes a late startup once and blocks the next epoch until the owner releases it", async () => {
  const old = shared();
  const open = await composition();
  const probe = gate();
  let holdProbe = false;
  const account = await fixture()("startup", (slot) => ({
    ...slot,
    async exec(command) {
      if (holdProbe) {
        holdProbe = false;
        await probe.hold();
      }
      return slot.exec(command);
    },
  }));
  holdProbe = true;
  const held = holdOpen();
  const pending = open(account.view, SELECT);
  const { spec } = await held.entered;
  held.release();
  await probe.entered;
  expect(inProcessWorkerEnginesForTests()).toBe(1);
  const before = account.trace();
  const quiescent = inProcessWorkerQuiescentForTests();
  old.end("synthetic loss during startup");
  const refused = open(account.view, SELECT);
  const next = shared();
  expect(next).not.toBe(old);
  await expect(refused).rejects.toHaveProperty("message", OPEN_FAILED);
  await expect(rawOpen(next, spec)).rejects.toHaveProperty("message", INVALID);
  expect(account.trace()).toEqual(before);
  probe.release();
  await expect(pending).rejects.toHaveProperty("message", OPEN_FAILED);
  await quiescent;
  expect(account.children()).toHaveLength(1);
  expect(account.calls("session/close")).toHaveLength(1);
  expect(account.calls("session/prompt")).toEqual([]);
  expect(await account.view.status()).toBe("connected");
  const fresh = await open(account.view, SELECT);
  await fresh.adapter.dispose();
  expect(account.calls("session/close")).toHaveLength(2);
  expect(inProcessWorkerEnginesForTests()).toBe(0);
});

test("loss during a partial turn logs one failure and never reports a positive close", async () => {
  const old = shared();
  const open = await composition();
  const quiet = gate();
  let holdQuiet = false;
  const account = await fixture()("active", (slot) => ({
    ...slot,
    async confirmQuiet(limits) {
      const result = await slot.confirmQuiet(limits);
      if (holdQuiet) {
        holdQuiet = false;
        await quiet.hold();
      }
      return result;
    },
  }));
  const { adapter, resume } = await open(account.view, SELECT);
  const run = runtimeOn(adapter);
  const completed = vi.fn();
  adapter.subscribe((event) => {
    if (event.type === "runCompleted") completed(event);
  });
  const delta = firstDelta(adapter);
  const receipt = run.runtime.prompt(APP_ID, "hold");
  void receipt.catch(() => undefined);
  expect(await delta).toBe("partial");
  const quiescent = inProcessWorkerQuiescentForTests();
  holdQuiet = true;
  old.end("synthetic loss during a prompt");
  await quiet.entered;
  await expect(receipt).rejects.toHaveProperty("message", LOST);
  expect(receipt.outcome).toMatchObject({
    stopReason: "error",
    abortRequested: false,
  });
  await expect(adapter.dispose()).rejects.toHaveProperty("message", NO_QUIET);
  const refused = open(account.view, { ...SELECT, resume });
  const next = shared();
  expect(next).not.toBe(old);
  await expect(refused).rejects.toHaveProperty("message", OPEN_FAILED);
  expect(account.calls("session/prompt")).toHaveLength(1);
  expect(account.calls("session/cancel")).toHaveLength(1);
  expect(account.calls("session/close")).toHaveLength(1);
  quiet.release();
  await quiescent;
  expect(completed).toHaveBeenCalledTimes(1);
  expect(run.log()).toMatchObject([
    { type: "run.started" },
    { type: "message", role: "user" },
    {
      type: "message",
      role: "assistant",
      stopReason: "error",
      content: [{ type: "text", text: "partial" }],
    },
    { type: "run.ended" },
  ]);
  expect(await account.view.status()).toBe("connected");
  const reopened = await open(account.view, { ...SELECT, resume });
  expect(account.calls("session/new")).toHaveLength(1);
  expect(account.calls("session/resume")).toMatchObject([
    { params: { sessionId: NATIVE_ID } },
  ]);
  expect(account.calls("session/prompt")).toHaveLength(1);
  await reopened.adapter.dispose();
  expect(inProcessWorkerEnginesForTests()).toBe(0);
});
