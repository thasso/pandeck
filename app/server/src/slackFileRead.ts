/**
 * `slack_file_read`'s core (Task-1614): one Slack file by id, as Pandeck's
 * local tool (`tools/slack/slackTools.ts`) and the gateway edge
 * (`gatewayTools/slackFileRead.ts`) both run it. This module imports only
 * `slackRead.ts` and `slackUrls.ts`, never server state: the caller hands in
 * the config, the call's signal and its byte limit.
 *
 * A run answers the local payload in its key order (`json`), or the payload
 * and the downloaded file of a binary (`binary`), which the local tool
 * stages and the edge answers as a file. Every error's `message` is the
 * local tool's text and may hold Slack's code or the raw `Retry-After`
 * header; an edge answers by the error's class and fields with its own
 * fixed text.
 *
 * The token goes only to `files.info` and, as a bearer header, to the
 * allowlisted Slack file hosts: never across an unsafe redirect.
 */
import {
  SlackApiError,
  SlackReadRefusal,
  clamp,
  compactObject,
  identity,
  publicFile,
  requireSlackTs,
  retryAfterSeconds,
  slackApi,
  truncate,
  type SlackFile,
  type SlackReadConfig,
} from "./slackRead.ts";
import { isSlackPrivateDownloadHost } from "./slackUrls.ts";

export const SLACK_FILE_READ_LABEL = "Slack: Read file";

export const SLACK_FILE_READ_DESCRIPTION =
  "Read a Slack file with personal user OAuth: text-like files return bounded inline content; binary files (PDF, images, docs) are downloaded and staged as a session attachment you can copy into the KB. External, deleted, or inaccessible files return safe metadata/status only.";

export const slackFileReadParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fileId"],
  properties: {
    fileId: {
      type: "string",
      description: "Slack file id from a normalized message, e.g. F123.",
    },
    conversation: {
      type: "string",
      description: "Optional originating conversation id/name.",
    },
    messageTs: {
      type: "string",
      description: "Optional originating message timestamp.",
    },
    threadTs: {
      type: "string",
      description: "Optional originating thread root timestamp.",
    },
    maxCharacters: {
      type: "number",
      description:
        "Maximum extracted text characters. Defaults to 20,000; maximum 100,000.",
    },
    maxDownloadBytes: {
      type: "number",
      description:
        "Maximum bytes downloaded. Defaults to 10 MiB; maximum 20 MiB.",
    },
  },
} as const;

export type SlackFileReadParams = {
  fileId: string;
  conversation?: string;
  messageTs?: string;
  threadTs?: string;
  maxCharacters?: number;
  maxDownloadBytes?: number;
};

/** The download limit when the call names none, and its cap. */
export const SLACK_FILE_DEFAULT_BYTES = 10 * 1024 * 1024;
export const SLACK_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** How long one download may take, redirects included. */
export const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 15_000;

/** The local tool's byte limit for a call: its argument, clamped. */
export function slackFileMaxBytes(params: SlackFileReadParams): number {
  return clamp(
    params.maxDownloadBytes ?? SLACK_FILE_DEFAULT_BYTES,
    1,
    SLACK_FILE_MAX_BYTES,
  );
}

/** What one run reads Slack as. */
export type SlackFileReadConfig = Pick<
  SlackReadConfig,
  "token" | "teamId" | "workspaceHost" | "source"
>;

export interface SlackFileReadDeps {
  /** Every Slack request carries it. */
  signal?: AbortSignal | undefined;
  /** The download's byte limit, already clamped by the caller. */
  maxBytes: number;
  /**
   * The download's own deadline, made when the download starts;
   * `AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS)` unless given. A
   * caller that hands its own can tell the timeout from its abort.
   */
  downloadTimeout?: () => AbortSignal;
}

/** A run's answer: the local payload, or a binary's payload and file. */
export type SlackFileReadOutcome =
  | { kind: "json"; payload: Record<string, unknown> }
  | {
      kind: "binary";
      /** `{capability, identity, file, origin}`, `file` with its detected MIME. */
      payload: Record<string, unknown>;
      file: { name: string; mimeType: string; bytes: Uint8Array };
    };

export type SlackDownloadErrorCode =
  | "invalid_url"
  | "unsafe_url"
  | "redirect_limit"
  | "unsafe_redirect"
  | "inaccessible"
  | "http"
  | "rate_limited"
  | "failed";

/**
 * The download failed. `status` is the HTTP status of `inaccessible` and
 * `http`; `retryAfterS` a 429's `Retry-After` when it is 1-3600 whole
 * seconds, while the local message keeps the raw header.
 */
export class SlackDownloadError extends Error {
  constructor(
    readonly code: SlackDownloadErrorCode,
    localMessage: string,
    readonly status?: number,
    readonly retryAfterS?: number,
  ) {
    super(localMessage);
  }
}

/** The `files.info` codes that answer a status rather than fail. */
const STATUS_CODES: ReadonlySet<string> = new Set([
  "file_not_found",
  "not_found",
  "channel_not_found",
  "not_in_channel",
  "no_permission",
  "missing_scope",
]);

/** One file read as `config`; see the module comment. */
export async function runSlackFileRead(
  params: SlackFileReadParams,
  config: SlackFileReadConfig,
  deps: SlackFileReadDeps,
): Promise<SlackFileReadOutcome> {
  const json = (payload: Record<string, unknown>): SlackFileReadOutcome => ({
    kind: "json",
    payload,
  });
  const fileId = params.fileId?.trim();
  if (!/^F[A-Z0-9]+$/i.test(fileId))
    throw new SlackReadRefusal(
      "file_id_invalid",
      "fileId must be a Slack file id such as F123.",
    );
  const origin = compactObject({
    conversation: params.conversation?.trim(),
    messageTs: params.messageTs
      ? requireSlackTs(params.messageTs, "messageTs", "message_ts_invalid")
      : undefined,
    threadTs: params.threadTs
      ? requireSlackTs(params.threadTs, "threadTs")
      : undefined,
  });
  let file: SlackFile;
  try {
    file = ((await slackApi("files.info", { file: fileId }, config, deps))
      .file ?? {}) as SlackFile;
  } catch (error) {
    if (error instanceof SlackApiError && STATUS_CODES.has(error.code)) {
      return json({
        capability: "file_read",
        identity: identity(config),
        file: { id: fileId },
        origin,
        status: fileStatus(error.code),
      });
    }
    throw error;
  }
  const metadata = publicFile(fileId, file);
  if (file.mode === "tombstone")
    return json({
      capability: "file_read",
      identity: identity(config),
      file: metadata,
      origin,
      status: "deleted",
    });
  if (file.is_external || file.mode === "external")
    return json({
      capability: "file_read",
      identity: identity(config),
      file: metadata,
      origin,
      status: "external_metadata_only",
    });
  const mime = normalizeMime(file.mimetype);
  const downloadUrl = file.url_private_download ?? file.url_private;
  if (!downloadUrl)
    return json({
      capability: "file_read",
      identity: identity(config),
      file: metadata,
      origin,
      status: "download_unavailable",
    });
  const maxBytes = deps.maxBytes;
  const maxCharacters = clamp(params.maxCharacters ?? 20_000, 1, 100_000);
  if (typeof file.size === "number" && file.size > maxBytes)
    return json({
      capability: "file_read",
      identity: identity(config),
      file: metadata,
      origin,
      status: "download_limit_reached",
      downloadedBytes: 0,
    });
  const downloaded = await downloadSlackFile(
    downloadUrl,
    config.token,
    maxBytes,
    deps,
  );
  const detectedMime = downloaded.mimeType;
  const fileForResult = { ...metadata, detectedMimeType: detectedMime };
  // Text-like content (by declared or served MIME) is returned inline, bounded.
  if (isTextLikeMime(mime) || isTextLikeMime(detectedMime)) {
    const content = new TextDecoder("utf-8", { fatal: false }).decode(
      downloaded.bytes,
    );
    return json({
      capability: "file_read",
      identity: identity(config),
      file: fileForResult,
      origin,
      status: downloaded.truncated ? "download_limit_reached" : "content",
      content: truncate(content, maxCharacters),
      contentTruncated: downloaded.truncated || content.length > maxCharacters,
      downloadedBytes: downloaded.bytes.byteLength,
    });
  }
  // Binary files (PDF, images, docs, …) never enter the model context: the
  // caller stages them by reference.
  if (downloaded.truncated || downloaded.bytes.byteLength === 0)
    return json({
      capability: "file_read",
      identity: identity(config),
      file: fileForResult,
      origin,
      status: "download_limit_reached",
      downloadedBytes: downloaded.bytes.byteLength,
    });
  return {
    kind: "binary",
    payload: {
      capability: "file_read",
      identity: identity(config),
      file: fileForResult,
      origin,
    },
    file: {
      name: file.name ?? file.title ?? `${fileId}`,
      mimeType: file.mimetype ?? detectedMime,
      bytes: downloaded.bytes,
    },
  };
}

function fileStatus(code: string) {
  return code === "file_not_found" || code === "not_found"
    ? "inaccessible_or_deleted"
    : code === "missing_scope"
      ? "files_read_scope_missing"
      : "permission_restricted";
}
function normalizeMime(value?: string) {
  return (
    value?.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream"
  );
}
function isTextLikeMime(mime: string) {
  return (
    mime.startsWith("text/") ||
    [
      "application/json",
      "application/ld+json",
      "application/xml",
      "application/yaml",
      "application/x-yaml",
      "application/javascript",
      "application/x-ndjson",
      "application/sql",
    ].includes(mime) ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}
async function downloadSlackFile(
  initialUrl: string,
  token: string,
  maxBytes: number,
  deps: SlackFileReadDeps,
): Promise<{ bytes: Uint8Array; mimeType: string; truncated: boolean }> {
  let url: URL;
  try {
    url = new URL(initialUrl);
  } catch {
    throw new SlackDownloadError(
      "invalid_url",
      "Slack returned an invalid private file URL.",
    );
  }
  if (!isAllowedSlackDownloadUrl(url))
    throw new SlackDownloadError(
      "unsafe_url",
      "Slack returned an unsafe private file URL.",
    );
  const timeout =
    deps.downloadTimeout?.() ??
    AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS);
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, timeout])
    : timeout;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        "user-agent": "personal-assistant-slack/1.0",
      },
      redirect: "manual",
      signal,
    });
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      throw new SlackDownloadError(
        "rate_limited",
        `Slack file download rate limited; retry after ${retryAfter ?? "unknown"} seconds.`,
        429,
        retryAfterSeconds(retryAfter),
      );
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || redirects === 3)
        throw new SlackDownloadError(
          "redirect_limit",
          "Slack file download exceeded the redirect limit.",
        );
      url = new URL(location, url);
      if (!isAllowedSlackDownloadUrl(url))
        throw new SlackDownloadError(
          "unsafe_redirect",
          "Slack file download redirected to an unsafe URL.",
        );
      continue;
    }
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404
    )
      throw new SlackDownloadError(
        "inaccessible",
        `Slack file download is inaccessible (HTTP ${response.status}).`,
        response.status,
      );
    if (!response.ok)
      throw new SlackDownloadError(
        "http",
        `Slack file download failed with HTTP ${response.status}.`,
        response.status,
      );
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      return {
        bytes: new Uint8Array(),
        mimeType: normalizeMime(
          response.headers.get("content-type") ?? undefined,
        ),
        truncated: true,
      };
    }
    const reader = response.body?.getReader();
    if (!reader)
      return {
        bytes: new Uint8Array(),
        mimeType: normalizeMime(
          response.headers.get("content-type") ?? undefined,
        ),
        truncated: false,
      };
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = maxBytes - total;
      if (next.value.byteLength > remaining) {
        if (remaining > 0) chunks.push(next.value.subarray(0, remaining));
        total += Math.max(0, remaining);
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(next.value);
      total += next.value.byteLength;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      bytes,
      mimeType: normalizeMime(
        response.headers.get("content-type") ?? undefined,
      ),
      truncated,
    };
  }
  throw new SlackDownloadError("failed", "Slack file download failed.");
}
function isAllowedSlackDownloadUrl(url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    isSlackPrivateDownloadHost(url.hostname)
  );
}
