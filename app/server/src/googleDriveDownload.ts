/**
 * The Drive download's shared core (Task-1576 D-CORE, D-DEF, D-FIELDS): what
 * the local `google_drive_download`, the edge's and the client's gateway
 * definition share without reaching a tool module.
 *
 * - The single file's plan: the export format choice, the file name and its
 *   extension, the request path. The local tool's behavior and texts.
 * - The shortcut, resolved once.
 * - The gateway definition: one file, no folders, ZIP or `maxFiles`, at most
 *   100 MiB (D-DEF, D-CAP).
 * - `driveFile`, the edge's closed projection of the metadata, and its
 *   checker, which the edge and the client both apply (D-FIELDS): the client
 *   normalizes it with the user's zone into the local tool's `file`.
 *
 * Imports only the Drive read core: no settings, session or tool state.
 */
import type { GoogleReadContext } from "./googleApi.ts";
import { type DriveFile, getDriveFileMetadata } from "./googleDriveRead.ts";

const GOOGLE_SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

const MIB = 1024 * 1024;

const EXPORT_MIME_PREFERENCES: Record<string, string[]> = {
  "application/vnd.google-apps.document": [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/pdf",
    "text/plain",
  ],
  "application/vnd.google-apps.spreadsheet": [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/pdf",
    "text/csv",
  ],
  "application/vnd.google-apps.presentation": [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/pdf",
  ],
  "application/vnd.google-apps.drawing": [
    "application/pdf",
    "image/png",
    "image/svg+xml",
  ],
  "application/vnd.google-apps.script": [
    "application/vnd.google-apps.script+json",
  ],
  "application/vnd.google-apps.jam": ["application/pdf"],
  "application/vnd.google-apps.vid": ["video/mp4"],
};

const EXPORT_EXTENSION: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    ".pptx",
  "application/vnd.google-apps.script+json": ".json",
  "application/pdf": ".pdf",
  "application/rtf": ".rtf",
  "application/epub+zip": ".epub",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "text/html": ".html",
  "text/markdown": ".md",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
};

/** One file's download: its saved name and type, and the Drive request. */
export type DriveDownloadPlan = {
  name: string;
  mimeType: string;
  /** Relative to the Drive API base. */
  apiPath: string;
  declaredSize: number | null;
  /** The export format, or null for a file's own bytes. */
  exportMimeType: string | null;
};

/** Drive offers no export, or not the requested one; `message` is the local text. */
export class DriveExportRefusal extends Error {
  readonly code: "not-offered" | "none";

  constructor(code: "not-offered" | "none", message: string) {
    super(message);
    this.code = code;
  }
}

/** A shortcut without a target; `message` is the local text. */
export class DriveShortcutRefusal extends Error {}

/** A file name safe to save: no separators or control characters, at most 240 characters. */
export function cleanDownloadName(name: string): string {
  const cleaned = [...name]
    .map((char) => {
      const code = char.charCodeAt(0);
      return char === "/" || char === "\\" || code < 32 || code === 127
        ? "_"
        : char;
    })
    .join("")
    .trim()
    .replace(/^\.+$/, "");
  if (!cleaned) return "download";
  const characters = [...cleaned];
  if (characters.length <= 240) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 ? cleaned.slice(dot) : "";
  const extensionCharacters = [...extension];
  if (extensionCharacters.length > 20) return characters.slice(0, 240).join("");
  return `${characters.slice(0, 240 - extensionCharacters.length).join("")}${extension}`;
}

export function withExportExtension(name: string, mimeType: string): string {
  const extension = EXPORT_EXTENSION[mimeType] ?? ".bin";
  return name.toLocaleLowerCase().endsWith(extension.toLocaleLowerCase())
    ? name
    : `${name}${extension}`;
}

/**
 * A planned export name may be up to the source-name limit plus its extension:
 * driveDownloadPlan cleans the source first, then appends the extension. Keep
 * the client check aligned with that ordering without accepting an unsafe or
 * overlong source name.
 */
export function isDriveDownloadPlanName(
  name: string,
  exportMimeType: string | null,
): boolean {
  if (cleanDownloadName(name) === name) return true;
  if (exportMimeType === null) return false;

  const extension = EXPORT_EXTENSION[exportMimeType] ?? ".bin";
  if (!name.toLocaleLowerCase().endsWith(extension.toLocaleLowerCase()))
    return false;
  const sourceName = name.slice(0, -extension.length);
  return (
    cleanDownloadName(sourceName) === sourceName &&
    withExportExtension(sourceName, exportMimeType) === name
  );
}

function chooseExportMimeType(
  file: DriveFile,
  requestedMimeType?: string,
): string {
  const available = Object.keys(file.exportLinks ?? {});
  const requested = requestedMimeType?.trim();
  if (requested) {
    if (!available.includes(requested))
      throw new DriveExportRefusal(
        "not-offered",
        `Google Drive cannot export ${file.name ?? file.id} as ${requested}. Available export MIME types: ${available.join(", ") || "none"}.`,
      );
    return requested;
  }
  const preferences = EXPORT_MIME_PREFERENCES[file.mimeType ?? ""] ?? [];
  const selected = preferences.find((mimeType) => available.includes(mimeType));
  if (selected) return selected;
  if (available[0]) return available[0];
  throw new DriveExportRefusal(
    "none",
    `Google Drive does not offer an export format for ${file.name ?? file.id}.`,
  );
}

/** How one (resolved, non-folder) file downloads. */
export function driveDownloadPlan(
  file: DriveFile,
  requestedMimeType?: string,
): DriveDownloadPlan {
  const fileId = file.id;
  if (!fileId) throw new Error("Google Drive returned a file without an id.");
  const encodedId = encodeURIComponent(fileId);
  if (file.mimeType?.startsWith("application/vnd.google-apps.")) {
    const exportMimeType = chooseExportMimeType(file, requestedMimeType);
    return {
      name: withExportExtension(
        cleanDownloadName(file.name ?? fileId),
        exportMimeType,
      ),
      mimeType: exportMimeType,
      apiPath: `files/${encodedId}/export?mimeType=${encodeURIComponent(exportMimeType)}`,
      declaredSize: null,
      exportMimeType,
    };
  }
  const declaredSize = Number(file.size);
  return {
    name: cleanDownloadName(file.name ?? fileId),
    mimeType: file.mimeType || "application/octet-stream",
    apiPath: `files/${encodedId}?alt=media&supportsAllDrives=true`,
    declaredSize: Number.isFinite(declaredSize) ? declaredSize : null,
    exportMimeType: null,
  };
}

/**
 * A shortcut's target, read once and named as the shortcut; any other file
 * as it is. A shortcut to a shortcut is not followed again.
 */
export async function resolveDriveShortcut(
  ctx: GoogleReadContext,
  file: DriveFile,
): Promise<DriveFile> {
  if (file.mimeType !== GOOGLE_SHORTCUT_MIME) return file;
  const targetId = file.shortcutDetails?.targetId;
  if (!targetId)
    throw new DriveShortcutRefusal(
      `Drive shortcut ${file.name ?? file.id} has no target id.`,
    );
  const target = await getDriveFileMetadata(ctx, targetId);
  const name = file.name ?? target.name;
  return { ...target, ...(name ? { name } : {}) };
}

/** The single-file and folder results' guidance, the local tool's text. */
export const DRIVE_DOWNLOAD_PRESENTATION_GUIDANCE =
  "Give the user markdownDownloadLink. It points to the authenticated session artifact and downloads with the original file name.";

// --- the gateway definition (D-DEF, D-CAP) -----------------------------------

export const GOOGLE_DRIVE_DOWNLOAD_LABEL = "Google Drive: Download";
/** A client call's limit when it names none, and the most it may name. */
export const GATEWAY_DRIVE_DOWNLOAD_DEFAULT_BYTES = 50 * MIB;
export const GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES = 100 * MIB;

export const GATEWAY_DRIVE_DOWNLOAD_DESCRIPTION =
  "Download one Drive file through the credential gateway as a session artifact and return a user-facing download link. Binary and text files retain their bytes; Google Workspace files are exported to an editable format by default or to exportMimeType when supplied. Folders are not downloaded: list their files with google_drive_search_files and folderId, then download each one. A file over 100 MiB is refused; give the user its webViewLink instead. localPath is the saved file on this host. Always give the user the returned markdownDownloadLink rather than claiming the file was downloaded without linking it.";

/** The longest `exportMimeType`, and its form. */
export const EXPORT_MIME_TYPE_MAX_CHARS = 255;
const EXPORT_MIME_TYPE_PATTERN = "^[\\w.+-]+/[\\w.+-]+$";
/** The longest `fileId`, an id or a Drive URL. */
const FILE_ID_MAX_CHARS = 2_048;

export const GATEWAY_DRIVE_DOWNLOAD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["fileId"],
  properties: {
    fileId: {
      type: "string",
      maxLength: FILE_ID_MAX_CHARS,
      description: "Google Drive file id, or its URL. Folders are refused.",
    },
    exportMimeType: {
      type: "string",
      maxLength: EXPORT_MIME_TYPE_MAX_CHARS,
      pattern: EXPORT_MIME_TYPE_PATTERN,
      description:
        "Optional export MIME type for a Google Workspace file, e.g. application/pdf.",
    },
    maxDownloadBytes: {
      type: "number",
      description:
        "Largest file downloaded, in bytes. Defaults to 50 MiB, at most 100 MiB through the gateway.",
    },
  },
} as const;

// --- driveFile, the edge's closed projection (D-FIELDS) ----------------------

/** The bounds the projection's checker enforces (D-FIELDS). */
const ID_MAX = 256;
const NAME_MAX = 1_024;
const MIME_MAX = 255;
const DESCRIPTION_MAX = 30_000;
const LINK_MAX = 2_048;
const TIME_MAX = 64;
const PERSON_MAX = 320;
const LIST_MAX = 100;
const SIZE_RE = /^\d{1,20}$/;

/** The metadata keys the projection keeps: the read's fields without `shortcutDetails`. */
const DRIVE_FILE_KEYS = [
  "id",
  "name",
  "mimeType",
  "description",
  "webViewLink",
  "webContentLink",
  "iconLink",
  "createdTime",
  "modifiedTime",
  "size",
  "parents",
  "owners",
  "lastModifyingUser",
  "exportLinks",
] as const;

const USER_KEYS = ["displayName", "emailAddress"] as const;

type DriveUser = NonNullable<DriveFile["lastModifyingUser"]>;

/** `driveFile`: a `DriveFile` without `shortcutDetails`, every value bounded. */
export type DriveFileProjection = Omit<DriveFile, "shortcutDetails"> & {
  id: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

const link = (value: unknown): value is string =>
  text(value, LINK_MAX) && value.startsWith("https://");

/** Only `keys`, each absent or passing its check. */
function closed(
  value: Record<string, unknown>,
  keys: readonly string[],
  check: (key: string, field: unknown) => boolean,
): boolean {
  return Object.keys(value).every(
    (key) => keys.includes(key) && check(key, value[key]),
  );
}

function checkUser(value: unknown): value is DriveUser {
  return (
    isRecord(value) &&
    closed(value, USER_KEYS, (_key, field) => text(field, PERSON_MAX))
  );
}

function checkField(key: string, value: unknown): boolean {
  switch (key) {
    case "id":
      return text(value, ID_MAX) && value.length > 0;
    case "name":
      return text(value, NAME_MAX);
    case "mimeType":
      return text(value, MIME_MAX);
    case "description":
      return text(value, DESCRIPTION_MAX);
    case "webViewLink":
    case "webContentLink":
    case "iconLink":
      return link(value);
    case "createdTime":
    case "modifiedTime":
      return text(value, TIME_MAX);
    case "size":
      return typeof value === "string" && SIZE_RE.test(value);
    case "parents":
      return (
        Array.isArray(value) &&
        value.length <= LIST_MAX &&
        value.every((parent) => text(parent, ID_MAX))
      );
    case "owners":
      return (
        Array.isArray(value) &&
        value.length <= LIST_MAX &&
        value.every(checkUser)
      );
    case "lastModifyingUser":
      return checkUser(value);
    case "exportLinks":
      return (
        isRecord(value) &&
        Object.keys(value).length <= LIST_MAX &&
        Object.entries(value).every(
          ([mimeType, href]) => mimeType.length <= MIME_MAX && link(href),
        )
      );
    default:
      return false;
  }
}

/**
 * `value` as a `driveFile` exactly: only its keys, `id` present, every value
 * within its bound; else undefined. The edge checks what it sends with it,
 * and the client what it receives.
 */
export function checkDriveFileProjection(
  value: unknown,
): DriveFileProjection | undefined {
  if (!isRecord(value) || !Object.hasOwn(value, "id")) return undefined;
  return closed(value, DRIVE_FILE_KEYS, checkField)
    ? (value as DriveFileProjection)
    : undefined;
}

function pickUser(user: unknown): unknown {
  if (!isRecord(user)) return user;
  const picked: Record<string, unknown> = {};
  for (const key of USER_KEYS)
    if (user[key] !== undefined) picked[key] = user[key];
  return picked;
}

/**
 * The metadata's `driveFile`: its fields in `DRIVE_FILE_KEYS`, a person's
 * name and address only, checked; undefined when a value is out of bounds.
 */
export function projectDriveFile(
  file: DriveFile,
): DriveFileProjection | undefined {
  const source = file as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of DRIVE_FILE_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    picked[key] =
      key === "owners" && Array.isArray(value)
        ? value.map(pickUser)
        : key === "lastModifyingUser"
          ? pickUser(value)
          : value;
  }
  return checkDriveFileProjection(picked);
}
