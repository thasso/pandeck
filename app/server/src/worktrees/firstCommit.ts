/**
 * The first commit of a brand-new repository. A project whose main checkout
 * is a fresh `git init` lists that checkout on its unborn branch
 * ({@link resolveMainRepo}), but nothing can branch from a branch with no
 * commit. Creating the first new-branch worktree therefore writes one EMPTY
 * root commit, `Initial commit`, onto that branch, and branches from it.
 *
 * Only a repository with no refs at all and no remote qualifies: an orphan
 * branch in a repository with history, or any configured remote (whose
 * history may simply not have been pulled yet), is refused with guidance
 * instead, because a commit made here could fork it. `docs/projects.md` is the
 * contract.
 *
 * The commit is plumbing: `commit-tree` of the format's empty tree, published
 * with a create-only `update-ref`. `commit-tree` runs no commit hooks; the ref
 * update runs the repository's `reference-transaction` hook, as every ref
 * update does. Neither touches the index, the working tree or untracked files,
 * and no config is written.
 */
import { checkoutGitOn, GitCommandError } from "../gitExec.ts";
import type { CheckoutSide } from "../workers/placement.ts";
import type { MainRepoInfo } from "./worktreeResolve.ts";

/** The first commit's message (user decision D10). */
const INITIAL_COMMIT_MESSAGE = "Initial commit";

/** The reflog entry of the branch the first commit creates. */
const INITIAL_COMMIT_REFLOG =
  "pandeck: empty first commit for worktree creation";

/**
 * Author AND committer when git cannot resolve the host's own identity with
 * auto-detection disabled. Set on the one `commit-tree` child, where it takes
 * precedence over any config, so a half-configured host never leaks into one
 * side of the commit.
 */
const PANDECK_IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "Pandeck",
  GIT_AUTHOR_EMAIL: "pandeck@localhost",
  GIT_COMMITTER_NAME: "Pandeck",
  GIT_COMMITTER_EMAIL: "pandeck@localhost",
};

interface FirstCommitHooks {
  /** `createWorktree`, after the pre-lock check and mkdir, before the lock. */
  beforeLock?(): void | Promise<void>;
  /** After `commit-tree`, before the final abort check and the ref write. */
  beforeRefWrite?(): void | Promise<void>;
  /** Before each eligibility command; throwing simulates its failure. */
  eligibilityProbe?(args: readonly string[]): void | Promise<void>;
}

let hooks: FirstCommitHooks | undefined;

/** Test seam: deterministic interleavings for the first-commit path. */
export function setFirstCommitHooksForTests(
  next: FirstCommitHooks | undefined,
): void {
  hooks = next;
}

/** {@link FirstCommitHooks.beforeLock}; a no-op unless a test set it. */
export async function beforeFirstCommitLock(): Promise<void> {
  await hooks?.beforeLock?.();
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw (
      signal.reason ??
      new DOMException("The operation was aborted.", "AbortError")
    );
}

/**
 * Why `main`'s unborn branch must not get an automatic first commit, worded
 * for whoever asked (user decision D3), or undefined when it may.
 *
 * Eligible only when BOTH `for-each-ref --count=1` and `remote` exit 0 with
 * empty output: neither alone is enough, since an empty clone has a remote and
 * no refs. Any other outcome of either command — a non-zero exit, a failure to
 * run, an abort, a Worker failure — rejects with that error rather than being
 * read as "no refs" or "no remote".
 */
async function firstCommitRefusal(
  side: CheckoutSide,
  projectName: string,
  main: MainRepoInfo,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { git } = checkoutGitOn(side);
  const probe = async (args: string[]): Promise<string> => {
    await hooks?.eligibilityProbe?.(args);
    return (await git(args, main.root, signal)).stdout.trim();
  };
  const refs = await probe(["for-each-ref", "--count=1"]);
  const remotes = await probe(["remote"]);
  if (!refs && !remotes) return undefined;
  const head = `Project ${projectName}'s main checkout at ${main.root} is on branch ${main.branch}, which has no commits yet, so no worktree can branch from it.`;
  return remotes
    ? `${head} If its remote already has commits, pull them into this checkout first; otherwise make a first commit there (an empty one is enough: git commit --allow-empty -m "Initial commit"). Then try again.`
    : `${head} Make a first commit there (an empty one is enough: git commit --allow-empty -m "Initial commit"), then try again.`;
}

/**
 * Whether the checkout's HEAD names a commit now. Only git's exit answers: 0
 * is born, 1 is unborn, and any other exit, a failure to run or an abort
 * rejects.
 */
async function headIsBorn(
  side: CheckoutSide,
  cwd: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const head = await checkoutGitOn(side).gitOptionalExit(
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    cwd,
    signal,
  );
  if (head.code === 0) return true;
  if (head.code === 1) return false;
  throw new GitCommandError(
    `git rev-parse --verify --quiet HEAD failed: ${head.stderr.trim() || `exit ${head.code}`}`,
    head,
    "exit",
  );
}

/**
 * Refuse, before anything is created, a request that needs a commit from a
 * main checkout whose branch is unborn and which may not get one
 * automatically. Answers whether the branch is still unborn in a brand-new
 * repository, i.e. whether a new-branch request on it makes the first commit;
 * a main checkout with a HEAD passes untouched.
 *
 * Refs found by the check may be that very branch, born since `main` was
 * resolved: another creator's first commit, or an outside writer's. So HEAD is
 * read once more, and a commit there is used like any repository's, with no
 * first commit written. Only a HEAD that is still unborn is refused.
 */
export async function refuseIneligibleUnbornMain(
  side: CheckoutSide,
  projectName: string,
  main: MainRepoInfo,
  signal?: AbortSignal,
): Promise<boolean> {
  if (main.headOid !== undefined) return false;
  const refusal = await firstCommitRefusal(side, projectName, main, signal);
  if (!refusal) return true;
  if (await headIsBorn(side, main.root, signal)) return false;
  throw new Error(refusal);
}

/**
 * Write the empty first commit onto `main`'s unborn branch. The caller holds
 * the repository lock and has already refused an ineligible repository; this
 * re-proves both under the lock, because anything outside the app may have
 * changed the repository meanwhile:
 *
 * - HEAD no longer on that unborn branch (born, switched, detached): nothing
 *   is written, and creation proceeds as for any repository. The same holds
 *   when the eligibility check finds refs because the branch was born just
 *   then.
 * - the repository is no longer eligible and the branch still unborn: refused
 *   with the D3 text.
 *
 * Identity (user decision D11) is the host's when git resolves BOTH author and
 * committer with auto-detection disabled, else Pandeck for both. Both are
 * always asked; only a git non-zero exit selects that fallback, and an abort or
 * a failure to run of either propagates, whatever the other answered.
 *
 * Once the create-only ref is written the commit is permanent: the repository
 * is simply no longer unborn, so a later failure of the same creation does not
 * undo it. A ref an outside writer created first is adopted, never
 * overwritten.
 */
export async function makeEmptyFirstCommit(
  side: CheckoutSide,
  projectName: string,
  main: MainRepoInfo,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const { git, gitOptionalExit } = checkoutGitOn(side);
  const cwd = main.root;
  const branchRef = `refs/heads/${main.branch}`;

  const symbolic = await gitOptionalExit(
    ["symbolic-ref", "--quiet", "HEAD"],
    cwd,
    signal,
  );
  if (symbolic.code !== 0 || symbolic.stdout.trim() !== branchRef) return;
  if (await headIsBorn(side, cwd, signal)) return;
  const refusal = await firstCommitRefusal(side, projectName, main, signal);
  if (refusal) {
    if (await headIsBorn(side, cwd, signal)) return;
    throw new Error(refusal);
  }

  // Format-aware: a SHA-256 repository has a different empty tree. Without
  // `-w` nothing is written; `commit-tree` resolves the well-known empty tree.
  const emptyTree = (
    await git(["hash-object", "-t", "tree", "/dev/null"], cwd, signal)
  ).stdout.trim();

  const identity = async (variable: string) =>
    (
      await gitOptionalExit(
        ["-c", "user.useConfigOnly=true", "var", variable],
        cwd,
        signal,
      )
    ).code === 0;
  // Both, never short-circuited: a committer probe that cannot run must
  // reject even when the author probe already said no.
  const author = await identity("GIT_AUTHOR_IDENT");
  const committer = await identity("GIT_COMMITTER_IDENT");
  const hostIdentity = author && committer;
  // `commit-tree` signs only with `-S`; the config guard is belt and braces.
  const commitArgs = [
    "-c",
    "user.useConfigOnly=true",
    "-c",
    "commit.gpgsign=false",
    "commit-tree",
    emptyTree,
    "-m",
    INITIAL_COMMIT_MESSAGE,
  ];
  const commit = (
    hostIdentity
      ? await git(commitArgs, cwd, signal)
      : await git(commitArgs, cwd, signal, PANDECK_IDENTITY_ENV)
  ).stdout.trim();

  // An abandoned commit object is unreferenced, harmless and invisible.
  await hooks?.beforeRefWrite?.();
  throwIfAborted(signal);
  try {
    // The empty old value makes the write create-only.
    await git(
      ["update-ref", "-m", INITIAL_COMMIT_REFLOG, branchRef, commit, ""],
      cwd,
      signal,
    );
  } catch (err) {
    if (!(err instanceof GitCommandError) || err.failureKind !== "exit")
      throw err;
    // A writer outside the app created the branch first: adopt its tip.
    const tip = await gitOptionalExit(
      ["rev-parse", "--verify", "--quiet", branchRef],
      cwd,
      signal,
    );
    if (tip.code !== 0 || !tip.stdout.trim()) throw err;
  }
}
