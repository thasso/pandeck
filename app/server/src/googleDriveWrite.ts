/**
 * The Google Drive upload core (Task-1713), shared by the local tool and,
 * later, the edge: `planDriveUpload` reads and checks where a frozen source
 * would go and builds the card item; `applyDriveUpload` re-checks it and
 * sends exactly the approved bytes. The caller supplies the token, the read
 * policy (`GoogleReadContext`), the staged bytes and the fence; this module
 * holds no state.
 *
 * Reads go through the read core (`googleGetJson`) as `driveFile` and
 * `driveAbout`, so the edge's policy bounds them like every other read. The
 * write is Drive's resumable upload: one initiation request with the bearer
 * token to `www.googleapis.com/upload/drive/v3/files[/<id>]`, then one `PUT`
 * of the verified body (`verifiedUploadBody.ts`) to the session URI the
 * initiation answered, WITHOUT the token. The session URI is a secret: it is
 * checked, used once and never logged, answered or put in a text.
 *
 * Apply's order: re-read and re-check the folder or the file (a replace
 * refuses a moved head revision), read and prove the staged bytes, build the
 * initiation, then `deps.fence()` with nothing awaited between it and the
 * initiation `fetch`. A refused or malformed initiation answer, or an abort
 * while it was awaited, writes nothing. Then `deps.beforeWrite()` marks the
 * item possibly written and the `PUT` leaves; from there every failure is
 * `unconfirmed`, and an abort rethrows its reason. Only a 200/201 whose
 * answer names the right file succeeds; the upload body retires only after
 * that answer is read or dropped (F-M1-1).
 *
 * Every refusal is a `DriveUploadRefusal` whose `message` is the local text
 * (it may name the file) and whose `edgeText` is its code's fixed text.
 */
import { createHash } from "node:crypto";
import {
  GoogleAnswerError,
  GoogleHttpError,
  googleGetJson,
  type GoogleReadContext,
} from "./googleApi.ts";
import {
  DRIVE_ANSWER_MAX_BYTES,
  DRIVE_CONVERSIONS,
  DRIVE_ID_RE,
  DRIVE_NAME_MAX,
  DRIVE_UPLOAD_EDGE_TEXT,
  GOOGLE_APPS_PREFIX,
  GOOGLE_FOLDER_TYPE,
  GOOGLE_SHORTCUT_TYPE,
  checkDriveFileAnswer,
  checkDriveUploadRecord,
  cleanDriveName,
  googleKindText,
  isDriveResultLink,
  isDriveRevision,
  isMimeType,
  shownDriveName,
  type DriveConvertTo,
  type DriveGoogleType,
  type DriveUploadAttachment,
  type DriveUploadFolder,
  type DriveUploadItem,
  type DriveUploadRecord,
  type DriveUploadRefusalCode,
  type DriveUploadRequest,
  type DriveUploadTarget,
} from "./googleDriveUpload.ts";
import { inferMimeFromName } from "./mimeByName.ts";
import { VerifiedUploadBody } from "./verifiedUploadBody.ts";

/** A refusal before or instead of an upload; see the module comment. */
export class DriveUploadRefusal extends Error {
  readonly code: DriveUploadRefusalCode;
  readonly edgeText: string;

  constructor(code: DriveUploadRefusalCode, message: string) {
    super(message);
    this.name = "DriveUploadRefusal";
    this.code = code;
    this.edgeText = DRIVE_UPLOAD_EDGE_TEXT[code];
  }
}

/** The frozen source as the caller staged it. */
export interface DriveUploadSource {
  /** The source's own file name. */
  name: string;
  /** Its recorded type; empty or malformed falls back to the name's. */
  mimeType: string;
  size: number;
  sha256: string;
  source: string;
  stagedAttachmentId: string;
}

/** Where the upload goes, from the checked arguments. */
export type DriveUploadDestination =
  | {
      operation: "create";
      parentId?: string;
      name?: string;
      convertTo?: DriveConvertTo;
    }
  | { operation: "replace"; fileId: string };

/** What apply needs from its caller. */
export interface DriveApplyDeps {
  /** The approved bytes; may throw its own refusal when they are gone. */
  stagedBytes(): Promise<Uint8Array>;
  /** Synchronous; throws to send nothing. Runs right before the initiation. */
  fence(): void;
  /** The item may be written from here on; runs right before the `PUT`. */
  beforeWrite(): void;
}

/** Drive's upload endpoint; the initiation goes nowhere else. */
const UPLOAD_ORIGIN = "https://www.googleapis.com";
const UPLOAD_PATH = "/upload/drive/v3/files";
const UPLOAD_QUERY =
  "uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,parents,webViewLink";
const SESSION_URI_MAX = 4_096;

const PARENT_FIELDS =
  "id,name,mimeType,trashed,driveId,capabilities/canAddChildren,webViewLink";
const TARGET_FIELDS =
  "id,name,mimeType,trashed,headRevisionId,capabilities/canEdit,webViewLink";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* -------------------------------- arguments -------------------------------- */

/** Where the checked arguments upload to. */
export function driveDestinationOf(
  request: DriveUploadRequest,
): DriveUploadDestination {
  if (request.operation === "replace")
    return { operation: "replace", fileId: request.fileId };
  return {
    operation: "create",
    ...(request.parentId !== undefined ? { parentId: request.parentId } : {}),
    ...(request.name !== undefined ? { name: request.name } : {}),
    ...(request.convertTo !== undefined
      ? { convertTo: request.convertTo }
      : {}),
  };
}

/** A Drive id from an id or a Drive/Docs URL, or an `input` refusal. */
function driveIdOf(value: string): string {
  const raw = value.trim();
  let id: string | undefined = raw;
  if (raw.includes("/") || raw.includes("?"))
    id = (/\/(?:folders|d)\/([\w-]+)/.exec(raw) ??
      /[?&]id=([\w-]+)/.exec(raw))?.[1];
  if (!id || !DRIVE_ID_RE.test(id))
    throw new DriveUploadRefusal(
      "input",
      `Could not read a Google Drive id from "${raw}".`,
    );
  return id;
}

/** The new file's name: the caller's, else the source's, minus its extension when converting. */
function createName(
  requested: string | undefined,
  fileName: string,
  converting: boolean,
): string {
  if (requested !== undefined) {
    const name = cleanDriveName(requested);
    if (!name) throw new DriveUploadRefusal("name", "name must not be empty.");
    if (name.length > DRIVE_NAME_MAX)
      throw new DriveUploadRefusal(
        "name",
        `name is longer than ${DRIVE_NAME_MAX} characters.`,
      );
    return name;
  }
  if (!converting) return fileName;
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/** The type the upload declares: the recorded one, else the name's. */
function mediaTypeOf(recorded: string, fileName: string): string {
  return recorded && isMimeType(recorded)
    ? recorded
    : inferMimeFromName(fileName);
}

/* ---------------------------------- reads ---------------------------------- */

/** One `files/<id>` read; a 404 is `missing`'s refusal. */
async function readFile(
  ctx: GoogleReadContext,
  path: string,
  missing: () => DriveUploadRefusal,
): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await googleGetJson<unknown>(ctx, "driveFile", path);
  } catch (err) {
    if (err instanceof GoogleHttpError && err.status === 404) throw missing();
    throw err;
  }
  if (
    !isObject(value) ||
    typeof value.id !== "string" ||
    !DRIVE_ID_RE.test(value.id) ||
    !isMimeType(value.mimeType) ||
    (value.name !== undefined && typeof value.name !== "string") ||
    (value.trashed !== undefined && typeof value.trashed !== "boolean") ||
    (value.capabilities !== undefined && !isObject(value.capabilities)) ||
    (value.webViewLink !== undefined && typeof value.webViewLink !== "string")
  )
    throw new GoogleAnswerError();
  return value;
}

const capability = (file: Record<string, unknown>, key: string): boolean =>
  isObject(file.capabilities) && file.capabilities[key] === true;

const linkOf = (file: Record<string, unknown>) =>
  isDriveResultLink(file.webViewLink) ? { webViewLink: file.webViewLink } : {};

/** My Drive's root folder. */
async function readRoot(ctx: GoogleReadContext): Promise<DriveUploadFolder> {
  const root = await readFile(ctx, "files/root?fields=id,name,mimeType", () => {
    throw new GoogleAnswerError();
  });
  if (root.mimeType !== GOOGLE_FOLDER_TYPE) throw new GoogleAnswerError();
  return { id: root.id as string, name: "My Drive", myDrive: true };
}

/** A folder the user may add files to, or its refusal. */
async function readParent(
  ctx: GoogleReadContext,
  id: string,
): Promise<DriveUploadFolder> {
  const unusable = (why: string) =>
    new DriveUploadRefusal(
      "parent-unusable",
      `The Drive folder ${id} ${why}; nothing was written.`,
    );
  const file = await readFile(
    ctx,
    `files/${id}?fields=${PARENT_FIELDS}&supportsAllDrives=true`,
    () => unusable("was not found"),
  );
  if (file.id !== id) throw new GoogleAnswerError();
  if (file.mimeType === GOOGLE_SHORTCUT_TYPE)
    throw new DriveUploadRefusal(
      "shortcut",
      `${id} is a Drive shortcut; pass the folder's own id. Nothing was written.`,
    );
  if (file.mimeType !== GOOGLE_FOLDER_TYPE) throw unusable("is not a folder");
  if (file.trashed === true) throw unusable("is in the trash");
  if (!capability(file, "canAddChildren"))
    throw unusable("does not let you add files");
  return {
    id,
    name: shownDriveName(String(file.name ?? ""), id),
    myDrive: false,
    ...linkOf(file),
  };
}

/** A stored file the user may upload a version of, or its refusal. */
async function readTarget(
  ctx: GoogleReadContext,
  id: string,
): Promise<DriveUploadTarget> {
  const unusable = (why: string) =>
    new DriveUploadRefusal(
      "target-unusable",
      `The Drive file ${id} ${why}; nothing was written.`,
    );
  const file = await readFile(
    ctx,
    `files/${id}?fields=${TARGET_FIELDS}&supportsAllDrives=true`,
    () => unusable("was not found"),
  );
  if (file.id !== id) throw new GoogleAnswerError();
  const mimeType = file.mimeType as string;
  const name = shownDriveName(String(file.name ?? ""), id);
  if (mimeType === GOOGLE_SHORTCUT_TYPE)
    throw new DriveUploadRefusal(
      "shortcut",
      `${id} is a Drive shortcut; pass the file's own id. Nothing was written.`,
    );
  if (mimeType === GOOGLE_FOLDER_TYPE)
    throw unusable("is a folder, not a file");
  if (mimeType.startsWith(GOOGLE_APPS_PREFIX))
    throw new DriveUploadRefusal(
      "workspace-target",
      `${name} is a Google Docs, Sheets or Slides file (${mimeType}), which cannot take an uploaded version; create a new file instead. Nothing was written.`,
    );
  if (file.trashed === true) throw unusable("is in the trash");
  if (!capability(file, "canEdit")) throw unusable("is not editable for you");
  if (file.headRevisionId === undefined)
    throw unusable("has no stored revision to replace");
  if (!isDriveRevision(file.headRevisionId)) throw new GoogleAnswerError();
  return {
    id,
    name,
    mimeType,
    headRevisionId: file.headRevisionId,
    ...linkOf(file),
  };
}

/** Whether Drive imports `mediaType` as `googleType`, or its refusal. */
async function checkImport(
  ctx: GoogleReadContext,
  mediaType: string,
  googleType: DriveGoogleType,
): Promise<void> {
  const about = await googleGetJson<unknown>(
    ctx,
    "driveAbout",
    "about?fields=importFormats",
  );
  if (!isObject(about) || !isObject(about.importFormats))
    throw new GoogleAnswerError();
  const base = (mediaType.split(";", 1)[0] ?? "").trim().toLowerCase();
  const formats = Object.hasOwn(about.importFormats, base)
    ? about.importFormats[base]
    : undefined;
  // The local policy checks no shapes, so the list is checked here too.
  if (
    formats !== undefined &&
    !(
      Array.isArray(formats) &&
      formats.every((type) => typeof type === "string")
    )
  )
    throw new GoogleAnswerError();
  if (!formats?.includes(googleType))
    throw new DriveUploadRefusal(
      "conversion",
      `Google Drive cannot convert ${mediaType} into ${googleKindText(googleType)}; upload it without convertTo. Nothing was written.`,
    );
}

/* ---------------------------------- plan ---------------------------------- */

/**
 * The card's record of a frozen source: its name cleaned and bounded, the
 * type it declares to Drive (the recorded one, else the name's). The one
 * rule for every path, so a client can bind a gateway's prepared item to
 * what it froze.
 */
export function driveAttachmentOf(
  source: DriveUploadSource,
): DriveUploadAttachment {
  const fileName = shownDriveName(source.name, "file");
  return {
    fileName,
    mediaType: mediaTypeOf(source.mimeType, fileName),
    size: source.size,
    source: source.source,
    stagedAttachmentId: source.stagedAttachmentId,
    sha256: source.sha256,
  };
}

/**
 * The card item for uploading `source` to `destination`, read from Drive and
 * checked; writes nothing.
 */
export async function planDriveUpload(
  ctx: GoogleReadContext,
  destination: DriveUploadDestination,
  source: DriveUploadSource,
): Promise<DriveUploadItem> {
  const attachment = driveAttachmentOf(source);
  const { fileName } = attachment;
  if (destination.operation === "replace") {
    const target = await readTarget(ctx, driveIdOf(destination.fileId));
    return { operation: "replace", attachment, target };
  }
  const convertTo = destination.convertTo
    ? DRIVE_CONVERSIONS[destination.convertTo]
    : undefined;
  const name = createName(destination.name, fileName, convertTo !== undefined);
  const folder =
    destination.parentId !== undefined
      ? await readParent(ctx, driveIdOf(destination.parentId))
      : await readRoot(ctx);
  if (convertTo) await checkImport(ctx, attachment.mediaType, convertTo);
  return {
    operation: "create",
    attachment,
    name,
    folder,
    ...(convertTo ? { convertTo } : {}),
  };
}

/* ---------------------------------- apply ---------------------------------- */

/** Re-read what the item writes into, refusing anything that moved. */
async function recheck(
  ctx: GoogleReadContext,
  item: DriveUploadItem,
): Promise<void> {
  if (item.operation === "create") {
    const folder = item.folder.myDrive
      ? await readRoot(ctx)
      : await readParent(ctx, item.folder.id);
    if (folder.id !== item.folder.id)
      throw new DriveUploadRefusal(
        "parent-unusable",
        "My Drive's root folder changed since this upload was proposed; nothing was written.",
      );
    return;
  }
  const changed = () =>
    new DriveUploadRefusal(
      "target-changed",
      `${item.target.name} changed in Google Drive since this upload was proposed; nothing was written. Ask for a new proposal.`,
    );
  let target: DriveUploadTarget;
  try {
    target = await readTarget(ctx, item.target.id);
  } catch (err) {
    // A file that became a Workspace file or a shortcut changed too.
    if (
      err instanceof DriveUploadRefusal &&
      (err.code === "workspace-target" || err.code === "shortcut")
    )
      throw changed();
    throw err;
  }
  if (
    target.mimeType !== item.target.mimeType ||
    target.headRevisionId !== item.target.headRevisionId
  )
    throw changed();
}

/** The resumable upload's initiation request for `item`. */
function initiation(
  ctx: GoogleReadContext,
  item: DriveUploadItem,
): { url: string; init: RequestInit } {
  const { attachment } = item;
  const path =
    item.operation === "replace"
      ? `${UPLOAD_PATH}/${item.target.id}`
      : UPLOAD_PATH;
  const metadata =
    item.operation === "replace"
      ? {}
      : {
          name: item.name,
          parents: [item.folder.id],
          ...(item.convertTo ? { mimeType: item.convertTo } : {}),
        };
  return {
    url: `${UPLOAD_ORIGIN}${path}?${UPLOAD_QUERY}`,
    init: {
      method: item.operation === "replace" ? "PATCH" : "POST",
      headers: {
        Authorization: `Bearer ${ctx.accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": attachment.mediaType,
        "X-Upload-Content-Length": String(attachment.size),
      },
      body: JSON.stringify(metadata),
      redirect: "manual",
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  };
}

/** The session URI from the initiation answer, or undefined when it is not Drive's. */
function sessionUri(
  location: string | null,
  item: DriveUploadItem,
): string | undefined {
  if (!location || location.length > SESSION_URI_MAX) return undefined;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return undefined;
  }
  const path =
    item.operation === "replace"
      ? `${UPLOAD_PATH}/${item.target.id}`
      : UPLOAD_PATH;
  if (
    url.origin !== UPLOAD_ORIGIN ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.pathname !== path ||
    !url.searchParams.get("upload_id")
  )
    return undefined;
  return url.href;
}

/** A body of at most `max` bytes as text, or undefined past it or on a read failure. */
async function boundedText(
  res: Response,
  max: number,
): Promise<string | undefined> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    reader.cancel().catch(() => {});
    return undefined;
  }
  return new TextDecoder().decode(Buffer.concat(chunks, size));
}

const notStarted = (detail = "") =>
  new DriveUploadRefusal(
    "not-started",
    `Google Drive did not start the upload${detail}; nothing was written.`,
  );

const unconfirmed = (detail = "") =>
  new DriveUploadRefusal(
    "unconfirmed",
    `Google Drive did not confirm the upload${detail}; the file may already be there. Check Drive before asking again.`,
  );

/**
 * The refusal for an apply its caller's deadline stopped (F-M1-2), in the
 * texts of the outcomes it stands for: nothing written until `beforeWrite`
 * marked the item, uncertain from then on.
 */
export function driveDeadlineRefusal(written: boolean): DriveUploadRefusal {
  return written ? unconfirmed() : notStarted();
}

/** The record for Drive's upload answer, or undefined when it is not this item's file. */
function recordOf(
  text: string,
  item: DriveUploadItem,
): DriveUploadRecord | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!checkDriveFileAnswer(answer)) return undefined;
  if (item.operation === "create" && !answer.parents?.includes(item.folder.id))
    return undefined;
  const record: DriveUploadRecord = {
    effects: "possible",
    fileId: answer.id,
    name: shownDriveName(
      answer.name,
      item.operation === "replace" ? item.target.name : item.name,
    ),
    mimeType: answer.mimeType,
    ...(isDriveResultLink(answer.webViewLink)
      ? { webViewLink: answer.webViewLink }
      : {}),
  };
  return checkDriveUploadRecord(record, item) ? record : undefined;
}

/**
 * Upload the approved item; see the module comment for the order. Returns
 * the record of the file Drive reports.
 */
export async function applyDriveUpload(
  ctx: GoogleReadContext,
  item: DriveUploadItem,
  deps: DriveApplyDeps,
): Promise<DriveUploadRecord> {
  await recheck(ctx, item);
  const { attachment } = item;
  const bytes = await deps.stagedBytes();
  if (
    bytes.byteLength !== attachment.size ||
    createHash("sha256").update(bytes).digest("hex") !== attachment.sha256
  )
    throw new DriveUploadRefusal(
      "source-changed",
      `The file proposed for ${attachment.fileName} changed after it was approved for upload. Propose the upload again.`,
    );
  const request = initiation(ctx, item);
  // From the fence to `fetch` nothing is awaited: what the fence saw holds
  // when the initiation leaves.
  deps.fence();
  const started = fetch(request.url, request.init);
  let location: string | undefined;
  try {
    const res = await started;
    res.body?.cancel().catch(() => {});
    if (res.status !== 200) throw notStarted(` (HTTP ${res.status})`);
    location = sessionUri(res.headers.get("location"), item);
  } catch (err) {
    if (ctx.signal?.aborted) throw ctx.signal.reason;
    throw err instanceof DriveUploadRefusal ? err : notStarted();
  }
  if (!location) throw notStarted();
  // A session without its PUT expires and creates nothing.
  if (ctx.signal?.aborted) throw ctx.signal.reason;

  deps.beforeWrite();
  const body = new VerifiedUploadBody(bytes, attachment.sha256);
  const signal = ctx.signal
    ? AbortSignal.any([ctx.signal, body.signal])
    : body.signal;
  // The body retires only once Drive's answer is read or dropped, on every
  // path: retiring aborts `signal`, and with it the answer's stream, which
  // fetch hands over on the headers alone.
  try {
    let res: Response;
    try {
      // No `Authorization`: the session URI is the upload's own credential.
      // `redirect: "error"`: under any other mode fetch tees the body to
      // replay it, and the unread branch would buffer every byte sent.
      res = await fetch(location, {
        method: "PUT",
        headers: {
          "Content-Type": attachment.mediaType,
          "Content-Length": String(body.contentLength),
        },
        body: body.stream,
        duplex: "half",
        redirect: "error",
        signal,
      } as RequestInit & { duplex: "half" });
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      throw unconfirmed();
    }
    // An answer that came before the whole body was sent is no success.
    if (body.state !== "completed") {
      res.body?.cancel().catch(() => {});
      throw unconfirmed();
    }
    if (res.status !== 200 && res.status !== 201) {
      res.body?.cancel().catch(() => {});
      throw unconfirmed(` (HTTP ${res.status})`);
    }
    const text = await boundedText(res, DRIVE_ANSWER_MAX_BYTES);
    if (text === undefined && ctx.signal?.aborted) throw ctx.signal.reason;
    const record = text === undefined ? undefined : recordOf(text, item);
    if (!record) throw unconfirmed();
    return record;
  } finally {
    body.retire();
  }
}
