/**
 * The cleanup queue's classification: every Blocked and Needs-inspection
 * reason from the facts behind it (a pure table), which worktrees the live
 * gates block and how the purpose persists. Git is faked except where the real status read is the
 * subject; removal against real repositories lives in
 * `worktreeCleanupRemoval.test.ts`.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import type {
  PullRequestInventoryItem,
  WorktreeCleanupFacts,
  WorktreeCleanupReasonCode,
  WorktreeCleanupState,
  WorktreeGitStatus,
  WorktreePurpose,
} from "@assistant/shared";
import { WORKTREE_CLEANUP_REASON_STATE } from "@assistant/shared";

const tmp = mkdtempSync(join(tmpdir(), "worktree-cleanup-"));
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";

const {
  classifyWorktreeCleanup,
  CLEANUP_QUIET_MS,
  computeWorktreeCleanup,
  preflightWorktreeCleanup,
} = await import("./worktreeCleanup.ts");
type Operations = import("./worktreeCleanup.ts").WorktreeCleanupOperations;
const workflowStore = await import("../db/workflowStore.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { getDb } = await import("../db/index.ts");
const {
  getWorktree,
  insertWorktree,
  linkSessionToWorktree,
  recordWorktreeCreator,
  recordWorktreeReviewedHead,
} = await import("../db/worktreeStore.ts");
const { worktreeRecordOf } = await import("./worktrees.ts");
const { createPullRequestCard, setPullRequestCardBroadcastForTests } =
  await import("../pullRequestCards.ts");

setPullRequestCardBroadcastForTests(() => {});

const NOW = 100 * 86_400_000;
const DAY = 86_400_000;
const TIP = "a".repeat(40);

/* ------------------------------ the table -------------------------------- */

/** A fact patch; `undefined` drops the baseline's fact. */
type FactsPatch = {
  [K in keyof WorktreeCleanupFacts]?: WorktreeCleanupFacts[K] | undefined;
};

/** A worktree with nothing left to lose: the classifier's Ready baseline. */
function readyFacts(patch: FactsPatch = {}): WorktreeCleanupFacts {
  const facts: Record<string, unknown> = {
    purpose: "feature",
    purposeRecorded: true,
    everHeld: true,
    liveSessions: [],
    liveCoordinators: [],
    openRun: false,
    mergeInFlight: false,
    pullRequest: { state: "merged", number: 7 },
    checkout: "present",
    head: TIP,
    dirtyFiles: 0,
    ahead: 2,
    preservedBy: "base",
    ignoredFiles: { count: 0, sample: [] },
    reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 0 },
    lastActivityAt: NOW - 3 * DAY,
    ...patch,
  };
  for (const key of Object.keys(facts))
    if (facts[key] === undefined) delete facts[key];
  return facts as unknown as WorktreeCleanupFacts;
}

function classified(patch: FactsPatch): {
  state: WorktreeCleanupState;
  codes: WorktreeCleanupReasonCode[];
  texts: string[];
} {
  const { state, reasons } = classifyWorktreeCleanup(readyFacts(patch), NOW);
  return {
    state,
    codes: reasons.map((reason) => reason.code),
    texts: reasons.map((reason) => reason.text),
  };
}

test("the baseline is Ready with no reasons", () => {
  assert.deepEqual(classified({}), { state: "ready", codes: [], texts: [] });
});

/** [case, facts, state, the exact reasons] — every reason the classifier has. */
const TABLE: Array<
  [string, FactsPatch, WorktreeCleanupState, WorktreeCleanupReasonCode[]]
> = [
  [
    "a live holder",
    { liveSessions: ["Fix the parser"] },
    "blocked",
    ["live-session"],
  ],
  [
    "a live coordinator above a settled holder",
    { liveCoordinators: ["Delivery run"] },
    "blocked",
    ["live-coordinator"],
  ],
  ["an open Workflow Run", { openRun: true }, "blocked", ["open-run"]],
  [
    "a merge in flight",
    { mergeInFlight: true },
    "blocked",
    ["merge-in-flight"],
  ],
  [
    "a card still creating its pull request",
    { pullRequest: { state: "pending" } },
    "blocked",
    ["pending-card"],
  ],
  [
    "an open pull request",
    { pullRequest: { state: "open", number: 9 } },
    "blocked",
    ["pull-request-open"],
  ],
  [
    "an open pull request on a review checkout",
    { purpose: "review", pullRequest: { state: "open", number: 9 } },
    "blocked",
    ["pull-request-open"],
  ],
  ["uncommitted files", { dirtyFiles: 3 }, "blocked", ["dirty"]],
  [
    "commits with no upstream and no merge",
    { preservedBy: undefined, ahead: 2 },
    "blocked",
    ["unpushed"],
  ],
  [
    "commits ahead of the upstream",
    { preservedBy: undefined, ahead: 2, upstream: { ahead: 1, behind: 0 } },
    "blocked",
    ["unpushed"],
  ],
  [
    "a branch diverged from its upstream",
    {
      preservedBy: undefined,
      ahead: 2,
      upstream: { name: "origin/x", ahead: 1, behind: 2 },
    },
    "blocked",
    ["diverged"],
  ],
  [
    "an unknown origin",
    { purpose: "unknown", purposeRecorded: false, everHeld: false },
    "inspect",
    ["unknown-provenance"],
  ],
  [
    "a person's checkout nobody used",
    { purpose: "user", everHeld: false },
    "inspect",
    ["never-used"],
  ],
  [
    "activity within the quiet period",
    { lastActivityAt: NOW - CLEANUP_QUIET_MS + 60_000 },
    "inspect",
    ["recent-activity"],
  ],
  [
    "a missing folder",
    {
      checkout: "missing",
      head: undefined,
      ahead: undefined,
      dirtyFiles: undefined,
      preservedBy: undefined,
      ignoredFiles: undefined,
    },
    "inspect",
    ["missing"],
  ],
  [
    "a git read that failed",
    {
      checkout: "unknown",
      head: undefined,
      ahead: undefined,
      dirtyFiles: undefined,
      preservedBy: undefined,
      ignoredFiles: undefined,
    },
    "inspect",
    ["state-unknown"],
  ],
  [
    "a merge count that failed",
    { preservedBy: undefined, ahead: undefined },
    "inspect",
    ["state-unknown"],
  ],
  ["HEAD off its branch", { offBranch: true }, "inspect", ["off-branch"]],
  [
    "ignored files removal would delete",
    { ignoredFiles: { count: 2, sample: [".env", "data/"] } },
    "inspect",
    ["ignored-files"],
  ],
  [
    "a directory git neither tracks nor ignores",
    { unaccountedContent: { count: 1, sample: ["vendor/sub/"] } },
    "inspect",
    ["unaccounted-content"],
  ],
  [
    "local review threads",
    { reviewNotes: { threads: 2, reviewSets: 0, mainThreads: 0 } },
    "inspect",
    ["review-notes"],
  ],
  [
    "a local review set",
    { reviewNotes: { threads: 0, reviewSets: 1, mainThreads: 0 } },
    "inspect",
    ["review-notes"],
  ],
  [
    "a main-checkout review thread on its branch",
    { reviewNotes: { threads: 0, reviewSets: 0, mainThreads: 1 } },
    "inspect",
    ["review-notes"],
  ],
  [
    "closed-but-unmerged feature work",
    {
      preservedBy: "remote-branch",
      pullRequest: { state: "closed", number: 5 },
      upstream: { name: "origin/x", ahead: 0, behind: 0 },
    },
    "inspect",
    ["closed-unmerged"],
  ],
  [
    "pushed work with no pull request",
    {
      preservedBy: "remote-branch",
      pullRequest: undefined,
      upstream: { ahead: 0, behind: 0 },
    },
    "inspect",
    ["unmerged-pushed"],
  ],
  [
    "a review checkout whose pull request state is unknown",
    {
      purpose: "review",
      preservedBy: "remote-branch",
      pullRequest: { state: "unknown", number: 5 },
    },
    "inspect",
    ["unmerged-pushed"],
  ],
  [
    // Blocked wins, and every reason is still listed.
    "dirt beside ignored files and recent activity",
    {
      dirtyFiles: 1,
      ignoredFiles: { count: 1, sample: [".env"] },
      lastActivityAt: NOW - 60_000,
    },
    "blocked",
    ["dirty", "ignored-files", "recent-activity"],
  ],
];

for (const [name, patch, state, codes] of TABLE) {
  test(`classification: ${name} → ${state}`, () => {
    const answer = classified(patch);
    assert.equal(answer.state, state);
    assert.deepEqual(answer.codes, codes);
    for (const text of answer.texts) assert.ok(text.length > 0);
  });
}

test("the table covers every reason the wire has, unavailable aside", () => {
  const covered = new Set(TABLE.flatMap(([, , , codes]) => codes));
  const all = Object.keys(
    WORKTREE_CLEANUP_REASON_STATE,
  ) as WorktreeCleanupReasonCode[];
  // `unavailable` is the preflight's answer for an id it cannot resolve,
  // asserted below rather than classified from facts.
  assert.deepEqual(
    all.filter((code) => code !== "unavailable" && !covered.has(code)),
    [],
  );
});

test("preserved work is Ready whatever proved it", () => {
  for (const preservedBy of [
    "base",
    "remote-base",
    "merged-pull-request",
  ] as const)
    assert.equal(
      classified({ preservedBy, pullRequest: undefined }).state,
      "ready",
    );
  // Merged into the base, closed on the provider: the work landed.
  assert.equal(
    classified({ pullRequest: { state: "closed", number: 3 } }).state,
    "ready",
  );
  // On the remote branch only, but its pull request MERGED: removal re-proves
  // it against freshly advertised heads before deleting anything.
  assert.equal(
    classified({
      preservedBy: "remote-branch",
      pullRequest: { state: "merged", number: 3 },
    }).state,
    "ready",
  );
});

test("a review checkout of a finished pull request is Ready; a feature tree is not", () => {
  const finished = (
    purpose: WorktreeCleanupFacts["purpose"],
    reviewOnly: boolean | undefined = true,
  ) =>
    classified({
      purpose,
      preservedBy: "remote-branch",
      pullRequest: { state: "closed", number: 4 },
      reviewOnly,
    });
  assert.equal(finished("review").state, "ready");
  // The same facts on a feature tree are closed-but-unmerged work of ours.
  assert.deepEqual(finished("feature").codes, ["closed-unmerged"]);
  // An inferred purpose is never "review".
  assert.deepEqual(finished("unknown").codes, [
    "closed-unmerged",
    "unknown-provenance",
  ]);
});

test("a closed review checkout is Ready only when nothing in it was made there", () => {
  const closedReview = (reviewOnly: boolean | undefined) =>
    classified({
      purpose: "review",
      preservedBy: "remote-branch",
      pullRequest: { state: "closed", number: 4 },
      upstream: { name: "origin/pr-4", ahead: 0, behind: 0 },
      reviewOnly,
    });
  assert.equal(closedReview(true).state, "ready");
  // Later used for feature work: its tip is past the reviewed head.
  assert.deepEqual(closedReview(false).codes, ["closed-unmerged"]);
  // No recorded head (every checkout made before this field): unproven.
  assert.deepEqual(closedReview(undefined).codes, ["closed-unmerged"]);
  // A MERGED pull request's checkout needs no such proof: its head is in the
  // base, and the remote branch keeps the rest.
  assert.equal(
    classified({
      purpose: "review",
      preservedBy: "remote-branch",
      pullRequest: { state: "merged", number: 4 },
    }).state,
    "ready",
  );
});

/* ------------------------------- fixtures -------------------------------- */

function status(patch: Partial<WorktreeGitStatus> = {}): WorktreeGitStatus {
  return {
    worktreeId: "x",
    branch: "b",
    head: "abc",
    dirty: false,
    filesChanged: 0,
    untracked: 0,
    additions: 0,
    deletions: 0,
    ahead: 1,
    behind: 0,
    merged: true,
    updatedAt: 0,
    ...patch,
  };
}

function row(
  id: string,
  options: {
    updatedAt?: number;
    mergeStateJson?: string | null;
    purpose?: WorktreePurpose;
  } = {},
) {
  insertWorktree({
    id,
    projectId: "proj",
    mainRepoRoot: join(tmp, "main"),
    path: join(tmp, id),
    branch: id,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: options.mergeStateJson ?? null,
    branchCleanupOid: null,
    ...(options.purpose ? { purpose: options.purpose } : {}),
    createdAt: options.updatedAt ?? 1_000,
    updatedAt: options.updatedAt ?? 1_000,
    removedAt: null,
  });
}

function session(id: string, updatedAt = 2_000) {
  sessionStore.upsert({ id, harness: "pi", agentType: "developer", updatedAt });
}

/** A settled holder: somebody worked there and is done. */
function heldBySettled(worktreeId: string, sessionId = `${worktreeId}-s`) {
  session(sessionId, 1_000);
  sessionStore.setSettled(sessionId, true);
  linkSessionToWorktree(sessionId, worktreeId);
}

/** A content scan that found nothing to lose, with `patch` on top. */
function scan(
  patch: Partial<Awaited<ReturnType<Operations["content"]>>> = {},
): Awaited<ReturnType<Operations["content"]>> {
  const none = { count: 0, sample: [] };
  return {
    changes: 0,
    ignored: none,
    submoduleIgnored: none,
    unaccounted: none,
    hasSubmoduleCheckout: false,
    ...patch,
  };
}

function fakeOperations(patch: Partial<Operations> = {}): Operations {
  return {
    exists: async () => true,
    status: async () => status(),
    tip: async () => ({ head: TIP, onBranch: true }),
    preservation: async (_row, read) => (read.merged ? "base" : undefined),
    content: async () => scan(),
    atOrBehind: async () => true,
    inventory: () => [],
    now: () => NOW,
    ...patch,
  };
}

async function states(
  ids: readonly string[],
  operations: Operations,
): Promise<
  Record<string, [WorktreeCleanupState, WorktreeCleanupReasonCode[]]>
> {
  const items = await computeWorktreeCleanup(operations);
  return Object.fromEntries(
    items
      .filter((item) => ids.includes(item.worktree.id))
      .map((item) => [
        item.worktree.id,
        [item.state, item.reasons.map((reason) => reason.code)],
      ]),
  );
}

/* ------------------------------- live gates ------------------------------- */

test("the live gates come from the server's records, holders and coordinators apart", async () => {
  // Coordinator → peer. The peer is done; the coordinator still runs.
  session("coord", 5_000);
  session("peer", 3_000);
  sessionStore.linkSpawned("coord", "peer");
  sessionStore.setSettled("peer", true);
  row("handed");
  linkSessionToWorktree("peer", "handed");

  // Its creator is live.
  session("maker", 4_000);
  row("made");
  recordWorktreeCreator("maker", "made");

  row("merging", {
    mergeStateJson: JSON.stringify({ strategy: "merge", phase: "conflicts" }),
  });
  heldBySettled("merging");
  row("merged-before", {
    mergeStateJson: JSON.stringify({ strategy: "merge", phase: "done" }),
  });
  heldBySettled("merged-before");

  row("in-review");
  heldBySettled("in-review", "in-review-holder");
  createPullRequestCard(
    {
      sessionId: "in-review-holder",
      status: "open",
      title: "t",
      headBranch: "in-review",
      baseBranch: "main",
      number: 4,
      worktreeId: "in-review",
    },
    {
      repoRoot: tmp,
      sessionKind: "developer",
      sessionId: "in-review-holder",
      headBranch: "in-review",
      baseBranch: "main",
      draft: false,
    },
  );

  row("creating");
  heldBySettled("creating", "creating-holder");
  createPullRequestCard(
    {
      sessionId: "creating-holder",
      status: "creating",
      title: "t",
      headBranch: "creating",
      baseBranch: "main",
      worktreeId: "creating",
    },
    {
      repoRoot: tmp,
      sessionKind: "developer",
      sessionId: "creating-holder",
      headBranch: "creating",
      baseBranch: "main",
      draft: false,
    },
  );

  // Only the INVENTORY knows this one's pull request is open: no card.
  row("inventory-open");
  heldBySettled("inventory-open");

  const inventory = [
    {
      projectId: "proj",
      provider: "github",
      repositoryKey: "acme/repo",
      number: 12,
      state: "open",
      worktreeId: "inventory-open",
    } as PullRequestInventoryItem,
  ];
  const operations = fakeOperations({ inventory: () => inventory });
  const answer = await states(
    [
      "handed",
      "made",
      "merging",
      "merged-before",
      "in-review",
      "creating",
      "inventory-open",
    ],
    operations,
  );
  assert.deepEqual(answer, {
    handed: ["blocked", ["live-coordinator"]],
    made: ["blocked", ["live-session"]],
    merging: ["blocked", ["merge-in-flight"]],
    "merged-before": ["ready", []],
    "in-review": ["blocked", ["pull-request-open"]],
    creating: ["blocked", ["pending-card"]],
    "inventory-open": ["blocked", ["pull-request-open"]],
  });
  // The coordinator settles: the handed worktree is no longer blocked.
  sessionStore.setSettled("coord", true);
  const after = await states(["handed"], fakeOperations());
  assert.deepEqual(after.handed, ["ready", []]);
});

test("a blocked row is not read from git at all", async () => {
  session("live-only", 1_000);
  row("live-only-tree");
  linkSessionToWorktree("live-only", "live-only-tree");
  const read: string[] = [];
  const items = await computeWorktreeCleanup(
    fakeOperations({
      status: async (worktree) => {
        read.push(worktree.id);
        return status();
      },
    }),
  );
  const item = items.find((entry) => entry.worktree.id === "live-only-tree");
  assert.equal(item?.state, "blocked");
  assert.equal(item?.facts.checkout, undefined);
  assert.equal(read.includes("live-only-tree"), false);
});

test("git facts reach the classification: dirt, missing, unknown, ignored and unaccounted files", async () => {
  for (const id of [
    "g-dirty",
    "g-missing",
    "g-unknown",
    "g-ignored",
    "g-unaccounted",
    "g-off",
  ]) {
    row(id);
    heldBySettled(id);
  }
  const operations = fakeOperations({
    exists: async (worktree) => worktree.id !== "g-missing",
    status: async (worktree) => {
      if (worktree.id === "g-unknown") throw new Error("git failed");
      return worktree.id === "g-dirty"
        ? status({ dirty: true, filesChanged: 2, untracked: 1 })
        : status();
    },
    tip: async (worktree) => ({
      head: TIP,
      onBranch: worktree.id !== "g-off",
    }),
    // Dirt, ignored files and unaccounted directories all come from the ONE
    // content scan removal reads too, never from the cached status.
    content: async (worktree) =>
      worktree.id === "g-dirty"
        ? scan({ changes: 3 })
        : worktree.id === "g-ignored"
          ? scan({ ignored: { count: 1, sample: [".env"] } })
          : worktree.id === "g-unaccounted"
            ? scan({ unaccounted: { count: 1, sample: ["vendor/sub/"] } })
            : scan(),
  });
  assert.deepEqual(
    await states(
      [
        "g-dirty",
        "g-missing",
        "g-unknown",
        "g-ignored",
        "g-unaccounted",
        "g-off",
      ],
      operations,
    ),
    {
      "g-dirty": ["blocked", ["dirty"]],
      "g-missing": ["inspect", ["missing"]],
      "g-unknown": ["inspect", ["state-unknown"]],
      "g-ignored": ["inspect", ["ignored-files"]],
      "g-unaccounted": ["inspect", ["unaccounted-content"]],
      "g-off": ["inspect", ["off-branch"]],
    },
  );
  // A status with no HEAD is a read that failed, never clean.
  row("g-headless");
  heldBySettled("g-headless");
  const headless = await states(
    ["g-headless"],
    fakeOperations({ status: async () => status({ head: null }) }),
  );
  assert.deepEqual(headless["g-headless"], ["inspect", ["state-unknown"]]);
});

test("an inferred purpose is feature or unknown, never review", async () => {
  row("never-held");
  row("agent-made");
  session("agent", 1_000);
  sessionStore.setSettled("agent", true);
  recordWorktreeCreator("agent", "agent-made");
  row("dialog-made", { purpose: { kind: "user", source: "dialog" } });
  const items = await computeWorktreeCleanup(fakeOperations());
  const facts = (id: string) =>
    items.find((item) => item.worktree.id === id)?.facts;
  assert.deepEqual(
    [facts("never-held")?.purpose, facts("never-held")?.purposeRecorded],
    ["unknown", false],
  );
  assert.deepEqual(
    [facts("agent-made")?.purpose, facts("agent-made")?.purposeRecorded],
    ["feature", false],
  );
  assert.deepEqual(
    [facts("dialog-made")?.purpose, facts("dialog-made")?.purposeRecorded],
    ["user", true],
  );
  assert.deepEqual(
    items
      .find((item) => item.worktree.id === "dialog-made")
      ?.reasons.map((reason) => reason.code),
    ["never-used"],
  );
});

test("a recorded review identity joins the inventory even without a worktree link", async () => {
  const reviewPurpose = (reviewedHead?: string): WorktreePurpose => ({
    kind: "review",
    source: "pull-request-checkout",
    pullRequest: {
      provider: "github",
      repositoryKey: "acme/repo",
      number: 31,
    },
    ...(reviewedHead ? { reviewedHead } : {}),
  });
  const REVIEWED = "c".repeat(40);
  row("review-tree", { purpose: reviewPurpose(REVIEWED) });
  heldBySettled("review-tree");
  // The same closed review, later used for feature work: its tip is past the
  // head it was checked out at.
  row("review-reused", { purpose: reviewPurpose(REVIEWED) });
  heldBySettled("review-reused");
  // Created before the head was recorded: unproven.
  row("review-unrecorded", { purpose: reviewPurpose() });
  heldBySettled("review-unrecorded");
  const inventory = [
    {
      projectId: "proj",
      provider: "github",
      repositoryKey: "acme/repo",
      number: 31,
      state: "closed",
    } as PullRequestInventoryItem,
  ];
  const items = await computeWorktreeCleanup(
    fakeOperations({
      inventory: () => inventory,
      status: async () =>
        status({ merged: false, upstream: { ahead: 0, behind: 0 } }),
      preservation: async () => "remote-branch",
      atOrBehind: async (worktree, _tip, reviewedHead) => {
        assert.equal(reviewedHead, REVIEWED);
        return worktree.id === "review-tree";
      },
    }),
  );
  const item = items.find((entry) => entry.worktree.id === "review-tree");
  assert.deepEqual(item?.facts.pullRequest, {
    state: "closed",
    number: 31,
    provider: "github",
    repositoryKey: "acme/repo",
  });
  assert.equal(item?.state, "ready");
  assert.equal(item?.facts.reviewOnly, true);
  for (const id of ["review-reused", "review-unrecorded"]) {
    const other = items.find((entry) => entry.worktree.id === id);
    assert.equal(other?.state, "inspect", id);
    assert.deepEqual(
      other?.reasons.map((reason) => reason.code),
      ["closed-unmerged"],
      id,
    );
  }
  assert.equal(
    items.find((entry) => entry.worktree.id === "review-reused")?.facts
      .reviewOnly,
    false,
  );
  assert.equal(
    "reviewOnly" in
      (items.find((entry) => entry.worktree.id === "review-unrecorded")
        ?.facts ?? {}),
    false,
  );
});

test("the preflight answers unavailable for ids it cannot resolve, in request order", async () => {
  row("pf-ready");
  heldBySettled("pf-ready");
  const answer = await preflightWorktreeCleanup(
    ["pf-ready", "nope", "main:proj", "pf-ready"],
    fakeOperations(),
  );
  assert.deepEqual(
    answer.items.map((item) => [
      "worktree" in item ? item.worktree.id : item.worktreeId,
      item.state,
      item.reasons.map((reason) => reason.code),
    ]),
    [
      ["pf-ready", "ready", []],
      ["nope", "blocked", ["unavailable"]],
      ["main:proj", "blocked", ["unavailable"]],
    ],
  );
  // A preflight reads git past the status cache; the list may not need to.
  const fresh: boolean[] = [];
  const recording = fakeOperations({
    status: async (_row, isFresh) => {
      fresh.push(isFresh);
      return status();
    },
  });
  await preflightWorktreeCleanup(["pf-ready"], recording);
  assert.deepEqual(fresh, [true]);
  fresh.length = 0;
  await computeWorktreeCleanup(recording);
  assert.equal(fresh.length > 0 && fresh.every((value) => !value), true);
  const ready = answer.items[0];
  assert.equal("facts" in ready! ? ready.facts.head : undefined, TIP);
  assert.equal(answer.checkedAt, NOW);
});

/* -------------------------------- purpose -------------------------------- */

test("the purpose round-trips through the row and the record; absent and unreadable are unknown", () => {
  const purpose: WorktreePurpose = {
    kind: "review",
    source: "pull-request-checkout",
    pullRequest: { provider: "forgejo", repositoryKey: "acme/repo", number: 8 },
  };
  row("purposeful", { purpose });
  assert.deepEqual(getWorktree("purposeful")?.purpose, purpose);
  assert.deepEqual(
    worktreeRecordOf(getWorktree("purposeful")!).purpose,
    purpose,
  );

  row("purposeless");
  assert.equal(getWorktree("purposeless")?.purpose, null);
  assert.equal(
    "purpose" in worktreeRecordOf(getWorktree("purposeless")!),
    false,
  );

  // A value this build cannot read is unknown, never guessed.
  for (const json of ['{"kind":"spy","source":"agent"}', "not json", "[]"]) {
    getDb()
      .prepare("UPDATE worktrees SET purpose_json = ? WHERE id = ?")
      .run(json, "purposeless");
    assert.equal(getWorktree("purposeless")?.purpose, null);
  }
  // An identity that is not one is dropped; the purpose itself is kept.
  getDb()
    .prepare("UPDATE worktrees SET purpose_json = ? WHERE id = ?")
    .run(
      JSON.stringify({
        kind: "feature",
        source: "agent",
        pullRequest: { provider: "gitlab", repositoryKey: "a/b", number: 1 },
      }),
      "purposeless",
    );
  assert.deepEqual(getWorktree("purposeless")?.purpose, {
    kind: "feature",
    source: "agent",
  });
});

test("only a review checkout records the head it was moved to", () => {
  const placed = "c".repeat(40);
  const head = "d".repeat(40);
  row("reviewed", {
    purpose: {
      kind: "review",
      source: "pull-request-checkout",
      reviewedHead: placed,
    },
  });
  recordWorktreeReviewedHead("reviewed", { from: placed, to: head });
  assert.deepEqual(getWorktree("reviewed")?.purpose, {
    kind: "review",
    source: "pull-request-checkout",
    reviewedHead: head,
  });
  // A move from anything but the recorded head may carry the checkout's own
  // work, so nothing is recorded (C1-R5).
  recordWorktreeReviewedHead("reviewed", { from: placed, to: "e".repeat(40) });
  assert.equal(getWorktree("reviewed")?.purpose?.reviewedHead, head);
  // A review checkout with no recorded head never gains one.
  row("headless-review", {
    purpose: { kind: "review", source: "pull-request-checkout" },
  });
  recordWorktreeReviewedHead("headless-review", { from: placed, to: head });
  assert.equal(
    getWorktree("headless-review")?.purpose?.reviewedHead,
    undefined,
  );
  // A feature tree, an unknown one and a removed one stay exactly as they are.
  row("featured", { purpose: { kind: "feature", source: "agent" } });
  recordWorktreeReviewedHead("featured", { from: placed, to: head });
  assert.deepEqual(getWorktree("featured")?.purpose, {
    kind: "feature",
    source: "agent",
  });
  row("unrecorded");
  recordWorktreeReviewedHead("unrecorded", { from: placed, to: head });
  assert.equal(getWorktree("unrecorded")?.purpose, null);
  // A head on any other purpose, or one that is not an oid, is not read back.
  for (const json of [
    JSON.stringify({ kind: "feature", source: "agent", reviewedHead: head }),
    JSON.stringify({
      kind: "review",
      source: "pull-request-checkout",
      reviewedHead: "HEAD",
    }),
  ]) {
    getDb()
      .prepare("UPDATE worktrees SET purpose_json = ? WHERE id = ?")
      .run(json, "unrecorded");
    assert.equal(
      "reviewedHead" in (getWorktree("unrecorded")?.purpose ?? {}),
      false,
    );
  }
});

/* ------------------------------ open runs ------------------------------- */

test("an open Workflow Run blocks", async () => {
  session("run-role", 1_000);
  sessionStore.setSettled("run-role", true);
  row("run-owned");
  linkSessionToWorktree("run-role", "run-owned");
  const run = workflowStore.createRun({
    taskId: 9_001,
    recipeId: "code-delivery",
    recipeVersion: 1,
    maxIterations: 1,
    maxReviewPasses: 1,
    actor: { kind: "user" },
  });
  workflowStore.attachRunWorktree(
    run.id,
    { worktreeId: "run-owned", branch: "run-owned" },
    { kind: "user" },
  );
  assert.deepEqual(
    (await states(["run-owned"], fakeOperations()))["run-owned"],
    ["blocked", ["open-run"]],
  );
});

/* ------------------------ through the real git reads ---------------------- */

test("a checkout git cannot read is unknown, through the real status read", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const main = join(tmp, "real-main");
  mkdirSync(main, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { cwd: main },
    );
  git("init", "-b", "main");
  writeFileSync(join(main, "readme.md"), "x\n");
  git("add", "-A");
  git("commit", "-m", "init");
  git("branch", "broken");
  // The row names a real branch of a real repository, but its folder is a
  // plain directory: `git status` there cannot answer.
  const path = join(tmp, "broken-checkout");
  mkdirSync(path, { recursive: true });
  insertWorktree({
    id: "broken",
    projectId: "proj",
    mainRepoRoot: main,
    path,
    branch: "broken",
    baseBranch: "main",
    baseCommit: git("rev-parse", "main").toString().trim(),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 100,
    updatedAt: 100,
    removedAt: null,
  });
  heldBySettled("broken");
  const item = (await computeWorktreeCleanup()).find(
    (entry) => entry.worktree.id === "broken",
  );
  assert.equal(item?.state, "inspect");
  assert.deepEqual(
    item?.reasons.map((reason) => reason.code),
    ["state-unknown"],
  );
});

test("a branch whose ahead count fails is never Ready, through the real status read", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const main = join(tmp, "partial-main");
  mkdirSync(main, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  git(main, "init", "-b", "main");
  writeFileSync(join(main, "base.txt"), "base\n");
  git(main, "add", "-A");
  git(main, "commit", "-m", "base");
  const path = join(tmp, "partial-checkout");
  git(main, "worktree", "add", "-b", "partial", path);
  writeFileSync(join(path, "one.txt"), "1\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "one");
  const middle = git(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "two.txt"), "2\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "two");
  // The middle commit's object goes missing: `git status` still reads the tip,
  // while counting main...tip fails on the broken history.
  rmSync(join(main, ".git", "objects", middle.slice(0, 2), middle.slice(2)));
  insertWorktree({
    id: "partial",
    projectId: "proj",
    mainRepoRoot: main,
    path,
    branch: "partial",
    baseBranch: "main",
    baseCommit: git(main, "rev-parse", "main"),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 100,
    updatedAt: 100,
    removedAt: null,
  });
  heldBySettled("partial");
  const item = (await computeWorktreeCleanup()).find(
    (entry) => entry.worktree.id === "partial",
  );
  assert.notEqual(item?.state, "ready");
  assert.equal(
    item?.reasons.some((reason) => reason.code === "state-unknown"),
    true,
  );
});
