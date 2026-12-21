import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { buildRealClaudeSdkSeam } from "./sdkSeam.ts";

const tmp = mkdtempSync(join(tmpdir(), "claude-sdk-fork-retire-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
const profile = "cp_fork_fixture";
const otherProfile = "cp_other_fixture";
const profileDir = join(tmp, "data", "credential-profiles");
mkdirSync(profileDir, { recursive: true });
writeFileSync(
  join(profileDir, "profiles.json"),
  JSON.stringify(
    [profile, otherProfile].map((id) => ({
      id,
      name: id,
      provider: "claude",
      enterprise: true,
      createdAt: 1,
      updatedAt: 1,
    })),
  ),
);

const { CWD, DATA_DIR } = await import("../config.ts");
assert.equal(CWD, tmp);
assert.equal(DATA_DIR, join(tmp, "data"));
const {
  createForkTestWorktree,
  FORK_RETIRE_OPTIONS,
  assertForkRetirementRefused,
} = await import("../test/forkWorktree.ts");
const { installClaudeStateBuilder } =
  await import("../test/claudeSdkSession.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { getWorktree, linkSessionToWorktree, worktreeIdForSession } =
  await import("../db/worktreeStore.ts");
const { prepareFork } = await import("../harnesses/fork.ts");
const { SessionLogStore } = await import("../session/log/index.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { reserveWorktreeForRemoval } =
  await import("../session/sessionRunLease.ts");
const { CLAUDE_SDK_STORE_DIR } = await import("../sessionStorage.ts");
const { retireWorktree } = await import("../worktreeRemoval.ts");
const { readClaudeSdkRecordMeta, writeClaudeSdkRecord } =
  await import("./claudeSdkRecords.ts");
const { claudeSdkStore } = await import("./claudeSdkStore.ts");
const { claudeProfileSessionStore } = await import("./profileSessionStore.ts");
installClaudeStateBuilder(claudeSdkStore);

const real = await buildRealClaudeSdkSeam();
const nativeFork = real.forkSession!;
const nativeDelete = real.deleteSession!;
type Store = ReturnType<typeof claudeProfileSessionStore>;
type Key = Parameters<Store["load"]>[0];

function observeNativeStore(beforeFirstAppend?: () => Promise<void>) {
  const loads: Key[] = [];
  const appends: Key[] = [];
  const deletes: Key[] = [];
  claudeSdkStore.setSeam(async () => ({
    query: () => {
      throw new Error("This test may only read and fork local transcripts");
    },
    forkSession: (id, opts) => {
      const store = opts.sessionStore as Store;
      return nativeFork(id, {
        ...opts,
        sessionStore: {
          ...store,
          async load(key: Key) {
            loads.push(key);
            return store.load(key);
          },
          async append(key: Key, entries: Parameters<Store["append"]>[1]) {
            appends.push(key);
            if (appends.length === 1) await beforeFirstAppend?.();
            await store.append(key, entries);
          },
        },
      });
    },
    deleteSession: (id, opts) => {
      const store = opts.sessionStore as Store;
      return nativeDelete(id, {
        ...opts,
        sessionStore: {
          ...store,
          async delete(key: Key) {
            deletes.push(key);
            await store.delete(key);
          },
        },
      });
    },
  }));
  return { loads, appends, deletes };
}

/** Ask the real SDK what project key it uses; do not copy its path encoding. */
async function sdkProjectKey(dir: string): Promise<string> {
  let requested: string | undefined;
  await assert.rejects(
    nativeFork(randomUUID(), {
      dir,
      sessionStore: {
        async load(key: Key) {
          requested = key.projectKey;
          return null;
        },
      },
    }),
    /not found/,
  );
  assert.ok(requested);
  return requested;
}

function nativeFiles(account: string): string[] {
  const { root } = claudeProfileSessionStore(account);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .sort();
}

function transcript(account: string, key: Key): string {
  return join(
    claudeProfileSessionStore(account).root,
    "projects",
    key.projectKey,
    `${key.sessionId}.jsonl`,
  );
}

const digest = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const appRows = () =>
  sessionStore
    .list({ scopes: "all", includeDeleted: true })
    .map(({ id }) => id)
    .sort();
const liveRows = () =>
  claudeSdkStore
    .list()
    .map(({ id }) => id)
    .sort();
const records = () => readdirSync(CLAUDE_SDK_STORE_DIR).sort();

async function parent(cwd: string, worktreeId?: string) {
  const id = randomUUID();
  const providerSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const anchor = randomUUID();
  const userUuid = randomUUID();
  const userText = "synthetic prompt";
  const content = [{ type: "text" as const, text: "synthetic answer" }];
  const nativeCommon = {
    sessionId: providerSessionId,
    timestamp,
    cwd,
    isSidechain: false,
    version: "2.1.0",
    userType: "external",
  };
  const native = [
    {
      ...nativeCommon,
      type: "user",
      uuid: userUuid,
      parentUuid: null,
      message: { role: "user", content: userText },
    },
    {
      ...nativeCommon,
      type: "assistant",
      uuid: anchor,
      parentUuid: userUuid,
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content,
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 2 },
      },
    },
  ];
  const log = new SessionLogStore().open(id);
  log.append({
    type: "message",
    role: "user",
    content: [{ type: "text", text: userText }],
    createdAt: timestamp,
    origin: { kind: "human" },
    providerMessageId: userUuid,
  });
  const entry = log.append({
    type: "message",
    role: "assistant",
    content,
    createdAt: timestamp,
    stopReason: "end",
    providerMessageId: anchor,
  });
  sessionStore.upsert({
    id,
    harness: "claude-sdk",
    agentType: "developer",
    credentialProfileId: profile,
  });
  if (worktreeId) linkSessionToWorktree(id, worktreeId);
  writeClaudeSdkRecord(
    CLAUDE_SDK_STORE_DIR,
    {
      id,
      title: "Synthetic parent",
      providerSessionId,
      agentType: "developer",
      cwd,
      credentialProfileId: profile,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    log.clientTimeline(),
    undefined,
  );
  const fork = async () => {
    const prepared = prepareFork("claude-sdk", {
      id,
      kind: "developer",
      file: "",
      entryId: entry.id,
      position: "at",
      anchors: sessionRuntime.forkAnchors(id, entry.id),
    });
    assert.ok("fork" in prepared, JSON.stringify(prepared));
    const live = await prepared.fork();
    const child = claudeSdkStore.get(live.sessionId);
    assert.ok(child, "a successful fork is resident");
    return child;
  };
  return {
    id,
    anchor,
    entryId: entry.id,
    providerSessionId,
    fork,
    async seed(dir: string, account = profile) {
      const projectKey = await sdkProjectKey(dir);
      await claudeProfileSessionStore(account).append(
        { projectKey, sessionId: providerSessionId },
        native,
      );
      return transcript(account, { projectKey, sessionId: providerSessionId });
    },
  };
}

async function fixtureWorktree() {
  return createForkTestWorktree(mkdtempSync(join(tmp, "checkout-")));
}

afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("an already removed Claude checkout forks to the app cwd and its native project key", async () => {
  const wt = await fixtureWorktree();
  const source = await parent(wt.path, wt.id);
  const oldKey = await sdkProjectKey(wt.path);
  const nativeParent = await source.seed(wt.path);
  const parentHash = digest(nativeParent);
  const parentRecord = join(CLAUDE_SDK_STORE_DIR, `${source.id}.json`);
  const parentLog = join(CLAUDE_SDK_STORE_DIR, `${source.id}.entries.jsonl`);
  const appHashes = [digest(parentRecord), digest(parentLog)];
  assert.equal(
    (await retireWorktree(wt.id, FORK_RETIRE_OPTIONS)).status,
    "retired",
  );
  assert.equal(existsSync(wt.path), false);
  const trace = observeNativeStore();
  const before = appRows();
  const child = await source.fork();
  const meta = readClaudeSdkRecordMeta(CLAUDE_SDK_STORE_DIR, child.id)?.meta;
  assert.ok(meta?.providerSessionId);
  assert.deepEqual(appRows(), [...before, child.id].sort());
  assert.equal(worktreeIdForSession(child.id), undefined);
  assert.equal(child.cwd, CWD);
  assert.equal(meta.cwd, CWD);
  const projectKey = await sdkProjectKey(CWD);
  const childKey = { projectKey, sessionId: meta.providerSessionId };
  const childFile = transcript(profile, childKey);
  assert.equal(trace.loads[0]?.projectKey, projectKey);
  assert.deepEqual(trace.appends, [childKey]);
  assert.equal(existsSync(childFile), true);
  assert.equal(
    existsSync(transcript(profile, { ...childKey, projectKey: oldKey })),
    false,
  );

  await claudeSdkStore.releaseForSwitch(child.id, () => {});
  assert.equal(claudeSdkStore.get(child.id), undefined);
  const reopened = claudeSdkStore.acquire(child.id, {
    cwd: join(tmp, "other-launch-dir"),
  });
  assert.notEqual(reopened, child);
  assert.equal(reopened.cwd, CWD);
  assert.equal(
    readClaudeSdkRecordMeta(CLAUDE_SDK_STORE_DIR, child.id)?.meta.cwd,
    CWD,
  );

  const lines = readFileSync(childFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { uuid?: string; type: string });
  const target = lines.findLast((line) => line.type === "assistant")?.uuid;
  assert.ok(target);
  assert.notEqual(target, source.anchor);
  const store = claudeProfileSessionStore(profile);
  const nativeLoads: Key[] = [];
  const checked = await nativeFork(childKey.sessionId, {
    dir: CWD,
    upToMessageId: target,
    sessionStore: {
      ...store,
      async load(key: Key) {
        nativeLoads.push(key);
        return store.load(key);
      },
    },
  });
  assert.notEqual(checked.sessionId, childKey.sessionId);
  assert.deepEqual(nativeLoads, [childKey]);
  const inherited = reopened
    .toRecord()
    .entries.find(
      (entry) => entry.type === "message" && entry.role === "assistant",
    );
  assert.ok(inherited);
  assert.deepEqual(
    prepareFork("claude-sdk", {
      id: child.id,
      kind: "developer",
      file: "",
      entryId: inherited.id,
      position: "at",
      anchors: sessionRuntime.forkAnchors(child.id, inherited.id),
    }),
    {
      refusal:
        "Failed to fork session: this message has no provider anchor to branch from.",
    },
  );
  assert.equal(digest(nativeParent), parentHash);
  assert.deepEqual([digest(parentRecord), digest(parentLog)], appHashes);
  assert.equal(worktreeIdForSession(source.id), wt.id);
});

test("retirement refuses at Claude's native append, then succeeds after the child links", async () => {
  const wt = await fixtureWorktree();
  const source = await parent(wt.path, wt.id);
  const nativeParent = await source.seed(wt.path);
  const parentHash = digest(nativeParent);
  const retirements: Awaited<ReturnType<typeof retireWorktree>>[] = [];
  observeNativeStore(async () => {
    retirements.push(await retireWorktree(wt.id, FORK_RETIRE_OPTIONS));
  });
  const child = await source.fork();
  assert.equal(retirements.length, 1);
  assertForkRetirementRefused(retirements[0]);
  assert.equal(getWorktree(wt.id)?.status, "active");
  assert.equal(existsSync(wt.path), true);
  assert.equal(worktreeIdForSession(child.sessionId), wt.id);
  assert.equal(child.cwd, wt.path);
  assert.equal(
    readClaudeSdkRecordMeta(CLAUDE_SDK_STORE_DIR, child.sessionId)?.meta.cwd,
    wt.path,
  );
  assert.equal(digest(nativeParent), parentHash);
  assert.equal(
    (await retireWorktree(wt.id, FORK_RETIRE_OPTIONS)).status,
    "retired",
  );
  assert.equal(existsSync(wt.path), false);
});

for (const removed of [true, false]) {
  test(`pre-registration failure compensates the native child of a ${removed ? "removed" : "live"} Claude checkout and permits retry`, async () => {
    const wt = await fixtureWorktree();
    const source = await parent(wt.path, wt.id);
    const nativeParent = await source.seed(wt.path);
    const parentHash = digest(nativeParent);
    if (removed)
      assert.equal(
        (await retireWorktree(wt.id, FORK_RETIRE_OPTIONS)).status,
        "retired",
      );
    const trace = observeNativeStore();
    const filesBefore = nativeFiles(profile);
    const rowsBefore = appRows();
    const liveBefore = liveRows();
    const recordsBefore = records();
    const fail = new Error("injected log-copy failure");
    const copy = vi
      .spyOn(sessionRuntime, "forkLog")
      .mockImplementationOnce(() => {
        throw fail;
      });
    await assert.rejects(source.fork(), fail);
    assert.equal(copy.mock.calls.length, 1);
    assert.equal(trace.appends.length, 1);
    assert.deepEqual(
      trace.deletes,
      trace.appends,
      "compensation must use the destination key and child id",
    );
    assert.deepEqual(nativeFiles(profile), filesBefore);
    assert.deepEqual(appRows(), rowsBefore);
    assert.deepEqual(liveRows(), liveBefore);
    assert.deepEqual(records(), recordsBefore);
    assert.equal(digest(nativeParent), parentHash);
    if (!removed) {
      assert.equal(existsSync(wt.path), true);
      const release = reserveWorktreeForRemoval(wt.id, "test removal");
      assert.ok(release);
      release();
    }
    const child = await source.fork();
    assert.equal(
      worktreeIdForSession(child.sessionId),
      removed ? undefined : wt.id,
    );
    if (!removed)
      assert.equal(
        (await retireWorktree(wt.id, FORK_RETIRE_OPTIONS)).status,
        "retired",
      );
  });
}

test("Claude loads a unique stale source key and writes only the resolved destination", async () => {
  const wt = await fixtureWorktree();
  const staleCwd = mkdtempSync(join(tmp, "previous-cwd-"));
  const source = await parent(staleCwd, wt.id);
  const nativeParent = await source.seed(staleCwd);
  const hash = digest(nativeParent);
  const trace = observeNativeStore();
  const child = await source.fork();
  const meta = readClaudeSdkRecordMeta(
    CLAUDE_SDK_STORE_DIR,
    child.sessionId,
  )?.meta;
  const key = await sdkProjectKey(wt.path);
  assert.equal(child.cwd, wt.path);
  assert.equal(trace.loads[0]?.projectKey, key);
  assert.deepEqual(trace.appends, [
    { projectKey: key, sessionId: meta?.providerSessionId },
  ]);
  assert.equal(digest(nativeParent), hash);
  assert.equal(
    (await retireWorktree(wt.id, FORK_RETIRE_OPTIONS)).status,
    "retired",
  );
});

test("Claude prefers the SDK-requested source key even if a stale duplicate exists", async () => {
  const source = await parent(CWD);
  await source.seed(CWD);
  const stale = await source.seed(mkdtempSync(join(tmp, "stale-copy-")));
  // The stale copy cannot provide the requested anchor.
  writeFileSync(stale, '{"type":"fixture-duplicate"}\n');
  const trace = observeNativeStore();
  const child = await source.fork();
  assert.equal(child.cwd, CWD);
  assert.equal(trace.appends[0]?.projectKey, await sdkProjectKey(CWD));
});

for (const problem of [
  "ambiguous",
  "missing",
  "outside bound profile",
] as const) {
  test(`Claude refuses a source transcript that is ${problem} without creating a child`, async () => {
    const source = await parent(CWD);
    const original =
      problem === "outside bound profile" ? await source.seed(CWD) : undefined;
    const hash = original && digest(original);
    if (problem === "ambiguous") {
      await source.seed(mkdtempSync(join(tmp, "first-copy-")));
      await source.seed(mkdtempSync(join(tmp, "second-copy-")));
    }
    const fileSets = () => [nativeFiles(profile), nativeFiles(otherProfile)];
    const filesBefore = fileSets();
    const rowsBefore = appRows();
    const liveBefore = liveRows();
    const recordsBefore = records();
    const trace = observeNativeStore();
    const run = original
      ? () =>
          claudeSdkStore.forkSession(source.id, {
            anchor: source.anchor,
            keepThroughEntryId: source.entryId,
            forkOrigin: { harness: "claude-sdk", parentSessionId: source.id },
            binding: {
              nativeSessionId: source.providerSessionId,
              credentialProfileId: otherProfile,
            },
          })
      : source.fork;
    await assert.rejects(run, /not found|ambiguous/i);
    assert.equal(trace.loads.length, 1);
    assert.deepEqual(trace.appends, []);
    assert.deepEqual(fileSets(), filesBefore);
    assert.deepEqual(appRows(), rowsBefore);
    assert.deepEqual(liveRows(), liveBefore);
    assert.deepEqual(records(), recordsBefore);
    if (original) assert.equal(digest(original), hash);
  });
}
