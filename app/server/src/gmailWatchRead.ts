/**
 * Exact read-only Gmail metadata operations shared by the app and the edge,
 * with no server state. One fixed origin, two GETs (profile, thread
 * metadata), bounded bodies, fixed failure texts. No Subject, body or
 * attachment is requested, and no header value leaves this module.
 */
import { createHash } from "node:crypto";
import { credentialForms, credentialMatcher } from "./credentialEcho.ts";
import {
  canonicalGmailWatchAddress,
  GMAIL_WATCH_MAX_MESSAGES,
  isGmailWatchId,
  isGmailWatchRequest,
  sameGmailWatchBinding,
  trimGmailWatchSpaces,
  type GmailWatchBinding,
  type GmailWatchFailure,
  type GmailWatchMessage,
  type GmailWatchRequest,
  type GmailWatchThreadResult,
} from "./gmailWatchContract.ts";

const GMAIL_ORIGIN = "https://gmail.googleapis.com";
const GMAIL_USER = `${GMAIL_ORIGIN}/gmail/v1/users/me`;
const GMAIL_WATCH_THREAD_BYTES = 2 * 1024 * 1024;
const GMAIL_WATCH_PROFILE_BYTES = 16 * 1024;
const ERROR_BYTES = 16 * 1024;
const MAX_FROM_CHARS = 2048;
const MAX_LABEL_CHARS = 256;
const EXCLUDED_LABELS = new Set(["DRAFT", "SENT", "SPAM", "TRASH"]);
const SCOPE_REASONS = new Set([
  "insufficientPermissions",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
]);
const LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
  "RATE_LIMIT_EXCEEDED",
]);

const messages: Record<GmailWatchFailure, string> = {
  disabled: "Enable Google in Settings to use Gmail Watches.",
  not_allowed: "The gateway does not allow Gmail reads for this user.",
  not_connected: "Connect Google with Gmail access to use Gmail Watches.",
  identity_changed:
    "The Google account or its connection changed. Restore the Watch's connection or create a new Watch.",
  invalid: "Choose an exact Gmail thread ID and an optional single address.",
  not_found: "Gmail could not find this thread for the connected account.",
  scope: "The Google connection lacks the Gmail access this read needs.",
  rejected: "Google rejected the credential. Connect Google again.",
  busy: "Too many Gmail Watch reads are running. Try again shortly.",
  rate_limited: "Gmail rate limited the thread read. Try again later.",
  invalid_answer: "Gmail did not return a verifiable thread answer.",
  too_large: "Gmail's answer is too large to check safely.",
  timeout: "The Gmail Watch read timed out. Try again later.",
  cancelled: "The Gmail Watch read was cancelled.",
  unsupported: "Update the credential gateway to use Gmail Watches.",
  unavailable:
    "Couldn't read Gmail for this Watch. Check the connection and try again.",
};

export class GmailWatchError extends Error {
  constructor(
    readonly code: GmailWatchFailure,
    readonly retryAfterSeconds?: number,
  ) {
    super(messages[code]);
  }
}

/** Any failure as a fixed code; unknown errors never pass their text. */
export function gmailWatchFailure(error: unknown): GmailWatchError {
  return error instanceof GmailWatchError
    ? error
    : new GmailWatchError("unavailable");
}

function digest(domain: string, parts: readonly string[]): string {
  const hash = createHash("sha256").update(domain);
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.byteLength);
    hash.update(length).update(bytes);
  }
  return hash.digest("hex");
}

/**
 * The local pin: OAuth client, refresh grant and the profile address the
 * same bearer just proved. Equality only; a replaced grant never matches.
 */
export function localGmailWatchBinding(pin: {
  clientId: string;
  refreshToken: string;
  email: string;
}): GmailWatchBinding {
  return {
    mode: "local",
    digest: digest("pandeck/gmail-watch/local/v1", [
      pin.clientId,
      pin.refreshToken,
      pin.email,
    ]),
  };
}

/** The gateway pin: the vault view's OIDC subject, never its display email. */
export function gatewayGmailWatchBinding(subject: string): GmailWatchBinding {
  return {
    mode: "gateway",
    digest: digest("pandeck/gmail-watch/gateway/v1", [subject]),
  };
}

function noEcho<T>(token: string, value: T): T {
  if (credentialMatcher(credentialForms(token)).holds(JSON.stringify(value)))
    throw new GmailWatchError("invalid_answer");
  return value;
}

function cancelBody(res: Response): void {
  res.body?.cancel().catch(() => {});
}

function retryAfterOf(value: string | null): number | undefined {
  if (!value || !/^\d{1,9}$/.test(value.trim())) return undefined;
  return Math.min(3600, Math.max(1, Number(value.trim())));
}

function reasonsOf(text: string): Set<string> {
  const reasons = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return reasons;
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (!error || typeof error !== "object") return reasons;
  for (const field of ["errors", "details"]) {
    const list = (error as Record<string, unknown>)[field];
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 8)) {
      const reason = (item as { reason?: unknown } | null)?.reason;
      if (typeof reason === "string" && reason.length <= 100)
        reasons.add(reason);
    }
  }
  return reasons;
}

/** Reads a body to `max` decoded bytes; the signal ends a pending read. */
async function readBounded(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<string> {
  const declared = res.headers.get("content-length");
  if (
    !res.headers.get("content-encoding") &&
    declared &&
    /^\d+$/.test(declared) &&
    Number(declared) > max
  ) {
    cancelBody(res);
    throw new GmailWatchError("too_large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const stop = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new GmailWatchError("too_large");
      chunks.push(value);
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new GmailWatchError("invalid_answer");
  }
}

async function gmailGet(
  url: string,
  token: string,
  signal: AbortSignal,
  max: number,
): Promise<unknown> {
  signal.throwIfAborted();
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "manual",
    signal,
  });
  let origin = GMAIL_ORIGIN;
  try {
    if (res.url) origin = new URL(res.url).origin;
  } catch {
    origin = "";
  }
  if (res.status !== 200 || res.redirected || origin !== GMAIL_ORIGIN) {
    const status = res.status;
    if (status === 200 || status < 400) {
      cancelBody(res);
      throw new GmailWatchError("invalid_answer");
    }
    if (status === 429) {
      cancelBody(res);
      throw new GmailWatchError(
        "rate_limited",
        retryAfterOf(res.headers.get("retry-after")),
      );
    }
    if (status === 403) {
      const reasons = reasonsOf(
        await readBounded(res, ERROR_BYTES, signal).catch((error: unknown) => {
          if (signal.aborted) throw error;
          return "";
        }),
      );
      if ([...reasons].some((reason) => LIMIT_REASONS.has(reason)))
        throw new GmailWatchError(
          "rate_limited",
          retryAfterOf(res.headers.get("retry-after")),
        );
      throw new GmailWatchError(
        [...reasons].some((reason) => SCOPE_REASONS.has(reason))
          ? "scope"
          : "unavailable",
      );
    }
    cancelBody(res);
    if (status === 401) throw new GmailWatchError("rejected");
    // Gmail answers 400 for an id it cannot parse.
    if (status === 404 || status === 400)
      throw new GmailWatchError("not_found");
    throw new GmailWatchError("unavailable");
  }
  const text = await readBounded(res, max, signal);
  try {
    return JSON.parse(text);
  } catch {
    throw new GmailWatchError("invalid_answer");
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new GmailWatchError("invalid_answer");
  return value as Record<string, unknown>;
}

/**
 * The single mailbox a From header names, lowercased, or undefined for a
 * missing, list, unsupported or injected value. A bare address, or one
 * trailing angle address after an optional plain or quoted display name.
 * A matching filter, never proof of identity. Linear, bounded.
 */
export function parseGmailWatchFrom(value: string): string | undefined {
  if (value.length > MAX_FROM_CHARS || /\p{Cc}/u.test(value)) return undefined;
  const text = trimGmailWatchSpaces(value);
  const open = text.indexOf("<");
  if (open < 0)
    return text.includes(">") ? undefined : canonicalGmailWatchAddress(text);
  if (!text.endsWith(">")) return undefined;
  let start = open;
  if (text.startsWith('"')) {
    let i = 1;
    for (; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    if (i >= text.length) return undefined;
    i++;
    while (text[i] === " ") i++;
    if (text[i] !== "<") return undefined;
    start = i;
  } else if (/["<>,;:@\\()[\]]/.test(text.slice(0, open))) return undefined;
  const inner = text.slice(start + 1, -1);
  if (/[<>]/.test(inner)) return undefined;
  return canonicalGmailWatchAddress(inner);
}

/**
 * Gmail's label vocabulary is open, so any label ID is accepted except an
 * empty, overlong, padded or blank one, or one with a control character.
 */
const isLabelId = (item: unknown): item is string =>
  typeof item === "string" &&
  item.length >= 1 &&
  item.length <= MAX_LABEL_CHARS &&
  !/\p{Cc}/u.test(item) &&
  !/^\s|\s$/u.test(item);

function labelIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isLabelId))
    throw new GmailWatchError("invalid_answer");
  return value as string[];
}

function headersOf(message: Record<string, unknown>) {
  if (message.payload === undefined) return [];
  const payload = object(message.payload);
  if (payload.headers === undefined) return [];
  if (!Array.isArray(payload.headers))
    throw new GmailWatchError("invalid_answer");
  return payload.headers.map((item) => {
    const header = object(item);
    if (typeof header.name !== "string" || typeof header.value !== "string")
      throw new GmailWatchError("invalid_answer");
    return { name: header.name, value: header.value };
  });
}

function classify(
  json: unknown,
  threadId: string,
  sender: string | undefined,
): GmailWatchMessage[] {
  const thread = object(json);
  if (thread.id !== threadId || thread.nextPageToken !== undefined)
    throw new GmailWatchError("invalid_answer");
  const rows = thread.messages;
  if (!Array.isArray(rows) || rows.length < 1)
    throw new GmailWatchError("invalid_answer");
  if (rows.length > GMAIL_WATCH_MAX_MESSAGES)
    throw new GmailWatchError("too_large");
  const seen = new Set<string>();
  return rows.map((row) => {
    const message = object(row);
    if (
      !isGmailWatchId(message.id) ||
      seen.has(message.id) ||
      (message.threadId !== undefined && message.threadId !== threadId)
    )
      throw new GmailWatchError("invalid_answer");
    seen.add(message.id);
    const excluded = labelIds(message.labelIds).some((label) =>
      EXCLUDED_LABELS.has(label),
    );
    const headers = headersOf(message);
    let matches = true;
    if (sender !== undefined) {
      const from = headers.filter(
        (header) => header.name.toLowerCase() === "from",
      );
      const [only] = from;
      matches =
        from.length === 1 &&
        !!only &&
        parseGmailWatchFrom(only.value) === sender;
    }
    return { id: message.id, qualifies: !excluded && matches };
  });
}

/** The mailbox the bearer reads, from Gmail's own profile, lowercased. */
export async function readGmailWatchProfile(
  token: string,
  signal: AbortSignal,
): Promise<string> {
  const profile = object(
    await gmailGet(
      `${GMAIL_USER}/profile`,
      token,
      signal,
      GMAIL_WATCH_PROFILE_BYTES,
    ),
  );
  const email =
    typeof profile.emailAddress === "string"
      ? canonicalGmailWatchAddress(profile.emailAddress)
      : undefined;
  if (!email) throw new GmailWatchError("invalid_answer");
  return email;
}

/**
 * One thread metadata GET under a binding the trusted caller proved, not
 * one taken from input. Only `From` is selected for a filtered check; other
 * checks select only `Date`, which is discarded, so Gmail never sends every
 * header.
 */
export async function readGmailWatchThread(
  request: Extract<GmailWatchRequest, { kind: "thread" }>,
  binding: GmailWatchBinding,
  token: string,
  signal: AbortSignal,
): Promise<GmailWatchThreadResult> {
  if (!isGmailWatchRequest(request) || request.kind !== "thread")
    throw new GmailWatchError("invalid");
  if (!sameGmailWatchBinding(binding, request.binding))
    throw new GmailWatchError("identity_changed");
  const { threadId, sender } = request;
  const params = new URLSearchParams({
    format: "metadata",
    metadataHeaders: sender === undefined ? "Date" : "From",
  });
  const json = await gmailGet(
    `${GMAIL_USER}/threads/${encodeURIComponent(threadId)}?${params}`,
    token,
    signal,
    GMAIL_WATCH_THREAD_BYTES,
  );
  return noEcho(token, {
    kind: "thread",
    binding: { ...binding },
    threadId,
    ...(sender === undefined ? {} : { sender }),
    messages: classify(json, threadId, sender),
  });
}
