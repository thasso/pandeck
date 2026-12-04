/**
 * The Google read core's request layer (Task-1574): every Calendar, Drive,
 * Gmail and Meet read the local tools and the edge share goes through
 * `googleGetJson` or `googleGetText` with an explicit `GoogleReadContext`.
 * The core holds no state of its own beyond what a module names: the caller
 * supplies the access token, the zone, the cache key and the policy.
 *
 * `LOCAL_POLICY` is today's local behavior exactly: a `pathOrUrl` that
 * starts with `http` is fetched as given, redirects follow, bodies are read
 * whole, a nested failure is recorded with its message, and the Drive export
 * tries the next format after any failure.
 */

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

/**
 * Where a read differs between the local tools and the edge. Each core
 * call site asks the policy instead of deciding itself.
 */
export interface GoogleReadPolicy {
  /** The URL a request for `pathOrUrl` goes to. */
  resolveUrl(api: GoogleApi, pathOrUrl: string): string;
  /** Extra `fetch` options (the token and Accept headers are the core's). */
  readonly requestInit: Readonly<RequestInit>;
  /** Reads a JSON answer's body, or an error answer's body, as text. */
  readBody(res: Response): Promise<string>;
  /** Reads a 2xx text answer (Drive content and export); `maxChars` is the caller's limit. */
  readText(res: Response, maxChars: number): Promise<string>;
  /** Whether a catch that would record `err` must rethrow it instead. */
  isTerminal(err: unknown): boolean;
  /** The text a nested catch records for `err`, after its fixed prefix. */
  describeFailure(err: unknown): string;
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
  /** Keys per-user caches (the Gmail label cache). */
  cacheKey: string;
  policy: GoogleReadPolicy;
}

/** `errors.ts`'s `errorText`, repeated so the core imports nothing local. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const LOCAL_POLICY: GoogleReadPolicy = Object.freeze({
  resolveUrl: (api: GoogleApi, pathOrUrl: string) =>
    pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${GOOGLE_API_BASE[api]}${pathOrUrl.replace(/^\//, "")}`,
  requestInit: Object.freeze({}),
  readBody: (res: Response) => res.text(),
  readText: (res: Response) => res.text(),
  isTerminal: () => false,
  describeFailure: messageOf,
  exportFallback: () => true,
});

/**
 * A non-2xx Google answer. `message` is today's local text, which quotes
 * the start of Google's body: only the local policy shows it. Not exported
 * until a policy inspects it (the edge, M3).
 */
class GoogleHttpError extends Error {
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

/** Why the core will not read: bad input, a folder, a non-text file, a failed export. */
export type GoogleReadRefusalCode = "input" | "folder" | "not-text" | "export";

/** A refusal the core raises before or instead of a read; `message` is today's local text. */
export class GoogleReadRefusal extends Error {
  readonly code: GoogleReadRefusalCode;

  constructor(code: GoogleReadRefusalCode, message: string) {
    super(message);
    this.code = code;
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
  return fetch(ctx.policy.resolveUrl(api, pathOrUrl), {
    headers: {
      Authorization: `Bearer ${ctx.accessToken}`,
      Accept: accept,
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...ctx.policy.requestInit,
  });
}

/** GETs a JSON answer; an empty 2xx body reads as `{}`. */
export async function googleGetJson<T>(
  ctx: GoogleReadContext,
  api: GoogleApi,
  pathOrUrl: string,
): Promise<T> {
  const res = await googleFetch(ctx, api, pathOrUrl, "application/json");
  const text = await ctx.policy.readBody(res);
  if (!res.ok) throw new GoogleHttpError(api, res.status, text);
  return text ? (JSON.parse(text) as T) : ({} as T);
}

/** GETs a text answer (Drive content or export), read as the policy reads text. */
export async function googleGetText(
  ctx: GoogleReadContext,
  api: GoogleApi,
  pathOrUrl: string,
  maxChars: number,
): Promise<string> {
  const res = await googleFetch(
    ctx,
    api,
    pathOrUrl,
    "text/plain,text/markdown,text/html,*/*",
  );
  if (!res.ok)
    throw new GoogleHttpError(api, res.status, await ctx.policy.readBody(res));
  return ctx.policy.readText(res, maxChars);
}
