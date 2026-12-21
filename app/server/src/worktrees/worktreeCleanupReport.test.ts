import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { test, vi } from "vitest";
import type {
  PullRequestCardStatus,
  PullRequestDetail,
  PullRequestInventoryItem,
} from "@assistant/shared";
import {
  PullRequestStateUnknownError,
  type GitHostingProvider,
} from "../gitHosting.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";

// Worker scripts match Git's absolute paths, including on macOS with an
// aliased temp directory.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cleanup-report-")));
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";
const { inspectWorktreeCleanup, CleanupReportBusyError } =
  await import("./worktreeCleanupReport.ts");
const { preflightWorktreeCleanup } = await import("./worktreeCleanup.ts");
const { CleanupReadScope } = await import("./cleanupReadScope.ts");
const {
  insertWorktree,
  linkSessionToWorktree,
  recordWorktreeCreator,
  markWorktreeRemovedForTests,
} = await import("../db/worktreeStore.ts");
const { pullRequestCardStore } = await import("../db/pullRequestCardStore.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { attachRunWorktree, createRun } = await import("../db/workflowStore.ts");
const { getDb } = await import("../db/index.ts");
const {
  writePullRequestInventorySnapshot,
  resetPullRequestInventorySnapshotForTests,
} = await import("../pullRequestInventorySnapshot.ts");
const { recordServedForTests, scriptWorkerAnswersForTests } =
  await import("../test/workerAnswers.ts");
const { FILE_METHODS } = await import("../workerProtocol/fileMethods.ts");

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Report Fixture",
      "-c",
      "user.email=report@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function commit(path: string, file: string) {
  writeFileSync(join(path, file), `${file}\n`);
  git(path, "add", file);
  git(path, "commit", "-m", `Add ${file}`);
  return git(path, "rev-parse", "HEAD");
}

function fixture(id: string) {
  const root = join(tmp, `${id}-root`);
  const path = join(tmp, `${id}-checkout`);
  mkdirSync(root);
  git(root, "init", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".env\nnode_modules/\n/backups/\n");
  git(root, "add", ".gitignore");
  const baseCommit = commit(root, "README.md");
  git(root, "worktree", "add", "-b", id, path);
  const tip = commit(path, "feature.ts");
  const row = {
    id,
    path,
    branch: id,
    projectId: "fixture-project",
    mainRepoRoot: root,
    baseBranch: "main",
    baseCommit,
    status: "active",
    mergeStateJson: null,
    removedAt: null,
    createdAt: 1,
    updatedAt: 2,
  } as const;
  insertWorktree(row);
  return { ...row, root, tip };
}

type Fixture = ReturnType<typeof fixture>;

function bareRemote(f: Fixture) {
  const remote = join(tmp, `${f.id}.git`);
  git(tmp, "init", "--bare", remote);
  git(f.root, "remote", "add", "origin", remote);
  git(f.root, "push", "origin", "main");
  return remote;
}

async function inspect(
  f: Fixture,
  provider?: Parameters<typeof inspectWorktreeCleanup>[2],
) {
  const result = await inspectWorktreeCleanup(
    f.id,
    undefined,
    provider ?? (async () => null),
  );
  assert.equal(result.status, "inspected");
  return result;
}

function card(
  f: Fixture,
  observedHead: string | undefined,
  status: PullRequestCardStatus = "merged",
) {
  pullRequestCardStore.insert({
    card: {
      renderKind: "pullRequest",
      id: `${f.id}-pr`,
      worktreeId: f.id,
      sessionId: `${f.id}-creator`,
      status,
      title: "Deliver feature",
      headBranch: f.branch,
      baseBranch: "main",
      number: 7,
      provider: "github",
      url: "https://github.com/acme/ui/pull/7",
      createdAt: 3,
      updatedAt: 4,
      warnings: [],
    },
    context: {
      repoRoot: f.root,
      remote: "origin",
      acceptedHeadSha: f.tip,
      observedHeadSha: observedHead,
    },
  });
}

function provider(
  headSha: string,
  merged = true,
  repo = "https://github.com/acme/ui",
) {
  const read = vi.fn(
    async () =>
      ({
        number: 7,
        merged,
        headSha,
        state: merged ? "closed" : "open",
        baseBranch: "main",
      }) as PullRequestDetail,
  );
  const resolve = vi.fn(
    async () =>
      ({
        kind: "github",
        repoWebUrl: repo,
        pullRequestDetail: read,
      }) as unknown as GitHostingProvider,
  );
  return { resolve, read };
}

test("an unrecognized PR lifecycle supplies no current cleanup evidence", async () => {
  const f = fixture("unknown-pr-state");
  card(f, f.tip, "open");
  const pr = provider(f.tip, false);
  pr.read.mockRejectedValue(new PullRequestStateUnknownError({ number: 7 }));

  const answer = await inspect(f, pr.resolve);
  assert.equal(pr.read.mock.calls.length, 1);
  const [relation] = answer.details.pullRequests.sample;
  assert.equal(relation?.currentUnavailable, true);
  assert.equal(relation?.current, undefined);
  assert.equal(relation?.delivered, undefined);
});

test("inspects dirty and ignored files and notes even with live holders, a run and an open PR", async () => {
  const f = fixture("blocked-branch");
  const remote = bareRemote(f);
  git(f.path, "push", "-u", "origin", f.branch);
  git(f.root, "remote", "add", "archive", remote);
  writeFileSync(join(f.path, "feature.ts"), "not committed\n");
  writeFileSync(join(f.path, "scratch.txt"), "other local changes\n");
  writeFileSync(join(f.path, ".env"), "not sent to the browser\n");
  mkdirSync(join(f.path, "node_modules"));
  writeFileSync(join(f.path, "node_modules", "cache"), "not reported\n");
  git(f.path, "update-index", "--assume-unchanged", "README.md");
  const id = (role: string) => `${f.id}-${role}`;
  for (const role of ["creator", "coord", "settled", "archived"]) {
    sessionStore.upsert({
      id: id(role),
      title: role,
      harness: "pi",
      agentType: "developer",
      updatedAt: 55,
    });
  }
  sessionStore.linkSpawned(id("coord"), id("creator"));
  recordWorktreeCreator(id("creator"), f.id);
  sessionStore.setSettled(id("settled"), true);
  linkSessionToWorktree(id("settled"), f.id);
  linkSessionToWorktree(id("archived"), f.id);
  sessionStore.setArchived(id("archived"), true);
  const actor = { kind: "user" } as const;
  const run = createRun({
    taskId: 96,
    recipeId: "code-delivery",
    recipeVersion: 1,
    maxIterations: 1,
    maxReviewPasses: 1,
    actor,
  });
  attachRunWorktree(run.id, { worktreeId: f.id, branch: f.branch }, actor);
  const db = getDb();
  db.prepare(
    "INSERT INTO worktree_comments (id, worktree_id, author_kind, body, anchor_path, anchor_line, owner_worktree_id, created_at_ms, updated_at_ms) VALUES (?, ?, 'user', 'private note body', 'feature.ts', 3, ?, 0, 0)",
  ).run("own-note", f.id, null);
  db.prepare(
    "INSERT INTO worktree_comments (id, worktree_id, author_kind, body, owner_worktree_id, created_at_ms, updated_at_ms) VALUES (?, ?, 'user', 'private main note', ?, 0, 0)",
  ).run("main-note", `main:${f.projectId}`, f.id);
  db.prepare(
    "INSERT INTO worktree_review_sets (id, worktree_id, author_session_id, blind, created_at_ms, updated_at_ms) VALUES ('set-a', ?, ?, 0, 0, 0)",
  ).run(f.id, id("creator"));
  card(f, f.tip, "open");
  const pr = provider(f.tip, false);
  const before = git(f.root, "show-ref");
  const queue = await preflightWorktreeCleanup([f.id]);
  assert.equal(queue.items[0]?.state, "blocked");
  assert.ok(
    queue.items[0] &&
      "facts" in queue.items[0] &&
      queue.items[0].facts.checkout === undefined,
  );
  assert.equal(pr.read.mock.calls.length, 0);
  const answer = await inspect(f, pr.resolve);
  assert.equal(answer.checkout, "on-branch");
  assert.equal(answer.head, f.tip);
  assert.equal(answer.preservation, "remote-history");
  assert.deepEqual(answer.content?.tracked, {
    count: 1,
    sample: ["feature.ts"],
  });
  assert.deepEqual(answer.content?.untracked, {
    count: 1,
    sample: ["scratch.txt"],
  });
  assert.deepEqual(answer.content?.ignored, { count: 1, sample: [".env"] });
  assert.deepEqual(answer.content?.unaccounted.sample, [
    "README.md (assume-unchanged)",
  ]);
  assert.equal(answer.details.sessions.count, 4);
  assert.deepEqual(
    answer.details.sessions.sample.map(({ state }) => state).sort(),
    ["archived", "live", "live", "settled"],
  );
  assert.equal(answer.details.tasks.count, 1);
  assert.equal(answer.details.workflows.sample[0]?.id, run.id);
  assert.equal(answer.details.pullRequests.sample[0]?.current?.state, "open");
  assert.match(
    answer.details.blockers.join(" "),
    /coordinator.*workflow.*pull request/i,
  );
  assert.equal(answer.details.notes?.threads.sample[0]?.path, "feature.ts");
  assert.equal(answer.details.notes?.reviewSets.count, 1);
  assert.equal(answer.details.notes?.mainThreads.count, 1);
  assert.doesNotMatch(
    JSON.stringify(answer),
    /private .*note|not sent to the browser|node_modules/,
  );
  assert.equal(git(f.root, "show-ref"), before);
});

test("verifies a named remote base advanced beyond the local tip", async () => {
  const f = fixture("advanced");
  const remote = bareRemote(f);
  git(f.root, "merge", "--ff-only", f.branch);
  const base = commit(f.root, "after-merge.md");
  git(f.root, "push", "origin", "main");
  const answer = await inspect(f);
  assert.equal(answer.preservation, "remote-history");
  assert.ok(
    answer.remotes?.sample.some(
      ({ baseRef, refs }) =>
        baseRef === "refs/heads/main" &&
        refs.some(
          ({ ref, tip, relation }) =>
            ref === baseRef && tip === base && relation === "contains",
        ),
    ),
  );
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), base);
});

test("ignores tracking refs after upstream deletion and a remote alias into this checkout", async () => {
  const f = fixture("deleted-remote-head");
  const remote = bareRemote(f);
  git(f.path, "push", "-u", "origin", f.branch);
  git(remote, "update-ref", "-d", `refs/heads/${f.branch}`);
  git(f.root, "remote", "add", "self", `file://${f.path}`);
  assert.equal(
    git(f.root, "rev-parse", `refs/remotes/origin/${f.branch}`),
    f.tip,
  );
  const answer = await inspect(f);
  assert.equal(answer.preservation, "unverified-copy");
  assert.ok(
    answer.remotes?.sample.some(
      ({ name, state }) => name === "self" && state === "self",
    ),
  );
  assert.ok(
    answer.remotes?.sample.some(
      ({ name, refs }) =>
        name === "origin" &&
        refs.some(
          ({ ref, relation }) =>
            ref === `refs/heads/${f.branch}` && relation === "absent",
        ),
    ),
  );
  assert.equal(
    git(f.root, "rev-parse", `refs/remotes/origin/${f.branch}`),
    f.tip,
  );
  renameSync(remote, `${remote}-offline`);
  const offline = await inspect(f);
  assert.equal(offline.preservation, "unknown");
  assert.ok(
    offline.remotes?.sample.some(
      ({ name, state }) => name === "origin" && state === "unreachable",
    ),
  );
});

test("excludes ignored local backups lost with the checkout, including aliases", async () => {
  const f = fixture("nested-backup");
  const nested = join(f.path, "backups", "copy with space:1.git");
  git(tmp, "init", "--bare", nested);
  git(f.path, "push", nested, `HEAD:refs/heads/${f.branch}`);
  const alias = join(tmp, "external-alias");
  symlinkSync(join(f.path, "backups"), alias);
  git(f.root, "remote", "add", "absolute", nested);
  git(f.root, "remote", "add", "relative", relative(f.root, nested));
  git(
    f.root,
    "remote",
    "add",
    "url",
    pathToFileURL(join(alias, "copy with space:1.git")).href,
  );
  mkdirSync(join(f.path, "backups", "subdir"));
  symlinkSync(join(f.path, "backups", "subdir"), join(f.root, "storage-link"));
  git(
    f.root,
    "remote",
    "add",
    "dotdot",
    "./storage-link/../copy with space:1.git",
  );
  assert.ok(git(f.root, "ls-remote", "dotdot").includes(f.tip));

  const answer = await inspect(f);
  assert.equal(answer.preservation, "unverified-copy");
  assert.equal(answer.content?.ignored.count, 1);
  assert.ok(answer.content?.ignored.sample.includes("backups/"));
  assert.deepEqual(
    answer.remotes?.sample.map(({ name, state, local }) => [
      name,
      state,
      local,
    ]),
    [
      ["absolute", "inside-checkout", true],
      ["dotdot", "inside-checkout", true],
      ["relative", "inside-checkout", true],
      ["url", "inside-checkout", true],
    ],
  );
  assert.ok(!JSON.stringify(answer.remotes).includes(nested));

  // Prefix collision: this repository is a sibling, not inside the checkout.
  const outside = `${f.path}-backup.git`;
  git(tmp, "init", "--bare", outside);
  git(f.path, "push", outside, `HEAD:refs/heads/${f.branch}`);
  git(f.root, "remote", "remove", "absolute");
  git(f.root, "remote", "add", "survivor", outside.slice(0, -4));
  const withSurvivor = await inspect(f);
  assert.equal(withSurvivor.preservation, "remote-history");
  assert.equal(
    withSurvivor.remotes?.sample.find(({ name }) => name === "survivor")?.state,
    "checked",
  );
});

test("checks the common directory and object store of a file remote outside the checkout", async () => {
  const f = fixture("dependent-backup");
  const repository = join(tmp, "outside-repository");
  const common = join(f.path, "backups", "outside-repository.git");
  mkdirSync(join(f.path, "backups"));
  git(tmp, "init", "--separate-git-dir", common, repository);
  git(f.path, "push", repository, `HEAD:refs/heads/${f.branch}`);
  git(f.root, "remote", "add", "common-dir", repository);

  const objectsRemote = join(tmp, "outside-objects.git");
  git(tmp, "init", "--bare", objectsRemote);
  git(f.path, "push", objectsRemote, `HEAD:refs/heads/${f.branch}`);
  const objects = join(f.path, "backups", "objects");
  renameSync(join(objectsRemote, "objects"), objects);
  symlinkSync(objects, join(objectsRemote, "objects"));
  git(f.root, "remote", "add", "objects", objectsRemote);
  const borrowed = join(tmp, "outside-alternate.git");
  git(tmp, "clone", "--bare", "--shared", objectsRemote, borrowed);
  git(f.root, "remote", "add", "alternate", borrowed);

  const answer = await inspect(f);
  assert.equal(answer.preservation, "unverified-copy");
  assert.deepEqual(
    answer.remotes?.sample.map(({ state }) => state),
    ["inside-checkout", "inside-checkout", "inside-checkout"],
  );
});

test("does not call an alternate object store an independent remote copy", async () => {
  const f = fixture("shared-objects");
  const shared = join(tmp, "shared-store.git");
  git(tmp, "clone", "--bare", "--shared", f.root, shared);
  git(f.root, "remote", "add", "shared", shared);
  assert.equal(git(shared, "rev-parse", `refs/heads/${f.branch}`), f.tip);
  const answer = await inspect(f);
  assert.equal(answer.preservation, "unknown");
  assert.equal(answer.remotes?.sample[0]?.state, "shared-objects");
});

test("does not fetch an advertised commit whose object is absent", async () => {
  const f = fixture("unreadable-objects");
  const remote = bareRemote(f);
  git(f.path, "push", "origin", f.branch);
  const clone = join(tmp, "other-clone");
  git(tmp, "clone", "--branch", f.branch, remote, clone);
  const advanced = commit(clone, "upstream-only.md");
  git(clone, "push", "origin", f.branch);
  const read = await inspect(f);
  assert.equal(read.preservation, "unknown");
  assert.ok(
    read.remotes?.sample[0]?.refs.some(
      ({ tip, relation }) => tip === advanced && relation === "unreadable",
    ),
  );
  assert.throws(() => git(f.root, "cat-file", "-e", advanced));
});

test("separates local base preservation from remote history and finds partial remote history", async () => {
  const f = fixture("local-base-only");
  bareRemote(f);
  git(f.root, "merge", "--ff-only", f.branch);
  const local = await inspect(f);
  assert.equal(local.localBase?.tip, f.tip);
  assert.equal(local.preservation, "local-base");
  const p = fixture("partial-history");
  bareRemote(p);
  git(p.path, "push", "origin", "HEAD:refs/heads/saved-prefix");
  const later = commit(p.path, "local-only.md");
  const partial = await inspect(p);
  assert.equal(partial.preservation, "partial");
  assert.equal(partial.commits?.count, 2);
  assert.equal(partial.commits?.sample[0], later);
  assert.equal(partial.outsideCheckedRefs, 1);
});

test("squash delivery needs an identity-bound merged receipt for the provider-observed head", async () => {
  const f = fixture("squash-branch");
  bareRemote(f);
  git(f.root, "merge", "--squash", f.branch);
  git(f.root, "commit", "-m", "Squash feature");
  git(f.root, "push", "origin", "main");
  assert.equal((await inspect(f)).preservation, "unverified-copy");
  card(f, f.tip);
  const pr = provider(f.tip);
  const answer = await inspect(f, pr.resolve);
  assert.equal(answer.preservation, "delivered");
  assert.equal(answer.details.pullRequests.sample[0]?.delivered, "exact");
  assert.equal(pr.read.mock.calls.length, 1);
  const otherRepo = provider(f.tip, true, "https://github.com/acme/other");
  assert.equal(
    (await inspect(f, otherRepo.resolve)).preservation,
    "unverified-copy",
  );
  assert.equal(otherRepo.read.mock.calls.length, 0);
  const after = commit(f.path, "after-squash.md");
  const partial = await inspect(f, pr.resolve);
  assert.equal(partial.branchTip, after);
  assert.equal(partial.preservation, "partial");
  assert.equal(partial.details.pullRequests.sample[0]?.delivered, "earlier");
  const creationOnly = fixture("creation-only");
  card(creationOnly, undefined);
  assert.notEqual(
    (await inspect(creationOnly, provider(creationOnly.tip).resolve))
      .preservation,
    "delivered",
  );
});

test.each(["personal", "enterprise", "deleted enterprise", "missing"])(
  "routes a base receipt and its derived delivery using the %s origin outside the checkout tree",
  async (kind) => {
    const f = fixture(`receipt-policy-${kind.replaceAll(" ", "-")}`);
    const owner = {
      ...f,
      id: `${f.id}-base-owner`,
      branch: "main",
      path: `${f.path}-former`,
    };
    insertWorktree(owner);
    markWorktreeRemovedForTests(owner.id);
    const source = `${owner.id}-creator`;
    if (kind !== "missing") {
      sessionStore.upsert({
        id: source,
        title: "Origin session",
        harness: "pi",
        agentType: "developer",
        requiresEnterprise: kind !== "personal",
      });
      if (kind === "deleted enterprise") sessionStore.markDeleted(source);
    }
    card(owner, f.tip);
    const capture = vi.fn<
      NonNullable<Parameters<typeof inspectWorktreeCleanup>[3]>
    >(() => "fixture-token");
    const answer = await inspectWorktreeCleanup(
      f.id,
      undefined,
      provider(f.tip).resolve,
      capture,
    );
    assert.equal(answer.status, "inspected");
    assert.equal(answer.preservation, "delivered");
    assert.equal(answer.details.sessions.count, 0);
    assert.equal(answer.details.pullRequests.sample[0]?.viaBaseCheckout, true);
    assert.doesNotMatch(JSON.stringify(answer), new RegExp(source));
    assert.equal(capture.mock.lastCall?.[1], kind !== "personal");
  },
);

test.each(["enterprise", "missing provenance"])(
  "keeps the factual inventory observation and protects its %s",
  async (kind) => {
    const f = fixture(`saved-inventory-${kind.replaceAll(" ", "-")}`);
    const source = `${f.id}-external`;
    if (kind === "enterprise")
      sessionStore.upsert({
        id: source,
        title: "Origin session",
        harness: "pi",
        agentType: "developer",
        requiresEnterprise: true,
      });
    const item = {
      projectId: f.projectId,
      worktreeId: f.id,
      provider: "github",
      repositoryKey: "acme/fixture",
      repoWebUrl: "https://example.invalid/acme/fixture",
      url: "https://example.invalid/acme/fixture/pull/7",
      title: "Synthetic inventory observation",
      headBranch: f.branch,
      number: 7,
      state: "open",
      baseBranch: "main",
      mine: false,
      reviewRequested: false,
      taskIds: [],
      ...(kind === "enterprise" ? { sessionIds: [source] } : {}),
    } as PullRequestInventoryItem;
    writePullRequestInventorySnapshot({
      version: 1,
      builtAt: 5,
      projects: { [f.projectId]: { fetchedAt: 5, items: [item] } },
    });
    const capture = vi.fn<
      NonNullable<Parameters<typeof inspectWorktreeCleanup>[3]>
    >(() => "fixture-token");
    try {
      const report = await inspectWorktreeCleanup(
        f.id,
        undefined,
        async () => null,
        capture,
      );
      assert.equal(report.status, "inspected");
      assert.equal(report.details.pullRequests.sample[0]?.state, "open");
      assert.equal(capture.mock.lastCall?.[1], true);
      assert.doesNotMatch(JSON.stringify(report), new RegExp(source));
    } finally {
      resetPullRequestInventorySnapshotForTests();
    }
  },
);

test("withholds the assessment token when a card origin's policy changes during a report read", async () => {
  const f = fixture("routing-during-read");
  card(f, f.tip);
  const source = `${f.id}-creator`;
  sessionStore.upsert({
    id: source,
    title: "Origin session",
    harness: "pi",
    agentType: "developer",
  });
  const capture = vi.fn(() => "fixture-token");
  const report = await inspectWorktreeCleanup(
    f.id,
    undefined,
    async () => {
      getDb()
        .prepare(
          "UPDATE session_index SET requires_enterprise = 1 WHERE id = ?",
        )
        .run(source);
      return provider(f.tip).resolve();
    },
    capture,
  );
  assert.equal(report.status, "inspected");
  assert.equal(report.preservation, "delivered");
  assert.equal(report.evidenceId, undefined);
  assert.equal(capture.mock.calls.length, 0);
});

test("reports off-branch, missing folder and retired ids without borrowing sibling evidence", async () => {
  const f = fixture("off-branch");
  const sibling = join(tmp, "sibling-checkout");
  git(f.root, "worktree", "add", "-b", "sibling", sibling);
  git(f.path, "checkout", "--detach", "HEAD^");
  const detached = await inspect(f);
  assert.equal(detached.checkout, "off-branch");
  assert.equal(detached.head, f.baseCommit);
  assert.equal(detached.branchTip, f.tip);
  assert.equal(detached.preservation, "unknown");
  renameSync(f.path, `${f.path}-gone`);
  assert.equal((await inspect(f)).checkout, "missing");
  writeFileSync(join(sibling, "only-sibling.md"), "private sibling data\n");
  renameSync(sibling, f.path);
  const replaced = await inspect(f);
  assert.equal(replaced.checkout, "unknown");
  assert.equal(replaced.content, undefined);
  markWorktreeRemovedForTests(f.id);
  assert.equal((await inspectWorktreeCleanup(f.id)).status, "unavailable");
  assert.equal(
    (await inspectWorktreeCleanup("main:fixture-project")).status,
    "unavailable",
  );
  assert.equal((await inspectWorktreeCleanup("bogus")).status, "unavailable");
});

test("does not publish earlier evidence after HEAD moves during a provider read", async () => {
  const f = fixture("head-race");
  card(f, f.tip);
  const { promise: entered, resolve: enter } = deferred<void>();
  const { promise: released, resolve: release } = deferred<void>();
  const first = inspectWorktreeCleanup(f.id, undefined, async () => {
    enter();
    await released;
    return provider(f.tip).resolve();
  });
  await entered;
  const next = commit(f.path, "changed-during-review.md");
  release();
  const changed = await first;
  assert.equal(changed.status, "changed");
  assert.deepEqual(Object.keys(changed).sort(), [
    "checkedAt",
    "status",
    "worktreeId",
  ]);
  assert.equal((await inspect(f)).branchTip, next);
});

async function waitForReportTest<T>(
  pending: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Cleanup report did not settle with Worker replies held",
              ),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test.each(["cancelled", "deadline"] as const)(
  "releases report slots while two checkout identity probes are still held (%s)",
  async (ending) => {
    const stalled = [fixture(`${ending}-alpha`), fixture(`${ending}-beta`)];
    const healthy = fixture(`${ending}-healthy`);
    const release = deferred<void>();
    const reached = deferred<void>();
    const handled = deferred<void>();
    let entered = 0;
    let completed = 0;
    const blocker = new AbortController();
    const origin = vi.fn(async () => null);
    const capture = vi.fn(() => "must-not-capture");
    const script = scriptWorkerAnswersForTests(FILE_METHODS.realpath, [
      {
        match: ({ path }) => stalled.some((f) => path === join(f.root, ".git")),
        times: 2,
        action: {
          answer: async (payload, signal, real) => {
            const index = ++entered;
            if (index === 2) reached.resolve();
            await release.promise;
            try {
              if (index === 2) throw new Error("Synthetic late Worker failure");
              return await real(payload, signal);
            } finally {
              if (++completed === 2) handled.resolve();
            }
          },
        },
      },
    ]);
    const outcomes = Promise.allSettled(
      stalled.map((f) =>
        inspectWorktreeCleanup(f.id, blocker.signal, origin, capture),
      ),
    );
    try {
      await waitForReportTest(reached.promise, 1500);
      if (ending === "cancelled") blocker.abort();
      const completedReports = await waitForReportTest(
        outcomes,
        ending === "cancelled" ? 400 : 4000,
      );
      assert.equal(completed, 0);
      for (const result of completedReports) {
        if (ending === "cancelled") assert.equal(result.status, "rejected");
        else {
          assert.equal(result.status, "fulfilled");
          assert.equal(result.value.status, "inspected");
          assert.equal(result.value.checkout, "unknown");
          assert.equal(result.value.preservation, "unknown");
          assert.equal(result.value.content, undefined);
        }
      }
      assert.equal(capture.mock.calls.length, 0);
      assert.equal((await inspect(healthy)).checkout, "on-branch");
      assert.equal(completed, 0);
    } finally {
      release.resolve();
      script.disarm();
      if (entered === 2) await handled.promise;
      await outcomes;
    }
  },
  7500,
);

test("abandoned cleanup probes occupy their separate budget until their real replies", async () => {
  const held = deferred<void>();
  const scope = new CleanupReadScope();
  const read = vi.fn(() => held.promise);
  try {
    for (let i = 0; i < 32; i += 1) {
      const client = new AbortController();
      const pending = scope.wait(client.signal, read);
      client.abort();
      await assert.rejects(pending);
    }
    const next = new CleanupReadScope();
    const live = new AbortController();
    await assert.rejects(next.wait(live.signal, read), /probes are busy/);
    assert.equal(next.incomplete, true);
    assert.equal(read.mock.calls.length, 32);
    held.resolve();
    await held.promise;
    await next.wait(live.signal, read);
    assert.equal(read.mock.calls.length, 33);
  } finally {
    held.resolve();
    await held.promise;
  }
});

function controlReportDeadline(ms: number, skip = 0) {
  const deadline = new AbortController();
  const real = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((duration) =>
      duration === ms && skip-- === 0 ? deadline.signal : real(duration),
    );
  return {
    expire: () => deadline.abort(),
    restore: () => timeout.mockRestore(),
  };
}

test("an incomplete final identity check discards earlier Git proof but keeps the PR observation", async () => {
  const f = fixture("final-identity-stall");
  card(f, f.tip);
  const reached = deferred<void>();
  const release = deferred<void>();
  const deadline = controlReportDeadline(3000, 1);
  const script = scriptWorkerAnswersForTests(FILE_METHODS.realpath, [
    {
      match: ({ path }) => path === join(f.root, ".git"),
      // Initial checkout: the main and linked checkout agree on the common path.
      skip: 2,
      times: 1,
      action: {
        answer: async (payload, signal, real) => {
          reached.resolve();
          await release.promise;
          return real(payload, signal);
        },
      },
    },
  ]);
  const capture = vi.fn(() => "must-not-capture");
  const pending = inspectWorktreeCleanup(
    f.id,
    undefined,
    provider(f.tip).resolve,
    capture,
  );
  try {
    await waitForReportTest(reached.promise, 1500);
    deadline.expire();
    const result = await waitForReportTest(pending, 1000);
    assert.equal(result.status, "inspected");
    assert.equal(result.checkout, "unknown");
    assert.equal(result.preservation, "unknown");
    assert.equal(result.content, undefined);
    assert.equal(
      result.details.pullRequests.sample[0]?.current?.state,
      "merged",
    );
    assert.equal(result.details.pullRequests.sample[0]?.delivered, undefined);
    assert.equal(capture.mock.calls.length, 0);
  } finally {
    release.resolve();
    script.disarm();
    deadline.restore();
    await pending;
  }
});

test("a held nested directory read preserves verified checkout identity without reporting clean files", async () => {
  const f = fixture("nested-content-stall");
  const sub = join(f.path, "vendor");
  git(f.path, "update-index", "--add", "--cacheinfo", `160000,${f.tip},vendor`);
  mkdirSync(sub);
  writeFileSync(join(sub, "scratch.txt"), "not accounted for by Git\n");
  const reached = deferred<void>();
  const release = deferred<void>();
  const deadline = controlReportDeadline(6500);
  const script = scriptWorkerAnswersForTests(FILE_METHODS.readdir, [
    {
      match: ({ path }) => path === sub,
      times: 1,
      action: {
        answer: async (payload, signal, real) => {
          reached.resolve();
          await release.promise;
          return real(payload, signal);
        },
      },
    },
  ]);
  const capture = vi.fn(() => "must-not-capture");
  const pending = inspectWorktreeCleanup(
    f.id,
    undefined,
    async () => null,
    capture,
  );
  try {
    await waitForReportTest(reached.promise, 1500);
    deadline.expire();
    const result = await waitForReportTest(pending, 1000);
    assert.equal(result.status, "inspected");
    assert.equal(result.checkout, "on-branch");
    assert.equal(result.content?.unaccounted.partial, true);
    assert.equal(result.content?.ignored.partial, true);
    assert.equal(capture.mock.calls.length, 0);
  } finally {
    release.resolve();
    script.disarm();
    deadline.restore();
    await pending;
  }
});

test("an alternate storage open after timeout closes its handle without reading bytes", async () => {
  const f = fixture("late-alternate-open");
  const remote = bareRemote(f);
  const alternate = join(remote, "objects/info/alternates");
  writeFileSync(alternate, `${join(f.root, ".git/objects")}\n`);
  const release = deferred<void>();
  const reached = deferred<void>();
  const deadline = controlReportDeadline(4500);
  const script = scriptWorkerAnswersForTests(FILE_METHODS.open, [
    {
      match: ({ path }) => path === alternate,
      times: 1,
      action: {
        answer: async (payload, signal, real) => {
          reached.resolve();
          await release.promise;
          return real(payload, signal);
        },
      },
    },
  ]);
  const capture = vi.fn(() => "must-not-capture");
  const pending = inspectWorktreeCleanup(
    f.id,
    undefined,
    async () => null,
    capture,
  );
  try {
    await waitForReportTest(reached.promise, 1500);
    deadline.expire();
    const result = await waitForReportTest(pending, 1000);
    assert.equal(result.status, "inspected");
    assert.equal(result.checkout, "on-branch");
    assert.equal(result.remotes?.sample[0]?.state, "unreachable");
    assert.equal(capture.mock.calls.length, 0);
    const served = recordServedForTests([FILE_METHODS.read]);
    const closed = deferred<void>();
    const onClose = scriptWorkerAnswersForTests(FILE_METHODS.close, [
      {
        match: () => true,
        times: 1,
        action: {
          answer: async (payload, signal, real) => {
            try {
              return await real(payload, signal);
            } finally {
              closed.resolve();
            }
          },
        },
      },
    ]);
    try {
      release.resolve();
      await waitForReportTest(closed.promise, 1000);
      assert.deepEqual(served.pathsOf(FILE_METHODS.read), []);
    } finally {
      onClose.disarm();
      served.stop();
    }
  } finally {
    release.resolve();
    script.disarm();
    deadline.restore();
    await pending;
  }
});

test.each(["resolver", "detail"] as const)(
  "preserves the prior PR observation when its %s times out, ignoring the late reply",
  async (phase) => {
    const f = fixture(`provider-stall-${phase}`);
    card(f, f.tip);
    const reached = deferred<void>();
    const release = deferred<void>();
    const finished = deferred<void>();
    const deadline = controlReportDeadline(4500);
    const pr = provider(f.tip);
    const original = pr.read.getMockImplementation()!;
    if (phase === "detail")
      pr.read.mockImplementationOnce(async () => {
        reached.resolve();
        await release.promise;
        const answer = await original();
        finished.resolve();
        return answer;
      });
    const pending = inspectWorktreeCleanup(f.id, undefined, async () => {
      if (phase === "resolver") {
        reached.resolve();
        await release.promise;
        finished.resolve();
      }
      return pr.resolve();
    });
    try {
      await waitForReportTest(reached.promise, 1500);
      deadline.expire();
      const result = await waitForReportTest(pending, 1000);
      assert.equal(result.status, "inspected");
      assert.equal(result.checkout, "on-branch");
      const prior = result.details.pullRequests.sample[0];
      assert.equal(prior?.state, "merged");
      assert.equal(prior?.currentUnavailable, true);
      const serialized = JSON.stringify(result);
      release.resolve();
      await finished.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(JSON.stringify(result), serialized);
      assert.equal(pr.read.mock.calls.length, phase === "detail" ? 1 : 0);
    } finally {
      release.resolve();
      deadline.restore();
      await pending;
    }
  },
);

test("bounds overlapping reads and withholds an answer when removed mid-check", async () => {
  const f = fixture("removed-race");
  card(f, f.tip);
  const { promise: entered, resolve: enter } = deferred<void>();
  const { promise: released, resolve: release } = deferred<void>();
  let projecting = 0;
  const fake = async () => {
    projecting++;
    if (projecting === 2) enter();
    await released;
    return provider(f.tip).resolve();
  };
  const first = inspectWorktreeCleanup(f.id, undefined, fake);
  const second = inspectWorktreeCleanup(f.id, undefined, fake);
  await entered;
  try {
    await assert.rejects(
      inspectWorktreeCleanup(f.id, undefined, fake),
      CleanupReportBusyError,
    );
    markWorktreeRemovedForTests(f.id);
  } finally {
    release();
  }
  assert.deepEqual(
    (await Promise.all([first, second])).map(({ status }) => status),
    ["unavailable", "unavailable"],
  );
});

test("reports tracked and ignored files inside a populated submodule", async () => {
  const f = fixture("populated-submodule");
  const origin = join(tmp, "submodule-origin");
  mkdirSync(origin);
  git(origin, "init", "-b", "main");
  writeFileSync(join(origin, ".gitignore"), ".env\n");
  git(origin, "add", ".gitignore");
  commit(origin, "module.ts");
  git(
    f.path,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    origin,
    "deps/module",
  );
  git(f.path, "commit", "-m", "Add module");
  git(f.path, "config", "submodule.deps/module.ignore", "all");
  writeFileSync(join(f.path, "deps/module/module.ts"), "not committed\n");
  writeFileSync(join(f.path, "deps/module/.env"), "not sent\n");
  const report = await inspect(f);
  assert.deepEqual(report.content?.submodules, {
    count: 1,
    sample: ["deps/module"],
  });
  assert.ok(report.content?.tracked.sample.includes("deps/module/module.ts"));
  assert.deepEqual(report.content?.ignored, {
    count: 1,
    sample: ["deps/module/.env"],
  });
});

test("a partial submodule read keeps known checkout and Git evidence", async () => {
  const f = fixture("partial-files");
  bareRemote(f);
  git(f.path, "push", "origin", f.branch);
  const sub = join(f.path, "vendor");
  git(f.path, "update-index", "--add", "--cacheinfo", `160000,${f.tip},vendor`);
  mkdirSync(sub);
  writeFileSync(join(sub, "scratch.bin"), "unaccounted\n");
  const before = await inspect(f);
  assert.ok(before.content?.unaccounted.sample.includes("vendor/"));
  const script = scriptWorkerAnswersForTests(FILE_METHODS.readdir, [
    { match: (request) => request.path === sub, action: "fail" },
  ]);
  try {
    const partial = await inspect(f);
    assert.ok(script.seen.some((request) => request.action === "fail"));
    assert.equal(partial.content?.unaccounted.partial, true);
    assert.equal(partial.preservation, "remote-history");
    assert.doesNotMatch(
      JSON.stringify(partial),
      /Scripted Worker failure|scratch.bin/,
    );
  } finally {
    script.disarm();
  }
});
