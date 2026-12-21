/**
 * The gateway's file tools in client mode (Task-1441 P7a, H3): one
 * `AgentTool` per accepted `FILE_TOOLS` entry (`remoteTools.ts`), the LOCAL
 * tool by name, label, description, schema and search hint, whose answer
 * this server checks and stages itself.
 *
 * A call runs in this order, and every refusal before staging stages nothing:
 * 1. the dispatch gate: connection, the product's toggle, and the current
 *    listing's acceptance with its `file` limits;
 * 2. E, the call's byte limit: the listing's `maxBytes` and the tool's own
 *    limit argument, clamped as the local tool clamps it;
 * 3. `callFile`, which decodes the answer against E (`decodeFileAnswer`);
 * 4. the abort fence;
 * 5. the gate again, with the same `file` limits;
 * 6. a file: the adapter's `validateFileText`, then `stageSessionAttachment`
 *    once and `buildFileResult`, or the adapter's own `stage` (the Drive
 *    download's session artifact, Task-1576 D-STAGE); a plain answer:
 *    `validatePlainText`.
 *
 * The adapters are code, never data from the listing. The texts are this
 * server's own (`remoteReadRules.ts`); only the edge's `tool_error` and
 * `invalid_params` texts reach the agent. The tool's `sideEffects` is the
 * catalog's classification of its name (`classifiedByCatalog`).
 *
 * Imports no catalog, tool group or local tool module
 * (`architecture.test.ts`).
 */
import {
  CONFLUENCE_DOWNLOAD_DESCRIPTION,
  CONFLUENCE_DOWNLOAD_LABEL,
  CONFLUENCE_DOWNLOAD_SCHEMA,
  CONFLUENCE_DOWNLOAD_SEARCH_HINT,
  CONFLUENCE_DOWNLOAD_URL_MAX_CHARS,
} from "../../confluenceDownload.ts";
import { clamp } from "../../confluenceRead.ts";
import {
  GITHUB_DOWNLOAD_DESCRIPTION,
  GITHUB_DOWNLOAD_LABEL,
  GITHUB_DOWNLOAD_PATH_MAX_CHARS,
  GITHUB_DOWNLOAD_REF_MAX_CHARS,
  GITHUB_DOWNLOAD_SCHEMA,
  GITHUB_DOWNLOAD_SEARCH_HINT,
  githubDownloadResult,
  type GithubDownloadJson,
} from "../../githubDownload.ts";
import { writeFile } from "node:fs/promises";
import {
  GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
  GATEWAY_DRIVE_DOWNLOAD_SCHEMA,
  DRIVE_DOWNLOAD_PRESENTATION_GUIDANCE,
  EXPORT_MIME_TYPE_MAX_CHARS,
  GOOGLE_DRIVE_DOWNLOAD_LABEL,
  checkDriveFileProjection,
  driveDownloadName,
  type DriveFileProjection,
} from "../../googleDriveDownload.ts";
import { markdownLink, normalizeFile } from "../../googleDriveRead.ts";
import {
  JIRA_ATTACHMENT_FIELD_MAX_CHARS,
  JIRA_DOWNLOAD_DESCRIPTION,
  JIRA_DOWNLOAD_LABEL,
  JIRA_DOWNLOAD_SCHEMA,
  JIRA_DOWNLOAD_SEARCH_HINT,
  isJiraAttachmentId,
} from "../../jiraAttachments.ts";
import { stageSessionArtifactFile } from "../../mcp/toolGroups/packRuntime.ts";
import {
  jsonResult,
  type AgentTool,
  type ToolCallContext,
  type ToolResult,
} from "../../mcp/tool.ts";
import {
  RemoteToolRefusal,
  remoteFileLimits,
  remoteFileRow,
  remoteProductEnabled,
  remoteToolPort,
  remoteToolsConnected,
  type RemoteFileAnswer,
  type RemoteFileDescriptor,
  type RemoteFileLimits,
  type RemoteFileName,
} from "../../remoteTools.ts";
import {
  stageSessionAttachment,
  type SessionAttachmentRecord,
  type SessionAttachmentSource,
} from "../../sessionAttachments.ts";
import {
  SLACK_FILE_READ_DESCRIPTION,
  SLACK_FILE_READ_LABEL,
  slackFileReadParamsSchema,
} from "../../slackFileRead.ts";
import { isSafePublicLink } from "../../slackRead.ts";
import {
  DISABLED,
  FILE_BUSY_HERE,
  FILE_CORRUPTED,
  NO_TOOLS,
  UNEXPECTED_FILE_ANSWER,
  UNREACHABLE,
  failureText,
  noLongerOffered,
} from "./remoteReadRules.ts";
import { userTimeZone } from "../../userProfile.ts";

const CANCELLED = "The call was cancelled.";

/** A file answer's file, as the link decoded and verified it. */
interface AnsweredFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

interface FileAdapterBase<Fields> {
  /** The file text's exact fields, or undefined to refuse it. */
  validateFileText(text: string): Fields | undefined;
  /** A plain answer's result JSON, or undefined to refuse it. */
  validatePlainText(text: string): unknown;
}

/** Stages the file as a session attachment, once, then builds the result. */
interface AttachmentFileAdapter<Fields> extends FileAdapterBase<Fields> {
  /** The staged attachment's source in the session store. */
  source: SessionAttachmentSource;
  /** The local tool's result JSON, in its key order. */
  buildFileResult(fields: Fields, staged: SessionAttachmentRecord): unknown;
  stage?: never;
}

/**
 * Stages the file itself, once, in place of the session attachment, and
 * answers the local tool's result JSON in its key order (Task-1576
 * D-STAGE). Throws, staging nothing, to refuse the file.
 */
interface StagingFileAdapter<Fields> extends FileAdapterBase<Fields> {
  stage(
    fields: Fields,
    file: AnsweredFile,
    sessionId: string,
  ): Promise<unknown>;
}

/** How one file tool's answer becomes the local tool's result. */
export type FileAdapter<Fields> =
  AttachmentFileAdapter<Fields> | StagingFileAdapter<Fields>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactly = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

const orNull = <T>(
  value: unknown,
  check: (candidate: unknown) => candidate is T,
): value is T | null => value === null || check(value);

const safeCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

interface ConfluenceFileFields {
  pageId: string | null;
  attachment: {
    id: string;
    title: string;
    mediaType: string | null;
    fileSize: number | null;
    version: number | null;
    downloadUrl: string | null;
  };
}

const ATTACHMENT_KEYS = [
  "id",
  "title",
  "mediaType",
  "fileSize",
  "version",
  "downloadUrl",
] as const;

/**
 * The edge's Confluence file text, exactly (G4 step 6). `fileSize` must be a
 * safe integer here, where the local tool would pass any number (R6b).
 */
function confluenceFileFields(text: string): ConfluenceFileFields | undefined {
  const value = parsed(text);
  if (
    !isRecord(value) ||
    !hasExactly(value, ["status", "pageId", "attachment"])
  )
    return undefined;
  const { status, pageId, attachment } = value;
  if (status !== "saved_attachment") return undefined;
  if (!orNull(pageId, (v): v is string => boundedString(v, 64)))
    return undefined;
  if (!isRecord(attachment) || !hasExactly(attachment, ATTACHMENT_KEYS))
    return undefined;
  const { id, title, mediaType, fileSize, version, downloadUrl } = attachment;
  if (
    !boundedString(id, 64) ||
    !boundedString(title, 1024) ||
    !orNull(mediaType, (v): v is string => boundedString(v, 1024)) ||
    !orNull(fileSize, safeCount) ||
    !orNull(version, safeCount) ||
    !orNull(
      downloadUrl,
      (v): v is string =>
        boundedString(v, CONFLUENCE_DOWNLOAD_URL_MAX_CHARS) &&
        v.startsWith("https://"),
    )
  )
    return undefined;
  return {
    pageId,
    attachment: { id, title, mediaType, fileSize, version, downloadUrl },
  };
}

/** "owner/repo": GitHub's 39-character logins and 100-character names. */
const GITHUB_REPOSITORY_MAX_CHARS = 201;
const GITHUB_SHA_RE = /^[0-9a-f]{40}$/;

const GITHUB_FILE_KEYS = [
  "status",
  "repository",
  "path",
  "ref",
  "sha",
  "size",
  "lfsPointer",
] as const;

/** The edge's GitHub file text, exactly (Task-1566 plan-v03 §6). */
function githubFileFields(text: string): GithubDownloadJson | undefined {
  const value = parsed(text);
  if (!isRecord(value) || !hasExactly(value, GITHUB_FILE_KEYS))
    return undefined;
  const { status, repository, path, ref, sha, size, lfsPointer } = value;
  if (
    status !== "saved_file" ||
    !boundedString(repository, GITHUB_REPOSITORY_MAX_CHARS) ||
    !repository ||
    !boundedString(path, GITHUB_DOWNLOAD_PATH_MAX_CHARS) ||
    !path ||
    !orNull(ref, (v): v is string =>
      boundedString(v, GITHUB_DOWNLOAD_REF_MAX_CHARS),
    ) ||
    typeof sha !== "string" ||
    !GITHUB_SHA_RE.test(sha) ||
    !safeCount(size) ||
    typeof lfsPointer !== "boolean"
  )
    return undefined;
  return { status, repository, path, ref, sha, size, lfsPointer };
}

/** The edge's Jira attachment text: the local tool's `attachment`. */
interface JiraFileFields {
  attachment: {
    id: string;
    filename: string;
    mimeType: string | null;
    size: number | null;
    created: string | null;
    author: string | null;
  };
}

const JIRA_ATTACHMENT_KEYS = [
  "id",
  "filename",
  "mimeType",
  "size",
  "created",
  "author",
] as const;

/**
 * The edge's Jira file text, exactly (Task-1704 PR-A): the numeric id, the
 * shared core's string caps, and `size` a safe integer here, where the local
 * tool would pass any finite number.
 */
function jiraFileFields(text: string): JiraFileFields | undefined {
  const value = parsed(text);
  if (!isRecord(value) || !hasExactly(value, ["status", "attachment"]))
    return undefined;
  const { status, attachment } = value;
  if (status !== "saved_attachment") return undefined;
  if (!isRecord(attachment) || !hasExactly(attachment, JIRA_ATTACHMENT_KEYS))
    return undefined;
  const { id, filename, mimeType, size, created, author } = attachment;
  const max = JIRA_ATTACHMENT_FIELD_MAX_CHARS;
  const within =
    (bound: number) =>
    (v: unknown): v is string =>
      boundedString(v, bound);
  if (
    !isJiraAttachmentId(id) ||
    !boundedString(filename, max.filename) ||
    !orNull(mimeType, within(max.text)) ||
    !orNull(size, safeCount) ||
    !orNull(created, within(max.created)) ||
    !orNull(author, within(max.text))
  )
    return undefined;
  return { attachment: { id, filename, mimeType, size, created, author } };
}

/** The edge's Drive download text: `driveFile` is the closed projection. */
interface DriveFileFields {
  driveFile: DriveFileProjection;
  exportMimeType: string | null;
  sourceBytes: number;
}

const DRIVE_FILE_ANSWER_KEYS = [
  "status",
  "driveFile",
  "exportMimeType",
  "sourceBytes",
] as const;
const MIME_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

/** The edge's Drive download text, exactly (Task-1576 AC13, D-FIELDS). */
function driveFileFields(text: string): DriveFileFields | undefined {
  const value = parsed(text);
  if (!isRecord(value) || !hasExactly(value, DRIVE_FILE_ANSWER_KEYS))
    return undefined;
  const { status, exportMimeType, sourceBytes } = value;
  const driveFile = checkDriveFileProjection(value.driveFile);
  if (
    status !== "downloaded_file" ||
    !driveFile ||
    !orNull(
      exportMimeType,
      (v): v is string =>
        boundedString(v, EXPORT_MIME_TYPE_MAX_CHARS) && MIME_TYPE_RE.test(v),
    ) ||
    !safeCount(sourceBytes)
  )
    return undefined;
  return { driveFile, exportMimeType, sourceBytes };
}

/**
 * Stages a Drive file as the local tool does, a session artifact, and
 * answers its single-file result (`googleDriveTools.ts`), `file` normalized
 * in the user's zone. The file must be the one the text describes: its byte
 * count, an exported file's type, and exactly the name the shared plan gives
 * `driveFile` (`driveDownloadName`).
 */
async function stageDriveFile(
  fields: DriveFileFields,
  file: AnsweredFile,
  sessionId: string,
): Promise<unknown> {
  const { name, mimeType, bytes } = file;
  if (
    fields.sourceBytes !== bytes.byteLength ||
    (fields.exportMimeType !== null && fields.exportMimeType !== mimeType) ||
    name !== driveDownloadName(fields.driveFile, fields.exportMimeType)
  )
    throw new Error(UNEXPECTED_FILE_ANSWER);
  const { artifact, path } = await stageSessionArtifactFile(sessionId, {
    name,
    mimeType,
    kind: "download",
    label: `Google Drive download: ${name}`,
    sourceTool: "google_drive_download",
    directory: "google-drive",
    download: true,
    write: (target) => writeFile(target, bytes),
  });
  return {
    status: "saved_artifact",
    file: normalizeFile(fields.driveFile, userTimeZone()),
    folder: false,
    fileCount: 1,
    folderCount: 0,
    sourceBytes: fields.sourceBytes,
    archiveBytes: null,
    artifact,
    localPath: path,
    markdownDownloadLink: markdownLink(`Download ${name}`, artifact.url),
    presentationGuidance: DRIVE_DOWNLOAD_PRESENTATION_GUIDANCE,
  };
}

/** The edge's `slack_file_read` fields both answers share (Task-1614 §6). */
interface SlackFileFields {
  capability: "file_read";
  identity: Record<string, unknown>;
  file: Record<string, unknown>;
  origin: Record<string, unknown>;
}

const SLACK_FILE_ID_RE = /^F[A-Z0-9]+$/i;
const SLACK_IDENTITY_KEYS = [
  "provider",
  "credential",
  "teamId",
  "workspaceHost",
  "source",
] as const;
const SLACK_ORIGIN_KEYS: ReadonlySet<string> = new Set([
  "conversation",
  "messageTs",
  "threadTs",
]);
/** `file`'s string fields; `id`, `size`, `isExternal`, `permalink` apart. */
const SLACK_FILE_STRINGS: ReadonlySet<string> = new Set([
  "name",
  "title",
  "mimetype",
  "filetype",
  "mode",
  "externalType",
  "detectedMimeType",
]);
const SLACK_ANSWER_KEYS = [
  "capability",
  "identity",
  "file",
  "origin",
  "status",
] as const;
/** The statuses whose `file` is exactly `{id}`: `files.info` refused. */
const SLACK_REFUSED_STATUSES: ReadonlySet<unknown> = new Set([
  "inaccessible_or_deleted",
  "files_read_scope_missing",
  "permission_restricted",
]);
/** The metadata-only statuses: nothing beyond the shared keys. */
const SLACK_METADATA_STATUSES: ReadonlySet<unknown> = new Set([
  "deleted",
  "external_metadata_only",
  "download_unavailable",
]);

/** One `file` field's value, by its key; false for an unknown key. */
function slackFileField(key: string, value: unknown): boolean {
  if (key === "id")
    return typeof value === "string" && SLACK_FILE_ID_RE.test(value);
  if (key === "size") return safeCount(value);
  if (key === "isExternal") return typeof value === "boolean";
  if (key === "permalink")
    return typeof value === "string" && isSafePublicLink(value);
  return SLACK_FILE_STRINGS.has(key) && typeof value === "string";
}

/**
 * The shared fields of a parsed Slack answer: the capability, the exact
 * identity, an origin of known string keys, and a `file` of known, typed
 * fields with its id. Undefined to refuse.
 */
function slackSharedFields(
  value: Record<string, unknown>,
): SlackFileFields | undefined {
  const { capability, identity, file, origin } = value;
  if (
    capability !== "file_read" ||
    !isRecord(identity) ||
    !hasExactly(identity, SLACK_IDENTITY_KEYS) ||
    identity.provider !== "slack" ||
    identity.credential !== "personal_user_oauth" ||
    typeof identity.teamId !== "string" ||
    typeof identity.workspaceHost !== "string" ||
    typeof identity.source !== "string" ||
    !isRecord(origin) ||
    !Object.entries(origin).every(
      ([key, item]) => SLACK_ORIGIN_KEYS.has(key) && typeof item === "string",
    ) ||
    !isRecord(file) ||
    !Object.hasOwn(file, "id") ||
    !Object.entries(file).every(([key, item]) => slackFileField(key, item))
  )
    return undefined;
  return { capability, identity, file, origin };
}

/**
 * The edge's plain `slack_file_read` answer, which is the local tool's
 * result: one of the local statuses with exactly its keys. Returned as
 * parsed, so the agent sees the local tool's text.
 */
function slackPlainResult(text: string): unknown {
  const value = parsed(text);
  if (!isRecord(value) || !slackSharedFields(value)) return undefined;
  const { status, file } = value;
  const keys = (...extra: string[]) =>
    hasExactly(value, [...SLACK_ANSWER_KEYS, ...extra]);
  if (SLACK_REFUSED_STATUSES.has(status))
    return keys() && hasExactly(file as Record<string, unknown>, ["id"])
      ? value
      : undefined;
  if (SLACK_METADATA_STATUSES.has(status)) return keys() ? value : undefined;
  const inline =
    typeof value.content === "string" &&
    typeof value.contentTruncated === "boolean" &&
    safeCount(value.downloadedBytes);
  if (status === "content")
    return keys("content", "contentTruncated", "downloadedBytes") && inline
      ? value
      : undefined;
  if (status === "download_limit_reached")
    return (keys("downloadedBytes") && safeCount(value.downloadedBytes)) ||
      (keys("content", "contentTruncated", "downloadedBytes") && inline)
      ? value
      : undefined;
  return undefined;
}

/**
 * The edge's `slack_file_read` file text, exactly: the shared fields and
 * `status: "downloaded_file"`, with the file's detected MIME type.
 */
function slackFileFields(text: string): SlackFileFields | undefined {
  const value = parsed(text);
  if (
    !isRecord(value) ||
    !hasExactly(value, SLACK_ANSWER_KEYS) ||
    value.status !== "downloaded_file"
  )
    return undefined;
  const fields = slackSharedFields(value);
  return fields && Object.hasOwn(fields.file, "detectedMimeType")
    ? fields
    : undefined;
}

/** What the local tool around each adapter shows the agent. */
interface FileToolDefinition {
  label: string;
  description: string;
  searchHint?: string;
  parameters: Record<string, unknown>;
}

/** One row: the local definition and its adapter for the row's fields. */
type FileToolRow<Fields> = FileToolDefinition & {
  adapter: FileAdapter<Fields>;
};

/** Each admitted file tool's checked fields. */
interface FileFieldsByName {
  confluence_download_attachment: ConfluenceFileFields;
  github_download_file: GithubDownloadJson;
  jira_download_attachment: JiraFileFields;
  google_drive_download: DriveFileFields;
  slack_file_read: SlackFileFields;
}

/** The trusted adapters, by the tool names FILE_TOOLS admits; read only here and by tests. */
export const FILE_ADAPTERS = {
  confluence_download_attachment: {
    label: CONFLUENCE_DOWNLOAD_LABEL,
    description: CONFLUENCE_DOWNLOAD_DESCRIPTION,
    searchHint: CONFLUENCE_DOWNLOAD_SEARCH_HINT,
    parameters: CONFLUENCE_DOWNLOAD_SCHEMA,
    adapter: {
      source: "confluence",
      validateFileText: confluenceFileFields,
      buildFileResult: (fields, staged) => ({
        status: "saved_attachment",
        pageId: fields.pageId,
        attachment: fields.attachment,
        sessionAttachment: {
          id: staged.id,
          name: staged.name,
          mimeType: staged.mimeType,
          size: staged.size,
          path: staged.path,
        },
      }),
      // The local tool has no success without a file.
      validatePlainText: () => undefined,
    },
  },
  github_download_file: {
    label: GITHUB_DOWNLOAD_LABEL,
    description: GITHUB_DOWNLOAD_DESCRIPTION,
    searchHint: GITHUB_DOWNLOAD_SEARCH_HINT,
    parameters: GITHUB_DOWNLOAD_SCHEMA,
    adapter: {
      source: "github",
      validateFileText: githubFileFields,
      buildFileResult: githubDownloadResult,
      // The local tool has no success without a file.
      validatePlainText: () => undefined,
    },
  },
  jira_download_attachment: {
    label: JIRA_DOWNLOAD_LABEL,
    description: JIRA_DOWNLOAD_DESCRIPTION,
    searchHint: JIRA_DOWNLOAD_SEARCH_HINT,
    parameters: JIRA_DOWNLOAD_SCHEMA,
    adapter: {
      source: "jira",
      validateFileText: jiraFileFields,
      buildFileResult: (fields, staged) => ({
        status: "saved_attachment",
        attachment: fields.attachment,
        sessionAttachment: {
          id: staged.id,
          name: staged.name,
          mimeType: staged.mimeType,
          size: staged.size,
          path: staged.path,
        },
      }),
      // The local tool has no success without a file.
      validatePlainText: () => undefined,
    },
  },
  // The gateway definition, not the local one (D-DEF): one file, no
  // folders, ZIP or `maxFiles`, at most 100 MiB.
  google_drive_download: {
    label: GOOGLE_DRIVE_DOWNLOAD_LABEL,
    description: GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
    parameters: GATEWAY_DRIVE_DOWNLOAD_SCHEMA,
    adapter: {
      validateFileText: driveFileFields,
      stage: stageDriveFile,
      // The local tool has no success without a file.
      validatePlainText: () => undefined,
    },
  },
  // The local definition: text-like files answer plain, binaries a file.
  slack_file_read: {
    label: SLACK_FILE_READ_LABEL,
    description: SLACK_FILE_READ_DESCRIPTION,
    parameters: slackFileReadParamsSchema,
    adapter: {
      source: "slack",
      validateFileText: slackFileFields,
      buildFileResult: (fields, staged) => ({
        ...fields,
        status: "saved_attachment",
        attachment: {
          id: staged.id,
          name: staged.name,
          mimeType: staged.mimeType,
          size: staged.size,
        },
        downloadedBytes: staged.size,
      }),
      validatePlainText: slackPlainResult,
    },
  },
} satisfies {
  [Name in RemoteFileName]: FileToolRow<FileFieldsByName[Name]>;
};

/**
 * The agent's result for a decoded file answer: the edge's failure as its
 * text, a file staged exactly once into `sessionId`'s store, or a plain
 * answer, each through `adapter`. Throws, staging nothing, on any refusal.
 */
export async function settleFileAnswer<Fields>(
  name: string,
  adapter: FileAdapter<Fields>,
  answer: RemoteFileAnswer,
  sessionId: string,
): Promise<ToolResult> {
  switch (answer.kind) {
    case "failure":
      throw new Error(
        failureText(name, {
          ok: false,
          code: answer.code,
          message: answer.message,
        }),
      );
    case "plain": {
      const result = adapter.validatePlainText(answer.text);
      if (result === undefined) throw new Error(UNEXPECTED_FILE_ANSWER);
      return jsonResult(result);
    }
    case "file": {
      const fields = adapter.validateFileText(answer.text);
      if (fields === undefined) throw new Error(UNEXPECTED_FILE_ANSWER);
      if (adapter.stage)
        return jsonResult(
          await adapter.stage(
            fields,
            {
              name: answer.file.name,
              mimeType: answer.file.mimeType,
              bytes: answer.bytes,
            },
            sessionId,
          ),
        );
      const staged = stageSessionAttachment(sessionId, {
        name: answer.file.name,
        mimeType: answer.file.mimeType,
        bytes: answer.bytes,
        source: adapter.source,
      });
      return jsonResult(adapter.buildFileResult(fields, staged));
    }
  }
}

/**
 * E for one call: the listing's `maxBytes` and the tool's own limit
 * argument, clamped as the local tool clamps it.
 */
export function effectiveFileBytes(
  name: RemoteFileName,
  limits: RemoteFileLimits,
  args: Record<string, unknown>,
): number {
  const { limitParam, hardMaxBytes } = remoteFileRow(name);
  const asked = args[limitParam];
  return Math.min(
    limits.maxBytes,
    clamp(
      typeof asked === "number" ? asked : undefined,
      limits.defaultBytes,
      1,
      hardMaxBytes,
    ),
  );
}

const sameLimits = (
  a: RemoteFileLimits | undefined,
  b: RemoteFileLimits,
): boolean =>
  a !== undefined &&
  a.limitParam === b.limitParam &&
  a.defaultBytes === b.defaultBytes &&
  a.maxBytes === b.maxBytes;

/** The link's refusal as this server's text. */
function refusalText(err: RemoteToolRefusal): string {
  switch (err.code) {
    case "tools_unavailable":
      return NO_TOOLS;
    case "unexpected_file":
      return UNEXPECTED_FILE_ANSWER;
    case "corrupted_file":
      return FILE_CORRUPTED;
    case "file_busy":
      return FILE_BUSY_HERE;
    default:
      return UNREACHABLE;
  }
}

/** The remote file tool; its `sideEffects` comes from the catalog. */
export type RemoteFileAgentTool = AgentTool & { classifiedByCatalog: true };

/** The agent tool for an accepted gateway file tool. */
export function remoteFileTool(
  descriptor: RemoteFileDescriptor,
): RemoteFileAgentTool {
  // The name from the accepted listing, never from an answer.
  const { name, product } = descriptor;
  // A row's adapter checks and builds its own fields (`FileToolRow`).
  const { adapter, ...definition }: FileToolRow<unknown> = FILE_ADAPTERS[name];
  /** The gate, before the call and again on its answer. */
  const gate = (): RemoteFileLimits => {
    if (!remoteToolsConnected()) throw new Error(UNREACHABLE);
    if (!remoteProductEnabled(product)) throw new Error(DISABLED[product]);
    const limits = remoteFileLimits(name);
    if (!limits) throw new Error(noLongerOffered(name));
    return limits;
  };
  return {
    name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters,
    ...(definition.searchHint ? { searchHint: definition.searchHint } : {}),
    classifiedByCatalog: true,
    async execute(params, ctx: ToolCallContext): Promise<ToolResult> {
      const port = remoteToolPort();
      if (!port) throw new Error(UNREACHABLE);
      const limits = gate();
      const args = isRecord(params) ? params : {};
      const maxBytes = effectiveFileBytes(name, limits, args);
      const signal = ctx.signal ?? new AbortController().signal;
      try {
        return await port.callFile(
          name,
          args,
          signal,
          { maxBytes },
          (answer) => {
            if (signal.aborted) throw new Error(CANCELLED);
            if (!sameLimits(gate(), limits))
              throw new Error(noLongerOffered(name));
            return settleFileAnswer(
              name,
              adapter,
              answer,
              ctx.session.sessionId,
            );
          },
        );
      } catch (err) {
        if (err instanceof RemoteToolRefusal) throw new Error(refusalText(err));
        throw err;
      }
    },
  };
}
