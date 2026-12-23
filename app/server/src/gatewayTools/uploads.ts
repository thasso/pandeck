/**
 * The edge's upload store (Task-1441 P8a, v02 AC6 with v03 K1/K5/K7, v09 P1
 * and v10 S2): the approved bytes of a client-mode upload item (a Jira or
 * Confluence `uploadAttachment`, a Drive upload; the write's own predicate,
 * Task-1713), sent by Pandeck in `uploads.put` chunks before the
 * `tools.apply` that writes them.
 *
 * - **Scope.** Each client connection gets one scope (`store.scope(userId)`),
 *   created by the listener and never named on the wire. An upload is found
 *   only through the scope that opened it; another connection's id reads as
 *   unknown and is never touched.
 * - **Reservation.** `open` reserves `2U + 2 MiB` (U the streams' bytes) from
 *   the process's one `FileBudget`, shared with file downloads, before any
 *   byte arrives. A held budget answers `UPLOAD_BUSY` and stores nothing.
 * - **Receiving.** A `put` appends one chunk at exactly the stream's received
 *   offset. It is copied synchronously into the stream's buffer, allocated
 *   once at its first put, and hashed. A stream whose last byte arrives must
 *   match its declared SHA-256 (`streamComplete`); the upload is `sealed`
 *   once every stream is complete. Any bad put discards the upload.
 * - **Lifetime.** An unattached upload (receiving or sealed) is discarded and
 *   its reservation released on `release`, on its connection's end, after
 *   `UPLOAD_IDLE_MS` without an open or put, or `UPLOAD_MAX_UNATTACHED_MS`
 *   after its open.
 * - **Consumption.** The host's `tools.apply` runs `consume` synchronously:
 *   a sealed upload whose streams match the items exactly becomes `attached`
 *   to that one apply; any other outcome discards it. Attached, it is immune
 *   to put, release, timers and the connection's end, and it is released
 *   exactly once, when the apply's execution and its answer's output have
 *   both settled (P7a H1's two holds).
 *
 * **`/mcp` transfers** (Task-1470 D6, `mcpTransfers.ts`) use the same budget
 * and bytes through `store.transfers`, in an *unconnected* scope keyed by the
 * gateway user and the begin's binding (a relay client, or a direct grant):
 *
 * - `open` (one reservation per `gateway_upload_begin`) names each stream by
 *   its `sourceUploadRef` with the destination `fileName`, `size`, `sha256`
 *   and an unverified `mimeType` hint. Its answer's `delivered(false)`
 *   (an answer the edge never flushed) discards the upload at once.
 * - Each stream must be `take`n (its address redeemed, one winner) within
 *   `MCP_TRANSFER_START_MS` of the open, hard and per stream: a miss
 *   discards the whole upload, even while another stream is progressing.
 *   Idle `MCP_TRANSFER_IDLE_MS`, sliding from the open, each put and each
 *   finish; `UPLOAD_MAX_UNATTACHED_MS` in all.
 * - An HTTP-fed stream completes only at `finish` (the body's end), with
 *   exactly `size` bytes and the declared digest; its last put never seals
 *   it. A writer's `abort` discards the upload.
 * - `claim` resolves refs only in the caller's own scope. Unknown, foreign,
 *   mixed, still receiving or attached refs are refused touching nothing; on
 *   the one owned, unattached, sealed upload every stream must be named
 *   exactly once with its begin metadata, else that upload is discarded.
 *   Claimed, it is attached and released by the same two holds.
 * - Every terminal path frees the budget, the upload's ids and refs, its
 *   empty scope, and calls the open's `onGone` (the addresses' cleanup).
 *
 * Every refusal is a fixed text: no id, name, size or byte reaches one, and
 * nothing here logs.
 */
import { createHash, randomBytes, type Hash } from "node:crypto";
import type { FileBudget } from "./host.ts";
import { ITEMS_INVALID } from "./twoPhase.ts";

const MIB = 1024 * 1024;
/** The most an upload carries, its items' total included (W). */
export const UPLOAD_MAX_BYTES = 100 * MIB;
/** The most streams, and upload items, one upload carries. */
const UPLOAD_MAX_STREAMS = 10;
/** The largest chunk one `put` carries. */
export const UPLOAD_CHUNK_MAX_BYTES = MIB;
/** What one upload reserves beyond twice its bytes. */
const UPLOAD_RESERVE_OVERHEAD = 2 * MIB;
/** An unattached upload with no open or put for this long is discarded. */
export const UPLOAD_IDLE_MS = 60_000;
/** An unattached upload this long after its open is discarded. */
export const UPLOAD_MAX_UNATTACHED_MS = 600_000;
/** The upload apply's deadline ceiling (v02 AC9). */
export const UPLOAD_APPLY_MAX_MS = 145_000;
/** A `/mcp` transfer stream not taken this long after its open: discarded. */
export const MCP_TRANSFER_START_MS = 120_000;
/** A `/mcp` transfer with no progress for this long: discarded (sliding). */
export const MCP_TRANSFER_IDLE_MS = 120_000;
/** Ids remembered per connection as expired, to answer `UPLOAD_EXPIRED`. */
const EXPIRED_REMEMBERED = 16;

export const UPLOAD_BUSY =
  "The gateway is already transferring a file; try again when it finishes. Nothing was uploaded.";
export const UPLOAD_SOURCE_MISSING =
  "The gateway did not receive the file for this upload; nothing was written.";
export const UPLOAD_MISMATCH =
  "The file received for this item does not match the approved one; nothing was written for it.";
export const UPLOAD_EXPIRED =
  "The gateway no longer holds the file for this upload; nothing was written. Ask for the upload again.";
/** A malformed `uploads.*` request, or a put that does not continue its stream. */
export const UPLOAD_INVALID =
  "The upload request is not valid; the gateway discarded the upload and nothing was written.";
/** A put or release naming an upload an apply already took. */
export const UPLOAD_IN_USE =
  "This upload is already being applied; nothing was changed.";
/** A claim naming refs the caller's scope does not hold sealed and free. */
export const TRANSFER_UNKNOWN =
  "The gateway holds no finished upload for these sourceUploadRef values; nothing was written. They may have expired or been used: start again with gateway_upload_begin.";
/** A claim whose refs belong to more than one begin. */
export const TRANSFER_MIXED =
  "These sourceUploadRef values come from different gateway_upload_begin calls; nothing was written. Name every ref of exactly one begin in one call.";
/** A claim while a stream is still arriving. */
export const TRANSFER_RECEIVING =
  "The gateway is still receiving a file of this upload; nothing was written. Wait until every upload command has finished, then call again.";
/** A claim whose refs or metadata do not match the sealed upload. */
export const TRANSFER_MISMATCH =
  "The files named do not match the upload: name every sourceUploadRef of the begin exactly once, with its fileName, size and sha256. The gateway discarded the upload and nothing was written.";

/**
 * The edge's upload apply deadline (v08 N1, v09 P3): the tool's own write
 * deadline plus 1 s per started MiB of the items' bytes, at most 145 s. The
 * bytes are already here, so no transfer time falls inside it. Pandeck's link
 * keeps its own copy of this formula (`gatewayClientLink.ts`), pinned by a
 * shared table test.
 */
export function uploadApplyDeadlineMs(work: number, baseMs = 45_000): number {
  return Math.min(UPLOAD_APPLY_MAX_MS, baseMs + 1_000 * Math.ceil(work / MIB));
}

/** One upload source as `tools.prepare` carries it (v02 AC2). */
export interface UploadEntry {
  stagedAttachmentId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  /** Card text only: a host path or an attachment name, never opened. */
  source: string;
}

/** One stream `uploads.open` declares. */
interface UploadStreamSpec {
  stagedAttachmentId: string;
  size: number;
  sha256: string;
}

type Refusal = { ok: false; code: "tool_error"; message: string };
const refusal = (message: string): Refusal => ({
  ok: false,
  code: "tool_error",
  message,
});

type UploadOpenAnswer = { ok: true; uploadId: string } | Refusal;
type UploadPutAnswer =
  | { ok: true; received: number; streamComplete: boolean; sealed: boolean }
  | Refusal;
type UploadReleaseAnswer = { ok: true } | Refusal;

/** An attached upload, as the apply that took it sees it. */
export interface AttachedUpload {
  /** The items' total bytes (W), for the apply's deadline. */
  readonly work: number;
  /**
   * The sealed bytes of the item's source, rechecked for length and digest;
   * throws `UPLOAD_MISMATCH` (a defect) before any write for that item.
   */
  stagedBytes(attachment: {
    stagedAttachmentId?: unknown;
    size?: unknown;
    sha256?: unknown;
  }): Promise<Uint8Array>;
  /** The apply's own execution settled: the execution hold. */
  executionSettled(): void;
}

/** `consume`'s outcome: the attached upload, or the apply's refusal text. */
export type UploadConsumed =
  | { ok: true; upload: AttachedUpload; outputSettled: () => void }
  | { ok: false; message: string; outputSettled: () => void };

/** One connection's view of the store. */
export interface UploadScope {
  open(request: {
    streams: UploadStreamSpec[];
    work: number;
  }): UploadOpenAnswer;
  /**
   * `chunk`, one buffer or the received slices in order, is copied before
   * this returns; no buffer or slice of the caller's is kept.
   */
  put(
    request: { uploadId: string; stagedAttachmentId: string; offset: number },
    chunk: Uint8Array | readonly Uint8Array[],
  ): UploadPutAnswer;
  release(uploadId: string): UploadReleaseAnswer;
  /**
   * A request the listener could not decode: the named upload, if it is this
   * connection's and unattached, is discarded (v03 K7).
   */
  invalid(uploadId?: string): Refusal;
  /** The connection ended: its unattached uploads are discarded. */
  end(): void;
  /**
   * The host's synchronous consumption for one `tools.apply` (v03 K5).
   * `uploadItem` is the write's own predicate for which items upload. The
   * caller registers `outputSettled` with the answer's output hold at once,
   * whatever the outcome.
   */
  consume(
    uploadId: string,
    items: readonly unknown[],
    uploadItem: (item: unknown) => boolean,
  ): UploadConsumed;
}

/** Whom a `/mcp` transfer belongs to: the begin's binding (Task-1470 D3). */
export type TransferBinding =
  { path: "relay"; clientId: string } | { path: "direct"; grantId: string };

export interface TransferOwner {
  userId: string;
  binding: TransferBinding;
}

/** One stream a `gateway_upload_begin` declares, keyed by its ref. */
export interface TransferStreamSpec {
  ref: string;
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
}

/** A claimed ref's begin metadata; `mimeType` is the unverified hint. */
export interface TransferEntry {
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
}

/** One claim item: a ref and the metadata the write repeats. */
export interface TransferClaimItem {
  ref: string;
  fileName: string;
  size: number;
  sha256: string;
}

type TransferOpenAnswer =
  { ok: true; uploadId: string; delivered(flushed: boolean): void } | Refusal;

/** The one winner's writer of a taken stream (`take`). */
interface TransferWriter {
  /** Copied before this returns; at most `UPLOAD_CHUNK_MAX_BYTES`. */
  put(chunk: Uint8Array): { ok: true } | Refusal;
  /** The body ended: exactly `size` bytes and the digest, or discarded. */
  finish(): { ok: true; sealed: boolean } | Refusal;
  /** The body failed: the upload is discarded. */
  abort(): void;
}

/** `claim`'s outcome; `outputSettled` registers at once, whatever it is. */
type TransferClaim =
  | {
      ok: true;
      upload: AttachedUpload;
      entries: ReadonlyMap<string, TransferEntry>;
      outputSettled: () => void;
    }
  | {
      ok: false;
      code: "tool_error" | "invalid_params";
      message: string;
      outputSettled: () => void;
    };

/** The `/mcp` transfers' side of the store (Task-1470 D6). */
export interface TransferStore {
  /** One reservation; `onGone` runs once, on whichever terminal path. */
  open(
    owner: TransferOwner,
    streams: readonly TransferStreamSpec[],
    onGone: () => void,
  ): TransferOpenAnswer;
  /**
   * The atomic take of one untaken stream of a receiving upload, before any
   * body byte: one winner gets the writer; every other call nothing, and
   * changes nothing.
   */
  take(uploadId: string, ref: string): TransferWriter | undefined;
  /** The host's synchronous claim for one `/mcp` call (D8 step 5). */
  claim(
    owner: TransferOwner,
    items: readonly TransferClaimItem[],
  ): TransferClaim;
  /** The live transfer uploads and scopes; diagnostics and tests. */
  readonly held: { uploads: number; scopes: number };
}

export interface UploadStore {
  scope(userId: string): UploadScope;
  transfers: TransferStore;
}

interface Stream {
  size: number;
  sha256: string;
  received: number;
  buffer: Uint8Array | undefined;
  hash: Hash | undefined;
  complete: boolean;
}

/** A `/mcp` transfer stream: HTTP-fed, sealed only by `finish`. */
interface TransferStream extends Stream {
  fileName: string;
  mimeType: string | undefined;
  taken: boolean;
  /** The hard start window, until `take`. */
  start: ReturnType<typeof setTimeout> | undefined;
}

type UploadState = "receiving" | "sealed" | "attached" | "gone";

interface Upload {
  state: UploadState;
  work: number;
  streams: Map<string, Stream>;
  release: () => void;
  idle: ReturnType<typeof setTimeout> | undefined;
  absolute: ReturnType<typeof setTimeout> | undefined;
}

interface StoreOptions {
  /** The process's one file budget, shared with the host's downloads. */
  fileBudget: FileBudget;
  idleMs?: number;
  maxUnattachedMs?: number;
  /** Test seams for `/mcp` transfers' start and idle bounds. */
  transferStartMs?: number;
  transferIdleMs?: number;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= UPLOAD_MAX_BYTES;

/** Whether `streams` and `work` are a valid open (v02 AC6). */
function validOpen(streams: UploadStreamSpec[], work: number): boolean {
  if (streams.length < 1 || streams.length > UPLOAD_MAX_STREAMS) return false;
  const ids = new Set<string>();
  let total = 0;
  for (const stream of streams) {
    if (ids.has(stream.stagedAttachmentId)) return false;
    ids.add(stream.stagedAttachmentId);
    if (!isSize(stream.size) || !SHA256_RE.test(stream.sha256)) return false;
    total += stream.size;
  }
  return (
    Number.isSafeInteger(work) && total <= work && work <= UPLOAD_MAX_BYTES
  );
}

/** One upload item's attachment fields, else undefined. */
function uploadAttachmentOf(
  item: unknown,
  uploadItem: (item: unknown) => boolean,
): { id: unknown; size: unknown; sha256: unknown } | undefined {
  if (typeof item !== "object" || item === null || !uploadItem(item))
    return undefined;
  const { attachment } = item as { attachment?: unknown };
  const fields =
    typeof attachment === "object" && attachment !== null
      ? (attachment as Record<string, unknown>)
      : {};
  return {
    id: fields.stagedAttachmentId,
    size: fields.size,
    sha256: fields.sha256,
  };
}

/**
 * v02 AC6's whole-call validation, pure: every upload item names a sealed
 * stream with its exact size and digest, the items' total is the open's
 * `work` and at most 100 MiB, and every stream is referenced.
 */
function itemsMatch(
  upload: Upload,
  items: readonly unknown[],
  uploadItem: (item: unknown) => boolean,
): boolean {
  const referenced = new Set<string>();
  let work = 0;
  let count = 0;
  for (const item of items) {
    const fields = uploadAttachmentOf(item, uploadItem);
    if (!fields) continue;
    count += 1;
    if (typeof fields.id !== "string") return false;
    const stream = upload.streams.get(fields.id);
    if (
      !stream?.complete ||
      !isSize(fields.size) ||
      fields.size !== stream.size ||
      fields.sha256 !== stream.sha256
    )
      return false;
    referenced.add(fields.id);
    work += fields.size;
  }
  return (
    count > 0 &&
    work <= UPLOAD_MAX_BYTES &&
    work === upload.work &&
    referenced.size === upload.streams.size
  );
}

/** The armed test probe, if any; production never arms one. */
let allocationProbe:
  { allocations: number; buffer: ArrayBuffer | undefined } | undefined;

/** A stream's backing store: the store's one allocation per stream. */
function allocateStream(size: number): Uint8Array {
  const buffer = new ArrayBuffer(size);
  if (allocationProbe) {
    allocationProbe.allocations += 1;
    allocationProbe.buffer = buffer;
  }
  return new Uint8Array(buffer);
}

/**
 * Test-only (v04 V3, v06 X1): arms a probe on the store's stream allocation
 * until `disarm`. It counts allocations, and `takeBuffer` returns the newest
 * stream's backing `ArrayBuffer` once, then forgets it, so the caller can
 * turn it into a `WeakRef` at once and hold nothing strong. Unarmed, the
 * store keeps no reference beyond its own.
 */
export function probeUploadAllocations(): {
  readonly allocations: number;
  takeBuffer(): ArrayBuffer | undefined;
  disarm(): void;
} {
  const probe = {
    allocations: 0,
    buffer: undefined as ArrayBuffer | undefined,
  };
  allocationProbe = probe;
  return {
    get allocations() {
      return probe.allocations;
    },
    takeBuffer() {
      const { buffer } = probe;
      probe.buffer = undefined;
      return buffer;
    },
    disarm() {
      probe.buffer = undefined;
      if (allocationProbe === probe) allocationProbe = undefined;
    },
  };
}

/**
 * Appends `parts` (`length` bytes in all) at the stream's received offset:
 * slice by slice, straight into place, the put's only copy (F004a), hashed
 * as it goes. The caller has checked the offset and the bounds.
 */
function copyIn(
  stream: Stream,
  parts: readonly Uint8Array[],
  length: number,
): void {
  stream.buffer ??= allocateStream(stream.size);
  stream.hash ??= createHash("sha256");
  let at = stream.received;
  for (const part of parts) {
    stream.buffer.set(part, at);
    stream.hash.update(part);
    at += part.byteLength;
  }
  stream.received += length;
}

/**
 * The attached upload's view for the apply that took it: sealed bytes
 * rechecked for length and digest, and the execution hold.
 */
function attachedView(
  upload: Upload,
  executionSettled: () => void,
): AttachedUpload {
  return {
    work: upload.work,
    async stagedBytes(attachment) {
      const stream =
        typeof attachment.stagedAttachmentId === "string"
          ? upload.streams.get(attachment.stagedAttachmentId)
          : undefined;
      const bytes = stream?.complete ? stream.buffer : undefined;
      if (
        !stream ||
        !bytes ||
        bytes.byteLength !== stream.size ||
        attachment.size !== stream.size ||
        attachment.sha256 !== stream.sha256 ||
        createHash("sha256").update(bytes).digest("hex") !== stream.sha256
      )
        throw new UploadMismatchError();
      return bytes;
    },
    executionSettled,
  };
}

/** `owner` as its scope's map key: one scope per user and binding. */
function ownerKey(owner: TransferOwner): string {
  const { binding } = owner;
  const bound =
    binding.path === "relay"
      ? `relay\u0000${binding.clientId}`
      : `direct\u0000${binding.grantId}`;
  return `${owner.userId}\u0000${bound}`;
}

interface TransferUpload extends Upload {
  id: string;
  streams: Map<string, TransferStream>;
  key: string;
  onGone: () => void;
}

/** Whether `streams` is a valid begin's open (Task-1470 AC1). */
function validTransferOpen(streams: readonly TransferStreamSpec[]): boolean {
  if (streams.length < 1 || streams.length > UPLOAD_MAX_STREAMS) return false;
  const refs = new Set<string>();
  let total = 0;
  for (const stream of streams) {
    if (typeof stream.ref !== "string" || refs.has(stream.ref)) return false;
    refs.add(stream.ref);
    if (
      !isSize(stream.size) ||
      !SHA256_RE.test(stream.sha256) ||
      typeof stream.fileName !== "string"
    )
      return false;
    total += stream.size;
  }
  return total <= UPLOAD_MAX_BYTES;
}

function createTransferStore(context: {
  fileBudget: FileBudget;
  drop: (upload: Upload) => void;
  startMs: number;
  idleMs: number;
  maxUnattachedMs: number;
}): TransferStore {
  const { fileBudget, drop, startMs, idleMs, maxUnattachedMs } = context;
  /** Each scope's refs, by owner key; a scope exists only while non-empty. */
  const scopes = new Map<string, Map<string, TransferUpload>>();
  const byId = new Map<string, TransferUpload>();

  /**
   * Remove the upload's ids, refs and empty scope, drop its bytes and
   * timers, and run its `onGone`. The caller decides when the budget goes.
   */
  const forget = (id: string, upload: TransferUpload): void => {
    byId.delete(id);
    const scope = scopes.get(upload.key);
    if (scope) {
      for (const ref of upload.streams.keys()) scope.delete(ref);
      if (scope.size === 0) scopes.delete(upload.key);
    }
    drop(upload);
    upload.onGone();
  };

  /** Discard an unattached upload now, budget included. */
  const discard = (id: string, upload: TransferUpload): void => {
    if (upload.state !== "receiving" && upload.state !== "sealed") return;
    forget(id, upload);
    upload.release();
  };

  const touch = (id: string, upload: TransferUpload): void => {
    clearTimeout(upload.idle);
    upload.idle = setTimeout(() => discard(id, upload), idleMs);
    upload.idle.unref?.();
  };

  return {
    get held() {
      return { uploads: byId.size, scopes: scopes.size };
    },

    open(owner, specs, onGone) {
      if (!validTransferOpen(specs)) return refusal(UPLOAD_INVALID);
      const work = specs.reduce((sum, spec) => sum + spec.size, 0);
      const release = fileBudget.reserve(2 * work + UPLOAD_RESERVE_OVERHEAD);
      if (!release) return refusal(UPLOAD_BUSY);
      const id = `upl-${randomBytes(16).toString("hex")}`;
      const key = ownerKey(owner);
      const upload: TransferUpload = {
        state: "receiving",
        work,
        streams: new Map(),
        release,
        idle: undefined,
        absolute: undefined,
        id,
        key,
        onGone,
      };
      for (const spec of specs) {
        const stream: TransferStream = {
          size: spec.size,
          sha256: spec.sha256,
          received: 0,
          buffer: undefined,
          hash: undefined,
          complete: false,
          fileName: spec.fileName,
          mimeType: spec.mimeType,
          taken: false,
          start: undefined,
        };
        // Hard and per stream: a miss discards the whole upload (AC9).
        stream.start = setTimeout(() => discard(id, upload), startMs);
        stream.start.unref?.();
        upload.streams.set(spec.ref, stream);
      }
      byId.set(id, upload);
      const scope = scopes.get(key) ?? new Map<string, TransferUpload>();
      for (const ref of upload.streams.keys()) scope.set(ref, upload);
      scopes.set(key, scope);
      touch(id, upload);
      upload.absolute = setTimeout(() => discard(id, upload), maxUnattachedMs);
      upload.absolute.unref?.();
      return {
        ok: true,
        uploadId: id,
        delivered(flushed) {
          if (!flushed) discard(id, upload);
        },
      };
    },

    take(uploadId, ref) {
      const upload = byId.get(uploadId);
      const stream =
        upload?.state === "receiving" ? upload.streams.get(ref) : undefined;
      if (!upload || !stream || stream.taken) return undefined;
      stream.taken = true;
      clearTimeout(stream.start);
      stream.start = undefined;
      touch(uploadId, upload);
      const live = () =>
        upload.state === "receiving" && byId.get(uploadId) === upload;
      let done = false;
      return {
        put(chunk) {
          if (
            done ||
            !live() ||
            chunk.byteLength < 1 ||
            chunk.byteLength > UPLOAD_CHUNK_MAX_BYTES ||
            stream.received + chunk.byteLength > stream.size
          ) {
            done = true;
            discard(uploadId, upload);
            return refusal(UPLOAD_INVALID);
          }
          copyIn(stream, [chunk], chunk.byteLength);
          touch(uploadId, upload);
          return { ok: true };
        },
        finish() {
          if (done || !live() || stream.received !== stream.size) {
            done = true;
            discard(uploadId, upload);
            return refusal(UPLOAD_INVALID);
          }
          done = true;
          // A zero-length stream never reaches here: size is at least 1.
          const digest = stream.hash?.digest("hex");
          stream.hash = undefined;
          if (digest !== stream.sha256) {
            discard(uploadId, upload);
            return refusal(UPLOAD_MISMATCH);
          }
          stream.complete = true;
          const sealed = [...upload.streams.values()].every(
            (each) => each.complete,
          );
          if (sealed) upload.state = "sealed";
          touch(uploadId, upload);
          return { ok: true, sealed };
        },
        abort() {
          if (done) return;
          done = true;
          if (live()) discard(uploadId, upload);
        },
      };
    },

    claim(owner, items) {
      const nothing = () => {};
      const refused = (
        message: string,
        code: "tool_error" | "invalid_params" = "tool_error",
        outputSettled: () => void = nothing,
      ): TransferClaim => ({ ok: false, code, message, outputSettled });
      const scope = scopes.get(ownerKey(owner));
      // Resolution first, touching nothing: each ref in the caller's scope.
      let upload: TransferUpload | undefined;
      for (const item of items) {
        const found = scope?.get(item.ref);
        if (!found) return refused(TRANSFER_UNKNOWN);
        if (upload && found !== upload) return refused(TRANSFER_MIXED);
        upload = found;
      }
      if (!upload || upload.state === "attached" || upload.state === "gone")
        return refused(TRANSFER_UNKNOWN);
      if (upload.state === "receiving") return refused(TRANSFER_RECEIVING);
      const { id } = upload;
      // The owned, unattached, sealed upload: every stream exactly once,
      // with its begin metadata, else that upload is discarded.
      const named = new Set<string>();
      let matches = items.length === upload.streams.size;
      for (const item of items) {
        const stream = upload.streams.get(item.ref);
        if (
          !stream?.complete ||
          named.has(item.ref) ||
          item.fileName !== stream.fileName ||
          item.size !== stream.size ||
          item.sha256 !== stream.sha256
        )
          matches = false;
        named.add(item.ref);
      }
      if (!matches) {
        // The bytes and ids go now, the reservation once the refusal's output
        // has settled (as `consume`).
        forget(id, upload);
        return refused(TRANSFER_MISMATCH, "invalid_params", upload.release);
      }
      upload.state = "attached";
      clearTimeout(upload.idle);
      clearTimeout(upload.absolute);
      upload.idle = undefined;
      upload.absolute = undefined;
      const entries = new Map<string, TransferEntry>();
      for (const [ref, stream] of upload.streams)
        entries.set(ref, {
          fileName: stream.fileName,
          size: stream.size,
          sha256: stream.sha256,
          ...(stream.mimeType === undefined
            ? {}
            : { mimeType: stream.mimeType }),
        });
      let execution = false;
      let output = false;
      const settle = () => {
        if (!execution || !output || upload.state === "gone") return;
        forget(id, upload);
        upload.release();
      };
      return {
        ok: true,
        upload: attachedView(upload, () => {
          execution = true;
          settle();
        }),
        entries,
        outputSettled() {
          output = true;
          settle();
        },
      };
    },
  };
}

export function createUploadStore(options: StoreOptions): UploadStore {
  const idleMs = options.idleMs ?? UPLOAD_IDLE_MS;
  const maxUnattachedMs = options.maxUnattachedMs ?? UPLOAD_MAX_UNATTACHED_MS;
  const { fileBudget } = options;

  /** Drop the bytes and timers; the caller decides when the budget goes. */
  const drop = (upload: Upload): void => {
    upload.state = "gone";
    clearTimeout(upload.idle);
    clearTimeout(upload.absolute);
    upload.idle = undefined;
    upload.absolute = undefined;
    for (const stream of upload.streams.values()) {
      stream.buffer = undefined;
      stream.hash = undefined;
      if ("start" in stream) {
        clearTimeout((stream as TransferStream).start);
        (stream as TransferStream).start = undefined;
      }
    }
    upload.streams.clear();
  };

  return {
    transfers: createTransferStore({
      fileBudget,
      drop,
      startMs: options.transferStartMs ?? MCP_TRANSFER_START_MS,
      idleMs: options.transferIdleMs ?? MCP_TRANSFER_IDLE_MS,
      maxUnattachedMs,
    }),
    scope(_userId) {
      // The scope object is the connection's identity: an id is looked up
      // only in the map of the scope that opened it.
      const uploads = new Map<string, Upload>();
      const expired: string[] = [];
      let ended = false;

      /** Discard an unattached upload now, budget included. */
      const discard = (id: string, upload: Upload): void => {
        uploads.delete(id);
        drop(upload);
        upload.release();
      };

      const expire = (id: string, upload: Upload): void => {
        if (upload.state !== "receiving" && upload.state !== "sealed") return;
        discard(id, upload);
        expired.push(id);
        if (expired.length > EXPIRED_REMEMBERED) expired.shift();
      };

      const touch = (id: string, upload: Upload): void => {
        clearTimeout(upload.idle);
        upload.idle = setTimeout(() => expire(id, upload), idleMs);
        upload.idle.unref?.();
      };

      /** This scope's unattached upload `id`, discarded; else nothing. */
      const discardUnattached = (id: string | undefined): void => {
        const upload = id === undefined ? undefined : uploads.get(id);
        if (upload && upload.state !== "attached") discard(id!, upload);
      };

      const scope: UploadScope = {
        open({ streams, work }) {
          if (ended || !validOpen(streams, work))
            return refusal(UPLOAD_INVALID);
          const bytes = streams.reduce((sum, stream) => sum + stream.size, 0);
          const release = fileBudget.reserve(
            2 * bytes + UPLOAD_RESERVE_OVERHEAD,
          );
          if (!release) return refusal(UPLOAD_BUSY);
          const id = `upl-${randomBytes(16).toString("hex")}`;
          const upload: Upload = {
            state: "receiving",
            work,
            streams: new Map(
              streams.map((stream) => [
                stream.stagedAttachmentId,
                {
                  size: stream.size,
                  sha256: stream.sha256,
                  received: 0,
                  buffer: undefined,
                  hash: undefined,
                  complete: false,
                },
              ]),
            ),
            release,
            idle: undefined,
            absolute: undefined,
          };
          uploads.set(id, upload);
          touch(id, upload);
          upload.absolute = setTimeout(
            () => expire(id, upload),
            maxUnattachedMs,
          );
          upload.absolute.unref?.();
          return { ok: true, uploadId: id };
        },

        put({ uploadId, stagedAttachmentId, offset }, chunk) {
          const upload = uploads.get(uploadId);
          if (!upload) return refusal(UPLOAD_EXPIRED);
          if (upload.state === "attached") return refusal(UPLOAD_IN_USE);
          const stream =
            upload.state === "receiving"
              ? upload.streams.get(stagedAttachmentId)
              : undefined;
          const parts = chunk instanceof Uint8Array ? [chunk] : chunk;
          let length = 0;
          for (const part of parts) length += part.byteLength;
          if (
            !stream ||
            stream.complete ||
            offset !== stream.received ||
            length < 1 ||
            length > UPLOAD_CHUNK_MAX_BYTES ||
            offset + length > stream.size
          ) {
            discard(uploadId, upload);
            return refusal(UPLOAD_INVALID);
          }
          // Copied and hashed synchronously, before anything can await: the
          // request's payload is not kept past this call (v03 K7).
          copyIn(stream, parts, length);
          let streamComplete = false;
          if (stream.received === stream.size) {
            const digest = stream.hash?.digest("hex");
            stream.hash = undefined;
            if (digest !== stream.sha256) {
              discard(uploadId, upload);
              return refusal(UPLOAD_MISMATCH);
            }
            stream.complete = true;
            streamComplete = true;
          }
          const sealed = [...upload.streams.values()].every(
            (each) => each.complete,
          );
          if (sealed) upload.state = "sealed";
          touch(uploadId, upload);
          return {
            ok: true,
            received: stream.received,
            streamComplete,
            sealed,
          };
        },

        release(uploadId) {
          const upload = uploads.get(uploadId);
          if (upload?.state === "attached") return refusal(UPLOAD_IN_USE);
          if (upload) discard(uploadId, upload);
          return { ok: true };
        },

        invalid(uploadId) {
          discardUnattached(uploadId);
          return refusal(UPLOAD_INVALID);
        },

        end() {
          ended = true;
          for (const [id, upload] of [...uploads])
            if (upload.state !== "attached") discard(id, upload);
        },

        consume(uploadId, items, uploadItem) {
          const upload = uploads.get(uploadId);
          const nothing = () => {};
          if (!upload || upload.state === "attached")
            return {
              ok: false,
              message: expired.includes(uploadId)
                ? UPLOAD_EXPIRED
                : ITEMS_INVALID,
              outputSettled: nothing,
            };
          if (
            upload.state !== "sealed" ||
            !itemsMatch(upload, items, uploadItem)
          ) {
            // Discarded: the bytes go now, the reservation once the refusal's
            // output has settled (v03 K5).
            uploads.delete(uploadId);
            drop(upload);
            return {
              ok: false,
              message: ITEMS_INVALID,
              outputSettled: upload.release,
            };
          }
          upload.state = "attached";
          clearTimeout(upload.idle);
          clearTimeout(upload.absolute);
          upload.idle = undefined;
          upload.absolute = undefined;
          let execution = false;
          let output = false;
          const settle = () => {
            if (!execution || !output || upload.state === "gone") return;
            uploads.delete(uploadId);
            drop(upload);
            upload.release();
          };
          const attached = attachedView(upload, () => {
            execution = true;
            settle();
          });
          return {
            ok: true,
            upload: attached,
            outputSettled() {
              output = true;
              settle();
            },
          };
        },
      };
      return scope;
    },
  };
}

/** `stagedBytes` found no matching sealed bytes: a defect, before any write. */
export class UploadMismatchError extends Error {
  constructor() {
    super(UPLOAD_MISMATCH);
    this.name = "UploadMismatchError";
  }
}
