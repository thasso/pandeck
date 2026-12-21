/**
 * The cleanup queue (`docs/worktree-ownership.md`, The cleanup queue): every
 * spawned worktree, keyed by its checkout id, classified Ready, Blocked or
 * Needs inspection from facts the user can read. It removes nothing: each row's
 * Remove is the worktree's own single removal (`retireWorktree`) and its
 * consent ladder. Bulk removal is deferred (C1b).
 *
 * The rules, in the order they are asked:
 * - LIVE work blocks: a live holder (its creator or a session running in it), a
 *   live coordinator above one, an open Workflow Run, a merge in flight, a
 *   pull-request card still choosing or creating, an open pull request. Live
 *   is the removal guard's own sense: neither settled, archived nor deleted.
 * - UNPRESERVED work blocks: uncommitted files, commits only this checkout
 *   holds, a branch diverged from its upstream.
 * - What only a person can judge needs inspection: an unknown origin, a
 *   person's checkout nobody used, recent activity, a missing folder or an
 *   unanswered git read, a HEAD off its branch, ignored files removal would
 *   delete, local review notes removal would delete, closed-but-unmerged
 *   feature work and pushed-but-unmerged work.
 *
 * Preservation is read from LOCAL refs only, so the list never touches the
 * network; the removal re-proves it (refreshed base, freshly advertised remote
 * heads, merged-card heads) exactly as any Remove does.
 */
import type {
  PullRequestInventoryItem,
  WorktreeCleanupFacts,
  WorktreeCleanupItem,
  WorktreeCleanupPreflightResponse,
  WorktreeCleanupPreservation,
  WorktreeCleanupReason,
  WorktreeCleanupState,
  WorktreeGitStatus,
  WorktreeRecord,
} from "@assistant/shared";
import { WORKTREE_CLEANUP_REASON_STATE } from "@assistant/shared";
import { sessionStore } from "../db/sessionStore.ts";
import { listOpenRuns } from "../db/workflowStore.ts";
import {
  countMainCommentsForBranchSubject,
  getWorktree,
  listComments,
  listReviewSets,
  listWorktrees,
  type WorktreeRow,
} from "../db/worktreeStore.ts";
import { errorText } from "../errors.ts";
import { checkoutFilesOn } from "../checkoutFileAccess.ts";
import { checkoutGitOn } from "../gitExec.ts";
import {
  pullRequestInventoryResponse,
  readPullRequestInventorySnapshot,
} from "../pullRequestInventorySnapshot.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import { worktreeBranchDelivered } from "./worktreeDelivery.ts";
import {
  scanCheckoutContent,
  type CheckoutContentScan,
} from "./worktreeIgnoredFiles.ts";
import { isMainWorktreeId, mainWorktreeId } from "./worktreeResolve.ts";
import {
  branchContainedInBase,
  computeWorktreeStatus,
} from "./worktreeStatus.ts";
import {
  listWorktreeRecords,
  mapLimit,
  worktreeRecordOf,
} from "./worktrees.ts";

/** How long one list answer serves every tab polling it; a removal drops it. */
const CACHE_MS = 30_000;

/** Git reads at once: each worktree is a few git processes. */
const GIT_CONCURRENCY = 4;

/** A checkout someone touched more recently than this is left to a person. */
export const CLEANUP_QUIET_MS = 24 * 3_600_000;

/** A card still in these states keeps its worktree in the pull-request flow. */
const PENDING_CARD = new Set(["choosing-task", "creating"]);

/* ------------------------------ live gates ------------------------------- */

interface LiveGates {
  liveSessions: string[];
  liveCoordinators: string[];
  openRun: boolean;
  mergeInFlight: boolean;
  /** A card still choosing a Task or creating its pull request. */
  pendingCard: boolean;
  /** The card's own pull request is open. */
  cardOpen: boolean;
  everHeld: boolean;
  lastActivityAt: number;
}

function openRunWorktreeIds(): Set<string> {
  return new Set(
    listOpenRuns().flatMap((run) => (run.worktreeId ? [run.worktreeId] : [])),
  );
}

function isLive(sessionId: string): { title: string } | undefined {
  const meta = sessionStore.get(sessionId);
  if (!meta || meta.archivedAt || sessionStore.isSettled(sessionId))
    return undefined;
  return { title: meta.title || sessionId };
}

/**
 * Who and what still works on a worktree, from the server's record: its
 * holders (creator and the sessions running in it), every coordinator above
 * them (`treeSessionIds`), its runs, merge and card.
 */
function liveGates(
  record: WorktreeRecord,
  row: WorktreeRow,
  runWorktreeIds: ReadonlySet<string>,
): LiveGates {
  const holders = new Set([
    ...(record.createdBySessionId ? [record.createdBySessionId] : []),
    ...record.sessionIds,
  ]);
  const liveSessions: string[] = [];
  const liveCoordinators: string[] = [];
  let lastActivityAt = row.updatedAt;
  for (const sessionId of record.treeSessionIds ?? []) {
    const meta = sessionStore.get(sessionId);
    if (meta) lastActivityAt = Math.max(lastActivityAt, meta.updatedAt);
    const live = isLive(sessionId);
    if (!live) continue;
    (holders.has(sessionId) ? liveSessions : liveCoordinators).push(live.title);
  }
  const card = record.pullRequest?.status;
  return {
    liveSessions,
    liveCoordinators,
    openRun: runWorktreeIds.has(record.id),
    mergeInFlight: row.mergeStateJson !== null && mergeActive(row),
    pendingCard: card !== undefined && PENDING_CARD.has(card),
    cardOpen: card === "open",
    everHeld: (record.treeSessionIds?.length ?? 0) > 0,
    lastActivityAt,
  };
}

/**
 * A persisted merge state that is not finished: anything but `idle` or `done`.
 * A `failed` merge counts — it can stop after a rebase already rewrote the
 * branch, which is a person's to look at.
 */
function mergeActive(row: WorktreeRow): boolean {
  try {
    const phase = (JSON.parse(row.mergeStateJson ?? "{}") as { phase?: string })
      .phase;
    return phase !== "idle" && phase !== "done";
  } catch {
    // An unreadable merge state is not evidence that nothing is running.
    return true;
  }
}

/* ------------------------------ git facts -------------------------------- */

/** The branch tip and whether HEAD stands on that branch. */
interface CheckoutTip {
  head: string;
  onBranch: boolean;
}

/** The side-effect-free reads a classification needs, injectable for tests. */
export interface WorktreeCleanupOperations {
  exists(row: WorktreeRow): Promise<boolean>;
  /**
   * The checkout's git status. `fresh` bypasses the status cache: a preflight
   * and the removal's re-check must see a file written a second ago.
   */
  status(row: WorktreeRow, fresh: boolean): Promise<WorktreeGitStatus>;
  tip(row: WorktreeRow): Promise<CheckoutTip>;
  preservation(
    row: WorktreeRow,
    status: WorktreeGitStatus,
    tip: string,
  ): Promise<WorktreeCleanupPreservation | undefined>;
  /**
   * The ONE content scan every removal guard also reads
   * (`worktreeIgnoredFiles.ts` {@link scanCheckoutContent}): uncommitted
   * files, ignored files and unaccounted directories, submodules included.
   */
  content(row: WorktreeRow): Promise<CheckoutContentScan>;
  /**
   * Whether `tip` is `reviewedHead` or an ancestor of it. Any failure — an
   * unknown commit included — is `false`: unproven, never review-only.
   */
  atOrBehind(
    row: WorktreeRow,
    tip: string,
    reviewedHead: string,
  ): Promise<boolean>;
  inventory(): readonly PullRequestInventoryItem[];
  now(): number;
}

const defaultOperations: WorktreeCleanupOperations = {
  // Read on the row's own side, not through presence: what a removal would
  // lose wants the folder as it is now.
  exists: (row) =>
    checkoutFilesOn(checkoutSideOf(row)).pathExists(row.path, row.path),
  status: (row, fresh) => computeWorktreeStatus(row, { force: fresh }),
  async tip(row) {
    const { git, gitOptionalExit } = checkoutGitOn(checkoutSideOf(row));
    const head = (
      await git(["rev-parse", "--verify", "HEAD^{commit}"], row.path)
    ).stdout.trim();
    const symbolic = await gitOptionalExit(
      ["symbolic-ref", "--quiet", "HEAD"],
      row.path,
    );
    return {
      head,
      onBranch:
        symbolic.code === 0 &&
        symbolic.stdout.trim() === `refs/heads/${row.branch}`,
    };
  },
  async preservation(row, status, tip) {
    if (status.merged) return "base";
    const side = checkoutSideOf(row);
    const remoteBase = status.baseUpstream?.name;
    if (
      remoteBase &&
      (await branchContainedInBase(
        side,
        row.mainRepoRoot,
        tip,
        `refs/remotes/${remoteBase}`,
      ))
    )
      return "remote-base";
    // Base containment again, then the merged cards' observed heads — the
    // receipt that outlives a squash merge and a deleted head branch.
    if (await worktreeBranchDelivered(row, tip)) return "merged-pull-request";
    if (status.upstream && status.upstream.ahead === 0) return "remote-branch";
    return undefined;
  },
  content: (row) => scanCheckoutContent(checkoutSideOf(row), row.path),
  async atOrBehind(row, tip, reviewedHead) {
    if (tip === reviewedHead) return true;
    const { gitOptionalExit } = checkoutGitOn(checkoutSideOf(row));
    const answer = await gitOptionalExit(
      ["merge-base", "--is-ancestor", tip, reviewedHead],
      row.path,
    ).catch(() => undefined);
    return answer?.code === 0;
  },
  inventory() {
    const snapshot = readPullRequestInventorySnapshot();
    return snapshot ? pullRequestInventoryResponse(snapshot).items : [];
  },
  now: Date.now,
};

/** Its pull request: the inventory's answer joined to the card's. */
function pullRequestFact(
  record: WorktreeRecord,
  gates: LiveGates,
  inventory: readonly PullRequestInventoryItem[],
): WorktreeCleanupFacts["pullRequest"] {
  const identity = record.purpose?.pullRequest;
  const items = inventory.filter(
    (item) =>
      item.worktreeId === record.id ||
      (identity !== undefined &&
        item.projectId === record.projectId &&
        item.provider === identity.provider &&
        item.repositoryKey === identity.repositoryKey &&
        item.number === identity.number),
  );
  const states = new Set<string>(items.map((item) => item.state));
  const card = record.pullRequest;
  if (card && card.status !== "failed") states.add(card.status);
  if (states.size === 0 && !identity) return undefined;
  // The most cautious answer wins: anything still moving, then closed, then
  // merged. A stale snapshot can only make a row MORE careful.
  const state = gates.pendingCard
    ? "pending"
    : states.has("open")
      ? "open"
      : states.has("closed")
        ? "closed"
        : states.has("merged")
          ? "merged"
          : undefined;
  const item = items[0];
  const number = item?.number ?? identity?.number ?? card?.number;
  const provider = item?.provider ?? identity?.provider;
  const repositoryKey = item?.repositoryKey ?? identity?.repositoryKey;
  if (!state && number === undefined) return undefined;
  return {
    // A recorded identity with no inventory answer and no card: unknown, which
    // is neither merged nor closed.
    state: state ?? "unknown",
    ...(number !== undefined ? { number } : {}),
    ...(provider ? { provider } : {}),
    ...(repositoryKey ? { repositoryKey } : {}),
  };
}

/** Recorded purpose, else what its creator, holders and cards show. */
function purposeFact(
  record: WorktreeRecord,
  gates: LiveGates,
): Pick<WorktreeCleanupFacts, "purpose" | "purposeRecorded"> {
  if (record.purpose)
    return { purpose: record.purpose.kind, purposeRecorded: true };
  // Never inferred as a review checkout: treating a feature tree as
  // review-only would let closed-but-unmerged work through. A session that
  // worked there, an agent that created it, or a card makes it a feature.
  if (record.createdBySessionId || record.pullRequest || gates.everHeld)
    return { purpose: "feature", purposeRecorded: false };
  return { purpose: "unknown", purposeRecorded: false };
}

/**
 * What removal deletes: its own threads and sets, and — because the cleanup
 * deletes the branch — the main checkout's threads owned by that branch
 * (`purgeMainCommentsForBranchSubject`).
 */
function reviewNotesOf(
  record: WorktreeRecord,
): WorktreeCleanupFacts["reviewNotes"] {
  return {
    threads: listComments(record.id).filter((comment) => !comment.parentId)
      .length,
    reviewSets: listReviewSets(record.id).length,
    mainThreads: countMainCommentsForBranchSubject(
      mainWorktreeId(record.projectId),
      record.id,
    ),
  };
}

/**
 * Every fact a classification is decided from. Git is read only when nothing
 * live blocks the worktree: a blocked row needs no more evidence, and a live
 * checkout's git state is changing anyway.
 */
async function gatherFacts(
  record: WorktreeRecord,
  row: WorktreeRow,
  runWorktreeIds: ReadonlySet<string>,
  inventory: readonly PullRequestInventoryItem[],
  operations: WorktreeCleanupOperations,
  fresh: boolean,
): Promise<WorktreeCleanupFacts> {
  const gates = liveGates(record, row, runWorktreeIds);
  const pullRequest = pullRequestFact(record, gates, inventory);
  const facts: WorktreeCleanupFacts = {
    ...purposeFact(record, gates),
    liveSessions: gates.liveSessions,
    liveCoordinators: gates.liveCoordinators,
    openRun: gates.openRun,
    mergeInFlight: gates.mergeInFlight,
    ...(pullRequest ? { pullRequest } : {}),
    reviewNotes: reviewNotesOf(record),
    lastActivityAt: gates.lastActivityAt,
    everHeld: gates.everHeld,
  };
  const liveBlocked =
    gates.liveSessions.length > 0 ||
    gates.liveCoordinators.length > 0 ||
    gates.openRun ||
    gates.mergeInFlight ||
    pullRequest?.state === "pending" ||
    pullRequest?.state === "open";
  if (liveBlocked) return facts;
  // Inside the catch: a Worker failure asking whether the folder is there makes
  // the row unknown, never missing.
  try {
    if (!(await operations.exists(row)))
      return { ...facts, checkout: "missing" };
    const status = await operations.status(row, fresh);
    // No HEAD means git never read this checkout — the status seam absorbs a
    // failed `git status` into zeros — so nothing below may call it clean.
    if (status.head === null) return { ...facts, checkout: "unknown" };
    const tip = await operations.tip(row);
    const preservedBy = await operations.preservation(row, status, tip.head);
    const content = await operations.content(row);
    // Only a recorded review purpose with a recorded head can prove it.
    const reviewedHead = record.purpose?.reviewedHead;
    const reviewOnly =
      record.purpose?.kind === "review" && reviewedHead
        ? await operations.atOrBehind(row, tip.head, reviewedHead)
        : undefined;
    return {
      ...facts,
      checkout: "present",
      head: tip.head,
      ...(tip.onBranch ? {} : { offBranch: true }),
      // From the shared scan, not the cached status: the same question, with
      // the same flags, that removal asks under the lock.
      dirtyFiles: content.changes,
      // Zero ahead WITHOUT the status read's merged proof is a count that
      // failed; it is left out rather than stated as nothing.
      ...(status.baseUnresolved || (status.ahead === 0 && !status.merged)
        ? {}
        : { ahead: status.ahead }),
      ...(status.upstream
        ? {
            upstream: {
              ...(status.upstream.name ? { name: status.upstream.name } : {}),
              ahead: status.upstream.ahead,
              behind: status.upstream.behind,
            },
          }
        : {}),
      ...(preservedBy ? { preservedBy } : {}),
      ...(reviewOnly !== undefined ? { reviewOnly } : {}),
      ignoredFiles: content.ignored,
      ...(content.unaccounted.count > 0
        ? { unaccountedContent: content.unaccounted }
        : {}),
    };
  } catch (err) {
    console.warn(
      `[worktrees] cleanup facts for ${row.id} failed:`,
      errorText(err),
    );
    return { ...facts, checkout: "unknown" };
  }
}

/* ---------------------------- classification ----------------------------- */

const plural = (count: number, word: string): string =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Ready, Blocked or Needs inspection, with EVERY reason that applies. Pure: the
 * table tests drive it fact by fact.
 */
export function classifyWorktreeCleanup(
  facts: WorktreeCleanupFacts,
  now: number,
): { state: WorktreeCleanupState; reasons: WorktreeCleanupReason[] } {
  const reasons: WorktreeCleanupReason[] = [];
  const add = (code: WorktreeCleanupReason["code"], text: string) =>
    reasons.push({ code, text });

  if (facts.liveSessions.length > 0)
    add(
      "live-session",
      `A live session holds it: ${facts.liveSessions.join(", ")}.`,
    );
  if (facts.liveCoordinators.length > 0)
    add(
      "live-coordinator",
      `A live coordinator may still act on it: ${facts.liveCoordinators.join(", ")}.`,
    );
  if (facts.openRun) add("open-run", "An open Workflow Run works there.");
  if (facts.mergeInFlight)
    add("merge-in-flight", "A merge is in flight there.");
  const pr = facts.pullRequest;
  const prLabel =
    pr?.number !== undefined ? `#${pr.number}` : "Its pull request";
  if (pr?.state === "pending")
    add("pending-card", "Its pull-request card is still being created.");
  if (pr?.state === "open")
    add("pull-request-open", `${prLabel} is still open.`);

  if (facts.checkout === "missing")
    add("missing", "The checkout folder is gone; inspect the branch first.");
  else if (facts.checkout === "unknown" || (facts.checkout && !facts.head))
    add("state-unknown", "Git could not answer for this checkout.");
  else if (facts.checkout === "present") {
    if ((facts.dirtyFiles ?? 0) > 0)
      add(
        "dirty",
        `${plural(facts.dirtyFiles ?? 0, "uncommitted file")} would be lost.`,
      );
    if (facts.offBranch)
      add(
        "off-branch",
        "HEAD is not on its branch, so commits there may exist nowhere else.",
      );
    const upstream = facts.upstream;
    if (!facts.preservedBy) {
      if (upstream && upstream.ahead > 0 && upstream.behind > 0)
        add(
          "diverged",
          `It has diverged from ${upstream.name ?? "its upstream"} (${upstream.ahead} ahead, ${upstream.behind} behind).`,
        );
      else if (facts.ahead === undefined)
        add("state-unknown", "Whether its commits are merged is unknown.");
      else
        add(
          "unpushed",
          `${plural(upstream?.ahead || facts.ahead, "commit")} exist only in this checkout.`,
        );
    } else if (facts.preservedBy === "remote-branch") {
      // Pushed, never merged. A review checkout of a finished pull request is
      // the author's work, preserved on their branch; feature work is ours.
      // A CLOSED one counts only when nothing in it was made here: a review
      // tree later used for feature work keeps its creation purpose, and its
      // closed-unmerged work is a person's to look at.
      const reviewDone =
        facts.purpose === "review" &&
        (pr?.state === "merged" ||
          (pr?.state === "closed" && facts.reviewOnly === true));
      if (pr?.state === "closed" && !reviewDone)
        add(
          "closed-unmerged",
          `${prLabel} was closed without merging; its work is only on ${upstream?.name ?? "the remote branch"}.`,
        );
      else if (pr?.state !== "merged" && !reviewDone)
        add(
          "unmerged-pushed",
          `${plural(facts.ahead ?? 0, "commit")} not in the base, preserved only on ${upstream?.name ?? "the remote branch"}.`,
        );
    }
    if (facts.unaccountedContent && facts.unaccountedContent.count > 0)
      add(
        "unaccounted-content",
        `Removal deletes what git status does not show (${facts.unaccountedContent.count === 1 ? "1 path" : `${facts.unaccountedContent.count} paths`}): ${facts.unaccountedContent.sample.join(", ")}${facts.unaccountedContent.count > facts.unaccountedContent.sample.length ? ", …" : ""}.`,
      );
    if (facts.ignoredFiles && facts.ignoredFiles.count > 0)
      add(
        "ignored-files",
        `Removal deletes ${plural(facts.ignoredFiles.count, "ignored path")}: ${facts.ignoredFiles.sample.join(", ")}${facts.ignoredFiles.count > facts.ignoredFiles.sample.length ? ", …" : ""}.`,
      );
  }

  const { threads, reviewSets, mainThreads } = facts.reviewNotes;
  if (threads + reviewSets + mainThreads > 0)
    add(
      "review-notes",
      `Removal deletes ${[
        threads ? plural(threads, "review thread") : "",
        reviewSets ? plural(reviewSets, "review set") : "",
        mainThreads
          ? `${plural(mainThreads, "main-checkout review thread")} on its branch`
          : "",
      ]
        .filter(Boolean)
        .join(" and ")}.`,
    );
  if (facts.purpose === "unknown")
    add("unknown-provenance", "Nobody is known to have created or used it.");
  else if (facts.purpose === "user" && !facts.everHeld)
    add("never-used", "You created it and no session has used it yet.");
  if (now - facts.lastActivityAt < CLEANUP_QUIET_MS)
    add("recent-activity", "Something happened here within the last day.");

  const state: WorktreeCleanupState = reasons.some(
    (reason) => WORKTREE_CLEANUP_REASON_STATE[reason.code] === "blocked",
  )
    ? "blocked"
    : reasons.length > 0
      ? "inspect"
      : "ready";
  return { state, reasons };
}

/**
 * Classify one worktree now. The list may serve a cached git status; a
 * preflight and a removal's re-check read it `fresh`.
 */
async function cleanupItem(
  record: WorktreeRecord,
  row: WorktreeRow,
  runWorktreeIds: ReadonlySet<string>,
  inventory: readonly PullRequestInventoryItem[],
  operations: WorktreeCleanupOperations,
  fresh: boolean,
): Promise<WorktreeCleanupItem> {
  const facts = await gatherFacts(
    record,
    row,
    runWorktreeIds,
    inventory,
    operations,
    fresh,
  );
  const { state, reasons } = classifyWorktreeCleanup(facts, operations.now());
  return { worktree: record, state, reasons, facts };
}

/* --------------------------------- list ---------------------------------- */

const STATE_ORDER: Record<WorktreeCleanupState, number> = {
  ready: 0,
  inspect: 1,
  blocked: 2,
};

/** The whole queue, Ready first and most idle first, computed now. */
export async function computeWorktreeCleanup(
  operations: WorktreeCleanupOperations = defaultOperations,
): Promise<WorktreeCleanupItem[]> {
  const rows = new Map(listWorktrees().map((row) => [row.id, row]));
  const records = (await listWorktreeRecords()).filter(
    (record) => !record.isMain && rows.has(record.id),
  );
  const runs = openRunWorktreeIds();
  const inventory = operations.inventory();
  const items = await mapLimit(records, GIT_CONCURRENCY, (record) =>
    cleanupItem(
      record,
      rows.get(record.id)!,
      runs,
      inventory,
      operations,
      false,
    ),
  );
  return items.sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      a.facts.lastActivityAt - b.facts.lastActivityAt ||
      a.worktree.id.localeCompare(b.worktree.id),
  );
}

let cached: { at: number; value: WorktreeCleanupItem[] } | undefined;
let inflight: Promise<WorktreeCleanupItem[]> | undefined;
let generation = 0;

/** Drop the cached queue: something was removed, or changed under it. */
export function invalidateWorktreeCleanup(): void {
  generation += 1;
  cached = undefined;
  // A computation that started before the change must not answer the reload
  // that follows it; the generation guard already keeps it out of the cache.
  inflight = undefined;
}

/**
 * The queue: ONE computation shared by every tab polling it (single-flight),
 * served for {@link CACHE_MS}.
 */
export function worktreeCleanupQueue(): Promise<WorktreeCleanupItem[]> {
  if (cached && Date.now() - cached.at < CACHE_MS)
    return Promise.resolve(cached.value);
  if (inflight) return inflight;
  const started = generation;
  const run = computeWorktreeCleanup()
    .then((value) => {
      if (generation === started) cached = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      if (inflight === run) inflight = undefined;
    });
  inflight = run;
  return run;
}

/* ------------------------------- preflight -------------------------------- */

type PreflightEntry = WorktreeCleanupPreflightResponse["items"][number];

function unavailable(worktreeId: string): PreflightEntry {
  return {
    worktreeId,
    state: "blocked",
    reasons: [
      {
        code: "unavailable",
        text: "That worktree is no longer available.",
      },
    ],
  };
}

/** Classify ONE worktree now, uncached; `unavailable` for anything else. */
async function classifyNow(
  worktreeId: string,
  operations: WorktreeCleanupOperations,
): Promise<PreflightEntry> {
  if (isMainWorktreeId(worktreeId)) return unavailable(worktreeId);
  const row = getWorktree(worktreeId);
  if (!row || row.status !== "active") return unavailable(worktreeId);
  return cleanupItem(
    worktreeRecordOf(row),
    row,
    openRunWorktreeIds(),
    operations.inventory(),
    operations,
    true,
  );
}

/**
 * The selected worktrees classified NOW, with the facts behind each — the
 * expected tip included — in request order. Nothing is cached or removed.
 */
export async function preflightWorktreeCleanup(
  worktreeIds: readonly string[],
  operations: WorktreeCleanupOperations = defaultOperations,
): Promise<WorktreeCleanupPreflightResponse> {
  const items = await mapLimit(
    [...new Set(worktreeIds)],
    GIT_CONCURRENCY,
    (id) => classifyNow(id, operations),
  );
  return { items, checkedAt: operations.now() };
}
