/**
 * Confluence page attachments on this host: reading one into the session
 * attachment store. The local Confluence and Jira tools share the upload
 * source checks, freeze and staged-byte verification in this module.
 *
 * What uploads is exactly what was approved. The bytes are frozen in the
 * session attachment store when the proposal is staged (`freezeUploadSource`),
 * and apply checks their SHA-256 (`readStagedBytes`), so a host file edited
 * while the card waited is not what lands on the page or issue.
 *
 * A client-mode proposal freezes under a work budget shared by its items
 * (Task-1441 P8a, v03 K4): `freezeUploadSource` takes the bytes still left
 * (`limitBytes`) and, for a host path, the staging id the caller chose before
 * any write (`stageId`), so it can discard a partial copy it owns. Apply then
 * streams the frozen bytes to the gateway one chunk at a time
 * (`readStagedChunks`). Without the options the local tool behaves as before.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import type { ConfluenceAttachmentMutationDisplay } from "@assistant/shared";
import type {
  AttachmentChangeRequest,
  FrozenUpload,
} from "../../confluenceAttachmentChange.ts";
import {
  CONFLUENCE_ATTACHMENT_MAX_BYTES,
  downloadConfluenceAttachment,
} from "../../confluenceDownload.ts";
import {
  resolveSessionAttachment,
  stageSessionAttachment,
} from "../../sessionAttachments.ts";

/** Upper bound for one attachment moved in either direction. */
export const MAX_ATTACHMENT_BYTES = CONFLUENCE_ATTACHMENT_MAX_BYTES;

/** Download one attachment's current bytes, refusing past `maxBytes`. */
export const downloadAttachment = downloadConfluenceAttachment;

/** The bytes one staged chunk carries, read and sent at a time. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * A freeze read more than the work budget left (`limitBytes`) but not more
 * than `MAX_ATTACHMENT_BYTES`; past that the local per-file text wins.
 */
export class UploadOverLimitError extends Error {
  constructor() {
    super("The upload is larger than the work budget left for this proposal.");
    this.name = "UploadOverLimitError";
  }
}

const NEEDS_ONE_SOURCE =
  "uploadAttachment needs exactly one of sourceAttachmentId or sourcePath.";
const noSessionAttachment = (ref: string): string =>
  `No session attachment found for id "${ref}". Use list_attachments to see available attachments.`;
const NOT_ABSOLUTE = "sourcePath must be an absolute path on this host.";
const notAFile = (path: string): string => `"${path}" is not a file.`;
const tooLarge = (name: string): string =>
  `"${name}" is larger than ${MAX_ATTACHMENT_BYTES} bytes; attachments above that are not uploaded.`;
const isEmpty = (name: string): string => `"${name}" is empty.`;

/**
 * An upload source's current size, without reading or copying it, refused
 * with the local tool's texts when it would be (Task-1441 P8a, v02 AC1
 * step 2): exactly one source, present, a file, not empty and not over
 * `MAX_ATTACHMENT_BYTES`. `key` is what names the source within one
 * proposal: the session record's id, or the resolved host path.
 */
export function statUploadSource(
  sessionId: string,
  request: Pick<AttachmentChangeRequest, "sourceAttachmentId" | "sourcePath">,
): { size: number; key: string; kind: "attachment" | "path" } {
  const attachmentRef = request.sourceAttachmentId?.trim();
  const sourcePath = request.sourcePath?.trim();
  if (Boolean(attachmentRef) === Boolean(sourcePath))
    throw new Error(NEEDS_ONE_SOURCE);
  let path: string;
  let name: string;
  let key: string;
  if (attachmentRef) {
    const record = resolveSessionAttachment(sessionId, attachmentRef);
    if (!record) throw new Error(noSessionAttachment(attachmentRef));
    path = record.path;
    name = record.name;
    key = record.id;
  } else {
    if (!isAbsolute(sourcePath ?? "")) throw new Error(NOT_ABSOLUTE);
    path = resolve(sourcePath ?? "");
    name = path;
    key = path;
  }
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile())
    throw new Error(
      attachmentRef ? noSessionAttachment(attachmentRef) : notAFile(path),
    );
  if (stat.size > MAX_ATTACHMENT_BYTES) throw new Error(tooLarge(name));
  if (stat.size === 0) throw new Error(isEmpty(name));
  return { size: stat.size, key, kind: attachmentRef ? "attachment" : "path" };
}

/** Optional freeze bounds; both default to the local tool's behaviour. */
export interface FreezeUploadOptions {
  /** The most bytes this freeze may read; at most one chunk more is read. */
  limitBytes?: number;
  /** The id a host-path copy is staged under, chosen before any write. */
  stageId?: string;
}

/**
 * Copy the upload's bytes into the session attachment store (a host path) or
 * pin the ones already there (a session attachment), with their digest: the
 * local `freezeUpload` seam.
 */
export async function freezeUploadSource(
  sessionId: string,
  request: AttachmentChangeRequest,
  options: FreezeUploadOptions = {},
): Promise<FrozenUpload> {
  const limit = options.limitBytes ?? MAX_ATTACHMENT_BYTES;
  const attachmentRef = request.sourceAttachmentId?.trim();
  const sourcePath = request.sourcePath?.trim();
  if (Boolean(attachmentRef) === Boolean(sourcePath))
    throw new Error(NEEDS_ONE_SOURCE);
  if (attachmentRef) {
    const record = resolveSessionAttachment(sessionId, attachmentRef);
    if (!record) throw new Error(noSessionAttachment(attachmentRef));
    const bytes = await readUploadBytes(record.path, record.name, limit);
    return {
      name: record.name,
      mimeType: record.mimeType,
      size: bytes.byteLength,
      sha256: sha256Of(bytes),
      source: `session attachment ${record.name}`,
      stagedAttachmentId: record.id,
    };
  }
  if (!isAbsolute(sourcePath ?? "")) throw new Error(NOT_ABSOLUTE);
  const path = resolve(sourcePath ?? "");
  if (!statSync(path, { throwIfNoEntry: false })?.isFile())
    throw new Error(notAFile(path));
  const bytes = await readUploadBytes(path, path, limit);
  const record = stageSessionAttachment(sessionId, {
    name: basename(path),
    mimeType: "",
    bytes,
    source: "agent",
    ...(options.stageId === undefined ? {} : { id: options.stageId }),
  });
  return {
    name: record.name,
    mimeType: record.mimeType,
    size: record.size,
    sha256: sha256Of(bytes),
    source: path,
    stagedAttachmentId: record.id,
  };
}

/**
 * Read a file for upload, holding at most `min(MAX_ATTACHMENT_BYTES, limit)`
 * plus one chunk. The bound is applied to the bytes actually read, not to a
 * size recorded or stat-ed earlier: a file that grew since would otherwise be
 * read whole into memory before anything noticed.
 */
async function readUploadBytes(
  path: string,
  name: string,
  limit = MAX_ATTACHMENT_BYTES,
): Promise<Buffer> {
  const handle = await open(path, "r");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_ATTACHMENT_BYTES) throw new Error(tooLarge(name));
      if (total > limit) throw new UploadOverLimitError();
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  if (total === 0) throw new Error(isEmpty(name));
  return Buffer.concat(chunks, total);
}

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The approved bytes, proven unchanged: the local `stagedBytes` seam. A staged
 * file that went missing or changed is a refusal: uploading anything else
 * would not be what the user approved.
 */
export async function readStagedBytes(
  sessionId: string,
  attachment: Pick<
    ConfluenceAttachmentMutationDisplay,
    "fileName" | "stagedAttachmentId" | "sha256"
  >,
): Promise<Buffer> {
  const staged = attachment.stagedAttachmentId
    ? resolveSessionAttachment(sessionId, attachment.stagedAttachmentId)
    : null;
  if (!staged || !attachment.sha256)
    throw new Error(
      `The file proposed for ${attachment.fileName} is no longer available. Propose the upload again.`,
    );
  const bytes = await readUploadBytes(staged.path, attachment.fileName);
  if (sha256Of(bytes) !== attachment.sha256)
    throw new Error(
      `The file proposed for ${attachment.fileName} changed after it was approved for upload. Propose the upload again.`,
    );
  return bytes;
}

/** What `readStagedChunks` read: compare both with the approved values. */
export interface StagedRead {
  /** Bytes read; `size + 1` when the file grew past the approved size. */
  size: number;
  sha256: string;
}

/**
 * Stream one staged source in chunks of at most 1 MiB, each a fresh buffer,
 * awaiting `send` for every chunk before reading the next, so one chunk is
 * held at a time (Task-1441 P8a, v02 AC5 step 4).
 *
 * At most `size + 1` bytes are read, and only bytes within `size` are sent:
 * the extra byte is what shows a file that grew. The chunk that completes
 * `size` comes with the digest of everything read, so a same-size change is
 * caught before it is sent. The result is `null` when the staged record is
 * gone; otherwise the caller compares the length and digest with the
 * approved ones before anything is applied.
 */
export async function readStagedChunks(
  sessionId: string,
  source: { stagedAttachmentId: string; size: number },
  send: (chunk: Uint8Array, offset: number, sha256?: string) => Promise<void>,
): Promise<StagedRead | null> {
  const staged = resolveSessionAttachment(sessionId, source.stagedAttachmentId);
  if (!staged) return null;
  let handle;
  try {
    handle = await open(staged.path, "r");
  } catch {
    return null;
  }
  const hash = createHash("sha256");
  let total = 0;
  try {
    while (total <= source.size) {
      const want = Math.min(CHUNK_BYTES, source.size + 1 - total);
      const chunk = new Uint8Array(want);
      let filled = 0;
      while (filled < want) {
        const { bytesRead } = await handle.read(chunk, filled, want - filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled === 0) break;
      const piece = filled === want ? chunk : chunk.subarray(0, filled);
      hash.update(piece);
      const offset = total;
      total += filled;
      if (total > source.size) break;
      await send(
        piece,
        offset,
        total === source.size ? hash.copy().digest("hex") : undefined,
      );
      if (filled < want) break;
    }
  } finally {
    await handle.close();
  }
  return { size: total, sha256: hash.digest("hex") };
}
