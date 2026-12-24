/**
 * One file sent as a raw request body whose bytes are proven before the last
 * of them leaves (Task-1713): the Google Drive upload's session `PUT`. The
 * sibling of `atlassian/multipartUpload.ts`, which frames the same pieces as
 * `multipart/form-data`; this one sends the file's bytes alone.
 *
 * - every piece is a fresh copy of at most 1 MiB,
 *   `new Uint8Array(bytes.subarray(offset, end))`, never a view of the
 *   source, so a piece the runtime still holds after an abort never keeps
 *   the whole source alive;
 * - each piece is fed to one SHA-256 before it is enqueued, so the digest
 *   covers exactly the bytes handed to fetch. The LAST piece is enqueued only
 *   after the digest over all of them equals the approved one; otherwise the
 *   stream errors and the body never completes, so the server never receives
 *   the declared length.
 *
 * The body owns its lifecycle exactly as `MultipartUpload` does: it leaves
 * `pending` once, for `completed`, `errored` (a digest mismatch, or
 * `retire()` while pending) or `cancelled`, and drops its bytes on that move.
 * `retire()` is synchronous and state-idempotent. The caller retires the body
 * once the request has settled, on every path, and counts the upload as sent
 * only when the state is `completed`.
 *
 * Imports only `node:` modules, so the gateway edge may import it
 * (`workerBoundary.test.ts`).
 */
import { createHash, type Hash } from "node:crypto";

/** The most bytes one piece of the stream carries. */
const PIECE_BYTES = 1024 * 1024;

const RETIRED = "The upload body was retired before it was sent whole.";
const DIGEST_MISMATCH =
  "The upload's bytes do not match the approved digest; the body was not completed.";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export type VerifiedBodyState =
  "pending" | "completed" | "errored" | "cancelled";

/** A raw upload body; see the module comment. */
export class VerifiedUploadBody {
  readonly contentLength: number;
  readonly stream: ReadableStream<Uint8Array>;
  /** Aborted by `retire()`; the caller combines it with the call's own. */
  readonly signal: AbortSignal;
  #state: VerifiedBodyState = "pending";
  #bytes: Uint8Array | null;
  #hash: Hash | null = createHash("sha256");
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly #abort = new AbortController();

  constructor(bytes: Uint8Array, sha256: string) {
    if (!SHA256_HEX.test(sha256))
      throw new TypeError("VerifiedUploadBody needs a 64-hex SHA-256 digest.");
    this.#bytes = bytes;
    this.signal = this.#abort.signal;
    const total = bytes.byteLength;
    this.contentLength = total;
    let offset = 0;
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
      pull: (controller) => {
        const source = this.#bytes;
        const hash = this.#hash;
        if (this.#state !== "pending" || !source || !hash) return;
        const end = Math.min(offset + PIECE_BYTES, total);
        const piece = new Uint8Array(source.subarray(offset, end));
        offset = end;
        hash.update(piece);
        if (end < total) {
          controller.enqueue(piece);
          return;
        }
        // The last piece leaves only once every byte matched the approval.
        if (hash.digest("hex") !== sha256) {
          this.#settle("errored");
          controller.error(new Error(DIGEST_MISMATCH));
          return;
        }
        if (piece.byteLength > 0) controller.enqueue(piece);
        controller.close();
        this.#settle("completed");
      },
      cancel: () => {
        if (this.#state === "pending") this.#settle("cancelled");
      },
    });
  }

  /** `pending` until the source ends; then one terminal value, never changed. */
  get state(): VerifiedBodyState {
    return this.#state;
  }

  /**
   * Error a pending stream, abort the private signal and drop the bytes.
   * Synchronous and state-idempotent; safe on every path.
   */
  retire(): void {
    if (this.#state === "pending") {
      this.#settle("errored");
      try {
        this.#controller?.error(new Error(RETIRED));
      } catch {
        // Already closed or errored by the consumer: nothing left to stop.
      }
    }
    this.#abort.abort();
    this.#bytes = null;
    this.#controller = undefined;
  }

  #settle(state: Exclude<VerifiedBodyState, "pending">): void {
    this.#state = state;
    this.#bytes = null;
    this.#hash = null;
  }
}
