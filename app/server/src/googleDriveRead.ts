/**
 * The Google Drive read core (Task-1574): `google_drive_search_files`,
 * `google_drive_get_file` and the Drive text preview without local state.
 * The local download keeps its own code and uses the metadata, listing and
 * normalizing helpers exported here.
 */
import {
  type GoogleReadContext,
  GoogleReadRefusal,
  googleGetJson,
  googleGetText,
} from "./googleApi.ts";
import {
  formatLocalDateTime,
  localDayRange,
  normalizeRfc3339,
} from "./googleReadTime.ts";

type DriveUser = {
  displayName?: string;
  emailAddress?: string;
  photoLink?: string;
};

export type DriveFile = {
  id?: string;
  name?: string;
  mimeType?: string;
  description?: string;
  webViewLink?: string;
  webContentLink?: string;
  iconLink?: string;
  parents?: string[];
  createdTime?: string;
  modifiedTime?: string;
  size?: string;
  owners?: DriveUser[];
  lastModifyingUser?: DriveUser;
  exportLinks?: Record<string, string>;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
};

export type DriveFilesPage = {
  nextPageToken?: string;
  files?: DriveFile[];
};

export type SearchDriveFilesParams = {
  query?: string;
  name?: string;
  fullText?: string;
  folderId?: string;
  foldersOnly?: boolean;
  mimeType?: string;
  mimeTypes?: string[];
  date?: string;
  createdFrom?: string;
  createdTo?: string;
  modifiedFrom?: string;
  modifiedTo?: string;
  meetingArtifactsOnly?: boolean;
  includeTrashed?: boolean;
  maxResults?: number;
  pageToken?: string;
};

export type GetDriveFileParams = {
  fileId: string;
  exportMimeType?: string;
  maxChars?: number;
  render?: boolean;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

export const GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";

export const driveFileFields =
  "id,name,mimeType,description,webViewLink,webContentLink,iconLink,createdTime,modifiedTime,size,parents,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),exportLinks,shortcutDetails";

/** Searches Drive as `google_drive_search_files` does and returns its payload. */
export async function runDriveSearch(
  params: SearchDriveFilesParams,
  ctx: GoogleReadContext,
) {
  const maxResults = clamp(params.maxResults, 20, 1, 100);
  const folderId = extractDriveId(params.folderId);
  const driveQuery = buildDriveQuery(params, ctx.timeZone);
  const listing = folderId !== null && !hasTextCriteria(params);
  const { files, nextPageToken } = await searchFiles({
    ctx,
    query: driveQuery,
    maxResults,
    orderBy: listing ? "name_natural" : "modifiedTime desc",
    pageToken: params.pageToken?.trim() || undefined,
  });
  const normalized = files.map((file) =>
    normalizeFileCompact(file, ctx.timeZone),
  );
  const payload = {
    query: params.query ?? null,
    driveQuery,
    folderId,
    date: params.date ?? null,
    meetingArtifactsOnly: params.meetingArtifactsOnly === true,
    fileCount: normalized.length,
    nextPageToken,
    presentationGuidance:
      "Use webViewLink/markdownLink for user-facing links. To read a document, call google_drive_get_file with its fileId; do not infer contents from the file name alone.",
    files: normalized,
  };
  return payload;
}

export type DriveGetRead = ReturnType<typeof prepareDriveGet>;

/** `google_drive_get_file`'s checks and defaults, before any credential is read. */
export function prepareDriveGet(params: GetDriveFileParams) {
  const fileId = extractDriveId(params.fileId);
  if (!fileId) throw new GoogleReadRefusal("input", "fileId is required.");
  const maxChars = clamp(params.maxChars, 12_000, 1_000, 100_000);
  return { params, fileId, maxChars };
}

/** Reads the file as `google_drive_get_file` does and returns its payload. */
export async function runDriveGet(read: DriveGetRead, ctx: GoogleReadContext) {
  const { params, fileId, maxChars } = read;
  const file = await getDriveFileMetadata(ctx, fileId);
  if (file.mimeType === GOOGLE_FOLDER_MIME)
    throw new GoogleReadRefusal(
      "folder",
      `${file.name ?? fileId} is a Drive folder. List its contents with google_drive_search_files folderId="${fileId}", or fetch the whole folder with google_drive_download.`,
    );
  const exported = await exportReadableFile(
    file,
    ctx,
    maxChars,
    params.exportMimeType,
  );
  const text =
    exported.text.length > maxChars
      ? `${exported.text.slice(0, maxChars)}…`
      : exported.text;
  const payload = {
    file: normalizeFile(file, ctx.timeZone),
    exportMimeType: exported.mimeType,
    truncated: exported.text.length > maxChars,
    textCharCount: text.length,
    renderRequested: params.render === true,
    presentationGuidance:
      params.render === true
        ? "The UI will render this Drive document preview. Do not duplicate the full text in prose; summarize or answer the user's question. Use markdownLink/webViewLink for citation when needed."
        : "The text field is available as context. Summarize or answer from it, and cite markdownLink/webViewLink when useful.",
    text,
  };
  return payload;
}

/** The Drive text preview of `fileId` (already trimmed and non-empty). */
export async function readDriveFileTextPreview(
  ctx: GoogleReadContext,
  fileId: string,
  maxChars = 20_000,
): Promise<{
  file: ReturnType<typeof normalizeFile>;
  exportMimeType: string;
  truncated: boolean;
  textCharCount: number;
  text: string;
}> {
  const limit = clamp(maxChars, 20_000, 1_000, 100_000);
  const file = await getDriveFileMetadata(ctx, fileId);
  const exported = await exportReadableFile(file, ctx, limit);
  const text =
    exported.text.length > limit
      ? `${exported.text.slice(0, limit)}…`
      : exported.text;
  return {
    file: normalizeFile(file, ctx.timeZone),
    exportMimeType: exported.mimeType,
    truncated: exported.text.length > limit,
    textCharCount: text.length,
    text,
  };
}

async function searchFiles({
  ctx,
  query,
  maxResults,
  orderBy,
  pageToken: startPageToken,
}: {
  ctx: GoogleReadContext;
  query: string;
  maxResults: number;
  orderBy: string;
  pageToken?: string | undefined;
}): Promise<{ files: DriveFile[]; nextPageToken: string | null }> {
  const out: DriveFile[] = [];
  let pageToken = startPageToken;
  const pages = ctx.policy.pages();
  do {
    const params = new URLSearchParams({
      q: query,
      pageSize: String(Math.min(100, maxResults - out.length)),
      fields: `nextPageToken,files(${driveFileFields})`,
      orderBy,
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const page = await googleGetJson<DriveFilesPage>(
      ctx,
      "driveFiles",
      `files?${params}`,
    );
    out.push(...(page.files ?? []));
    if (out.length >= maxResults)
      return {
        files: out.slice(0, maxResults),
        nextPageToken: page.nextPageToken ?? null,
      };
    pageToken = pages.next(page.nextPageToken);
  } while (pageToken);
  return { files: out, nextPageToken: null };
}

/** A Drive file's metadata, as every Drive read and the local download use it. */
export async function getDriveFileMetadata(
  ctx: GoogleReadContext,
  fileId: string,
): Promise<DriveFile> {
  return googleGetJson<DriveFile>(
    ctx,
    "driveFile",
    `files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(driveFileFields)}&supportsAllDrives=true`,
  );
}

async function exportReadableFile(
  file: DriveFile,
  ctx: GoogleReadContext,
  maxChars: number,
  requestedMimeType?: string,
): Promise<{ mimeType: string; text: string }> {
  const mimeType = file.mimeType ?? "";
  if (mimeType.startsWith("application/vnd.google-apps.")) {
    const exportTypes = unique(
      [requestedMimeType, "text/markdown", "text/plain"].filter(
        Boolean,
      ) as string[],
    );
    const errors: string[] = [];
    for (const exportMimeType of exportTypes) {
      try {
        return {
          mimeType: exportMimeType,
          text: await googleGetText(
            ctx,
            "drive",
            `files/${encodeURIComponent(file.id ?? "")}/export?mimeType=${encodeURIComponent(exportMimeType)}`,
            maxChars,
          ),
        };
      } catch (err) {
        if (!ctx.policy.exportFallback(err)) throw err;
        errors.push(`${exportMimeType}: ${ctx.policy.describeFailure(err)}`);
      }
    }
    throw new GoogleReadRefusal(
      "export",
      `Could not export Google Workspace file ${file.id}. Tried ${errors.join("; ")}`,
    );
  }

  if (isTextLikeMime(mimeType)) {
    return {
      mimeType,
      text: await googleGetText(
        ctx,
        "drive",
        `files/${encodeURIComponent(file.id ?? "")}?alt=media&supportsAllDrives=true`,
        maxChars,
      ),
    };
  }

  throw new GoogleReadRefusal(
    "not-text",
    `File ${file.name ?? file.id} has MIME type ${mimeType || "unknown"}, which is not readable as text. Use google_drive_download to retrieve the file, or open webViewLink.`,
  );
}

/**
 * `runDriveSearch`'s input refusals without a request: the edge raises them
 * before its credential read (the local tool, after its token, as today).
 */
export function checkDriveSearchParams(params: SearchDriveFilesParams): void {
  extractDriveId(params.folderId);
  buildDriveQuery(params, "UTC");
}

function hasTextCriteria(params: SearchDriveFilesParams): boolean {
  return Boolean(
    params.query?.trim() || params.name?.trim() || params.fullText?.trim(),
  );
}

export function extractDriveId(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  if (!raw.includes("/") && !raw.includes("?")) return raw;
  const match =
    /\/(?:folders|d)\/([\w-]+)/.exec(raw) ?? /[?&]id=([\w-]+)/.exec(raw);
  if (!match?.[1])
    throw new GoogleReadRefusal(
      "input",
      `Could not read a Google Drive id from "${raw}".`,
      "Could not read a Google Drive id from that value.",
    );
  return match[1];
}

function buildDriveQuery(
  params: SearchDriveFilesParams,
  timeZone: string,
): string {
  const clauses: string[] = [];
  if (params.includeTrashed !== true) clauses.push("trashed = false");

  if (params.query?.trim()) {
    const q = escapeDriveString(params.query.trim());
    clauses.push(`(name contains '${q}' or fullText contains '${q}')`);
  }
  if (params.name?.trim())
    clauses.push(`name contains '${escapeDriveString(params.name.trim())}'`);
  if (params.fullText?.trim())
    clauses.push(
      `fullText contains '${escapeDriveString(params.fullText.trim())}'`,
    );

  const folderId = extractDriveId(params.folderId);
  if (folderId) clauses.push(`'${escapeDriveString(folderId)}' in parents`);
  if (params.foldersOnly === true)
    clauses.push(`mimeType = '${GOOGLE_FOLDER_MIME}'`);

  const mimeTypes = unique(
    [params.mimeType, ...(params.mimeTypes ?? [])].filter(Boolean) as string[],
  );
  if (mimeTypes.length === 1)
    clauses.push(`mimeType = '${escapeDriveString(mimeTypes[0]!)}'`);
  if (mimeTypes.length > 1)
    clauses.push(
      `(${mimeTypes.map((mimeType) => `mimeType = '${escapeDriveString(mimeType)}'`).join(" or ")})`,
    );

  if (params.meetingArtifactsOnly === true) {
    clauses.push(
      `(mimeType = '${GOOGLE_DOC_MIME}' or mimeType = 'application/pdf' or mimeType contains 'video/')`,
    );
    clauses.push(
      "(name contains 'notes' or name contains 'transcript' or name contains 'Transcript' or fullText contains 'Meeting notes' or fullText contains 'Transcript')",
    );
  }

  if (params.date && !ISO_DATE_RE.test(params.date))
    throw new GoogleReadRefusal("input", "date must be a YYYY-MM-DD date.");
  const dateRange = params.date ? localDayRange(params.date, timeZone) : null;
  if (dateRange)
    clauses.push(
      `((createdTime >= '${dateRange.from}' and createdTime < '${dateRange.to}') or (modifiedTime >= '${dateRange.from}' and modifiedTime < '${dateRange.to}'))`,
    );
  if (params.createdFrom)
    clauses.push(
      `createdTime >= '${normalizeRfc3339(params.createdFrom, "createdFrom")}'`,
    );
  if (params.createdTo)
    clauses.push(
      `createdTime < '${normalizeRfc3339(params.createdTo, "createdTo")}'`,
    );
  if (params.modifiedFrom)
    clauses.push(
      `modifiedTime >= '${normalizeRfc3339(params.modifiedFrom, "modifiedFrom")}'`,
    );
  if (params.modifiedTo)
    clauses.push(
      `modifiedTime < '${normalizeRfc3339(params.modifiedTo, "modifiedTo")}'`,
    );

  return clauses.length > 0 ? clauses.join(" and ") : "trashed = false";
}

function normalizeFileCompact(file: DriveFile, timeZone: string) {
  return {
    id: file.id ?? null,
    name: file.name ?? "(untitled)",
    mimeType: file.mimeType ?? null,
    webViewLink: file.webViewLink ?? null,
    markdownLink: file.webViewLink
      ? markdownLink(file.name ?? "(untitled)", file.webViewLink)
      : null,
    modifiedTime: file.modifiedTime ?? null,
    localModified: formatLocalDateTime(file.modifiedTime, timeZone),
    size: file.size ? Number(file.size) : null,
  };
}

export function normalizeFile(file: DriveFile, timeZone: string) {
  return {
    id: file.id ?? null,
    name: file.name ?? "(untitled)",
    mimeType: file.mimeType ?? null,
    description: file.description ?? null,
    webViewLink: file.webViewLink ?? null,
    webContentLink: file.webContentLink ?? null,
    markdownLink: file.webViewLink
      ? markdownLink(file.name ?? "(untitled)", file.webViewLink)
      : null,
    iconLink: file.iconLink ?? null,
    createdTime: file.createdTime ?? null,
    modifiedTime: file.modifiedTime ?? null,
    localCreated: formatLocalDateTime(file.createdTime, timeZone),
    localModified: formatLocalDateTime(file.modifiedTime, timeZone),
    size: file.size ? Number(file.size) : null,
    parents: file.parents ?? [],
    owners: (file.owners ?? []).map((owner) => ({
      displayName: owner.displayName ?? null,
      emailAddress: owner.emailAddress ?? null,
    })),
    lastModifyingUser: file.lastModifyingUser
      ? {
          displayName: file.lastModifyingUser.displayName ?? null,
          emailAddress: file.lastModifyingUser.emailAddress ?? null,
        }
      : null,
    exportMimeTypes: Object.keys(file.exportLinks ?? {}),
    shortcutTargetId: file.shortcutDetails?.targetId ?? null,
    shortcutTargetMimeType: file.shortcutDetails?.targetMimeType ?? null,
  };
}

function isTextLikeMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    [
      "application/json",
      "application/xml",
      "application/javascript",
      "application/x-ndjson",
    ].includes(mimeType)
  );
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function markdownLink(label: string, href: string): string {
  return `[${label.replace(/[\\[\]]/g, "\\$&")}](${href})`;
}

export function escapeDriveString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function clamp(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return defaultValue;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
