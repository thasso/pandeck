/**
 * Worktree read surface: changed-file lists, per-file diffs (raw unified text +
 * text-sized full old/new contents), file contents at a ref or in the working
 * tree, the branch commit log, and gitignore-aware
 * directory listings — all parameterized by worktree row + {@link WorktreeDiffScope}.
 *
 * Read-only throughout — no repo lock needed; git handles concurrent readers.
 * Every git call and checkout read runs on the row's side (`checkoutSideOf`):
 * the Knowledge Base row reads on the server.
 */
import { extname, join } from "node:path";
import {
  KNOWLEDGE_WORKTREE_ID,
  type WorktreeChangeStatus,
  type WorktreeChangeFile,
  type WorktreeChangesResponse,
  type WorktreeCommitLogEntry,
  type WorktreeDiffScope,
  type WorktreeFileDiffResponse,
  type WorktreeFileResponse,
  type WorktreeGitStatus,
  type WorktreeFileLogEntry,
  type WorktreeFileLogResponse,
  type WorktreeLogResponse,
  type WorktreeSubmoduleChange,
  type WorktreeTreeEntry,
} from "@assistant/shared";
import {
  checkLexicalPath,
  checkoutFailureOf,
  checkoutFilesOn,
  type CheckoutFiles,
} from "../checkoutFileAccess.ts";
import { checkoutGitOn } from "../gitExec.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import {
  expandSubmoduleChanges,
  gitlinkFromPorcelainV2,
  gitlinkFromRaw,
  labelGitlinks,
  parseNumstatZ,
  parseRawZ,
  prefixPatchHeader,
  resolveDirRepo,
  resolveSubmoduleFile,
  statusFromLetter,
  submoduleGit,
  submoduleGitBounded,
  submoduleOfWorkingFile,
  type GitlinkRow,
  type SubmoduleFileHints,
  type SubmoduleFileSource,
  type SubmoduleNewSide,
} from "./worktreeSubmodules.ts";

type CheckoutGit = ReturnType<typeof checkoutGitOn>;

/** The row's git and checkout reads, on its side. */
function sideOf(row: WorktreeRow) {
  const side = checkoutSideOf(row);
  return { ...checkoutGitOn(side), files: checkoutFilesOn(side) };
}

const MAX_TEXT_BYTES = 512 * 1024;
const GITLINK_MODE = "160000";
const MAX_DIFF_CHARS = 700_000;

/** A ref must look like a git rev; blocks option injection (`--foo`) and paths. */
export function isSafeRef(ref: string): boolean {
  return /^[0-9A-Za-z._/~^-]{1,128}$/.test(ref) && !ref.startsWith("-");
}

function assertScope(scope: WorktreeDiffScope): void {
  if (scope.kind !== "range") return;
  if (
    !isSafeRef(scope.from) ||
    (scope.to !== undefined && !isSafeRef(scope.to))
  ) {
    throw new Error("Invalid revision range.");
  }
}

/* --------------------------------- changes -------------------------------- */

/** A scope's listing before submodule expansion, with its gitlink rows. */
interface ScopeListing {
  files: WorktreeChangeFile[];
  gitlinks: GitlinkRow[];
  newSide: SubmoduleNewSide;
}

export interface WorktreeChangesOptions {
  /**
   * List the files changed inside submodules in place of their gitlink rows
   * (`docs/worktree-submodules.md`). Only the HTTP reads ask: the watcher's
   * pushes and the status scan stay superproject-only.
   */
  expandSubmodules?: boolean;
}

export async function getWorktreeChanges(
  row: WorktreeRow,
  scope: WorktreeDiffScope,
  options: WorktreeChangesOptions = {},
): Promise<WorktreeChangesResponse> {
  assertScope(scope);
  const listing = await scopeListing(row, scope);
  let files = listing.files;
  let submodules: WorktreeSubmoduleChange[] = [];
  if (options.expandSubmodules && row.id !== KNOWLEDGE_WORKTREE_ID) {
    const access = sideOf(row).files;
    ({ files, submodules } = await expandSubmoduleChanges(
      row,
      files,
      listing.gitlinks,
      listing.newSide,
      { untrackedStats: (path) => untrackedStats(access, row.path, path) },
    ));
  }
  const { gitOptional } = sideOf(row);
  const [branchRes, headRes] = await Promise.all([
    gitOptional(["rev-parse", "--abbrev-ref", "HEAD"], row.path),
    gitOptional(["rev-parse", "--short", "HEAD"], row.path),
  ]);
  const branchRaw = branchRes.code === 0 ? branchRes.stdout.trim() : "";
  return changesResponse(
    row,
    scope,
    files,
    branchRaw && branchRaw !== "HEAD" ? branchRaw : null,
    headRes.code === 0 ? headRes.stdout.trim() || null : null,
    submodules,
  );
}

function scopeListing(
  row: WorktreeRow,
  scope: WorktreeDiffScope,
): Promise<ScopeListing> {
  return scope.kind === "workingTree"
    ? workingTreeFiles(row)
    : rangeFiles(row, scope.from, scope.to);
}

/** Build a working-tree response from the status watcher's shared git reads. */
export function worktreeChangesFromSnapshot(
  row: WorktreeRow,
  identity: Pick<WorktreeGitStatus, "branch" | "head">,
  files: WorktreeChangeFile[],
): WorktreeChangesResponse {
  return changesResponse(
    row,
    { kind: "workingTree" },
    files,
    identity.branch,
    identity.head,
  );
}

function changesResponse(
  row: WorktreeRow,
  scope: WorktreeDiffScope,
  files: WorktreeChangeFile[],
  branch: string | null,
  head: string | null,
  submodules: WorktreeSubmoduleChange[] = [],
): WorktreeChangesResponse {
  files.sort((a, b) => a.path.localeCompare(b.path));
  const totals = files.reduce(
    (acc, file) => ({
      files: acc.files + 1,
      additions: acc.additions + file.additions,
      deletions: acc.deletions + file.deletions,
    }),
    { files: 0, additions: 0, deletions: 0 },
  );
  return {
    worktreeId: row.id,
    branch,
    head,
    scope,
    files,
    totals,
    ...(submodules.length > 0 ? { submodules } : {}),
    updatedAt: Date.now(),
  };
}

async function workingTreeFiles(row: WorktreeRow): Promise<ScopeListing> {
  const { git, gitOptional } = sideOf(row);
  const [statusRes, numstatRes] = await Promise.all([
    git(["status", "--porcelain=v2", "--untracked-files=all", "-z"], row.path),
    gitOptional(["diff", "--numstat", "-z", "HEAD", "--"], row.path),
  ]);
  const { files, gitlinks } = parsePorcelainV2Z(statusRes.stdout);
  return {
    files: await hydrateWorkingTreeFiles(
      row,
      files,
      parseNumstatZ(numstatRes.code === 0 ? numstatRes.stdout : ""),
    ),
    gitlinks,
    newSide: "worktree",
  };
}

/** Parse the v2 `-z` snapshot already read by worktreeStatus. */
export async function workingTreeFilesFromPorcelainV2(
  row: WorktreeRow,
  statusStdout: string,
  numstatStdout: string,
): Promise<WorktreeChangeFile[]> {
  return hydrateWorkingTreeFiles(
    row,
    parsePorcelainV2Z(statusStdout).files,
    parseNumstatZ(numstatStdout),
  );
}

async function hydrateWorkingTreeFiles(
  row: WorktreeRow,
  files: WorktreeChangeFile[],
  stats: Map<
    string,
    Pick<WorktreeChangeFile, "additions" | "deletions" | "binary">
  >,
): Promise<WorktreeChangeFile[]> {
  const access = sideOf(row).files;
  await Promise.all(
    files.map(async (file) => {
      const found =
        stats.get(file.path) ??
        (file.oldPath ? stats.get(file.oldPath) : undefined);
      if (found) Object.assign(file, found);
      if (file.status === "untracked")
        Object.assign(file, await untrackedStats(access, row.path, file.path));
    }),
  );
  return files;
}

async function rangeFiles(
  row: WorktreeRow,
  from: string,
  to?: string,
): Promise<ScopeListing> {
  const range = to ? [from, to] : [from];
  const { git, gitOptional } = sideOf(row);
  const [rawRes, numstatRes] = await Promise.all([
    git(
      [
        "diff",
        "--raw",
        "-z",
        "--no-abbrev",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        ...range,
        "--",
      ],
      row.path,
    ),
    gitOptional(
      ["diff", "--numstat", "-z", "--find-renames", ...range, "--"],
      row.path,
    ),
  ]);
  const stats = parseNumstatZ(numstatRes.code === 0 ? numstatRes.stdout : "");
  const files: WorktreeChangeFile[] = [];
  const gitlinks: GitlinkRow[] = [];
  for (const raw of parseRawZ(rawRes.stdout)) {
    const link = gitlinkFromRaw(raw, to !== undefined);
    if (link) gitlinks.push(link);
    files.push({
      path: raw.path,
      ...(raw.oldPath !== undefined ? { oldPath: raw.oldPath } : {}),
      status: statusFromLetter(raw.status),
      additions: 0,
      deletions: 0,
      binary: false,
      ...(stats.get(raw.path) ?? {}),
    });
  }
  return { files, gitlinks, newSide: to ? "commit" : "range-worktree" };
}

function statusFromPorcelain(xy: string): WorktreeChangeStatus {
  if (xy.includes("?")) return "untracked";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("C")) return "copied";
  if (xy.includes("A")) return "added";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("M")) return "modified";
  return "changed";
}

function changeFile(
  xy: string,
  path: string,
  oldPath?: string,
): WorktreeChangeFile {
  return {
    path,
    ...(oldPath !== undefined ? { oldPath } : {}),
    status: statusFromPorcelain(xy),
    additions: 0,
    deletions: 0,
    binary: false,
  };
}

function parsePorcelainV2Z(stdout: string): {
  files: WorktreeChangeFile[];
  gitlinks: GitlinkRow[];
} {
  const files: WorktreeChangeFile[] = [];
  const gitlinks: GitlinkRow[] = [];
  const records = stdout.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (!record || record.startsWith("# ") || record.startsWith("! ")) continue;
    if (record.startsWith("? ")) {
      files.push(changeFile("??", record.slice(2)));
      continue;
    }
    const link = gitlinkFromPorcelainV2(record);
    if (link) gitlinks.push(link);

    const ordinary = /^1 (\S{2}) (?:\S+ ){6}(.*)$/s.exec(record);
    if (ordinary) {
      files.push(changeFile(ordinary[1]!, ordinary[2]!));
      continue;
    }
    const renamed = /^2 (\S{2}) (?:\S+ ){7}(.*)$/s.exec(record);
    if (renamed) {
      files.push(changeFile(renamed[1]!, renamed[2]!, records[(index += 1)]));
      continue;
    }
    const unmerged = /^u (\S{2}) (?:\S+ ){8}(.*)$/s.exec(record);
    if (unmerged) files.push(changeFile(unmerged[1]!, unmerged[2]!));
  }
  return { files, gitlinks };
}

/* -------------------------------- file diff -------------------------------- */

/**
 * One changed file's diff. A file inside a submodule is resolved hop by hop
 * through its gitlinks (`resolveSubmoduleFile`), never by re-expanding whole
 * submodules; `hints` are the listing row's own `oldPath`/`status`, used only
 * where git confirms them.
 */
export async function getWorktreeFileDiff(
  row: WorktreeRow,
  path: string,
  scope: WorktreeDiffScope,
  hints: SubmoduleFileHints = {},
): Promise<WorktreeFileDiffResponse> {
  assertScope(scope);
  checkLexicalPath(row.path, path);
  const { gitOptional, files } = sideOf(row);
  const listing = await scopeListing(row, scope);
  const file = listing.files.find(
    (item) => item.path === path || item.oldPath === path,
  );
  if (!file && row.id !== KNOWLEDGE_WORKTREE_ID) {
    const source = await resolveSubmoduleFile(
      row,
      listing.gitlinks,
      listing.newSide,
      path,
      hints,
    );
    if (source) return submoduleFileDiff(row, source);
  }
  if (!file) throw new Error("File is not changed in this scope.");

  const oldRef = scope.kind === "workingTree" ? "HEAD" : scope.from;
  const newRef = scope.kind === "workingTree" ? undefined : scope.to;
  const oldSource =
    file.status === "added" || file.status === "untracked"
      ? undefined
      : `${oldRef}:${file.oldPath ?? file.path}`;
  const newSource =
    file.status === "deleted"
      ? undefined
      : newRef
        ? `${newRef}:${file.path}`
        : file.path;

  const oldContent = oldSource
    ? await showFile(gitOptional, row.path, oldSource)
    : { text: "", binary: false, truncated: false };
  const newContent = newSource
    ? newRef
      ? await showFile(gitOptional, row.path, newSource)
      : await readWorkingFile(files, row.path, file.path)
    : { text: "", binary: false, truncated: false };

  const binary = file.binary || oldContent.binary || newContent.binary;
  let diff = "";
  if (!binary) {
    if (file.status === "untracked") {
      diff = untrackedDiff(file.path, newContent.text);
    } else {
      const range =
        scope.kind === "workingTree"
          ? ["HEAD"]
          : scope.to
            ? [scope.from, scope.to]
            : [scope.from];
      const res = await gitOptional(
        [
          "diff",
          "--no-ext-diff",
          "--no-color",
          "--find-renames",
          // A gitlink row's patch is its pointer line, whatever
          // `diff.submodule` the user configured.
          "--submodule=short",
          ...range,
          "--",
          file.path,
          ...(file.oldPath ? [file.oldPath] : []),
        ],
        row.path,
      );
      diff = res.code === 0 ? truncateDiff(res.stdout) : "";
    }
  }

  // Resolve the committed new side to a stable oid so the client can anchor
  // review comments at exactly the displayed content (ref anchors).
  let newOid: string | undefined;
  if (newRef) {
    const oidRes = await gitOptional(
      ["rev-parse", "--verify", `${newRef}^{commit}`],
      row.path,
    );
    if (oidRes.code === 0) newOid = oidRes.stdout.trim() || undefined;
  }

  return {
    worktreeId: row.id,
    path: file.path,
    ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
    status: file.status,
    language: languageForPath(file.path),
    binary,
    truncated: oldContent.truncated || newContent.truncated,
    diff,
    oldContent: binary ? "" : oldContent.text,
    newContent: binary ? "" : newContent.text,
    ...(newOid ? { newOid } : {}),
    updatedAt: Date.now(),
  };
}

/**
 * A submodule file's diff, read in its verified repository: blobs by the
 * gitlink oids, the working side from the checkout (a symlink as its link
 * text, which is what git's blob holds), and a patch whose every path is
 * superproject-relative like any other patch.
 */
async function submoduleFileDiff(
  row: WorktreeRow,
  source: SubmoduleFileSource,
): Promise<WorktreeFileDiffResponse> {
  const { files } = sideOf(row);
  const { repo, relPath, oldRelPath, status, oldRev, newRev } = source;
  const path = `${repo.prefix}/${relPath}`;
  const oldPath =
    oldRelPath !== undefined ? `${repo.prefix}/${oldRelPath}` : undefined;
  const bounded = (args: string[], maxChars: number) =>
    submoduleGitBounded(row, repo, args, maxChars);
  // A nested gitlink row (its submodule not listed) has no file content on
  // either side: its patch is the pointer line, as at the top level.
  const gitlink =
    source.oldMode === GITLINK_MODE || source.newMode === GITLINK_MODE;
  const show = async (spec: string): Promise<TextContent> => {
    const res = await bounded(["show", spec], MAX_TEXT_BYTES);
    if ("code" in res) return EMPTY_TEXT;
    const text = asText(res.stdout);
    return res.truncated ? { ...text, truncated: true } : text;
  };
  const oldContent =
    gitlink || status === "added" || status === "untracked"
      ? EMPTY_TEXT
      : await show(`${oldRev}:${oldRelPath ?? relPath}`);
  const newContent =
    gitlink || status === "deleted"
      ? EMPTY_TEXT
      : newRev
        ? await show(`${newRev}:${relPath}`)
        : await readWorkingSide(files, row.path, path);
  const binary = oldContent.binary || newContent.binary;
  let diff = "";
  let patchTruncated = false;
  if (!binary) {
    if (status === "untracked") {
      diff = untrackedDiff(path, newContent.text);
    } else {
      const res = await bounded(
        [
          // `prefixPatchHeader` quotes as git does by default.
          "-c",
          "core.quotePath=true",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--find-renames",
          // A nested gitlink row's patch is its pointer line, as at the top.
          "--submodule=short",
          `--src-prefix=a/${repo.prefix}/`,
          `--dst-prefix=b/${repo.prefix}/`,
          oldRev,
          ...(newRev ? [newRev] : []),
          "--",
          relPath,
          ...(oldRelPath !== undefined ? [oldRelPath] : []),
        ],
        MAX_DIFF_CHARS,
      );
      if (!("code" in res)) {
        patchTruncated = res.truncated;
        diff = prefixPatchHeader(res.stdout, repo.prefix);
        if (res.truncated) diff = `${diff}\n… diff truncated …\n`;
      }
    }
  }
  return {
    worktreeId: row.id,
    path,
    ...(oldPath !== undefined ? { oldPath } : {}),
    status,
    language: languageForPath(path),
    binary,
    truncated: oldContent.truncated || newContent.truncated || patchTruncated,
    diff,
    oldContent: binary ? "" : oldContent.text,
    newContent: binary ? "" : newContent.text,
    submodule: repo.prefix,
    updatedAt: Date.now(),
  };
}

const EMPTY_TEXT: TextContent = { text: "", binary: false, truncated: false };

function asText(stdout: string): TextContent {
  const truncated = stdout.length > MAX_TEXT_BYTES;
  const text = truncated ? stdout.slice(0, MAX_TEXT_BYTES) : stdout;
  if (text.includes("\0")) return { text: "", binary: true, truncated };
  return { text, binary: false, truncated };
}

/**
 * A diff's working-tree side: a symlink is its link TEXT (git's blob for a
 * link), anything else the contained file content. Diff-only: the Files view
 * keeps reading through {@link readWorkingFile}.
 */
async function readWorkingSide(
  files: CheckoutFiles,
  root: string,
  relPath: string,
): Promise<TextContent> {
  const slash = relPath.lastIndexOf("/");
  try {
    const parent =
      slash < 0
        ? await files.realpath(root, root)
        : await files.containedRealPath(root, relPath.slice(0, slash));
    const leaf = join(parent, relPath.slice(slash + 1));
    const info = await files.inspect(root, leaf, { follow: false });
    if (info.kind === "symlink")
      return asText(await files.readLink(root, leaf));
  } catch (error) {
    const origin = checkoutFailureOf(error);
    if (origin !== "filesystem" && origin !== "verdict") throw error;
  }
  return readWorkingFile(files, root, relPath);
}

function truncateDiff(diff: string): string {
  return diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n… diff truncated …\n`
    : diff;
}

function untrackedDiff(path: string, content: string): string {
  const lines = content.split("\n");
  const lineCount = content ? countLines(content) : 0;
  const body = lines
    .map((line, index) =>
      index === lines.length - 1 && line === "" ? "" : `+${line}`,
    )
    .filter((line, index) => !(index === lines.length - 1 && line === ""))
    .join("\n");
  const diff = [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lineCount} @@`,
    body,
  ].join("\n");
  return truncateDiff(diff);
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.endsWith("\n")
    ? text.split("\n").length - 1
    : text.split("\n").length;
}

interface TextContent {
  text: string;
  binary: boolean;
  truncated: boolean;
}

async function showFile(
  gitOptional: CheckoutGit["gitOptional"],
  cwd: string,
  source: string,
): Promise<TextContent> {
  const res = await gitOptional(["show", source], cwd);
  if (res.code !== 0) return { text: "", binary: false, truncated: false };
  const truncated = res.stdout.length > MAX_TEXT_BYTES;
  const text = truncated ? res.stdout.slice(0, MAX_TEXT_BYTES) : res.stdout;
  if (text.includes("\0")) return { text: "", binary: true, truncated };
  return { text, binary: false, truncated };
}

/**
 * A working-tree file as text. A filesystem failure or the containment
 * verdict reads as empty; a Worker failure or anything else rejects
 * (`docs/workers.md`, "Checkout files").
 */
async function readWorkingFile(
  files: CheckoutFiles,
  root: string,
  relPath: string,
): Promise<TextContent> {
  let buffer: Buffer;
  try {
    buffer = await files.readFile(
      root,
      await files.containedRealPath(root, relPath),
      MAX_TEXT_BYTES + 1,
    );
  } catch (error) {
    const origin = checkoutFailureOf(error);
    if (origin !== "filesystem" && origin !== "verdict") throw error;
    return { text: "", binary: false, truncated: false };
  }
  const truncated = buffer.length > MAX_TEXT_BYTES;
  const slice = truncated ? buffer.subarray(0, MAX_TEXT_BYTES) : buffer;
  if (slice.includes(0)) return { text: "", binary: true, truncated };
  return { text: slice.toString("utf8"), binary: false, truncated };
}

async function untrackedStats(
  files: CheckoutFiles,
  root: string,
  relPath: string,
): Promise<Pick<WorktreeChangeFile, "additions" | "deletions" | "binary">> {
  const file = await readWorkingFile(files, root, relPath);
  if (file.binary) return { additions: 0, deletions: 0, binary: true };
  return { additions: countLines(file.text), deletions: 0, binary: false };
}

/* ------------------------------- file content ------------------------------ */

export async function getWorktreeFileContent(
  row: WorktreeRow,
  path: string,
  ref?: string,
): Promise<WorktreeFileResponse> {
  if (ref !== undefined && !isSafeRef(ref))
    throw new Error("Invalid revision.");
  checkLexicalPath(row.path, path);
  const { gitOptional, files } = sideOf(row);
  const [content, submodule] = await Promise.all([
    ref
      ? showFile(gitOptional, row.path, `${ref}:${path}`)
      : readWorkingFile(files, row.path, path),
    // Comments and history are not offered inside a submodule; say so here
    // so a direct open never depends on the tree or a change list.
    ref || row.id === KNOWLEDGE_WORKTREE_ID
      ? undefined
      : submoduleOfWorkingFile(row, path),
  ]);
  return {
    worktreeId: row.id,
    path,
    ...(ref ? { ref } : {}),
    ...(submodule ? { submodule } : {}),
    language: languageForPath(path),
    mimeType: mimeForPath(path),
    binary: content.binary,
    truncated: content.truncated,
    content: content.text,
    updatedAt: Date.now(),
  };
}

/* --------------------------------- raw file --------------------------------- */

const MAX_RAW_BYTES = 20 * 1024 * 1024;

export interface WorktreeRawFile {
  content: Buffer;
  contentType: string;
}

/**
 * Raw file bytes for browser-native rendering (images, HTML previews,
 * downloads) — working tree by default, `git show` at a ref. Same containment
 * guard as text reads; refuses (never truncates) over-size files.
 */
export async function getWorktreeFileRaw(
  row: WorktreeRow,
  path: string,
  ref?: string,
): Promise<WorktreeRawFile> {
  if (ref !== undefined && !isSafeRef(ref))
    throw new Error("Invalid revision.");
  checkLexicalPath(row.path, path);
  const { gitRawStdout, files } = sideOf(row);
  let content: Buffer;
  if (ref) {
    const res = await gitRawStdout(
      ["show", `${ref}:${path}`],
      row.path,
      MAX_RAW_BYTES + 1,
    );
    if (res.code !== 0) throw new Error("File not found at that revision.");
    content = res.content;
  } else {
    const real = await files.containedRealPath(row.path, path);
    content = await files
      .readFile(row.path, real, MAX_RAW_BYTES + 1)
      .catch((error: unknown) => {
        if (checkoutFailureOf(error) !== "filesystem") throw error;
        throw new Error("File not found.");
      });
  }
  if (content.length > MAX_RAW_BYTES)
    throw new Error("File is too large to serve raw.");
  return { content, contentType: rawMimeForPath(path, content) };
}

const RAW_BINARY_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  woff: "font/woff",
  woff2: "font/woff2",
};

function rawMimeForPath(path: string, content: Buffer): string {
  const ext = extname(path).slice(1).toLowerCase();
  const binary = RAW_BINARY_MIME[ext];
  if (binary) return binary;
  if (ext === "html" || ext === "htm") return "text/html; charset=utf-8";
  if (ext === "md" || ext === "markdown") return "text/markdown; charset=utf-8";
  if (ext === "json") return "application/json; charset=utf-8";
  if (ext === "css") return "text/css; charset=utf-8";
  if (content.includes(0)) return "application/octet-stream";
  return "text/plain; charset=utf-8";
}

/* ---------------------------------- log ------------------------------------ */

export async function getWorktreeLog(
  row: WorktreeRow,
  limit: number,
): Promise<WorktreeLogResponse> {
  const capped = Math.max(1, Math.min(limit || 50, 200));
  const { gitOptional } = sideOf(row);
  const logRes = await gitOptional(
    [
      "log",
      `--format=%H%x00%h%x00%s%x00%an%x00%at`,
      "-n",
      String(capped),
      "HEAD",
    ],
    row.path,
  );
  if (logRes.code !== 0) return { worktreeId: row.id, entries: [] };
  // Commits unique to the branch, so base-branch context commits can be marked.
  const branchOnlyRes = await gitOptional(
    ["rev-list", `${row.baseBranch}..HEAD`],
    row.path,
  );
  const branchOnly = new Set(
    branchOnlyRes.code === 0
      ? branchOnlyRes.stdout.split("\n").filter(Boolean)
      : [],
  );
  const entries: WorktreeCommitLogEntry[] = [];
  for (const line of logRes.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [oid, shortOid, subject, author, at] = line.split("\0");
    if (!oid || !shortOid) continue;
    entries.push({
      oid,
      shortOid,
      subject: subject ?? "",
      author: author ?? "",
      authoredAt: (Number(at) || 0) * 1000,
      ...(branchOnly.has(oid) ? {} : { onBase: true }),
    });
  }
  return { worktreeId: row.id, entries };
}

/** The empty tree, what a root commit's change is shown against (SHA-1, SHA-256). */
const EMPTY_TREE_OID = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
} as const;

/** What a `KB-Session` trailer value must look like to be reported. */
const SESSION_ID_TRAILER = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The commits reachable from HEAD that touched one file, newest first,
 * following renames so the history does not stop at the last move. Each entry
 * names the file's path in that commit and the parent its change is shown
 * against, so `parentOid..oid` opens that commit's diff in Changes.
 */
export async function getWorktreeFileLog(
  row: WorktreeRow,
  path: string,
  limit: number,
): Promise<WorktreeFileLogResponse> {
  checkLexicalPath(row.path, path);
  const capped = Math.max(1, Math.min(limit || 50, 200));
  const { gitOptional } = sideOf(row);
  const res = await gitOptional(
    [
      "-c",
      "core.quotePath=false",
      "log",
      "--follow",
      "--name-status",
      // The last field is the Knowledge Base's `KB-Session` trailer: which
      // agent session made the commit, when one did.
      "--format=%x1e%H%x00%h%x00%s%x00%an%x00%at%x00%P%x00%(trailers:key=KB-Session,valueonly,unfold,separator=%x20)",
      "-n",
      String(capped + 1),
      "HEAD",
      "--",
      path,
    ],
    row.path,
  );
  if (res.code !== 0)
    return { worktreeId: row.id, path, entries: [], truncated: false };
  const entries: WorktreeFileLogEntry[] = [];
  for (const record of res.stdout.split("\x1e")) {
    const [header, ...statusLines] = record.split("\n");
    if (!header?.trim()) continue;
    const [oid, shortOid, subject, author, at, parents, kbSession] =
      header.split("\0");
    if (!oid || !shortOid) continue;
    // `--name-status` names the file at this commit; a rename's line ends in
    // the new name, which is the one this commit's tree holds.
    const status = statusLines.find((line) => line.trim());
    const pathAtCommit = status?.split("\t").at(-1)?.trim() || path;
    const parentOid =
      parents?.trim().split(" ")[0] ||
      EMPTY_TREE_OID[oid.length === 64 ? 64 : 40];
    // First value only, and only a plausible id: the trailer is commit text.
    const sessionId = kbSession?.trim().split(" ")[0];
    entries.push({
      oid,
      shortOid,
      subject: subject ?? "",
      author: author ?? "",
      authoredAt: (Number(at) || 0) * 1000,
      path: pathAtCommit,
      parentOid,
      ...(sessionId && SESSION_ID_TRAILER.test(sessionId) ? { sessionId } : {}),
    });
  }
  return {
    worktreeId: row.id,
    path,
    entries: entries.slice(0, capped),
    truncated: entries.length > capped,
  };
}

/* ---------------------------------- tree ----------------------------------- */

/**
 * A tree entry's kind and size, or undefined when the filesystem cannot say.
 * lstat, not stat: a repo symlink must not disclose metadata (size /
 * existence) of a target outside the worktree.
 */
async function entryInfo(
  files: CheckoutFiles,
  root: string,
  path: string,
): Promise<{ kind: string; size: number } | undefined> {
  try {
    const info = await files.inspect(root, path, { follow: false });
    return { kind: info.kind, size: Number(info.size) };
  } catch (error) {
    if (checkoutFailureOf(error) !== "filesystem") throw error;
    return undefined;
  }
}

function sortTree(entries: WorktreeTreeEntry[]): WorktreeTreeEntry[] {
  return entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * One directory level of the worktree's working tree. The default is
 * gitignore-aware; `includeIgnored` adds ignored files to the same tracked and
 * untracked listing. A gitlink is a directory marked `submodule`, and a
 * directory inside a submodule is listed by that submodule's own index once
 * the walk down to it has verified every boundary (`resolveDirRepo`).
 */
export async function getWorktreeTree(
  row: WorktreeRow,
  dir: string,
  includeIgnored = false,
): Promise<WorktreeTreeEntry[]> {
  const normalizedDir = dir.replace(/\/+$/, "");
  const prefix = normalizedDir ? `${normalizedDir}/` : "";
  const { git, files: access } = sideOf(row);
  if (normalizedDir) checkLexicalPath(row.path, normalizedDir);
  const where =
    row.id === KNOWLEDGE_WORKTREE_ID
      ? { rel: normalizedDir }
      : await resolveDirRepo(row, normalizedDir);
  if (includeIgnored) {
    // Git can include ignored files only by recursively enumerating every path.
    // Read the requested directory directly instead: the HTTP contract asks for
    // one level, and this also preserves empty ignored directories.
    const absoluteDir = normalizedDir
      ? await access.containedRealPath(row.path, normalizedDir)
      : await access.realpath(row.path, row.path);
    const entries = (await access.readDir(row.path, absoluteDir)).filter(
      (entry) => entry.name !== ".git",
    );
    const infos = await Promise.all(
      entries.map(async (entry) =>
        entry.directory
          ? undefined
          : entryInfo(access, row.path, join(absoluteDir, entry.name)),
      ),
    );
    // A directory is a submodule only when its repository's index says so,
    // populated or not: one probe for the level's directories.
    const dirNames = entries
      .filter((entry) => entry.directory)
      .map((entry) => entry.name);
    // Blocked (an untracked clone, a submodule failing verification): the
    // filesystem still lists it, as it always did; only no git runs there.
    const inRepo = "blocked" in where ? undefined : where;
    const relDir = inRepo?.rel ? `${inRepo.rel}/` : "";
    const labels =
      row.id === KNOWLEDGE_WORKTREE_ID || dirNames.length === 0 || !inRepo
        ? new Map<string, { checkedOut: boolean }>()
        : new Map(
            [
              ...(
                await labelGitlinks(
                  row,
                  inRepo.repo?.dir ?? row.path,
                  inRepo.rel,
                  dirNames.map((name) => `${relDir}${name}`),
                )
              ).entries(),
            ].map(([path, label]) => [path.slice(relDir.length), label]),
          );
    return sortTree(
      entries.map((entry, index): WorktreeTreeEntry => {
        const submodule = labels.get(entry.name);
        const size = infos[index]?.size;
        return {
          name: entry.name,
          path: `${prefix}${entry.name}`,
          kind: entry.directory ? "dir" : "file",
          ...(size !== undefined ? { size } : {}),
          ...(submodule ? { submodule } : {}),
        };
      }),
    );
  }

  // Under an untracked nested repository, or a submodule that failed
  // verification: nothing to list, and no git runs in there.
  if ("blocked" in where) return [];
  const repoDir = where.repo?.dir ?? row.path;
  const relPrefix = where.rel ? `${where.rel}/` : "";
  // `-t` tags each path (`?` untracked, anything else tracked): one process
  // still answers which entries the index holds. Documented as semi-deprecated
  // but stable.
  const args = [
    "ls-files",
    "-co",
    "-t",
    "--exclude-standard",
    "-z",
    "--",
    ...(relPrefix ? [relPrefix] : []),
  ];
  let stdout: string;
  if (where.repo) {
    // A submodule git cannot list answers an empty folder, like an
    // unverified one.
    const res = await submoduleGit(row, where.repo, args);
    stdout = res.code === 0 ? res.stdout : "";
  } else {
    stdout = (await git(args, row.path)).stdout;
  }
  const dirs = new Set<string>();
  const files: { name: string; tracked: boolean }[] = [];
  const seen = new Set<string>();
  for (const record of stdout.split("\0")) {
    if (record.length < 3 || record[1] !== " ") continue;
    const tracked = record[0] !== "?";
    const path = record.slice(2);
    if (!path.startsWith(relPrefix)) continue;
    const rest = path.slice(relPrefix.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      dirs.add(rest.slice(0, slash));
    } else if (!seen.has(rest)) {
      // A conflicted path is listed once per stage.
      seen.add(rest);
      files.push({ name: rest, tracked });
    }
  }
  const infos = await Promise.all(
    files.map((file) =>
      entryInfo(access, repoDir, join(repoDir, relPrefix, file.name)),
    ),
  );
  // A tracked path that is not a regular file on disk (a directory, a
  // symlink, missing) may be a gitlink, populated or not; the index decides,
  // in one probe.
  const candidates = files
    .filter(
      (file, index) =>
        file.tracked &&
        row.id !== KNOWLEDGE_WORKTREE_ID &&
        infos[index]?.kind !== "file",
    )
    .map((file) => `${relPrefix}${file.name}`);
  const labels =
    candidates.length > 0
      ? await labelGitlinks(row, repoDir, where.rel, candidates)
      : new Map<string, { checkedOut: boolean }>();
  const entries: WorktreeTreeEntry[] = [...dirs].map((name) => ({
    name,
    path: `${prefix}${name}`,
    kind: "dir",
  }));
  files.forEach((file, index) => {
    const submodule = labels.get(`${relPrefix}${file.name}`);
    if (submodule) {
      entries.push({
        name: file.name,
        path: `${prefix}${file.name}`,
        kind: "dir",
        submodule,
      });
      return;
    }
    const info = infos[index];
    entries.push({
      name: file.name,
      path: `${prefix}${file.name}`,
      kind: "file",
      ...(info !== undefined ? { size: info.size } : {}),
    });
  });
  return sortTree(entries);
}

/* --------------------------------- language -------------------------------- */

function languageForPath(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    jsonl: "json",
    css: "css",
    scss: "scss",
    html: "xml",
    md: "markdown",
    markdown: "markdown",
    yml: "yaml",
    yaml: "yaml",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    py: "python",
    rb: "ruby",
    rs: "rust",
    go: "go",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    xml: "xml",
    toml: "toml",
    sql: "sql",
  };
  return map[ext] ?? (ext || "plaintext");
}

function mimeForPath(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  if (ext === "md" || ext === "markdown") return "text/markdown";
  if (["ts", "tsx"].includes(ext)) return "text/typescript";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "text/javascript";
  if (ext === "json") return "application/json";
  if (ext === "css") return "text/css";
  if (ext === "html") return "text/html";
  if (["yml", "yaml"].includes(ext)) return "application/yaml";
  return "text/plain";
}
