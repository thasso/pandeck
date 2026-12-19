/**
 * C1-T2: a pi fork of a session whose worktree was removed starts unlinked
 * (`harnesses/fork.ts`, which passes `unlinked`), so it must also RUN outside
 * that checkout. The real
 * store fork and engine host resolve the cwd here; only provider construction
 * is stubbed. The engine starts in the app CWD and the child's native header
 * records it, so a reopen without an edge does not land in the dead folder.
 *
 * Run: pnpm --filter @assistant/server test src/piSdk/piForkRemovedWorktree.test.ts
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

const tmp = mkdtempSync(join(tmpdir(), "pi-fork-removed-worktree-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

await import("../hub.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const worktreeStore = await import("../db/worktreeStore.ts");
const { piStore } = await import("./piStore.ts");
const { canonicalPiSessionPath } = await import("../sessionStorage.ts");
const { CWD } = await import("../config.ts");
const { openPiEngine } = await import("./piEngineHost.ts");

type PiEngineOpenSpec = import("./piEngineHost.ts").PiEngineOpenSpec;
type PiEngineOpened = import("./piEngineHost.ts").PiEngineOpened;

interface StoreInternals {
  openEngine: (spec: PiEngineOpenSpec) => Promise<PiEngineOpened>;
  track: (
    _kind: string,
    opened: PiEngineOpened,
  ) => { sessionId: string; sessionFile?: string };
}

await seedLegacyDefaultAccounts();

test("C1-T2: a pi fork of a removed worktree's session runs in the app CWD", async () => {
  const parentId = "removed-wt-parent";
  const entryId = "removed-wt-entry";
  const assistantEntryId = "removed-wt-assistant";
  // The checkout the parent ran in; removal deleted the folder.
  const deadCheckout = join(tmp, "removed-checkout");
  worktreeStore.insertWorktree({
    id: "wt-t2",
    projectId: "proj",
    mainRepoRoot: join(tmp, "main"),
    path: deadCheckout,
    branch: "wt-t2",
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
  });
  const parentFile = canonicalPiSessionPath(parentId);
  mkdirSync(dirname(parentFile), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    parentFile,
    [
      {
        type: "session",
        version: 3,
        id: parentId,
        timestamp: now,
        cwd: deadCheckout,
      },
      {
        type: "message",
        id: entryId,
        parentId: null,
        timestamp: now,
        message: { role: "user", content: "fork here", timestamp: Date.now() },
      },
      {
        type: "message",
        id: assistantEntryId,
        parentId: entryId,
        timestamp: now,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "forkable" }],
          timestamp: Date.now(),
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
  sessionStore.upsert({ id: parentId, harness: "pi", agentType: "developer" });
  // Linked while active; removal keeps the edge and admits no new one.
  worktreeStore.linkSessionToWorktree(parentId, "wt-t2");
  worktreeStore.markWorktreeRemovedForTests("wt-t2");

  const internals = piStore as unknown as StoreInternals;
  const originalOpenEngine = internals.openEngine;
  const originalTrack = internals.track;
  const resolved: string[] = [];
  const headers: (string | undefined)[] = [];
  internals.openEngine = (spec) =>
    openPiEngine(spec, {} as never, async (_spec, _ctx, { sm, cwd }) => {
      resolved.push(cwd);
      // The header the child's transcript is written with; pi flushes the
      // file lazily, so a "before" fork may have none on disk yet.
      headers.push(sm.getHeader()?.cwd);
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
    });
  internals.track = (_kind, { engine }) => ({
    sessionId: engine.sessionId,
    ...(engine.sessionFile !== undefined
      ? { sessionFile: engine.sessionFile }
      : {}),
  });

  try {
    for (const [position, anchor] of [
      ["at", assistantEntryId],
      // Before the first prompt: pi starts a new session from the parent.
      ["before", entryId],
    ] as const) {
      const forked = await piStore.forkSession(
        "developer",
        parentFile,
        anchor,
        position,
        `app-${position}`,
        // The owner's fact (`harnesses/fork.ts`): the parent's row is removed.
        { unlinked: true },
      );
      assert.equal(resolved.at(-1), CWD, `${position}: the engine's cwd`);
      assert.equal(headers.at(-1), CWD, `${position}: the child's header cwd`);
      const onDisk = forked.sessionFile;
      if (onDisk && existsSync(onDisk))
        assert.equal(
          (
            JSON.parse(readFileSync(onDisk, "utf8").split("\n")[0]!) as {
              cwd?: string;
            }
          ).cwd,
          CWD,
          `${position}: the written header`,
        );
    }
    assert.notEqual(CWD, deadCheckout);
  } finally {
    internals.openEngine = originalOpenEngine;
    internals.track = originalTrack;
  }
});
