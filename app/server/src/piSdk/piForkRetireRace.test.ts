import assert from "node:assert/strict";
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
import { dirname, join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";
import type { PiEngineOpened, PiEngineOpenSpec } from "./piEngineHost.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-fork-retire-race-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
await seedLegacyDefaultAccounts();
await import("../hub.ts");
const {
  createForkTestWorktree,
  FORK_RETIRE_OPTIONS,
  assertForkRetirementRefused,
} = await import("../test/forkWorktree.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { getWorktree, linkSessionToWorktree, worktreeIdForSession } =
  await import("../db/worktreeStore.ts");
const { prepareFork } = await import("../harnesses/fork.ts");
const { SessionLogStore } = await import("../session/log/index.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const { canonicalPiSessionPath } = await import("../sessionStorage.ts");
const { retireWorktree } = await import("../worktreeRemoval.ts");
const { CheckoutEdgeChangedError } = await import("../worktrees/sessionCwd.ts");
const { openPiEngine } = await import("./piEngineHost.ts");
const { piStore } = await import("./piStore.ts");

afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const anchor = "native-assistant";
function parent(id: string, cwd: string, worktreeId?: string): string {
  const file = canonicalPiSessionPath(id);
  mkdirSync(dirname(file), { recursive: true });
  const timestamp = new Date().toISOString();
  const native = [
    { type: "session", version: 3, id, timestamp, cwd },
    {
      type: "message",
      id: "native-user",
      parentId: null,
      timestamp,
      message: { role: "user", content: "fork here", timestamp: Date.now() },
    },
    {
      type: "message",
      id: anchor,
      parentId: "native-user",
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        timestamp: Date.now(),
      },
    },
  ];
  writeFileSync(
    file,
    native.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  sessionStore.upsert({ id, harness: "pi", agentType: "developer" });
  if (worktreeId) linkSessionToWorktree(id, worktreeId);
  return file;
}

/** Keep the native host and SessionManager real and stub provider startup. */
function installOfflineEngine(beforeOpen?: () => Promise<void>) {
  const internals = piStore as unknown as {
    openEngine(spec: PiEngineOpenSpec): Promise<PiEngineOpened>;
    track(
      kind: string,
      opened: PiEngineOpened,
    ): { sessionId: string; sessionFile?: string };
  };
  const engineCwds: string[] = [];
  const open = vi
    .spyOn(internals, "openEngine")
    .mockImplementation(async (spec) => {
      // piStore has already consumed its checkout check by this point.
      await beforeOpen?.();
      return openPiEngine(
        spec,
        {} as never,
        async (_spec, _ctx, { sm, cwd }) => {
          engineCwds.push(cwd);
          return {
            session: {
              sessionId: sm.getSessionId(),
              get sessionFile() {
                return sm.getSessionFile();
              },
              sessionManager: sm,
              subscribe: () => () => {},
            } as never,
            notices: [],
          };
        },
      );
    });
  vi.spyOn(internals, "track").mockImplementation((_kind, { info }) => info);
  return { open, engineCwds };
}

test("retirement refuses while pi is opening the native fork, then succeeds after its link", async () => {
  const repo = join(tmp, "retirement-fixture");
  mkdirSync(repo);
  const worktree = await createForkTestWorktree(repo);
  const id = "pi-race-parent";
  const file = parent(id, worktree.path, worktree.id);
  const source = readFileSync(file);
  const log = new SessionLogStore().open(id);
  const turn = log.append({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    createdAt: new Date().toISOString(),
    stopReason: "end",
    providerMessageId: anchor,
  });
  const duringRetirement: Awaited<ReturnType<typeof retireWorktree>>[] = [];
  const { engineCwds } = installOfflineEngine(async () => {
    duringRetirement.push(
      await retireWorktree(worktree.id, FORK_RETIRE_OPTIONS),
    );
  });
  const prepared = prepareFork("pi", {
    id,
    file,
    kind: "developer",
    entryId: turn.id,
    position: "at",
    anchors: sessionRuntime.forkAnchors(id, turn.id),
  });
  assert.ok("fork" in prepared, JSON.stringify(prepared));
  const child = await prepared.fork();
  assert.equal(duringRetirement.length, 1);
  assertForkRetirementRefused(duringRetirement[0]);
  assert.equal(getWorktree(worktree.id)?.status, "active");
  assert.equal(existsSync(worktree.path), true);
  assert.equal(worktreeIdForSession(child.sessionId), worktree.id);
  assert.deepEqual(engineCwds, [worktree.path]);
  assert.equal(child.sessionFile, canonicalPiSessionPath(child.sessionId));
  const header = JSON.parse(
    readFileSync(child.sessionFile, "utf8").split("\n")[0]!,
  ) as { cwd: string };
  assert.equal(header.cwd, worktree.path);
  assert.deepEqual(readFileSync(file), source);
  assert.equal(
    (await retireWorktree(worktree.id, FORK_RETIRE_OPTIONS)).status,
    "retired",
  );
  assert.equal(existsSync(worktree.path), false);
});

const checkedEdge = "main:absent-fixture-project";
const forkAt = (file: string, expectedWorktreeId: string | undefined) =>
  piStore.forkSession("developer", file, anchor, "at", "app-assistant", {
    expectedWorktreeId,
  });

test.each([
  { name: "replaced", actual: checkedEdge, expected: "wt-wrong" },
  { name: "new", actual: checkedEdge, expected: undefined },
  { name: "lost", actual: undefined, expected: checkedEdge },
])(
  "the pi store refuses a $name expected edge before opening or writing a native fork",
  async ({ name, actual, expected }) => {
    const file = parent(`pi-edge-${name}`, tmp, actual);
    const { open } = installOfflineEngine();
    const files = () =>
      readdirSync(join(tmp, "data"), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".jsonl"))
        .sort();
    const before = files();
    await assert.rejects(forkAt(file, expected), CheckoutEdgeChangedError);
    assert.equal(open.mock.calls.length, 0);
    assert.deepEqual(files(), before);
  },
);

test("the pi store writes a native fork when the expected edge matches", async () => {
  const file = parent("pi-edge-match", tmp, checkedEdge);
  const { open } = installOfflineEngine();
  const child = await forkAt(file, checkedEdge);
  assert.equal(open.mock.calls.length, 1);
  assert.equal(child.sessionFile, canonicalPiSessionPath(child.sessionId));
  assert.equal(existsSync(child.sessionFile), true);
});
