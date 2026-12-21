/**
 * Jira issue attachments (Task-1704): the `jira_lookup kind=attachments`
 * listing and the download core Pandeck's local `jira_download_attachment`
 * and the edge's share, with the tool's definition both show.
 * Boundary-clean: it imports only the Atlassian transport, the Jira client
 * and the shared read helpers, so the edge's tools may use it
 * (`workerBoundary.test.ts`).
 *
 * Every request path is built from the issue key or the numeric attachment
 * id, never from a URL Jira returned. Every JSON read is bounded and carries
 * the call's signal. Bytes never travel through the gateway's `jira.api`
 * (the gateway config variant): both entry points refuse it. Each refusal
 * carries a reason the edge maps to its fixed text without reading the
 * message.
 */
import {
  AtlassianReadLimitError,
  atlassianDownload,
} from "./atlassian/atlassianFetch.ts";
import {
  atlassianConfigOf,
  jiraGet,
  jiraIssueUrl,
  normalizeIssueInput,
  type JiraConfig,
} from "./jiraClient.ts";
import {
  JiraReadRefusal,
  clampDesiredResults,
  clampStartAt,
  withSignal,
} from "./jiraRead.ts";

/** Upper bound for one attachment downloaded (Q8; Task-1705 lifts it). */
export const JIRA_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024;
/** A download's limit when the call names none. */
export const JIRA_DOWNLOAD_DEFAULT_BYTES = 50 * 1024 * 1024;
/**
 * The most of Jira's issue JSON read for its attachment list. Jira offers no
 * attachment paging on the issue read, so a longer list is refused: a
 * retained memory ceiling, the edge `jira.api` body bound.
 */
const LIST_READ_BYTES = 4 * 1024 * 1024;
/** The most of one attachment's metadata JSON read. */
const METADATA_READ_BYTES = 256 * 1024;
/** A listing page's serialized size, below the edge's 60,000-character answer. */
const LIST_PAGE_MAX_CHARS = 50_000;
const LIST_DEFAULT_RESULTS = 50;
const LIST_MAX_RESULTS = 100;
/**
 * Per-entry string caps, so one entry always fits a page and every page
 * advances. The key cap is `normalizeIssueInput`'s.
 */
const FILENAME_MAX_CHARS = 512;
const TEXT_MAX_CHARS = 255;
const CREATED_MAX_CHARS = 64;
const KEY_MAX_CHARS = 120;
/** Jira's numeric attachment id. */
const ATTACHMENT_ID = /^[1-9][0-9]{0,18}$/;

/** Whether `value` is exactly a numeric Jira attachment id. */
export const isJiraAttachmentId = (value: unknown): value is string =>
  typeof value === "string" && ATTACHMENT_ID.test(value);

/**
 * The per-entry string caps an `attachment` answer stays within, which
 * client mode checks the edge's answer against.
 */
export const JIRA_ATTACHMENT_FIELD_MAX_CHARS = {
  filename: FILENAME_MAX_CHARS,
  text: TEXT_MAX_CHARS,
  created: CREATED_MAX_CHARS,
} as const;

/** The local tool's label and search hint, which client mode's tool shares. */
export const JIRA_DOWNLOAD_LABEL = "Jira: Download Attachment";
export const JIRA_DOWNLOAD_SEARCH_HINT =
  "jira attachment download file image pdf spreadsheet issue fetch";
export const JIRA_DOWNLOAD_DESCRIPTION =
  "Download one Jira issue attachment into this session's attachment store. The bytes never enter your context: the result names a session attachment id and its path on this host. Inspect it with read_attachment, convert_pdf or convert_xlsx, read the path in parts, or copy it into the KB with kb_write (sourceAttachmentId).";

export const JIRA_DOWNLOAD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["attachmentId"],
  properties: {
    attachmentId: {
      type: "string",
      description:
        "Attachment id from jira_lookup kind=attachments, e.g. 10042.",
    },
    maxBytes: {
      type: "number",
      description: `Largest file downloaded. Defaults to ${JIRA_DOWNLOAD_DEFAULT_BYTES} bytes, at most ${JIRA_ATTACHMENT_MAX_BYTES}.`,
    },
  },
} as const;

export type JiraDownloadParams = { attachmentId: string; maxBytes?: number };

/** One attachment as both the listing and a download answer it. */
interface JiraAttachmentEntry {
  id: string;
  filename: string;
  mimeType: string | null;
  size: number | null;
  created: string | null;
  author: string | null;
}

/** Why an attachment read refused. */
type JiraAttachmentReason =
  | "invalid_id"
  | "gateway_config"
  | "list_too_large"
  | "metadata_too_large_response"
  | "metadata_too_large";

/**
 * A refusal of an attachment read. The message is the local tool's and may
 * name the caller's issue or the attachment; the edge answers by `reason`.
 */
export class JiraAttachmentReadError extends Error {
  constructor(
    message: string,
    readonly reason: JiraAttachmentReason,
  ) {
    super(message);
  }
}

type RawAttachment = {
  id?: unknown;
  filename?: unknown;
  mimeType?: unknown;
  size?: unknown;
  created?: unknown;
  author?: { displayName?: unknown } | null;
};

type IssueAttachmentsResponse = {
  key?: unknown;
  fields?: { attachment?: unknown } | null;
};

function refuseGatewayConfig(
  config: JiraConfig,
): asserts config is Exclude<JiraConfig, { gateway: true }> {
  if ("gateway" in config)
    throw new JiraAttachmentReadError(
      "Jira attachments are not available through the gateway's Jira API; nothing was requested.",
      "gateway_config",
    );
}

/** A string cut to `max` characters, marked with an ellipsis when cut. */
function capped(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function cappedOrNull(value: unknown, max: number): string | null {
  return typeof value === "string" ? capped(value, max) : null;
}

/** One entry's six fields, or null when it has no addressable id. */
function normalizeAttachment(
  raw: RawAttachment,
  id = typeof raw.id === "string" ? raw.id : String(raw.id ?? ""),
): JiraAttachmentEntry | null {
  if (!isJiraAttachmentId(id)) return null;
  return {
    id,
    filename: cappedOrNull(raw.filename, FILENAME_MAX_CHARS) ?? "",
    mimeType: cappedOrNull(raw.mimeType, TEXT_MAX_CHARS),
    size:
      typeof raw.size === "number" && Number.isFinite(raw.size)
        ? raw.size
        : null,
    created: cappedOrNull(raw.created, CREATED_MAX_CHARS),
    author: cappedOrNull(raw.author?.displayName, TEXT_MAX_CHARS),
  };
}

function createdTime(entry: JiraAttachmentEntry): number {
  const time = entry.created ? Date.parse(entry.created) : Number.NaN;
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** Numeric id order, longest first: ids are decimal without leading zeros. */
function compareIdsDescending(a: string, b: string): number {
  return b.length - a.length || (a < b ? 1 : a > b ? -1 : 0);
}

/** Newest first, ties by id descending, so paging is deterministic. */
function newestFirst(a: JiraAttachmentEntry, b: JiraAttachmentEntry): number {
  const at = createdTime(a);
  const bt = createdTime(b);
  return at !== bt ? (bt > at ? 1 : -1) : compareIdsDescending(a.id, b.id);
}

/** A bounded read's overflow as the caller's refusal; anything else as is. */
async function boundedRead<T>(
  read: () => Promise<T>,
  refusal: () => JiraAttachmentReadError,
): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof AtlassianReadLimitError) throw refusal();
    throw err;
  }
}

/** `jira_lookup kind=attachments`: one page of an issue's attachments. */
export async function lookupJiraAttachments(
  config: JiraConfig,
  params: { issue?: string; startAt?: number; maxResults?: number },
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  if (!params.issue?.trim())
    throw new JiraReadRefusal(
      "attachments_issue_missing",
      "kind=attachments requires issue (an issue key or id, e.g. OPS-73).",
    );
  const issue = normalizeIssueInput(params.issue);
  refuseGatewayConfig(config);
  const response = await boundedRead(
    () =>
      jiraGet<IssueAttachmentsResponse>(
        config,
        `/rest/api/3/issue/${encodeURIComponent(issue)}`,
        { fields: "attachment" },
        withSignal(signal, { maxResponseBytes: LIST_READ_BYTES }),
      ),
    () =>
      new JiraAttachmentReadError(
        `The attachment list of ${issue} is larger than the 4 MiB read limit; nothing was listed.`,
        "list_too_large",
      ),
  );
  const key =
    typeof response.key === "string" && response.key
      ? capped(response.key, KEY_MAX_CHARS)
      : issue;
  const raw = response.fields?.attachment;
  const all = (Array.isArray(raw) ? (raw as RawAttachment[]) : [])
    .map((entry) => normalizeAttachment(entry ?? {}))
    .filter((entry): entry is JiraAttachmentEntry => entry !== null)
    .sort(newestFirst);
  const total = all.length;
  const startAt = clampStartAt(params.startAt);
  const maxResults = Math.max(
    1,
    clampDesiredResults(
      params.maxResults,
      LIST_DEFAULT_RESULTS,
      LIST_MAX_RESULTS,
    ),
  );
  const issueRef = { key, issueUrl: jiraIssueUrl(config.jiraHost, key) };
  // The envelope at its longest: every optional key present, the widest
  // `returned` and `nextStartAt`. Each entry then adds its JSON and a comma.
  let size = JSON.stringify({
    kind: "attachments",
    issue: issueRef,
    total,
    startAt,
    returned: LIST_MAX_RESULTS,
    nextStartAt: startAt + LIST_MAX_RESULTS,
    truncated: true,
    attachments: [],
  }).length;
  const attachments: JiraAttachmentEntry[] = [];
  let truncated = false;
  for (const entry of all.slice(startAt, startAt + maxResults)) {
    const added =
      JSON.stringify(entry).length + (attachments.length > 0 ? 1 : 0);
    if (attachments.length > 0 && size + added > LIST_PAGE_MAX_CHARS) {
      truncated = true;
      break;
    }
    size += added;
    attachments.push(entry);
  }
  const next = startAt + attachments.length;
  return {
    kind: "attachments",
    issue: issueRef,
    total,
    startAt,
    returned: attachments.length,
    ...(next < total ? { nextStartAt: next } : {}),
    ...(truncated ? { truncated: true } : {}),
    attachments,
  };
}

/**
 * The trimmed numeric attachment id, or the `invalid_id` refusal. The edge
 * checks it before it reads a credential; the download checks it again.
 */
export function normalizeJiraAttachmentId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!isJiraAttachmentId(id))
    throw new JiraAttachmentReadError(
      "attachmentId must be a Jira attachment id (digits), as jira_lookup kind=attachments lists them.",
      "invalid_id",
    );
  return id;
}

/**
 * Download one attachment by its numeric id, refusing past `maxBytes`. The
 * metadata's declared size is checked before the content request; then
 * `atlassianDownload` checks the declared and streamed sizes and holds no
 * bytes after a failure.
 */
export async function downloadJiraAttachment(
  config: JiraConfig,
  attachmentId: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{
  metadata: JiraAttachmentEntry;
  bytes: Uint8Array;
  contentType: string | null;
}> {
  const id = normalizeJiraAttachmentId(attachmentId);
  refuseGatewayConfig(config);
  const raw = await boundedRead(
    () =>
      jiraGet<RawAttachment>(
        config,
        `/rest/api/3/attachment/${id}`,
        undefined,
        withSignal(signal, { maxResponseBytes: METADATA_READ_BYTES }),
      ),
    () =>
      new JiraAttachmentReadError(
        `The metadata of attachment ${id} is larger than the 256 KiB read limit; nothing was saved.`,
        "metadata_too_large_response",
      ),
  );
  // The requested id addresses the content, whatever the metadata names.
  const metadata = normalizeAttachment(raw ?? {}, id)!;
  if (metadata.size !== null && metadata.size > maxBytes)
    throw new JiraAttachmentReadError(
      `${metadata.filename || id} is ${metadata.size} bytes, above the ${maxBytes}-byte limit; raise maxBytes to fetch it.`,
      "metadata_too_large",
    );
  const { bytes, contentType } = await atlassianDownload(
    atlassianConfigOf(config),
    "Jira",
    `/rest/api/3/attachment/content/${id}`,
    maxBytes,
    signal ? { signal } : {},
  );
  return { metadata, bytes, contentType };
}
