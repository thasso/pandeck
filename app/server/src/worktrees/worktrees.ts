/**
 * Worktree lifecycle: resolve a project's main checkout, spawn worktrees from
 * it (`git worktree add`), list them with resolved edges, and remove them with
 * unmerged/dirty guards. Live git state (dirty, ahead/behind, merged) is
 * computed by `worktreeStatus.ts`; this module owns the durable rows and the
 * git mutations, which run under {@link withRepoLock}.
 */
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import {
  boundMergeMessage,
  type SessionPullRequestSummary,
  type WorktreeMergePhase,
  type WorktreePurpose,
  type WorktreeRecord,
} from "@assistant/shared";
import {
  checkoutGitOn,
  GitCommandError,
  withRepoLock,
  type GitResult,
} from "../gitExec.ts";
import { errorText } from "../errors.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { pullRequestSummaryForWorktree } from "../pullRequestCards.ts";
import type { TreeResidue } from "../managedTreeRemoval.ts";
import { checkoutFailureOf, checkoutFilesOn } from "../checkoutFileAccess.ts";
import {
  checkoutLifecycleOn,
  removeManagedTreeOn,
} from "../checkoutLifecycle.ts";
import type { PathInspection } from "../fileReads.ts";
import { reclaimContainerResidue } from "../containerResidue.ts";
import { getSettings } from "../settings.ts";
import {
  getProject,
  listProjects,
  type ProjectRecord,
} from "../projectRegistry.ts";
import {
  assertWorktreeCommentsDeletable,
  clearWorktreeBranchCleanup,
  creatorSessionIdByWorktree,
  finalizeWorktreeRemoval,
  getWorktree,
  insertWorktree,
  linkSessionToWorktree,
  linkTaskToWorktree,
  listComments as listWorktreeCommentRows,
  listReviewSets,
  listWorktrees,
  recordWorktreeCreator,
  sessionIdsForWorktree,
  taskIdsForWorktree,
  type WorktreeRow,
} from "../db/worktreeStore.ts";
import { enterWorktreeRemoval } from "../db/worktreeAdmission.ts";
import { worktreeBroadcaster } from "./worktreeEvents.ts";
import {
  CheckoutContentUnverifiableError,
  populatedSubmodules as populatedSubmoduleCheckouts,
  scanCheckoutContent,
  type CheckoutContentScan,
} from "./worktreeIgnoredFiles.ts";
import {
  fetchRepoIfDue,
  refreshRemovalBase,
  remoteDeliveryHeads,
} from "./worktreeFetch.ts";
import {
  broadcastComments,
  purgeMainCommentsForBranchSubject,
} from "./worktreeComments.ts";
import { registerWorktree, unregisterWorktree } from "./worktreeWatcher.ts";
import { worktreeBranchDelivered } from "./worktreeDelivery.ts";
import {
  isMainWorktreeId,
  mainWorktreeId,
  noMainRepoMessage,
  resolveMainRepo,
  resolveMainWorktreeRow,
  type MainRepoInfo,
} from "./worktreeResolve.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import {
  beforeFirstCommitLock,
  makeEmptyFirstCommit,
  refuseIneligibleUnbornMain,
} from "./firstCommit.ts";
import type { CheckoutSide } from "../workers/placement.ts";
import { forgetPresence, notePresent } from "./checkoutPresence.ts";

/**
 * Non-interactive git/ssh env for creation's submodule setup: fail fast instead
 * of waiting for a credential/host-key prompt with no tty. It runs OUTSIDE the
 * repo lock and writes only the unregistered worktree's private state under
 * `.git/worktrees/<name>/modules/`.
 */
const REMOTE_ENV: NodeJS.ProcessEnv = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND:
    "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20",
};

/** Run `fn` over `items` with at most `limit` in flight (bounds git fan-out). */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker),
  );
  return results;
}

/** Where a new worktree for this project is created: project override, else global setting. */
function worktreeRootFor(project: ProjectRecord): string {
  return project.worktreeRoot?.trim() || getSettings().worktrees.root;
}

/**
 * Where a new worktree's own branch comes from. Absent means
 * {@link NEW_BRANCH_SOURCE}, which is what every ordinary caller wants and what
 * this module did before the variant existed.
 */
type CreateWorktreeSource =
  | {
      /** Mint branch `<name>` at the local base branch's head. */
      kind: "new-branch";
    }
  | {
      /**
       * Check out an EXISTING branch of a remote: the worktree's own branch IS
       * `headBranch` and TRACKS `<remote>/<headBranch>`, so pulling it is an
       * ordinary `pull --rebase` rather than a second branch to reconcile.
       *
       * The branch name is therefore not negotiable — it is the remote's — and
       * `name` becomes the FOLDER suffix alone. A local branch of that name
       * already existing is refused ({@link WorktreeCreateRefusalError}) rather
       * than adopted: this path never moves a branch it did not create.
       */
      kind: "track-remote";
      /** Remote name in the main checkout, e.g. `origin`. */
      remote: string;
      /** Branch name on that remote — no `refs/heads/`, no remote prefix. */
      headBranch: string;
      /**
       * The EXACT commit to check out, which the caller has already verified is
       * the one it means. The branch is created at this oid and its upstream
       * configured separately, rather than branching off the remote-tracking
       * REF: that ref moves, and any fetch — including the background one this
       * very function fires before taking the lock — can move it between the
       * caller's verification and the `worktree add`, producing a checkout of a
       * commit nobody checked. Refused as `head-unreachable` when the commit is
       * no longer in the repository.
       */
      headCommit: string;
      /**
       * Preferred merge-back target, used ONLY where it exists as a local
       * branch (`refs/heads/<name>`); otherwise the main checkout's current
       * branch is recorded. The result's `baseBranch` is which one it was —
       * the caller reports that rather than assuming its preference won.
       */
      preferredBaseBranch?: string;
    };

const NEW_BRANCH_SOURCE: CreateWorktreeSource = { kind: "new-branch" };

/**
 * A creation this module refuses on a STATED precondition, as opposed to one
 * that failed. Typed because the refusals are the caller's data — the Pull
 * Requests view renders them on the pull request — and classifying them from
 * Git's prose at the call site is exactly how a refusal turns into a 500.
 */
export class WorktreeCreateRefusalError extends Error {
  constructor(
    message: string,
    readonly kind: "branch-exists" | "head-unreachable" | "base-unresolvable",
  ) {
    super(message);
    this.name = "WorktreeCreateRefusalError";
  }
}

export interface CreateWorktreeInput {
  projectId: string;
  /**
   * The name suffix; becomes the branch name and the folder suffix. With a
   * `track-remote` source the branch is the remote's, so this names the folder
   * only.
   */
  name: string;
  /**
   * Local branch to fork from and later merge back into. Defaults to the main
   * checkout's current branch; remote refs, tags and commits are not valid.
   * Ignored by `track-remote`, which states its preference in the source.
   */
  baseBranch?: string;
  /** Where the worktree's branch comes from; absent = a new branch, as before. */
  source?: CreateWorktreeSource;
  taskId?: string;
  /** A session to link INTO the new worktree (`in_worktree`, replacing its old one). */
  sessionId?: string;
  /**
   * The agent session creating it (`worktree_create`), recorded as its
   * `created_worktree` creator. Linking nothing into the worktree, it is what
   * keeps a worktree a coordinator made for later work attributable to it.
   */
  createdBySessionId?: string;
  /**
   * Why it is being created, persisted once with the row. Every creation path
   * states it; omitting it records an UNKNOWN purpose.
   */
  purpose?: WorktreePurpose;
  /**
   * Called when the network-bound submodule checkout starts, and only when the
   * repository actually has submodules. It is the one step here that can take
   * minutes, so a caller showing progress must be able to say so rather than
   * leave "creating…" on screen for the whole clone.
   */
  onSubmodules?: () => void;
  /** Abort a long-running create, including a submodule checkout. */
  signal?: AbortSignal;
}

/**
 * Spawn a worktree from the project's main checkout: branch `<name>` off the
 * main branch, checked out at `<root>/<mainFolder>-<name>`. On collision the
 * suffix gets `-2`, `-3`, … appended. Submodules are checked out before the row
 * is recorded, so a session opening the worktree sees a complete tree.
 * A failure discards the folder and branch this attempt created, so a rejected
 * create leaves nothing behind, except a branch the discard cannot prove is
 * still its own and unchanged: that one is kept and logged
 * ({@link discardUntrackedWorktreeLocked}).
 * Broadcasts the updated worktree list.
 */
export async function createWorktree(
  input: CreateWorktreeInput,
): Promise<WorktreeRecord> {
  const project = getProject(input.projectId);
  if (!project) throw new Error(`Unknown project: ${input.projectId}`);
  const main = await resolveMainRepo(project);
  if (!main) throw new Error(await noMainRepoMessage(project));

  throwIfAborted(input.signal);
  // The project's main side: where its checkouts and their worktree root are.
  const side = checkoutSideOf({ id: mainWorktreeId(project.id) });
  const source = input.source ?? NEW_BRANCH_SOURCE;
  // An unborn main branch: refused unless the repository is brand new (or the
  // branch was born meanwhile), and then only a new branch off that branch
  // gets the empty first commit: no base, or exactly that branch named. Any
  // other request, an empty base name included, keeps the error it gets today
  // without a commit written.
  const stillUnborn = await refuseIneligibleUnbornMain(
    side,
    project.name,
    main,
    input.signal,
  );
  const firstCommit =
    stillUnborn &&
    source.kind !== "track-remote" &&
    (input.baseBranch === undefined || input.baseBranch === main.branch);
  const mainRepoKey = await checkoutGitOn(side).repoLockKey(main.root);
  // Reuse the background fetch's gate, cadence, coalescing and honest freshness
  // stamp. It is deliberately fire-and-forget before the repository lock; the
  // fork point below remains the local base whatever the fetch later finds.
  fetchRepoIfDue(side, mainRepoKey, main.root);

  const root = worktreeRootFor(project);
  // The Worker resolves a relative root against its own cwd and git against
  // the main checkout's, so one creation would name two different folders.
  if (!isAbsolute(root))
    throw new Error(`Worktree root "${root}" must be an absolute path`);
  await checkoutLifecycleOn(side).mkdir(root);
  throwIfAborted(input.signal);
  if (firstCommit) await beforeFirstCommitLock();

  // Everything that pins the fork point runs under ONE lock acquisition:
  // suffix selection (two concurrent creates cannot pick the same free name)
  // AND the base branch/head snapshot (a commit landing between snapshot and
  // `worktree add` would make the stored baseCommit lie, polluting "vs base"
  // diffs with already-base changes).
  // Set as soon as the attempt has created its own folder, so the add's catch
  // can remove what it created, including a checkout Git may have created only
  // partially when an abort kills it. That catch cleans up while `withRepoLock`
  // still holds the creation lock; post-lock failures use the outer catch,
  // which acquires that same repo lock for cleanup.
  let untracked: CreatedCheckout | undefined;
  const claim: CreationClaim = {
    take: (created) => {
      untracked = created;
    },
    release: () => {
      untracked = undefined;
    },
  };
  try {
    // Both variants add the checkout under THIS one acquisition and claim their
    // branch and folder before doing it, so the catch paths below own the same
    // names whichever one ran. The first commit is not the attempt's: once
    // published it stays whatever happens to the rest of the creation.
    const { branch, path, baseBranch, baseCommit } = await withRepoLock(
      mainRepoKey,
      async () => {
        if (firstCommit)
          await makeEmptyFirstCommit(side, project.name, main, input.signal);
        return source.kind === "track-remote"
          ? addTrackingCheckout(side, main, root, input, source, claim)
          : addNewBranchCheckout(side, main, root, input, claim);
      },
    );

    const now = Date.now();
    const row: WorktreeRow = {
      id: randomUUID(),
      projectId: project.id,
      mainRepoRoot: main.root,
      path,
      branch,
      baseBranch,
      baseCommit,
      status: "active",
      mergeStateJson: null,
      branchCleanupOid: null,
      purpose: input.purpose ?? null,
      createdAt: now,
      updatedAt: now,
      removedAt: null,
    };

    // The checkout exists on disk but NOTHING tracks it until `insertWorktree`
    // returns, so every throw in this window is undone: an orphaned add is absent
    // from the worktree list, is never cleaned up, and holds the branch and
    // folder name — the next attempt would silently land on a `-2` suffix, which
    // is exactly what the one-click retry of a failed first-send would do.
    //
    // Narrow but real. The git side cannot throw: `gitOptional` absorbs it (see
    // {@link initSubmodules}) and logs a non-zero result. What is left is the
    // caller's `onSubmodules` progress callback and `insertWorktree` — sqlite.
    // Suffix selection includes retained rows as well as live Git/filesystem
    // occupancy, so ordinary recreation after a soft removal cannot reach the
    // path UNIQUE constraint here.
    // Deliberately OUTSIDE the repo lock: a submodule clone can take minutes
    // over the network, and it writes only worktree-private state
    // (`.git/worktrees/<wt>/modules/<name>`), so it races with nothing.
    await initSubmodules(side, path, input.onSubmodules, input.signal);
    throwIfAborted(input.signal);
    insertWorktree(row);
    // Its creator's own success: present from the first read, with no probe.
    notePresent(checkoutSideOf(row), row.path);
    // The row is now durable, so later edge/watcher failures must not delete a
    // registered checkout.
    claim.release();

    if (input.taskId) linkTaskToWorktree(input.taskId, row.id);
    if (input.sessionId) linkSessionToWorktree(input.sessionId, row.id);
    if (input.createdBySessionId)
      recordWorktreeCreator(input.createdBySessionId, row.id);
    await registerWorktree(row).catch(() => undefined);

    // Fire-and-forget: computing the list probes every project's main repo, which
    // must not sit in the critical path of a create/remove.
    void broadcastWorktreeList().catch(() => undefined);
    return toRecord(row);
  } catch (err) {
    if (untracked) await discardUntrackedWorktree(side, main.root, untracked);
    throw err;
  }
}

/**
 * What one creation attempt CREATED, and so what its discard may delete. The
 * folder is always the attempt's own: a record exists only once its exclusive
 * `mkdir` succeeded. The branch is its own only once its create-only
 * `git branch` succeeded (`ownsBranch`), and only at `startOid`, the full oid
 * that create started from.
 */
interface CreatedCheckout {
  branch: string;
  path: string;
  startOid: string;
  ownsBranch: boolean;
}

/**
 * Ownership of what the attempt created, held from its folder's creation until
 * the row is durable. Both cleanup paths read it, so the two creation variants
 * hand it the same record.
 */
interface CreationClaim {
  take(created: CreatedCheckout): void;
  release(): void;
}

/** What the locked section settled: the row's branch, path and merge-back base. */
interface PreparedCheckout {
  branch: string;
  path: string;
  baseBranch: string;
  baseCommit: string;
}

/** The main checkout's current branch, or "" when it is detached. */
async function currentMainBranch(
  side: CheckoutSide,
  main: MainRepoInfo,
  signal?: AbortSignal,
): Promise<string> {
  const { git, gitOptionalExit } = checkoutGitOn(side);
  let res;
  try {
    res = await git(["rev-parse", "--abbrev-ref", "HEAD"], main.root, signal);
  } catch (err) {
    if (!(err instanceof GitCommandError) || err.failureKind !== "exit")
      throw err;
    // An unborn branch has no commit to abbreviate, yet HEAD still names it: a
    // request that writes no first commit then fails on its base, as anywhere,
    // rather than on git's "ambiguous argument". Anything else keeps git's error.
    const symbolic = await gitOptionalExit(
      ["symbolic-ref", "--quiet", "HEAD"],
      main.root,
      signal,
    );
    const ref = symbolic.stdout.trim();
    if (symbolic.code !== 0 || !ref.startsWith("refs/heads/")) throw err;
    const head = await gitOptionalExit(
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      main.root,
      signal,
    );
    if (head.code !== 1) throw err;
    return ref.slice("refs/heads/".length);
  }
  const branch = res.stdout.trim();
  return branch === "HEAD" ? "" : branch;
}

async function localBranchExists(
  side: CheckoutSide,
  main: MainRepoInfo,
  branch: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const { gitOptionalExit } = checkoutGitOn(side);
  return (
    (
      await gitOptionalExit(
        ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        main.root,
        signal,
      )
    ).code === 0
  );
}

async function commitOf(
  side: CheckoutSide,
  main: MainRepoInfo,
  ref: string,
  signal?: AbortSignal,
): Promise<string> {
  const { git } = checkoutGitOn(side);
  return (
    await git(["rev-parse", "--verify", `${ref}^{commit}`], main.root, signal)
  ).stdout.trim();
}

/**
 * Today's creation, unchanged: branch `<name>` minted at the local base branch,
 * with the base verified and snapshotted under the caller's lock.
 */
async function addNewBranchCheckout(
  side: CheckoutSide,
  main: MainRepoInfo,
  root: string,
  input: CreateWorktreeInput,
  claim: CreationClaim,
): Promise<PreparedCheckout> {
  throwIfAborted(input.signal);
  const currentBranch = await currentMainBranch(side, main, input.signal);
  // A detached main checkout matters only for the default: an explicit
  // local base still has an unambiguous merge-back target and fork point.
  if (!input.baseBranch && !currentBranch)
    throw new Error(
      "The main checkout is on a detached HEAD; check out a branch first or name a local base branch.",
    );
  const baseBranch = input.baseBranch ?? currentBranch;
  if (!(await localBranchExists(side, main, baseBranch, input.signal)))
    throw new Error(
      `Base branch "${baseBranch}" must be a local branch (refs/heads/<name>); remote-tracking refs, tags and commit SHAs cannot be merge-back targets.`,
    );
  const baseCommit = await commitOf(
    side,
    main,
    `refs/heads/${baseBranch}`,
    input.signal,
  );
  const chosen = await findAvailableSuffix(
    side,
    main,
    root,
    basename(main.root),
    input.name,
    input.signal,
  );
  const target = join(root, `${basename(main.root)}-${chosen}`);
  await addCheckout(
    side,
    main,
    target,
    chosen,
    baseBranch,
    baseCommit,
    claim,
    input.signal,
  );
  return { branch: chosen, path: target, baseBranch, baseCommit };
}

/**
 * Check out a remote's EXISTING branch, tracking it.
 *
 * Two things differ from the variant above and both are deliberate. The branch
 * name is the remote's, not `name`, because a review checkout that tracks
 * `<remote>/<head>` is the only shape in which "bring it to the pull request's
 * current head" is an ordinary pull — and it is what every local join on
 * `row.branch === headBranch` already looks for. And the recorded base is a
 * LOCAL branch or nothing: `worktreeMerge.ts` refuses a merge-back unless the
 * main checkout is on that exact branch, so recording `origin/main` there would
 * produce a checkout that looks ordinary and can never merge back.
 *
 * The fetch that puts `<remote>/<headBranch>` in reach is the CALLER's, and
 * runs outside this lock. What this checks out is the caller's `headCommit`,
 * NOT that remote-tracking ref: the ref moves with every fetch — including the
 * background one `createWorktree` fires before taking this lock — so branching
 * off it would check out a commit nobody verified, under a name that says it is
 * the verified one. The upstream is configured as a second step, which is what
 * the ref is still good for.
 */
async function addTrackingCheckout(
  side: CheckoutSide,
  main: MainRepoInfo,
  root: string,
  input: CreateWorktreeInput,
  source: Extract<CreateWorktreeSource, { kind: "track-remote" }>,
  claim: CreationClaim,
): Promise<PreparedCheckout> {
  const { git, gitOptionalExit } = checkoutGitOn(side);
  throwIfAborted(input.signal);
  const remoteRef = `refs/remotes/${source.remote}/${source.headBranch}`;
  if (
    (
      await gitOptionalExit(
        ["show-ref", "--verify", "--quiet", remoteRef],
        main.root,
        input.signal,
      )
    ).code !== 0
  )
    throw new WorktreeCreateRefusalError(
      `${source.remote}/${source.headBranch} is not in this repository, so there is nothing to track.`,
      "head-unreachable",
    );
  // The pinned commit, re-verified under the lock: a prune or a garbage
  // collection between the caller's fetch and this add can leave the oid
  // unreachable, and checking out something else would be the whole failure
  // this pinning exists to prevent. Its full oid is what the branch starts at.
  const head = await gitOptionalExit(
    ["rev-parse", "--verify", "--quiet", `${source.headCommit}^{commit}`],
    main.root,
    input.signal,
  );
  if (head.code !== 0)
    throw new WorktreeCreateRefusalError(
      `The pull request's head ${source.headCommit.slice(0, 12)} is no longer in this repository; nothing was checked out.`,
      "head-unreachable",
    );
  const startOid = head.stdout.trim();
  // Adopting an existing local branch would mean deciding what to do with
  // whatever is on it — reset it, merge it, rebase it. This path decides none
  // of those; it says so instead.
  if (await localBranchExists(side, main, source.headBranch, input.signal))
    throw new WorktreeCreateRefusalError(
      `A local branch "${source.headBranch}" already exists here and no managed worktree stands on it. Remove or check it out yourself; this never moves a branch it did not create.`,
      "branch-exists",
    );

  const preferred = source.preferredBaseBranch?.trim();
  const baseBranch =
    preferred && (await localBranchExists(side, main, preferred, input.signal))
      ? preferred
      : await currentMainBranch(side, main, input.signal);
  if (!baseBranch)
    throw new WorktreeCreateRefusalError(
      preferred
        ? `Neither "${preferred}" nor a current branch of the main checkout can be the merge-back target: "${preferred}" does not exist locally and the main checkout is on a detached HEAD.`
        : "The main checkout is on a detached HEAD, so there is no local branch to record as the merge-back target.",
      "base-unresolvable",
    );
  const baseCommit = await commitOf(
    side,
    main,
    `refs/heads/${baseBranch}`,
    input.signal,
  );

  // Folder only: the branch is already decided, so the collision search here
  // asks about the directory alone, and exhaustion falls back to a timestamp
  // rather than failing a creation over a name.
  const folder = await findAvailableFolderSuffix(
    side,
    root,
    basename(main.root),
    input.name,
  );
  const target = join(root, `${basename(main.root)}-${folder}`);
  await addCheckout(
    side,
    main,
    target,
    source.headBranch,
    source.headCommit,
    startOid,
    claim,
    input.signal,
  );
  // Tracking is set AFTER the add, because the start point is the pinned commit
  // rather than the ref. A throw here leaves the claim standing, so the outer
  // catch discards the checkout and its branch with that branch's config — an
  // untracked branch would look like an ordinary worktree and could never be
  // updated from the pull request.
  await git(
    [
      "branch",
      `--set-upstream-to=${source.remote}/${source.headBranch}`,
      source.headBranch,
    ],
    main.root,
    input.signal,
  );
  return { branch: source.headBranch, path: target, baseBranch, baseCommit };
}

/**
 * Create the checkout's folder and branch, then `git worktree add` onto them.
 *
 * Naming only judged both names free, and that judgment can be wrong: a raced
 * create, or a probe that read a failure as "free". So the attempt creates both
 * itself, exclusively, before git sees them: a non-recursive `mkdir` that
 * refuses any existing folder, empty or not, and a create-only `git branch`
 * that refuses an existing branch. The add then only ever runs on what this
 * attempt created, and its discard (and git's own junk cleanup) can only ever
 * remove that.
 *
 * The branch create gets no signal: killing it mid-create would leave nobody
 * able to say whether the ref is this attempt's. Abort is honored right after.
 *
 * Ownership stays claimed under the creation lock THROUGH cleanup, because an
 * aborted add can remove its own ref and path, and a queued creator would
 * otherwise claim them before the outer catch reacquires the lock.
 */
async function addCheckout(
  side: CheckoutSide,
  main: MainRepoInfo,
  target: string,
  branch: string,
  startPoint: string,
  startOid: string,
  claim: CreationClaim,
  signal?: AbortSignal,
): Promise<void> {
  const { git } = checkoutGitOn(side);
  throwIfAborted(signal);
  // Leading directories are never the attempt's, the same as git's own. Only
  // the Worker's answer that this request created the folder makes it the
  // attempt's: a Worker failure rejects with nothing claimed, even if the
  // folder was made before the answer was lost.
  if ((await checkoutLifecycleOn(side).createDir(target)) === "exists")
    throw new Error(`'${target}' already exists`);
  const created: CreatedCheckout = {
    branch,
    path: target,
    startOid,
    ownsBranch: false,
  };
  claim.take(created);
  try {
    await git(["branch", "--", branch, startPoint], main.root);
    // The claim holds this same record, so the outer catch sees it too.
    created.ownsBranch = true;
    throwIfAborted(signal);
    await git(["worktree", "add", target, branch], main.root, signal);
  } catch (err) {
    await discardUntrackedWorktreeLocked(side, main.root, created);
    claim.release();
    throw err;
  }
}

/**
 * Check out the submodules of a freshly added worktree. `git worktree add`
 * records the gitlinks but leaves the submodule directories EMPTY, so a build
 * in the new worktree would miss submodule sources. A linked worktree gets its
 * OWN submodule gitdir (`.git/worktrees/<wt>/modules/<name>`), so this is a
 * fresh clone even when the main checkout already has the submodule — it uses
 * {@link REMOTE_ENV} so a submodule needing credentials fails fast instead of
 * hanging on an interactive prompt with no tty.
 *
 * Never fatal: the worktree itself is already usable, so a failed checkout is
 * logged for `journalctl` and the user can re-run the submodule update there.
 * `gitOptional` absorbs the git side COMPLETELY — a non-zero exit and an
 * execution failure (no git binary, vanished cwd) both come back as non-zero
 * results, so either one is logged and the worktree remains usable. An aborted
 * signal is different: it is rethrown so the caller can clean up and cancel,
 * and so is a Worker failure asking whether `.gitmodules` exists: whether the
 * tree is complete is then unknown, and the caller discards it.
 */
async function initSubmodules(
  side: CheckoutSide,
  worktreePath: string,
  onStart?: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const { gitOptional } = checkoutGitOn(side);
  throwIfAborted(signal);
  const gitmodules = join(worktreePath, ".gitmodules");
  if (!(await checkoutFilesOn(side).pathExists(gitmodules, gitmodules))) return;
  onStart?.();
  throwIfAborted(signal);
  const res = await gitOptional(
    ["submodule", "update", "--init", "--recursive"],
    worktreePath,
    signal,
    REMOTE_ENV,
  );
  throwIfAborted(signal);
  if (res.code !== 0) {
    console.error(
      `[worktrees] submodule init failed in ${worktreePath}: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  }
}

/**
 * Undo a creation attempt that failed, freeing the checkout, the registration
 * and the branch name for the next attempt. It deletes only what the attempt
 * created ({@link CreatedCheckout}): its own folder, and its own branch.
 *
 * The branch goes only when it is provably the attempt's and unchanged: its
 * creation succeeded, no worktree has it checked out (`branch -D` refuses that
 * too; `update-ref` would not), and one atomic `update-ref --no-deref -d` still
 * finds it at its start commit. Its `branch.<name>` config goes with it. A
 * branch failing any of these is kept and logged with why, so a commit someone
 * made on it is never lost; the next attempt gets a `-2` suffix instead.
 *
 * Two residuals remain. The checked-out guard is not atomic with a concurrent
 * checkout: an outsider who checks the brand-new branch out between the guard
 * and the delete is left on an unborn branch, though no commit is lost, as the
 * delete only matches the start commit. And an outsider's symref placed at the
 * owned name is removed by name only; `--no-deref` leaves its target untouched.
 *
 * Best effort by design — it runs on an error path, so nothing here throws; the
 * caller rethrows the ORIGINAL cause, which is the one the user needs to see.
 * But "best effort" must not mean silent: a cleanup that fails leaves behind
 * precisely the orphan this exists to prevent, and the failures cascade (with
 * the checkout still registered, its branch is checked out and kept), so EVERY
 * step reports its own failure, naming the path and the branch. A Worker
 * failure is its step's failure: it is logged and the discard goes on, but it
 * never proves the folder absent, so the repo-global prune waits for a proof.
 */
const ORPHAN_DIRECTORY_SETTLE_ATTEMPTS = 5;
const ORPHAN_DIRECTORY_SETTLE_DELAY_MS = 250;

async function removeOrphanDirectory(
  side: CheckoutSide,
  path: string,
  subject: string,
): Promise<boolean> {
  const lifecycle = checkoutLifecycleOn(side);
  const files = checkoutFilesOn(side);
  for (let attempt = 0; attempt < ORPHAN_DIRECTORY_SETTLE_ATTEMPTS; attempt++) {
    // A checkout with read-only directories in it (submodule artifacts, a
    // tool's output) is unlinkable until owner access is back. The Worker
    // repairs it after a failed removal, which turns the next attempt into a
    // success instead of leaving the generated name occupied.
    try {
      const removal = await lifecycle.discardTree(path);
      if (removal.failed !== undefined)
        console.error(
          `${subject}: directory removal failed: ${removal.failed}`,
        );
    } catch (err) {
      console.error(`${subject}: directory removal failed: ${errorText(err)}`);
    }
    // An aborted `git worktree add` can leave its checkout child briefly alive.
    // A successful first rm can therefore be followed by the child recreating
    // the folder; settle before declaring the generated name available again.
    await new Promise<void>((resolve) =>
      setTimeout(resolve, ORPHAN_DIRECTORY_SETTLE_DELAY_MS),
    );
    try {
      if (!(await files.pathExists(path, path))) return true;
    } catch (err) {
      console.error(`${subject}: settle check failed: ${errorText(err)}`);
    }
  }
  console.error(`${subject}: directory remained after bounded cleanup.`);
  return false;
}

async function discardUntrackedWorktreeLocked(
  side: CheckoutSide,
  mainRepoRoot: string,
  created: CreatedCheckout,
): Promise<void> {
  const { gitOptional } = checkoutGitOn(side);
  const { path, branch, startOid } = created;
  const subject = `[worktrees] discarding the incomplete worktree ${path} (branch ${branch})`;
  const report = (step: string, res: GitResult): void => {
    if (res.code === 0) return;
    console.error(
      `${subject}: ${step} failed: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  };
  const kept = (why: string): void => {
    console.error(`${subject}: kept branch ${branch}: ${why}`);
  };
  // Same shape as removeWorktree: prune is repo-global, so only run it after
  // the generated path has stayed absent through the settle window. When the
  // Worker cannot say whether the folder is there, the remove is still tried.
  let present = true;
  try {
    present = await checkoutFilesOn(side).pathExists(path, path);
  } catch (err) {
    console.error(`${subject}: existence check failed: ${errorText(err)}`);
  }
  if (present) {
    report(
      "worktree remove",
      await gitOptional(["worktree", "remove", "--force", path], mainRepoRoot),
    );
  }
  if (await removeOrphanDirectory(side, path, subject))
    report(
      "worktree prune",
      await gitOptional(["worktree", "prune"], mainRepoRoot),
    );
  if (!created.ownsBranch) {
    kept("this attempt could not prove it created it");
    return;
  }
  const worktrees = await gitOptional(
    ["worktree", "list", "--porcelain"],
    mainRepoRoot,
  );
  if (worktrees.code !== 0) {
    kept(
      `worktree list failed: ${worktrees.stderr.trim() || `exit ${worktrees.code}`}`,
    );
    return;
  }
  if (
    worktrees.stdout
      .split("\n")
      .some((line) => line === `branch refs/heads/${branch}`)
  ) {
    kept("checked out in a worktree");
    return;
  }
  const deleted = await gitOptional(
    ["update-ref", "--no-deref", "-d", `refs/heads/${branch}`, startOid],
    mainRepoRoot,
  );
  if (deleted.code !== 0) {
    report("branch delete", deleted);
    kept(`it no longer points at ${startOid}`);
    return;
  }
  const config = await gitOptional(
    ["config", "--remove-section", `branch.${branch}`],
    mainRepoRoot,
  );
  if (!(config.code === 128 && config.stderr.includes("no such section")))
    report("branch config", config);
}

async function discardUntrackedWorktree(
  side: CheckoutSide,
  mainRepoRoot: string,
  created: CreatedCheckout,
): Promise<void> {
  const { repoLockKey } = checkoutGitOn(side);
  try {
    await withRepoLock(await repoLockKey(mainRepoRoot), () =>
      discardUntrackedWorktreeLocked(side, mainRepoRoot, created),
    );
  } catch (err) {
    console.error(
      `[worktrees] failed to discard the incomplete worktree ${created.path} (branch ${created.branch}): ${errorText(err)}`,
    );
  }
}

/**
 * Whether a candidate folder is proven absent on `side`, for the naming
 * searches. A Worker failure is not a proof: it is kept in `failures` and the
 * candidate counts as taken. A raw read, so it never touches presence.
 */
async function folderProvenFree(
  side: CheckoutSide,
  path: string,
  failures: { last?: Error },
): Promise<boolean> {
  try {
    return !(await checkoutFilesOn(side).pathExists(path, path));
  } catch (err) {
    if (checkoutFailureOf(err) !== "worker" || !(err instanceof Error))
      throw err;
    failures.last = err;
    return false;
  }
}

/**
 * Find a branch- and folder-collision-free variant of the requested suffix.
 * When none was proven free and a folder probe hit a Worker failure, that
 * failure is the answer, not "Could not find a free worktree name".
 */
async function findAvailableSuffix(
  side: CheckoutSide,
  main: MainRepoInfo,
  root: string,
  folderPrefix: string,
  requested: string,
  signal?: AbortSignal,
): Promise<string> {
  const { gitOptional } = checkoutGitOn(side);
  const registeredPaths = new Set(
    listWorktrees({ includeRemoved: true }).map((worktree) => worktree.path),
  );
  const failures: { last?: Error } = {};
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = attempt === 0 ? requested : `${requested}-${attempt + 1}`;
    // Naming must never block creation: execution failures count as an
    // unoccupied name here, and the authoritative `worktree add` reports the
    // failure instead of turning it into a misleading naming-exhausted error.
    const branchTaken =
      (
        await gitOptional(
          ["rev-parse", "--verify", `refs/heads/${candidate}`],
          main.root,
          signal,
        )
      ).code === 0;
    const candidatePath = join(root, `${folderPrefix}-${candidate}`);
    // Removed worktrees keep their row so Task/session history can still resolve
    // the old checkout. Their folders and branches may both be gone, but the
    // schema deliberately keeps `path` unique across that history — treating
    // only Git and the filesystem as occupancy would recreate the old path and
    // fail at insert after doing all the expensive provisioning work.
    const folderTaken =
      !(await folderProvenFree(side, candidatePath, failures)) ||
      registeredPaths.has(candidatePath);
    if (!branchTaken && !folderTaken) return candidate;
  }
  if (failures.last !== undefined) throw failures.last;
  throw new Error(`Could not find a free worktree name for "${requested}".`);
}

/**
 * A FOLDER-collision-free variant of the requested suffix, for a creation whose
 * branch name is already decided (`track-remote`).
 *
 * Exhaustion falls back to a timestamp instead of throwing: naming must never
 * block creation, and unlike the branch-and-folder search above there is no
 * name here a user ever sees or types — only a directory this process picks.
 * The unchecked random fallback is kept for a search where every probe
 * answered "occupied"; when a probe hit a Worker failure instead, that failure
 * is rethrown, so nothing is ever added at a name no probe checked.
 */
async function findAvailableFolderSuffix(
  side: CheckoutSide,
  root: string,
  folderPrefix: string,
  requested: string,
): Promise<string> {
  const registeredPaths = new Set(
    listWorktrees({ includeRemoved: true }).map((worktree) => worktree.path),
  );
  const failures: { last?: Error } = {};
  const free = async (candidate: string): Promise<boolean> => {
    const path = join(root, `${folderPrefix}-${candidate}`);
    // Removed worktrees keep their row (and its unique `path`), so Git and the
    // filesystem alone are not occupancy — see {@link findAvailableSuffix}.
    return (
      (await folderProvenFree(side, path, failures)) &&
      !registeredPaths.has(path)
    );
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = attempt === 0 ? requested : `${requested}-${attempt + 1}`;
    if (await free(candidate)) return candidate;
  }
  const stamped = `${requested}-${Date.now().toString(36)}`;
  if (await free(stamped)) return stamped;
  if (failures.last !== undefined) throw failures.last;
  return `${requested}-${randomUUID().slice(0, 8)}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw (
      signal.reason ??
      new DOMException("The operation was aborted.", "AbortError")
    );
}

export interface RemoveWorktreeOptions {
  deleteBranch?: boolean;
  force?: boolean;
  /** Exact refreshed base commit to use for containment without moving its local branch. */
  branchContainmentBase?: string;
  /**
   * Stop the tracked background work of the sessions that ran here. Runs after
   * every ordinary refusal and before the checkout is deleted, so an ordinary
   * refusal stops nothing. Only the last look ({@link verifyIdle} and the
   * content scan) follows it: it refuses only when something changed after
   * every earlier check passed, and stopped work is then the lesser loss.
   */
  stopTrackedWork?: () => Promise<void>;
  /**
   * The caller's blockers, asked once more at the LAST moment: under the
   * repository lock, after tracked work stopped and after the content scan,
   * right before Git deletes anything (`docs/worktree-ownership.md`, I3). For
   * `retireWorktree` that is its session blockers: a linked session running,
   * holding a queued prompt or waiting on an answer. A sentence refuses the
   * removal ({@link WorktreeNoLongerIdleError}) and nothing is deleted.
   */
  verifyIdle?: () =>
    Promise<string | null | undefined> | string | null | undefined;
}

/** A pre-mutation guard refused removal without changing the repository. */
export class WorktreeRemovalBlockedError extends Error {
  // Widened to `string` so subclasses can name themselves; the literal type
  // would make `WorktreeUndeletableError`'s own name unassignable.
  override readonly name: string = "WorktreeRemovalBlockedError";
}

/**
 * The last-moment blocker check refused: a session on the worktree became
 * blocked after it was sampled. Its message is the blocker's own sentence.
 */
export class WorktreeNoLongerIdleError extends WorktreeRemovalBlockedError {
  override readonly name: string = "WorktreeNoLongerIdleError";
}

/**
 * The checkout holds a directory owned by another uid, so no removal this
 * process can perform will ever delete it.
 *
 * A SUBCLASS on purpose: every existing `instanceof WorktreeRemovalBlockedError`
 * site keeps refusing safely without knowing about this case, and only the
 * seams that choose a refusal kind have to tell the two apart. Unlike every
 * other pre-mutation guard, `force` does NOT skip it — forcing past a tree that
 * cannot be deleted is exactly how Git ends up unregistering a worktree whose
 * directory survives.
 */
export class WorktreeUndeletableError extends WorktreeRemovalBlockedError {
  override readonly name = "WorktreeUndeletableError";

  constructor(
    message: string,
    /** The directory that blocks it, and the uid that owns it. */
    readonly residuePath: string,
    readonly residueUid: number,
  ) {
    super(message);
  }
}

/**
 * Git unregistered the checkout but its directory is still on disk.
 *
 * `git worktree remove` is NOT atomic: it deletes its administrative directory
 * even when the working tree removal failed, so the record has to follow Git or
 * the two disagree forever (the row stays active, and every retry answers "is
 * not a working tree"). Removal is therefore already DURABLE when this is
 * thrown — sessions settle, comments are purged, clients are told — and what is
 * left is one directory for the user to delete.
 */
export class WorktreeDirectoryResidueError extends Error {
  override readonly name = "WorktreeDirectoryResidueError";

  constructor(
    message: string,
    readonly worktreeId: string,
    readonly path: string,
  ) {
    super(message);
  }
}

/** Checkout removal succeeded, but its identity-bound branch cleanup did not. */
export class WorktreeBranchCleanupError extends Error {
  override readonly name = "WorktreeBranchCleanupError";

  constructor(
    message: string,
    readonly worktreeId: string,
    readonly branch: string,
    readonly expectedOid: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Populated submodule checkouts under `root`, recursively, as absolute paths.
 * Refuses removal outright when a SUBMODULE's index cannot be read: its
 * interior would go unchecked below. An unreadable root index is different —
 * answering "no submodules" there derives no force, which hands the decision
 * back to Git's own refusal.
 */
async function populatedSubmodules(
  side: CheckoutSide,
  root: string,
): Promise<string[]> {
  try {
    return await populatedSubmoduleCheckouts(side, root);
  } catch (err) {
    if (err instanceof CheckoutContentUnverifiableError)
      throw new WorktreeRemovalBlockedError(unverifiableMessage(err));
    throw err;
  }
}

/**
 * Whether Git would refuse `worktree remove` for this checkout with "working
 * trees containing submodules cannot be moved or removed". Only `--force` skips
 * that refusal, and creation checks submodules out ({@link initSubmodules}), so
 * without this every worktree of a superproject would be unremovable. The two
 * conditions mirror Git's own `validate_no_submodules`: the worktree's private
 * `modules` gitdir, or a populated gitlink in its index.
 */
async function hasSubmoduleCheckout(
  side: CheckoutSide,
  worktreePath: string,
): Promise<boolean> {
  const { gitOptionalExit } = checkoutGitOn(side);
  const gitDir = await gitOptionalExit(
    ["rev-parse", "--absolute-git-dir"],
    worktreePath,
  );
  if (gitDir.code === 0) {
    const modulesPath = join(gitDir.stdout.trim(), "modules");
    let modules: PathInspection | undefined;
    try {
      modules = await checkoutFilesOn(side).inspect(worktreePath, modulesPath, {
        follow: true,
      });
    } catch (err) {
      // Only an answered ENOENT is absence, as `throwIfNoEntry: false` reads
      // it; any other failure, and every Worker failure, refuses.
      if (
        checkoutFailureOf(err) !== "filesystem" ||
        (err as NodeJS.ErrnoException).code !== "ENOENT"
      )
        throw err;
    }
    if (modules?.kind === "directory") return true;
  }
  // Submodules cloned outside our creation path keep their gitdir in the
  // checkout, so the index is the only remaining evidence.
  return (await populatedSubmodules(side, worktreePath)).length > 0;
}

function unverifiableMessage(err: CheckoutContentUnverifiableError): string {
  return `What removal would delete could not be checked: ${err.message} Force-remove to delete it anyway.`;
}

/**
 * The ONE content scan ({@link scanCheckoutContent}) as every removal guard
 * reads it: a scan that cannot answer refuses, never reads as clean.
 */
async function scanForRemoval(
  side: CheckoutSide,
  path: string,
): Promise<CheckoutContentScan> {
  try {
    return await scanCheckoutContent(side, path);
  } catch (err) {
    if (err instanceof CheckoutContentUnverifiableError)
      throw new WorktreeRemovalBlockedError(unverifiableMessage(err));
    throw new WorktreeRemovalBlockedError(
      `What removal would delete could not be checked: ${errorText(err)} Force-remove to delete it anyway.`,
    );
  }
}

/** Unaccounted content refuses every unforced removal: Git deletes it unseen. */
function unaccountedMessage(scan: CheckoutContentScan): string {
  return `It holds files git status does not show, which removal would delete: ${scan.unaccounted.sample.join(", ")}${scan.unaccounted.count > scan.unaccounted.sample.length ? ", …" : ""}. Move them out or force-remove to delete them.`;
}

/**
 * The first submodule under the worktree holding commits or stash entries that
 * neither a remote nor a tag has, relative to `worktreePath`; `null` when there
 * is none. A submodule that cannot be probed refuses removal rather than
 * passing.
 *
 * Removing the worktree deletes each submodule's gitdir with it, and NOTHING in
 * the superproject's own status reveals that content: a branch or stash made
 * inside a submodule, or a commit on its detached HEAD later reset back to the
 * gitlink, all leave `git status` clean. So the removal path has to look inside
 * before deriving `--force`, which skips exactly the Git refusal that used to
 * cover this.
 *
 * Both negations earn their place. `--remotes` lets a fresh checkout pass:
 * `git submodule update` CLONES, so the submodule owns local branches at their
 * remote-tracking tips. `--tags` covers the other half of what a clone fetches:
 * an upstream tag on history no branch reaches (rewritten history, a deleted
 * release branch) is local-only by refs alone, and would otherwise make every
 * such superproject permanently unremovable unforced. The residue is a commit
 * whose ONLY local ref is a tag the user made here — far rarer than upstream
 * orphan tags, and never protected before this change either.
 */
async function submoduleWorkAtRisk(
  side: CheckoutSide,
  worktreePath: string,
): Promise<string | null> {
  const { gitOptionalExit } = checkoutGitOn(side);
  for (const path of await populatedSubmodules(side, worktreePath)) {
    const localOnly = await gitOptionalExit(
      ["rev-list", "--count", "-1", "--all", "--not", "--remotes", "--tags"],
      path,
    );
    if (localOnly.code !== 0)
      throw new WorktreeRemovalBlockedError(
        `Submodule ${relative(worktreePath, path)} could not be checked for unpushed work. Force-remove to delete it anyway.`,
      );
    if (localOnly.stdout.trim() !== "0") return relative(worktreePath, path);
  }
  return null;
}

/**
 * Whether removal must pass `--force` for Git's submodule refusal, refusing
 * instead when that would discard work. The dirty check is REPEATED here
 * because a derived `--force` also skips Git's own at-removal cleanliness
 * check, which was the backstop for the window between the caller's guards and
 * this point under the repo lock. A caller-requested force never lands here: it
 * has already accepted the loss.
 *
 * `--ignore-submodules=none` because a committed `.gitmodules` (or local
 * config) may set `ignore = all` or `dirty`, which hides exactly the submodule
 * changes `--force` would delete. And a submodule's IGNORED files — a `.env`
 * in it — never show in any superproject status, yet `--force` deletes them
 * too; an ordinary removal (Git's own rule) deletes only the superproject's.
 *
 * Every probe fails CLOSED. A guard that cannot answer must not hand back the
 * force that disables it; refusing still leaves force-remove as the way out.
 */
async function deriveSubmoduleForce(
  side: CheckoutSide,
  worktreePath: string,
  scanned?: CheckoutContentScan,
): Promise<boolean> {
  if (!(await hasSubmoduleCheckout(side, worktreePath))) return false;
  const scan = scanned ?? (await scanForRemoval(side, worktreePath));
  if (scan.changes > 0)
    throw new WorktreeRemovalBlockedError(
      "Worktree has uncommitted changes. Commit them or force-remove to discard.",
    );
  if (scan.unaccounted.count > 0)
    throw new WorktreeRemovalBlockedError(unaccountedMessage(scan));
  const risky = await submoduleWorkAtRisk(side, worktreePath);
  if (risky)
    throw new WorktreeRemovalBlockedError(
      `Submodule ${risky} has commits or stashed changes that no remote or tag has. Removing this worktree deletes them, so push them or force-remove to lose them.`,
    );
  if (scan.submoduleIgnored.count > 0)
    throw new WorktreeRemovalBlockedError(
      `Its submodules hold ignored files that removal would delete: ${scan.submoduleIgnored.sample.join(", ")}. Move them out or force-remove to delete them.`,
    );
  return true;
}

/**
 * Where worktrees for this row's project may live: the project override and the
 * global setting. The reclaim container mounts a host directory, so it is given
 * the roots the APP controls rather than being trusted with whatever path a row
 * happens to carry.
 */
function worktreeRootsFor(row: WorktreeRow): string[] {
  const roots = [getSettings().worktrees.root];
  const project = getProject(row.projectId);
  const override = project?.worktreeRoot?.trim();
  if (override) roots.push(override);
  return roots.filter((root) => root.length > 0);
}

/** Ask the runtime that created the residue to hand it back; never throws. */
function reclaimFor(
  row: WorktreeRow,
): (
  path: string,
) => Promise<Awaited<ReturnType<typeof reclaimContainerResidue>>> {
  return (path) =>
    reclaimContainerResidue({
      path,
      allowedRoots: worktreeRootsFor(row),
      side: checkoutSideOf(row),
    });
}

function residueSentence(residue: TreeResidue, reason?: string): string {
  return `${residue.path} belongs to uid ${residue.uid}, so this server cannot delete it${
    reason ? ` and it could not be reclaimed: ${reason}` : ""
  }.`;
}

/**
 * Refuse a removal whose checkout holds a foreign-owned directory — but only
 * after trying to reclaim it, which is an ordinary cleanup step on a removal the
 * user already asked for.
 *
 * This runs BEFORE any git mutation and is NOT skipped by `force`. Force is
 * consent to lose work; it cannot make another user's files deletable, and
 * forcing on is precisely what leaves Git and the row disagreeing.
 */
async function assertCheckoutDeletable(row: WorktreeRow): Promise<void> {
  const lifecycle = checkoutLifecycleOn(checkoutSideOf(row));
  const scan = await lifecycle.scanResidue(row.path);
  if (!scan.foreign) return;
  const outcome = await reclaimFor(row)(row.path);
  if (
    outcome.status === "reclaimed" &&
    !(await lifecycle.scanResidue(row.path)).foreign
  )
    return;
  const reason =
    outcome.status === "reclaimed"
      ? "the tree still holds files owned by another user"
      : outcome.reason;
  throw new WorktreeUndeletableError(
    `${residueSentence(scan.foreign, reason)} Nothing was removed — hand it back with sudo chown -R $(id -u):$(id -g) ${row.path}, or delete it with sudo rm -rf ${row.path}, then remove the worktree again.`,
    scan.foreign.path,
    scan.foreign.uid,
  );
}

/** Whether Git still registers `path` as a worktree of this repository. */
async function isRegisteredWorktree(
  side: CheckoutSide,
  mainRepoRoot: string,
  path: string,
): Promise<boolean> {
  const { gitOptionalExit } = checkoutGitOn(side);
  const res = await gitOptionalExit(
    ["worktree", "list", "--porcelain"],
    mainRepoRoot,
  );
  if (res.code !== 0)
    throw new Error(
      `git could not list the worktrees of ${mainRepoRoot}: ${res.stderr.trim() || `exit ${res.code}`}`,
    );
  const listed = res.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
  for (const entry of listed)
    if (entry === path || (await sameRealPath(side, entry, path))) return true;
  return false;
}

/**
 * Whether two spellings name one path, by their real paths. A path that no
 * longer exists, a locked worktree's deleted folder, is compared by its
 * deepest resolvable ancestor and the names below it: Git lists a worktree by
 * its real path (`/private/var` for macOS's `/var`), the row by the path it
 * was created at. A Worker failure rejects.
 */
async function sameRealPath(
  side: CheckoutSide,
  a: string,
  b: string,
): Promise<boolean> {
  return (
    (await resolvedSpelling(side, a)) === (await resolvedSpelling(side, b))
  );
}

/** `path`'s real path, or its deepest resolvable ancestor's and the rest. */
async function resolvedSpelling(
  side: CheckoutSide,
  path: string,
): Promise<string> {
  try {
    return await checkoutFilesOn(side).realpath(path, path);
  } catch (err) {
    if (checkoutFailureOf(err) !== "filesystem") throw err;
  }
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await resolvedSpelling(side, parent), basename(path));
}

/**
 * Prove Git has let the checkout go before the record follows it.
 *
 * `git worktree prune` exits 0 without pruning a LOCKED worktree, so its
 * success is not evidence (verified on git 2.54: lock, delete the folder,
 * prune, and `worktree list` still reports it). Finalizing the row on that
 * would recreate exactly the disagreement this work exists to end — and with
 * the ref still checked out as far as Git is concerned, the branch cleanup
 * could never succeed either. Nothing has been finalized at this point, so a
 * refusal here leaves the record untouched.
 *
 * Called where a prune is the ONLY evidence. The branch that catches a failed
 * `git worktree remove` already probed registration to get there, and pruning
 * cannot re-register a worktree, so it needs no second probe.
 */
async function assertGitUnregistered(row: WorktreeRow): Promise<void> {
  if (
    !(await isRegisteredWorktree(
      checkoutSideOf(row),
      row.mainRepoRoot,
      row.path,
    ))
  )
    return;
  throw new WorktreeRemovalBlockedError(
    `Git still registers ${row.path} as a worktree after pruning it, which usually means it is locked. Run git worktree unlock ${row.path} in ${row.mainRepoRoot} (or git worktree remove --force it) and try again. Nothing was removed.`,
  );
}

/**
 * Delete a checkout directory Git has already stopped registering, repairing
 * what can be repaired. Returns what is still in the way, if anything.
 */
async function removeUnregisteredCheckout(
  row: WorktreeRow,
): Promise<string | undefined> {
  const result = await removeManagedTreeOn(checkoutSideOf(row), row.path, {
    reclaim: reclaimFor(row),
  });
  if (result.removed) return undefined;
  const sentence = result.residue
    ? residueSentence(result.residue, result.reclaimReason)
    : `${row.path} could not be deleted.`;
  console.warn(
    `[worktrees] ${row.path} survived removal of worktree ${row.id}: ${sentence}`,
  );
  return sentence;
}

/**
 * The local guards {@link removeWorktree} asks before it mutates anything: no
 * merge in progress, a repository that can still inspect the checkout, no
 * uncommitted files (all three answered by `force`) and a checkout this server
 * may delete (never answered by `force`). Throws the typed
 * `WorktreeRemovalBlockedError`, which proves nothing was changed.
 *
 * Exported so a deferred removal can ask the SAME questions up front, while
 * its requester can still act on a refusal (`sessionSelfSettle.ts`).
 */
export async function assertWorktreeRemovable(
  row: WorktreeRow,
  opts: Pick<RemoveWorktreeOptions, "force"> = {},
): Promise<{ repositoryGone: boolean }> {
  const side = checkoutSideOf(row);
  const { gitOptionalExit } = checkoutGitOn(side);
  if (!opts.force && row.mergeStateJson) {
    const phase = (JSON.parse(row.mergeStateJson) as { phase?: string }).phase;
    if (
      phase === "merging" ||
      phase === "conflicts" ||
      phase === "agent_resolving"
    ) {
      throw new WorktreeRemovalBlockedError(
        "A merge is in progress for this worktree. Finish or abort it first.",
      );
    }
  }

  // The repository itself is gone (deleted, moved, or a temporary one): no Git
  // command can run in it, and the branch went with it. What is left is the
  // record and possibly a checkout folder that outlived it, which nothing can
  // inspect for uncommitted work any more, so only force deletes that folder.
  const files = checkoutFilesOn(side);
  const exists = (path: string): Promise<boolean> =>
    files.pathExists(path, path);
  const repositoryGone = !(await exists(row.mainRepoRoot));
  if (repositoryGone && !opts.force && (await exists(row.path)))
    throw new WorktreeRemovalBlockedError(
      `Repository ${row.mainRepoRoot} no longer exists, so ${row.path} cannot be checked for uncommitted work. Force-remove to delete it.`,
    );

  // Deletability is checked for EVERY removal, forced or not, before fetching
  // or mutating Git — and before asking Git anything: force cannot make
  // another user's files deletable, and no content answer changes that.
  if (await exists(row.path)) await assertCheckoutDeletable(row);
  if (!opts.force && (await exists(row.path))) {
    if (
      !repositoryGone &&
      (await isRegisteredWorktree(side, row.mainRepoRoot, row.path))
    ) {
      // The shared scan: what the cleanup queue classified from.
      const scan = await scanForRemoval(side, row.path);
      if (scan.changes > 0)
        throw new WorktreeRemovalBlockedError(
          "Worktree has uncommitted changes. Commit them or force-remove to discard.",
        );
      if (scan.unaccounted.count > 0)
        throw new WorktreeRemovalBlockedError(unaccountedMessage(scan));
    } else {
      // Unregistered leftovers of a partial removal: Git cannot scan them,
      // and the recovery path only finishes deleting what Git already let go.
      const status = await gitOptionalExit(
        ["status", "--porcelain=v1", "-uall", "--ignore-submodules=none"],
        row.path,
      );
      if (status.stdout.trim()) {
        throw new WorktreeRemovalBlockedError(
          "Worktree has uncommitted changes. Commit them or force-remove to discard.",
        );
      }
    }
  }
  return { repositoryGone };
}

/**
 * Remove a worktree, refusing dirty files unless forced. Optional branch
 * deletion also requires proof that the exact tip is delivered or preserved.
 *
 * The worktree's removal gate is closed for the whole call, before the first
 * `await`: no session can be linked to it and no review comment or set can be
 * published on it (or on the main checkout naming its branch) while any check
 * below runs, so nothing those checks did not see is purged with it.
 */
export async function removeWorktree(
  id: string,
  opts: RemoveWorktreeOptions = {},
): Promise<void> {
  if (isMainWorktreeId(id))
    throw new Error("The main checkout cannot be removed.");
  const releaseGate = enterWorktreeRemoval(id);
  try {
    await removeWorktreeGated(id, opts);
  } finally {
    releaseGate();
  }
}

async function removeWorktreeGated(
  id: string,
  opts: RemoveWorktreeOptions,
): Promise<void> {
  const row = getWorktree(id);
  if (!row) throw new Error("Unknown worktree.");
  const side = checkoutSideOf(row);
  const { git, repoLockKey } = checkoutGitOn(side);
  const retryBranchOnly = row.status === "removed";
  if (retryBranchOnly && (!opts.deleteBranch || !row.branchCleanupOid))
    throw new Error("Unknown worktree.");

  const files = checkoutFilesOn(side);
  const exists = (path: string): Promise<boolean> =>
    files.pathExists(path, path);
  const repositoryGone = retryBranchOnly
    ? false
    : (await assertWorktreeRemovable(row, opts)).repositoryGone;

  // Fetch only if the available receipts do not already prove safety. Never
  // move a local base, and never hold the repository lock across the network.
  let containmentBase = opts.branchContainmentBase;
  let remoteHeads: string[] = [];
  if (!opts.force && opts.deleteBranch && !repositoryGone) {
    const branch = await probeLocalBranch(row);
    if (
      branch.kind === "present" &&
      !(await worktreeBranchDelivered(row, branch.oid, containmentBase))
    ) {
      remoteHeads = await remoteDeliveryHeads(row);
      if (
        !(await worktreeBranchDelivered(
          row,
          branch.oid,
          containmentBase,
          remoteHeads,
        ))
      ) {
        containmentBase ??= await refreshRemovalBase(row).catch(
          () => undefined,
        );
      }
    }
  }

  /**
   * Whatever still runs in the checkout goes before Git deletes it, or a dev
   * server rewrites its cache into the deleted folder. Called under the repo
   * lock after every refusal of our own; what can still refuse afterwards is
   * Git's own check of a tree that changed in the meantime.
   */
  const releaseCheckout = async (): Promise<void> => {
    await opts.stopTrackedWork?.().catch((err: unknown) => {
      console.warn(
        `[worktrees] stopping background work before removing ${row.path} failed: ${errorText(err)}`,
      );
    });
    const stopped = await checkoutLifecycleOn(
      checkoutSideOf(row),
    ).stopProcesses(row.path);
    if (stopped.terminated.length > 0)
      console.info(
        `[worktrees] stopped ${stopped.terminated.length} process(es) still running in ${row.path}${
          stopped.killed.length > 0
            ? ` (${stopped.killed.length} needed SIGKILL)`
            : ""
        }.`,
      );
  };

  /**
   * The LAST look before anything is deleted (`docs/worktree-ownership.md`,
   * I3): under the repository lock, after tracked work stopped, the content
   * scan and then the caller's blockers must hold NOW, not only when they were
   * sampled.
   * Throws and deletes nothing otherwise. For a registered checkout it answers
   * the `--force` Git may use, re-derived from this same scan.
   */
  const verifyAtDestruction = async (registered: boolean): Promise<boolean> => {
    let force = opts.force === true;
    if (!force && registered) {
      const scan = await scanForRemoval(side, row.path);
      if (scan.changes > 0)
        throw new WorktreeRemovalBlockedError(
          "Worktree has uncommitted changes. Commit them or force-remove to discard.",
        );
      if (scan.unaccounted.count > 0)
        throw new WorktreeRemovalBlockedError(unaccountedMessage(scan));
      force = await deriveSubmoduleForce(side, row.path, scan);
    }
    // The idle rule LAST, after every git read: a session that became blocked
    // while the scans ran is seen, and nothing but Git's own removal follows.
    const notIdle = await opts.verifyIdle?.();
    if (notIdle) throw new WorktreeNoLongerIdleError(notIdle);
    return force;
  };

  let finalized = false;
  /** What is still on disk once Git has stopped registering the checkout. */
  let residue: string | undefined;
  try {
    // A missing repository has no common git dir to resolve; its root is the
    // key `repoLockKey` falls back to for any path that is not a repository.
    const lockKey = repositoryGone
      ? row.mainRepoRoot
      : await repoLockKey(row.mainRepoRoot);
    await withRepoLock(lockKey, async () => {
      // A queued retry must re-read its durable claim only after acquiring the
      // repo lock. A second waiter cannot act on an oid the first already cleared.
      let branchCleanupOid = retryBranchOnly
        ? (getWorktree(id)?.branchCleanupOid ?? null)
        : null;
      let branchAlreadyAbsent = false;
      if (retryBranchOnly && !branchCleanupOid)
        throw new Error("Unknown worktree.");
      if (repositoryGone) {
        branchAlreadyAbsent = true;
      } else if (!retryBranchOnly && opts.deleteBranch) {
        const branch = await probeLocalBranch(row);
        branchCleanupOid = branch.kind === "present" ? branch.oid : null;
        branchAlreadyAbsent = branch.kind === "absent";
        // Re-prove the exact ref under the lock BEFORE checkout removal, not
        // just at branch cleanup. A queued commit may have changed the tip.
        if (
          !opts.force &&
          branch.kind === "present" &&
          !(await worktreeBranchDelivered(
            row,
            branch.oid,
            containmentBase,
            remoteHeads,
          ))
        ) {
          throw new WorktreeRemovalBlockedError(
            `Branch ${row.branch} has commits not merged into ${row.baseBranch} or preserved by a remote ref or merged pull request. Merge first, keep the branch, or force-remove to lose them.`,
          );
        }
      }
      if (!retryBranchOnly) {
        // Historical malformed reply chains must be caught before Git removes
        // the checkout; normal inserts cannot create a cross-scope parent.
        assertWorktreeCommentsDeletable(id);
        if (repositoryGone) {
          // Nothing registers the checkout any more; only a surviving folder
          // (force already required above) needs deleting.
          if (await exists(row.path)) {
            await releaseCheckout();
            await verifyAtDestruction(false);
            residue = await removeUnregisteredCheckout(row);
          } else await verifyAtDestruction(false);
        } else if (!(await exists(row.path))) {
          // Folder already gone (deleted externally): Git cleanup must still
          // succeed before comment lifetime can end.
          await verifyAtDestruction(false);
          await git(["worktree", "prune"], row.mainRepoRoot);
          await assertGitUnregistered(row);
        } else if (
          await isRegisteredWorktree(side, row.mainRepoRoot, row.path)
        ) {
          // Refuses before tracked work is stopped; asked again below.
          if (!opts.force) await deriveSubmoduleForce(side, row.path);
          await releaseCheckout();
          const force = await verifyAtDestruction(true);
          const args = [
            "worktree",
            "remove",
            ...(force ? ["--force"] : []),
            row.path,
          ];
          try {
            await git(args, row.mainRepoRoot);
          } catch (err) {
            // `git worktree remove` is NOT atomic: it deletes its
            // administrative directory even when removing the working tree
            // failed. Which half happened decides everything, so ask rather
            // than assume — still registered means nothing durable happened and
            // the caller's guarantee ("nothing was removed") still holds.
            if (await isRegisteredWorktree(side, row.mainRepoRoot, row.path))
              throw err;
            console.warn(
              `[worktrees] git unregistered ${row.path} but could not delete it: ${errorText(err)}`,
            );
            residue = await removeUnregisteredCheckout(row);
            await git(["worktree", "prune"], row.mainRepoRoot);
          }
        } else {
          // On disk but unregistered: an earlier partial removal already took
          // Git's half. Finish the directory and let the record follow, which is
          // what unsticks a row whose every retry answered "not a working tree".
          await git(["worktree", "prune"], row.mainRepoRoot);
          await releaseCheckout();
          await verifyAtDestruction(false);
          residue = await removeUnregisteredCheckout(row);
          if (!residue) await assertGitUnregistered(row);
        }
        const deletedThreadIds = listWorktreeCommentRows(id)
          .filter((comment) => !comment.parentId)
          .map((comment) => comment.id);
        const deletedReviewSetIds = listReviewSets(id).map((set) => set.id);
        const deletedComments = finalizeWorktreeRemoval(id, branchCleanupOid);
        finalized = true;
        // A probe still running for it completes into nothing.
        forgetPresence(checkoutSideOf(row), row.path);
        console.info(
          `[worktrees] deleted ${deletedComments} review comment(s) for removed worktree ${id}.`,
        );
        await broadcastComments(id, deletedThreadIds, deletedReviewSetIds);
        if (opts.deleteBranch && branchAlreadyAbsent)
          purgeMainCommentsForBranchSubject(row, "branch-deleted");
      }
      if (opts.deleteBranch && branchCleanupOid) {
        try {
          await deletePendingWorktreeBranch(
            row,
            branchCleanupOid,
            opts.force,
            containmentBase,
            remoteHeads,
          );
        } catch (err) {
          // Both facts have to survive. The branch error owns the throw — it
          // carries the oid-bound retry — so the directory that is still on
          // disk rides along in its message; losing it would leave the user
          // with a folder nobody ever mentioned, and a successful retry would
          // erase the only chance to say so.
          if (residue && err instanceof WorktreeBranchCleanupError)
            throw new WorktreeBranchCleanupError(
              `${err.message} The checkout directory is also still on disk: ${residue} Delete it with sudo rm -rf ${row.path}.`,
              err.worktreeId,
              err.branch,
              err.expectedOid,
              err.retryable,
              { cause: err },
            );
          throw err;
        }
      }
    });
  } finally {
    if (finalized) {
      await unregisterWorktree(id).catch(() => undefined);
      // Fire-and-forget: computing the list probes every project's main repo,
      // which must not sit in the critical path of a create/remove.
      void broadcastWorktreeList().catch(() => undefined);
    }
  }
  // Reached only when the record IS gone: Git no longer registers the checkout
  // and the row is a tombstone, so the two agree. What is left is a directory
  // the user has to delete, and saying so is the last thing this owes them.
  if (residue)
    throw new WorktreeDirectoryResidueError(
      `Removed the ${row.branch} worktree, but its directory is still on disk: ${residue} Delete it with sudo rm -rf ${row.path}.`,
      id,
      row.path,
    );
}

type LocalBranchProbe = { kind: "absent" } | { kind: "present"; oid: string };

async function probeLocalBranch(row: WorktreeRow): Promise<LocalBranchProbe> {
  const { git, gitOptionalExit } = checkoutGitOn(checkoutSideOf(row));
  const ref = `refs/heads/${row.branch}`;
  // `--verify --quiet` rather than `--exists`: exit 1 means "no such ref" and
  // anything else means the probe itself failed, which is the distinction this
  // guard needs, and unlike `--exists` (git 2.43+) it works on the git shipped
  // by the CI container.
  const exists = await gitOptionalExit(
    ["show-ref", "--verify", "--quiet", ref],
    row.mainRepoRoot,
  );
  if (exists.code === 1) return { kind: "absent" };
  if (exists.code !== 0)
    throw new Error(
      `git could not determine whether ${ref} exists: ${exists.stderr.trim() || `exit ${exists.code}`}`,
    );
  const resolved = await git(
    ["rev-parse", "--verify", `${ref}^{commit}`],
    row.mainRepoRoot,
  );
  const oid = resolved.stdout.trim();
  if (!oid) throw new Error(`git returned no oid for ${ref}.`);
  return { kind: "present", oid };
}

async function deletePendingWorktreeBranch(
  row: WorktreeRow,
  expectedOid: string,
  force = false,
  containmentBase = row.baseBranch,
  remoteHeads: readonly string[] = [],
): Promise<void> {
  const { git } = checkoutGitOn(checkoutSideOf(row));
  let branch: LocalBranchProbe;
  try {
    branch = await probeLocalBranch(row);
  } catch (cause) {
    throw new WorktreeBranchCleanupError(
      `Worktree was removed, but branch ${row.branch} could not be inspected: ${errorText(cause)}`,
      row.id,
      row.branch,
      expectedOid,
      true,
      { cause },
    );
  }
  if (branch.kind === "absent") {
    purgeMainCommentsForBranchSubject(row, "branch-deleted");
    clearPendingBranchClaim(row, expectedOid);
    return;
  }
  if (branch.oid !== expectedOid) {
    clearPendingBranchClaim(row, expectedOid);
    throw new WorktreeBranchCleanupError(
      `Branch ${row.branch} changed after worktree removal; the newer branch was not deleted.`,
      row.id,
      row.branch,
      expectedOid,
      false,
    );
  }
  let worktreeList: string;
  try {
    worktreeList = (
      await git(["worktree", "list", "--porcelain"], row.mainRepoRoot)
    ).stdout;
  } catch (cause) {
    throw new WorktreeBranchCleanupError(
      `Worktree was removed, but branch ${row.branch} checkout state could not be inspected: ${errorText(cause)}`,
      row.id,
      row.branch,
      expectedOid,
      true,
      { cause },
    );
  }
  if (
    worktreeList
      .split("\n")
      .some((line) => line === `branch refs/heads/${row.branch}`)
  ) {
    throw new WorktreeBranchCleanupError(
      `Worktree was removed, but branch ${row.branch} is checked out in another worktree and was not deleted.`,
      row.id,
      row.branch,
      expectedOid,
      true,
    );
  }
  if (!force) {
    let contained: boolean;
    try {
      contained = await worktreeBranchDelivered(
        row,
        expectedOid,
        containmentBase,
        remoteHeads,
      );
    } catch (cause) {
      throw new WorktreeBranchCleanupError(
        `Worktree was removed, but branch ${row.branch} containment could not be inspected: ${errorText(cause)}`,
        row.id,
        row.branch,
        expectedOid,
        true,
        { cause },
      );
    }
    if (!contained) {
      throw new WorktreeBranchCleanupError(
        `Worktree was removed, but branch ${row.branch} could not be deleted because it is not contained in ${row.baseBranch}. Retry with force only to discard it.`,
        row.id,
        row.branch,
        expectedOid,
        true,
      );
    }
  }
  try {
    // The expected old oid makes deletion atomic with the identity check: even
    // an external ref rewrite in this narrow window cannot delete its replacement.
    await git(
      ["update-ref", "-d", `refs/heads/${row.branch}`, expectedOid],
      row.mainRepoRoot,
    );
  } catch (cause) {
    throw new WorktreeBranchCleanupError(
      `Worktree was removed, but branch ${row.branch} could not be deleted: ${errorText(cause)}`,
      row.id,
      row.branch,
      expectedOid,
      true,
      { cause },
    );
  }
  purgeMainCommentsForBranchSubject(row, "branch-deleted");
  clearPendingBranchClaim(row, expectedOid);
}

function clearPendingBranchClaim(row: WorktreeRow, expectedOid: string): void {
  try {
    if (!clearWorktreeBranchCleanup(row.id, expectedOid))
      throw new Error("the pending claim no longer matched");
  } catch (cause) {
    throw new WorktreeBranchCleanupError(
      `Worktree was removed, but branch ${row.branch} cleanup state could not be updated: ${errorText(cause)}`,
      row.id,
      row.branch,
      expectedOid,
      true,
      { cause },
    );
  }
}

/**
 * Whether deleting the branch would lose work not proven delivered into the
 * base, preserved on a remote ref, or covered by a merged PR's observed head.
 */
export async function hasUnmergedCommits(
  row: WorktreeRow,
  containmentBase = row.baseBranch,
): Promise<boolean> {
  const branch = await probeLocalBranch(row);
  if (branch.kind === "absent") return false;
  if (await worktreeBranchDelivered(row, branch.oid, containmentBase))
    return false;
  return !(await worktreeBranchDelivered(
    row,
    branch.oid,
    containmentBase,
    await remoteDeliveryHeads(row),
  ));
}

/* --------------------------------- listing -------------------------------- */

/**
 * All worktree records for the section/inspector: the synthetic main record of
 * every git-backed project (sorted first within its project) followed by that
 * project's spawned worktrees.
 */
export async function listWorktreeRecords(
  projectId?: string,
): Promise<WorktreeRecord[]> {
  // One read of the spawn edges for the whole build, not one per row.
  const parents = sessionStore.spawnedParentByChild();
  const spawned = listWorktrees({
    ...(projectId !== undefined ? { projectId } : {}),
  }).map((row) => toRecord(row, false, parents));
  const projectIds = projectId
    ? [projectId]
    : listProjects().map((project) => project.id);
  // Bounded fan-out (+ the resolveMainRepo cache) so listing across many
  // projects never spawns hundreds of concurrent git processes.
  const mains = (
    await mapLimit(projectIds, 8, (id) => resolveMainWorktreeRow(id))
  )
    .filter((row): row is WorktreeRow => row !== undefined)
    .map((row) => toRecord(row, true));

  const byProject = new Map<string, WorktreeRecord[]>();
  for (const record of [...mains, ...spawned]) {
    const list = byProject.get(record.projectId) ?? [];
    list.push(record);
    byProject.set(record.projectId, list);
  }
  // Main first within each project; spawned worktrees keep creation order.
  return [...byProject.values()].flatMap((list) =>
    list.sort((a, b) => (b.isMain ? 1 : 0) - (a.isMain ? 1 : 0)),
  );
}

/**
 * The same set as {@link listWorktreeRecords} but as ROWS, for the callers that
 * need to act on a checkout (hosting lookups) rather than describe one. Main
 * checkouts are included because they carry CI for the base branch, and their
 * resolution is the cached `resolveMainWorktreeRow` path.
 */
export async function listWorktreeRows(): Promise<WorktreeRow[]> {
  const spawned = listWorktrees({});
  const mains = (
    await mapLimit(
      listProjects().map((project) => project.id),
      8,
      (id) => resolveMainWorktreeRow(id),
    )
  ).filter((row): row is WorktreeRow => row !== undefined);
  return [...mains, ...spawned];
}

/**
 * Broadcast the current worktree list, COALESCED and SERIALIZED. Callers fire
 * this without awaiting (create/remove), and the list is computed asynchronously
 * (main-repo resolution). Running these concurrently would let a slower/older
 * computation land after a newer one and re-send a stale list (e.g. a create's
 * broadcast finishing after a remove's). One computation runs at a time; any
 * request that arrives while running sets a pending flag so the loop recomputes
 * from CURRENT state and sends again — the last send always reflects latest.
 */
let broadcastRunning = false;
let broadcastPending = false;

/** A relation-only change still invalidates the worktree list projection. */
export function broadcastWorktreeEdgeChange(): void {
  void broadcastWorktreeList().catch(() => undefined);
}

export async function broadcastWorktreeList(): Promise<void> {
  broadcastPending = true;
  if (broadcastRunning) return;
  broadcastRunning = true;
  try {
    while (broadcastPending) {
      broadcastPending = false;
      const worktrees = await listWorktreeRecords();
      worktreeBroadcaster().broadcast({
        type: "worktreeList",
        worktrees,
        updatedAt: Date.now(),
      });
    }
  } finally {
    broadcastRunning = false;
  }
}

/** One row's record, as a list build would state it. */
export function worktreeRecordOf(row: WorktreeRow): WorktreeRecord {
  return toRecord(row);
}

function toRecord(
  row: WorktreeRow,
  isMain = false,
  parents?: ReadonlyMap<string, string>,
): WorktreeRecord {
  const sessionIds = sessionIdsForWorktree(row.id);
  const creator = isMain ? undefined : creatorSessionIdByWorktree().get(row.id);
  return {
    id: row.id,
    projectId: row.projectId,
    ...(isMain ? { isMain: true } : {}),
    mainRepoRoot: row.mainRepoRoot,
    path: row.path,
    branch: row.branch,
    baseBranch: row.baseBranch,
    baseCommit: row.baseCommit,
    status: row.status,
    sessionIds,
    taskIds: taskIdsForWorktree(row.id),
    ...(creator ? { createdBySessionId: creator } : {}),
    ...(isMain
      ? {}
      : {
          treeSessionIds: withCoordinators(
            [...(creator ? [creator] : []), ...sessionIds],
            parents ?? sessionStore.spawnedParentByChild(),
          ),
        }),
    ...(!isMain && row.purpose ? { purpose: row.purpose } : {}),
    ...pullRequestProjection(row.id),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.removedAt !== null ? { removedAt: row.removedAt } : {}),
    ...mergeProjection(row),
  };
}

/**
 * The holders and every coordinator above each, walked up the spawn edges; a
 * cycle (no real spawn makes one) stops. Holders first, in their order.
 */
function withCoordinators(
  holders: readonly string[],
  parents: ReadonlyMap<string, string>,
): string[] {
  const tree = new Set(holders);
  for (const holder of holders)
    for (
      let parent = parents.get(holder);
      parent !== undefined && !tree.has(parent);
      parent = parents.get(parent)
    )
      tree.add(parent);
  return [...tree];
}

function pullRequestProjection(worktreeId: string): {
  pullRequest?: SessionPullRequestSummary;
} {
  const summary = pullRequestSummaryForWorktree(worktreeId);
  return summary ? { pullRequest: summary } : {};
}

/**
 * The phase of a merge that has NOT finished, from persisted state. Carried on
 * the record so a reconnecting browser learns about a merge stuck on conflicts:
 * `worktreeMergeUpdate` is an event, and an event that fired before you
 * subscribed is an event you never hear.
 */
function mergeProjection(row: WorktreeRow): {
  mergePhase?: WorktreeMergePhase;
  mergeMessage?: string;
} {
  if (!row.mergeStateJson) return {};
  try {
    const state = JSON.parse(row.mergeStateJson) as {
      phase?: WorktreeMergePhase;
      message?: string;
    };
    if (!state.phase || state.phase === "idle" || state.phase === "done")
      return {};
    const message = boundMergeMessage(state.message);
    return {
      mergePhase: state.phase,
      ...(message ? { mergeMessage: message } : {}),
    };
  } catch {
    return {};
  }
}
