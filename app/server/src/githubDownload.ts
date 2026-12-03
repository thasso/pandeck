/**
 * `github_download_file`'s core (Task-1566 M4, plan-v03 §6): one repository
 * file's exact bytes, text or binary, for the edge's tool and the local twin.
 * Boundary-clean: it imports no session store, so the edge's tools may use
 * it (`workerBoundary.test.ts`).
 *
 * 1. The Contents API's metadata with the caller's config; only `type: "file"`
 *    without `submodule_git_url`.
 * 2. Proof of a regular file (`regularFileEntry`): the Git trees API, walked
 *    from the ref's root tree (the repository's default branch, read from
 *    `GET /repos/{owner}/{repo}`, when no ref is given) one non-recursive tree
 *    per directory, must hold the path as a blob of mode 100644 or 100755.
 *    Contents follows a symlink to its target and may answer a submodule as
 *    `type: "file"`; the entry's mode tells them apart (120000, 160000 →
 *    not a file). The entry's sha must equal the Contents `sha` (a branch that
 *    moved between the reads is an integrity refusal). A truncated tree that
 *    does not show the entry is refused, never guessed.
 * 3. Its `size` over the limit is refused before any byte is fetched.
 * 4. The bytes: inline base64 only when it decodes to exactly `size` bytes,
 *    else the `download_url` through `fetchRedirectedWithoutCredential` (no
 *    credential, `https:` only, at most 3 hops), reading at most limit + 1.
 * 5. The byte count must equal `size` and the git blob SHA-1 must equal
 *    `sha`; anything else is refused, never truncated.
 * 6. A small file starting with Git LFS's pointer line is flagged.
 * 7. The MIME type comes from the name's extension (`mimeByName.ts`); a name
 *    it does not know, or an LFS pointer, is `text/plain` when the bytes are
 *    UTF-8 without a NUL, so `/mcp` can answer a small source file as text.
 *    The UTF-8 check decodes in 64 KiB chunks, never the whole file at once.
 *
 * Requests per download: 1 (Contents) + 1 (the repository, only without a
 * ref) + one tree per path segment (the root and each directory above the
 * file) + the raw download when the content is not inline (at most 4 hops),
 * all API requests with the call's one credential, the raw ones with none.
 *
 * Never returned, thrown or logged: the `download_url`, its host or query (a
 * private repository's carries a short-lived `?token=`), or a redirect's
 * `Location`. Every refusal is a fixed text chosen by its reason.
 */
import { createHash } from "node:crypto";
import {
  fetchRedirectedWithoutCredential,
  githubRequest,
  type GithubApiConfig,
} from "./githubClient.ts";
import { githubRepoOf, type GithubReadDeps } from "./githubRead.ts";
import { inferMimeFromName } from "./mimeByName.ts";

/** A download's limit when the call names none (PD5). */
export const GITHUB_DOWNLOAD_DEFAULT_BYTES = 25 * 1024 * 1024;
/** The cap: GitHub refuses non-LFS blobs over 100 MiB (F5). */
export const GITHUB_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** Longest `path` and `ref` a call may name. */
export const GITHUB_DOWNLOAD_PATH_MAX_CHARS = 4096;
export const GITHUB_DOWNLOAD_REF_MAX_CHARS = 255;
/** A Git LFS pointer file is small and starts with this line. */
const LFS_POINTER_MAX_BYTES = 1024;
const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";
const SHA1_RE = /^[0-9a-f]{40}$/;

export const GITHUB_DOWNLOAD_LABEL = "GitHub: Download File";
export const GITHUB_DOWNLOAD_SEARCH_HINT =
  "github repository file download binary image pdf archive blob save attachment";
export const GITHUB_DOWNLOAD_DESCRIPTION =
  "Download one repository file, text or binary, at an optional ref and save it as a session attachment, without putting its contents in your context. The result names the attachment, the file's blob sha and size; the bytes are checked against that sha and never truncated. Inspect it with read_attachment, convert_pdf or convert_xlsx. To read text or list a directory use github_get_content. A Git LFS file arrives as its pointer file (lfsPointer: true).";

export const GITHUB_DOWNLOAD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["repo", "path"],
  properties: {
    repo: {
      type: "string",
      description: 'Repository as "owner/repo".',
    },
    path: {
      type: "string",
      description: "The file's path in the repository.",
    },
    ref: {
      type: "string",
      description: "Branch, tag or commit; the default branch when omitted.",
    },
    maxBytes: {
      type: "number",
      description: `Largest file downloaded. Defaults to ${GITHUB_DOWNLOAD_DEFAULT_BYTES} bytes, at most ${GITHUB_DOWNLOAD_MAX_BYTES}.`,
    },
  },
} as const;

export type GithubDownloadParams = {
  repo: string;
  path: string;
  ref?: string;
  maxBytes?: number;
};

/** Why a download was refused; each has one fixed text. */
type GithubDownloadReason =
  "path" | "ref" | "not_file" | "too_large" | "integrity" | "download_failed";

/** The fixed texts; `tooLarge` names the limit and the cap in effect. */
const GITHUB_DOWNLOAD_TEXT = {
  path: "Pass the file's path in the repository, e.g. docs/logo.png.",
  ref: `Pass a ref of at most ${GITHUB_DOWNLOAD_REF_MAX_CHARS} characters, or none for the default branch.`,
  notFile:
    "That path is not a file: a directory, symlink or submodule cannot be downloaded. List a directory with github_get_content.",
  tooLarge: (limit: number, cap: number) =>
    `The file is larger than the ${limit}-byte limit; nothing was saved. Raise maxBytes (at most ${cap}) to fetch it.`,
  integrity:
    "GitHub's bytes did not match the file's size and sha; nothing was saved. Try again.",
  downloadFailed: "GitHub did not return the file; try again later.",
} as const;

const TEXT_OF: Record<Exclude<GithubDownloadReason, "too_large">, string> = {
  path: GITHUB_DOWNLOAD_TEXT.path,
  ref: GITHUB_DOWNLOAD_TEXT.ref,
  not_file: GITHUB_DOWNLOAD_TEXT.notFile,
  integrity: GITHUB_DOWNLOAD_TEXT.integrity,
  download_failed: GITHUB_DOWNLOAD_TEXT.downloadFailed,
};

/**
 * A refusal with its reason; the message is the reason's fixed text, except
 * `too_large`, whose text the caller builds with its own cap.
 */
export class GithubDownloadRefusal extends Error {
  constructor(readonly reason: GithubDownloadReason) {
    super(
      reason === "too_large"
        ? "The file is larger than the limit."
        : TEXT_OF[reason],
    );
    this.name = "GithubDownloadRefusal";
  }
}

/** The refusal's text, with `cap` for an over-limit file. */
export function githubDownloadText(
  refusal: GithubDownloadRefusal,
  limit: number,
  cap: number,
): string {
  return refusal.reason === "too_large"
    ? GITHUB_DOWNLOAD_TEXT.tooLarge(limit, cap)
    : refusal.message;
}

/** The checked input: the repository, path and ref the call names. */
export interface GithubDownloadTarget {
  owner: string;
  repo: string;
  path: string;
  ref: string | undefined;
}

/**
 * The input, checked before any credential read: "owner/repo" (or a bare
 * name with `defaultOwner`), a non-empty path, and a bounded ref.
 */
export function githubDownloadTargetOf(
  params: GithubDownloadParams,
  defaultOwner?: () => string,
): GithubDownloadTarget {
  const { owner, repo } = githubRepoOf(String(params.repo ?? ""), defaultOwner);
  const path = String(params.path ?? "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!path || path.length > GITHUB_DOWNLOAD_PATH_MAX_CHARS)
    throw new GithubDownloadRefusal("path");
  const ref =
    typeof params.ref === "string" ? params.ref.trim() || undefined : undefined;
  if (ref !== undefined && ref.length > GITHUB_DOWNLOAD_REF_MAX_CHARS)
    throw new GithubDownloadRefusal("ref");
  return { owner, repo, path, ref };
}

/** The tool's JSON, the same on the edge and locally (before staging). */
export interface GithubDownloadJson {
  status: "saved_file";
  repository: string;
  path: string;
  ref: string | null;
  sha: string;
  size: number;
  lfsPointer: boolean;
}

export interface GithubDownloaded {
  json: GithubDownloadJson;
  file: { name: string; mimeType: string; bytes: Buffer };
}

/** The git blob id of `bytes`: SHA-1 over `blob <size>\0` and the bytes. */
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

/**
 * Downloads `target`'s file within `limit` bytes. Throws a
 * `GithubDownloadRefusal`, the client's `GithubHttpError` for the metadata
 * read, or the signal's abort.
 */
export async function downloadRepoFile(
  config: GithubApiConfig,
  target: GithubDownloadTarget,
  limit: number,
  deps: Pick<GithubReadDeps, "signal"> = {},
): Promise<GithubDownloaded> {
  const encodedPath = target.path
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  const repoPath = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  const res = await githubRequest<unknown>(
    config,
    "GET",
    `${repoPath}/contents/${encodedPath}`,
    {
      query: { ref: target.ref },
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    },
  );
  const data = res.data;
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new GithubDownloadRefusal("not_file");
  const meta = data as Record<string, unknown>;
  if (meta.type !== "file" || meta.submodule_git_url != null)
    throw new GithubDownloadRefusal("not_file");
  const { size, sha } = meta;
  if (
    !Number.isSafeInteger(size) ||
    (size as number) < 0 ||
    typeof sha !== "string" ||
    !SHA1_RE.test(sha)
  )
    throw new GithubDownloadRefusal("integrity");
  const entrySha = await regularFileEntry(config, repoPath, target, deps);
  if (entrySha !== sha) throw new GithubDownloadRefusal("integrity");
  const declared = size as number;
  if (declared > limit) throw new GithubDownloadRefusal("too_large");

  const bytes = await fileBytes(meta, declared, limit, deps.signal);
  if (bytes.byteLength !== declared || gitBlobSha(bytes) !== sha)
    throw new GithubDownloadRefusal("integrity");

  const lfsPointer =
    declared <= LFS_POINTER_MAX_BYTES &&
    bytes.subarray(0, LFS_POINTER_PREFIX.length).toString("latin1") ===
      LFS_POINTER_PREFIX;
  const name = target.path.split("/").pop() || target.path;
  return {
    json: {
      status: "saved_file",
      repository: `${target.owner}/${target.repo}`,
      path: target.path,
      ref: target.ref ?? null,
      sha,
      size: declared,
      lfsPointer,
    },
    file: {
      name,
      mimeType: fileMimeType(name, bytes, lfsPointer),
      bytes,
    },
  };
}

/** A regular file's Git modes: plain and executable. */
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const TREE_MODE = "040000";

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

/**
 * The blob sha of `target.path`'s entry at its ref, proven a regular file
 * by the Git trees: the root tree of the ref (or of the default branch), then
 * each directory's tree by its sha. Any other entry (a symlink 120000, a
 * submodule 160000, a tree), a path that is not there, or a truncated tree
 * without the entry is `not_file`; a malformed answer is `download_failed`.
 */
async function regularFileEntry(
  config: GithubApiConfig,
  repoPath: string,
  target: GithubDownloadTarget,
  deps: Pick<GithubReadDeps, "signal">,
): Promise<string> {
  const options = deps.signal !== undefined ? { signal: deps.signal } : {};
  let treeish = target.ref;
  if (treeish === undefined) {
    const repo = await githubRequest<unknown>(config, "GET", repoPath, options);
    const branch = isRecord(repo.data) ? repo.data.default_branch : undefined;
    if (typeof branch !== "string" || !branch)
      throw new GithubDownloadRefusal("download_failed");
    treeish = branch;
  }
  const segments = target.path.split("/").filter(Boolean);
  let tree = encodeURIComponent(treeish);
  for (const [index, segment] of segments.entries()) {
    const res = await githubRequest<unknown>(
      config,
      "GET",
      `${repoPath}/git/trees/${tree}`,
      options,
    );
    const entry = treeEntryOf(res.data, segment);
    const last = index === segments.length - 1;
    if (
      last
        ? entry.type !== "blob" || !REGULAR_FILE_MODES.has(entry.mode)
        : entry.type !== "tree" || entry.mode !== TREE_MODE
    )
      throw new GithubDownloadRefusal("not_file");
    if (last) return entry.sha;
    tree = entry.sha;
  }
  throw new GithubDownloadRefusal("not_file");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `name`'s entry in one tree answer; refused when absent or malformed. */
function treeEntryOf(data: unknown, name: string): TreeEntry {
  if (!isRecord(data) || !Array.isArray(data.tree))
    throw new GithubDownloadRefusal("download_failed");
  for (const one of data.tree as unknown[]) {
    if (!isRecord(one) || one.path !== name) continue;
    const { mode, type, sha } = one;
    if (
      typeof mode !== "string" ||
      typeof type !== "string" ||
      typeof sha !== "string" ||
      !SHA1_RE.test(sha)
    )
      throw new GithubDownloadRefusal("download_failed");
    return { path: name, mode, type, sha };
  }
  // Absent, in a whole tree or a truncated one: never assumed a file.
  throw new GithubDownloadRefusal("not_file");
}

const OCTET_STREAM = "application/octet-stream";
/** The UTF-8 check's chunk: each decode holds at most this many bytes. */
const UTF8_CHECK_CHUNK_BYTES = 64 * 1024;

/** The type by name, else `text/plain` for UTF-8 bytes without a NUL. */
function fileMimeType(
  name: string,
  bytes: Buffer,
  lfsPointer: boolean,
): string {
  const byName = lfsPointer ? OCTET_STREAM : inferMimeFromName(name);
  if (byName !== OCTET_STREAM || bytes.includes(0)) return byName;
  return isUtf8InChunks(bytes) ? "text/plain" : OCTET_STREAM;
}

/**
 * Whether `bytes` are valid UTF-8, decided in bounded chunks: a fatal
 * streaming decoder sees at most 64 KiB at a time (a sequence split across
 * chunks carries over; one cut short at the end fails the final flush), and
 * each chunk's text is dropped at once, so the check never holds a string of
 * the whole file.
 */
function isUtf8InChunks(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (let at = 0; at < bytes.byteLength; at += UTF8_CHECK_CHUNK_BYTES)
      decoder.decode(bytes.subarray(at, at + UTF8_CHECK_CHUNK_BYTES), {
        stream: true,
      });
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

/**
 * The file's bytes: the inline base64 when it decodes to exactly `size`
 * bytes, else the `download_url` without a credential.
 */
async function fileBytes(
  meta: Record<string, unknown>,
  size: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  if (meta.encoding === "base64" && typeof meta.content === "string") {
    const inline = Buffer.from(meta.content, "base64");
    if (inline.byteLength === size) return inline;
  }
  const url = meta.download_url;
  if (typeof url !== "string" || !url)
    throw new GithubDownloadRefusal("download_failed");
  return rawBytes(url, limit, signal);
}

/**
 * At most `limit + 1` bytes of `url`, fetched with no credential. Any
 * failure but the caller's abort is `download_failed`: its message names no
 * URL, host, query or status.
 */
async function rawBytes(
  url: string,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetchRedirectedWithoutCredential(url, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new GithubDownloadRefusal("download_failed");
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new GithubDownloadRefusal("download_failed");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new GithubDownloadRefusal("download_failed");
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // More than the limit is never cut to fit: the size check refuses it.
  if (total > limit) throw new GithubDownloadRefusal("integrity");
  return Buffer.concat(chunks, total);
}

/** A staged attachment as the session store records it (structural). */
interface StagedAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  path: string;
}

/**
 * The agent's result, the same for the local tool and client mode's
 * (`tools/gateway/remoteFiles.ts`): the JSON's fields in order, then the
 * staged attachment.
 */
export function githubDownloadResult(
  json: GithubDownloadJson,
  staged: StagedAttachment,
): GithubDownloadJson & { sessionAttachment: StagedAttachment } {
  return {
    status: json.status,
    repository: json.repository,
    path: json.path,
    ref: json.ref,
    sha: json.sha,
    size: json.size,
    lfsPointer: json.lfsPointer,
    sessionAttachment: {
      id: staged.id,
      name: staged.name,
      mimeType: staged.mimeType,
      size: staged.size,
      path: staged.path,
    },
  };
}
