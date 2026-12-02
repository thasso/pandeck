/**
 * The local `github_download_file` (Task-1566 PD6): server mode's twin of
 * the edge's file tool, on the Settings PAT. The same core
 * (`githubDownload.ts`): the metadata with the PAT, the bytes from the
 * file's `download_url` without it, checked against the blob sha and never
 * truncated; then staged once in the session's attachment store. Client mode
 * has no local twin: `gateway-github` lists the edge's.
 */
import {
  downloadRepoFile,
  GITHUB_DOWNLOAD_DEFAULT_BYTES,
  GITHUB_DOWNLOAD_DESCRIPTION,
  GITHUB_DOWNLOAD_LABEL,
  GITHUB_DOWNLOAD_MAX_BYTES,
  GITHUB_DOWNLOAD_SCHEMA,
  GITHUB_DOWNLOAD_SEARCH_HINT,
  GithubDownloadRefusal,
  githubDownloadResult,
  githubDownloadTargetOf,
  githubDownloadText,
  type GithubDownloadParams,
} from "../../githubDownload.ts";
import { clamp } from "../../githubRead.ts";
import { getGithubToolConfig } from "../../githubSettings.ts";
import { defineAgentTool, jsonResult } from "../../mcp/tool.ts";
import { stageSessionAttachment } from "../../sessionAttachments.ts";
import { resolveRepo } from "./githubTools.ts";

/** A core refusal as its fixed text, with the local cap. */
function localText(err: unknown, limit: number): unknown {
  return err instanceof GithubDownloadRefusal
    ? new Error(githubDownloadText(err, limit, GITHUB_DOWNLOAD_MAX_BYTES))
    : err;
}

export const githubDownloadFileTool = defineAgentTool<GithubDownloadParams>({
  name: "github_download_file",
  label: GITHUB_DOWNLOAD_LABEL,
  description: GITHUB_DOWNLOAD_DESCRIPTION,
  searchHint: GITHUB_DOWNLOAD_SEARCH_HINT,
  parameters: GITHUB_DOWNLOAD_SCHEMA,
  async execute(params, ctx) {
    const config = getGithubToolConfig();
    const limit = clamp(
      params.maxBytes,
      GITHUB_DOWNLOAD_DEFAULT_BYTES,
      1,
      GITHUB_DOWNLOAD_MAX_BYTES,
    );
    // The local words for a bad repository, with Settings' default owner.
    const { owner, repo } = resolveRepo(String(params.repo ?? ""));
    let downloaded;
    try {
      downloaded = await downloadRepoFile(
        config,
        githubDownloadTargetOf({ ...params, repo: `${owner}/${repo}` }),
        limit,
        ctx.signal !== undefined ? { signal: ctx.signal } : {},
      );
    } catch (err) {
      throw localText(err, limit);
    }
    const staged = stageSessionAttachment(ctx.session.sessionId, {
      name: downloaded.file.name,
      mimeType: downloaded.file.mimeType,
      bytes: downloaded.file.bytes,
      source: "github",
    });
    return jsonResult(githubDownloadResult(downloaded.json, staged));
  },
});
