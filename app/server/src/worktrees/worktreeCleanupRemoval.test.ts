/**
 * The cleanup queue against REAL temporary repositories: what its preflight
 * classifies, and what a row's Remove — the worktree's own unforced single
 * removal, `retireWorktree` — then does. Unknown content is never Ready and
 * never deleted (I1), nothing becomes a live holder of a worktree being
 * removed (I2), and the last look before Git deletes anything sees what
 * changed after every earlier check (I3). Bulk removal is deferred (C1b).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  lstatSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import type { WorktreeRecord } from "@assistant/shared";

const tmp = mkdtempSync(join(tmpdir(), "worktree-cleanup-removal-"));
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
// The submodule fixture clones from a local path, which git refuses by default.
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow";
process.env.GIT_CONFIG_VALUE_0 = "always";

/**
 * Every content scan passes through here, so a test can act from INSIDE one:
 * what lands while the removal's own scan runs is what I3's last look exists
 * to see.
 */
const scanHook = vi.hoisted(() => ({
  during: undefined as undefined | (() => void),
}));
vi.mock("./worktreeIgnoredFiles.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./worktreeIgnoredFiles.ts")>();
  return {
    ...actual,
    scanCheckoutContent: async (
      ...args: Parameters<typeof actual.scanCheckoutContent>
    ) => {
      const scan = await actual.scanCheckoutContent(...args);
      scanHook.during?.();
      return scan;
    },
  };
});

const { createWorktree, removeWorktree, WorktreeNoLongerIdleError } =
  await import("./worktrees.ts");
const { preflightWorktreeCleanup } = await import("./worktreeCleanup.ts");
const { preflightRetireWorktree, retireWorktree } =
  await import("../worktreeRemoval.ts");
const { failFileForTests } = await import("../fileReads.ts");
const {
  addWorktreeComment,
  createWorktreeReviewSet,
  setBeforeCommentInsertForTests,
} = await import("./worktreeComments.ts");
const { backgroundWorkSupervisor } =
  await import("../backgroundWork/supervisor.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { getDb } = await import("../db/index.ts");
const {
  getWorktree,
  linkSessionToWorktree,
  recordWorktreeCreator,
  worktreeIdForSession,
} = await import("../db/worktreeStore.ts");
const { WorktreeBeingRemovedError } =
  await import("../db/worktreeAdmission.ts");
const workflowStore = await import("../db/workflowStore.ts");

/** Git in a fixture checkout; index-lock contention with the watcher retries. */
function sh(cwd: string, ...args: string[]): string {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return execFileSync(
        "git",
        ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? "");
      if (attempt >= 40 || !stderr.includes("index.lock")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const repoPath = join(tmp, "repo");
mkdirSync(repoPath, { recursive: true });
sh(repoPath, "init", "-b", "main");
writeFileSync(join(repoPath, "readme.md"), "base\n");
sh(repoPath, "add", "-A");
sh(repoPath, "commit", "-m", "base");
// Ignored in every checkout of this repository: a secret-looking file removal
// would lose, and a rebuildable cache it may.
appendFileSync(
  join(repoPath, ".git", "info", "exclude"),
  ".env\nnode_modules/\n",
);

projectStore.put({
  id: "cl-proj",
  name: "Cleanup Project",
  key: "CL",
  description: "",
  status: "active",
  localPaths: [{ path: repoPath, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt-root"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

/** A cleanup row's Remove: the removal dialog's first, unforced answer. */
const remove = (worktreeId: string) =>
  retireWorktree(worktreeId, { deleteBranch: true, force: false });

/** A refusal's sentence, or "" when it was not refused. */
function refusalOf(answer: Awaited<ReturnType<typeof remove>>): string {
  return answer.status === "refused" ? answer.refusal : "";
}

test.each([
  ["remove", "exact"],
  ["remove", "squash"],
  ["preflight", "exact"],
  ["preflight", "squash"],
  ["retire", "exact"],
  ["retire", "squash"],
])(
  "%s refuses branch deletion with only a checkout-local backup (%s)",
  async (route, proof) => {
    const record = await createWorktree({
      projectId: "cl-proj",
      name: `doomed-${route}-${proof}`,
    });
    appendFileSync(
      join(repoPath, ".git", "info", "exclude"),
      "\n/removal-backup.git/\n",
    );
    const backup = join(record.path, "removal-backup.git");
    sh(tmp, "init", "--bare", backup);
    writeFileSync(
      join(record.path, "feature.txt"),
      "not preserved outside the checkout\n",
    );
    sh(record.path, "add", "feature.txt");
    sh(record.path, "commit", "-m", "Add feature");
    const tip = sh(record.path, "rev-parse", "HEAD");
    const deliveredTip =
      proof === "exact"
        ? tip
        : sh(
            record.path,
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD^",
            "-m",
            "Squash feature",
          );
    sh(record.path, "push", backup, `${deliveredTip}:refs/heads/main`);
    // Retire fetches the configured base and passes the exact fetched OID to
    // Remove. Test that path as well as Remove's own fallback, without a server.
    sh(repoPath, "remote", "add", "origin", backup);
    const deleteBranch = { deleteBranch: true, force: false };
    try {
      if (route === "preflight") {
        const refusal = await preflightRetireWorktree(
          record.id,
          deleteBranch,
          async () => undefined,
        );
        assert.ok(
          refusal?.includes("Nothing was removed"),
          `preflight accepted the ${proof} backup`,
        );
      } else if (route === "retire") {
        const result = await retireWorktree(record.id, deleteBranch);
        assert.match(refusalOf(result), /keep (the branch|it)/);
      } else {
        await assert.rejects(
          () => removeWorktree(record.id, deleteBranch),
          /not merged/,
        );
      }
      assert.equal(getWorktree(record.id)?.status, "active");
      assert.ok(existsSync(backup));
      assert.equal(sh(repoPath, "rev-parse", record.branch), tip);

      const kept = await retireWorktree(record.id, {
        deleteBranch: false,
        force: false,
      });
      assert.equal(kept.status, "retired");
      assert.equal(kept.deliveryVerified, false);
      assert.ok(!existsSync(backup));
      assert.equal(sh(repoPath, "rev-parse", record.branch), tip);
    } finally {
      sh(repoPath, "remote", "remove", "origin");
    }
  },
);

test("retire still accepts a squashed base from an independent local repository", async () => {
  const record = await createWorktree({
    projectId: "cl-proj",
    name: "surviving-base",
  });
  const backup = `${record.path}-backup.git`;
  sh(tmp, "init", "--bare", backup);
  writeFileSync(
    join(record.path, "feature.txt"),
    "preserved outside the checkout\n",
  );
  sh(record.path, "add", "feature.txt");
  sh(record.path, "commit", "-m", "Add another feature");
  const squash = sh(
    record.path,
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    "HEAD^",
    "-m",
    "Squash another feature",
  );
  sh(record.path, "push", backup, `${squash}:refs/heads/main`);
  // Use Git's optional .git suffix; a physical sibling, not a nested store.
  sh(repoPath, "remote", "add", "origin", backup.slice(0, -4));
  try {
    const result = await remove(record.id);
    assert.equal(result.status, "retired");
    assert.equal(result.deliveryVerified, true);
    assert.ok(!existsSync(record.path));
    assert.equal(sh(backup, "rev-parse", "refs/heads/main"), squash);
  } finally {
    sh(repoPath, "remote", "remove", "origin");
  }
});

let serial = 0;

/**
 * A feature worktree whose one commit is merged into main and that nobody has
 * touched for days: Ready.
 */
async function deliveredWorktree(): Promise<WorktreeRecord> {
  serial += 1;
  const record = await createWorktree({
    projectId: "cl-proj",
    name: `done-${serial}`,
    purpose: { kind: "feature", source: "agent" },
  });
  writeFileSync(join(record.path, `work-${serial}.txt`), `${serial}\n`);
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", `work ${serial}`);
  sh(repoPath, "merge", "--no-ff", "-m", `merge ${serial}`, record.branch);
  quiet(record.id);
  return record;
}

/** Last touched three days ago: past the queue's quiet period. */
function quiet(worktreeId: string): void {
  getDb()
    .prepare("UPDATE worktrees SET updated_at_ms = ? WHERE id = ?")
    .run(Date.now() - 3 * 86_400_000, worktreeId);
}

/** The preflight's Ready answer, asserted, with the tip it saw. */
async function preflightReady(
  record: WorktreeRecord,
): Promise<{ worktreeId: string; expectedHead: string }> {
  const [item] = (await preflightWorktreeCleanup([record.id])).items;
  assert.ok(item && "facts" in item, `no facts for ${record.id}`);
  assert.equal(
    item.state,
    "ready",
    item.reasons.map((reason) => reason.text).join(" "),
  );
  assert.equal(item.facts.head, sh(record.path, "rev-parse", "HEAD"));
  return { worktreeId: record.id, expectedHead: item.facts.head! };
}

function stillThere(record: WorktreeRecord): void {
  assert.equal(existsSync(record.path), true, "the checkout survives");
  assert.equal(getWorktree(record.id)?.status, "active");
  assert.equal(
    sh(
      repoPath,
      "branch",
      "--list",
      "--format=%(refname:short)",
      record.branch,
    ),
    record.branch,
    "the branch survives",
  );
}

function gone(record: WorktreeRecord): void {
  assert.equal(existsSync(record.path), false, "the checkout is removed");
  assert.equal(getWorktree(record.id)?.status, "removed");
  assert.equal(
    sh(
      repoPath,
      "branch",
      "--list",
      "--format=%(refname:short)",
      record.branch,
    ),
    "",
  );
}

test("Ready worktrees are removed with their branches; a rebuildable cache does not hold one back", async () => {
  const first = await deliveredWorktree();
  const second = await deliveredWorktree();
  mkdirSync(join(second.path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(second.path, "node_modules", "pkg", "index.js"), "x\n");
  for (const record of [first, second]) {
    await preflightReady(record);
    const answer = await remove(record.id);
    assert.equal(answer.status, "retired", refusalOf(answer));
    gone(record);
  }
});

test("a file dirtied after the preflight is refused and kept", async () => {
  const record = await deliveredWorktree();
  await preflightReady(record);
  writeFileSync(join(record.path, "draft.txt"), "keep me\n");
  const answer = await remove(record.id);
  assert.equal(answer.status, "refused");
  assert.match(refusalOf(answer), /uncommitted changes/);
  stillThere(record);
  assert.equal(existsSync(join(record.path, "draft.txt")), true);
});

test("ignored files make a row need inspection, named", async () => {
  const secret = await deliveredWorktree();
  writeFileSync(join(secret.path, ".env"), "TOKEN=1\n");
  const [listed] = (await preflightWorktreeCleanup([secret.id])).items;
  assert.equal(listed?.state, "inspect");
  assert.deepEqual(
    listed?.reasons.map((reason) => reason.code),
    ["ignored-files"],
  );
  assert.deepEqual("facts" in listed! ? listed.facts.ignoredFiles : undefined, {
    count: 1,
    sample: [".env"],
  });
  assert.match(listed?.reasons[0]?.text ?? "", /\.env/);
});

test("unpushed work is never removed without force", async () => {
  serial += 1;
  const record = await createWorktree({
    projectId: "cl-proj",
    name: `unpushed-${serial}`,
    purpose: { kind: "feature", source: "agent" },
  });
  writeFileSync(join(record.path, "only-here.txt"), "x\n");
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", "only here");
  quiet(record.id);
  const [item] = (await preflightWorktreeCleanup([record.id])).items;
  assert.equal(item?.state, "blocked");
  assert.deepEqual(
    item?.reasons.map((reason) => reason.code),
    ["unpushed"],
  );
  const answer = await remove(record.id);
  assert.equal(answer.status, "refused");
  stillThere(record);
});

/* ------------------- what removal deletes without asking ------------------ */

/** Rows of a table scoped to one worktree, read straight from the DB. */
function countRows(
  table: "worktree_comments" | "worktree_review_sets",
  worktreeId: string,
): number {
  return (
    getDb()
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE worktree_id = ?`)
      .get(worktreeId) as { n: number }
  ).n;
}

/**
 * Run `action` from inside the removal itself: `stopTrackedWork` runs under
 * the repository lock AFTER every ordinary guard has answered and right before
 * the last look (I3) and Git's removal. It only runs for a worktree with a
 * linked session, so a settled one is linked first.
 */
async function duringRemoval<T, R>(
  worktreeId: string,
  action: () => Promise<T>,
  run: () => Promise<R>,
): Promise<{
  result: R;
  attempt: PromiseSettledResult<T> | undefined;
}> {
  const settled = `settled-holder-${worktreeId}`;
  sessionStore.upsert({
    id: settled,
    harness: "pi",
    agentType: "developer",
    updatedAt: Date.now() - 3 * 86_400_000,
  });
  sessionStore.setSettled(settled, true);
  linkSessionToWorktree(settled, worktreeId);
  const supervisor = backgroundWorkSupervisor as unknown as {
    stopAllOwner: (...args: unknown[]) => Promise<unknown[]>;
  };
  const original = supervisor.stopAllOwner;
  let attempt: PromiseSettledResult<T> | undefined;
  supervisor.stopAllOwner = async () => {
    if (!attempt)
      [attempt] = await Promise.allSettled([Promise.resolve().then(action)]);
    return [];
  };
  try {
    return { result: await run(), attempt };
  } finally {
    supervisor.stopAllOwner = original;
  }
}

function rejectedAsBeingRemoved(
  attempt: PromiseSettledResult<unknown> | undefined,
): void {
  assert.equal(attempt?.status, "rejected", "the write was refused");
  assert.ok(
    attempt?.status === "rejected" &&
      attempt.reason instanceof WorktreeBeingRemovedError,
    `refused as being removed, got ${attempt?.status === "rejected" ? String(attempt.reason) : "success"}`,
  );
}

test("C1-F3: a review set or comment published during the removal is refused, never purged", async () => {
  const record = await deliveredWorktree();
  const { result, attempt } = await duringRemoval(
    record.id,
    async () => {
      const set = createWorktreeReviewSet({
        worktreeId: record.id,
        authorSessionId: "reviewer",
        blind: false,
      });
      // A ref/old-side anchor takes no repository lock, so nothing but the
      // gate can stop it inside the removal's window.
      await addWorktreeComment({
        worktreeId: record.id,
        body: "the only copy of this finding",
        author: { kind: "user" },
        anchor: { path: "readme.md", side: "old", line: 1 },
      });
      return set;
    },
    () => remove(record.id),
  );
  rejectedAsBeingRemoved(attempt);
  assert.equal(result.status, "retired", refusalOf(result));
  gone(record);
  // Nothing was written, so nothing was lost — and nothing was orphaned.
  assert.equal(countRows("worktree_review_sets", record.id), 0);
  assert.equal(countRows("worktree_comments", record.id), 0);
});

test("C1-N1: a comment whose insert lands after the removal finalized is refused, never orphaned", async () => {
  const record = await deliveredWorktree();
  let removalDone!: () => void;
  const finished = new Promise<void>((resolve) => {
    removalDone = resolve;
  });
  let started!: () => void;
  const pastStatusCheck = new Promise<void>((resolve) => {
    started = resolve;
  });
  // The comment passes its own status check while the row is active, then
  // waits until the removal has tombstoned the row before inserting.
  setBeforeCommentInsertForTests(async () => {
    started();
    await finished;
  });
  try {
    const late = addWorktreeComment({
      worktreeId: record.id,
      body: "late",
      author: { kind: "user" },
      anchor: { path: "readme.md", side: "old", line: 1 },
    });
    await pastStatusCheck;
    const result = await remove(record.id);
    removalDone();
    assert.equal(result.status, "retired", refusalOf(result));
    await assert.rejects(late, /Unknown worktree/);
  } finally {
    setBeforeCommentInsertForTests(undefined);
  }
  gone(record);
  assert.equal(countRows("worktree_comments", record.id), 0);
});

test("C1-F4: a session linked during the removal is refused, and who was there is still settled", async () => {
  const record = await deliveredWorktree();
  const late = `late-single-${record.id}`;
  let settledHolder = "";
  const { attempt } = await duringRemoval(
    record.id,
    async () => {
      sessionStore.upsert({
        id: late,
        harness: "pi",
        agentType: "developer",
        updatedAt: Date.now(),
      });
      linkSessionToWorktree(late, record.id);
    },
    async () => {
      // A live holder linked BEFORE the hold: the ordinary retire's intent is
      // to settle it, and it still does.
      settledHolder = `holder-${record.id}`;
      sessionStore.upsert({
        id: settledHolder,
        harness: "pi",
        agentType: "developer",
        updatedAt: Date.now() - 3 * 86_400_000,
      });
      linkSessionToWorktree(settledHolder, record.id);
      const answer = await retireWorktree(record.id, { deleteBranch: true });
      assert.equal(answer.status, "retired", JSON.stringify(answer));
      return answer;
    },
  );
  rejectedAsBeingRemoved(attempt);
  gone(record);
  assert.equal(worktreeIdForSession(late), undefined);
  assert.equal(sessionStore.isSettled(late), false);
  assert.equal(sessionStore.isSettled(settledHolder), true);
});

test("C1-F2: a main-checkout thread on the branch makes the row need inspection", async () => {
  serial += 1;
  const record = await createWorktree({
    projectId: "cl-proj",
    name: `main-noted-${serial}`,
    purpose: { kind: "feature", source: "agent" },
  });
  const file = `noted-${serial}.txt`;
  writeFileSync(join(record.path, file), "reviewed line\n");
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", `noted ${serial}`);
  const commit = sh(record.path, "rev-parse", "HEAD");
  // Anchored on the main checkout at a commit only this branch has: the
  // thread's branch subject is this worktree, and deleting the branch purges it.
  const thread = await addWorktreeComment({
    worktreeId: "main:cl-proj",
    body: "a reviewer's note on the main checkout",
    author: { kind: "user" },
    anchor: { path: file, side: "new", line: 1, ref: commit },
  });
  assert.equal(
    (
      getDb()
        .prepare("SELECT owner_worktree_id FROM worktree_comments WHERE id = ?")
        .get(thread.id) as { owner_worktree_id: string | null }
    ).owner_worktree_id,
    record.id,
  );
  sh(repoPath, "merge", "--no-ff", "-m", `merge ${serial}`, record.branch);
  quiet(record.id);

  const [listed] = (await preflightWorktreeCleanup([record.id])).items;
  assert.equal(listed?.state, "inspect");
  assert.deepEqual(
    listed?.reasons.map((reason) => reason.code),
    ["review-notes"],
  );
  assert.match(listed?.reasons[0]?.text ?? "", /main-checkout review thread/);
  stillThere(record);
  assert.equal(countRows("worktree_comments", "main:cl-proj"), 1);
});

/* ------------------------------ submodules -------------------------------- */

const subRemote = join(tmp, "sub-remote");
mkdirSync(subRemote, { recursive: true });
sh(subRemote, "init", "-b", "main");
writeFileSync(join(subRemote, "lib.txt"), "lib\n");
// The submodule's OWN ignore rules: its `.env` never shows in any superproject
// status or ls-files.
writeFileSync(join(subRemote, ".gitignore"), ".env\nnode_modules/\n");
sh(subRemote, "add", "-A");
sh(subRemote, "commit", "-m", "sub base");

const superRepo = join(tmp, "super");
mkdirSync(superRepo, { recursive: true });
sh(superRepo, "init", "-b", "main");
writeFileSync(join(superRepo, "readme.md"), "super\n");
sh(superRepo, "add", "-A");
sh(superRepo, "commit", "-m", "super base");
sh(superRepo, "submodule", "add", subRemote, "vendor/sub");
sh(superRepo, "commit", "-m", "add submodule");

projectStore.put({
  id: "cl-sub",
  name: "Cleanup Submodules",
  key: "CS",
  description: "",
  status: "active",
  localPaths: [{ path: superRepo, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt-sub"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

/** A merged, quiet superproject worktree with its submodule checked out. */
async function deliveredSuperWorktree(): Promise<WorktreeRecord> {
  serial += 1;
  const record = await createWorktree({
    projectId: "cl-sub",
    name: `super-done-${serial}`,
    purpose: { kind: "feature", source: "agent" },
  });
  assert.ok(existsSync(join(record.path, "vendor", "sub", "lib.txt")));
  writeFileSync(join(record.path, `work-${serial}.txt`), `${serial}\n`);
  sh(record.path, "add", `work-${serial}.txt`);
  sh(record.path, "commit", "-m", `work ${serial}`);
  sh(superRepo, "merge", "--no-ff", "-m", `merge ${serial}`, record.branch);
  quiet(record.id);
  return record;
}

function superBranchListed(record: WorktreeRecord): string {
  return sh(
    superRepo,
    "branch",
    "--list",
    "--format=%(refname:short)",
    record.branch,
  );
}

test("C1-F1: an ignored file inside a submodule is never deleted by the derived --force", async () => {
  // Listed: the preflight names the submodule's ignored file.
  const listedTree = await deliveredSuperWorktree();
  const listedSecret = join(listedTree.path, "vendor", "sub", ".env");
  writeFileSync(listedSecret, "ONLY_COPY=1\n");
  assert.equal(sh(listedTree.path, "status", "--porcelain=v1", "-uall"), "");
  const [listed] = (await preflightWorktreeCleanup([listedTree.id])).items;
  assert.equal(listed?.state, "inspect");
  assert.deepEqual(
    listed?.reasons.map((reason) => reason.code),
    ["ignored-files"],
  );
  assert.deepEqual("facts" in listed! ? listed.facts.ignoredFiles : undefined, {
    count: 1,
    sample: ["vendor/sub/.env"],
  });

  // The single removal derives the submodule --force from the same scan, and
  // refuses instead.
  const single = await remove(listedTree.id);
  assert.equal(single.status, "refused");
  assert.match(
    refusalOf(single),
    /submodules hold ignored files.*vendor\/sub\/\.env/,
  );
  assert.equal(existsSync(listedSecret), true);
  assert.equal(getWorktree(listedTree.id)?.status, "active");
  assert.equal(superBranchListed(listedTree), listedTree.branch);
});

test("C1-F1: a submodule holding only a rebuildable cache is still removed", async () => {
  const record = await deliveredSuperWorktree();
  const cache = join(record.path, "vendor", "sub", "node_modules", "pkg");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "index.js"), "x\n");
  await preflightReady(record);
  const result = await remove(record.id);
  assert.equal(result.status, "retired", refusalOf(result));
  assert.equal(existsSync(record.path), false);
  assert.equal(superBranchListed(record), "");
});

test("C1-F1: submodule changes hidden by ignore=all are still uncommitted work", async () => {
  const record = await deliveredSuperWorktree();
  const draft = join(record.path, "vendor", "sub", "draft.txt");
  writeFileSync(draft, "uncommitted, only here\n");
  // A repository may hide submodule dirt from `git status` entirely.
  sh(superRepo, "config", "submodule.vendor/sub.ignore", "all");
  try {
    assert.equal(sh(record.path, "status", "--porcelain=v1", "-uall"), "");
    const answer = await retireWorktree(record.id, { deleteBranch: true });
    assert.equal(answer.status, "refused");
    assert.match(
      answer.status === "refused" ? answer.refusal : "",
      /uncommitted changes/,
    );
  } finally {
    sh(superRepo, "config", "--unset", "submodule.vendor/sub.ignore");
  }
  assert.equal(existsSync(draft), true);
  assert.equal(getWorktree(record.id)?.status, "active");
});

/* ------------------- fix round 2: the structural invariants ------------------- */

async function preflightCodes(
  record: WorktreeRecord,
): Promise<[string | undefined, string[]]> {
  const [item] = (await preflightWorktreeCleanup([record.id])).items;
  return [item?.state, item?.reasons.map((reason) => reason.code) ?? []];
}

test("C1-R1: a deinitialized submodule holding an only-copy file is never Ready and never deleted", async () => {
  const record = await deliveredSuperWorktree();
  sh(record.path, "submodule", "deinit", "-f", "vendor/sub");
  const secret = join(record.path, "vendor", "sub", ".env");
  writeFileSync(secret, "ONLY_COPY=1\n");
  quiet(record.id);
  // Invisible to every git read the superproject offers.
  assert.equal(
    sh(
      record.path,
      "status",
      "--porcelain=v1",
      "-uall",
      "--ignore-submodules=none",
    ),
    "",
  );
  assert.deepEqual(await preflightCodes(record), [
    "inspect",
    ["unaccounted-content"],
  ]);
  const single = await remove(record.id);
  assert.equal(single.status, "refused");
  assert.match(refusalOf(single), /does not show.*vendor\/sub/);
  assert.equal(existsSync(secret), true, "the only copy survives");
  assert.equal(getWorktree(record.id)?.status, "active");
  assert.equal(superBranchListed(record), record.branch);

  // An EMPTY deinitialized directory loses nothing: Ready, and a file written
  // after the preflight is refused.
  const late = await deliveredSuperWorktree();
  sh(late.path, "submodule", "deinit", "-f", "vendor/sub");
  quiet(late.id);
  await preflightReady(late);
  const lateSecret = join(late.path, "vendor", "sub", ".env");
  writeFileSync(lateSecret, "ONLY_COPY=2\n");
  assert.equal((await remove(late.id)).status, "refused");
  assert.equal(existsSync(lateSecret), true);
});

test("C1-R3: a dirty submodule hidden by ignore=all preflights as Blocked, not Ready", async () => {
  const record = await deliveredSuperWorktree();
  const draft = join(record.path, "vendor", "sub", "draft.txt");
  writeFileSync(draft, "uncommitted, only here\n");
  sh(superRepo, "config", "submodule.vendor/sub.ignore", "all");
  try {
    const [state, codes] = await preflightCodes(record);
    assert.equal(state, "blocked");
    assert.ok(codes.includes("dirty"), codes.join(","));
  } finally {
    sh(superRepo, "config", "--unset", "submodule.vendor/sub.ignore");
  }
  assert.equal(existsSync(draft), true);
});

/**
 * C1-S1 / C1-N2: a tracked file flagged `skip-worktree` or `assume-unchanged`
 * keeps its edits out of every status, and `git worktree remove` deletes them
 * without asking. The scan reads the index flags, so the row needs inspection
 * and the unforced single retire refuses, in the superproject and inside a
 * submodule alike.
 */
for (const flag of ["skip-worktree", "assume-unchanged"] as const) {
  test(`C1-S1: an edit hidden by ${flag} is never Ready and never deleted`, async () => {
    const record = await deliveredWorktree();
    const config = join(record.path, "readme.md");
    sh(record.path, "update-index", `--${flag}`, "readme.md");
    writeFileSync(config, "machine-local, only here\n");
    quiet(record.id);
    assert.equal(
      sh(
        record.path,
        "status",
        "--porcelain=v1",
        "-uall",
        "--ignore-submodules=none",
      ),
      "",
      "git status hides the edit",
    );
    const [item] = (await preflightWorktreeCleanup([record.id])).items;
    assert.equal(item?.state, "inspect");
    assert.deepEqual(
      item?.reasons.map((reason) => reason.code),
      ["unaccounted-content"],
    );
    assert.match(
      item?.reasons[0]?.text ?? "",
      new RegExp(`readme\\.md \\(${flag}\\)`),
    );
    const single = await retireWorktree(record.id, { deleteBranch: true });
    assert.equal(single.status, "refused");
    assert.match(
      single.status === "refused" ? single.refusal : "",
      /does not show.*readme\.md/,
    );
    assert.equal(readFileSync(config, "utf8"), "machine-local, only here\n");
    stillThere(record);
  });
}

test("C1-S1: a skip-worktree file left absent by a sparse checkout holds nothing", async () => {
  const record = await deliveredWorktree();
  sh(record.path, "update-index", "--skip-worktree", "readme.md");
  rmSync(join(record.path, "readme.md"));
  quiet(record.id);
  await preflightReady(record);
});

/**
 * C1-T1: presence is the directory entry (`lstat`), not what it points at.
 * Removal deletes a symlink standing in for a skip-worktree file whatever its
 * target, so a link (dangling or not) is present; only an answered ENOENT is a
 * sparse absence, and any other failure counts as present.
 */
const outside = mkdtempSync(join(tmpdir(), "c1-t1-target-"));
writeFileSync(join(outside, "machine-config"), "only on this machine\n");
for (const [name, target] of [
  ["a dangling symlink", join(outside, "missing", "machine-config")],
  ["a symlink to an existing file", join(outside, "machine-config")],
] as const) {
  test(`C1-T1: a skip-worktree file replaced by ${name} is never Ready and never deleted`, async () => {
    const record = await deliveredWorktree();
    const config = join(record.path, "readme.md");
    sh(record.path, "update-index", "--skip-worktree", "readme.md");
    rmSync(config);
    symlinkSync(target, config);
    quiet(record.id);
    const [item] = (await preflightWorktreeCleanup([record.id])).items;
    assert.equal(item?.state, "inspect");
    assert.match(item?.reasons[0]?.text ?? "", /readme\.md \(skip-worktree\)/);
    const single = await retireWorktree(record.id, { deleteBranch: true });
    assert.equal(single.status, "refused");
    assert.equal(lstatSync(config).isSymbolicLink(), true);
    stillThere(record);
  });
}

test("C1-T1: a skip-worktree path whose lstat fails is never read as absent", async () => {
  const record = await deliveredWorktree();
  const config = join(record.path, "readme.md");
  sh(record.path, "update-index", "--skip-worktree", "readme.md");
  // Absent on disk: without the failure this is the sparse case, Ready.
  rmSync(config);
  quiet(record.id);
  failFileForTests(config, { phase: "inspect", code: "EACCES" });
  const [item] = (await preflightWorktreeCleanup([record.id])).items;
  assert.equal(item?.state, "inspect");
  assert.match(item?.reasons[0]?.text ?? "", /readme\.md \(skip-worktree\)/);
});

test("C1-S1: an index flag inside a submodule is seen too", async () => {
  const record = await deliveredSuperWorktree();
  const sub = join(record.path, "vendor", "sub");
  sh(sub, "update-index", "--assume-unchanged", "lib.txt");
  writeFileSync(join(sub, "lib.txt"), "machine-local, only here\n");
  quiet(record.id);
  assert.deepEqual(await preflightCodes(record), [
    "inspect",
    ["unaccounted-content"],
  ]);
  const single = await retireWorktree(record.id, { deleteBranch: true });
  assert.equal(single.status, "refused");
  assert.equal(
    readFileSync(join(sub, "lib.txt"), "utf8"),
    "machine-local, only here\n",
  );
  assert.equal(getWorktree(record.id)?.status, "active");
});

/**
 * I1 as a table: whatever the checkout holds, the preflight's state and what
 * the unforced single removal does agree, and content git cannot account for
 * is never Ready and never deleted. Each row is one KIND of content; the next
 * sibling belongs here. One row is deleted while not Ready: an ignored file is
 * KNOWN content the row names ("removal would delete"), and Remove deletes it
 * as it always has — a person judged the row.
 */
const CONTENT_KINDS: Array<{
  name: string;
  submodule?: boolean;
  /** Plants the content; returns the path that must survive unless Ready. */
  plant: (root: string) => string;
  state: "ready" | "blocked" | "inspect";
  code?: string;
  /** The single removal goes through; only Ready by default. */
  removed?: boolean;
  skip?: boolean;
}> = [
  {
    name: "nothing at all",
    plant: (root) => join(root, "readme.md"),
    state: "ready",
  },
  {
    name: "a tracked file changed",
    plant: (root) => {
      appendFileSync(join(root, "readme.md"), "edit\n");
      return join(root, "readme.md");
    },
    state: "blocked",
    code: "dirty",
  },
  {
    name: "an untracked file",
    plant: (root) => {
      writeFileSync(join(root, "notes.txt"), "draft\n");
      return join(root, "notes.txt");
    },
    state: "blocked",
    code: "dirty",
  },
  {
    name: "an ignored file",
    plant: (root) => {
      writeFileSync(join(root, ".env"), "SECRET=1\n");
      return join(root, ".env");
    },
    state: "inspect",
    code: "ignored-files",
    removed: true,
  },
  {
    name: "a rebuildable cache",
    plant: (root) => {
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(root, "node_modules", "pkg", "index.js"), "x\n");
      return join(root, "node_modules");
    },
    state: "ready",
  },
  {
    name: "a nested repository",
    plant: (root) => {
      const nested = join(root, "nested");
      mkdirSync(nested);
      sh(nested, "init", "-q", "-b", "main");
      writeFileSync(join(nested, "only.txt"), "only here\n");
      return join(nested, "only.txt");
    },
    state: "blocked",
    code: "dirty",
  },
  {
    name: "an unreadable directory",
    // Root reads every directory, so the case only exists for other users.
    skip: process.getuid?.() === 0,
    plant: (root) => {
      const locked = join(root, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "only.txt"), "only here\n");
      chmodSync(locked, 0o000);
      return locked;
    },
    state: "inspect",
    code: "state-unknown",
  },
  {
    name: "a submodule's ignored file",
    submodule: true,
    plant: (root) => {
      writeFileSync(join(root, "vendor", "sub", ".env"), "SECRET=1\n");
      return join(root, "vendor", "sub", ".env");
    },
    state: "inspect",
    code: "ignored-files",
  },
  {
    name: "a submodule's untracked file",
    submodule: true,
    plant: (root) => {
      writeFileSync(join(root, "vendor", "sub", "draft.txt"), "draft\n");
      return join(root, "vendor", "sub", "draft.txt");
    },
    state: "blocked",
    code: "dirty",
  },
  {
    name: "a submodule's rebuildable cache",
    submodule: true,
    plant: (root) => {
      const cache = join(root, "vendor", "sub", "node_modules");
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "index.js"), "x\n");
      return cache;
    },
    state: "ready",
  },
  {
    name: "a gitlink directory whose .git is gone",
    submodule: true,
    plant: (root) => {
      rmSync(join(root, "vendor", "sub", ".git"), { force: true });
      return join(root, "vendor", "sub", "lib.txt");
    },
    state: "inspect",
    code: "unaccounted-content",
  },
  {
    name: "a tracked file edited under skip-worktree",
    plant: (root) => {
      sh(root, "update-index", "--skip-worktree", "readme.md");
      writeFileSync(join(root, "readme.md"), "machine-local\n");
      return join(root, "readme.md");
    },
    state: "inspect",
    code: "unaccounted-content",
  },
  {
    name: "a tracked file edited under assume-unchanged",
    plant: (root) => {
      sh(root, "update-index", "--assume-unchanged", "readme.md");
      writeFileSync(join(root, "readme.md"), "machine-local\n");
      return join(root, "readme.md");
    },
    state: "inspect",
    code: "unaccounted-content",
  },
  {
    name: "a deinitialized submodule with a file in it",
    submodule: true,
    plant: (root) => {
      sh(root, "submodule", "deinit", "-f", "vendor/sub");
      writeFileSync(join(root, "vendor", "sub", "keep.txt"), "keep\n");
      return join(root, "vendor", "sub", "keep.txt");
    },
    state: "inspect",
    code: "unaccounted-content",
  },
];

for (const kind of CONTENT_KINDS) {
  test.skipIf(kind.skip)(
    `I1: ${kind.name} — the preflight says ${kind.state}, and the single removal agrees`,
    async () => {
      const record = kind.submodule
        ? await deliveredSuperWorktree()
        : await deliveredWorktree();
      const witness = kind.plant(record.path);
      quiet(record.id);
      try {
        const [state, codes] = await preflightCodes(record);
        assert.equal(state, kind.state, codes.join(","));
        if (kind.code) assert.ok(codes.includes(kind.code), codes.join(","));
        // A refusal answers or throws; either way nothing was removed.
        const answer = await remove(record.id).then(
          (result) => [result.status, refusalOf(result)],
          (err: unknown) => ["threw", String(err)],
        );
        if (kind.removed ?? kind.state === "ready") {
          assert.equal(answer[0], "retired", answer[1]);
          assert.equal(existsSync(record.path), false);
        } else {
          assert.notEqual(answer[0], "retired", "removal agrees");
          assert.equal(existsSync(witness), true, "the content survives");
          assert.equal(getWorktree(record.id)?.status, "active");
        }
      } finally {
        if (existsSync(join(record.path, "locked")))
          chmodSync(join(record.path, "locked"), 0o755);
      }
    },
  );
}

/* ----------- I2 through the real removal: revivals under the hold ----------- */

test("C1-R4: reviving a holder, its coordinator or a creator during the removal is refused", async () => {
  const record = await deliveredWorktree();
  // The holder `duringRemoval` links, given a coordinator before the hold.
  const holder = `settled-holder-${record.id}`;
  const coordinator = `coordinator-${record.id}`;
  for (const id of [holder, coordinator])
    sessionStore.upsert({
      id,
      harness: "pi",
      agentType: "developer",
      updatedAt: Date.now() - 3 * 86_400_000,
    });
  sessionStore.linkSpawned(coordinator, holder);
  sessionStore.setSettled(coordinator, true);
  const creator = `creator-${record.id}`;
  sessionStore.upsert({
    id: creator,
    harness: "pi",
    agentType: "developer",
    updatedAt: Date.now(),
  });
  const answers: Record<string, string> = {};
  const attempt = (name: string, write: () => unknown) => {
    try {
      const value = write();
      answers[name] = value === false ? "refused" : "written";
    } catch (err) {
      answers[name] =
        err instanceof WorktreeBeingRemovedError ? "refused" : String(err);
    }
  };
  const { result } = await duringRemoval(
    record.id,
    async () => {
      attempt("unsettle holder", () => sessionStore.setSettled(holder, false));
      sessionStore.setArchived(holder, true);
      attempt("unarchive holder", () =>
        sessionStore.setArchived(holder, false),
      );
      attempt("restore holder for a delivery", () =>
        sessionStore.restoreForScheduledDelivery(holder),
      );
      attempt("unsettle coordinator", () =>
        sessionStore.setSettled(coordinator, false),
      );
      attempt("record a creator", () =>
        recordWorktreeCreator(creator, record.id, { source: "backfill" }),
      );
    },
    () => remove(record.id),
  );
  assert.deepEqual(answers, {
    "unsettle holder": "refused",
    "unarchive holder": "refused",
    "restore holder for a delivery": "refused",
    "unsettle coordinator": "refused",
    "record a creator": "refused",
  });
  // Nothing became live, so the removal was right to proceed.
  assert.equal(result.status, "retired", refusalOf(result));
  assert.equal(sessionStore.isSettled(coordinator), true);
});

test("C1-R2: nothing links to, or binds a run to, a worktree once it is removed", async () => {
  const record = await deliveredWorktree();
  const result = await remove(record.id);
  assert.equal(result.status, "retired", refusalOf(result));
  const late = `late-after-${record.id}`;
  sessionStore.upsert({ id: late, harness: "pi", agentType: "developer" });
  assert.throws(
    () => linkSessionToWorktree(late, record.id),
    /has been removed/,
  );
  assert.equal(worktreeIdForSession(late), undefined);
  const run = workflowStore.createRun({
    taskId: 9_001,
    projectId: "cl-proj",
    recipeId: "code-delivery",
    recipeVersion: 1,
    maxIterations: 3,
    maxReviewPasses: 1,
    actor: { kind: "user" },
  });
  assert.throws(
    () =>
      workflowStore.attachRunWorktree(
        run.id,
        { worktreeId: record.id, branch: record.branch },
        { kind: "system" },
      ),
    /has been removed/,
  );
  assert.equal(workflowStore.getRun(run.id)?.worktreeId, undefined);
});

/* --------------- I3: the last look, after every earlier check --------------- */

const LAST_MOMENT: Array<{
  name: string;
  /** Changes the checkout from inside the removal, after its guards answered. */
  change: (record: WorktreeRecord) => void;
  reason: RegExp;
}> = [
  {
    name: "an untracked file written after every earlier check",
    change: (record) =>
      writeFileSync(join(record.path, "late.txt"), "LAST_MOMENT=1\n"),
    reason: /uncommitted changes/,
  },
  {
    name: "a tracked edit hidden by skip-worktree after every earlier check",
    change: (record) => {
      sh(record.path, "update-index", "--skip-worktree", "readme.md");
      writeFileSync(join(record.path, "readme.md"), "LAST_MOMENT=1\n");
    },
    reason: /does not show.*readme\.md \(skip-worktree\)/,
  },
];

for (const moment of LAST_MOMENT) {
  test(`I3: ${moment.name} refuses the removal`, async () => {
    const record = await deliveredWorktree();
    await preflightReady(record);
    const { result } = await duringRemoval(
      record.id,
      async () => moment.change(record),
      () => remove(record.id),
    );
    assert.equal(result.status, "refused");
    assert.match(refusalOf(result), moment.reason);
    stillThere(record);
  });
}

/**
 * C1-S2: the blockers are asked AFTER the content scan, so a session that
 * becomes blocked while the scan's git reads run — the window a late outcome
 * or prompt used to slip through — refuses the removal. Only Git's own
 * removal follows the sample.
 */
test("I3: a blocker that appears during the last content scan refuses the removal", async () => {
  const record = await deliveredWorktree();
  await preflightReady(record);
  const order: string[] = [];
  let blocker: string | undefined;
  // Armed once tracked work stopped: only the LAST scan, inside I3, trips it.
  let armed = false;
  scanHook.during = () => {
    order.push("scan");
    if (armed) blocker = "session late: it started running.";
  };
  try {
    await assert.rejects(
      removeWorktree(record.id, {
        deleteBranch: true,
        stopTrackedWork: async () => {
          armed = true;
        },
        verifyIdle: () => {
          order.push("idle");
          return blocker;
        },
      }),
      WorktreeNoLongerIdleError,
    );
  } finally {
    scanHook.during = undefined;
  }
  assert.equal(order.at(-1), "idle", order.join(" → "));
  stillThere(record);
});
