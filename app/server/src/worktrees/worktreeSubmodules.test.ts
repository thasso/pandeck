/**
 * Submodules on the worktree read surface (`docs/worktree-submodules.md`):
 * change lists that list files changed INSIDE submodules (nested too), per-file
 * diffs resolved hop by hop, gitlink-aware trees, the identity checks that run
 * before any git inside a submodule, caps, and the comment guard. Real linked
 * worktrees, created the way Pandeck creates them (`git worktree add` +
 * `submodule update --init --recursive`). Run:
 *   pnpm --filter @assistant/server test src/worktrees/worktreeSubmodules.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  WorktreeChangesResponse,
  WorktreeFileDiffResponse,
} from "@assistant/shared";

vi.setConfig({ testTimeout: 120_000 });

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "worktree-submodules-")));
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
// Local submodule clones over the `file` transport (see worktrees.test.ts).
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow";
process.env.GIT_CONFIG_VALUE_0 = "always";

const { createWorktree, removeWorktree } = await import("./worktrees.ts");
const { getWorktree } = await import("../db/worktreeStore.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { unregisterWorktree, scanTreeEventForTests } =
  await import("./worktreeWatcher.ts");
const { computeWorktreeStatus } = await import("./worktreeStatus.ts");
const {
  getWorktreeChanges,
  getWorktreeFileContent,
  getWorktreeFileDiff,
  getWorktreeTree,
} = await import("./worktreeDiff.ts");
const {
  cQuotePath,
  cUnquotePath,
  exactGitlinksForTests,
  parseRawZ,
  pathUnderGitlink,
  prefixPatchHeader,
  MAX_SUBMODULE_FILES,
  setSubmoduleLimitsForTests,
} = await import("./worktreeSubmodules.ts");
const { addWorktreeComment } = await import("./worktreeComments.ts");
const { handleWorktreeApi } = await import("./worktreeHttp.ts");
const { gitlinkFromPorcelainV2, gitlinkFromRaw } =
  await import("./worktreeSubmodules.ts");
const { checkoutGitOn, countGitExecutionsForTests } =
  await import("../gitExec.ts");
const { DEFAULT_WORKER_SIDE } = await import("../workers/placement.ts");
const { answerNextInProcessWorkerCallForTests } =
  await import("../workers/inProcessWorker.ts");
const { CHECKOUT_GIT_METHODS } =
  await import("../workerProtocol/checkoutMethods.ts");

type Row = NonNullable<ReturnType<typeof getWorktree>>;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  );
}

function initRepo(path: string, files: Record<string, string>): void {
  mkdirSync(path, { recursive: true });
  sh(path, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(path, name, ".."), { recursive: true });
    writeFileSync(join(path, name), content);
  }
  sh(path, "add", "-A");
  sh(path, "commit", "-qm", "init");
}

// inner  <- nested submodule at lib:deps/inner
// lib    <- submodule at super:vendor/lib
const innerRepo = join(tmp, "inner");
initRepo(innerRepo, { "inner.txt": "inner\n" });
const libRepo = join(tmp, "lib");
initRepo(libRepo, {
  "lib.txt": "lib\n",
  "a.txt": "a\n",
  "move me.txt": "one\ntwo\nthree\nfour\n",
});
sh(libRepo, "submodule", "add", "-q", innerRepo, "deps/inner");
sh(libRepo, "commit", "-qm", "nested");
const superRepo = join(tmp, "super");
initRepo(superRepo, { "readme.md": "hello\n" });
sh(superRepo, "submodule", "add", "-q", libRepo, "vendor/lib");
sh(superRepo, "commit", "-qm", "add lib");

projectStore.put({
  id: "subm",
  name: "Submodules",
  key: "SM",
  description: "",
  status: "active",
  localPaths: [{ path: superRepo, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const created: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
});

async function worktree(name: string): Promise<Row> {
  const record = await createWorktree({ projectId: "subm", name });
  created.push(record.id);
  const row = getWorktree(record.id)!;
  // This file owns every scan it counts.
  await unregisterWorktree(row.id);
  return row;
}

/** Every git call's cwd and args on the checkout side, while `run` runs. */
async function gitCalls<T>(
  run: () => Promise<T>,
): Promise<{ result: T; calls: { cwd: string; args: string[] }[] }> {
  const family = checkoutGitOn(DEFAULT_WORKER_SIDE);
  const calls: { cwd: string; args: string[] }[] = [];
  for (const name of [
    "git",
    "gitOptional",
    "gitOptionalExit",
    "gitReadOnlyOptional",
    "gitReadOnlyOptionalExit",
    "gitBoundedStdout",
  ] as const) {
    const original = family[name] as (...args: unknown[]) => unknown;
    vi.spyOn(family, name).mockImplementation(((
      args: string[],
      cwd: string,
      ...rest: unknown[]
    ) => {
      calls.push({ cwd, args });
      return original(args, cwd, ...rest);
    }) as never);
  }
  const result = await run();
  vi.restoreAllMocks();
  return { result, calls };
}

function paths(changes: WorktreeChangesResponse) {
  return changes.files.map((file) => [file.path, file.status, file.submodule]);
}

const WT = { kind: "workingTree" } as const;

/* ---------------------------------- pure ----------------------------------- */

test("parseRawZ reads modes, oids, statuses and rename pairs", () => {
  const z = "0".repeat(40);
  const a = "a".repeat(40);
  const rows = parseRawZ(
    [
      `:100644 100644 ${a} ${z} M`,
      "x y.txt",
      `:160000 160000 ${a} ${a} M`,
      "vendor/lib",
      `:100644 100644 ${a} ${a} R087`,
      "old name",
      "new\tname",
      "",
    ].join("\0"),
  );
  assert.deepEqual(
    rows.map((row) => [row.status, row.path, row.oldPath, row.newMode]),
    [
      ["M", "x y.txt", undefined, "100644"],
      ["M", "vendor/lib", undefined, "160000"],
      ["R", "new\tname", "old name", "100644"],
    ],
  );
});

test("C-quoted header paths round-trip and renames get the submodule prefix", () => {
  for (const path of ["plain.txt", "tab\there", 'q"uote', "café", "new\nline"])
    assert.equal(cUnquotePath(cQuotePath(path)), path);
  assert.equal(cQuotePath("plain.txt"), "plain.txt");
  const patch = [
    "diff --git a/vendor/lib/a b/vendor/lib/b",
    "similarity index 90%",
    "rename from a",
    'rename to "tab\\there"',
    "@@ -1 +1 @@",
    "rename from untouched",
  ].join("\n");
  assert.deepEqual(prefixPatchHeader(patch, "vendor/lib").split("\n"), [
    "diff --git a/vendor/lib/a b/vendor/lib/b",
    "similarity index 90%",
    "rename from vendor/lib/a",
    'rename to "vendor/lib/tab\\there"',
    "@@ -1 +1 @@",
    "rename from untouched",
  ]);
});

test("the exact-index probe works through its own env, on unusual names", async () => {
  const repo = join(tmp, "probe");
  initRepo(repo, { "f.txt": "f\n" });
  const oid = sh(repo, "rev-parse", "HEAD").trim();
  const names = ["we ird*?[x]", ":lead", "new\nline", "dir/nested link"];
  for (const name of names)
    sh(repo, "update-index", "--add", "--cacheinfo", `160000,${oid},${name}`);
  mkdirSync(join(repo, "plain"), { recursive: true });
  writeFileSync(join(repo, "plain", "x"), "x\n");
  sh(repo, "add", "plain/x");
  // A pinned literal-pathspec env in the server process must not disable the
  // probe's own (escaped) magic.
  process.env.GIT_LITERAL_PATHSPECS = "1";
  try {
    const row = { id: "probe", path: repo } as Row;
    assert.deepEqual(
      (await exactGitlinksForTests(row, [...names, "plain"])).sort(),
      [...names].sort(),
    );
  } finally {
    delete process.env.GIT_LITERAL_PATHSPECS;
  }
});

test("the porcelain and raw classifiers name every gitlink shape", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const z = "0".repeat(40);
  const v2 = (rest: string) => gitlinkFromPorcelainV2(rest);
  // Content dirt; a staged pointer bump; neither touches a plain file.
  assert.deepEqual(v2(`1 .M S.M. 160000 160000 160000 ${a} ${a} lib`), {
    path: "lib",
    kind: "modified",
    oldOid: a,
    newOid: a,
    dirty: true,
  });
  assert.deepEqual(v2(`1 M. S... 160000 160000 160000 ${a} ${b} lib`), {
    path: "lib",
    kind: "modified",
    oldOid: a,
    newOid: b,
  });
  assert.equal(v2(`1 .M N... 100644 100644 100644 ${a} ${a} f.txt`), undefined);
  assert.equal(
    v2(`1 A. S... 000000 160000 160000 ${z} ${a} lib`)?.kind,
    "added",
  );
  assert.equal(
    v2(`1 .D S... 160000 160000 000000 ${a} ${a} lib`)?.kind,
    "deleted",
  );
  assert.equal(
    v2(`1 .T S... 160000 160000 100644 ${a} ${a} lib`)?.kind,
    "type-changed",
  );
  assert.equal(
    v2(`2 R. S... 160000 160000 160000 ${a} ${a} R100 moved`)?.kind,
    "renamed",
  );
  assert.equal(
    v2(`u UU S... 160000 160000 160000 160000 ${a} ${b} ${a} lib`)?.kind,
    "conflicted",
  );
  // Raw: a commit side carries its oid; a working-tree side never does.
  const raw = parseRawZ(`:160000 160000 ${a} ${b} M\0lib\0`)[0]!;
  assert.deepEqual(gitlinkFromRaw(raw, true), {
    path: "lib",
    kind: "modified",
    oldOid: a,
    newOid: b,
  });
  assert.equal(gitlinkFromRaw(raw, false)?.newOid, undefined);
  const typeChange = parseRawZ(`:160000 100644 ${a} ${b} T\0lib\0`)[0]!;
  assert.equal(gitlinkFromRaw(typeChange, true)?.kind, "type-changed");
  // A path that did not decode losslessly is never provenance.
  const lossy = parseRawZ(`:160000 160000 ${a} ${b} M\0li\uFFFDb\0`)[0]!;
  assert.equal(gitlinkFromRaw(lossy, true)?.kind, "unverified");
  assert.equal(
    v2(`1 .M S.M. 160000 160000 160000 ${a} ${a} li\uFFFDb`)?.kind,
    "unverified",
  );
});

/* ------------------------------ working tree ------------------------------- */

test("working-tree changes inside a submodule and a nested one replace the gitlink row", async () => {
  const row = await worktree("wt-dirty");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "lib\nmore\n");
  writeFileSync(join(lib, "new file.txt"), "fresh\n");
  writeFileSync(join(lib, "deps/inner/inner.txt"), "inner\nedited\n");

  const plain = await getWorktreeChanges(row, WT);
  assert.deepEqual(paths(plain), [["vendor/lib", "modified", undefined]]);
  assert.equal(plain.submodules, undefined);

  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [
    ["vendor/lib/deps/inner/inner.txt", "modified", "vendor/lib/deps/inner"],
    ["vendor/lib/lib.txt", "modified", "vendor/lib"],
    ["vendor/lib/new file.txt", "untracked", "vendor/lib"],
  ]);
  assert.deepEqual(changes.totals, { files: 3, additions: 3, deletions: 0 });
  const [outer, inner] = changes.submodules!;
  assert.equal(outer!.path, "vendor/lib");
  assert.equal(outer!.dirty, true);
  assert.equal(outer!.files, 2);
  assert.equal(outer!.subtreeFiles, 3);
  assert.equal(outer!.unexpanded, undefined);
  assert.ok(outer!.checkoutOid);
  assert.equal(inner!.path, "vendor/lib/deps/inner");
  assert.equal(inner!.parent, "vendor/lib");
  // Nested roots carry their dirt too, from status in the enclosing repo.
  assert.equal(inner!.dirty, true);
  assert.equal(inner!.subtreeFiles, 1);

  // The status scan and the watcher's snapshot stay superproject-only and
  // spawn nothing in the submodule.
  const status = await gitCalls(() =>
    computeWorktreeStatus(row, { force: true }),
  );
  assert.equal(status.result.filesChanged, 1);
  assert.ok(status.calls.every((call) => !call.cwd.startsWith(lib)));
  const event = await gitCalls(() => scanTreeEventForTests(row, undefined));
  assert.deepEqual(
    event.result.changes?.files.map((file) => file.path),
    ["vendor/lib"],
  );
  assert.ok(event.calls.every((call) => !call.cwd.startsWith(lib)));
});

test("a submodule file's diff is read in the submodule with superproject paths", async () => {
  const row = await worktree("wt-diff");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "lib\nmore\n");
  writeFileSync(join(lib, "new file.txt"), "fresh\n");
  writeFileSync(join(lib, "deps/inner/inner.txt"), "inner\nedited\n");

  const diff = await getWorktreeFileDiff(row, "vendor/lib/lib.txt", WT);
  assert.equal(diff.submodule, "vendor/lib");
  assert.equal(diff.status, "modified");
  assert.equal(diff.oldContent, "lib\n");
  assert.equal(diff.newContent, "lib\nmore\n");
  assert.match(
    diff.diff,
    /^diff --git a\/vendor\/lib\/lib\.txt b\/vendor\/lib\/lib\.txt$/m,
  );
  assert.match(diff.diff, /^\+\+\+ b\/vendor\/lib\/lib\.txt$/m);
  assert.equal(diff.newOid, undefined);

  const nested = await getWorktreeFileDiff(
    row,
    "vendor/lib/deps/inner/inner.txt",
    WT,
  );
  assert.equal(nested.submodule, "vendor/lib/deps/inner");
  assert.match(nested.diff, /a\/vendor\/lib\/deps\/inner\/inner\.txt/);

  const untracked = await getWorktreeFileDiff(
    row,
    "vendor/lib/new file.txt",
    WT,
  );
  assert.equal(untracked.status, "untracked");
  assert.equal(untracked.newContent, "fresh\n");

  // A per-file read never lists the whole submodule.
  const counted = await countGitExecutionsForTests(() =>
    getWorktreeFileDiff(row, "vendor/lib/lib.txt", WT, { status: "modified" }),
  );
  assert.ok(counted.executions <= 16, `spawned ${counted.executions}`);

  await assert.rejects(
    () => getWorktreeFileDiff(row, "vendor/lib/a.txt", WT),
    /not changed/,
  );
});

test("commits inside the submodule and a staged pointer bump both list", async () => {
  const row = await worktree("wt-commits");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "a.txt"), "a\nb\n");
  sh(lib, "commit", "-qam", "inner commit");
  let changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [
    ["vendor/lib/a.txt", "modified", "vendor/lib"],
  ]);
  const before = changes.submodules![0]!;
  assert.notEqual(before.checkoutOid, before.oldOid);

  // Staged with a clean checkout: `1 M. S...`.
  sh(row.path, "add", "vendor/lib");
  changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [
    ["vendor/lib/a.txt", "modified", "vendor/lib"],
  ]);
  const staged = changes.submodules![0]!;
  assert.equal(staged.newOid, staged.checkoutOid);
  assert.equal(staged.dirty, undefined);

  // Pointer moved to an identical tree: nothing inside to list, so the
  // gitlink row stays.
  sh(row.path, "commit", "-qm", "bump");
  sh(lib, "commit", "-q", "--allow-empty", "-m", "empty");
  changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [["vendor/lib", "modified", undefined]]);
  assert.equal(changes.submodules![0]!.subtreeFiles, 0);
});

test("an inner rename lists once and diffs from either side, hinted or not", async () => {
  const row = await worktree("wt-rename");
  const lib = join(row.path, "vendor/lib");
  sh(lib, "mv", "move me.txt", "moved\there.txt");
  writeFileSync(join(lib, "a.txt"), "a\nb\n");
  sh(lib, "rm", "-q", "lib.txt");
  writeFileSync(join(lib, "added.txt"), "added\n");
  sh(lib, "add", "added.txt");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  const renamed = changes.files.find((file) => file.status === "renamed")!;
  assert.equal(renamed.path, "vendor/lib/moved\there.txt");
  assert.equal(renamed.oldPath, "vendor/lib/move me.txt");

  for (const [path, hints] of [
    [renamed.path, { oldPath: renamed.oldPath!, status: "renamed" as const }],
    [renamed.path, {}],
    [renamed.oldPath!, {}],
    [renamed.path, { oldPath: "vendor/lib/a.txt", status: "added" as const }],
  ] as const) {
    const diff = await getWorktreeFileDiff(row, path, WT, hints);
    assert.equal(diff.status, "renamed", JSON.stringify([path, hints]));
    assert.equal(diff.path, renamed.path);
    assert.equal(diff.oldPath, renamed.oldPath);
    assert.equal(diff.oldContent, "one\ntwo\nthree\nfour\n");
    assert.match(diff.diff, /^rename from vendor\/lib\/move me\.txt$/m);
    assert.match(diff.diff, /^rename to "vendor\/lib\/moved\\there\.txt"$/m);
  }
  // A real add/delete agreeing with the listing is trusted as is.
  const added = await getWorktreeFileDiff(row, "vendor/lib/added.txt", WT, {
    status: "added",
  });
  assert.equal(added.status, "added");
  const deleted = await getWorktreeFileDiff(row, "vendor/lib/lib.txt", WT);
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.oldContent, "lib\n");
});

test("a symlink diffs as its link text; the Files view still reads its target", async () => {
  const row = await worktree("wt-link");
  const lib = join(row.path, "vendor/lib");
  symlinkSync("lib.txt", join(lib, "link.txt"));
  const diff = await getWorktreeFileDiff(row, "vendor/lib/link.txt", WT);
  assert.equal(diff.status, "untracked");
  assert.equal(diff.newContent, "lib.txt");
  const file = await getWorktreeFileContent(row, "vendor/lib/link.txt");
  assert.equal(file.content, "lib\n");
});

test("a nested gitlink row diffs as its pointer line, whatever diff.submodule says", async () => {
  const row = await worktree("wt-nested-row");
  const lib = join(row.path, "vendor/lib");
  sh(join(lib, "deps/inner"), "commit", "-q", "--allow-empty", "-m", "moved");
  sh(lib, "config", "diff.submodule", "log");
  sh(lib, "add", "deps/inner");
  sh(lib, "commit", "-qm", "bump inner");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  // The nested root moved to an identical tree: its row stays, inside lib.
  assert.deepEqual(paths(changes), [
    ["vendor/lib/deps/inner", "modified", "vendor/lib"],
  ]);
  const diff = await getWorktreeFileDiff(row, "vendor/lib/deps/inner", WT, {
    status: "modified",
  });
  assert.equal(diff.oldContent, "");
  assert.equal(diff.newContent, "");
  assert.match(diff.diff, /^-Subproject commit [0-9a-f]{40}$/m);
  assert.match(diff.diff, /^\+Subproject commit [0-9a-f]{40}$/m);
});

test("a submodule git is told to ignore stays ignored, as in git status", async () => {
  const row = await worktree("wt-ignore");
  ignoreLib(row, "dirty");
  writeFileSync(join(row.path, "vendor/lib/lib.txt"), "dirty\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [[".gitmodules", "modified", undefined]]);
  assert.equal(changes.submodules, undefined);
});

/** Set `ignore` for vendor/lib in the worktree's `.gitmodules` (uncommitted):
 * `git config` in a linked worktree would write the SHARED repository config. */
function ignoreLib(row: Row, mode: string): void {
  const gitmodules = join(row.path, ".gitmodules");
  writeFileSync(
    gitmodules,
    readFileSync(gitmodules, "utf8").replace(
      /(path = vendor\/lib\n)/,
      `$1\tignore = ${mode}\n`,
    ),
  );
}

test("ignore=dirty lists only what the submodule's commits changed, as git status does", async () => {
  const row = await worktree("wt-ignore-dirty");
  const lib = join(row.path, "vendor/lib");
  ignoreLib(row, "dirty");
  writeFileSync(join(lib, "a.txt"), "a\ncommitted\n");
  sh(lib, "commit", "-qam", "inner commit");
  // Dirt git status does not report under ignore=dirty.
  writeFileSync(join(lib, "a.txt"), "a\ncommitted\nand later\n");
  writeFileSync(join(lib, "lib.txt"), "lib\nedited\n");
  writeFileSync(join(lib, "u.txt"), "untracked\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(
    paths(changes).filter(([path]) => String(path).startsWith("vendor/")),
    [["vendor/lib/a.txt", "modified", "vendor/lib"]],
  );
  const lib0 = changes.submodules?.find((entry) => entry.path === "vendor/lib");
  assert.equal(lib0?.dirty, undefined);
  // The file opens at the checkout's HEAD, the way it was listed.
  const diff = await getWorktreeFileDiff(row, "vendor/lib/a.txt", WT, {
    status: "modified",
  });
  assert.equal(diff.newContent, "a\ncommitted\n");
  await assert.rejects(
    () => getWorktreeFileDiff(row, "vendor/lib/u.txt", WT),
    /not changed/,
  );
});

test("ignore=untracked drops the submodule's untracked files and keeps its edits", async () => {
  const row = await worktree("wt-ignore-untracked");
  const lib = join(row.path, "vendor/lib");
  ignoreLib(row, "untracked");
  writeFileSync(join(lib, "lib.txt"), "lib\nedited\n");
  writeFileSync(join(lib, "u.txt"), "untracked\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(
    paths(changes).filter(([path]) => String(path).startsWith("vendor/")),
    [["vendor/lib/lib.txt", "modified", "vendor/lib"]],
  );
  await assert.rejects(
    () => getWorktreeFileDiff(row, "vendor/lib/u.txt", WT),
    /not changed/,
  );
});

test("an added submodule keeps its row; a broken git dir is unverified, not missing commits", async () => {
  const row = await worktree("wt-added");
  sh(row.path, "submodule", "add", "-q", innerRepo, "extra");
  const added = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  const extra = added.submodules?.find((entry) => entry.path === "extra");
  assert.equal(extra?.unexpanded, "added");
  assert.ok(added.files.some((file) => file.path === "extra"));

  const broken = await worktree("wt-broken");
  const head = commitPointerMove(broken);
  const moduleDir = sh(
    join(broken.path, "vendor/lib"),
    "rev-parse",
    "--absolute-git-dir",
  ).trim();
  rmSync(join(moduleDir, "HEAD"));
  const changes = await getWorktreeChanges(
    broken,
    { kind: "range", from: broken.baseCommit, to: head },
    { expandSubmodules: true },
  );
  assert.equal(changes.submodules![0]!.unexpanded, "unverified");
});

test("a nested submodule whose only change is an untracked file lists that file", async () => {
  const row = await worktree("wt-nested-untracked");
  const inner = join(row.path, "vendor/lib/deps/inner");
  writeFileSync(join(inner, "fresh.txt"), "fresh\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(paths(changes), [
    ["vendor/lib/deps/inner/fresh.txt", "untracked", "vendor/lib/deps/inner"],
  ]);
  assert.equal(
    changes.submodules?.find((entry) => entry.path === "vendor/lib/deps/inner")
      ?.dirty,
    true,
  );
  const diff = await getWorktreeFileDiff(
    row,
    "vendor/lib/deps/inner/fresh.txt",
    WT,
    { status: "untracked" },
  );
  assert.equal(diff.newContent, "fresh\n");
});

test("an untracked file recreated at a rename's old path opens as itself", async () => {
  const row = await worktree("wt-rename-reuse");
  const lib = join(row.path, "vendor/lib");
  sh(lib, "mv", "move me.txt", "moved.txt");
  writeFileSync(join(lib, "move me.txt"), "brand new\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.deepEqual(
    paths(changes).filter(([path]) => String(path).includes("mov")),
    [
      ["vendor/lib/move me.txt", "untracked", "vendor/lib"],
      ["vendor/lib/moved.txt", "renamed", "vendor/lib"],
    ],
  );
  for (const hints of [{ status: "untracked" as const }, {}]) {
    const reused = await getWorktreeFileDiff(
      row,
      "vendor/lib/move me.txt",
      WT,
      hints,
    );
    assert.equal(reused.status, "untracked", JSON.stringify(hints));
    assert.equal(reused.path, "vendor/lib/move me.txt");
    assert.equal(reused.newContent, "brand new\n");
  }
  const renamed = await getWorktreeFileDiff(row, "vendor/lib/moved.txt", WT, {
    oldPath: "vendor/lib/move me.txt",
    status: "renamed",
  });
  assert.equal(renamed.status, "renamed");
});

test("a submodule file too large to show whole answers truncated, not an error", async () => {
  const row = await worktree("wt-huge");
  const lib = join(row.path, "vendor/lib");
  const line = `${"0123456789abcdef".repeat(8)}\n`;
  writeFileSync(join(lib, "huge.txt"), line.repeat(110_000)); // ~14 MB
  sh(lib, "add", "huge.txt");
  sh(lib, "commit", "-qm", "huge");
  // The recorded pointer holds the file too, so the edit is a modification.
  sh(row.path, "commit", "-qam", "bump lib");
  writeFileSync(join(lib, "huge.txt"), `changed\n${line.repeat(110_000)}`);
  const diff = await getWorktreeFileDiff(row, "vendor/lib/huge.txt", WT, {
    status: "modified",
  });
  assert.equal(diff.status, "modified");
  assert.equal(diff.truncated, true);
});

test("an unresolved nested gitlink keeps one conflicted row and opens as it", async () => {
  const row = await worktree("wt-nested-conflict");
  const lib = join(row.path, "vendor/lib");
  const inner = join(lib, "deps/inner");
  const base = sh(lib, "rev-parse", "HEAD").trim();
  const innerBase = sh(inner, "rev-parse", "HEAD").trim();
  sh(inner, "commit", "-q", "--allow-empty", "-m", "one");
  const one = sh(inner, "rev-parse", "HEAD").trim();
  sh(inner, "checkout", "-q", innerBase);
  sh(inner, "commit", "-q", "--allow-empty", "-m", "two");
  const two = sh(inner, "rev-parse", "HEAD").trim();
  sh(lib, "checkout", "-q", "-b", "one");
  sh(inner, "checkout", "-q", one);
  sh(lib, "commit", "-qam", "inner to one");
  sh(lib, "checkout", "-q", "-b", "two", base);
  sh(lib, "submodule", "update", "-q");
  sh(inner, "checkout", "-q", two);
  sh(lib, "commit", "-qam", "inner to two");
  assert.throws(() => sh(lib, "merge", "-q", "one"));
  assert.match(sh(lib, "status", "--porcelain=v2"), /^u .* deps\/inner$/m);

  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  const nested = changes.submodules?.find(
    (entry) => entry.path === "vendor/lib/deps/inner",
  );
  assert.equal(nested?.unexpanded, "conflicted");
  assert.equal(
    changes.files.filter((file) => file.path === "vendor/lib/deps/inner")
      .length,
    1,
  );
  const opened = await getWorktreeFileDiff(row, "vendor/lib/deps/inner", WT);
  assert.equal(opened.submodule, "vendor/lib");
  assert.equal(opened.oldContent, "");
});

test("a nested root kept as one row by a cap still opens", async () => {
  const row = await worktree("wt-capped-open");
  writeFileSync(join(row.path, "vendor/lib/deps/inner/fresh.txt"), "fresh\n");
  const reset = setSubmoduleLimitsForTests({ depth: 1 });
  try {
    const changes = await getWorktreeChanges(row, WT, {
      expandSubmodules: true,
    });
    assert.deepEqual(paths(changes), [
      ["vendor/lib/deps/inner", "modified", "vendor/lib"],
    ]);
    const opened = await getWorktreeFileDiff(row, "vendor/lib/deps/inner", WT, {
      status: "modified",
    });
    assert.equal(opened.status, "modified");
    assert.equal(opened.submodule, "vendor/lib");
  } finally {
    reset();
  }
});

/* ---------------------------------- ranges --------------------------------- */

test("a committed pointer move expands in from..to and from-only ranges", async () => {
  const row = await worktree("wt-range");
  const base = row.baseCommit;
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "a.txt"), "a\nranged\n");
  sh(lib, "commit", "-qam", "inner change");
  sh(row.path, "commit", "-qam", "bump lib");
  const head = sh(row.path, "rev-parse", "HEAD").trim();

  const committed = await getWorktreeChanges(
    row,
    { kind: "range", from: base, to: head },
    { expandSubmodules: true },
  );
  assert.deepEqual(paths(committed), [
    ["vendor/lib/a.txt", "modified", "vendor/lib"],
  ]);
  // The checkout moves on; the committed range still reads the recorded side.
  writeFileSync(join(lib, "a.txt"), "a\nlater\n");
  const diff = await getWorktreeFileDiff(row, "vendor/lib/a.txt", {
    kind: "range",
    from: base,
    to: head,
  });
  assert.equal(diff.newContent, "a\nranged\n");

  const branch = await getWorktreeChanges(
    row,
    { kind: "range", from: base },
    { expandSubmodules: true },
  );
  assert.deepEqual(paths(branch), [
    ["vendor/lib/a.txt", "modified", "vendor/lib"],
  ]);
  const live = await getWorktreeFileDiff(row, "vendor/lib/a.txt", {
    kind: "range",
    from: base,
  });
  assert.equal(live.newContent, "a\nlater\n");
});

test("a pointer to a commit the submodule lacks falls back to the gitlink row", async () => {
  const row = await worktree("wt-missing");
  sh(
    row.path,
    "update-index",
    "--cacheinfo",
    `160000,${"1".repeat(40)},vendor/lib`,
  );
  sh(row.path, "commit", "-qm", "dangling pointer");
  const head = sh(row.path, "rev-parse", "HEAD").trim();
  const changes = await getWorktreeChanges(
    row,
    { kind: "range", from: row.baseCommit, to: head },
    { expandSubmodules: true },
  );
  assert.deepEqual(paths(changes), [["vendor/lib", "modified", undefined]]);
  assert.equal(changes.submodules![0]!.unexpanded, "commits-missing");
});

test("a moved submodule keeps one row with its reason", async () => {
  const row = await worktree("wt-moved");
  sh(row.path, "mv", "vendor/lib", "vendor/moved");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  const moved = changes.submodules?.find(
    (entry) => entry.path === "vendor/moved",
  );
  assert.equal(moved?.unexpanded, "renamed");
  assert.ok(
    changes.files.some(
      (file) => file.path === "vendor/moved" && file.status === "renamed",
    ),
    JSON.stringify(paths(changes)),
  );
});

test("a nested file in a committed range reads the recorded commits, not the checkout", async () => {
  const row = await worktree("wt-nested-range");
  const lib = join(row.path, "vendor/lib");
  const inner = join(lib, "deps/inner");
  writeFileSync(join(inner, "inner.txt"), "inner\ncommitted\n");
  sh(inner, "commit", "-qam", "inner change");
  sh(lib, "commit", "-qam", "bump inner");
  sh(row.path, "commit", "-qam", "bump lib");
  const head = sh(row.path, "rev-parse", "HEAD").trim();
  // The checkout moves on after the commit.
  writeFileSync(join(inner, "inner.txt"), "inner\nlater\n");
  const scope = { kind: "range", from: row.baseCommit, to: head } as const;
  const changes = await getWorktreeChanges(row, scope, {
    expandSubmodules: true,
  });
  assert.deepEqual(paths(changes), [
    ["vendor/lib/deps/inner/inner.txt", "modified", "vendor/lib/deps/inner"],
  ]);
  const diff = await getWorktreeFileDiff(
    row,
    "vendor/lib/deps/inner/inner.txt",
    scope,
    { status: "modified" },
  );
  assert.equal(diff.submodule, "vendor/lib/deps/inner");
  assert.equal(diff.oldContent, "inner\n");
  assert.equal(diff.newContent, "inner\ncommitted\n");
});

test("one file's diff costs the same however much else changed in its submodule", async () => {
  const row = await worktree("wt-cost");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "lib\nmore\n");
  const read = () =>
    countGitExecutionsForTests(() =>
      getWorktreeFileDiff(row, "vendor/lib/lib.txt", WT, {
        status: "modified",
      }),
    );
  const small = (await read()).executions;
  mkdirSync(join(lib, "bulk"));
  for (let index = 0; index < 300; index += 1)
    writeFileSync(join(lib, "bulk", `f${index}.txt`), "x\n");
  const large = (await read()).executions;
  assert.equal(large, small);
});

/** Drive the worktree HTTP handler: status and parsed JSON body. */
async function http(
  pathname: string,
): Promise<{ status: number; body: unknown }> {
  let status = 0;
  let raw = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: string | Buffer) {
      raw = chunk ? chunk.toString() : "";
    },
  } as unknown as ServerResponse;
  await handleWorktreeApi(
    { method: "GET" } as IncomingMessage,
    res,
    new URL(`http://x${pathname}`),
    () => ({}),
  );
  return { status, body: raw ? JSON.parse(raw) : undefined };
}

test("the HTTP routes list submodule files and pass a row's hints through", async () => {
  const row = await worktree("wt-http");
  const lib = join(row.path, "vendor/lib");
  sh(lib, "mv", "move me.txt", "moved.txt");
  writeFileSync(join(lib, "lib.txt"), "lib\nmore\n");
  const base = `/api/worktrees/${encodeURIComponent(row.id)}`;

  const listed = await http(`${base}/changes`);
  assert.equal(listed.status, 200);
  const changes = listed.body as WorktreeChangesResponse;
  assert.deepEqual(paths(changes), [
    ["vendor/lib/lib.txt", "modified", "vendor/lib"],
    ["vendor/lib/moved.txt", "renamed", "vendor/lib"],
  ]);
  assert.equal(changes.submodules?.[0]?.path, "vendor/lib");

  const query = (params: Record<string, string>) =>
    new URLSearchParams(params).toString();
  const hinted = await http(
    `${base}/file-diff?${query({
      path: "vendor/lib/moved.txt",
      oldPath: "vendor/lib/move me.txt",
      status: "renamed",
    })}`,
  );
  assert.equal(hinted.status, 200);
  const diff = hinted.body as WorktreeFileDiffResponse;
  assert.equal(diff.status, "renamed");
  assert.equal(diff.oldPath, "vendor/lib/move me.txt");
  assert.equal(diff.submodule, "vendor/lib");

  // An unknown status hint is dropped, not trusted; the answer still holds.
  const bogus = await http(
    `${base}/file-diff?${query({ path: "vendor/lib/lib.txt", status: "bogus" })}`,
  );
  assert.equal(bogus.status, 200);
  assert.equal((bogus.body as WorktreeFileDiffResponse).status, "modified");

  const missing = await http(
    `${base}/file-diff?${query({ path: "vendor/lib/a.txt" })}`,
  );
  assert.equal(missing.status, 400);
});

/* -------------------------------- identity --------------------------------- */

/**
 * A committed pointer move plus a superproject edit, so a range lists both
 * without the superproject's own `git status` (which recurses into the
 * submodule itself) touching what a test is about to break.
 */
function commitPointerMove(row: Row): string {
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "lib\nmoved\n");
  sh(lib, "commit", "-qam", "inner");
  writeFileSync(join(row.path, "readme.md"), "hello\nchanged\n");
  sh(row.path, "commit", "-qam", "bump");
  return sh(row.path, "rev-parse", "HEAD").trim();
}

async function assertNoGitInside(
  row: Row,
  inside: string,
  expected: string,
  scope: Parameters<typeof getWorktreeChanges>[1] = WT,
) {
  if (scope.kind === "workingTree")
    writeFileSync(join(row.path, "readme.md"), "hello\nchanged\n");
  const { result, calls } = await gitCalls(() =>
    getWorktreeChanges(row, scope, { expandSubmodules: true }),
  );
  assert.ok(
    calls.every((call) => !call.cwd.startsWith(inside)),
    `git ran in ${inside}: ${JSON.stringify(calls.filter((c) => c.cwd.startsWith(inside)))}`,
  );
  const sub = result.submodules?.find((entry) => entry.path === "vendor/lib");
  assert.equal(sub?.unexpanded, expected);
  // Superproject rows survive a submodule's fallback.
  assert.ok(result.files.some((file) => file.path === "readme.md"));
  assert.ok(result.files.some((file) => file.path === "vendor/lib"));
}

test("a gitfile pointing outside the parent's modules runs no git there", async () => {
  const row = await worktree("wt-foreign");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "dirty\n");
  writeFileSync(join(lib, ".git"), `gitdir: ${join(superRepo, ".git")}\n`);
  await assertNoGitInside(row, lib, "unverified");
});

test("a symlinked .git runs no git there", async () => {
  const row = await worktree("wt-symlink-git");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "dirty\n");
  const target = readFileSync(join(lib, ".git"), "utf8")
    .replace(/^gitdir: /, "")
    .trim();
  rmSync(join(lib, ".git"));
  symlinkSync(join(lib, target), join(lib, ".git"));
  await assertNoGitInside(row, lib, "unverified");
});

test("a modules directory symlinked elsewhere runs no git there", async () => {
  const row = await worktree("wt-modules-link");
  const lib = join(row.path, "vendor/lib");
  const head = commitPointerMove(row);
  const gitDir = sh(row.path, "rev-parse", "--absolute-git-dir").trim();
  const moved = join(tmp, "moved-modules");
  renameSync(join(gitDir, "modules"), moved);
  symlinkSync(moved, join(gitDir, "modules"));
  await assertNoGitInside(row, lib, "unverified", {
    kind: "range",
    from: row.baseCommit,
    to: head,
  });
});

test("a commondir pointing outside runs no git there", async () => {
  const row = await worktree("wt-commondir");
  const lib = join(row.path, "vendor/lib");
  const head = commitPointerMove(row);
  const moduleDir = sh(lib, "rev-parse", "--absolute-git-dir").trim();
  writeFileSync(join(moduleDir, "commondir"), `${join(superRepo, ".git")}\n`);
  await assertNoGitInside(row, lib, "unverified", {
    kind: "range",
    from: row.baseCommit,
    to: head,
  });
});

test("a gitfile through a symlink inside the modules dir runs no git there", async () => {
  const row = await worktree("wt-inbase-link");
  const lib = join(row.path, "vendor/lib");
  const head = commitPointerMove(row);
  const moduleDir = sh(lib, "rev-parse", "--absolute-git-dir").trim();
  const alias = join(moduleDir, "..", "alias");
  symlinkSync(moduleDir, alias);
  writeFileSync(join(lib, ".git"), `gitdir: ${alias}\n`);
  await assertNoGitInside(row, lib, "unverified", {
    kind: "range",
    from: row.baseCommit,
    to: head,
  });
});

test("a gitfile that steps through a symlink and back out, or ends in CR, runs no git there", async () => {
  for (const [name, pointer] of [
    [
      "wt-link-detour",
      (target: string, lib: string) => {
        // `detour/..` lands where `target`'s parent is, but only by following
        // the link: git would open the same place, the walk must refuse it.
        const parent = join(target, "..");
        symlinkSync(join(parent, "elsewhere"), join(lib, "detour"));
        mkdirSync(join(parent, "elsewhere"), { recursive: true });
        return `gitdir: ${join(lib, "detour")}/../${target.split("/").pop()}\n`;
      },
    ],
    ["wt-cr-gitfile", (target: string) => `gitdir: ${target}\r\n`],
    [
      "wt-bad-utf8",
      (target: string) =>
        Buffer.concat([
          Buffer.from(`gitdir: ${target}`),
          Buffer.from([0xff]),
          Buffer.from("\n"),
        ]),
    ],
  ] as const) {
    const row = await worktree(name);
    const lib = join(row.path, "vendor/lib");
    const head = commitPointerMove(row);
    const target = sh(lib, "rev-parse", "--absolute-git-dir").trim();
    writeFileSync(join(lib, ".git"), pointer(target, lib));
    await assertNoGitInside(row, lib, "unverified", {
      kind: "range",
      from: row.baseCommit,
      to: head,
    });
  }
});

test("a commondir naming a symlink inside the git dir runs no git there", async () => {
  const row = await worktree("wt-commondir-link");
  const lib = join(row.path, "vendor/lib");
  const head = commitPointerMove(row);
  const moduleDir = sh(lib, "rev-parse", "--absolute-git-dir").trim();
  symlinkSync(join(superRepo, ".git"), join(moduleDir, "elsewhere"));
  writeFileSync(join(moduleDir, "commondir"), "elsewhere\n");
  await assertNoGitInside(row, lib, "unverified", {
    kind: "range",
    from: row.baseCommit,
    to: head,
  });
});

test("a nested submodule replaced by a plain folder diffs its files in the outer repo", async () => {
  const row = await worktree("wt-type-change");
  const lib = join(row.path, "vendor/lib");
  sh(lib, "rm", "-q", "deps/inner");
  mkdirSync(join(lib, "deps/inner"), { recursive: true });
  writeFileSync(join(lib, "deps/inner/plain.txt"), "plain\n");
  sh(lib, "add", "-A");
  sh(lib, "commit", "-qm", "inline inner");
  sh(row.path, "commit", "-qam", "bump");
  const head = sh(row.path, "rev-parse", "HEAD").trim();
  const scope = { kind: "range", from: row.baseCommit, to: head } as const;
  const changes = await getWorktreeChanges(row, scope, {
    expandSubmodules: true,
  });
  assert.ok(
    changes.files.some(
      (file) =>
        file.path === "vendor/lib/deps/inner/plain.txt" &&
        file.submodule === "vendor/lib",
    ),
    JSON.stringify(paths(changes)),
  );
  const diff = await getWorktreeFileDiff(
    row,
    "vendor/lib/deps/inner/plain.txt",
    scope,
  );
  assert.equal(diff.status, "added");
  assert.equal(diff.submodule, "vendor/lib");
  assert.equal(diff.newContent, "plain\n");
});

test("a commit range runs no git in a clone standing where a gitlink used to be", async () => {
  const row = await worktree("wt-replaced-clone");
  const lib = join(row.path, "vendor/lib");
  const head = commitPointerMove(row);
  sh(row.path, "rm", "-q", "-f", "vendor/lib");
  mkdirSync(lib, { recursive: true });
  sh(lib, "init", "-q");
  writeFileSync(join(lib, "x.txt"), "x\n");
  const { result, calls } = await gitCalls(() =>
    getWorktreeChanges(
      row,
      { kind: "range", from: row.baseCommit, to: head },
      { expandSubmodules: true },
    ),
  );
  assert.ok(
    calls.every((call) => !call.cwd.startsWith(lib)),
    JSON.stringify(calls.filter((call) => call.cwd.startsWith(lib))),
  );
  assert.equal(result.submodules?.[0]?.unexpanded, "unverified");
  await assert.rejects(
    () =>
      getWorktreeFileDiff(row, "vendor/lib/lib.txt", {
        kind: "range",
        from: row.baseCommit,
        to: head,
      }),
    /not changed/,
  );
});

test("a from-only range runs no git in a repository the working tree put where an old gitlink was", async () => {
  const row = await worktree("wt-raw-mode");
  const lib = join(row.path, "vendor/lib");
  // A: vendor/lib is a gitlink. HEAD: a plain file at that path.
  const a = sh(row.path, "rev-parse", "HEAD").trim();
  sh(row.path, "rm", "-q", "-f", "vendor/lib");
  writeFileSync(lib, "plain\n");
  sh(row.path, "add", "vendor/lib");
  sh(row.path, "commit", "-qm", "plain file");
  // The working tree swaps the file for an unrelated repository. A raw diff
  // against A reports `160000 160000` (the new-side mode comes from the
  // working tree's stat), while the index still holds the plain file.
  rmSync(lib);
  mkdirSync(lib);
  sh(lib, "init", "-q");
  writeFileSync(join(lib, "x.txt"), "x\n");
  sh(lib, "add", "x.txt");
  sh(lib, "commit", "-qm", "unrelated");
  const scope = { kind: "range", from: a } as const;
  const { result, calls } = await gitCalls(async () => {
    const changes = await getWorktreeChanges(row, scope, {
      expandSubmodules: true,
    });
    await assert.rejects(
      () => getWorktreeFileDiff(row, "vendor/lib/x.txt", scope),
      /not changed/,
    );
    await getWorktreeChanges(row, WT, { expandSubmodules: true });
    return changes;
  });
  assert.ok(
    calls.every((call) => !call.cwd.startsWith(lib)),
    JSON.stringify(calls.filter((call) => call.cwd.startsWith(lib))),
  );
  const entry = result.submodules?.find((sub) => sub.path === "vendor/lib");
  assert.ok(entry?.unexpanded, JSON.stringify(result.submodules));
  assert.ok(!result.files.some((file) => file.path.startsWith("vendor/lib/")));
});

test("too many inner files falls back before any stats are read", async () => {
  const row = await worktree("wt-cap");
  const lib = join(row.path, "vendor/lib");
  const bulk = join(lib, "bulk");
  mkdirSync(bulk);
  for (let index = 0; index <= MAX_SUBMODULE_FILES; index += 1)
    writeFileSync(join(bulk, `f${index}.txt`), "x\n");
  writeFileSync(join(row.path, "readme.md"), "hello\nchanged\n");
  const { result, calls } = await gitCalls(() =>
    getWorktreeChanges(row, WT, { expandSubmodules: true }),
  );
  assert.equal(result.submodules![0]!.unexpanded, "too-many-files");
  assert.deepEqual(
    result.files.map((file) => file.path),
    ["readme.md", "vendor/lib"],
  );
  assert.ok(
    calls.every(
      (call) => !(call.cwd.startsWith(lib) && call.args.includes("--numstat")),
    ),
  );
});

test("the depth, root and output caps each fall back per root, keeping the rest", async () => {
  const row = await worktree("wt-caps");
  const lib = join(row.path, "vendor/lib");
  writeFileSync(join(lib, "lib.txt"), "lib\nmore\n");
  writeFileSync(join(lib, "deps/inner/inner.txt"), "inner\nedited\n");
  const expand = () => getWorktreeChanges(row, WT, { expandSubmodules: true });
  const reasonOf = (changes: WorktreeChangesResponse, path: string) =>
    changes.submodules?.find((entry) => entry.path === path)?.unexpanded;

  for (const [limit, reason] of [
    [{ depth: 1 }, "too-deep"],
    [{ roots: 1 }, "too-many-submodules"],
  ] as const) {
    const reset = setSubmoduleLimitsForTests(limit);
    try {
      const changes = await expand();
      // The outer submodule still lists; the nested one keeps its row.
      assert.deepEqual(paths(changes), [
        ["vendor/lib/deps/inner", "modified", "vendor/lib"],
        ["vendor/lib/lib.txt", "modified", "vendor/lib"],
      ]);
      assert.equal(reasonOf(changes, "vendor/lib/deps/inner"), reason);
      assert.equal(reasonOf(changes, "vendor/lib"), undefined);
    } finally {
      reset();
    }
  }

  // An output budget too small for the first pass stops it: too many files.
  const reset = setSubmoduleLimitsForTests({ totalChars: 40 });
  try {
    const changes = await expand();
    assert.deepEqual(paths(changes), [["vendor/lib", "modified", undefined]]);
    assert.equal(reasonOf(changes, "vendor/lib"), "too-many-files");
  } finally {
    reset();
  }
});

test("a Worker failure during expansion rejects instead of falling back", async () => {
  const row = await worktree("wt-worker");
  writeFileSync(join(row.path, "vendor/lib/lib.txt"), "dirty\n");
  answerNextInProcessWorkerCallForTests(CHECKOUT_GIT_METHODS.bounded, () => {
    throw new Error("worker went away");
  });
  await assert.rejects(() =>
    getWorktreeChanges(row, WT, { expandSubmodules: true }),
  );
});

/* ---------------------------------- trees ---------------------------------- */

test("trees list gitlinks as submodule dirs and browse into them", async () => {
  const row = await worktree("wt-tree");
  const vendor = await getWorktreeTree(row, "vendor");
  assert.deepEqual(vendor, [
    {
      name: "lib",
      path: "vendor/lib",
      kind: "dir",
      submodule: { checkedOut: true },
    },
  ]);
  const lib = await getWorktreeTree(row, "vendor/lib");
  assert.deepEqual(
    lib.map((entry) => [entry.path, entry.kind, entry.submodule]),
    [
      ["vendor/lib/deps", "dir", undefined],
      ["vendor/lib/.gitmodules", "file", undefined],
      ["vendor/lib/a.txt", "file", undefined],
      ["vendor/lib/lib.txt", "file", undefined],
      ["vendor/lib/move me.txt", "file", undefined],
    ],
  );
  const deps = await getWorktreeTree(row, "vendor/lib/deps");
  assert.deepEqual(deps[0]?.submodule, { checkedOut: true });
  const inner = await getWorktreeTree(row, "vendor/lib/deps/inner");
  assert.deepEqual(
    inner.map((entry) => entry.path),
    ["vendor/lib/deps/inner/inner.txt"],
  );

  // An untracked nested repository is neither labelled nor entered.
  const junk = join(row.path, "junk", "clone");
  mkdirSync(junk, { recursive: true });
  sh(junk, "init", "-q");
  writeFileSync(join(junk, "x.txt"), "x\n");
  const root = await getWorktreeTree(row, "");
  assert.equal(
    root.find((entry) => entry.name === "junk")?.submodule,
    undefined,
  );
  const inside = await gitCalls(() => getWorktreeTree(row, "junk/clone"));
  assert.deepEqual(inside.result, []);
  assert.ok(inside.calls.every((call) => !call.cwd.startsWith(junk)));

  // A tracked file replaced by a directory is not a submodule.
  rmSync(join(row.path, "readme.md"));
  mkdirSync(join(row.path, "readme.md"));
  const replaced = await getWorktreeTree(row, "");
  assert.equal(
    replaced.find((entry) => entry.name === "readme.md")?.submodule,
    undefined,
  );

  // "Show ignored" lists an ignored nested clone from the filesystem, as it
  // always did, without running git in it.
  writeFileSync(join(row.path, ".git", "..", ".gitignore"), "ignored/\n");
  const ignoredClone = join(row.path, "ignored", "clone");
  mkdirSync(join(ignoredClone, "deep"), { recursive: true });
  sh(ignoredClone, "init", "-q");
  writeFileSync(join(ignoredClone, "deep", "y.txt"), "y\n");
  const shown = await gitCalls(() =>
    getWorktreeTree(row, "ignored/clone", true),
  );
  assert.deepEqual(
    shown.result.map((entry) => entry.name),
    ["deep"],
  );
  assert.ok(shown.calls.every((call) => !call.cwd.startsWith(ignoredClone)));
  assert.deepEqual(
    (await getWorktreeTree(row, "ignored/clone/deep", true)).map(
      (entry) => entry.name,
    ),
    ["y.txt"],
  );

  // A deinitialised submodule is still one, listed empty.
  sh(row.path, "submodule", "deinit", "-q", "-f", "vendor/lib");
  const deinit = await getWorktreeTree(row, "vendor");
  assert.deepEqual(deinit[0]?.submodule, { checkedOut: false });
  const deinitAll = await getWorktreeTree(row, "vendor", true);
  assert.deepEqual(deinitAll[0]?.submodule, { checkedOut: false });
  assert.deepEqual(await getWorktreeTree(row, "vendor/lib"), []);
});

/* ----------------------------- membership/guard ----------------------------- */

test("file reads say which submodule holds them; comments are refused there", async () => {
  const row = await worktree("wt-guard");
  const read = await getWorktreeFileContent(row, "vendor/lib/lib.txt");
  assert.equal(read.submodule, "vendor/lib");
  assert.equal(
    (await getWorktreeFileContent(row, "vendor/lib/deps/inner/inner.txt"))
      .submodule,
    "vendor/lib/deps/inner",
  );
  assert.equal(
    (await getWorktreeFileContent(row, "readme.md")).submodule,
    undefined,
  );

  assert.equal(await pathUnderGitlink(row, "vendor/lib/lib.txt"), true);
  assert.equal(await pathUnderGitlink(row, "readme.md"), false);
  await assert.rejects(
    () =>
      addWorktreeComment({
        worktreeId: row.id,
        body: "nope",
        author: { kind: "user" },
        anchor: { path: "vendor/lib/lib.txt", side: "new", line: 1 },
      } as Parameters<typeof addWorktreeComment>[0]),
    /inside a submodule/,
  );
  // Another spelling of the same file, or an in-tree alias into the
  // submodule, cannot slip past the ancestry check.
  const comment = (path: string) =>
    addWorktreeComment({
      worktreeId: row.id,
      body: "nope",
      author: { kind: "user" },
      anchor: { path, side: "new", line: 1 },
    } as Parameters<typeof addWorktreeComment>[0]);
  await assert.rejects(
    () => comment("vendor//lib/lib.txt"),
    /Invalid comment path/,
  );
  await assert.rejects(
    () => comment("vendor/./lib/lib.txt"),
    /Invalid comment path/,
  );
  symlinkSync("vendor/lib", join(row.path, "alias"));
  await assert.rejects(() => comment("alias/lib.txt"), /inside a submodule/);
  // Ancestry, not a checkout: still refused once deinitialised.
  sh(row.path, "submodule", "deinit", "-q", "-f", "vendor/lib");
  assert.equal(await pathUnderGitlink(row, "vendor/lib/lib.txt"), true);
});

test("comments follow the anchor's own side: a staged-away submodule's files are plain", async () => {
  const row = await worktree("wt-guard-sides");
  const comment = (path: string, ref?: string) =>
    addWorktreeComment({
      worktreeId: row.id,
      body: "note",
      author: { kind: "user" },
      anchor: { path, side: "new", line: 1, ...(ref ? { ref } : {}) },
    } as Parameters<typeof addWorktreeComment>[0]);
  // A ref anchor at a revision where the path sits inside a gitlink.
  await assert.rejects(
    () => comment("vendor/lib/lib.txt", "HEAD"),
    /inside a submodule/,
  );
  // Staged removal with plain files in its place: a superproject folder now,
  // as the change list shows it.
  sh(row.path, "rm", "-q", "-f", "vendor/lib");
  mkdirSync(join(row.path, "vendor/lib"), { recursive: true });
  writeFileSync(join(row.path, "vendor/lib/new.txt"), "plain\n");
  const changes = await getWorktreeChanges(row, WT, { expandSubmodules: true });
  assert.ok(
    changes.files.some(
      (file) => file.path === "vendor/lib/new.txt" && !file.submodule,
    ),
  );
  const added = await comment("vendor/lib/new.txt");
  assert.equal(added.anchor?.selectors.quote.exact, "plain");
});

test("the comment guard checks the tree an old-side or ref anchor actually reads", async () => {
  const row = await worktree("wt-guard-source");
  const comment = (path: string, side: "old" | "new", ref?: string) =>
    addWorktreeComment({
      worktreeId: row.id,
      body: "note",
      author: { kind: "user" },
      anchor: { path, side, line: 1, ...(ref ? { ref } : {}) },
    } as Parameters<typeof addWorktreeComment>[0]);
  // A plain folder in HEAD, staged as a submodule today: an old-side anchor
  // reads HEAD's ordinary blob and is accepted; a new-side one is refused.
  mkdirSync(join(row.path, "docs"), { recursive: true });
  writeFileSync(join(row.path, "docs/guide.md"), "guide\n");
  sh(row.path, "add", "docs/guide.md");
  sh(row.path, "commit", "-qm", "docs");
  const head = sh(row.path, "rev-parse", "HEAD").trim();
  sh(row.path, "rm", "-q", "-r", "--cached", "docs");
  sh(row.path, "update-index", "--add", "--cacheinfo", `160000,${head},docs`);
  const old = await comment("docs/guide.md", "old");
  assert.equal(old.anchor?.selectors.quote.exact, "guide");
  await assert.rejects(
    () => comment("docs/guide.md", "new"),
    /inside a submodule/,
  );

  // A ref anchor reads that revision's blob only: today's symlink into a
  // submodule at the same path does not apply to it.
  writeFileSync(join(row.path, "notes.txt"), "notes\n");
  sh(row.path, "add", "notes.txt");
  sh(row.path, "commit", "-qm", "notes");
  const withNotes = sh(row.path, "rev-parse", "HEAD").trim();
  rmSync(join(row.path, "notes.txt"));
  symlinkSync("vendor/lib/lib.txt", join(row.path, "notes.txt"));
  const atRef = await comment("notes.txt", "new", withNotes);
  assert.equal(atRef.anchor?.selectors.quote.exact, "notes");
  await assert.rejects(() => comment("notes.txt", "new"), /inside a submodule/);
});

test("cleanup", async () => {
  for (const id of created)
    await removeWorktree(id, { force: true, deleteBranch: true }).catch(
      () => undefined,
    );
});
