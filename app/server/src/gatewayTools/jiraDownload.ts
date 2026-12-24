/**
 * `jira_download_attachment` on the edge (Task-1704 PR-A): one Jira issue
 * attachment's bytes as a file answer, with the local tool's schema,
 * description and `attachment` fields, run with the calling user's Atlassian
 * credential. Pandeck stages the bytes; the edge keeps nothing.
 *
 * File-capable (`file`), one at a time per edge (`host.ts`): on a client
 * connection under `file`, and on `/mcp` under `file.mcp`, with its own
 * description and limit, the metadata as the closed projection below and the
 * bytes as the answer's file part (`mcp.ts`). The id is checked before the
 * credential read. Every failure is a fixed text chosen by type, status or
 * reason, never by an error's message, which may quote Jira's body, a file
 * name or a URL.
 */
import {
  AtlassianDownloadError,
  AtlassianHttpError,
} from "../atlassian/atlassianFetch.ts";
import {
  JIRA_ATTACHMENT_MAX_BYTES,
  JIRA_DOWNLOAD_DEFAULT_BYTES,
  JIRA_DOWNLOAD_DESCRIPTION,
  JIRA_DOWNLOAD_SCHEMA,
  JiraAttachmentReadError,
  downloadJiraAttachment,
  normalizeJiraAttachmentId,
  type JiraDownloadParams,
} from "../jiraAttachments.ts";
import { credentialRejectedText, jiraConfigOf } from "./atlassian.ts";
import { FILE_DEADLINE_MS } from "./confluenceDownload.ts";
import {
  FileResult,
  ToolError,
  type AtlassianCredential,
  type McpFileSpec,
  type ToolDescriptor,
} from "./descriptor.ts";
import {
  MCP_ADDRESS_ADVICE,
  MCP_FILE_MAX_BYTES,
  MCP_IMAGE_INLINE_MAX,
  MCP_IMAGE_MAX_DIM,
  MCP_TEXT_INLINE_MAX,
  mcpLimitDescription,
} from "./mcpFileResult.ts";

export const JIRA_DOWNLOAD_TEXT = {
  invalidAttachmentId:
    "That is not a Jira attachment id. Use the id jira_lookup kind=attachments returns, e.g. 10042.",
  notFound:
    "No such attachment, or it isn't visible to your Atlassian account.",
  metadataTooLarge:
    "The attachment's metadata is larger than the 256 KiB read limit; nothing was saved.",
  downloadFailed: "Jira did not return the attachment; try again later.",
  /** `cap` is the spec in effect's (`ctx.maxFileCap`). */
  tooLarge: (limit: number, cap: number) =>
    `The attachment is larger than the ${limit}-byte limit; nothing was saved. Raise maxBytes (at most ${cap}) to fetch it.`,
} as const;

/** The download's `/mcp` description. */
const MCP_DOWNLOAD_DESCRIPTION = `Download one Jira issue attachment and return its bytes in this result, after a JSON part with the attachment's metadata and the file's name, type, size and SHA-256. A UTF-8 text file up to ${MCP_TEXT_INLINE_MAX} bytes comes back as text, and a PNG, JPEG, GIF or WebP image up to ${MCP_IMAGE_INLINE_MAX} bytes and ${MCP_IMAGE_MAX_DIM} pixels a side as an image; larger images and other files up to ${MCP_FILE_MAX_BYTES} bytes arrive as saved files. ${MCP_ADDRESS_ADVICE} A file over the limit is refused and nothing is sent. Find attachment ids with jira_lookup kind=attachments.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The `/mcp` metadata: exactly these fields of the tool's JSON. Never the
 * author, a path, a URL or a session field.
 */
function projectDownload(json: unknown): Record<string, unknown> {
  const source = isRecord(json) ? json : {};
  const attachment = isRecord(source.attachment) ? source.attachment : {};
  return {
    status: "downloaded_attachment",
    attachment: {
      id: attachment.id ?? null,
      filename: attachment.filename ?? null,
      mimeType: attachment.mimeType ?? null,
      size: attachment.size ?? null,
      created: attachment.created ?? null,
    },
  };
}

/** The file part's URI: the attachment id only, without an extension. */
function downloadUri(json: unknown): string {
  const attachment =
    isRecord(json) && isRecord(json.attachment) ? json.attachment : {};
  const id = typeof attachment.id === "string" ? attachment.id : "";
  return `pandeck-gateway://jira/attachment/${encodeURIComponent(id)}`;
}

const MCP_DOWNLOAD: McpFileSpec = {
  description: MCP_DOWNLOAD_DESCRIPTION,
  limitDescription: mcpLimitDescription(
    JIRA_DOWNLOAD_DEFAULT_BYTES,
    JIRA_ATTACHMENT_MAX_BYTES,
  ),
  maxBytes: JIRA_ATTACHMENT_MAX_BYTES,
  defaultBytes: JIRA_DOWNLOAD_DEFAULT_BYTES,
  project: projectDownload,
  uri: downloadUri,
};

/** An HTTP status's fixed text: the credential, not found, else failed. */
function statusText(status: number, credential: AtlassianCredential): string {
  if (status === 401 || status === 403)
    return credentialRejectedText(credential);
  if (status === 404) return JIRA_DOWNLOAD_TEXT.notFound;
  return JIRA_DOWNLOAD_TEXT.downloadFailed;
}

/** A core refusal's fixed text, by its reason. */
function refusalText(
  err: JiraAttachmentReadError,
  limit: number,
  cap: number,
): string {
  switch (err.reason) {
    case "metadata_too_large":
      return JIRA_DOWNLOAD_TEXT.tooLarge(limit, cap);
    case "metadata_too_large_response":
      return JIRA_DOWNLOAD_TEXT.metadataTooLarge;
    case "invalid_id":
      return JIRA_DOWNLOAD_TEXT.invalidAttachmentId;
    default:
      return JIRA_DOWNLOAD_TEXT.downloadFailed;
  }
}

/** The fixed text for a failure after the credential read. */
function downloadFailure(
  err: unknown,
  credential: AtlassianCredential,
  limit: number,
  cap: number,
  signal: AbortSignal,
): never {
  // An abort is the host's to classify, by its signal.
  if (signal.aborted) throw err;
  if (err instanceof JiraAttachmentReadError)
    throw new ToolError(refusalText(err, limit, cap));
  if (err instanceof AtlassianDownloadError)
    throw new ToolError(
      err.reason === "http"
        ? statusText(err.status ?? 0, credential)
        : JIRA_DOWNLOAD_TEXT.tooLarge(limit, cap),
    );
  if (err instanceof AtlassianHttpError)
    throw new ToolError(statusText(err.status, credential));
  throw new ToolError(JIRA_DOWNLOAD_TEXT.downloadFailed);
}

export const jiraDownloadAttachment: ToolDescriptor = {
  name: "jira_download_attachment",
  description: JIRA_DOWNLOAD_DESCRIPTION,
  inputSchema: JIRA_DOWNLOAD_SCHEMA,
  effect: "read",
  actionKey: "jira:read",
  integration: "atlassian",
  deadlineMs: FILE_DEADLINE_MS,
  file: {
    limitParam: "maxBytes",
    defaultBytes: JIRA_DOWNLOAD_DEFAULT_BYTES,
    maxBytes: JIRA_ATTACHMENT_MAX_BYTES,
    mcp: MCP_DOWNLOAD,
  },
  async execute(params, ctx) {
    let attachmentId: string;
    try {
      attachmentId = normalizeJiraAttachmentId(
        (params as Partial<JiraDownloadParams>).attachmentId,
      );
    } catch {
      throw new ToolError(JIRA_DOWNLOAD_TEXT.invalidAttachmentId);
    }
    const limit = ctx.maxFileBytes;
    const cap = ctx.maxFileCap;
    if (limit === undefined || cap === undefined)
      throw new Error("no file limit");
    // Nothing goes upstream before the credential is here.
    const credential = await ctx.credential();
    const { metadata, bytes, contentType } = await downloadJiraAttachment(
      jiraConfigOf(credential),
      attachmentId,
      limit,
      ctx.signal,
    ).catch((err: unknown) =>
      downloadFailure(err, credential, limit, cap, ctx.signal),
    );
    return new FileResult(
      { status: "saved_attachment", attachment: metadata },
      {
        name: metadata.filename || metadata.id,
        mimeType: metadata.mimeType ?? contentType ?? "",
        bytes,
      },
    );
  },
};
