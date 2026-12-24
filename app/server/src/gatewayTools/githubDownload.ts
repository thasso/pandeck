/**
 * `github_download_file` on the edge (Task-1566 M4, plan-v03 §6): one
 * repository file's exact bytes as a file answer, with the local tool's
 * schema and description, run with the call's one routed GitHub credential
 * (`githubRoute`, R1: repository-scoped). Pandeck stages the bytes; the edge
 * keeps nothing.
 *
 * File-capable (`file`), one at a time per edge (`host.ts`): on a client
 * connection under `file`, and on `/mcp` under `file.mcp`, whose metadata is
 * the closed projection below and whose URI names only the blob sha. The
 * input is checked before the credential read. Every failure is a fixed text
 * (`githubEdgeRead.ts` and the core's), never an error's message from
 * GitHub, and never the file's `download_url`, which for a private
 * repository carries a short-lived token in its query.
 */
import {
  downloadRepoFile,
  GITHUB_DOWNLOAD_DEFAULT_BYTES,
  GITHUB_DOWNLOAD_DESCRIPTION,
  GITHUB_DOWNLOAD_MAX_BYTES,
  GITHUB_DOWNLOAD_SCHEMA,
  GithubDownloadRefusal,
  githubDownloadTargetOf,
  githubDownloadText,
  type GithubDownloadParams,
  type GithubDownloadTarget,
} from "../githubDownload.ts";
import { FILE_DEADLINE_MS } from "./confluenceDownload.ts";
import {
  FileResult,
  ToolError,
  type GithubToolDescriptor,
  type McpFileSpec,
} from "./descriptor.ts";
import { runEdgeGithubRead } from "./githubEdgeRead.ts";
import {
  MCP_ADDRESS_ADVICE,
  MCP_FILE_MAX_BYTES,
  MCP_IMAGE_INLINE_MAX,
  MCP_IMAGE_MAX_DIM,
  MCP_TEXT_INLINE_MAX,
  mcpLimitDescription,
} from "./mcpFileResult.ts";

/** The download's `/mcp` description, in the Confluence download's terms. */
const MCP_DOWNLOAD_DESCRIPTION = `Download one GitHub repository file at an optional ref and return its bytes in this result, after a JSON part with the repository, path, ref, the file's blob sha and size, and whether it is a Git LFS pointer. The bytes are checked against that sha and never truncated. A UTF-8 text file up to ${MCP_TEXT_INLINE_MAX} bytes comes back as text, and a PNG, JPEG, GIF or WebP image up to ${MCP_IMAGE_INLINE_MAX} bytes and ${MCP_IMAGE_MAX_DIM} pixels a side as an image; larger images and other files up to ${MCP_FILE_MAX_BYTES} bytes arrive as saved files. ${MCP_ADDRESS_ADVICE} A file over the limit is refused and nothing is sent. To read text or list a directory use github_get_content.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The `/mcp` metadata: exactly these fields of the tool's JSON. */
function projectDownload(json: unknown): Record<string, unknown> {
  const source = isRecord(json) ? json : {};
  return {
    status: "downloaded_file",
    repository: source.repository ?? null,
    path: source.path ?? null,
    ref: source.ref ?? null,
    sha: source.sha ?? null,
    size: source.size ?? null,
    lfsPointer: source.lfsPointer ?? null,
  };
}

/** The file part's URI: the blob sha only, no repository, path or query. */
function downloadUri(json: unknown): string {
  const sha = isRecord(json) && typeof json.sha === "string" ? json.sha : "";
  return `pandeck-gateway://github/blob/${encodeURIComponent(sha)}`;
}

const MCP_DOWNLOAD: McpFileSpec = {
  description: MCP_DOWNLOAD_DESCRIPTION,
  limitDescription: mcpLimitDescription(
    GITHUB_DOWNLOAD_DEFAULT_BYTES,
    GITHUB_DOWNLOAD_MAX_BYTES,
  ),
  maxBytes: GITHUB_DOWNLOAD_MAX_BYTES,
  defaultBytes: GITHUB_DOWNLOAD_DEFAULT_BYTES,
  project: projectDownload,
  uri: downloadUri,
};

/** A core refusal as its fixed text, with the cap of the spec in effect. */
function refusalText(err: unknown, limit: number, cap: number): unknown {
  return err instanceof GithubDownloadRefusal
    ? new ToolError(githubDownloadText(err, limit, cap))
    : err;
}

export const githubDownloadFile: GithubToolDescriptor = {
  name: "github_download_file",
  description: GITHUB_DOWNLOAD_DESCRIPTION,
  inputSchema: GITHUB_DOWNLOAD_SCHEMA,
  effect: "read",
  actionKey: "github:read",
  integration: "github",
  deadlineMs: FILE_DEADLINE_MS,
  file: {
    limitParam: "maxBytes",
    defaultBytes: GITHUB_DOWNLOAD_DEFAULT_BYTES,
    maxBytes: GITHUB_DOWNLOAD_MAX_BYTES,
    mcp: MCP_DOWNLOAD,
  },
  async execute(params, ctx) {
    const limit = ctx.maxFileBytes;
    const cap = ctx.maxFileCap;
    if (limit === undefined || cap === undefined)
      throw new Error("no file limit");
    let target: GithubDownloadTarget | undefined;
    const downloaded = await runEdgeGithubRead(
      ctx,
      async (config) => {
        if (!target) throw new Error("download input unchecked");
        try {
          return await downloadRepoFile(config, target, limit, {
            signal: ctx.signal,
          });
        } catch (err) {
          throw refusalText(err, limit, cap);
        }
      },
      {
        // Before the credential read: the edge has no default owner.
        check: () => {
          try {
            target = githubDownloadTargetOf(params as GithubDownloadParams);
          } catch (err) {
            throw refusalText(err, limit, cap);
          }
        },
        repo: params.repo as string,
      },
    );
    return new FileResult(downloaded.json, downloaded.file);
  },
};
