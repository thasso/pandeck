/**
 * `github_get_content`'s read core (Task-1449; see `githubRead.ts`): a
 * directory listing, or one file's bounded text, metadata, or binary.
 */
import {
  fetchRedirectedWithoutCredential,
  GithubHttpError,
  githubRequest,
  type GithubTokenConfig,
} from "./githubClient.ts";
import {
  clamp,
  dropNulls,
  githubRepoOf,
  type GithubReadDeps,
} from "./githubRead.ts";

/** Cap directory listings so a large tree stays compact. */
const MAX_DIR_ENTRIES = 300;

/**
 * What a binary file's answer says where no session can hold the bytes
 * (the gateway edge, PR6-D2): one constant, so the download tool that
 * follows can be named here.
 */
export const GITHUB_BINARY_NOTE =
  "Binary file; its contents are not returned here. Clone the repository to get it.";

export type GithubGetContentParams = {
  repo: string;
  path?: string;
  ref?: string;
  maxChars?: number;
  maxDownloadBytes?: number;
};

/** A staged binary, as the session attachment store records it. */
interface GithubStagedBinary {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface GithubGetContentDeps extends GithubReadDeps {
  /**
   * Stage a binary file in the caller's session by reference (the local
   * tool); absent, a binary file answers status `binary` with metadata.
   */
  stageBinary?: (name: string, bytes: Buffer) => GithubStagedBinary;
}

export async function githubGetContent(
  config: GithubTokenConfig,
  params: GithubGetContentParams,
  deps: GithubGetContentDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const rawPath = (params.path ?? "").trim().replace(/^\/+/, "");
  const ref = params.ref?.trim() || undefined;
  const maxChars = clamp(params.maxChars, 20_000, 1, 200_000);
  const maxDownloadBytes = clamp(
    params.maxDownloadBytes,
    10 * 1024 * 1024,
    1,
    25 * 1024 * 1024,
  );
  const encodedPath = rawPath
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
  const repoFull = `${owner}/${repo}`;

  const res = await githubRequest<any>(config, "GET", base, {
    query: { ref },
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  const data = res.data;

  // Directory: a bounded compact listing.
  if (Array.isArray(data)) {
    const entries = data
      .slice(0, MAX_DIR_ENTRIES)
      .map((entry: Record<string, any>) =>
        dropNulls({
          name: entry.name ?? null,
          path: entry.path ?? null,
          type: entry.type ?? null,
          size:
            entry.type === "file" && typeof entry.size === "number"
              ? entry.size
              : null,
          sha: entry.sha ?? null,
          url: entry.html_url ?? null,
        }),
      );
    return dropNulls({
      repo: repoFull,
      path: rawPath,
      ref: ref ?? null,
      type: "dir",
      returned: entries.length,
      truncated: data.length > MAX_DIR_ENTRIES ? true : null,
      entries,
    });
  }

  const meta = {
    repo: repoFull,
    path: typeof data.path === "string" ? data.path : rawPath,
    ref: ref ?? null,
    sha: data.sha ?? null,
    url: data.html_url ?? null,
  };

  // Symlink / submodule: metadata only.
  if (data.type && data.type !== "file") {
    return dropNulls({
      ...meta,
      type: data.type,
      size: typeof data.size === "number" ? data.size : null,
      target: data.target ?? null,
      submoduleGitUrl: data.submodule_git_url ?? null,
    });
  }

  // File.
  const size = typeof data.size === "number" ? data.size : 0;
  const fileMeta = { ...meta, type: "file", size };
  if (size > maxDownloadBytes) {
    return dropNulls({
      ...fileMeta,
      status: "too_large",
      note: `File is ${size} bytes, above the ${maxDownloadBytes}-byte cap; raise maxDownloadBytes to fetch it.`,
    });
  }

  let bytes: Buffer;
  if (typeof data.content === "string" && data.encoding === "base64") {
    bytes = Buffer.from(data.content, "base64");
  } else if (typeof data.download_url === "string" && data.download_url) {
    bytes = await downloadBounded(
      data.download_url,
      maxDownloadBytes,
      deps.signal,
    );
  } else {
    return dropNulls({
      ...fileMeta,
      status: "unavailable",
      note: "GitHub returned no inline content or download URL for this file.",
    });
  }

  // Binary content stays off-context: staged by reference, or metadata only.
  if (looksBinary(bytes)) {
    const name = rawPath.split("/").pop() || repo;
    if (!deps.stageBinary)
      return dropNulls({
        ...fileMeta,
        name,
        status: "binary",
        note: GITHUB_BINARY_NOTE,
      });
    const staged = deps.stageBinary(name, bytes);
    return dropNulls({
      ...fileMeta,
      status: "saved_attachment",
      attachment: {
        id: staged.id,
        name: staged.name,
        mimeType: staged.mimeType,
        size: staged.size,
      },
    });
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return dropNulls({
    ...fileMeta,
    status: "content",
    encoding: "utf-8",
    contentTruncated: text.length > maxChars ? true : null,
    content: text.slice(0, maxChars),
  });
}

/**
 * Stream a pre-signed raw-content URL up to a byte cap. It carries no
 * credential at all, on the first request or any redirect.
 */
async function downloadBounded(
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const res = await fetchRedirectedWithoutCredential(url, signal);
  if (!res.ok || !res.body)
    throw new GithubHttpError(
      res.status,
      `GitHub raw download failed with HTTP ${res.status}.`,
    );
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) {
      chunks.push(value);
      total += value.length;
    }
  }
  try {
    await reader.cancel();
  } catch {
    /* already drained */
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

/** Heuristic: a NUL byte in the leading bytes marks the payload as binary. */
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
