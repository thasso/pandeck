/**
 * `/mcp` file transfer addresses (Task-1470 PR1, plan v05 D2/D3/D6): the
 * bytes of a `/mcp` upload travel outside MCP, to a short-lived, single-use
 * gateway address, and the write call names them by `sourceUploadRef`.
 *
 * - **Begin.** `begin` (the `gateway_upload_begin` tool) checks every file's
 *   canonical destination `fileName`, `size`, `sha256` and `mimeType` hint
 *   before anything is reserved, then opens one upload in the store's
 *   transfer scope of the caller's user and binding (one reservation per
 *   begin). Each file gets a ref, an address id (16 random bytes, hex: not a
 *   credential, in the URL path) and a secret (`pgt_` + 32 random bytes,
 *   base64url), answered once, inside the command and never in the URL. Only
 *   the secret's SHA-256 is kept. The answer's `delivered(false)` discards
 *   the upload at once.
 * - **Redemption** (`handle`, `PUT /mcp-transfer/<id>`), in order, each
 *   refusal a fixed text and only an outcome code logged: the method, no
 *   query, no `Origin`, exactly one `Authorization: Bearer pgt_…`; a known,
 *   untaken address within its start window; the listener and binding of
 *   the begin (relay: the same client and user; direct: the page); the
 *   secret, compared in constant time; the binding's caller still admitting
 *   an upload tool; `Content-Length` equal to the declared size and no
 *   `Transfer-Encoding`; then the store's atomic take, before any body byte.
 *   A loser changes nothing.
 * - **Body.** Only an admitted transfer calls `timing.admitLongBody()`. The
 *   body is copied into the store in chunks of at most 1 MiB as it arrives;
 *   its end seals the stream (`finish`, size and digest), and a body that
 *   fails discards the upload. Every reply says `connection: close`, and a
 *   refused request's body is never read.
 * - **The socket (AC4, requester ruling M1).** `handle` marks it before any
 *   await: `active` until the transfer's reply finishes or the response
 *   closes, then `done`. Both listeners call `heldByTransfer` before any
 *   other dispatch, `checkContinue` and the model port's CONNECT included: a
 *   later request on an active socket is not dispatched; closed with the
 *   transfer, and it starts no timer and gets no 100 Continue. One on a done
 *   socket is destroyed at once. A listener refusing a transfer before
 *   `handle` (relay id, registry, admission) marks and ends the socket the
 *   same way through `closeRefusedTransfer`, body unread.
 *
 * Neither the secret nor the address id is logged or echoed; the listeners
 * mask the path to `/mcp-transfer` in every trace and record. Nothing here names a product: the store's
 * claim, by the consumer tools' `uploadRefs`, decides what is written.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import type { Socket } from "node:net";
import type { TransferCaller } from "./descriptor.ts";
import {
  MCP_TRANSFER_START_MS,
  UPLOAD_CHUNK_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  UPLOAD_MISMATCH,
  type TransferBinding,
  type TransferOwner,
  type TransferStore,
  type TransferStreamSpec,
} from "./uploads.ts";

/** The route's prefix; the rest of the path is the address id alone. */
export const MCP_TRANSFER_PREFIX = "/mcp-transfer/";
/** The most files one begin declares. */
const BEGIN_MAX_FILES = 10;
const FILE_NAME_MAX = 255;
const MIME_TYPE_MAX = 255;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ID_PATH_RE = /^\/mcp-transfer\/([0-9a-f]{32})$/;
const BEARER_RE = /^Bearer (pgt_[A-Za-z0-9_-]{43})$/;
/** How long a refused request keeps its socket after the reply. */
const REFUSED_GRACE_MS = 1_000;

const BEGIN_INVALID =
  "Files must contain 1-10 entries and total at most 104857600 bytes. Nothing was reserved.";
export const BEGIN_UNAVAILABLE =
  "Uploading is not available on this connection; nothing was uploaded.";
export const BEGIN_RELAY_TOO_OLD =
  "Uploading through this relay needs a newer relay; nothing was uploaded.";

/** The fixed texts a transfer request is answered with. */
export const TRANSFER_TEXT = {
  received:
    "Received. When every upload command has finished, call the write tool with each sourceUploadRef, fileName, size and sha256.\n",
  invalid:
    "This upload address is not valid, already used or expired; nothing was received. Start again with gateway_upload_begin.\n",
  request:
    "Send the file with the command gateway_upload_begin answered, unchanged except for the local file path; nothing was received.\n",
  method: "This upload address only accepts PUT; nothing was received.\n",
  length:
    "The file's length does not match the size declared at gateway_upload_begin, or it was not sent with that length; nothing was received. The address still works: fix the file path and run the same command again, on its own, within 120 seconds of gateway_upload_begin.\n",
  off: "Uploading is turned off for /mcp on the gateway page; nothing was received.\n",
  mismatch: `${UPLOAD_MISMATCH} The gateway discarded the upload; start again with gateway_upload_begin.\n`,
  failed:
    "The gateway could not keep this file; it discarded the upload. Start again with gateway_upload_begin.\n",
} as const;

/** A file `begin` declares; `mimeType` is an unverified hint. */
interface BeginFile {
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
}

/**
 * Whether `value` is a canonical destination name (AC1, U6): 1-255
 * characters, equal to its own trim, no control character, `/` or `\`.
 */
export function canonicalFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= FILE_NAME_MAX &&
    value === value.trim() &&
    !/[\p{Cc}/\\]/u.test(value)
  );
}

const isUploadSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= UPLOAD_MAX_BYTES;

/**
 * Validate the entire batch before reservation and retain only fixed,
 * schema-owned diagnostics. Never include a caller-supplied field value.
 */
function beginFiles(
  files: unknown,
): { files: BeginFile[] } | { error: string } {
  if (
    !Array.isArray(files) ||
    files.length < 1 ||
    files.length > BEGIN_MAX_FILES
  )
    return { error: BEGIN_INVALID };
  const valid: BeginFile[] = [];
  let total = 0;
  for (const [index, file] of files.entries()) {
    const number = index + 1;
    if (typeof file !== "object" || file === null)
      return {
        error: `File ${number} must be an object. Nothing was reserved.`,
      };
    const { fileName, size, sha256, mimeType } = file as Record<
      string,
      unknown
    >;
    if (typeof fileName !== "string")
      return {
        error: `File ${number} fileName must be a string. Nothing was reserved.`,
      };
    if (fileName.length < 1 || fileName.length > FILE_NAME_MAX)
      return {
        error: `File ${number} fileName must be 1-255 characters. Nothing was reserved.`,
      };
    if (fileName !== fileName.trim())
      return {
        error: `File ${number} fileName must not have leading or trailing whitespace. Nothing was reserved.`,
      };
    if (/[\p{Cc}]/u.test(fileName))
      return {
        error: `File ${number} fileName must not contain control characters. Nothing was reserved.`,
      };
    if (fileName.includes("/") || fileName.includes("\\"))
      return {
        error: `File ${number} fileName must not contain / or \\. Nothing was reserved.`,
      };
    if (!isUploadSize(size))
      return {
        error: `File ${number} size must be an integer from 1 to 104857600 bytes. Nothing was reserved.`,
      };
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256))
      return {
        error: `File ${number} sha256 must be 64 lowercase hexadecimal characters. Nothing was reserved.`,
      };
    if (
      mimeType !== undefined &&
      (typeof mimeType !== "string" || mimeType.length > MIME_TYPE_MAX)
    )
      return {
        error: `File ${number} mimeType must be a string of at most 255 characters. Nothing was reserved.`,
      };
    total += size;
    if (total > UPLOAD_MAX_BYTES) return { error: BEGIN_INVALID };
    valid.push({
      fileName,
      size,
      sha256,
      ...(mimeType === undefined ? {} : { mimeType }),
    });
  }
  return { files: valid };
}

/** The answered command: the secret on stdin, never curl's argv or the URL. */
export function transferCommand(secret: string, url: string): string {
  return `printf 'Authorization: Bearer %s\\n' '${secret}' | curl -q -fsS --max-redirs 0 -H @- -T <local file> '${url}'`;
}

/** One file of `begin`'s answer. */
interface BeginAnswerFile {
  sourceUploadRef: string;
  fileName: string;
  size: number;
  sha256: string;
  put: { method: "PUT"; url: string; command: string };
}

type BeginOutcome =
  | {
      ok: true;
      answer: {
        expiresInSeconds: number;
        files: BeginAnswerFile[];
        next: string;
      };
      /** The answer's flush: `false` discards the upload at once. */
      delivered(flushed: boolean): void;
    }
  | { ok: false; code: "invalid_params" | "tool_error"; message: string };

/** The listener a transfer request arrived on (D2). */
type TransferListener =
  { path: "relay"; userId: string; clientId: string } | { path: "direct" };

/** What a listener hands `handle` (milestone 2 wires both). */
export interface TransferRoute {
  listener: TransferListener;
  /**
   * The `/mcp` exposure for the address's owner, read now: the relay
   * client's policy, or the direct grant's switch, liveness and scopes;
   * undefined when that caller no longer stands.
   */
  exposed(owner: TransferOwner): ((name: string) => boolean) | undefined;
}

/** The listener's timing seam: only an admitted transfer extends its body. */
export interface TransferTiming {
  admitLongBody(): void;
}

interface Address {
  secretHash: Buffer;
  owner: TransferOwner;
  issuedAt: number;
  uploadId: string;
  ref: string;
  size: number;
}

export interface McpTransfers {
  begin(files: unknown, caller: TransferCaller | undefined): BeginOutcome;
  handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: TransferRoute,
    timing: TransferTiming,
  ): void;
  /** The live addresses; diagnostics and tests. */
  readonly addresses: number;
}

interface McpTransfersOptions {
  store: Pick<TransferStore, "open" | "take">;
  /** Whether an exposure still admits an upload tool (the host's). */
  admits(exposed: (name: string) => boolean): boolean;
  log?: (line: string) => void;
  startMs?: number;
  now?: () => number;
}

/**
 * Sockets that carried a `/mcp-transfer/` request (AC4): `active` until that
 * request's reply finished or its response closed, then `done`.
 */
const transferSockets = new WeakMap<Socket, "active" | "done">();

/**
 * A listener's first step for every request and `checkContinue` (AC4): true
 * when the request must not be dispatched. On an active transfer socket it
 * is left alone, not dispatched; closed with the transfer. On a done one the
 * socket is destroyed now.
 */
export function heldByTransfer(req: http.IncomingMessage): boolean {
  const state = transferSockets.get(req.socket);
  if (state === "done") req.socket.destroy();
  return state !== undefined;
}

/** Marks `req`'s socket `active` until `res` finishes or closes. */
function markTransferSocket(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const socket = req.socket;
  transferSockets.set(socket, "active");
  const done = () => transferSockets.set(socket, "done");
  res.once("finish", done);
  res.once("close", done);
}

/**
 * A refused request's socket goes shortly after the reply, which the client
 * reads in that grace; its body is never read. `close` follows `finish` at
 * once, so only an unfinished reply ends the socket there.
 */
function endAfterRefusal(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.once("finish", () =>
    setTimeout(() => req.socket.destroy(), REFUSED_GRACE_MS).unref(),
  );
  res.once("close", () => {
    if (!res.writableFinished) req.socket.destroy();
  });
}

/**
 * For a listener refusing a `/mcp-transfer/` request before `handle` (AC4,
 * D11): called before the refusal is written, which must say `connection:
 * close`. The socket is marked as `handle` marks it, so a later request on
 * it is not dispatched; closed with the transfer, and it ends as `handle`'s
 * refusals end it, body unread.
 */
export function closeRefusedTransfer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  markTransferSocket(req, res);
  endAfterRefusal(req, res);
}

const sameBinding = (a: TransferBinding, b: TransferBinding): boolean =>
  a.path === "relay"
    ? b.path === "relay" && a.clientId === b.clientId
    : b.path === "direct" && a.grantId === b.grantId;

const hashOf = (secret: string): Buffer =>
  createHash("sha256").update(secret).digest();

/** The request's `Authorization` header values, duplicates included. */
function authorizations(req: http.IncomingMessage): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2)
    if (req.rawHeaders[i]!.toLowerCase() === "authorization")
      values.push(req.rawHeaders[i + 1]!);
  return values;
}

export function createMcpTransfers(options: McpTransfersOptions): McpTransfers {
  const log = options.log ?? ((line: string) => console.log(`[tools] ${line}`));
  const startMs = options.startMs ?? MCP_TRANSFER_START_MS;
  const now = options.now ?? Date.now;
  const addresses = new Map<string, Address>();

  /** A reply, always closing the connection; nothing of the request. */
  const reply = (
    res: http.ServerResponse,
    status: number,
    text: string,
  ): void => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
      "cache-control": "no-store",
      connection: "close",
    });
    res.end(text);
  };

  return {
    get addresses() {
      return addresses.size;
    },

    begin(files, caller) {
      const validation = beginFiles(files);
      if ("error" in validation)
        return {
          ok: false,
          code: "invalid_params",
          message: validation.error,
        };
      const valid = validation.files;
      if (!caller)
        return { ok: false, code: "tool_error", message: BEGIN_UNAVAILABLE };
      if (caller.origin === undefined)
        return {
          ok: false,
          code: "tool_error",
          message:
            caller.binding.path === "relay"
              ? BEGIN_RELAY_TOO_OLD
              : BEGIN_UNAVAILABLE,
        };
      const owner: TransferOwner = {
        userId: caller.userId,
        binding: caller.binding,
      };
      const issued = valid.map((file) => ({
        file,
        ref: `upr_${randomBytes(16).toString("hex")}`,
        id: randomBytes(16).toString("hex"),
        secret: `pgt_${randomBytes(32).toString("base64url")}`,
      }));
      const specs: TransferStreamSpec[] = issued.map(({ file, ref }) => ({
        ref,
        fileName: file.fileName,
        size: file.size,
        sha256: file.sha256,
        ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
      }));
      const opened = options.store.open(owner, specs, () => {
        for (const { id } of issued) addresses.delete(id);
      });
      if (!opened.ok)
        return { ok: false, code: "tool_error", message: opened.message };
      const issuedAt = now();
      for (const { file, ref, id, secret } of issued)
        addresses.set(id, {
          secretHash: hashOf(secret),
          owner,
          issuedAt,
          uploadId: opened.uploadId,
          ref,
          size: file.size,
        });
      return {
        ok: true,
        answer: {
          expiresInSeconds: Math.floor(startMs / 1000),
          files: issued.map(({ file, ref, id, secret }) => {
            const url = `${caller.origin}${MCP_TRANSFER_PREFIX}${id}`;
            return {
              sourceUploadRef: ref,
              fileName: file.fileName,
              size: file.size,
              sha256: file.sha256,
              put: {
                method: "PUT" as const,
                url,
                command: transferCommand(secret, url),
              },
            };
          }),
          next: "Run each put.command on its own, not chained with other commands, replacing <local file> with the file's path. Then call the write tool once with every sourceUploadRef and its fileName, size and sha256.",
        },
        delivered: opened.delivered,
      };
    },

    handle(req, res, route, timing) {
      // Before anything can await: the listener dispatches nothing more on
      // this socket (AC4, A6's ordering note).
      markTransferSocket(req, res);
      const outcome = (word: string) =>
        log(`mcp-transfer ${route.listener.path} ${word}`);
      const refuse = (status: number, text: string, word: string): void => {
        outcome(word);
        endAfterRefusal(req, res);
        reply(res, status, text);
      };

      const url = req.url ?? "";
      if (url.includes("?")) return refuse(400, TRANSFER_TEXT.request, "query");
      const id = ID_PATH_RE.exec(url)?.[1];
      if (req.method !== "PUT")
        return refuse(405, TRANSFER_TEXT.method, "method");
      if (req.headers.origin !== undefined)
        return refuse(403, TRANSFER_TEXT.request, "origin");
      const auth = authorizations(req);
      const secret =
        auth.length === 1 ? BEARER_RE.exec(auth[0]!)?.[1] : undefined;
      if (!secret) return refuse(401, TRANSFER_TEXT.request, "authorization");
      const address = id === undefined ? undefined : addresses.get(id);
      if (!address || now() - address.issuedAt > startMs)
        return refuse(404, TRANSFER_TEXT.invalid, "unknown");
      const { listener } = route;
      const bound =
        listener.path === "relay"
          ? sameBinding(address.owner.binding, {
              path: "relay",
              clientId: listener.clientId,
            }) && listener.userId === address.owner.userId
          : address.owner.binding.path === "direct";
      if (!bound) return refuse(404, TRANSFER_TEXT.invalid, "binding");
      if (!timingSafeEqual(hashOf(secret), address.secretHash))
        return refuse(404, TRANSFER_TEXT.invalid, "secret");
      const exposed = route.exposed(address.owner);
      if (!exposed || !options.admits(exposed))
        return refuse(403, TRANSFER_TEXT.off, "off");
      const length = req.headers["content-length"];
      if (
        req.headers["transfer-encoding"] !== undefined ||
        length === undefined ||
        !/^[0-9]{1,10}$/.test(length) ||
        Number(length) !== address.size
      )
        return refuse(400, TRANSFER_TEXT.length, "length");
      // The atomic take, before any body byte: one winner (D3 step 6).
      const writer = options.store.take(address.uploadId, address.ref);
      if (!writer) return refuse(404, TRANSFER_TEXT.invalid, "taken");
      timing.admitLongBody();
      if (/100-continue/i.test(req.headers.expect ?? "")) res.writeContinue();

      let ended = false;
      const fail = (status: number, text: string, word: string): void => {
        if (ended) return;
        ended = true;
        writer.abort();
        req.off("data", onData);
        outcome(word);
        res.once("finish", () => req.socket.destroy());
        reply(res, status, text);
      };
      const onData = (chunk: Buffer): void => {
        for (
          let offset = 0;
          offset < chunk.byteLength;
          offset += UPLOAD_CHUNK_MAX_BYTES
        ) {
          const put = writer.put(
            chunk.subarray(offset, offset + UPLOAD_CHUNK_MAX_BYTES),
          );
          if (!put.ok) return fail(410, TRANSFER_TEXT.failed, "lost");
        }
      };
      req.on("data", onData);
      req.once("end", () => {
        if (ended) return;
        // A body whose connection is already gone cannot be answered, so it is
        // not sealed: Bun 1.4.2 ends a pipelined body after destroying its socket.
        if (req.socket.destroyed) return broken();
        ended = true;
        const finished = writer.finish();
        if (!finished.ok) {
          outcome(
            finished.message === UPLOAD_MISMATCH ? "mismatch" : "invalid",
          );
          return reply(
            res,
            422,
            finished.message === UPLOAD_MISMATCH
              ? TRANSFER_TEXT.mismatch
              : TRANSFER_TEXT.failed,
          );
        }
        outcome(finished.sealed ? "sealed" : "received");
        reply(res, 200, TRANSFER_TEXT.received);
      });
      // A body that stops short or errors discards the whole upload.
      const broken = () => {
        if (ended) return;
        ended = true;
        writer.abort();
        outcome("aborted");
        res.destroy();
      };
      req.once("error", broken);
      req.once("close", () => {
        if (!req.complete) broken();
      });
      // The response's close is the signal both runtimes give when the
      // connection dies before the body ends; Bun's handed sockets give no other.
      res.once("close", () => {
        if (!ended) broken();
      });
    },
  };
}
