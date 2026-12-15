/**
 * A project's main checkout on an UNBORN branch (Task-1628): listed with its
 * branch and files, its first new-branch worktree making an empty
 * `Initial commit` in a brand-new repository, and every other unborn
 * repository refused before anything is created. Run:
 *   pnpm --filter @assistant/server test src/worktrees/unbornMain.test.ts
 *
 * Its own file because the first commit takes the HOST's git identity: the
 * whole file runs with an isolated HOME, no system config and a fixture global
 * config, and with every identity variable removed, so no developer's or CI
 * runner's identity can decide an assertion. Every repository here is a
 * synthetic temp repository.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000 });

const IDENTITY_VARS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "EMAIL",
] as const;
const ISOLATED_VARS = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  ...IDENTITY_VARS,
] as const;
const savedEnv = Object.fromEntries(
  ISOLATED_VARS.map((key) => [key, process.env[key]]),
);

const tmp = mkdtempSync(join(tmpdir(), "unborn-main-test-"));
const home = join(tmp, "home");
mkdirSync(home);
const globalConfig = join(tmp, "global.gitconfig");
writeFileSync(globalConfig, "");
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
process.env.HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = globalConfig;
for (const key of IDENTITY_VARS) delete process.env[key];

const { createWorktree, listWorktreeRecords, broadcastWorktreeList } =
  await import("./worktrees.ts");
const { setWorktreeBroadcaster, worktreeBroadcaster } =
  await import("./worktreeEvents.ts");
const {
  resolveMainRepo,
  resolveMainWorktreeRow,
  mainWorktreeId,
  mainRepoResolveCount,
  clearMainRepoCache,
} = await import("./worktreeResolve.ts");
const { setFirstCommitHooksForTests } = await import("./firstCommit.ts");
const { commitWorktree, cleanWorktree } = await import("./worktreeWrite.ts");
const { computeWorktreeStatus } = await import("./worktreeStatus.ts");
const {
  getWorktreeChanges,
  getWorktreeFileDiff,
  getWorktreeLog,
  getWorktreeTree,
} = await import("./worktreeDiff.ts");
const { listWorktreeComments } = await import("./worktreeComments.ts");
const { checkoutGitOn, withRepoLock, GitCommandError } =
  await import("../gitExec.ts");
const { DEFAULT_WORKER_SIDE } = await import("../workers/placement.ts");
const { workerGitRunner } = await import("../workers/checkoutClient.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { closeDb } = await import("../db/index.ts");

const worktreeRoot = join(tmp, "wt-root");
const PANDECK = "Pandeck <pandeck@localhost>";
const FIXTURE_ID = [
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
];

afterEach(() => {
  setFirstCommitHooksForTests(undefined);
  vi.restoreAllMocks();
});

afterAll(() => {
  setFirstCommitHooksForTests(undefined);
  closeDb();
  for (const key of ISOLATED_VARS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** git in `cwd`, failing the test on a non-zero exit. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** git's exit status in `cwd`. */
function gitExit(cwd: string, ...args: string[]): number | null {
  return spawnSync("git", args, { cwd, stdio: "ignore" }).status;
}

/** A fresh `git init -b trunk` with no commit, registered as `id`'s path. */
function unbornProject(
  id: string,
  setup: (dir: string) => void = () => {},
  init: string[] = [],
): string {
  const dir = join(tmp, id);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", ...init, "-b", "trunk");
  setup(dir);
  registerProject(id, [dir]);
  return dir;
}

let projectKeys = 0;

function registerProject(id: string, paths: string[]): void {
  projectKeys += 1;
  projectStore.put({
    id,
    name: `Project ${id}`,
    key: `UB${projectKeys}`,
    description: "",
    status: "active",
    localPaths: paths.map((path) => ({
      path,
      kind: "repo" as const,
      match: "prefix" as const,
    })),
    worktreeRoot,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

/** A brand-new repository with a staged `s.txt` and an untracked `notes.md`. */
function stagedAndUntracked(dir: string): void {
  writeFileSync(join(dir, "s.txt"), "staged\n");
  git(dir, "add", "s.txt");
  writeFileSync(join(dir, "notes.md"), "notes\n");
}

function assertUnborn(dir: string, branch = "trunk"): void {
  assert.notEqual(
    gitExit(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`),
    0,
    `${branch} is still unborn`,
  );
}

/** The index and the files are as {@link stagedAndUntracked} left them. */
function assertFilesUntouched(dir: string): void {
  assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "s.txt");
  assert.equal(
    git(dir, "ls-files", "--others", "--exclude-standard").trim(),
    "notes.md",
  );
}

/** Nothing but the main checkout: no spawned record, branch or checkout. */
async function assertNothingCreated(id: string, dir: string): Promise<void> {
  const records = await listWorktreeRecords(id);
  assert.deepEqual(
    records.map((record) => record.isMain === true),
    [true],
  );
  assert.equal(git(dir, "branch", "--list").trim(), "");
  assert.equal(git(dir, "worktree", "list").trim().split("\n").length, 1);
}

function authorAndCommitter(dir: string, ref = "trunk"): string {
  return git(dir, "log", "-1", "--format=%an <%ae>|%cn <%ce>", ref).trim();
}

function d3NoRemote(id: string, dir: string, branch: string): string {
  return `Project Project ${id}'s main checkout at ${realpathSync(dir)} is on branch ${branch}, which has no commits yet, so no worktree can branch from it. Make a first commit there (an empty one is enough: git commit --allow-empty -m "Initial commit"), then try again.`;
}

function d3Remote(id: string, dir: string, branch: string): string {
  return `Project Project ${id}'s main checkout at ${realpathSync(dir)} is on branch ${branch}, which has no commits yet, so no worktree can branch from it. If its remote already has commits, pull them into this checkout first; otherwise make a first commit there (an empty one is enough: git commit --allow-empty -m "Initial commit"). Then try again.`;
}

/** Rejects with exactly `message`. */
async function assertRefused(
  promise: Promise<unknown>,
  message: string,
): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.equal((err as Error).message, message);
    return true;
  });
}

function isAbort(err: unknown): boolean {
  return (err as Error).name === "AbortError";
}

/**
 * Fail the first git call `matches` picks inside the Worker runner, as a lost
 * Worker connection does: git never answers, so the executor reports an
 * execution failure (whose result carries code 1), not a git exit. Returns
 * whether the failure was injected.
 */
function failWorkerCall(
  matches: (args: readonly string[]) => boolean,
  message: string,
): () => boolean {
  const original = workerGitRunner.run.bind(workerGitRunner);
  let injected = false;
  vi.spyOn(workerGitRunner, "run").mockImplementation(async (location, req) => {
    if (!injected && matches(req.args)) {
      injected = true;
      throw new Error(message);
    }
    return original(location, req);
  });
  return () => injected;
}

/** An execution failure (not a git exit) whose message names `message`. */
function isExecutionFailure(message: string): (err: unknown) => boolean {
  return (err) => {
    assert.ok(err instanceof GitCommandError, String(err));
    assert.equal(err.failureKind, "execution");
    assert.match(err.message, new RegExp(message));
    return true;
  };
}

/**
 * Wait until no worktree-list broadcast is running. Every creation fires one
 * without awaiting it, and it resolves EVERY project, so one still running
 * would count as a later test's resolves.
 *
 * A request that sends before it returns ran the coalesced loop itself, to its
 * end. One that finds the loop running only marks it pending: the loop then
 * sends for its current pass and once more for this request, and stops. Asking
 * again only after those two sends never keeps that loop alive.
 */
async function settleWorktreeBroadcasts(): Promise<void> {
  const previous = worktreeBroadcaster();
  let sends = 0;
  setWorktreeBroadcaster({
    broadcast: (msg) => {
      sends += 1;
      previous.broadcast(msg);
    },
    broadcastWorktree: (id, msg) => previous.broadcastWorktree(id, msg),
  });
  try {
    for (;;) {
      const before = sends;
      await broadcastWorktreeList();
      if (sends > before) return;
      const deadline = Date.now() + 5_000;
      while (sends < before + 2 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    setWorktreeBroadcaster(previous);
  }
}

/** A commit `subject` by an outside writer, published as `trunk`'s tip. */
function externalBirth(dir: string, subject = "external"): string {
  const tree = git(dir, "hash-object", "-t", "tree", "/dev/null").trim();
  const tip = git(
    dir,
    ...FIXTURE_ID,
    "commit-tree",
    tree,
    "-m",
    subject,
  ).trim();
  git(dir, "update-ref", "refs/heads/trunk", tip);
  return tip;
}

/** Every commit subject in the repository, one per commit. */
function allSubjects(dir: string): string[] {
  return git(dir, "log", "--all", "--format=%s").trim().split("\n");
}

/** Runs `body` with `vars` set in the process environment, then restores it. */
async function withEnv(
  vars: Record<string, string>,
  body: () => Promise<void>,
): Promise<void> {
  const saved = Object.fromEntries(
    Object.keys(vars).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, vars);
  try {
    await body();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// --- Listing -------------------------------------------------------------

const listedDir = unbornProject("listed-proj", (dir) =>
  writeFileSync(join(dir, "notes.md"), "notes\n"),
);

test("T1: an unborn branch resolves as the main checkout, with no HEAD", async () => {
  const main = await resolveMainRepo(projectStore.get("listed-proj")!);
  assert.ok(main);
  assert.equal(main.root, realpathSync(listedDir));
  assert.equal(main.branch, "trunk");
  assert.equal(main.headOid, undefined);
});

test("T1b: an orphan branch in a repository with history is listed but refused", async () => {
  const dir = join(tmp, "orphan-proj");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, ...FIXTURE_ID, "commit", "-q", "--allow-empty", "-m", "history");
  git(dir, "checkout", "-q", "--orphan", "feature");
  registerProject("orphan-proj", [dir]);

  const main = await resolveMainRepo(projectStore.get("orphan-proj")!);
  assert.equal(main?.branch, "feature");
  assert.equal(main?.headOid, undefined);
  await assertRefused(
    createWorktree({ projectId: "orphan-proj", name: "x" }),
    d3NoRemote("orphan-proj", dir, "feature"),
  );
  // Naming the branch that has history changes nothing: the refusal is about
  // the main checkout's own unborn HEAD, and no first commit is made for it.
  await assertRefused(
    createWorktree({ projectId: "orphan-proj", name: "y", baseBranch: "main" }),
    d3NoRemote("orphan-proj", dir, "feature"),
  );
  assertUnborn(dir, "feature");
  assert.equal(
    git(dir, "branch", "--list", "--format=%(refname)").trim(),
    "refs/heads/main",
  );
  assert.equal(git(dir, "rev-list", "--count", "main").trim(), "1");
});

test("T1c: a broken repository is never mistaken for an unborn branch", async () => {
  // F1: HEAD is garbage, so git finds no repository at all.
  const badHead = join(tmp, "broken-f1");
  mkdirSync(badHead);
  git(badHead, "init", "-q", "-b", "trunk");
  writeFileSync(join(badHead, ".git", "HEAD"), "garbage\n");
  // F3: HEAD names a ref outside refs/heads/.
  const tagHead = join(tmp, "broken-f3");
  mkdirSync(tagHead);
  git(tagHead, "init", "-q", "-b", "trunk");
  writeFileSync(join(tagHead, ".git", "HEAD"), "ref: refs/tags/none\n");
  // F4: the branch ref itself is garbage; `rev-parse --verify` alone would
  // read it as unborn, `symbolic-ref` refuses it.
  const badRef = join(tmp, "broken-f4");
  mkdirSync(badRef);
  git(badRef, "init", "-q", "-b", "trunk");
  git(badRef, ...FIXTURE_ID, "commit", "-q", "--allow-empty", "-m", "one");
  writeFileSync(join(badRef, ".git", "refs", "heads", "trunk"), "garbage\n");
  const valid = join(tmp, "broken-valid");
  mkdirSync(valid);
  git(valid, "init", "-q", "-b", "main");
  git(valid, ...FIXTURE_ID, "commit", "-q", "--allow-empty", "-m", "ok");
  registerProject("broken-proj", [badHead, tagHead, badRef, valid]);

  const main = await resolveMainRepo(projectStore.get("broken-proj")!);
  assert.equal(main?.root, realpathSync(valid));
  assert.equal(main?.branch, "main");
  assert.match(main?.headOid ?? "", /^[0-9a-f]{40}$/);

  for (const [index, path] of [badHead, tagHead, badRef].entries()) {
    registerProject(`broken-only-${index}`, [path]);
    assert.equal(
      await resolveMainRepo(projectStore.get(`broken-only-${index}`)!),
      undefined,
      path,
    );
  }
});

const PROOF_STEPS: [string, (args: readonly string[]) => boolean][] = [
  [
    "dirs",
    (args) =>
      args[0] === "rev-parse" &&
      args.length === 5 &&
      args[1] === "--path-format=absolute",
  ],
  ["symbolic", (args) => args[0] === "symbolic-ref"],
  ["head", (args) => args.join(" ") === "rev-parse --verify --quiet HEAD"],
];

test.each(PROOF_STEPS)(
  "T1d: a Worker failure at the %s proof rejects, never reads as missing or unborn",
  async (step, matches) => {
    const id = `proofloss-${step}-proj`;
    unbornProject(id);
    const message = `injected Worker loss at the ${step} proof`;
    const injected = failWorkerCall(matches, message);
    await assert.rejects(resolveMainRepo(projectStore.get(id)!), (err) => {
      isExecutionFailure(message)(err);
      // Its result carries code 1, the unborn answer itself: only the failure
      // kind tells them apart.
      assert.equal(
        (err as InstanceType<typeof GitCommandError>).result.code,
        1,
      );
      return true;
    });
    assert.ok(injected(), "the failure was injected");
    vi.restoreAllMocks();

    // The cached resolver publishes nothing for a failure: once the Worker
    // answers again the unborn main checkout is there, not a cached absence.
    const again = failWorkerCall(matches, message);
    await assert.rejects(
      resolveMainWorktreeRow(id),
      isExecutionFailure(message),
    );
    assert.ok(again(), "the cached path reached the failure");
    vi.restoreAllMocks();
    const row = await resolveMainWorktreeRow(id);
    assert.equal(row?.branch, "trunk");
    assert.equal(row?.baseCommit, "");
  },
);

test("T2: the unborn main checkout is listed with an empty baseCommit", async () => {
  const records = await listWorktreeRecords("listed-proj");
  assert.equal(records.length, 1);
  const [main] = records;
  assert.equal(main?.isMain, true);
  assert.equal(main?.id, "main:listed-proj");
  assert.equal(main?.branch, "trunk");
  assert.equal(main?.baseBranch, "trunk");
  assert.equal(main?.baseCommit, "");
});

test("T3: status, changes, diff, tree, log and comments answer on an unborn main", async () => {
  const row = (await resolveMainWorktreeRow("listed-proj"))!;
  assert.ok(row);
  const status = await computeWorktreeStatus(row, { force: true });
  assert.equal(status.head, null);
  assert.equal(status.untracked, 1);
  assert.equal(status.dirty, true);
  assert.equal(status.ahead, 0);
  assert.equal(status.behind, 0);
  assert.equal(status.merged, false);
  assert.equal(status.baseUnresolved, true);

  const changes = await getWorktreeChanges(row, { kind: "workingTree" });
  assert.deepEqual(
    changes.files.map((file) => [file.path, file.status]),
    [["notes.md", "untracked"]],
  );
  const diff = await getWorktreeFileDiff(row, "notes.md", {
    kind: "workingTree",
  });
  assert.match(diff.diff, /\+notes/);
  const tree = await getWorktreeTree(row, "");
  assert.ok(tree.some((entry) => entry.path === "notes.md"));
  assert.deepEqual((await getWorktreeLog(row, 50)).entries, []);
  assert.deepEqual(
    await listWorktreeComments(mainWorktreeId("listed-proj")),
    [],
  );
});

// --- The first commit ------------------------------------------------------

test("T4: a brand-new repository gets an empty Initial commit by Pandeck, files untouched", async () => {
  const dir = unbornProject("unborn-proj", stagedAndUntracked);
  const record = await createWorktree({ projectId: "unborn-proj", name: "x" });

  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.equal(
    git(dir, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%s|%P", "trunk").trim(),
    `${PANDECK}|${PANDECK}|Initial commit|`,
  );
  assert.equal(
    git(dir, "rev-parse", "trunk^{tree}").trim(),
    git(dir, "hash-object", "-t", "tree", "/dev/null").trim(),
  );
  assertFilesUntouched(dir);
  assert.equal(gitExit(dir, "config", "--get", "user.email"), 1);
  assert.equal(gitExit(dir, "config", "--global", "--get", "user.email"), 1);
  assert.equal(record.baseBranch, "trunk");
  assert.equal(record.baseCommit, git(dir, "rev-parse", "trunk").trim());
  assert.equal(existsSync(join(record.path, "s.txt")), false);
  assert.equal(existsSync(join(record.path, "notes.md")), false);
  assert.equal(git(record.path, "rev-parse", "HEAD").trim(), record.baseCommit);
});

test("T4b: commit signing configured with a failing program does not stop the first commit", async () => {
  const marker = join(tmp, "gpg-called");
  const gpg = join(tmp, "failing-gpg.sh");
  writeFileSync(gpg, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(gpg, 0o755);
  const dir = unbornProject("signed-proj", (repo) => {
    git(repo, "config", "commit.gpgsign", "true");
    git(repo, "config", "gpg.program", gpg);
  });
  await createWorktree({ projectId: "signed-proj", name: "x" });
  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.equal(existsSync(marker), false);
});

test("T4c: two concurrent creations make one first commit and share it", async () => {
  const dir = unbornProject("race-proj");
  const [a, b] = await Promise.all([
    createWorktree({ projectId: "race-proj", name: "a" }),
    createWorktree({ projectId: "race-proj", name: "b" }),
  ]);
  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.equal(a.baseCommit, b.baseCommit);
  assert.equal(a.baseCommit, git(dir, "rev-parse", "trunk").trim());
});

test("T4c: a creator held at its preflight adopts the first commit another creator made", async () => {
  const dir = unbornProject("heldrace-proj");
  let reached!: () => void;
  const atPreflight = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  setFirstCommitHooksForTests({
    eligibilityProbe: async (args) => {
      if (held || args[0] !== "for-each-ref") return;
      held = true;
      reached();
      await released;
    },
  });
  // A resolves the branch as unborn, then waits at its first eligibility probe.
  const slow = createWorktree({ projectId: "heldrace-proj", name: "a" });
  await atPreflight;
  // B makes the first commit and its worktree while A is held.
  const fast = createWorktree({ projectId: "heldrace-proj", name: "b" }).then(
    (record) => {
      assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
      release();
      return record;
    },
    (err: unknown) => {
      release();
      throw err;
    },
  );
  const [b, a] = await Promise.all([fast, slow]);
  const tip = git(dir, "rev-parse", "trunk").trim();
  assert.equal(b.baseCommit, tip);
  assert.equal(a.baseCommit, tip);
  assert.deepEqual(allSubjects(dir), ["Initial commit"]);
  assert.equal(git(dir, "rev-list", "--count", "--all").trim(), "1");
});

test("T4k: a branch an outside writer creates before the preflight's check is adopted, no Initial commit", async () => {
  const dir = unbornProject("prebirth-proj", stagedAndUntracked);
  let external = "";
  setFirstCommitHooksForTests({
    eligibilityProbe: (args) => {
      if (!external && args[0] === "for-each-ref")
        external = externalBirth(dir);
    },
  });
  const record = await createWorktree({
    projectId: "prebirth-proj",
    name: "x",
  });
  assert.ok(external);
  assert.equal(record.baseCommit, external);
  assert.equal(git(dir, "rev-parse", "trunk").trim(), external);
  assert.deepEqual(allSubjects(dir), ["external"]);
  assertFilesUntouched(dir);
});

test("T4k: a branch an outside writer creates during the locked eligibility check is adopted, no Initial commit", async () => {
  const dir = unbornProject("lockbirth-proj", stagedAndUntracked);
  let calls = 0;
  let external = "";
  setFirstCommitHooksForTests({
    eligibilityProbe: (args) => {
      calls += 1;
      // Calls 1 and 2 are the pre-lock check; 3 is the locked for-each-ref,
      // after the locked HEAD proof found the branch still unborn.
      if (calls === 3) {
        assert.equal(args[0], "for-each-ref");
        external = externalBirth(dir);
      }
    },
  });
  const record = await createWorktree({
    projectId: "lockbirth-proj",
    name: "x",
  });
  assert.ok(external);
  assert.equal(record.baseCommit, external);
  assert.deepEqual(allSubjects(dir), ["external"]);
  assertFilesUntouched(dir);
});

test("T4d: a failed add keeps the published first commit, not its own branch or folder", async () => {
  const dir = unbornProject("addfail-proj", (repo) => {
    const hook = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
  });
  await assert.rejects(
    createWorktree({ projectId: "addfail-proj", name: "x" }),
  );
  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.equal(
    git(dir, "log", "-1", "--format=%s", "trunk").trim(),
    "Initial commit",
  );
  assert.equal(git(dir, "branch", "--list", "x").trim(), "");
  assert.equal(existsSync(join(worktreeRoot, "addfail-proj-x")), false);
  assert.equal((await listWorktreeRecords("addfail-proj")).length, 1);
});

test("T4e: a SHA-256 repository gets its own format's empty tree", async () => {
  const dir = unbornProject("sha256-proj", () => {}, [
    "--object-format=sha256",
  ]);
  const record = await createWorktree({ projectId: "sha256-proj", name: "x" });
  const tree = git(dir, "rev-parse", "trunk^{tree}").trim();
  assert.match(tree, /^[0-9a-f]{64}$/);
  assert.equal(tree, git(dir, "hash-object", "-t", "tree", "/dev/null").trim());
  assert.equal(record.baseCommit, git(dir, "rev-parse", "trunk").trim());
});

// --- Identity ----------------------------------------------------------------

test("T4f: a fully configured host identity authors and commits", async () => {
  const dir = unbornProject("hostid-proj", (repo) => {
    git(repo, "config", "user.name", "Host User");
    git(repo, "config", "user.email", "host@example.invalid");
  });
  await createWorktree({ projectId: "hostid-proj", name: "x" });
  const host = "Host User <host@example.invalid>";
  assert.equal(authorAndCommitter(dir), `${host}|${host}`);
});

test("T4g: a half-configured host identity falls back to Pandeck for both", async () => {
  const dir = unbornProject("nameonly-proj", (repo) =>
    git(repo, "config", "user.name", "Host User"),
  );
  await createWorktree({ projectId: "nameonly-proj", name: "x" });
  assert.equal(authorAndCommitter(dir), `${PANDECK}|${PANDECK}`);
  assert.equal(git(dir, "config", "--get", "user.name").trim(), "Host User");
  assert.equal(gitExit(dir, "config", "--get", "user.email"), 1);
  assert.equal(gitExit(dir, "config", "--global", "--get", "user.name"), 1);
});

test("T4h: an identity from the environment counts only when it covers both sides", async () => {
  const env = "Env User <env@example.invalid>";
  const both = unbornProject("envid-proj");
  await withEnv(
    {
      GIT_AUTHOR_NAME: "Env User",
      GIT_AUTHOR_EMAIL: "env@example.invalid",
      GIT_COMMITTER_NAME: "Env User",
      GIT_COMMITTER_EMAIL: "env@example.invalid",
    },
    async () => {
      await createWorktree({ projectId: "envid-proj", name: "x" });
    },
  );
  assert.equal(authorAndCommitter(both), `${env}|${env}`);

  const authorOnly = unbornProject("envauthor-proj");
  await withEnv(
    { GIT_AUTHOR_NAME: "Env User", GIT_AUTHOR_EMAIL: "env@example.invalid" },
    async () => {
      await createWorktree({ projectId: "envauthor-proj", name: "x" });
    },
  );
  assert.equal(authorAndCommitter(authorOnly), `${PANDECK}|${PANDECK}`);
  for (const key of IDENTITY_VARS) assert.equal(process.env[key], undefined);
});

test.each(["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"])(
  "T4h: both identities are probed; a Worker failure at %s propagates with no fallback",
  async (variable) => {
    // No identity anywhere, so the probe that does answer exits 128: an
    // ordinary answer, which selects the fallback only once BOTH have answered.
    const id = `identloss-${variable.split("_")[1]!.toLowerCase()}-proj`;
    const dir = unbornProject(id, stagedAndUntracked);
    const message = `injected Worker loss at ${variable}`;
    const injected = failWorkerCall(
      (args) => args.includes("var") && args.includes(variable),
      message,
    );
    await assert.rejects(
      createWorktree({ projectId: id, name: "x" }),
      isExecutionFailure(message),
    );
    assert.ok(injected(), `${variable} was probed`);
    assertUnborn(dir);
    assertFilesUntouched(dir);
    await assertNothingCreated(id, dir);
  },
);

// --- Bootstrap safety -------------------------------------------------------

test("T4i: cancelling while waiting for the creation lock writes nothing", async () => {
  const dir = unbornProject("abortlock-proj", stagedAndUntracked);
  const key = await checkoutGitOn(DEFAULT_WORKER_SIDE).repoLockKey(dir);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let holding!: () => void;
  const held = new Promise<void>((resolve) => (holding = resolve));
  const lock = withRepoLock(key, async () => {
    holding();
    await released;
  });
  await held;
  const controller = new AbortController();
  setFirstCommitHooksForTests({
    beforeLock: () => {
      controller.abort();
      setTimeout(release, 20);
    },
  });
  await assert.rejects(
    createWorktree({
      projectId: "abortlock-proj",
      name: "x",
      signal: controller.signal,
    }),
    isAbort,
  );
  await lock;
  assertUnborn(dir);
  assertFilesUntouched(dir);
  await assertNothingCreated("abortlock-proj", dir);
});

test("T4i: cancelling right before the ref write leaves the branch unborn", async () => {
  const dir = unbornProject("abortref-proj", stagedAndUntracked);
  const controller = new AbortController();
  setFirstCommitHooksForTests({ beforeRefWrite: () => controller.abort() });
  await assert.rejects(
    createWorktree({
      projectId: "abortref-proj",
      name: "x",
      signal: controller.signal,
    }),
    isAbort,
  );
  assertUnborn(dir);
  assertFilesUntouched(dir);
  await assertNothingCreated("abortref-proj", dir);
});

test("T4j: a failed eligibility probe propagates and writes nothing, before or under the lock", async () => {
  for (const failingCall of [1, 3]) {
    const id = `probefail-${failingCall}-proj`;
    const dir = unbornProject(id, stagedAndUntracked);
    const failure = new GitCommandError(
      "git for-each-ref --count=1 failed: injected",
      { stdout: "", stderr: "injected", code: 128 },
      "exit",
    );
    let calls = 0;
    setFirstCommitHooksForTests({
      eligibilityProbe: (args) => {
        calls += 1;
        if (calls === failingCall) {
          assert.equal(args[0], "for-each-ref");
          throw failure;
        }
      },
    });
    await assert.rejects(
      createWorktree({ projectId: id, name: "x" }),
      (err) => {
        assert.equal(err, failure);
        return true;
      },
    );
    assert.equal(calls, failingCall);
    assertUnborn(dir);
    assertFilesUntouched(dir);
    await assertNothingCreated(id, dir);
  }
});

test("T4k: a branch an outside writer created first is adopted, never overwritten", async () => {
  const dir = unbornProject("external-proj");
  let external = "";
  setFirstCommitHooksForTests({
    beforeRefWrite: () => {
      const tree = git(dir, "hash-object", "-t", "tree", "/dev/null").trim();
      external = git(
        dir,
        ...FIXTURE_ID,
        "commit-tree",
        tree,
        "-m",
        "external",
      ).trim();
      git(dir, "update-ref", "refs/heads/trunk", external);
    },
  });
  const record = await createWorktree({
    projectId: "external-proj",
    name: "x",
  });
  assert.equal(git(dir, "rev-parse", "trunk").trim(), external);
  assert.equal(
    git(dir, "log", "-1", "--format=%s", "trunk").trim(),
    "external",
  );
  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.equal(record.baseCommit, external);
});

test("T4k: a failed ref write with no tip to adopt propagates git's error", async () => {
  const dir = unbornProject("reflock-proj");
  const lockFile = join(dir, ".git", "refs", "heads", "trunk.lock");
  setFirstCommitHooksForTests({
    beforeRefWrite: () => writeFileSync(lockFile, ""),
  });
  try {
    await assert.rejects(
      createWorktree({ projectId: "reflock-proj", name: "x" }),
      (err: unknown) => {
        assert.ok(err instanceof GitCommandError);
        assert.equal(err.failureKind, "exit");
        assert.match(err.message, /update-ref/);
        return true;
      },
    );
    assertUnborn(dir);
    await assertNothingCreated("reflock-proj", dir);
  } finally {
    rmSync(lockFile, { force: true });
  }
});

test("T4l: a remote added before the lock is refused under it, with nothing written", async () => {
  const dir = unbornProject("lateremote-proj");
  const remote = join(tmp, "lateremote.git");
  git(tmp, "init", "-q", "--bare", "-b", "trunk", remote);
  setFirstCommitHooksForTests({
    beforeLock: () => {
      git(dir, "remote", "add", "origin", remote);
    },
  });
  await assertRefused(
    createWorktree({ projectId: "lateremote-proj", name: "x" }),
    d3Remote("lateremote-proj", dir, "trunk"),
  );
  assertUnborn(dir);
  await assertNothingCreated("lateremote-proj", dir);
});

test("T4l: a ref created before the lock is refused under it, with no commit on the branch", async () => {
  const dir = unbornProject("lateref-proj");
  setFirstCommitHooksForTests({
    beforeLock: () => {
      const tree = git(dir, "hash-object", "-t", "tree", "/dev/null").trim();
      const commit = git(
        dir,
        ...FIXTURE_ID,
        "commit-tree",
        tree,
        "-m",
        "tagged",
      ).trim();
      git(dir, "tag", "fixture-tag", commit);
    },
  });
  await assertRefused(
    createWorktree({ projectId: "lateref-proj", name: "x" }),
    d3NoRemote("lateref-proj", dir, "trunk"),
  );
  assertUnborn(dir);
  await assertNothingCreated("lateref-proj", dir);
});

// --- Refusals and existing paths ---------------------------------------------

test("T5: an unborn repository with a remote is refused, nothing created", async () => {
  const remote = join(tmp, "withremote.git");
  git(tmp, "init", "-q", "--bare", "-b", "trunk", remote);
  const dir = unbornProject("withremote-proj", (repo) =>
    git(repo, "remote", "add", "origin", remote),
  );
  await assertRefused(
    createWorktree({ projectId: "withremote-proj", name: "x" }),
    d3Remote("withremote-proj", dir, "trunk"),
  );
  assertUnborn(dir);
  await assertNothingCreated("withremote-proj", dir);
  assert.equal(existsSync(join(worktreeRoot, "withremote-proj-x")), false);
});

test("T5b: an empty clone is refused with the remote guidance, no commit", async () => {
  const bare = join(tmp, "emptyclone.git");
  git(tmp, "init", "-q", "--bare", "-b", "trunk", bare);
  const dir = join(tmp, "emptyclone-proj");
  git(tmp, "clone", "-q", `file://${bare}`, dir);
  registerProject("emptyclone-proj", [dir]);
  await assertRefused(
    createWorktree({ projectId: "emptyclone-proj", name: "x" }),
    d3Remote("emptyclone-proj", dir, "trunk"),
  );
  assertUnborn(dir);
  await assertNothingCreated("emptyclone-proj", dir);
});

test("T5c: an explicit base other than the unborn branch, or tracking a remote, keeps its error and writes no commit", async () => {
  for (const [id, baseBranch] of [
    ["emptybase-proj", ""],
    ["otherbase-proj", "missing"],
  ] as const) {
    const dir = unbornProject(id, stagedAndUntracked);
    await assertRefused(
      createWorktree({ projectId: id, name: "x", baseBranch }),
      `Base branch "${baseBranch}" must be a local branch (refs/heads/<name>); remote-tracking refs, tags and commit SHAs cannot be merge-back targets.`,
    );
    assert.equal(git(dir, "for-each-ref").trim(), "", id);
    assertFilesUntouched(dir);
    await assertNothingCreated(id, dir);
  }

  const tracking = unbornProject("trackunborn-proj", stagedAndUntracked);
  await assertRefused(
    createWorktree({
      projectId: "trackunborn-proj",
      name: "x",
      source: {
        kind: "track-remote",
        remote: "origin",
        headBranch: "feature",
        headCommit: "a".repeat(40),
      },
    }),
    "origin/feature is not in this repository, so there is nothing to track.",
  );
  assert.equal(git(tracking, "for-each-ref").trim(), "");
  assertFilesUntouched(tracking);
  await assertNothingCreated("trackunborn-proj", tracking);

  // The unborn branch named explicitly is the default request: it bootstraps.
  const named = unbornProject("namedbase-proj");
  const record = await createWorktree({
    projectId: "namedbase-proj",
    name: "x",
    baseBranch: "trunk",
  });
  assert.deepEqual(allSubjects(named), ["Initial commit"]);
  assert.equal(record.baseCommit, git(named, "rev-parse", "trunk").trim());
});

test("T6: after a manual first commit, creation adds no commit of its own", async () => {
  const dir = unbornProject("manual-proj", (repo) => {
    git(repo, "config", "user.name", "Fixture");
    git(repo, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "first.md"), "first\n");
  });
  const row = (await resolveMainWorktreeRow("manual-proj"))!;
  const committed = await commitWorktree(row, { message: "Initial commit" });
  assert.equal(committed.status, "committed");
  assert.ok(committed.commitHash);
  assert.equal(
    git(dir, "ls-tree", "-r", "--name-only", "trunk").trim(),
    "first.md",
  );

  const record = await createWorktree({ projectId: "manual-proj", name: "x" });
  assert.equal(record.baseCommit, git(dir, "rev-parse", "trunk").trim());
  assert.equal(git(dir, "rev-list", "--count", "trunk").trim(), "1");
  assert.ok(existsSync(join(record.path, "first.md")));
});

test("T7: the cached main checkout follows its branch being born through the stamp", async () => {
  const dir = unbornProject("unborn-cache-proj");
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(join(dir, ".git", "HEAD"), hourAgo, hourAgo);
  await settleWorktreeBroadcasts();
  clearMainRepoCache();
  const base = mainRepoResolveCount();
  const first = await resolveMainWorktreeRow("unborn-cache-proj");
  assert.equal(first?.baseCommit, "");

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  try {
    // Past the 3 s TTL, under the 10 min backstop: only a stamp holds it.
    await resolveMainWorktreeRow("unborn-cache-proj");
    assert.equal(mainRepoResolveCount() - base, 1);

    git(dir, ...FIXTURE_ID, "commit", "-q", "--allow-empty", "-m", "init");
    const born = await resolveMainWorktreeRow("unborn-cache-proj");
    assert.equal(mainRepoResolveCount() - base, 2);
    assert.equal(born?.baseCommit, git(dir, "rev-parse", "trunk").trim());
  } finally {
    clock.mockRestore();
  }
});

test("T9: Clean refuses an unborn branch and changes nothing", async () => {
  const dir = unbornProject("clean-proj", stagedAndUntracked);
  const row = (await resolveMainWorktreeRow("clean-proj"))!;
  await assertRefused(
    cleanWorktree(row),
    "Branch trunk has no commits yet, so Clean has no committed state to return to. Nothing was changed.",
  );
  assertFilesUntouched(dir);
  assert.deepEqual(readdirSync(dir).sort(), [".git", "notes.md", "s.txt"]);
});
