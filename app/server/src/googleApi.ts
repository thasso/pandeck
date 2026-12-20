/**
 * The Google read core's request layer (Task-1574): every Calendar, Drive,
 * Gmail and Meet read the local tools and the edge share goes through
 * `googleGetJson` or `googleGetText` with an explicit `GoogleReadContext`,
 * and the edge's Drive download through `googleGetDriveBytes` (Task-1576).
 * The core holds no state of its own beyond what a module names: the caller
 * supplies the access token, the zone, the cache key and the policy.
 *
 * `LOCAL_POLICY` is the local tools' behavior: a `pathOrUrl` that starts
 * with `http` is fetched as given, redirects follow, bodies are read whole
 * and parsed as cast, except Drive text, which is read only up to the prefix
 * it needs, as on the edge (Task-1650); listings are unbounded, a nested
 * failure is recorded with its message, and the Drive export tries the next
 * format after any failure.
 *
 * `edgeReadPolicy` is the edge's, fresh per call (plan v03 AC1b, AC4b, AC6,
 * AC6b): requests go only to the four API bases, redirects are never
 * followed, a 2xx answer must have its endpoint's minimum shape, an answer is
 * read up to 16 MiB and Drive text only up to the prefix it needs, a call
 * sends at most 200 requests and reads at most 48 MiB, a listing reads at
 * most 50 pages and never the same page token twice, and an abort, a 401, an
 * insufficient scope or an over-limit read ends the whole call with no
 * further request.
 */
import {
  ATTACHMENT_EXTRACTION_LIMITS,
  type AttachmentExtractionLimits,
} from "./googleAttachmentRead.ts";
import {
  endpointApi,
  hasEndpointShape,
  type GoogleJsonEndpoint,
} from "./googleAnswerShapes.ts";

export type GoogleApi = "calendar" | "drive" | "gmail" | "meet";

/** The base every Google request of an API is resolved against. */
export const GOOGLE_API_BASE: Readonly<Record<GoogleApi, string>> = {
  calendar: "https://www.googleapis.com/calendar/v3/",
  drive: "https://www.googleapis.com/drive/v3/",
  gmail: "https://gmail.googleapis.com/gmail/v1/users/me/",
  meet: "https://meet.googleapis.com/v2/",
};

/** How today's local error message names an API, and how much body it quotes. */
const API_ERROR_TEXT: Readonly<
  Record<GoogleApi, { label: string; bodyChars: number }>
> = {
  calendar: { label: "Google Calendar API", bodyChars: 500 },
  drive: { label: "Google Drive API", bodyChars: 500 },
  gmail: { label: "Gmail API", bodyChars: 700 },
  meet: { label: "Google Meet API", bodyChars: 500 },
};

/** Checks one listing's page tokens; see `GoogleReadPolicy.pages`. */
interface GooglePageGuard {
  /** The token to read the next page with, after one more page was read. */
  next(token: string | undefined): string | undefined;
}

/**
 * Where a read differs between the local tools and the edge. Each core
 * call site asks the policy instead of deciding itself.
 */
export interface GoogleReadPolicy {
  /** DOCX/HTML extraction limits, the same bounded extractor in both modes. */
  readonly attachmentExtraction: AttachmentExtractionLimits;
  /** The note standing in for an attachment that is not read. */
  attachmentSkipNote(filename: string): string;
  /** The URL a request for `pathOrUrl` goes to. */
  resolveUrl(api: GoogleApi, pathOrUrl: string): string;
  /** Extra `fetch` options (the token and Accept headers are the core's). */
  readonly requestInit: Readonly<RequestInit>;
  /** Runs before each request; throws to send none. */
  beforeRequest(signal: AbortSignal | undefined): void;
  /** Requests left in this call's budget, or Infinity when unbounded. */
  requestsRemaining(): number;
  /** Sees every failed request's error, once, before it is thrown on. */
  afterFailure(err: unknown): void;
  /** Reads a 2xx JSON answer's body as text. */
  readBody(res: Response): Promise<string>;
  /**
   * Reads a non-2xx answer's body for its error reasons. The edge answers ""
   * when the body cannot be read, so the known status still classifies the
   * failure; an abort, and a too-large body of a status other than 401, are
   * thrown on.
   */
  readErrorBody(res: Response, requestSignal?: AbortSignal): Promise<string>;
  /** Reads a 2xx text answer (Drive content and export); `maxChars` is the caller's limit. */
  readText(res: Response, maxChars: number): Promise<string>;
  /** Parses a 2xx JSON answer of `endpoint`. */
  parseJson(text: string, endpoint: GoogleJsonEndpoint): unknown;
  /** A fresh guard for one paginated listing. */
  pages(): GooglePageGuard;
  /** Whether a catch that would record `err` must rethrow it instead. */
  isTerminal(err: unknown): boolean;
  /** The text a nested catch records for `err`, after its fixed prefix. */
  describeFailure(err: unknown): string;
  /** Whether an attachment's estimated JSON answer fits before fetching it. */
  attachmentFits(declaredBytes: number | null): boolean;
  /** Whether the Drive export tries the next format after `err`. */
  exportFallback(err: unknown): boolean;
}

/** Everything a core read needs from its caller. */
export interface GoogleReadContext {
  accessToken: string;
  /** IANA zone for day ranges and local times. */
  timeZone: string;
  /** Aborts every request of the call when set. */
  signal?: AbortSignal;
  /** Keys per-user caches (the Gmail labels, the Calendar zone setting). */
  cacheKey: string;
  policy: GoogleReadPolicy;
}

/** `errors.ts`'s `errorText`, repeated so the core imports nothing local. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const LOCAL_PAGES: GooglePageGuard = Object.freeze({
  next: (token: string | undefined) => token,
});

export const LOCAL_POLICY: GoogleReadPolicy = Object.freeze({
  attachmentExtraction: ATTACHMENT_EXTRACTION_LIMITS,
  attachmentSkipNote: (filename: string) =>
    `Attachment: ${filename} (not read: too large)`,
  resolveUrl: (api: GoogleApi, pathOrUrl: string) =>
    pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${GOOGLE_API_BASE[api]}${pathOrUrl.replace(/^\//, "")}`,
  requestInit: Object.freeze({}),
  beforeRequest: () => {},
  requestsRemaining: () => Infinity,
  afterFailure: () => {},
  readBody: (res: Response) => res.text(),
  readErrorBody: (res: Response) => res.text(),
  readText: (res: Response, maxChars: number) =>
    readPrefix(res, maxChars + 1, () => {}),
  parseJson: (text: string) => (text ? JSON.parse(text) : {}),
  pages: () => LOCAL_PAGES,
  isTerminal: () => false,
  describeFailure: messageOf,
  attachmentFits: () => true,
  exportFallback: () => true,
});

/**
 * A non-2xx Google answer, a 3xx included under the edge's manual redirects.
 * `message` is today's local text, which quotes the start of Google's body:
 * only the local policy shows it. The edge reads `api`, `status` and
 * `reasons`.
 */
export class GoogleHttpError extends Error {
  readonly api: GoogleApi;
  readonly status: number;
  /** `error.errors[].reason` and `error.details[].reason` from the body. */
  readonly reasons: readonly string[];

  constructor(api: GoogleApi, status: number, body: string) {
    const { label, bodyChars } = API_ERROR_TEXT[api];
    super(`${label} returned HTTP ${status}: ${body.slice(0, bodyChars)}`);
    this.api = api;
    this.status = status;
    this.reasons = errorReasons(body);
  }
}

/** A 403 that says the token lacks the scope this read needs. */
export function isInsufficientScope(err: unknown): boolean {
  return (
    err instanceof GoogleHttpError &&
    err.status === 403 &&
    err.reasons.some(
      (reason) =>
        reason === "insufficientPermissions" ||
        reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    )
  );
}

/** A 429, or a 403 whose reason is a rate limit. */
export function isRateLimited(err: unknown): boolean {
  return (
    err instanceof GoogleHttpError &&
    (err.status === 429 ||
      (err.status === 403 &&
        err.reasons.some(
          (reason) =>
            reason === "rateLimitExceeded" ||
            reason === "userRateLimitExceeded",
        )))
  );
}

/** Why the core will not read: bad input, a folder, a non-text file, a failed export. */
export type GoogleReadRefusalCode = "input" | "folder" | "not-text" | "export";

/**
 * A refusal the core raises before or instead of a read; `message` is
 * today's local text. `edgeText` is the same wording without any input, which
 * is what the edge answers for an `input` refusal.
 */
export class GoogleReadRefusal extends Error {
  readonly code: GoogleReadRefusalCode;
  readonly edgeText: string;

  constructor(
    code: GoogleReadRefusalCode,
    message: string,
    edgeText = message,
  ) {
    super(message);
    this.code = code;
    this.edgeText = edgeText;
  }
}

/** A 2xx answer the edge cannot use: not JSON, empty, or outside its shape. */
export class GoogleAnswerError extends Error {
  constructor() {
    super("Google's answer could not be read.");
  }
}

/** An answer, a call or a listing past the edge's limits. */
export class GoogleTooLargeError extends Error {
  constructor() {
    super("Google's answer was too large to read.");
  }
}

const MAX_REASONS = 8;
const MAX_REASON_CHARS = 100;

function errorReasons(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (!error || typeof error !== "object") return [];
  const reasons: string[] = [];
  for (const field of ["errors", "details"] as const) {
    const list = (error as Record<string, unknown>)[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const reason = (item as { reason?: unknown } | null)?.reason;
      if (
        typeof reason === "string" &&
        reason.length <= MAX_REASON_CHARS &&
        reasons.length < MAX_REASONS
      )
        reasons.push(reason);
    }
  }
  return reasons;
}

async function googleFetch(
  ctx: GoogleReadContext,
  api: GoogleApi,
  pathOrUrl: string,
  accept: string,
): Promise<Response> {
  ctx.policy.beforeRequest(ctx.signal);
  return fetch(ctx.policy.resolveUrl(api, pathOrUrl), {
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      Accept: accept,
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...ctx.policy.requestInit,
  });
}

/** GETs `endpoint`'s JSON answer, parsed as the policy parses it. */
export async function googleGetJson<T>(
  ctx: GoogleReadContext,
  endpoint: GoogleJsonEndpoint,
  pathOrUrl: string,
): Promise<T> {
  const api = endpointApi(endpoint);
  try {
    const res = await googleFetch(ctx, api, pathOrUrl, "application/json");
    if (!res.ok)
      throw new GoogleHttpError(
        api,
        res.status,
        await ctx.policy.readErrorBody(res, ctx.signal),
      );
    return ctx.policy.parseJson(await ctx.policy.readBody(res), endpoint) as T;
  } catch (err) {
    ctx.policy.afterFailure(err);
    throw err;
  }
}

/** GETs a text answer (Drive content or export), read as the policy reads text. */
export async function googleGetText(
  ctx: GoogleReadContext,
  api: GoogleApi,
  pathOrUrl: string,
  maxChars: number,
): Promise<string> {
  try {
    const res = await googleFetch(
      ctx,
      api,
      pathOrUrl,
      "text/plain,text/markdown,text/html,*/*",
    );
    if (!res.ok)
      throw new GoogleHttpError(
        api,
        res.status,
        await ctx.policy.readErrorBody(res),
      );
    return await ctx.policy.readText(res, maxChars);
  } catch (err) {
    ctx.policy.afterFailure(err);
    throw err;
  }
}

/** A Drive file past the download's byte limit (Task-1576 AC8b). */
export class GoogleFileTooLargeError extends Error {
  constructor() {
    super("The file is larger than the download's limit.");
  }
}

/**
 * GETs one Drive file's bytes for the edge's download (Task-1576 AC8b):
 * only under the Drive API base, one request of the call's budget, under the
 * policy's redirects. The bytes count against `maxBytes`, not the call's
 * JSON budget: a `content-length` over it is refused unread, and a body
 * that grows past it is cancelled at the chunk that crosses it.
 */
export async function googleGetDriveBytes(
  ctx: GoogleReadContext,
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  try {
    if (!ctx.policy.resolveUrl("drive", path).startsWith(GOOGLE_API_BASE.drive))
      throw new GoogleReadRefusal(
        "input",
        "That is not a Google id the gateway can read.",
      );
    const res = await googleFetch(ctx, "drive", path, "*/*");
    if (!res.ok)
      throw new GoogleHttpError(
        "drive",
        res.status,
        await ctx.policy.readErrorBody(res),
      );
    return await readBytes(res, maxBytes);
  } catch (err) {
    ctx.policy.afterFailure(err);
    throw err;
  }
}

async function readBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const length = res.headers.get("content-length")?.trim();
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new GoogleFileTooLargeError();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new GoogleFileTooLargeError();
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** One answer's limit on the edge. */
const EDGE_MAX_ANSWER_BYTES = 16 * 1024 * 1024;
/** One call's limits on the edge. */
const EDGE_MAX_CALL_REQUESTS = 200;
const EDGE_MAX_CALL_BYTES = 48 * 1024 * 1024;
/** One listing's page limit on the edge. */
export const EDGE_MAX_LIST_PAGES = 50;

function isAbort(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

/**
 * The URL for a core-built relative path, or a refusal: only a path under
 * the API's base, with no scheme, no leading slash, no backslash and no `.`
 * or `..` segment. Answer-taken names are checked by their shape first.
 */
function edgeUrl(api: GoogleApi, path: string): string {
  const base = GOOGLE_API_BASE[api];
  const pathPart = path.split("?", 1)[0] ?? "";
  if (
    !/^[A-Za-z0-9]/.test(path) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) ||
    path.includes("\\") ||
    pathPart.split("/").some((segment) => {
      const plain = segment.replace(/%2e/gi, ".");
      return plain === "." || plain === "..";
    })
  )
    throw new GoogleReadRefusal(
      "input",
      "That is not a Google id the gateway can read.",
    );
  const url = `${base}${path}`;
  const parsed = new URL(url);
  const baseUrl = new URL(base);
  if (
    parsed.origin !== baseUrl.origin ||
    !parsed.pathname.startsWith(baseUrl.pathname)
  )
    throw new GoogleReadRefusal(
      "input",
      "That is not a Google id the gateway can read.",
    );
  return url;
}

/**
 * Reads a whole body, failing past `maxBytes` (or the call's budget, which
 * `take` enforces) with the body cancelled.
 */
async function readBounded(
  res: Response,
  maxBytes: number,
  take: (bytes: number) => void,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new GoogleTooLargeError();
      take(value.byteLength);
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Reads the body's first `units` UTF-16 code units, decoding UTF-8 across
 * chunk boundaries, then cancels the rest unread. A body that ends first is
 * returned whole; a stream error before that is thrown on.
 */
async function readPrefix(
  res: Response,
  units: number,
  take: (bytes: number) => void,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      take(value.byteLength);
      text += decoder.decode(value, { stream: true });
      if (text.length >= units) {
        reader.cancel().catch(() => {});
        return text.slice(0, units);
      }
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
}

function edgePages(): GooglePageGuard {
  let pages = 0;
  const seen = new Set<string>();
  return {
    next(token) {
      pages += 1;
      if (!token) return token;
      if (pages >= EDGE_MAX_LIST_PAGES) throw new GoogleTooLargeError();
      if (seen.has(token)) throw new GoogleAnswerError();
      seen.add(token);
      return token;
    },
  };
}

/**
 * The edge's policy for one call; `describeFailure` is the edge's fixed text
 * for a nested failure, `signal` the call's.
 */
export function edgeReadPolicy(options: {
  signal: AbortSignal;
  describeFailure(err: unknown): string;
  maxRequests?: number;
}): GoogleReadPolicy {
  const { signal, maxRequests = EDGE_MAX_CALL_REQUESTS } = options;
  let requests = 0;
  let bytes = 0;
  let stopped: { err: unknown } | undefined;
  const isTerminal = (err: unknown): boolean =>
    signal.aborted ||
    isAbort(err) ||
    (err instanceof GoogleHttpError && err.status === 401) ||
    isInsufficientScope(err) ||
    err instanceof GoogleTooLargeError;
  const take = (count: number): void => {
    bytes += count;
    if (bytes > EDGE_MAX_CALL_BYTES) throw new GoogleTooLargeError();
  };
  return {
    attachmentExtraction: ATTACHMENT_EXTRACTION_LIMITS,
    attachmentSkipNote: (filename) =>
      `Attachment: ${filename} (not read through the gateway: too large)`,
    resolveUrl: edgeUrl,
    requestInit: Object.freeze({ redirect: "manual" as const }),
    beforeRequest(requestSignal) {
      if (requestSignal?.aborted) throw requestSignal.reason;
      if (signal.aborted) throw signal.reason;
      if (stopped) throw stopped.err;
      if (requests >= maxRequests) {
        const err = new GoogleTooLargeError();
        stopped = { err };
        throw err;
      }
      requests += 1;
    },
    requestsRemaining: () => maxRequests - requests,
    afterFailure(err) {
      if (!stopped && isTerminal(err)) stopped = { err };
    },
    readBody: (res) => readBounded(res, EDGE_MAX_ANSWER_BYTES, take),
    async readErrorBody(res, requestSignal) {
      try {
        return await readBounded(res, EDGE_MAX_ANSWER_BYTES, take);
      } catch (err) {
        if (signal.aborted || isAbort(err)) throw err;
        // A chain can cancel with its own reason, not an AbortError. Keep a
        // known 401, but don't turn a canceled error-body read into a row error.
        if (
          res.status !== 401 &&
          (err instanceof GoogleTooLargeError ||
            (requestSignal?.aborted && err === requestSignal.reason))
        )
          throw err;
        return "";
      }
    },
    readText: (res, maxChars) => readPrefix(res, maxChars + 1, take),
    parseJson(text, endpoint) {
      if (!text) throw new GoogleAnswerError();
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new GoogleAnswerError();
      }
      if (!hasEndpointShape(endpoint, value)) throw new GoogleAnswerError();
      return value;
    },
    attachmentFits(declaredBytes) {
      if (requests >= maxRequests) return false;
      if (declaredBytes === null) return true;
      const estimate = Math.ceil(declaredBytes / 3) * 4 + 4 * 1024;
      return (
        estimate <= EDGE_MAX_ANSWER_BYTES &&
        estimate <= EDGE_MAX_CALL_BYTES - bytes
      );
    },
    pages: edgePages,
    isTerminal,
    describeFailure: options.describeFailure,
    exportFallback: (err) =>
      err instanceof GoogleHttpError && err.status === 400,
  };
}
