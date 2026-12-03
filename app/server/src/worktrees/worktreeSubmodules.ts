/**
 * Submodules on the worktree read surface: the files changed INSIDE a
 * submodule (at any nesting depth) for a change list, the one file a diff
 * opens, gitlink-aware tree listings and the comment guard's ancestry probe.
 * `docs/worktree-submodules.md` is the contract.
 *
 * Read-only and lock-free like `worktreeDiff.ts`. Every git call and checkout
 * read runs on the row's side. Before ANY git process starts inside a
 * submodule checkout, {@link verifySubmodule} proves it is the checkout of a
 * gitlink its already-verified parent reported, using side-local filesystem
 * checks only: a directory that merely holds a `.git` (an untracked clone, a
 * symlink alias, a gitfile into somebody else's repository) never runs git.
 *
 * Failure shapes: a non-zero git exit and a filesystem failure are ANSWERS (a
 * per-root fallback reason); a Worker or spawn failure rejects, as every
 * checkout read does (`docs/workers.md`).
 */
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
  WorktreeChangeFile,
  WorktreeChangeStatus,
  WorktreeSubmoduleChange,
  WorktreeSubmoduleFallback,
} from "@assistant/shared";
import {
  checkoutFailureOf,
  checkoutFilesOn,
  type CheckoutFiles,
} from "../checkoutFileAccess.ts";
import { checkoutGitOn, type GitResult } from "../gitExec.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";

/** Inner rows one change list may carry across all submodules. */
export const MAX_SUBMODULE_FILES = 2000;

/**
 * The expansion caps: inner rows, submodule roots, nesting levels below the
 * superproject, stdout per pass and stdout per change list.
 */
const DEFAULT_LIMITS = {
  files: MAX_SUBMODULE_FILES,
  roots: 32,
  depth: 4,
  passChars: 1024 * 1024,
  totalChars: 8 * 1024 * 1024,
};
let limits = DEFAULT_LIMITS;

/** Test seam: lower the caps (merged over the defaults); answers the reset. */
export function setSubmoduleLimitsForTests(
  next: Partial<typeof DEFAULT_LIMITS>,
): () => void {
  limits = { ...DEFAULT_LIMITS, ...next };
  return () => {
    limits = DEFAULT_LIMITS;
  };
}

/** A gitfile / `commondir` file is one short line. */
const MAX_POINTER_FILE_BYTES = 4096;

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ZERO_OID = /^0+$/;
const GITLINK_MODE = "160000";
const NO_MODE = "000000";

/**
 * Every git call inside a submodule: pathspecs are literal (a filename like
 * `:(glob)*` stays a filename) and a missing object is never fetched from a
 * promisor remote. Older gits ignore `GIT_NO_LAZY_FETCH`, which only loses the
 * second guarantee.
 */
const SUBMODULE_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_LAZY_FETCH: "1",
};

/**
 * The exact-index probe ({@link exactGitlinks}) needs pathspec MAGIC, which
 * `GIT_LITERAL_PATHSPECS` would disable: every pathspec it passes is built here,
 * explicitly `:(literal)` or a glob-escaped exclusion, so it clears every
 * pathspec-mode variable instead.
 */
const PROBE_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_LITERAL_PATHSPECS: undefined,
  GIT_GLOB_PATHSPECS: undefined,
  GIT_NOGLOB_PATHSPECS: undefined,
  GIT_ICASE_PATHSPECS: undefined,
  GIT_NO_LAZY_FETCH: "1",
};

/** Diff flags no user configuration may change for a read we parse. */
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];

/** A verified repository: the superproject, or a submodule checkout in it. */
export interface RepoRef {
  /** Canonical working-tree root. */
  dir: string;
  /** Canonical git dir and common dir (equal unless it has linked worktrees). */
  gitDir: string;
  commonDir: string;
  /** Superproject-relative root; `""` for the superproject. */
  prefix: string;
  depth: number;
}

/** A gitlink row of a parent listing, classified. */
export interface GitlinkRow {
  /** Parent-relative path. */
  path: string;
  kind: "modified" | Exclude<WorktreeSubmoduleFallback, `too-${string}`>;
  oldOid?: string;
  /** The committed new side (`to`'s gitlink, or the INDEX in working tree). */
  newOid?: string;
  dirty?: boolean;
}

/**
 * What the new side of a comparison is at every level: a commit (`from..to`,
 * the gitlink oids say which), or the checkout working tree (working-tree
 * scope, which also lists untracked files, or a `from`-only range).
 */
export type SubmoduleNewSide = "worktree" | "range-worktree" | "commit";

type Git = ReturnType<typeof checkoutGitOn>;

interface Ctx {
  row: WorktreeRow;
  git: Git;
  files: CheckoutFiles;
  /** Each parent repository's `submodule.<name>.ignore` map, read once. */
  ignores: Map<string, Promise<Map<string, IgnoreMode>>>;
}

function ctxOf(row: WorktreeRow): Ctx {
  const side = checkoutSideOf(row);
  return {
    row,
    git: checkoutGitOn(side),
    files: checkoutFilesOn(side),
    ignores: new Map(),
  };
}

/* ------------------------------- primitives -------------------------------- */

/** A non-zero exit answers; a spawn/Worker failure rejects. */
function gitIn(
  ctx: Ctx,
  repo: Pick<RepoRef, "dir">,
  args: string[],
  env: NodeJS.ProcessEnv = SUBMODULE_GIT_ENV,
): Promise<GitResult> {
  return ctx.git.gitReadOnlyOptionalExit(args, repo.dir, undefined, env);
}

/** A filesystem failure (the call ran and failed) reads as `undefined`. */
async function fsAnswer<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (checkoutFailureOf(error) === "filesystem") return undefined;
    throw error;
  }
}

function lstatKind(ctx: Ctx, path: string) {
  return fsAnswer(async () => {
    const info = await ctx.files.inspect(ctx.row.path, path, {
      follow: false,
    });
    return info.kind;
  });
}

function realpathOf(ctx: Ctx, path: string) {
  return fsAnswer(() => ctx.files.realpath(ctx.row.path, path));
}

/** `child` is `parent` itself or below it, by whole components. */
function isWithin(parent: string, child: string): boolean {
  if (child === parent) return true;
  const back = relative(parent, child);
  return Boolean(back) && !back.startsWith("..") && !isAbsolute(back);
}

/** A repo-relative path git could have reported: no empty/`.`/`..` part. */
function isPlainRelative(path: string): boolean {
  if (!path || isAbsolute(path) || path.includes("\0")) return false;
  return path.split("/").every((part) => part && part !== "." && part !== "..");
}

function joinPrefix(prefix: string, path: string): string {
  return prefix ? `${prefix}/${path}` : path;
}

/** Escape glob metacharacters for a `:(glob)` pathspec. */
function globEscape(path: string): string {
  return path.replace(/[\\*?[\]]/g, (char) => `\\${char}`);
}

/** Every proper ancestor directory of a repo-relative path, shallowest first. */
function ancestorsOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

/* ------------------------------ verification ------------------------------- */

/**
 * The superproject itself, trusted as the row's checkout: canonical paths for
 * the comparisons below. `undefined` when the checkout is gone or not a repo.
 */
async function resolveRowRepo(row: WorktreeRow): Promise<RepoRef | undefined> {
  const ctx = ctxOf(row);
  const dir = await realpathOf(ctx, row.path);
  if (!dir) return undefined;
  const res = await gitIn(ctx, { dir }, [
    "rev-parse",
    "--path-format=absolute",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  if (res.code !== 0) return undefined;
  const [gitDirRaw, commonDirRaw] = res.stdout.trim().split("\n");
  if (!gitDirRaw || !commonDirRaw) return undefined;
  const [gitDir, commonDir] = await Promise.all([
    realpathOf(ctx, gitDirRaw),
    realpathOf(ctx, commonDirRaw),
  ]);
  if (!gitDir || !commonDir) return undefined;
  return { dir, gitDir, commonDir, prefix: "", depth: 0 };
}

/**
 * A one-line pointer file (`.git` gitfile, `commondir`), read bounded: its
 * target text exactly, or `undefined` when the line is anything git might
 * parse differently. Git strips trailing CR/LF from a gitfile and trailing
 * whitespace from `commondir`; a target with a CR, a NUL, an inner newline or
 * surrounding whitespace is refused rather than guessed at.
 */
async function readPointerFile(
  ctx: Ctx,
  path: string,
  prefix: string,
): Promise<string | undefined> {
  if ((await lstatKind(ctx, path)) !== "file") return undefined;
  const bytes = await fsAnswer(() =>
    ctx.files.readFile(ctx.row.path, path, MAX_POINTER_FILE_BYTES + 1),
  );
  if (!bytes || bytes.length > MAX_POINTER_FILE_BYTES) return undefined;
  const text = bytes.toString("utf8");
  // Git opens the original bytes: a lossy decode would check another path.
  // (A leading BOM fails the prefix, or `trim` below for `commondir`.)
  if (!Buffer.from(text, "utf8").equals(bytes)) return undefined;
  const line = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!line.startsWith(prefix)) return undefined;
  const target = line.slice(prefix.length);
  if (!target || /[\0\n\r]/.test(target) || target.trim() !== target)
    return undefined;
  return target;
}

/**
 * Walk a pointer's `target` from `base` (canonical, so every `..` above it is
 * the physical parent) one component at a time, and answer the directory it
 * names only when EVERY component traversed, including ones a later `..`
 * steps back out of, is a real directory, never a symlink. That is the path
 * git will open, reached without following any link.
 */
async function walkWithoutLinks(
  ctx: Ctx,
  base: string,
  target: string,
): Promise<string | undefined> {
  let cursor = isAbsolute(target) ? "/" : base;
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      cursor = dirname(cursor);
      continue;
    }
    cursor = join(cursor, part);
    if ((await lstatKind(ctx, cursor)) !== "directory") return undefined;
  }
  return cursor;
}

/**
 * The pointer's directory when it is reached without any symlink
 * ({@link walkWithoutLinks}), resolves to itself, and lies strictly inside one
 * of `bases` (canonical by construction, and each a real, non-symlinked
 * directory resolving to itself, so a `modules` symlink pointing elsewhere
 * fails) or, for a `commondir`, inside `within`.
 */
async function anchoredTarget(
  ctx: Ctx,
  base: string,
  target: string,
  bases: string[],
  within?: string,
): Promise<string | undefined> {
  const walked = await walkWithoutLinks(ctx, base, target);
  if (!walked || (await realpathOf(ctx, walked)) !== walked) return undefined;
  if (within !== undefined && isWithin(within, walked)) return walked;
  for (const candidate of bases) {
    if (!isWithin(candidate, walked) || walked === candidate) continue;
    if ((await lstatKind(ctx, candidate)) !== "directory") continue;
    if ((await realpathOf(ctx, candidate)) !== candidate) continue;
    return walked;
  }
  return undefined;
}

/**
 * Prove `rel` (an exact gitlink entry the caller took from `parent`'s own git
 * output: a listing row or {@link exactGitlinks}) is a submodule checkout of
 * `parent`, before any git runs in it. In order:
 *
 * 1. the directory is a real directory (no symlinked component) whose
 *    canonical path is exactly `parent.dir/rel`;
 * 2. its `.git` is a real directory, or a bounded one-line gitfile whose
 *    target lies in `parent`'s anchored `modules/` dirs; a `commondir` in that
 *    git dir is held to the same rule;
 * 3. only then git confirms toplevel, git dir and common dir match.
 */
async function verifySubmodule(
  ctx: Ctx,
  parent: RepoRef,
  rel: string,
  options: { indexChecked?: boolean } = {},
): Promise<RepoRef | WorktreeSubmoduleFallback> {
  // A path that did not decode losslessly (git allows any bytes) names
  // another directory than the gitlink: never provenance.
  if (!isPlainRelative(rel) || rel.includes("\uFFFD")) return "unverified";
  if (parent.depth + 1 > limits.depth) return "too-deep";
  // 0. Provenance the verifier enforces itself: a gitlink in the parent's
  // CURRENT index. A commit range takes its gitlinks from two trees, and a
  // gitlink since removed may leave an unrelated clone at that path; with no
  // index entry there is no checkout of it to read.
  if (
    !options.indexChecked &&
    !(await exactGitlinks(ctx, parent, [rel])).has(rel)
  )
    return "unverified";
  const dir = join(parent.dir, rel);
  // 1. A real directory at exactly that canonical path.
  const kind = await lstatKind(ctx, dir);
  if (kind === undefined) return "not-checked-out";
  if (kind !== "directory") return "unverified";
  if ((await realpathOf(ctx, dir)) !== dir) return "unverified";

  // 2. `.git`: an embedded directory or an anchored gitfile.
  const dotGit = join(dir, ".git");
  const dotGitKind = await lstatKind(ctx, dotGit);
  if (dotGitKind === undefined) return "not-checked-out";
  const bases = [
    ...new Set([
      join(parent.gitDir, "modules"),
      join(parent.commonDir, "modules"),
    ]),
  ];
  let gitDir: string;
  if (dotGitKind === "directory") {
    if ((await realpathOf(ctx, dotGit)) !== dotGit) return "unverified";
    gitDir = dotGit;
  } else if (dotGitKind === "file") {
    const target = await readPointerFile(ctx, dotGit, "gitdir: ");
    const anchored =
      target !== undefined && (await anchoredTarget(ctx, dir, target, bases));
    if (!anchored) return "unverified";
    gitDir = anchored;
  } else {
    return "unverified";
  }
  let commonDir = gitDir;
  const commonFile = join(gitDir, "commondir");
  const commonKind = await lstatKind(ctx, commonFile);
  if (commonKind !== undefined) {
    const target = await readPointerFile(ctx, commonFile, "");
    const anchored =
      target !== undefined &&
      (await anchoredTarget(ctx, gitDir, target, bases, gitDir));
    if (!anchored) return "unverified";
    commonDir = anchored;
  }

  // 3. Git agrees.
  const res = await gitIn(ctx, { dir }, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  if (res.code !== 0) return "unverified";
  const reported = res.stdout.trim().split("\n");
  if (reported.length !== 3) return "unverified";
  const canonical = await Promise.all(
    reported.map((path) => realpathOf(ctx, path)),
  );
  const expectedCommon = await realpathOf(ctx, commonDir);
  if (
    canonical[0] !== dir ||
    canonical[1] !== gitDir ||
    !expectedCommon ||
    canonical[2] !== expectedCommon
  )
    return "unverified";
  return {
    dir,
    gitDir,
    commonDir: expectedCommon,
    prefix: joinPrefix(parent.prefix, rel),
    depth: parent.depth + 1,
  };
}

/**
 * Which of `paths` (siblings or unrelated, never one inside another) are
 * gitlinks in `repo`'s INDEX, by exact path. Each path is matched literally
 * and everything below it excluded, so a directory answers nothing however
 * large it is. Runs with {@link PROBE_GIT_ENV}: the magic is ours.
 */
async function exactGitlinks(
  ctx: Ctx,
  repo: Pick<RepoRef, "dir">,
  paths: string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (paths.length === 0) return found;
  const specs = paths.flatMap((path) => [
    `:(literal)${path}`,
    `:(exclude,glob)${globEscape(path)}/**`,
  ]);
  const res = await gitIn(
    ctx,
    repo,
    ["ls-files", "--stage", "-z", "--", ...specs],
    PROBE_GIT_ENV,
  );
  if (res.code !== 0) return found;
  const wanted = new Set(paths);
  for (const record of res.stdout.split("\0")) {
    const match = /^(\d{6}) ([0-9a-f]+) \d\t(.*)$/s.exec(record);
    if (match?.[1] === GITLINK_MODE && wanted.has(match[3]!))
      found.set(match[3]!, match[2]!);
  }
  return found;
}

/** Test seam: the exact-index probe, through its real env. */
export async function exactGitlinksForTests(
  row: WorktreeRow,
  paths: string[],
): Promise<string[]> {
  const ctx = ctxOf(row);
  return [...(await exactGitlinks(ctx, { dir: row.path }, paths)).keys()];
}

/**
 * Gitlink entries of `paths` in the tree of commit `oid`, by exact path.
 * `ls-tree` prints a directory's children for a directory path, so the
 * answer is filtered to exactly the requested paths.
 */
async function treeGitlinks(
  ctx: Ctx,
  repo: Pick<RepoRef, "dir">,
  oid: string,
  paths: string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (paths.length === 0 || !OID.test(oid)) return found;
  const res = await gitIn(ctx, repo, ["ls-tree", "-z", oid, "--", ...paths]);
  if (res.code !== 0) return found;
  const wanted = new Set(paths);
  for (const record of res.stdout.split("\0")) {
    const match = /^(\d{6}) \w+ ([0-9a-f]+)\t(.*)$/s.exec(record);
    if (match?.[1] === GITLINK_MODE && wanted.has(match[3]!))
      found.set(match[3]!, match[2]!);
  }
  return found;
}

/* ---------------------------------- parsing --------------------------------- */

/** One `git diff --raw -z --no-abbrev` record. */
export interface RawRow {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  /** The status letter (score dropped). */
  status: string;
  path: string;
  oldPath?: string;
}

export function parseRawZ(stdout: string): RawRow[] {
  const rows: RawRow[] = [];
  const records = stdout.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const header = records[index]!;
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(
      header,
    );
    if (!match) continue;
    const status = match[5]!;
    const first = records[(index += 1)];
    if (first === undefined) break;
    const paired = status === "R" || status === "C";
    const second = paired ? records[(index += 1)] : undefined;
    rows.push({
      oldMode: match[1]!,
      newMode: match[2]!,
      oldOid: match[3]!,
      newOid: match[4]!,
      status,
      path: paired && second !== undefined ? second : first,
      ...(paired && second !== undefined ? { oldPath: first } : {}),
    });
  }
  return rows;
}

export function statusFromLetter(letter: string): WorktreeChangeStatus {
  switch (letter) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "M":
      return "modified";
    default:
      return "changed";
  }
}

/** Whether a raw row touches a gitlink on either side. */
function isGitlinkRow(row: RawRow): boolean {
  return row.oldMode === GITLINK_MODE || row.newMode === GITLINK_MODE;
}

/**
 * Classify a gitlink row of a raw diff. `committedNew`: the new side is a
 * commit, so its oid is one; on a working-tree side it is zeros or the
 * checkout's HEAD and never used as a commit.
 */
export function gitlinkFromRaw(
  row: RawRow,
  committedNew: boolean,
): GitlinkRow | undefined {
  if (!isGitlinkRow(row)) return undefined;
  const oldOid = OID.test(row.oldOid) && !ZERO_OID.test(row.oldOid);
  const newOid =
    committedNew && OID.test(row.newOid) && !ZERO_OID.test(row.newOid);
  const base = {
    path: row.path,
    ...(oldOid ? { oldOid: row.oldOid } : {}),
    ...(newOid ? { newOid: row.newOid } : {}),
  };
  if (row.path.includes("\uFFFD")) return { ...base, kind: "unverified" };
  if (row.status === "R" || row.status === "C")
    return { ...base, kind: "renamed" };
  if (row.oldMode === NO_MODE) return { ...base, kind: "added" };
  if (row.newMode === NO_MODE) return { ...base, kind: "deleted" };
  if (row.oldMode !== GITLINK_MODE || row.newMode !== GITLINK_MODE)
    return { ...base, kind: "type-changed" };
  if (!oldOid) return { ...base, kind: "unverified" };
  return { ...base, kind: "modified" };
}

/**
 * Classify a porcelain v2 `-z` record of the superproject's working tree, or
 * `undefined` when it is no gitlink. `1 XY sub mH mI mW hH hI path`: the
 * listing compares HEAD's recorded commit (`hH`) with the checkout's actual
 * content, so a staged pointer bump (`hH ≠ hI`) expands like checkout dirt.
 */
export function gitlinkFromPorcelainV2(record: string): GitlinkRow | undefined {
  const ordinary =
    /^1 \S{2} (\S{4}) (\d{6}) (\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) (.*)$/s.exec(
      record,
    );
  if (ordinary) {
    const [, sub, mH, mI, mW, hH, hI, path] = ordinary as unknown as string[];
    const modes = [mH, mI, mW];
    if (!modes.includes(GITLINK_MODE)) return undefined;
    const base = { path: path! };
    if (path!.includes("\uFFFD")) return { ...base, kind: "unverified" };
    if (mH === NO_MODE) return { ...base, kind: "added" };
    if (mI === NO_MODE || mW === NO_MODE)
      return { ...base, kind: "deleted", oldOid: hH! };
    if (modes.some((mode) => mode !== GITLINK_MODE))
      return { ...base, kind: "type-changed" };
    if (!OID.test(hH!) || ZERO_OID.test(hH!))
      return { ...base, kind: "unverified" };
    return {
      ...base,
      kind: "modified",
      oldOid: hH!,
      ...(OID.test(hI!) && !ZERO_OID.test(hI!) ? { newOid: hI! } : {}),
      ...(sub!.startsWith("S") && (sub![2] === "M" || sub![3] === "U")
        ? { dirty: true }
        : {}),
    };
  }
  const renamed =
    /^2 \S{2} \S{4} (\d{6}) (\d{6}) (\d{6}) \S+ \S+ \S+ (.*)$/s.exec(record);
  if (renamed) {
    const modes = [renamed[1], renamed[2], renamed[3]];
    if (!modes.includes(GITLINK_MODE)) return undefined;
    return { path: renamed[4]!, kind: "renamed" };
  }
  const unmerged =
    /^u \S{2} \S{4} (\d{6}) (\d{6}) (\d{6}) (\d{6}) \S+ \S+ \S+ (.*)$/s.exec(
      record,
    );
  if (unmerged) {
    const modes = unmerged.slice(1, 5);
    if (!modes.includes(GITLINK_MODE)) return undefined;
    return { path: unmerged[5]!, kind: "conflicted" };
  }
  return undefined;
}

type Stats = Pick<WorktreeChangeFile, "additions" | "deletions" | "binary">;

export function parseNumstatZ(stdout: string): Map<string, Stats> {
  const stats = new Map<string, Stats>();
  const records = stdout.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (!record) continue;
    const [a, d, ...pathParts] = record.split("\t");
    let path = pathParts.join("\t");
    if (!path) {
      index += 1; // rename/copy old path
      path = records[(index += 1)] ?? ""; // rename/copy destination
    }
    if (path)
      stats.set(path, {
        additions: a === "-" ? 0 : Number(a) || 0,
        deletions: d === "-" ? 0 : Number(d) || 0,
        binary: a === "-" || d === "-",
      });
  }
  return stats;
}

/* ------------------------------ ignore settings ------------------------------ */

/** `submodule.<name>.ignore`, as `git status` and `git diff` read it. */
type IgnoreMode = "none" | "untracked" | "dirty" | "all";

const IGNORE_MODES = new Set<string>(["none", "untracked", "dirty", "all"]);

/** `git config -z --get-regexp` output: `key\nvalue` records. */
function parseConfigZ(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if (newline > 0)
      values.set(record.slice(0, newline), record.slice(newline + 1));
  }
  return values;
}

/**
 * `parent`'s submodule paths mapped to their `ignore` mode, as git resolves
 * it: the repository's config (`.git/config`, global) over `.gitmodules`.
 */
async function readIgnoreSettings(
  ctx: Ctx,
  parent: RepoRef,
): Promise<Map<string, IgnoreMode>> {
  const read = async (args: string[]) => {
    const res = await gitIn(ctx, parent, ["config", "-z", ...args]);
    return res.code === 0
      ? parseConfigZ(res.stdout)
      : new Map<string, string>();
  };
  const [paths, fileIgnore, repoIgnore] = await Promise.all([
    read([
      "-f",
      ".gitmodules",
      "--get-regexp",
      String.raw`^submodule\..*\.path$`,
    ]),
    read([
      "-f",
      ".gitmodules",
      "--get-regexp",
      String.raw`^submodule\..*\.ignore$`,
    ]),
    read(["--get-regexp", String.raw`^submodule\..*\.ignore$`]),
  ]);
  const modes = new Map<string, IgnoreMode>();
  for (const [key, path] of paths) {
    const name = key.slice("submodule.".length, -".path".length);
    const mode =
      repoIgnore.get(`submodule.${name}.ignore`) ??
      fileIgnore.get(`submodule.${name}.ignore`);
    if (mode !== undefined && IGNORE_MODES.has(mode))
      modes.set(path, mode as IgnoreMode);
  }
  return modes;
}

/** The `ignore` mode `parent` sets for its submodule at `rel`. */
async function submoduleIgnore(
  ctx: Ctx,
  parent: RepoRef,
  rel: string,
): Promise<IgnoreMode> {
  let settings = ctx.ignores.get(parent.dir);
  if (!settings) {
    settings = readIgnoreSettings(ctx, parent);
    ctx.ignores.set(parent.dir, settings);
  }
  return (await settings).get(rel) ?? "none";
}

/* --------------------------------- expansion -------------------------------- */

/** Untracked files read at once for their line counts, per root. */
const UNTRACKED_STAT_CONCURRENCY = 8;

/** `items` mapped through `run`, at most `limit` in flight, order kept. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

interface Budget {
  files: number;
  chars: number;
  roots: number;
}

type Bounded = { stdout: string } | "truncated" | { code: number };

/**
 * One expansion pass, bounded by the pass cap and what is left of the
 * response's char budget: past it, git is stopped and the pass answers
 * `truncated`.
 */
async function boundedPass(
  ctx: Ctx,
  repo: RepoRef,
  args: string[],
  budget: Budget,
): Promise<Bounded> {
  const cap = Math.min(limits.passChars, budget.chars);
  if (cap <= 0) return "truncated";
  try {
    const out = await ctx.git.gitBoundedStdout(args, repo.dir, cap, undefined, {
      env: SUBMODULE_GIT_ENV,
      stopWhenTruncated: true,
    });
    budget.chars -= Math.min(Buffer.byteLength(out.patch), cap);
    return out.truncated ? "truncated" : { stdout: out.patch };
  } catch (error) {
    const result = (error as { result?: GitResult; failureKind?: string })
      .result;
    if ((error as { failureKind?: string }).failureKind === "exit" && result)
      return { code: result.code };
    throw error;
  }
}

/** Why a diff between two commits failed: a missing object, or anything else. */
async function missingCommits(
  ctx: Ctx,
  repo: RepoRef,
  oids: (string | undefined)[],
): Promise<boolean> {
  for (const oid of oids) {
    if (!oid) continue;
    const res = await gitIn(ctx, repo, ["cat-file", "-e", `${oid}^{commit}`]);
    if (res.code !== 0) return true;
  }
  return false;
}

/** The change list's hooks back into `worktreeDiff.ts`. */
export interface ExpansionHooks {
  /** Line stats of an untracked working file (superproject-relative path). */
  untrackedStats(path: string): Promise<Stats>;
}

interface Expanded {
  files: WorktreeChangeFile[];
  submodules: WorktreeSubmoduleChange[];
  /** Parent-relative gitlink paths whose rows are replaced by inner rows. */
  replaced: Set<string>;
}

/**
 * Expand the gitlink rows of one parent listing: for each, the files changed
 * inside, nested submodules recursively. In sorted path order, so a cap always
 * truncates the same roots.
 */
async function expandLevel(
  ctx: Ctx,
  parent: RepoRef,
  gitlinks: GitlinkRow[],
  newSide: SubmoduleNewSide,
  budget: Budget,
  hooks: ExpansionHooks,
): Promise<Expanded> {
  const out: Expanded = { files: [], submodules: [], replaced: new Set() };
  const sorted = [...gitlinks].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const gitlink of sorted) {
    const root = joinPrefix(parent.prefix, gitlink.path);
    const entry: WorktreeSubmoduleChange = {
      path: root,
      ...(parent.prefix ? { parent: parent.prefix } : {}),
      ...(gitlink.oldOid ? { oldOid: gitlink.oldOid } : {}),
      ...(gitlink.newOid ? { newOid: gitlink.newOid } : {}),
      ...(gitlink.dirty ? { dirty: true } : {}),
      files: 0,
      subtreeFiles: 0,
    };
    out.submodules.push(entry);
    const fail = (reason: WorktreeSubmoduleFallback) => {
      entry.unexpanded = reason;
    };
    if (gitlink.kind !== "modified") {
      fail(gitlink.kind);
      continue;
    }
    if (parent.depth + 1 > limits.depth) {
      fail("too-deep");
      continue;
    }
    if (budget.roots >= limits.roots) {
      fail("too-many-submodules");
      continue;
    }
    budget.roots += 1;
    const repo = await verifySubmodule(ctx, parent, gitlink.path);
    if (typeof repo === "string") {
      fail(repo);
      continue;
    }
    if (newSide === "commit" && !gitlink.newOid) {
      fail("unverified");
      continue;
    }
    if (newSide !== "commit") {
      const head = await gitIn(ctx, repo, ["rev-parse", "--verify", "HEAD"]);
      const oid = head.stdout.trim();
      if (head.code === 0 && OID.test(oid)) entry.checkoutOid = oid;
    }
    // The parent's `submodule.<name>.ignore` for this root, as git status
    // applies it: `dirty` (or `all`) compares the recorded commit with the
    // checkout's HEAD, never its working tree; `untracked` drops untracked
    // files. A commit range compares commits anyway.
    const ignore =
      newSide === "commit"
        ? "none"
        : await submoduleIgnore(ctx, parent, gitlink.path);
    const side: SubmoduleNewSide =
      ignore === "dirty" || ignore === "all" ? "commit" : newSide;
    const newOid = newSide === "commit" ? gitlink.newOid : entry.checkoutOid;
    if (side === "commit" && !newOid) {
      fail("unverified");
      continue;
    }
    const committed = side === "commit";
    const range = [gitlink.oldOid!, ...(committed ? [newOid!] : [])];

    // Count pass: no rename detection, stopped at the cap.
    const count = await boundedPass(
      ctx,
      repo,
      [
        "diff",
        "--raw",
        "-z",
        "--no-abbrev",
        "--no-renames",
        ...DIFF_FLAGS,
        ...range,
        "--",
      ],
      budget,
    );
    if (count === "truncated") {
      fail("too-many-files");
      continue;
    }
    if ("code" in count) {
      fail(
        (await missingCommits(ctx, repo, range))
          ? "commits-missing"
          : "unverified",
      );
      continue;
    }
    let rows = parseRawZ(count.stdout);
    const untracked: string[] = [];
    // Nested gitlinks whose only dirt is untracked files: `git diff` hides
    // those by default (`diff.ignoreSubmodules`), `git status` reports them
    // (`S..U`), as it does at the top. One status pass gives them and this
    // repository's untracked files together, under the repo's own ignore
    // configuration.
    const untrackedOnly: string[] = [];
    // Status's verdicts on nested gitlinks: unresolved ones (shown as one
    // conflicted row, never expanded, whatever the raw diff says) and dirty
    // ones (the `dirty` mark, also on links the raw diff lists).
    const conflicted = new Set<string>();
    const conflictedOnly: string[] = [];
    const dirtyLinks = new Set<string>();
    if (side === "worktree") {
      const status = await boundedPass(
        ctx,
        repo,
        ["status", "--porcelain=v2", "--untracked-files=all", "-z"],
        budget,
      );
      if (status === "truncated") {
        fail("too-many-files");
        continue;
      }
      if ("code" in status) {
        fail("unverified");
        continue;
      }
      const listed = new Set(rows.map((row) => row.path));
      const records = status.stdout.split("\0");
      for (let index = 0; index < records.length; index += 1) {
        const record = records[index]!;
        if (record.startsWith("? ")) {
          if (ignore !== "untracked") untracked.push(record.slice(2));
          continue;
        }
        const link = gitlinkFromPorcelainV2(record);
        if (record.startsWith("2 ")) index += 1;
        if (!link) continue;
        if (link.kind === "conflicted") conflicted.add(link.path);
        else if (link.kind === "modified" && link.dirty) {
          dirtyLinks.add(link.path);
          if (!listed.has(link.path) && ignore !== "untracked")
            untrackedOnly.push(link.path);
        }
      }
      // An unresolved nested gitlink the raw diff did not list still shows,
      // as its one conflicted row.
      for (const path of conflicted)
        if (!listed.has(path)) conflictedOnly.push(path);
    }
    if (
      rows.length +
        untracked.length +
        untrackedOnly.length +
        conflictedOnly.length >
      budget.files
    ) {
      fail("too-many-files");
      continue;
    }

    // Detail pass: renames are only possible with both an add and a delete.
    const renames =
      rows.some((row) => row.status === "A") &&
      rows.some((row) => row.status === "D");
    if (renames) {
      const detail = await boundedPass(
        ctx,
        repo,
        [
          "diff",
          "--raw",
          "-z",
          "--no-abbrev",
          "--find-renames",
          ...DIFF_FLAGS,
          ...range,
          "--",
        ],
        budget,
      );
      if (detail === "truncated" || "code" in detail) {
        fail(detail === "truncated" ? "too-many-files" : "unverified");
        continue;
      }
      rows = parseRawZ(detail.stdout);
    }
    const numstat = await boundedPass(
      ctx,
      repo,
      [
        "diff",
        "--numstat",
        "-z",
        renames ? "--find-renames" : "--no-renames",
        ...DIFF_FLAGS,
        ...range,
        "--",
      ],
      budget,
    );
    if (numstat === "truncated" || "code" in numstat) {
      fail(numstat === "truncated" ? "too-many-files" : "unverified");
      continue;
    }
    const stats = parseNumstatZ(numstat.stdout);

    const inner: WorktreeChangeFile[] = [];
    const nested: GitlinkRow[] = [];
    for (const row of rows) {
      const raw = isGitlinkRow(row)
        ? gitlinkFromRaw(row, committed)
        : undefined;
      const link: GitlinkRow | undefined = !raw
        ? undefined
        : conflicted.has(raw.path)
          ? { path: raw.path, kind: "conflicted" }
          : dirtyLinks.has(raw.path)
            ? { ...raw, dirty: true }
            : raw;
      if (link) nested.push(link);
      inner.push({
        path: joinPrefix(root, row.path),
        ...(row.oldPath !== undefined
          ? { oldPath: joinPrefix(root, row.oldPath) }
          : {}),
        status: statusFromLetter(row.status),
        additions: 0,
        deletions: 0,
        binary: false,
        submodule: root,
        ...(link ? {} : (stats.get(row.path) ?? {})),
      });
    }
    if (untrackedOnly.length > 0) {
      // Their old side is the old tree's pointer, which (the raw diff listed
      // nothing) the index still records.
      const oldLinks = await treeGitlinks(ctx, repo, range[0]!, untrackedOnly);
      for (const path of untrackedOnly) {
        const oldOid = oldLinks.get(path);
        if (!oldOid) continue;
        nested.push({
          path,
          kind: "modified",
          oldOid,
          newOid: oldOid,
          dirty: true,
        });
        inner.push({
          path: joinPrefix(root, path),
          status: "modified",
          additions: 0,
          deletions: 0,
          binary: false,
          submodule: root,
        });
      }
    }
    for (const path of conflictedOnly) {
      nested.push({ path, kind: "conflicted" });
      inner.push({
        path: joinPrefix(root, path),
        status: "changed",
        additions: 0,
        deletions: 0,
        binary: false,
        submodule: root,
      });
    }
    // Bounded fan-out: up to a whole root's worth of files, each read in
    // full for its line count.
    inner.push(
      ...(await mapBounded(
        untracked,
        UNTRACKED_STAT_CONCURRENCY,
        async (path): Promise<WorktreeChangeFile> => {
          const full = joinPrefix(root, path);
          return {
            path: full,
            status: "untracked",
            ...(await hooks.untrackedStats(full)),
            submodule: root,
          };
        },
      )),
    );
    budget.files -= inner.length;

    const below = await expandLevel(ctx, repo, nested, side, budget, hooks);
    const kept = inner.filter(
      (file) => !below.replaced.has(file.path.slice(root.length + 1)),
    );
    entry.files = kept.length;
    entry.subtreeFiles = kept.length + below.files.length;
    out.submodules.push(...below.submodules);
    if (entry.subtreeFiles === 0) continue;
    out.files.push(...kept, ...below.files);
    out.replaced.add(gitlink.path);
  }
  return out;
}

/**
 * The superproject's change list with every expandable submodule's inner
 * files in place of its gitlink row (the gitlink row stays when its submodule
 * is not expanded, or expanded to nothing: `docs/worktree-submodules.md`).
 */
export async function expandSubmoduleChanges(
  row: WorktreeRow,
  files: WorktreeChangeFile[],
  gitlinks: GitlinkRow[],
  newSide: SubmoduleNewSide,
  hooks: ExpansionHooks,
): Promise<{
  files: WorktreeChangeFile[];
  submodules: WorktreeSubmoduleChange[];
}> {
  if (gitlinks.length === 0) return { files, submodules: [] };
  const ctx = ctxOf(row);
  const root = await resolveRowRepo(row);
  if (!root) return { files, submodules: [] };
  const budget: Budget = {
    files: limits.files,
    chars: limits.totalChars,
    roots: 0,
  };
  const expanded = await expandLevel(
    ctx,
    root,
    gitlinks,
    newSide,
    budget,
    hooks,
  );
  return {
    files: [
      ...files.filter((file) => !expanded.replaced.has(file.path)),
      ...expanded.files,
    ],
    submodules: expanded.submodules,
  };
}

/* ---------------------------------- one file -------------------------------- */

/** Where one changed file inside a submodule lives, for its diff. */
export interface SubmoduleFileSource {
  repo: RepoRef;
  /** Repo-relative path (new side) and, for a rename/copy, old path. */
  relPath: string;
  oldRelPath?: string;
  status: WorktreeChangeStatus;
  oldRev: string;
  /** Absent: the new side is the checkout working tree. */
  newRev?: string;
  oldMode?: string;
  newMode?: string;
}

/** The listing's own answer for this file, sent back as a fast-path hint. */
export interface SubmoduleFileHints {
  oldPath?: string;
  status?: WorktreeChangeStatus;
}

/**
 * Resolve one superproject-relative `path` inside the submodule its gitlink
 * row names, hop by hop (each nested gitlink found by exact path on both
 * sides), WITHOUT expanding whole submodules: `undefined` when no expandable
 * gitlink row is an ancestor; throws "not changed" when the file is not.
 */
export async function resolveSubmoduleFile(
  row: WorktreeRow,
  gitlinks: GitlinkRow[],
  newSide: SubmoduleNewSide,
  path: string,
  hints: SubmoduleFileHints,
): Promise<SubmoduleFileSource | undefined> {
  const top = gitlinks.find((link) => path.startsWith(`${link.path}/`));
  if (!top) return undefined;
  const notChanged = () => new Error("File is not changed in this scope.");
  if (top.kind !== "modified") throw notChanged();
  const ctx = ctxOf(row);
  const superproject = await resolveRowRepo(row);
  if (!superproject) throw notChanged();
  let repo = await verifySubmodule(ctx, superproject, top.path);
  if (typeof repo === "string") throw notChanged();
  let oldRev = top.oldOid!;
  let newRev = newSide === "commit" ? top.newOid : undefined;
  if (newSide === "commit" && !newRev) throw notChanged();
  // Each hop compares the way the change list did: the parent's
  // `submodule.<name>.ignore` of `dirty`/`all` compares the recorded commit
  // with the checkout's HEAD; `untracked` drops untracked files.
  let side: SubmoduleNewSide = newSide;
  let ignore = "none" as IgnoreMode;
  const applyIgnore = async (parent: RepoRef, rel: string, at: RepoRef) => {
    if (side === "commit") return;
    ignore = await submoduleIgnore(ctx, parent, rel);
    if (ignore !== "dirty" && ignore !== "all") return;
    const head = await gitIn(ctx, at, ["rev-parse", "--verify", "HEAD"]);
    const oid = head.stdout.trim();
    if (head.code !== 0 || !OID.test(oid)) throw notChanged();
    side = "commit";
    newRev = oid;
  };
  await applyIgnore(superproject, top.path, repo);

  // Descend through nested gitlinks along the path.
  for (;;) {
    const rest = path.slice(repo.prefix.length + 1);
    const ancestors = ancestorsOf(rest);
    if (ancestors.length === 0) break;
    const committed = side === "commit";
    const oldLinks = await treeGitlinks(ctx, repo, oldRev, ancestors);
    const newLinks = committed
      ? await treeGitlinks(ctx, repo, newRev!, ancestors)
      : undefined;
    // A hop is an ancestor that is a gitlink on BOTH sides. One that is a
    // gitlink on one side only is a type change of this repository, whose
    // files this repository's own diff lists (added or deleted), so the leaf
    // below resolves them here.
    let next: string | undefined;
    for (const ancestor of ancestors) {
      if (!oldLinks.has(ancestor)) continue;
      const both = committed
        ? newLinks!.has(ancestor)
        : // The new side is the nested checkout; its INDEX entry is the
          // provenance that it still is a gitlink.
          (await exactGitlinks(ctx, repo, [ancestor])).has(ancestor);
      if (both) {
        next = ancestor;
        break;
      }
    }
    if (!next) break;
    const nextOld = oldLinks.get(next)!;
    const nextNew = committed ? newLinks!.get(next) : undefined;
    const nested = await verifySubmodule(ctx, repo, next, {
      indexChecked: !committed,
    });
    if (typeof nested === "string") throw notChanged();
    const parentRepo = repo;
    repo = nested;
    oldRev = nextOld;
    newRev = nextNew;
    await applyIgnore(parentRepo, next, nested);
  }

  const relPath = path.slice(repo.prefix.length + 1);
  const prefix = `${repo.prefix}/`;
  const oldRelHint =
    hints.oldPath?.startsWith(prefix) && hints.oldPath !== path
      ? hints.oldPath.slice(prefix.length)
      : undefined;
  const range = [oldRev, ...(newRev ? [newRev] : [])];
  const rawArgs = [
    "diff",
    "--raw",
    "-z",
    "--no-abbrev",
    "--find-renames",
    ...DIFF_FLAGS,
    ...range,
    "--",
  ];
  const scoped = await gitIn(ctx, repo, [
    ...rawArgs,
    relPath,
    ...(oldRelHint ? [oldRelHint] : []),
  ]);
  if (scoped.code !== 0) throw notChanged();
  const rows = parseRawZ(scoped.stdout);
  const source = (raw: RawRow): SubmoduleFileSource => ({
    repo,
    relPath: raw.path,
    ...(raw.oldPath !== undefined ? { oldRelPath: raw.oldPath } : {}),
    status: statusFromLetter(raw.status),
    oldRev,
    ...(newRev ? { newRev } : {}),
    oldMode: raw.oldMode,
    newMode: raw.newMode,
  });
  // A hinted rename is used only when git pairs exactly those two paths.
  const paired = rows.find(
    (raw) =>
      (raw.status === "R" || raw.status === "C") &&
      oldRelHint !== undefined &&
      raw.path === relPath &&
      raw.oldPath === oldRelHint,
  );
  if (paired) return source(paired);
  const own = rows.find(
    (raw) => raw.path === relPath && raw.status !== "R" && raw.status !== "C",
  );
  // M/T are unambiguous; an A/D agreeing with the listing is trusted.
  if (own && own.status !== "A" && own.status !== "D") return source(own);
  if (own && !oldRelHint && hints.status === statusFromLetter(own.status))
    return source(own);
  // A file recreated untracked at a rename's (or delete's) old path is that
  // untracked file, the row the list shows under this path.
  if (
    (!own || own.status === "D") &&
    side === "worktree" &&
    ignore !== "untracked"
  ) {
    const others = await gitIn(ctx, repo, [
      "ls-files",
      "-o",
      "--exclude-standard",
      "-z",
      "--",
      relPath,
    ]);
    if (others.code === 0 && others.stdout.split("\0").includes(relPath))
      return {
        repo,
        relPath,
        status: "untracked",
        oldRev,
      };
  }
  // A nested gitlink kept as one row (dirt the raw diff hides, a conflict,
  // a cap) opens as that pointer row: status, scoped to it, says so.
  if (!own && side === "worktree") {
    const status = await gitIn(ctx, repo, [
      "status",
      "--porcelain=v2",
      "-z",
      "--",
      relPath,
    ]);
    const link =
      status.code === 0
        ? status.stdout
            .split("\0")
            .map((record) => gitlinkFromPorcelainV2(record))
            .find((found) => found?.path === relPath)
        : undefined;
    if (link)
      return {
        repo,
        relPath,
        status: link.kind === "conflicted" ? "changed" : "modified",
        oldRev,
        oldMode: GITLINK_MODE,
        newMode: GITLINK_MODE,
      };
  }
  // A path-scoped diff turns a rename into an add or a delete: one bounded
  // unscoped lookup decides, and stands back for the scoped answer when the
  // submodule is too large to list anyway.
  const budget: Budget = {
    files: limits.files,
    chars: limits.passChars,
    roots: 0,
  };
  const all = await boundedPass(ctx, repo, rawArgs, budget);
  if (all !== "truncated" && !("code" in all)) {
    const match = parseRawZ(all.stdout).find(
      (raw) => raw.path === relPath || raw.oldPath === relPath,
    );
    if (match) return source(match);
  }
  if (own) return source(own);
  throw notChanged();
}

/* ----------------------------------- trees ---------------------------------- */

/**
 * Where a tree listing of a superproject-relative `dir` must run: the
 * superproject (`repo` absent), a verified submodule with `rel` inside it, or
 * nowhere (`blocked`).
 */
export type DirRepo =
  | { repo?: RepoRef; rel: string }
  | {
      blocked: WorktreeSubmoduleFallback;
      /** The nested root that stopped the walk (superproject-relative). */
      root: string;
      /** Whether that root is a gitlink (it failed verification) at all. */
      gitlink: boolean;
      /** The deepest verified submodule above it; `""` for the superproject. */
      within: string;
    };

/** The shallowest of `paths` (under `base`) holding a `.git` entry. */
async function firstGitEntry(
  ctx: Ctx,
  base: string,
  paths: string[],
): Promise<string | undefined> {
  for (const path of paths)
    if ((await lstatKind(ctx, join(base, path, ".git"))) !== undefined)
      return path;
  return undefined;
}

/**
 * The verified repository holding `dir`, walking DOWN from the superproject:
 * at each level only an ancestor holding a `.git` entry (filesystem lstat, no
 * git) is a candidate; it must be an exact gitlink in the current verified
 * repository's index and pass {@link verifySubmodule}. A directory under an
 * untracked nested repository is `blocked`: nothing runs inside it. A tree
 * with no nested `.git` on the way costs no git at all.
 */
export async function resolveDirRepo(
  row: WorktreeRow,
  dir: string,
): Promise<DirRepo> {
  if (!dir) return { rel: "" };
  const ctx = ctxOf(row);
  let candidate = await firstGitEntry(ctx, row.path, [
    ...ancestorsOf(dir),
    dir,
  ]);
  if (!candidate) return { rel: dir };
  const top = await resolveRowRepo(row);
  if (!top)
    return {
      blocked: "unverified",
      root: candidate,
      gitlink: false,
      within: "",
    };
  let repo = top;
  let rel = dir;
  while (candidate) {
    const root = joinPrefix(repo.prefix, candidate);
    const within = repo.prefix;
    if (!(await exactGitlinks(ctx, repo, [candidate])).has(candidate))
      return { blocked: "unverified", root, gitlink: false, within };
    const nested = await verifySubmodule(ctx, repo, candidate, {
      indexChecked: true,
    });
    if (typeof nested === "string")
      return { blocked: nested, root, gitlink: true, within };
    repo = nested;
    rel = rel === candidate ? "" : rel.slice(candidate.length + 1);
    candidate = rel
      ? await firstGitEntry(ctx, repo.dir, [...ancestorsOf(rel), rel])
      : undefined;
  }
  return { repo, rel };
}

/**
 * Which of `paths` (siblings in the repository at `dir`) are gitlinks there,
 * each with whether its checkout is populated (a `.git` entry; verification
 * happens when it is entered).
 */
export async function labelGitlinks(
  row: WorktreeRow,
  dir: string,
  relDir: string,
  paths: string[],
): Promise<Map<string, { checkedOut: boolean }>> {
  const ctx = ctxOf(row);
  const labels = new Map<string, { checkedOut: boolean }>();
  if (paths.length === 0) return labels;
  const wanted = new Set(paths);
  for (const path of await levelGitlinks(ctx, { dir }, relDir)) {
    if (!wanted.has(path)) continue;
    const kind = await lstatKind(ctx, join(dir, path, ".git"));
    labels.set(path, { checkedOut: kind !== undefined });
  }
  return labels;
}

/**
 * The gitlinks of ONE directory level of `repo`'s index (repo-relative
 * paths), from a single glob pathspec (`*` never crosses `/`), so the
 * argument list stays one entry however large the level.
 */
async function levelGitlinks(
  ctx: Ctx,
  repo: Pick<RepoRef, "dir">,
  relDir: string,
): Promise<string[]> {
  const spec = relDir ? `:(glob)${globEscape(relDir)}/*` : ":(glob)*";
  const res = await gitIn(
    ctx,
    repo,
    ["ls-files", "--stage", "-z", "--", spec],
    PROBE_GIT_ENV,
  );
  if (res.code !== 0) return [];
  const found = new Set<string>();
  for (const record of res.stdout.split("\0")) {
    const match = /^(\d{6}) [0-9a-f]+ \d\t(.*)$/s.exec(record);
    if (match?.[1] === GITLINK_MODE) found.add(match[2]!);
  }
  return [...found];
}

/* ------------------------------- membership -------------------------------- */

/**
 * The innermost submodule root holding a working-tree file, decided on the
 * filesystem first: a file present inside a gitlink means that gitlink is
 * populated, so only ancestors holding a `.git` entry are probed, and a repo
 * without any costs no git. A root failing verification still counts when it
 * is an exact gitlink of the superproject: the answer gates affordances.
 */
export async function submoduleOfWorkingFile(
  row: WorktreeRow,
  path: string,
): Promise<string | undefined> {
  const ancestors = ancestorsOf(path);
  if (ancestors.length === 0) return undefined;
  const resolved = await resolveDirRepo(row, ancestors.at(-1)!);
  if (!("blocked" in resolved)) return resolved.repo?.prefix || undefined;
  return resolved.gitlink ? resolved.root : resolved.within || undefined;
}

/**
 * Whether any ancestor of `path` is a gitlink on the anchor's side: the tree
 * of `ref`, or the index for a working-tree anchor. The comment guard's
 * question, ungated on the filesystem: a deinitialised or unpopulated root
 * still counts.
 */
export async function pathUnderGitlink(
  row: WorktreeRow,
  path: string,
  ref?: string,
): Promise<boolean> {
  const ancestors = ancestorsOf(path);
  if (ancestors.length === 0) return false;
  const ctx = ctxOf(row);
  const repo = { dir: row.path };
  // The anchor's own side: its revision's tree, or for a working-tree anchor
  // the index (a gitlink staged away with plain files in its place is a
  // superproject folder now, as the change list shows it).
  if (ref !== undefined) {
    const res = await gitIn(ctx, repo, [
      "rev-parse",
      "--verify",
      "-q",
      `${ref}^{commit}`,
    ]);
    const oid = res.stdout.trim();
    return (
      res.code === 0 && (await treeGitlinks(ctx, repo, oid, ancestors)).size > 0
    );
  }
  // Nested ancestors cannot share one probe (an exclusion would hide the
  // deeper one); paths are short.
  for (const ancestor of ancestors)
    if ((await exactGitlinks(ctx, repo, [ancestor])).size > 0) return true;
  return false;
}

/* --------------------------------- file reads -------------------------------- */

/** Run a read in a VERIFIED submodule with the pinned env (no lazy fetch). */
export function submoduleGit(
  row: WorktreeRow,
  repo: Pick<RepoRef, "dir">,
  args: string[],
): Promise<GitResult> {
  return gitIn(ctxOf(row), repo, args);
}

/**
 * A read in a VERIFIED submodule keeping at most `maxChars` of stdout and
 * stopping git past it (a blob or patch too large to show whole answers
 * `truncated`, never an overflow failure). A non-zero exit answers its code;
 * a Worker or spawn failure rejects.
 */
export async function submoduleGitBounded(
  row: WorktreeRow,
  repo: Pick<RepoRef, "dir">,
  args: string[],
  maxChars: number,
): Promise<{ stdout: string; truncated: boolean } | { code: number }> {
  try {
    const out = await ctxOf(row).git.gitBoundedStdout(
      args,
      repo.dir,
      maxChars,
      undefined,
      { env: SUBMODULE_GIT_ENV, stopWhenTruncated: true },
    );
    return { stdout: out.patch, truncated: out.truncated };
  } catch (error) {
    const failure = error as { result?: GitResult; failureKind?: string };
    if (failure.failureKind === "exit" && failure.result)
      return { code: failure.result.code };
    throw error;
  }
}

/** Git's C-style quoting of a diff header path, when it needs any. */
export function cQuotePath(path: string): string {
  const bytes = Buffer.from(path, "utf8");
  const plain = bytes.every(
    (byte) => byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c,
  );
  if (plain) return path;
  const escapes: Record<string, string> = {
    "\x07": "\\a",
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\v": "\\v",
    "\f": "\\f",
    "\r": "\\r",
    '"': '\\"',
    "\\": "\\\\",
  };
  let out = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (escapes[char]) out += escapes[char];
    else if (byte < 0x20 || byte >= 0x7f)
      out += `\\${byte.toString(8).padStart(3, "0")}`;
    else out += char;
  }
  return `"${out}"`;
}

/** The inverse of {@link cQuotePath}; an unquoted path is returned as is. */
export function cUnquotePath(text: string): string {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"')))
    return text;
  const body = text.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    "\\": 92,
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const next = body[index + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(index + 1, index + 4), 8));
      index += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Put `prefix/` in front of the paths git does NOT prefix in a submodule
 * patch run with `--src-prefix`/`--dst-prefix`: the `rename from/to` and
 * `copy from/to` header lines, quoted or not. Only the header (before the
 * first hunk) is touched.
 */
export function prefixPatchHeader(patch: string, prefix: string): string {
  const lines = patch.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("@@")) break;
    const match = /^(rename from|rename to|copy from|copy to) (.*)$/.exec(line);
    if (match)
      lines[index] =
        `${match[1]} ${cQuotePath(`${prefix}/${cUnquotePath(match[2]!)}`)}`;
  }
  return lines.join("\n");
}

/**
 * The comment guard, against the anchor's ACTUAL source (as `buildAnchor`
 * reads it): a ref anchor reads that revision's blob, an old-side anchor
 * HEAD's, a new-side anchor the working file. Refused: a non-canonical path
 * (the reader would normalize a spelling the probe did not match), a gitlink
 * ancestor in that source's tree or (working file) the index, or a working
 * file reached through an in-tree symlink into a submodule. A committed source
 * reads only its own blob, so today's links and index do not apply to it.
 */
export async function assertCommentablePath(
  row: WorktreeRow,
  path: string,
  anchor: { ref?: string; side: "old" | "new" },
): Promise<void> {
  if (!isPlainRelative(path)) throw new Error("Invalid comment path.");
  const refused = () =>
    new Error("Comments are not supported on files inside a submodule.");
  const committed =
    anchor.ref !== undefined
      ? anchor.ref
      : anchor.side === "old"
        ? "HEAD"
        : undefined;
  if (committed !== undefined) {
    if (await pathUnderGitlink(row, path, committed)) throw refused();
    return;
  }
  if (await pathUnderGitlink(row, path)) throw refused();
  const ctx = ctxOf(row);
  const [root, real] = await Promise.all([
    realpathOf(ctx, row.path),
    // A link escaping the checkout is no source at all: anchoring itself
    // answers that, so it is nothing to resolve here.
    ctx.files.containedRealPath(row.path, path).catch((error: unknown) => {
      const origin = checkoutFailureOf(error);
      if (origin === "filesystem" || origin === "verdict") return undefined;
      throw error;
    }),
  ]);
  if (!root || !real || !isWithin(root, real) || real === root) return;
  const resolved = relative(root, real).split(sep).join("/");
  if (resolved !== path && (await pathUnderGitlink(row, resolved)))
    throw refused();
}
