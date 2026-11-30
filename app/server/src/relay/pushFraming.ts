/**
 * The relay's copy of `gateway/gitPushFraming.ts` (Task-1447 M3): HTTP/1.1
 * heads and body framing for the git push tunnel. The relay imports only
 * `node:` and `relay/` (`workerBoundary.test.ts`), so it keeps this copy;
 * `pushFraming.test.ts` pins every line below this comment to the edge's
 * file and runs the same tables through both.
 *
 * The tunnel uses it in three places only: the request head (bounds and
 * smuggling rules), the edge's status line for the observation, and the
 * request's message end while a relay-local answer drains. On the
 * forwarding path no tracker runs: the bytes pass as they are. Where a
 * comment below says a head past its bounds closes unanswered (the edge's
 * rule), the relay answers its local 400 instead (plan v04 §2.8b). The
 * relay builds trackers only with `trailers: false`, where `pending` stays
 * within `MAX_PENDING` and a trailer field fails the tracker; `trailers:
 * true` is the edge's response option and kept only to keep the copy whole.
 *
 * A tracker only observes: it reads chunk-size lines and counts, and never
 * copies, buffers or changes body bytes. Its state is a few integers and at
 * most one partial chunk-size or trailer line.
 */
/** A request head's bounds: past either, the connection closes unanswered. */
export const HEAD_MAX_BYTES = 16 * 1024;
export const HEAD_MAX_LINES = 100;
/** A response head's bound; larger is a bad upstream. */
export const RESPONSE_HEAD_MAX_BYTES = 64 * 1024;
/** A chunk-size line, extensions included, and its hex digits. */
const SIZE_LINE_MAX = 4096;
const SIZE_DIGITS_MAX = 16;
/**
 * The most a request's `pending` can reach: the last-chunk line (with its
 * LF) and one partial trailer line, the first trailer byte past which fails.
 */
export const MAX_PENDING = 2 * SIZE_LINE_MAX + 1;

const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQUEST_LINE_RE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+) (\/[^ ]*) HTTP\/1\.1$/;
const STATUS_LINE_RE = /^HTTP\/1\.1 ([1-9][0-9]{2})(?: [^\r\n]*)?$/;
const SIZE_LINE_RE = /^([0-9A-Fa-f]+)[ \t]*(?:;.*)?$/;
const LENGTH_RE = /^[0-9]{1,15}$/;
const CRLF2 = Buffer.from("\r\n\r\n");

export type HeadParse<T> =
  | { state: "partial" }
  | { state: "over" }
  | { state: "bad" }
  | ({ state: "done"; end: number } & T);

export interface RequestHead {
  method: string;
  target: string;
  /** Names as received, values without surrounding whitespace. */
  rawHeaders: string[];
}

export interface ResponseHead {
  status: number;
  rawHeaders: string[];
}

/** The head's lines, or the parse state that stops it. */
function headLines(
  buf: Buffer,
  maxBytes: number,
  maxLines: number,
): string[] | { state: "partial" | "over" } {
  const at = buf.indexOf(CRLF2);
  if (at < 0) {
    if (buf.length >= maxBytes) return { state: "over" };
    let lines = 0;
    for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1))
      if (++lines > maxLines + 1) return { state: "over" };
    return { state: "partial" };
  }
  if (at + CRLF2.length > maxBytes) return { state: "over" };
  const lines = buf.toString("latin1", 0, at).split("\r\n");
  return lines.length - 1 > maxLines ? { state: "over" } : lines;
}

/** Header lines into raw pairs, or undefined for obs-fold or a bad field. */
function headerPairs(lines: readonly string[]): string[] | undefined {
  const pairs: string[] = [];
  for (const line of lines) {
    if (line.startsWith(" ") || line.startsWith("\t")) return undefined;
    if (/[\r\n\0]/.test(line)) return undefined;
    const colon = line.indexOf(":");
    if (colon <= 0) return undefined;
    const name = line.slice(0, colon);
    if (!TOKEN_RE.test(name)) return undefined;
    pairs.push(name, line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, ""));
  }
  return pairs;
}

/**
 * A request head from the bytes so far: `over` past 16 KiB or 100 header
 * lines, `bad` for anything but `HTTP/1.1` with an origin-form target and
 * token-named fields without CR, LF, NUL or obs-fold. `end` is the offset of
 * the first body byte.
 */
export function parseRequestHead(buf: Buffer): HeadParse<RequestHead> {
  const lines = headLines(buf, HEAD_MAX_BYTES, HEAD_MAX_LINES);
  if (!Array.isArray(lines)) return lines;
  const line = REQUEST_LINE_RE.exec(lines[0]!);
  const rawHeaders = line ? headerPairs(lines.slice(1)) : undefined;
  if (!line || !rawHeaders) return { state: "bad" };
  return {
    state: "done",
    end: buf.indexOf(CRLF2) + CRLF2.length,
    method: line[1]!,
    target: line[2]!,
    rawHeaders,
  };
}

/** A response head from the bytes so far, bounded at 64 KiB. */
export function parseResponseHead(buf: Buffer): HeadParse<ResponseHead> {
  const lines = headLines(buf, RESPONSE_HEAD_MAX_BYTES, Infinity);
  if (!Array.isArray(lines)) return lines;
  const line = STATUS_LINE_RE.exec(lines[0]!);
  const rawHeaders = line ? headerPairs(lines.slice(1)) : undefined;
  if (!line || !rawHeaders) return { state: "bad" };
  return {
    state: "done",
    end: buf.indexOf(CRLF2) + CRLF2.length,
    status: Number(line[1]),
    rawHeaders,
  };
}

/** Every value of a field, by its lower-case name. */
export function headerValues(
  rawHeaders: readonly string[],
  name: string,
): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2)
    if (rawHeaders[i]!.toLowerCase() === name) values.push(rawHeaders[i + 1]!);
  return values;
}

export type Framing =
  { kind: "chunked" } | { kind: "length"; length: number } | { kind: "close" };

/**
 * A request's framing, or undefined (`bad-request`): more than one
 * `Content-Length`, both framings, a `Transfer-Encoding` other than exactly
 * `chunked`, a length that is not 1-15 digits, or a GET with a body.
 */
export function requestFraming(
  method: string,
  rawHeaders: readonly string[],
): Exclude<Framing, { kind: "close" }> | undefined {
  const lengths = headerValues(rawHeaders, "content-length");
  const codings = headerValues(rawHeaders, "transfer-encoding");
  if (lengths.length > 1 || codings.length > 1) return undefined;
  if (lengths.length && codings.length) return undefined;
  if (codings.length) {
    if (codings[0]!.toLowerCase() !== "chunked" || method === "GET")
      return undefined;
    return { kind: "chunked" };
  }
  if (!lengths.length) return { kind: "length", length: 0 };
  if (!LENGTH_RE.test(lengths[0]!)) return undefined;
  const length = Number(lengths[0]);
  return method === "GET" && length > 0
    ? undefined
    : { kind: "length", length };
}

/**
 * A final response's framing, or undefined for a bad upstream: 204 and 304
 * are bodiless whatever their fields say; then `chunked`, a single length,
 * else close-delimited (no framing field, or a coding that is not chunked).
 */
export function responseFraming(
  status: number,
  rawHeaders: readonly string[],
): Framing | undefined {
  if (status === 204 || status === 304) return { kind: "length", length: 0 };
  const codings = headerValues(rawHeaders, "transfer-encoding");
  if (codings.length)
    return codings.length === 1 && codings[0]!.toLowerCase() === "chunked"
      ? { kind: "chunked" }
      : { kind: "close" };
  const lengths = new Set(headerValues(rawHeaders, "content-length"));
  if (lengths.size > 1) return undefined;
  const [length] = lengths;
  if (length === undefined) return { kind: "close" };
  return LENGTH_RE.test(length)
    ? { kind: "length", length: Number(length) }
    : undefined;
}

type TrackerError = "size-line" | "trailer" | "framing";

/** Finds a body's end in the raw bytes fed to it, chunk by chunk. */
export interface BodyTracker {
  /**
   * Observes `chunk` (never kept or changed): the offset just past the
   * message's end when it ends in this chunk, else -1. Once done or failed,
   * every chunk is past the end: 0.
   */
  feed(chunk: Buffer): number;
  /** Body payload seen, framing excluded. */
  readonly payload: number;
  /**
   * The trailing bytes fed so far that no validated framing unit covers
   * yet: a partial size line, the CR after a chunk's data, or the
   * last-chunk and its trailer section until the empty line ends it. Never
   * DATA bytes; 0 once done. Bounded by `MAX_PENDING` without trailers.
   */
  readonly pending: number;
  readonly done: boolean;
  readonly error: TrackerError | undefined;
}

/** The chunked tracker's states. */
const SIZE = 0;
const DATA = 1;
const DATA_CR = 2;
const DATA_LF = 3;
const TRAILER = 4;

/**
 * A chunked body: size lines of at most 4 KiB and 16 hex digits, extensions
 * allowed, CRLF after each chunk's data, and the last-chunk's trailer
 * section. Trailer fields are an error unless `trailers` allows them (a
 * response's are passed through).
 */
function chunkedTracker(trailers: boolean): BodyTracker {
  let state: number = SIZE;
  /** The partial size or trailer line, at most 4 KiB. */
  let line = "";
  let remaining = 0;
  let payload = 0;
  let pending = 0;
  let done = false;
  let error: TrackerError | undefined;
  const fail = (why: TrackerError): number => {
    error = why;
    return 0;
  };
  return {
    get payload() {
      return payload;
    },
    get pending() {
      return pending;
    },
    get done() {
      return done;
    },
    get error() {
      return error;
    },
    feed(chunk) {
      if (done || error) return 0;
      let i = 0;
      while (i < chunk.length) {
        if (state === DATA) {
          const take = Math.min(remaining, chunk.length - i);
          i += take;
          remaining -= take;
          payload += take;
          if (remaining === 0) state = DATA_CR;
          continue;
        }
        const byte = chunk[i++]!;
        pending += 1;
        if (state === DATA_CR) {
          if (byte !== 13) return fail("framing");
          state = DATA_LF;
          continue;
        }
        if (state === DATA_LF) {
          if (byte !== 10) return fail("framing");
          // The CRLF after a chunk's data is a whole unit.
          pending = 0;
          state = SIZE;
          continue;
        }
        // A size or trailer line, up to its LF.
        if (byte !== 10) {
          if (line.length >= SIZE_LINE_MAX) return fail("size-line");
          line += String.fromCharCode(byte);
          continue;
        }
        if (!line.endsWith("\r")) return fail("framing");
        const text = line.slice(0, -1);
        line = "";
        if (state === TRAILER) {
          if (text === "") {
            done = true;
            pending = 0;
            return i;
          }
          if (!trailers) return fail("trailer");
          continue;
        }
        const size = SIZE_LINE_RE.exec(text);
        if (!size || size[1]!.length > SIZE_DIGITS_MAX)
          return fail("size-line");
        remaining = Number.parseInt(size[1]!, 16);
        // A data chunk's size line is whole; the last-chunk's waits for the
        // end of its trailer section.
        if (remaining > 0) pending = 0;
        state = remaining === 0 ? TRAILER : DATA;
      }
      return -1;
    },
  };
}

function lengthTracker(length: number): BodyTracker {
  let remaining = length;
  return {
    get payload() {
      return length - remaining;
    },
    get done() {
      return remaining === 0;
    },
    pending: 0,
    error: undefined,
    feed(chunk) {
      if (remaining === 0) return 0;
      const take = Math.min(remaining, chunk.length);
      remaining -= take;
      return remaining === 0 ? take : -1;
    },
  };
}

/** A close-delimited body: never done by its bytes; its end is EOF. */
function closeTracker(): BodyTracker {
  let payload = 0;
  return {
    get payload() {
      return payload;
    },
    done: false,
    pending: 0,
    error: undefined,
    feed(chunk) {
      payload += chunk.length;
      return -1;
    },
  };
}

/** The tracker for a framing; `trailers` only for chunked responses. */
export function bodyTracker(
  framing: Framing,
  options: { trailers: boolean },
): BodyTracker {
  if (framing.kind === "chunked") return chunkedTracker(options.trailers);
  if (framing.kind === "length") return lengthTracker(framing.length);
  return closeTracker();
}
