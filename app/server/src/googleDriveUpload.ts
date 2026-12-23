/**
 * The Google Drive upload's shared leaf (Task-1713): what the local
 * `google_drive_upload` (`tools/google/googleDriveUploadTools.ts`), the Drive
 * write core (`googleDriveWrite.ts`) and, later, the edge's two-phase tool and
 * the client's gateway write share: the tool's name, label, description and
 * schema, the scope, the size limit, the card item and result record, the
 * closed item and record checks, the result-link rule, the card's title,
 * summary and texts, and every refusal's local and fixed edge text.
 *
 * The item type is structural (`GoogleDriveUploadApprovalItem` in the shared
 * protocol has the same keys): the edge may not import the wire model.
 * Imports only the closed rule kit (`workerBoundary.test.ts`).
 */
import {
  closed,
  count,
  literal,
  oneOf,
  opt,
  req,
  result,
  variants,
  bool,
  type Check,
} from "./mutationCheckRules.ts";

export const GOOGLE_DRIVE_UPLOAD_TOOL = "google_drive_upload";
export const GOOGLE_DRIVE_UPLOAD_LABEL = "Google Drive: Upload File";
/** The scope a Drive upload needs; `drive.readonly` only reads. */
export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
/** The largest file one upload sends: 100 MiB, as Jira and Confluence. */
export const DRIVE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** The longest Drive name the card carries, in UTF-16 units. */
export const DRIVE_NAME_MAX = 1_024;

export const GOOGLE_FOLDER_TYPE = "application/vnd.google-apps.folder";
export const GOOGLE_SHORTCUT_TYPE = "application/vnd.google-apps.shortcut";
/** Every Google Workspace-native type starts with this. */
export const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

/** What `convertTo` names, and the Google type each becomes. */
export const DRIVE_CONVERSIONS = {
  document: "application/vnd.google-apps.document",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
  presentation: "application/vnd.google-apps.presentation",
} as const;
export type DriveConvertTo = keyof typeof DRIVE_CONVERSIONS;
export type DriveGoogleType = (typeof DRIVE_CONVERSIONS)[DriveConvertTo];

/** The frozen source, under the key Jira and Confluence uploads use. */
export interface DriveUploadAttachment {
  /** The source's own file name. */
  fileName: string;
  /** The type the upload declares to Drive. */
  mediaType: string;
  size: number;
  /** Where the bytes came from: a host path or a session attachment name. */
  source: string;
  /** The session attachment holding the exact approved bytes. */
  stagedAttachmentId: string;
  sha256: string;
}

/** The folder a create lands in. */
export interface DriveUploadFolder {
  id: string;
  name: string;
  /** The user's My Drive root, which has no link of its own. */
  myDrive: boolean;
  webViewLink?: string;
}

/** The stored file a replace uploads a new version of. */
export interface DriveUploadTarget {
  id: string;
  name: string;
  mimeType: string;
  /** Its head revision when proposed; apply refuses when it moved. */
  headRevisionId: string;
  webViewLink?: string;
}

/** The file Drive reported after the upload. */
export interface DriveUploadResult {
  fileId: string;
  name: string;
  mimeType: string;
  webViewLink?: string;
}

interface DriveUploadCreateItem {
  operation: "create";
  attachment: DriveUploadAttachment;
  /** The new file's name in Drive. */
  name: string;
  folder: DriveUploadFolder;
  /** The Google type the upload is converted into. */
  convertTo?: DriveGoogleType;
  result?: DriveUploadResult;
  error?: string;
}

interface DriveUploadReplaceItem {
  operation: "replace";
  attachment: DriveUploadAttachment;
  target: DriveUploadTarget;
  result?: DriveUploadResult;
  error?: string;
}

/** One card item: what will be uploaded where, and after apply, what was. */
export type DriveUploadItem = DriveUploadCreateItem | DriveUploadReplaceItem;

/** The apply's result record: the file Drive answered with. */
export interface DriveUploadRecord extends DriveUploadResult {
  effects: "possible";
}

const ITEM_DESCRIPTION =
  "One upload. operation create: a new file from the source, in parentId's folder (default: My Drive's root); name defaults to the source's file name, without its extension when converting; convertTo turns it into a Google Doc, Sheet or Slides file when Drive can import the source's type (for example .docx or .md to document, .csv or .xlsx to spreadsheet, .pptx to presentation). operation replace: a new version of the stored file fileId with the source's bytes; it keeps the file's id, name and folder, and takes no name, parentId or convertTo. Google Docs, Sheets and Slides files, folders and shortcuts cannot be replaced.";

export const googleDriveUploadParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      minItems: 1,
      maxItems: 1,
      description: "Exactly one upload.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["operation"],
        description: ITEM_DESCRIPTION,
        properties: {
          operation: {
            type: "string",
            enum: ["create", "replace"],
            description:
              "create: upload a new file. replace: upload a new version of an existing stored file.",
          },
          sourceAttachmentId: {
            type: "string",
            description:
              "Session attachment id (list_attachments, google_drive_download) whose bytes to upload. Exactly one of sourceAttachmentId or sourcePath.",
          },
          sourcePath: {
            type: "string",
            description:
              "Absolute path of a file on this host to upload, instead of sourceAttachmentId.",
          },
          parentId: {
            type: "string",
            description:
              "create: the Drive folder id or folder URL to upload into. Defaults to My Drive's root.",
          },
          name: {
            type: "string",
            description: "create: the new file's name in Drive.",
          },
          convertTo: {
            type: "string",
            enum: ["document", "spreadsheet", "presentation"],
            description:
              "create: convert the upload into a Google Doc (document), Sheet (spreadsheet) or Slides (presentation) file.",
          },
          fileId: {
            type: "string",
            description:
              "replace: the Drive file id or file URL to upload a new version of.",
          },
        },
      },
    },
  },
} as const;

export const GOOGLE_DRIVE_UPLOAD_DESCRIPTION =
  "Prepare one Google Drive upload, only when the user explicitly asks to put a file into Drive or to replace a Drive file's contents: create a new file (optionally in a folder, optionally converted into a Google Doc, Sheet or Slides file) or upload a new version of an existing stored file. The source is a session attachment or an absolute host path of at most 100 MiB; its bytes are frozen when the proposal is prepared, so what uploads is what the card shows. This tool reads the folder or file, shows an approval card and stops; nothing is uploaded until the user approves. It never deletes, moves, renames or shares anything.";

/* ------------------------------ the arguments ------------------------------ */

/**
 * Whether a `google_drive_upload` item, as requested or as prepared, uploads
 * a file: every one does (Task-1713). The write's own predicate for the
 * client's freeze and binding and the edge's declared sources and upload
 * store, never `operation === "uploadAttachment"`.
 */
export function isDriveUploadItem(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const { operation } = item as { operation?: unknown };
  return operation === "create" || operation === "replace";
}

/** One upload's arguments, checked: exactly what the operation admits. */
export type DriveUploadRequest =
  | {
      operation: "create";
      sourceAttachmentId?: string;
      sourcePath?: string;
      parentId?: string;
      name?: string;
      convertTo?: DriveConvertTo;
    }
  | {
      operation: "replace";
      sourceAttachmentId?: string;
      sourcePath?: string;
      fileId: string;
    };

const ONE_ITEM = "google_drive_upload takes exactly one item in items.";
const BAD_OPERATION = 'operation must be "create" or "replace".';
const ONE_SOURCE =
  "google_drive_upload needs exactly one of sourceAttachmentId or sourcePath.";
const REPLACE_KEEPS =
  "replace keeps the file's name and folder; google_drive_upload does not rename, move or convert an existing file.";
const REPLACE_NEEDS_FILE = "replace needs fileId, the Drive file to replace.";
const CREATE_NO_FILE =
  "create makes a new file and takes no fileId; use replace to upload a new version.";
const BAD_CONVERT =
  'convertTo must be "document", "spreadsheet" or "presentation".';
const notText = (key: string) => `${key} must be a string.`;

const CREATE_KEYS = new Set([
  "operation",
  "sourceAttachmentId",
  "sourcePath",
  "parentId",
  "name",
  "convertTo",
]);
const REPLACE_KEYS = new Set([
  "operation",
  "sourceAttachmentId",
  "sourcePath",
  "fileId",
]);

/**
 * The call's one item, or a thrown refusal: one item, a known operation,
 * exactly one source, and only the keys the operation admits. An empty
 * string counts as absent.
 */
export function checkDriveUploadParams(params: unknown): DriveUploadRequest {
  const items = (params as { items?: unknown } | null)?.items;
  if (!Array.isArray(items) || items.length !== 1) throw new Error(ONE_ITEM);
  const item: unknown = items[0];
  if (typeof item !== "object" || item === null || Array.isArray(item))
    throw new Error(ONE_ITEM);
  const fields = item as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields))
    if (value !== undefined && typeof value !== "string")
      throw new Error(notText(key));
  const present = (key: string) =>
    typeof fields[key] === "string" && (fields[key] as string).trim() !== "";
  const text = (key: string) =>
    present(key) ? (fields[key] as string) : undefined;
  if (present("sourceAttachmentId") === present("sourcePath"))
    throw new Error(ONE_SOURCE);
  const sourceAttachmentId = text("sourceAttachmentId");
  const sourcePath = text("sourcePath");
  const source = {
    ...(sourceAttachmentId !== undefined ? { sourceAttachmentId } : {}),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
  };
  const operation = fields.operation;
  if (operation === "replace") {
    for (const key of Object.keys(fields))
      if (!REPLACE_KEYS.has(key) && present(key)) {
        if (CREATE_KEYS.has(key)) throw new Error(REPLACE_KEEPS);
        throw new Error(`replace does not take ${key}.`);
      }
    const fileId = text("fileId");
    if (!fileId) throw new Error(REPLACE_NEEDS_FILE);
    return { operation, ...source, fileId };
  }
  if (operation !== "create") throw new Error(BAD_OPERATION);
  for (const key of Object.keys(fields))
    if (!CREATE_KEYS.has(key) && present(key)) {
      if (key === "fileId") throw new Error(CREATE_NO_FILE);
      throw new Error(`create does not take ${key}.`);
    }
  const convertTo = text("convertTo");
  if (convertTo !== undefined && !Object.hasOwn(DRIVE_CONVERSIONS, convertTo))
    throw new Error(BAD_CONVERT);
  const parentId = text("parentId");
  const name = text("name");
  return {
    operation,
    ...source,
    ...(parentId !== undefined ? { parentId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(convertTo !== undefined
      ? { convertTo: convertTo as DriveConvertTo }
      : {}),
  };
}

/* ---------------------------- the closed checks ---------------------------- */

/** A Drive file or folder id. */
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const REVISION_RE = /^[\x21-\x7e]{1,256}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** `type/subtype`, RFC 6838's restricted names, with optional parameters. */
const MIME_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}(?:\s*;\s*[\x21-\x7e]+)*$/;
const MIME_MAX = 255;
const SOURCE_MAX = 4_096;
const LINK_MAX = 2_048;

const CONTROLS = /\p{Cc}/gu;
const CONTROL_RE = /\p{Cc}/u;
const LONE_SURROGATES =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * A name as the card shows it and Drive gets it: control characters become
 * spaces, lone surrogates U+FFFD, then trimmed. May be empty.
 */
export function cleanDriveName(value: string): string {
  return value.replace(LONE_SURROGATES, "�").replace(CONTROLS, " ").trim();
}

/**
 * A name Google answered, cleaned and cut to {@link DRIVE_NAME_MAX} units,
 * never inside a surrogate pair, ending "…" when cut; `fallback` when empty.
 */
export function shownDriveName(value: string, fallback: string): string {
  const clean = cleanDriveName(value);
  if (!clean) return fallback;
  if (clean.length <= DRIVE_NAME_MAX) return clean;
  const end = /[\uD800-\uDBFF]/.test(clean[DRIVE_NAME_MAX - 2] ?? "")
    ? DRIVE_NAME_MAX - 2
    : DRIVE_NAME_MAX - 1;
  return `${clean.slice(0, end)}…`;
}

/** Whether `value` is a MIME type the upload may declare. */
export function isMimeType(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= MIME_MAX && MIME_RE.test(value)
  );
}

/**
 * Whether a link may be shown and kept as a result URL: `https:` on
 * `drive.google.com` or `docs.google.com`, no user info or port, at most
 * 2,048 characters.
 */
export function isDriveResultLink(value: unknown): value is string {
  if (typeof value !== "string" || value.length > LINK_MAX) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    (url.hostname === "drive.google.com" ||
      url.hostname === "docs.google.com") &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

const shownName: Check<string> = (value): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= DRIVE_NAME_MAX &&
  value === value.trim() &&
  !CONTROL_RE.test(value) &&
  !LONE_SURROGATE_RE.test(value);

const driveId: Check<string> = (value): value is string =>
  typeof value === "string" && DRIVE_ID_RE.test(value);

const revision: Check<string> = (value): value is string =>
  typeof value === "string" && REVISION_RE.test(value);

const mime: Check<string> = (value): value is string => isMimeType(value);

const link: Check<string> = (value): value is string =>
  isDriveResultLink(value);

const sourceText: Check<string> = (value): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= SOURCE_MAX &&
  !CONTROL_RE.test(value);

const stagedId: Check<string> = (value): value is string =>
  typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value);

const size: Check<number> = (value, depth): value is number =>
  count(value, depth) && value >= 1 && value <= DRIVE_UPLOAD_MAX_BYTES;

const digest: Check<string> = (value): value is string =>
  typeof value === "string" && SHA256_RE.test(value);

const attachmentShape = closed<DriveUploadAttachment>({
  fileName: req(shownName),
  mediaType: req(mime),
  size: req(size),
  source: req(sourceText),
  stagedAttachmentId: req(stagedId),
  sha256: req(digest),
});

const folderShape = closed<DriveUploadFolder>({
  id: req(driveId),
  name: req(shownName),
  myDrive: req(bool),
  webViewLink: opt(link),
});

const targetShape = closed<DriveUploadTarget>({
  id: req(driveId),
  name: req(shownName),
  mimeType: req(mime),
  headRevisionId: req(revision),
  webViewLink: opt(link),
});

const googleType = oneOf<DriveGoogleType>()([
  DRIVE_CONVERSIONS.document,
  DRIVE_CONVERSIONS.spreadsheet,
  DRIVE_CONVERSIONS.presentation,
]);

const itemShape = variants<DriveUploadItem, "operation">("operation", {
  create: {
    operation: req(literal("create")),
    attachment: req(attachmentShape),
    name: req(shownName),
    folder: req(folderShape),
    convertTo: opt(googleType),
    result,
    error: result,
  },
  replace: {
    operation: req(literal("replace")),
    attachment: req(attachmentShape),
    target: req(targetShape),
    result,
    error: result,
  },
});

/**
 * The closed proposal check: exactly one item of exactly its operation's
 * keys, ids of Drive's form, names cleaned and bounded, a 1-byte to 100 MiB
 * source with its digest, links only on Drive or Docs, and no result. A
 * replace's target is never a Google Workspace-native file, a folder or a
 * shortcut; a create's folder is never one of the converted types.
 */
export function checkDriveUploadItems(
  value: unknown,
): value is [DriveUploadItem] {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const [item] = value as unknown[];
  if (!itemShape(item, 0)) return false;
  if (
    item.operation === "replace" &&
    item.target.mimeType.startsWith(GOOGLE_APPS_PREFIX)
  )
    return false;
  return true;
}

const recordShape = closed<DriveUploadRecord>({
  effects: req(literal("possible")),
  fileId: req(driveId),
  name: req(shownName),
  mimeType: req(mime),
  webViewLink: opt(link),
});

/**
 * Whether `record` is a result record for `item`: exactly its keys, and the
 * file it names fits the item (a replace keeps its id, a conversion has the
 * Google type).
 */
export function checkDriveUploadRecord(
  record: unknown,
  item: DriveUploadItem,
): record is DriveUploadRecord {
  if (!recordShape(record, 0)) return false;
  if (item.operation === "replace") return record.fileId === item.target.id;
  return item.convertTo === undefined || record.mimeType === item.convertTo;
}

/** Whether `value` is a head revision id the card may carry. */
export function isDriveRevision(value: unknown): value is string {
  return revision(value, 0);
}

/** The longest upload answer read: Drive's file resource is far smaller. */
export const DRIVE_ANSWER_MAX_BYTES = 64 * 1024;

/** Drive's raw answer to the upload, before it is normalized into a record. */
export interface DriveFileAnswer {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  webViewLink?: string;
}

/**
 * Whether Drive's raw upload answer has the fields the record is built from:
 * string `id`, `name` and `mimeType`, an optional string array `parents` and
 * an optional string `webViewLink`. Other keys Google adds are ignored.
 */
export function checkDriveFileAnswer(value: unknown): value is DriveFileAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const { id, name, mimeType, parents, webViewLink } = value as Record<
    string,
    unknown
  >;
  return (
    typeof id === "string" &&
    typeof name === "string" &&
    typeof mimeType === "string" &&
    (parents === undefined ||
      (Array.isArray(parents) &&
        parents.every((parent) => typeof parent === "string"))) &&
    (webViewLink === undefined || typeof webViewLink === "string")
  );
}

/** The card item's `result` from a record. */
export function driveUploadResultOf(
  record: DriveUploadRecord,
): DriveUploadResult {
  return {
    fileId: record.fileId,
    name: record.name,
    mimeType: record.mimeType,
    ...(record.webViewLink ? { webViewLink: record.webViewLink } : {}),
  };
}

/* --------------------------------- texts ---------------------------------- */

const GOOGLE_KIND: Record<DriveGoogleType, string> = {
  [DRIVE_CONVERSIONS.document]: "a Google Doc",
  [DRIVE_CONVERSIONS.spreadsheet]: "a Google Sheet",
  [DRIVE_CONVERSIONS.presentation]: "a Google Slides file",
};

/** "a Google Doc", … for a conversion's Google type. */
export function googleKindText(type: DriveGoogleType): string {
  return GOOGLE_KIND[type];
}

export function driveUploadTitle(item: DriveUploadItem): string {
  if (item.operation === "replace")
    return `Upload a new version of ${item.target.name}`;
  return item.convertTo
    ? `Upload ${item.name} to Google Drive as ${googleKindText(item.convertTo)}`
    : `Upload ${item.name} to Google Drive`;
}

export function driveUploadSummary(item: DriveUploadItem): string {
  if (item.operation === "replace")
    return `${item.attachment.fileName} replaces the contents of ${item.target.name}`;
  return `${item.attachment.fileName} into ${item.folder.name}`;
}

/**
 * The note a replace gets when the upload's type differs from the file's:
 * Drive accepts it, and the file's type follows the upload.
 */
function driveTypeMismatch(item: DriveUploadItem): string | undefined {
  if (
    item.operation !== "replace" ||
    item.attachment.mediaType === item.target.mimeType
  )
    return undefined;
  return `The upload's type (${item.attachment.mediaType}) differs from the file's current type (${item.target.mimeType}).`;
}

/** The tool's text beside the card, `reference` its card reference. */
export function driveUploadProposalText(
  item: DriveUploadItem,
  reference: string,
): string {
  const mismatch = driveTypeMismatch(item);
  return `Prepared one Google Drive upload approval for ${item.attachment.fileName}. Nothing has been uploaded yet. Do not claim the upload happened until the approved result appears.${mismatch ? ` ${mismatch}` : ""} ${reference}`;
}

/** The approved card's result: the one summary owner of both applies. */
export function summarizeDriveUpload(
  item: DriveUploadItem,
  result: DriveUploadResult,
): string {
  if (item.operation === "replace")
    return `Uploaded a new version of ${result.name}.`;
  return item.convertTo
    ? `Uploaded ${result.name} to Google Drive as ${googleKindText(item.convertTo)}.`
    : `Uploaded ${result.name} to Google Drive.`;
}

/* -------------------------------- refusals -------------------------------- */

/**
 * Why the core will not upload, or why an upload's outcome is unknown. Every
 * code has one fixed edge text, which names no file, folder, type or id.
 */
export type DriveUploadRefusalCode =
  | "input"
  | "name"
  | "parent-unusable"
  | "shortcut"
  | "conversion"
  | "workspace-target"
  | "target-unusable"
  | "target-changed"
  | "source-changed"
  | "not-started"
  | "unconfirmed";

export const DRIVE_UPLOAD_EDGE_TEXT: Readonly<
  Record<DriveUploadRefusalCode, string>
> = {
  input:
    "That is not a Google Drive id or link the upload can use; nothing was written.",
  name: "That name cannot be used for a Drive file; nothing was written.",
  "parent-unusable":
    "That parentId is not a Drive folder you can add files to; nothing was written.",
  shortcut:
    "That id is a Drive shortcut; pass the item's own id. Nothing was written.",
  conversion:
    "Google Drive cannot convert this file type into the requested Google format; upload it without convertTo. Nothing was written.",
  "workspace-target":
    "That file is a Google Docs, Sheets or Slides file, which cannot take an uploaded version; create a new file instead. Nothing was written.",
  "target-unusable":
    "That fileId is not a Drive file you can replace; nothing was written.",
  "target-changed":
    "The Drive file changed since this upload was proposed; nothing was written. Ask for a new proposal.",
  "source-changed":
    "The approved file's bytes are no longer the ones proposed; nothing was written. Ask for a new proposal.",
  "not-started": "Google Drive did not start the upload; nothing was written.",
  unconfirmed:
    "Google Drive did not confirm the upload; the file may already be there. Check Drive before asking again.",
};
