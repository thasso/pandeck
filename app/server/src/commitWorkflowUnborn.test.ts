/**
 * Auto commit on an UNBORN branch (Task-1628): the change set is reviewed
 * against the repository's empty tree, so a brand-new repository's staged and
 * untracked content is credential-scanned and its first commit is a reviewed
 * root commit. Run:
 *   pnpm --filter @assistant/server test src/commitWorkflowUnborn.test.ts
 *
 * Its own file so the whole file runs with an isolated HOME, no system config,
 * an empty global config and every identity variable removed; each fixture
 * sets a local identity. Every repository is a synthetic temp repository and
 * every credential-looking value is a synthetic fixture.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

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

const tmp = mkdtempSync(join(tmpdir(), "commit-unborn-test-"));
const home = join(tmp, "home");
mkdirSync(home);
process.env.HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
for (const key of IDENTITY_VARS) delete process.env[key];

// Passthrough git seam: run something right before the workflow takes the
// repository lock, or make the review's HEAD read fail to run at all.
const hooks = vi.hoisted(() => ({
  beforeLock: undefined as (() => void) | undefined,
  headReadFails: false,
}));
vi.mock("./gitExec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gitExec.ts")>();
  const isHeadRead = (args: string[]) =>
    args.join(" ") === "rev-parse --verify --quiet HEAD";
  const executionFailure = (args: string[]) =>
    new actual.GitCommandError(
      `git ${args.join(" ")} failed: worker lost`,
      { stdout: "", stderr: "", code: 1 },
      "execution",
    );
  return {
    ...actual,
    checkoutGitOn: (side: Parameters<typeof actual.checkoutGitOn>[0]) => {
      const family = actual.checkoutGitOn(side);
      return {
        ...family,
        gitOptionalExit: async (
          ...call: Parameters<typeof family.gitOptionalExit>
        ) => {
          if (hooks.headReadFails && isHeadRead(call[0]))
            throw executionFailure(call[0]);
          return family.gitOptionalExit(...call);
        },
      };
    },
    withRepoLock: async <T>(key: string, fn: () => Promise<T>) => {
      hooks.beforeLock?.();
      return actual.withRepoLock(key, fn);
    },
  };
});

const {
  acceptCommitDryRun,
  runCommitWorkflow,
  setCommitMessageGeneratorForTests,
} = await import("./commitWorkflow.ts");
const { DEFAULT_WORKER_SIDE } = await import("./workers/placement.ts");
type CommitAgentResult = import("./commitAgent.ts").CommitAgentResult;

afterEach(() => {
  hooks.beforeLock = undefined;
  hooks.headReadFails = false;
  setCommitMessageGeneratorForTests(null);
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const key of ISOLATED_VARS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** A synthetic credential-looking line, the with-HEAD credential test's. */
const CREDENTIAL = `key = ${"ASIA" + "ABCDEFGHIJKLMNOP"}\n`;
const ADDED_SECRET_REASON =
  "1 added line(s) look like credentials, tokens, passwords, or private keys.";
const UNTRACKED_SECRET_REASON =
  "Untracked file content looks like it may contain a secret.";

const generated: CommitAgentResult = {
  status: "commit",
  subject: "Add the first files",
  body: ["Start the repository."],
  blockers: [],
  warnings: [],
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitExit(cwd: string, ...args: string[]): number | null {
  return spawnSync("git", args, { cwd, stdio: "ignore" }).status;
}

let fixtures = 0;
/** A fresh `git init -b main` with no commit and a local fixture identity. */
function unbornRepo(format: "sha1" | "sha256" = "sha1"): string {
  const cwd = join(tmp, `repo-${(fixtures += 1)}`);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main", `--object-format=${format}`);
  git(cwd, "config", "user.name", "Fixture");
  git(cwd, "config", "user.email", "fixture@example.invalid");
  return cwd;
}

function assertUnborn(cwd: string): void {
  assert.equal(gitExit(cwd, "rev-parse", "--verify", "--quiet", "HEAD"), 1);
  assert.equal(git(cwd, "for-each-ref"), "");
}

/** The only commit on HEAD: parentless, with these paths in its tree. */
function assertRootCommit(cwd: string, paths: string[]): void {
  assert.equal(git(cwd, "rev-list", "--count", "HEAD"), "1");
  assert.equal(
    git(cwd, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length,
    1,
  );
  assert.deepEqual(
    git(cwd, "ls-tree", "-r", "--name-only", "HEAD").split("\n"),
    paths,
  );
}

function hasBlocker(
  blockers: readonly { kind: string; reason: string }[],
  reason: string,
): boolean {
  return blockers.some(
    (item) => item.kind === "secret" && item.reason === reason,
  );
}

function runAuto(cwd: string, stagedOnly = false) {
  return runCommitWorkflow({
    side: DEFAULT_WORKER_SIDE,
    source: "tool",
    cwd,
    expectedBranch: "main",
    ...(stagedOnly ? { stagedOnly: true } : {}),
  });
}

/** A minimal slash-command session: an empty transcript plus a custom-entry store. */
function fakeSession(): Parameters<
  typeof acceptCommitDryRun
>[0]["sessionManager"] {
  const entries = new Map<string, unknown>();
  let next = 0;
  return {
    getBranch: () => [],
    appendCustomEntry: async (customType: string, data: unknown) => {
      const id = `entry-${(next += 1)}`;
      entries.set(id, { type: "custom", customType, data });
      return id;
    },
    getEntry: (id: string) => entries.get(id),
  };
}

test("T8a: a staged credential on an unborn branch blocks, writing nothing", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  git(cwd, "add", "c.txt");
  const index = git(cwd, "ls-files", "-s");
  setCommitMessageGeneratorForTests(async () => generated);
  const result = await runAuto(cwd);
  assert.equal(result.status, "blocked");
  assert.equal(result.headBefore, "(no HEAD)");
  assert.ok(hasBlocker(result.blockers, ADDED_SECRET_REASON));
  assertUnborn(cwd);
  assert.equal(git(cwd, "ls-files", "-s"), index);
  assert.equal(git(cwd, "diff", "--cached", "--name-only"), "c.txt");
});

test("T8b: an untracked credential on an unborn branch blocks, writing nothing", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "s.txt"), "benign\n");
  git(cwd, "add", "s.txt");
  writeFileSync(join(cwd, "u.txt"), CREDENTIAL);
  const index = git(cwd, "ls-files", "-s");
  setCommitMessageGeneratorForTests(async () => generated);
  const result = await runAuto(cwd);
  assert.equal(result.status, "blocked");
  assert.ok(hasBlocker(result.blockers, UNTRACKED_SECRET_REASON));
  assertUnborn(cwd);
  assert.equal(git(cwd, "ls-files", "-s"), index);
  assert.equal(git(cwd, "diff", "--cached", "--name-only"), "s.txt");
});

test("T8c: benign staged and untracked files are reviewed and become the root commit", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "s.txt"), "staged line\n");
  git(cwd, "add", "s.txt");
  writeFileSync(join(cwd, "notes.md"), "untracked note\n");
  let prompt = "";
  setCommitMessageGeneratorForTests(async (text) => {
    prompt = text;
    return generated;
  });
  const result = await runAuto(cwd);
  assert.equal(result.status, "committed");
  assert.equal(result.headBefore, "(no HEAD)");
  assert.deepEqual(result.blockers, []);
  assert.match(prompt, /HEAD before commit: \(no HEAD\)/);
  assert.match(prompt, /\+staged line/);
  assert.match(prompt, /Untracked file: notes\.md\n```\nuntracked note/);
  assertRootCommit(cwd, ["notes.md", "s.txt"]);
  assert.equal(result.commitHash, git(cwd, "rev-parse", "HEAD").slice(0, 12));
  assert.equal(git(cwd, "log", "-1", "--format=%s"), generated.subject);
});

test("T8c: a SHA-256 repository is reviewed against its own empty tree", async () => {
  const cwd = unbornRepo("sha256");
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  git(cwd, "add", "c.txt");
  setCommitMessageGeneratorForTests(async () => generated);
  const blocked = await runAuto(cwd);
  assert.equal(blocked.status, "blocked");
  assert.ok(hasBlocker(blocked.blockers, ADDED_SECRET_REASON));
  assertUnborn(cwd);

  writeFileSync(join(cwd, "c.txt"), "benign\n");
  let prompt = "";
  setCommitMessageGeneratorForTests(async (text) => {
    prompt = text;
    return generated;
  });
  const committed = await runAuto(cwd);
  assert.equal(committed.status, "committed");
  assert.match(prompt, /\+benign/);
  assertRootCommit(cwd, ["c.txt"]);
  assert.equal(git(cwd, "rev-parse", "HEAD").length, 64);
});

test("T8d: an unborn branch's dry run is accepted unchanged and refused once changed", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "s.txt"), "first\n");
  git(cwd, "add", "s.txt");
  writeFileSync(join(cwd, "notes.md"), "note\n");
  setCommitMessageGeneratorForTests(async () => generated);
  const sessionManager = fakeSession();
  const dry = await runCommitWorkflow({
    side: DEFAULT_WORKER_SIDE,
    source: "slash",
    cwd,
    dryRun: true,
    sessionManager,
  });
  assert.equal(dry.status, "dry-run");
  assert.ok(dry.customEntryId);
  assertUnborn(cwd);
  const accepted = await acceptCommitDryRun({
    side: DEFAULT_WORKER_SIDE,
    sessionManager,
    entryId: dry.customEntryId!,
    cwd,
  });
  assert.equal(accepted.status, "committed");
  assert.equal(accepted.changeFingerprint, dry.changeFingerprint);
  assertRootCommit(cwd, ["notes.md", "s.txt"]);

  const changed = unbornRepo();
  writeFileSync(join(changed, "s.txt"), "first\n");
  git(changed, "add", "s.txt");
  const changedSession = fakeSession();
  const changedDry = await runCommitWorkflow({
    side: DEFAULT_WORKER_SIDE,
    source: "slash",
    cwd: changed,
    dryRun: true,
    sessionManager: changedSession,
  });
  assert.equal(changedDry.status, "dry-run");
  // Same status line and stat: only the content differs.
  writeFileSync(join(changed, "s.txt"), "other\n");
  const refused = await acceptCommitDryRun({
    side: DEFAULT_WORKER_SIDE,
    sessionManager: changedSession,
    entryId: changedDry.customEntryId!,
    cwd: changed,
  });
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /working tree changed since the dry run/);
  assertUnborn(changed);
});

test("a branch born between the review and the locked recheck refuses the commit", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "s.txt"), "first\n");
  git(cwd, "add", "s.txt");
  setCommitMessageGeneratorForTests(async () => generated);
  hooks.beforeLock = () => git(cwd, "commit", "-q", "-m", "external");
  const result = await runAuto(cwd);
  assert.equal(result.status, "blocked");
  assert.match(result.blockers.at(-1)?.reason ?? "", /change set moved/);
  assert.equal(git(cwd, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(cwd, "log", "-1", "--format=%s"), "external");

  const accepting = unbornRepo();
  writeFileSync(join(accepting, "s.txt"), "first\n");
  git(accepting, "add", "s.txt");
  hooks.beforeLock = undefined;
  const sessionManager = fakeSession();
  const dry = await runCommitWorkflow({
    side: DEFAULT_WORKER_SIDE,
    source: "slash",
    cwd: accepting,
    dryRun: true,
    sessionManager,
  });
  assert.equal(dry.status, "dry-run");
  hooks.beforeLock = () => git(accepting, "commit", "-q", "-m", "external");
  const moved = await acceptCommitDryRun({
    side: DEFAULT_WORKER_SIDE,
    sessionManager,
    entryId: dry.customEntryId!,
    cwd: accepting,
  });
  assert.equal(moved.status, "failed");
  assert.match(moved.error ?? "", /moved while the commit was being prepared/);
  assert.equal(git(accepting, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(accepting, "log", "-1", "--format=%s"), "external");
});

test("a HEAD read that fails to run is never taken for an unborn branch", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  git(cwd, "add", "c.txt");
  const index = git(cwd, "ls-files", "-s");
  setCommitMessageGeneratorForTests(async () => generated);
  hooks.headReadFails = true;
  const result = await runAuto(cwd);
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /worker lost/);
  assertUnborn(cwd);
  assert.equal(git(cwd, "ls-files", "-s"), index);
});

test("T8f(i): a benign index under a credential working copy blocks in default scope", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "c.txt"), "benign\n");
  git(cwd, "add", "c.txt");
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  const index = git(cwd, "ls-files", "-s");
  setCommitMessageGeneratorForTests(async () => generated);
  const result = await runAuto(cwd);
  assert.equal(result.status, "blocked");
  assert.ok(hasBlocker(result.blockers, ADDED_SECRET_REASON));
  assertUnborn(cwd);
  assert.equal(git(cwd, "ls-files", "-s"), index);
});

test("T8f(ii): a credential index under a benign working copy commits the working copy", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  git(cwd, "add", "c.txt");
  writeFileSync(join(cwd, "c.txt"), "benign\n");
  let prompt = "";
  setCommitMessageGeneratorForTests(async (text) => {
    prompt = text;
    return generated;
  });
  const result = await runAuto(cwd);
  assert.equal(result.status, "committed");
  assert.ok(!result.blockers.some((item) => item.kind === "secret"));
  assert.match(prompt, /\+benign/);
  assertRootCommit(cwd, ["c.txt"]);
  assert.equal(git(cwd, "show", "HEAD:c.txt"), "benign");
});

test("T8f(iii): the same split in staged-only scope reviews the index and blocks", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "c.txt"), CREDENTIAL);
  git(cwd, "add", "c.txt");
  writeFileSync(join(cwd, "c.txt"), "benign\n");
  const index = git(cwd, "ls-files", "-s");
  setCommitMessageGeneratorForTests(async () => generated);
  const result = await runAuto(cwd, true);
  assert.equal(result.status, "blocked");
  assert.equal(result.stagedOnly, true);
  assert.ok(hasBlocker(result.blockers, ADDED_SECRET_REASON));
  assertUnborn(cwd);
  assert.equal(git(cwd, "ls-files", "-s"), index);
});

test("T8g: staged-only scope on an unborn branch commits the index as a root commit", async () => {
  const cwd = unbornRepo();
  writeFileSync(join(cwd, "s.txt"), "index content\n");
  git(cwd, "add", "s.txt");
  writeFileSync(join(cwd, "s.txt"), "working only\n");
  writeFileSync(join(cwd, "notes.md"), "untracked\n");
  let prompt = "";
  setCommitMessageGeneratorForTests(async (text) => {
    prompt = text;
    return generated;
  });
  const result = await runAuto(cwd, true);
  assert.equal(result.status, "committed");
  assert.equal(result.stagedOnly, true);
  assert.match(prompt, /\+index content/);
  assert.doesNotMatch(prompt, /working only/);
  assertRootCommit(cwd, ["s.txt"]);
  assert.equal(git(cwd, "show", "HEAD:s.txt"), "index content");
  assert.equal(readFileSync(join(cwd, "s.txt"), "utf8"), "working only\n");
  assert.equal(
    git(cwd, "ls-files", "--others", "--exclude-standard"),
    "notes.md",
  );
});
