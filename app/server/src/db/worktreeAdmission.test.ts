/**
 * Invariant I2 (`docs/worktree-ownership.md`): no live holder can appear on a
 * worktree that is being removed, and no session or run can be bound to one
 * already removed. Two halves:
 *
 * - The TABLE drives every writer that can create or revive a holder through
 *   the gate and the removed row, and asserts each refuses with nothing
 *   written.
 * - The BYPASS GUARD scans the server's source for every write to those
 *   relations and flags and fails when one is not inside a function that calls
 *   a choke point (`admitWorktreeHolder`, `admitLiveSessionTree`), unless it is
 *   listed below with its reason. A new writer fails here before it ships.
 *
 *   pnpm --filter @assistant/server test src/db/worktreeAdmission.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "worktree-admission-"));
process.env.ASSISTANT_CWD = tmp;

const admission = await import("./worktreeAdmission.ts");
const worktreeStore = await import("./worktreeStore.ts");
const workflowStore = await import("./workflowStore.ts");
const { sessionStore } = await import("./sessionStore.ts");
const { getDb } = await import("./index.ts");

/* -------------------------------- fixtures -------------------------------- */

let serial = 0;

function worktree(status: "active" | "removed" = "active"): string {
  serial += 1;
  const id = `wt-${serial}`;
  worktreeStore.insertWorktree({
    id,
    projectId: "proj",
    mainRepoRoot: join(tmp, "main"),
    path: join(tmp, id),
    branch: id,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status,
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: status === "removed" ? 2 : null,
  });
  return id;
}

function session(id: string): string {
  sessionStore.upsert({ id, harness: "pi", agentType: "developer" });
  return id;
}

/** A session linked to `worktreeId`, then settled and archived: a holder at rest. */
function restingHolder(worktreeId: string): string {
  serial += 1;
  const id = session(`holder-${serial}`);
  worktreeStore.linkSessionToWorktree(id, worktreeId);
  sessionStore.setSettled(id, true);
  sessionStore.setArchived(id, true);
  return id;
}

function flags(id: string): { archived: boolean; settled: boolean } {
  const row = getDb()
    .prepare(
      "SELECT archived_at_ms, settled_at_ms FROM session_index WHERE id = ?",
    )
    .get(id) as { archived_at_ms: number | null; settled_at_ms: number | null };
  return {
    archived: row.archived_at_ms !== null,
    settled: row.settled_at_ms !== null,
  };
}

function newRun(): number {
  serial += 1;
  return workflowStore.createRun({
    taskId: serial,
    projectId: "personal-assistant",
    recipeId: "code-delivery",
    recipeVersion: 1,
    maxIterations: 3,
    maxReviewPasses: 1,
    actor: { kind: "user" },
  }).id;
}

/* -------------------------------- the table ------------------------------- */

interface Writer {
  name: string;
  /** Sets up state against `worktreeId`; returns the write and its witness. */
  arrange(worktreeId: string): {
    write: () => unknown;
    /** Whatever the write would change, read back. */
    witness: () => unknown;
  };
  /** Refused on a removed row too (execution holders), not only mid-removal. */
  refusesRemoved: boolean;
}

const WRITERS: Writer[] = [
  {
    name: "linkSessionToWorktree (fork, create, relink)",
    refusesRemoved: true,
    arrange(worktreeId) {
      serial += 1;
      const id = session(`linked-${serial}`);
      return {
        write: () => worktreeStore.linkSessionToWorktree(id, worktreeId),
        witness: () => worktreeStore.worktreeIdForSession(id) ?? null,
      };
    },
  },
  {
    name: "recordWorktreeCreator (live creation, backfill)",
    refusesRemoved: false,
    arrange(worktreeId) {
      serial += 1;
      const id = session(`creator-${serial}`);
      return {
        write: () => worktreeStore.recordWorktreeCreator(id, worktreeId),
        witness: () =>
          worktreeStore.creatorSessionIdForWorktree(worktreeId) ?? null,
      };
    },
  },
  {
    name: "attachRunWorktree (a workflow run bound to the checkout)",
    refusesRemoved: true,
    arrange(worktreeId) {
      const runId = newRun();
      return {
        write: () =>
          workflowStore.attachRunWorktree(
            runId,
            { worktreeId, branch: worktreeId },
            { kind: "system" },
          ),
        witness: () => workflowStore.getRun(runId)?.worktreeId ?? null,
      };
    },
  },
  {
    name: "setSettled(false) on a holder",
    refusesRemoved: false,
    arrange(worktreeId) {
      const id = restingHolder(worktreeId);
      return {
        write: () => {
          if (!sessionStore.setSettled(id, false))
            throw new admission.WorktreeBeingRemovedError();
        },
        witness: () => flags(id),
      };
    },
  },
  {
    name: "setArchived(false) on a holder",
    refusesRemoved: false,
    arrange(worktreeId) {
      const id = restingHolder(worktreeId);
      return {
        write: () => sessionStore.setArchived(id, false),
        witness: () => flags(id),
      };
    },
  },
  {
    name: "restoreForScheduledDelivery on a holder",
    refusesRemoved: false,
    arrange(worktreeId) {
      const id = restingHolder(worktreeId);
      return {
        write: () => sessionStore.restoreForScheduledDelivery(id),
        witness: () => flags(id),
      };
    },
  },
  {
    name: "setSettled(false) on a spawn ancestor of a holder (a coordinator)",
    refusesRemoved: false,
    arrange(worktreeId) {
      serial += 1;
      const coordinator = session(`coordinator-${serial}`);
      const holder = restingHolder(worktreeId);
      sessionStore.linkSpawned(coordinator, holder);
      sessionStore.setSettled(coordinator, true);
      return {
        write: () => {
          if (!sessionStore.setSettled(coordinator, false))
            throw new admission.WorktreeBeingRemovedError();
        },
        witness: () => flags(coordinator),
      };
    },
  },
  {
    name: "linkSpawned above a holder (a new coordinator)",
    refusesRemoved: false,
    arrange(worktreeId) {
      serial += 1;
      const parent = session(`parent-${serial}`);
      const holder = restingHolder(worktreeId);
      return {
        write: () => sessionStore.linkSpawned(parent, holder),
        witness: () => sessionStore.spawnedParentByChild().get(holder) ?? null,
      };
    },
  },
];

for (const writer of WRITERS) {
  test(`I2: ${writer.name} is refused while the worktree is being removed`, () => {
    const worktreeId = worktree();
    const { write, witness } = writer.arrange(worktreeId);
    const before = witness();
    const release = admission.enterWorktreeRemoval(worktreeId);
    try {
      assert.throws(write, admission.WorktreeBeingRemovedError);
    } finally {
      release();
    }
    assert.deepEqual(witness(), before, "nothing was written");
    // Once the removal is over (refused here), the same write goes through.
    write();
    assert.notDeepEqual(witness(), before);
  });

  test(`I2: ${writer.name} on a removed worktree ${writer.refusesRemoved ? "is refused" : "is allowed: nothing is left to lose"}`, () => {
    const worktreeId = worktree();
    const { write, witness } = writer.arrange(worktreeId);
    const before = witness();
    worktreeStore.markWorktreeRemovedForTests(worktreeId);
    if (writer.refusesRemoved) {
      assert.throws(write, admission.WorktreeRetiredError);
      assert.deepEqual(witness(), before);
    } else {
      write();
      assert.notDeepEqual(witness(), before);
    }
  });
}

test("I2: the main checkout always admits, and a worktree id with no row is not refused", () => {
  const release = admission.enterWorktreeRemoval("main:proj");
  try {
    admission.admitWorktreeHolder("main:proj", "execution");
  } finally {
    release();
  }
  admission.admitWorktreeHolder("never-recorded", "execution");
});

/* ----------------------------- the bypass guard ---------------------------- */

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [path]
      : [];
  });
}

/** The top-level function a source offset sits in, with its whole text. */
function enclosingFunction(
  text: string,
  offset: number,
): { name: string; body: string } {
  const head = /^(?:export )?(?:async )?function (\w+)/gm;
  let name = "<module>";
  let start = 0;
  for (const match of text.matchAll(head)) {
    if (match.index > offset) break;
    name = match[1]!;
    start = match.index;
  }
  const end = text.indexOf("\n}\n", offset);
  return { name, body: text.slice(start, end === -1 ? text.length : end) };
}

/** The call starting at `offset`, through its balanced closing parenthesis. */
function callText(text: string, offset: number): string {
  let depth = 0;
  for (let i = text.indexOf("(", offset); i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")" && --depth === 0) return text.slice(offset, i + 1);
  }
  return text.slice(offset);
}

/** The SQL literal (backtick or double-quoted) that contains `offset`. */
function sqlLiteral(text: string, offset: number): string {
  const open = Math.max(
    text.lastIndexOf("`", offset),
    text.lastIndexOf('"', offset),
  );
  const quote = text[open]!;
  const close = text.indexOf(quote, offset);
  return text.slice(open, close + 1);
}

type Choke = "admitWorktreeHolder" | "admitLiveSessionTree";

interface Write {
  file: string;
  fn: string;
  kind: string;
  body: string;
}

/** Every write that can create or revive a holder relationship. */
function holderWrites(): Write[] {
  const writes: Write[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, "utf8");
    const file = relative(SRC, path);
    const at = (offset: number, kind: string) => {
      const { name, body } = enclosingFunction(text, offset);
      writes.push({ file, fn: name, kind, body });
    };
    // A session or task edge into a worktree.
    for (const match of text.matchAll(/\b(addLink|setOutgoing)\(/g)) {
      if (/"(in_worktree|created_worktree)"/.test(callText(text, match.index)))
        at(match.index, "worktree-edge");
    }
    // Raw edge SQL (only `links.ts` may write the table).
    for (const match of text.matchAll(
      /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+links\b/g,
    ))
      at(match.index, "raw-links-insert");
    // A run bound to a worktree, at creation or later.
    for (const match of text.matchAll(
      /UPDATE\s+workflow_runs\s+SET[^`"]*\bworktree_id\s*=/g,
    ))
      at(match.index, "run-worktree-update");
    for (const match of text.matchAll(/INSERT\s+INTO\s+workflow_runs\b/g))
      at(match.index, "run-insert");
    // A session made live again, or given a coordinator.
    for (const match of text.matchAll(
      /archived_at_ms\s*=\s*(?:NULL|\?)|settled_at_ms\s*=\s*NULL|THEN\s+NULL\s+ELSE\s+settled_at_ms|attention_revision\s*=\s*attention_revision\s*\+/g,
    )) {
      if (/\bsession_index\b/.test(sqlLiteral(text, match.index)))
        at(match.index, "session-liveness");
    }
    for (const match of text.matchAll(/INSERT\s+INTO\s+session_links\b/g)) {
      if (/'spawned'/.test(sqlLiteral(text, match.index)))
        at(match.index, "spawn-edge");
    }
  }
  return writes;
}

/** Writers that call a choke point: `file#function` → the one they call. */
const GUARDED: Record<string, Choke> = {
  "db/worktreeStore.ts#linkSessionToWorktree": "admitWorktreeHolder",
  "db/worktreeStore.ts#recordWorktreeCreator": "admitWorktreeHolder",
  "db/workflowStore.ts#attachRunWorktree": "admitWorktreeHolder",
  "db/sessionStore.ts#setArchived": "admitLiveSessionTree",
  "db/sessionStore.ts#setSettled": "admitLiveSessionTree",
  "db/sessionStore.ts#restoreForScheduledDelivery": "admitLiveSessionTree",
  "db/sessionStore.ts#linkSpawned": "admitLiveSessionTree",
};

/**
 * Writers that need no choke point, each with the reason. Adding one is a
 * decision a reviewer must see: it is the only way past this test.
 */
const EXEMPT: Record<string, string> = {
  "db/links.ts#addLink":
    "the edge primitive itself; every worktree relation reaching it is checked above",
  "db/worktreeStore.ts#linkTaskToWorktree":
    "a Task is not a holder: no idle rule, removal or settlement reads a Task's edge",
  "db/workflowStore.ts#createRun":
    "a run is born with worktree_id NULL; only attachRunWorktree binds one",
  "db/sessionStore.ts#archiveSettledBatch":
    "only archives (sets archived_at_ms to now), never restores",
  "db/sessionStore.ts#recordSessionOutcome":
    "the outcome of a run that already ran: runs in a retiring worktree are refused by the run lease, a coordinator's outcome elsewhere is caught by the last look (I3), and refusing would drop the user's completion notice",
  "db/sessionStore.ts#dismissRunFailure":
    "clears settled_at only when a failed outcome is pending, so the session was already live",
};

test("I2 bypass guard: every holder write goes through a choke point or is exempt with a reason", () => {
  const writes = holderWrites();
  assert.ok(
    writes.length >= Object.keys(GUARDED).length,
    "the scan found the writers",
  );
  const unexplained: string[] = [];
  for (const write of writes) {
    const key = `${write.file}#${write.fn}`;
    const choke = GUARDED[key];
    if (choke) {
      if (!write.body.includes(`${choke}(`))
        unexplained.push(`${key} (${write.kind}) no longer calls ${choke}`);
    } else if (!(key in EXEMPT)) {
      unexplained.push(
        `${key} (${write.kind}) writes a holder relationship without admitWorktreeHolder/admitLiveSessionTree`,
      );
    }
  }
  assert.deepEqual(unexplained, []);
  // A stale entry is a guard that no longer guards anything.
  const found = new Set(writes.map((write) => `${write.file}#${write.fn}`));
  assert.deepEqual(
    [...Object.keys(GUARDED), ...Object.keys(EXEMPT)].filter(
      (key) => !found.has(key),
    ),
    [],
  );
});

test("I2 bypass guard: a run is still born unbound", () => {
  const text = readFileSync(join(SRC, "db/workflowStore.ts"), "utf8");
  assert.match(
    text,
    /recipe_id, recipe_version, worktree_id, branch,[\s\S]*?VALUES \(\?, \?, \?, \?, \?, NULL, NULL,/,
  );
});

test("I2 bypass guard: the scan itself sees a planted bypass", () => {
  // The guard's own detector, on a synthetic writer: proof it would fire.
  const planted = `
export function sneak(id: string) {
  getDb().prepare("UPDATE session_index SET settled_at_ms = NULL WHERE id = ?").run(id);
}
`;
  const offset = planted.indexOf("settled_at_ms");
  const { name, body } = enclosingFunction(planted, offset);
  assert.equal(name, "sneak");
  assert.equal(body.includes("admitLiveSessionTree("), false);
  assert.match(sqlLiteral(planted, offset), /session_index/);
});
