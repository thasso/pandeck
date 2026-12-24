/**
 * `google_drive_download` on the edge (Task-1576 AC7-AC9): one Drive file's
 * bytes, as stored or exported, as a file answer, run as the calling user
 * with the vault's Google access view. Pandeck stages the bytes as a session
 * artifact; the edge keeps nothing.
 *
 * Order: input → credential → the Drive area gate → metadata → the shortcut,
 * resolved once → the folder refusal → the export plan → the declared size
 * against the call's limit → one byte request (`googleGetDriveBytes`) → the
 * file answer. A folder and a file over the limit are refused (U2): the
 * gateway downloads single files within its file cap.
 *
 * The JSON is `{status, driveFile, exportMimeType, sourceBytes}`:
 * `driveFile` is the metadata's closed, bounded projection (D-FIELDS), which
 * Pandeck normalizes into the local tool's `file`. On `/mcp` (`file.mcp`)
 * the metadata is the smaller projection below. Every failure is a fixed
 * text: never Google's status line, body, a header, a file name or the
 * token. An abort is thrown on for the host.
 */
import {
  GoogleAnswerError,
  GoogleFileTooLargeError,
  googleGetDriveBytes,
} from "../googleApi.ts";
import {
  DriveExportRefusal,
  DriveShortcutRefusal,
  GATEWAY_DRIVE_DOWNLOAD_DEFAULT_BYTES,
  GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
  GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES,
  GATEWAY_DRIVE_DOWNLOAD_SCHEMA,
  driveDownloadPlan,
  projectDriveFile,
  resolveDriveShortcut,
} from "../googleDriveDownload.ts";
import {
  GOOGLE_FOLDER_MIME,
  extractDriveId,
  getDriveFileMetadata,
} from "../googleDriveRead.ts";
import { FILE_DEADLINE_MS } from "./confluenceDownload.ts";
import {
  FileResult,
  ToolError,
  type GoogleToolDescriptor,
  type McpFileSpec,
} from "./descriptor.ts";
import {
  edgeGoogleContext,
  googleFailure,
  requireGoogleAreas,
} from "./googleRead.ts";
import {
  MCP_ADDRESS_ADVICE,
  MCP_FILE_MAX_BYTES,
  MCP_IMAGE_INLINE_MAX,
  MCP_IMAGE_MAX_DIM,
  MCP_TEXT_INLINE_MAX,
  mcpLimitDescription,
} from "./mcpFileResult.ts";

export const DRIVE_DOWNLOAD_TEXT = {
  fileIdMissing: "fileId is required.",
  folder:
    "That id is a Drive folder; the gateway downloads single files only. List its files with google_drive_search_files and folderId, then download each one.",
  noShortcutTarget: "This Drive shortcut has no target.",
  exportNotOffered:
    "Google Drive cannot export this file as that type; omit exportMimeType for its default format.",
  noExport: "Google Drive offers no export format for this file.",
  /** `cap` is the spec in effect's (`ctx.maxFileCap`). */
  tooLarge: (limit: number, cap: number) =>
    limit < cap
      ? `The file is larger than the ${limit}-byte limit; nothing was saved. Raise maxDownloadBytes (at most ${cap}) to fetch it.`
      : `The file is larger than ${cap} bytes, the most the gateway downloads; nothing was saved. Open its webViewLink to get it from Drive.`,
} as const;

/** The download's `/mcp` description (AC9). */
const MCP_DOWNLOAD_DESCRIPTION = `Download one Google Drive file and return its bytes in this result, after a JSON part with the file's id, name, type, size and modified time and the saved file's name, type, size and SHA-256. Binary and text files keep their bytes; Google Workspace files are exported to an editable format by default or to exportMimeType when supplied. A UTF-8 text file up to ${MCP_TEXT_INLINE_MAX} bytes comes back as text, and a PNG, JPEG, GIF or WebP image up to ${MCP_IMAGE_INLINE_MAX} bytes and ${MCP_IMAGE_MAX_DIM} pixels a side as an image; larger images and other files up to ${MCP_FILE_MAX_BYTES} bytes arrive as saved files. ${MCP_ADDRESS_ADVICE} A file over the limit is refused and nothing is sent. Folders are refused: list their files with google_drive_search_files and folderId.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const driveFileOf = (json: unknown): Record<string, unknown> =>
  isRecord(json) && isRecord(json.driveFile) ? json.driveFile : {};

/**
 * The `/mcp` metadata (AC9): exactly these fields of the tool's JSON. Never
 * a link, an owner, a parent or a path.
 */
function projectDownload(json: unknown): Record<string, unknown> {
  const source = isRecord(json) ? json : {};
  const file = driveFileOf(json);
  return {
    status: "downloaded_file",
    file: {
      id: file.id ?? null,
      name: file.name ?? null,
      mimeType: file.mimeType ?? null,
      size: typeof file.size === "string" ? Number(file.size) : null,
      modifiedTime: file.modifiedTime ?? null,
    },
    exportMimeType: source.exportMimeType ?? null,
    sourceBytes: source.sourceBytes ?? null,
  };
}

/** The file part's URI: the Drive id only. */
function downloadUri(json: unknown): string {
  const id = driveFileOf(json).id;
  return `pandeck-gateway://google/drive/${encodeURIComponent(typeof id === "string" ? id : "")}`;
}

const MCP_DOWNLOAD: McpFileSpec = {
  description: MCP_DOWNLOAD_DESCRIPTION,
  limitDescription: mcpLimitDescription(
    GATEWAY_DRIVE_DOWNLOAD_DEFAULT_BYTES,
    GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES,
  ),
  defaultBytes: GATEWAY_DRIVE_DOWNLOAD_DEFAULT_BYTES,
  maxBytes: GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES,
  project: projectDownload,
  uri: downloadUri,
};

/** A failure after the credential read as its fixed text; an abort as it is. */
function downloadFailure(
  err: unknown,
  limit: number,
  cap: number,
  signal: AbortSignal,
): never {
  if (signal.aborted) throw err;
  if (err instanceof GoogleFileTooLargeError)
    throw new ToolError(DRIVE_DOWNLOAD_TEXT.tooLarge(limit, cap));
  if (err instanceof DriveExportRefusal)
    throw new ToolError(
      err.code === "not-offered"
        ? DRIVE_DOWNLOAD_TEXT.exportNotOffered
        : DRIVE_DOWNLOAD_TEXT.noExport,
    );
  if (err instanceof DriveShortcutRefusal)
    throw new ToolError(DRIVE_DOWNLOAD_TEXT.noShortcutTarget);
  googleFailure(err, signal);
}

export const googleDriveDownload: GoogleToolDescriptor = {
  name: "google_drive_download",
  description: GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION,
  inputSchema: GATEWAY_DRIVE_DOWNLOAD_SCHEMA,
  effect: "read",
  actionKey: "google:drive_download",
  integration: "google",
  deadlineMs: FILE_DEADLINE_MS,
  maxResultChars: 60_000,
  file: {
    limitParam: "maxDownloadBytes",
    defaultBytes: GATEWAY_DRIVE_DOWNLOAD_DEFAULT_BYTES,
    maxBytes: GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES,
    mcp: MCP_DOWNLOAD,
  },
  async execute(params, ctx) {
    const limit = ctx.maxFileBytes;
    const cap = ctx.maxFileCap;
    if (limit === undefined || cap === undefined)
      throw new Error("no file limit");
    let fileId: string | null;
    try {
      fileId = extractDriveId(params.fileId as string);
    } catch (err) {
      googleFailure(err, ctx.signal);
    }
    if (!fileId) throw new ToolError(DRIVE_DOWNLOAD_TEXT.fileIdMissing);
    const requested = params.exportMimeType as string | undefined;
    // Nothing goes to Google before the credential and the area gate.
    const view = await ctx.credential();
    requireGoogleAreas(view, ["drive"]);
    const read = edgeGoogleContext(view, ctx.signal);
    try {
      const file = await resolveDriveShortcut(
        read,
        await getDriveFileMetadata(read, fileId),
      );
      if (file.mimeType === GOOGLE_FOLDER_MIME)
        throw new ToolError(DRIVE_DOWNLOAD_TEXT.folder);
      const driveFile = projectDriveFile(file);
      if (!driveFile) throw new GoogleAnswerError();
      const plan = driveDownloadPlan(file, requested);
      if (plan.declaredSize !== null && plan.declaredSize > limit)
        throw new GoogleFileTooLargeError();
      const bytes = await googleGetDriveBytes(read, plan.apiPath, limit);
      return new FileResult(
        {
          status: "downloaded_file",
          driveFile,
          exportMimeType: plan.exportMimeType,
          sourceBytes: bytes.byteLength,
        },
        { name: plan.name, mimeType: plan.mimeType, bytes },
      );
    } catch (err) {
      downloadFailure(err, limit, cap, ctx.signal);
    }
  },
};
