/**
 * What a checkout holds that removal would delete and git cannot restore: the
 * ONE content scan the cleanup classification, every removal guard and the
 * last check before Git deletes the checkout all read
 * (`docs/worktree-ownership.md`, I1). The list can never call Ready what
 * removal would refuse, because both ask this same question the same way.
 *
 * `git worktree remove` refuses modified and untracked files, but it deletes
 * every file git IGNORES without asking: a `.env`, a local database, a scratch
 * export. And it deletes, unseen, whatever sits in a directory git does not
 * look into at all: a submodule path that was never initialized or was
 * deinitialized (`git submodule deinit`) keeps its directory, and git neither
 * tracks nor ignores what is put there. Nor does it look at a tracked file
 * flagged `skip-worktree` or `assume-unchanged`, the usual way to keep a
 * machine-local config edit out of commits. None of these shows in any status.
 *
 * Rebuildable caches — `node_modules`, build output, tool caches — are left
 * out: every JavaScript checkout has them, and a rule that stopped on them
 * would stop on everything. Anything else counts, including an ignored
 * directory this list does not know.
 *
 * Populated submodules are asked too, at every depth: a superproject's own
 * `ls-files` and `status` never descend into a gitlink for ignored content,
 * and a submodule checkout is exactly what makes removal pass `--force`
 * (`worktrees.ts` `deriveSubmoduleForce`), which deletes everything in it.
 */
import { join, relative } from "node:path";
import type {
  CleanupEvidenceSample,
  WorktreeCleanupReport,
} from "@assistant/shared";
import { checkoutFailureOf, checkoutFilesOn } from "../checkoutFileAccess.ts";
import { checkoutGitOn } from "../gitExec.ts";
import type { CheckoutSide } from "../workers/placement.ts";
import type { CleanupReadScope } from "./cleanupReadScope.ts";

/**
 * Directory names whose contents a build or install recreates. Only a WHOLE
 * ignored directory git reports under one of these names counts: with
 * `--directory` git reports such a directory once, so an ignored file it names
 * by itself — `config/build/.env` — sits in a directory git does not ignore,
 * and a cache-like name further up its path proves nothing about it.
 */
const REBUILDABLE_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  ".pnpm-store",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".vite",
  ".parcel-cache",
  ".cache",
  ".gradle",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "storybook-static",
  "test-results",
  "playwright-report",
]);

/** Single files a tool rewrites on its next run. */
const REBUILDABLE_FILE =
  /(?:^|\/)(?:\.DS_Store|\.eslintcache|[^/]*\.tsbuildinfo)$/;

/** Ignored paths a confirmation names before "and N more". */
const SAMPLE = 5;

/**
 * Whether an ignored path, as `git ls-files --directory` reports it (`dir/` for
 * a whole directory), is a rebuildable cache.
 */
export function isRebuildableIgnoredPath(path: string): boolean {
  if (path.endsWith("/")) {
    const name = path.replace(/\/+$/, "").split("/").pop() ?? "";
    return REBUILDABLE_SEGMENTS.has(name);
  }
  return REBUILDABLE_FILE.test(path);
}

/** How many paths a scan found, with the first few named. */
interface PathSample {
  count: number;
  sample: string[];
}

/** Part of the checkout could not be read, so what removal deletes is unknown. */
export class CheckoutContentUnverifiableError extends Error {
  override readonly name = "CheckoutContentUnverifiableError";
  constructor(
    /** The directory that could not be read, relative to the checkout. */
    readonly where: string,
    detail: string,
  ) {
    super(`${where || "The checkout"} could not be read: ${detail}`);
  }
}

/** Every directory git reports it could not open; a status that skipped one says nothing about it. */
function unreadableDirectory(stderr: string): string | undefined {
  return /could not open directory '([^']*)'/.exec(stderr)?.[1];
}

/** What {@link walkGitlinks} found under a checkout. */
interface GitlinkWalk {
  /** Populated submodule checkouts, absolute, at every depth. */
  populated: string[];
  /** Gitlink directories with no checkout that still hold something, absolute. */
  unaccounted: string[];
}

/**
 * Every gitlink under `root`, recursively through populated submodules. A
 * gitlink whose directory has a `.git` is a checkout and is walked into; one
 * without is a submodule never initialized or since deinitialized, whose
 * directory git ignores entirely — anything in it is unaccounted for. Throws
 * {@link CheckoutContentUnverifiableError} when an index or such a directory
 * cannot be read.
 */
async function walkGitlinks(
  side: CheckoutSide,
  root: string,
  report?: {
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
    walk: GitlinkWalk;
    scope: CleanupReadScope;
  },
): Promise<GitlinkWalk> {
  const { gitOptionalExit, gitReadOnlyOptionalExit } = checkoutGitOn(side);
  const files = report
    ? report.scope.files(side, report.signal)
    : checkoutFilesOn(side);
  const reportGit = (
    args: string[],
    path: string,
    context: NonNullable<typeof report>,
  ) =>
    context.scope.wait(context.signal, () =>
      gitReadOnlyOptionalExit(args, path, context.signal, context.env),
    );
  const walk: GitlinkWalk = report?.walk ?? { populated: [], unaccounted: [] };
  const pending = [root];
  const visited = new Set([root]);
  while (pending.length) {
    const dir = pending.shift()!;
    // `-z` so a path Git would otherwise quote still resolves on disk.
    const args = ["ls-files", "--stage", "-z"];
    const staged = report
      ? await reportGit(args, dir, report)
      : await gitOptionalExit(args, dir);
    if (staged.code !== 0 || (report && staged.stderr))
      throw new CheckoutContentUnverifiableError(
        relative(root, dir),
        "its index could not be read",
      );
    for (const entry of staged.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const path = join(dir, entry.slice(entry.indexOf("\t") + 1));
      if (report) {
        report.signal.throwIfAborted();
        if (visited.has(path)) continue;
        if (visited.size > 64)
          throw new CheckoutContentUnverifiableError(
            relative(root, dir),
            "submodule scan limit reached",
          );
        visited.add(path);
      }
      if (await files.pathExists(root, join(path, ".git"))) {
        if (report) {
          const physical = await files.realpath(root, path);
          const relativePath = relative(root, path);
          const expected = join(await files.realpath(root, root), relativePath);
          const top = await reportGit(
            ["rev-parse", "--show-toplevel"],
            path,
            report,
          );
          if (
            physical !== expected ||
            top.code !== 0 ||
            (await files.realpath(root, top.stdout.trim())) !== physical
          )
            throw new CheckoutContentUnverifiableError(
              relativePath,
              "submodule checkout identity changed",
            );
        }
        walk.populated.push(path);
        pending.push(path);
        continue;
      }
      let entries: unknown[];
      try {
        entries = await files.readDir(root, path);
      } catch (err) {
        // Only an answered "not there" is absence; any other failure, and
        // every Worker failure, leaves its content unknown.
        const code = (err as NodeJS.ErrnoException).code;
        if (
          checkoutFailureOf(err) === "filesystem" &&
          (code === "ENOENT" || code === "ENOTDIR")
        )
          continue;
        throw new CheckoutContentUnverifiableError(
          relative(root, path),
          "its directory could not be listed",
        );
      }
      if (entries.length > 0) walk.unaccounted.push(path);
    }
  }
  return walk;
}

/**
 * Populated submodule checkouts under `root`, recursively, as absolute paths.
 * Throws {@link CheckoutContentUnverifiableError} when an index cannot be
 * read: an interior would go unchecked.
 */
export async function populatedSubmodules(
  side: CheckoutSide,
  root: string,
): Promise<string[]> {
  return (await walkGitlinks(side, root)).populated;
}

/** What removal would delete that git cannot restore. */
export interface CheckoutContentScan {
  /**
   * Entries of `git status --porcelain=v1 -uall --ignore-submodules=none`:
   * modified, staged and untracked files. `none`, because a submodule's
   * `ignore = all` or `dirty` would hide exactly the changes removal deletes.
   */
  changes: number;
  /** Ignored paths that are not rebuildable caches, superproject and submodules. */
  ignored: PathSample;
  /** The part of {@link ignored} inside submodules: what a derived `--force` adds. */
  submoduleIgnored: PathSample;
  /**
   * What git status cannot vouch for: a gitlink directory without a checkout
   * that still holds something (relative, with a trailing `/`), and a tracked
   * file whose index flag hides its edits (named with the flag).
   */
  unaccounted: PathSample;
  /** Whether it has a populated submodule checkout. */
  hasSubmoduleCheckout: boolean;
}

function answerOf(paths: readonly string[]): PathSample {
  return { count: paths.length, sample: paths.slice(0, SAMPLE) };
}

/**
 * Whether a skip-worktree path holds a directory entry, by `lstat`: a file, a
 * directory, a symlink (dangling or not) or anything else is present, since
 * removal deletes the entry itself, not what a link points at. Only an answered
 * ENOENT is absent (a sparse checkout left it out); any other failure, a
 * Worker's included, leaves it unknown and so counts as present.
 */
async function skipWorktreeEntryPresent(
  side: CheckoutSide,
  root: string,
  path: string,
): Promise<boolean> {
  try {
    await checkoutFilesOn(side).inspect(root, path, { follow: false });
    return true;
  } catch (err) {
    return !(
      checkoutFailureOf(err) === "filesystem" &&
      (err as NodeJS.ErrnoException).code === "ENOENT"
    );
  }
}

/**
 * The tracked files of one checkout whose edits `git status` and
 * `git worktree remove` cannot see, from `git ls-files -v -z`: a lowercase tag
 * is `assume-unchanged`, and `S`/`s` is `skip-worktree`, which counts unless
 * its path is answered absent (sparse checkout leaves it out, holding
 * nothing). Either flag keeps a machine-local edit out of every status, so its
 * bytes are only here; whether they differ from the index is not asked.
 */
async function indexFlagged(
  side: CheckoutSide,
  root: string,
  listed: string,
  report?: { signal: AbortSignal; scope: CleanupReadScope },
): Promise<string[]> {
  const flagged: string[] = [];
  let probes = 0;
  for (const entry of listed.split("\0")) {
    if (entry.length < 3 || entry[1] !== " ") continue;
    const tag = entry[0]!;
    const file = entry.slice(2);
    if (tag === "S" || tag === "s") {
      if (report && ++probes > 64)
        throw new CheckoutContentUnverifiableError(
          "",
          "index flag scan limit reached",
        );
      const probe = () =>
        skipWorktreeEntryPresent(side, root, join(root, file));
      if (await (report ? report.scope.wait(report.signal, probe) : probe()))
        flagged.push(`${file} (skip-worktree)`);
    } else if (tag !== tag.toUpperCase())
      flagged.push(`${file} (assume-unchanged)`);
  }
  return flagged;
}

const CONTENT_STATUS_ARGS = [
  "status",
  "--porcelain=v1",
  "-uall",
  "--ignore-submodules=none",
  "-z",
];
const CONTENT_IGNORED_ARGS = [
  "ls-files",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "-z",
];

/**
 * Scan the checkout at `path`: its status, its ignored files, the tracked
 * files an index flag hides and the gitlink directories git does not look
 * into, in the superproject and every populated submodule. Fails CLOSED: an index, a directory or a status git could not
 * fully read throws {@link CheckoutContentUnverifiableError}, never "clean".
 */
export async function scanCheckoutContent(
  side: CheckoutSide,
  path: string,
): Promise<CheckoutContentScan> {
  const { gitOptionalExit } = checkoutGitOn(side);
  const walk = await walkGitlinks(side, path);
  const read = async (args: string[], root: string): Promise<string> => {
    const where = relative(path, root);
    const result = await gitOptionalExit(args, root);
    if (result.code !== 0)
      throw new CheckoutContentUnverifiableError(
        where,
        `git ${args[0]} failed`,
      );
    const unreadable = unreadableDirectory(result.stderr);
    if (unreadable !== undefined)
      throw new CheckoutContentUnverifiableError(
        join(where, unreadable),
        "git could not open it",
      );
    return result.stdout;
  };
  let changes = 0;
  const ignored: string[] = [];
  const submoduleIgnored: string[] = [];
  const unaccounted = walk.unaccounted.map((dir) => `${relative(path, dir)}/`);
  for (const root of [path, ...walk.populated]) {
    const prefix = root === path ? "" : `${relative(path, root)}/`;
    for (const file of await indexFlagged(
      side,
      root,
      await read(["ls-files", "-v", "-z"], root),
    ))
      unaccounted.push(`${prefix}${file}`);
    const status = await read(CONTENT_STATUS_ARGS, root);
    // The superproject reports a dirty submodule as one entry; a submodule's
    // own entries count only when that report is missing, so nothing doubles.
    const entries = status.split("\0").filter((entry) => entry.length > 0);
    if (root === path || changes === 0) changes += entries.length;
    // `--directory` reports an ignored directory once instead of walking into
    // it, so a large cache costs one line.
    const listed = await read(CONTENT_IGNORED_ARGS, root);
    for (const entry of listed.split("\0"))
      if (entry && !isRebuildableIgnoredPath(entry)) {
        ignored.push(`${prefix}${entry}`);
        if (prefix) submoduleIgnored.push(`${prefix}${entry}`);
      }
  }
  return {
    changes,
    ignored: answerOf(ignored),
    submoduleIgnored: answerOf(submoduleIgnored),
    unaccounted: answerOf(unaccounted),
    hasSubmoduleCheckout: walk.populated.length > 0,
  };
}

/** Same probes as removal, with samples, read-only Git and per-category failures. */
export async function inspectCleanupContent(
  side: CheckoutSide,
  path: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  scope: CleanupReadScope,
): Promise<
  NonNullable<
    Extract<WorktreeCleanupReport, { status: "inspected" }>["content"]
  >
> {
  const { gitReadOnlyOptionalExit } = checkoutGitOn(side);
  const walk: GitlinkWalk = { populated: [], unaccounted: [] };
  let partial = false;
  try {
    await walkGitlinks(side, path, { signal, env, walk, scope });
  } catch {
    partial = true;
  }
  const bucket = (): CleanupEvidenceSample<string> => ({
    count: 0,
    sample: [],
    ...(partial ? { partial } : {}),
  });
  const content = {
    tracked: bucket(),
    untracked: bucket(),
    ignored: bucket(),
    unaccounted: bucket(),
    submodules: bucket(),
  };
  const add = (bucket: CleanupEvidenceSample<string>, value: string) => {
    bucket.count += 1;
    if (bucket.sample.length < SAMPLE) bucket.sample.push(value.slice(0, 512));
  };
  for (const dir of walk.unaccounted)
    add(content.unaccounted, `${relative(path, dir)}/`);
  for (const dir of walk.populated)
    add(content.submodules, relative(path, dir));
  for (const root of [path, ...walk.populated]) {
    const prefix = root === path ? "" : `${relative(path, root)}/`;
    const read = async (args: string[]) => {
      const answer = await scope.wait(signal, () =>
        gitReadOnlyOptionalExit(args, root, signal, env),
      );
      if (answer.code !== 0 || answer.stderr)
        throw new Error("Incomplete git read");
      return answer.stdout;
    };
    try {
      const entries = (await read(CONTENT_STATUS_ARGS)).split("\0");
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (!entry) continue;
        const xy = entry.slice(0, 2);
        const name = `${prefix}${entry.slice(3)}`;
        if (xy === "??") add(content.untracked, name);
        else if (/[RC]/.test(xy))
          add(content.tracked, `${prefix}${entries[++i] ?? "?"} → ${name}`);
        else add(content.tracked, name);
      }
    } catch {
      content.tracked.partial = content.untracked.partial = true;
    }
    try {
      for (const entry of (await read(CONTENT_IGNORED_ARGS)).split("\0"))
        if (entry && !isRebuildableIgnoredPath(entry))
          add(content.ignored, `${prefix}${entry}`);
    } catch {
      content.ignored.partial = true;
    }
    try {
      for (const entry of await indexFlagged(
        side,
        root,
        await read(["ls-files", "-v", "-z"]),
        { signal, scope },
      ))
        add(content.unaccounted, `${prefix}${entry}`);
    } catch {
      content.unaccounted.partial = true;
    }
  }
  return content;
}
