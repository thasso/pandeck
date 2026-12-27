/**
 * Internal Gmail Watch client/edge contract. No imports, upstream paths,
 * header text or token fields. A binding is a private equality pin, never
 * shown and never a credential.
 */
export const GMAIL_WATCH_TOOL = "google_gmail_read";
export const GMAIL_WATCH_MAX_MESSAGES = 1000;
export const GMAIL_WATCH_MAX_REQUEST_BYTES = 4 * 1024;
export const GMAIL_WATCH_MAX_ANSWER_BYTES = 256 * 1024;

export type GmailWatchBinding = {
  mode: "local" | "gateway";
  /** Domain-separated SHA-256, lowercase hex. */
  digest: string;
};
export type GmailWatchThread = {
  threadId: string;
  /** Canonical address; omitted for an unfiltered check or a baseline. */
  sender?: string;
};
export type GmailWatchMessage = {
  id: string;
  /** Not a draft, sent, spam or trash message, and matching the filter. */
  qualifies: boolean;
};

export type GmailWatchRequest =
  | { kind: "identity" }
  | ({ kind: "thread"; binding: GmailWatchBinding } & GmailWatchThread);

export type GmailWatchThreadResult = {
  kind: "thread";
  binding: GmailWatchBinding;
  messages: GmailWatchMessage[];
} & GmailWatchThread;
export type GmailWatchResult =
  { kind: "identity"; binding: GmailWatchBinding } | GmailWatchThreadResult;

const failures = [
  "disabled",
  "not_allowed",
  "not_connected",
  "identity_changed",
  "invalid",
  "not_found",
  "scope",
  "rejected",
  "busy",
  "rate_limited",
  "invalid_answer",
  "too_large",
  "timeout",
  "cancelled",
  "unsupported",
  "unavailable",
] as const;
export type GmailWatchFailure = (typeof failures)[number];
export type GmailWatchAnswer =
  | { ok: true; result: GmailWatchResult }
  | { ok: false; code: GmailWatchFailure; retryAfterSeconds?: number };

export const isGmailWatchId = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);

const LOCAL_ATOM = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * One ASCII dot-atom address with one `@`, at most 64 local and 254 total
 * characters and at least two DNS labels, lowercased. No trimming, quoting,
 * comments or alias expansion; plus tags and dots stay.
 */
export function canonicalGmailWatchAddress(value: string): string | undefined {
  if (value.length > 254) return undefined;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return undefined;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !local.split(".").every((p) => LOCAL_ATOM.test(p)))
    return undefined;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((label) => DNS_LABEL.test(label)))
    return undefined;
  return value.toLowerCase();
}

/**
 * Outer U+0020 spaces removed by one scan from each end, so a long inner run
 * of spaces costs one pass. No other whitespace is trimmed.
 */
export function trimGmailWatchSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) === 0x20) end--;
  return value.slice(start, end);
}

/**
 * A user-entered sender filter: any control character refuses the whole
 * value before outer spaces are trimmed, so trimming cannot hide one.
 */
export function normalizeGmailWatchSender(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 320) return undefined;
  if (/\p{Cc}/u.test(value)) return undefined;
  return canonicalGmailWatchAddress(trimGmailWatchSpaces(value));
}

export const isGmailWatchSender = (v: unknown): v is string =>
  typeof v === "string" && canonicalGmailWatchAddress(v) === v;

export function sameGmailWatchBinding(
  a: GmailWatchBinding,
  b: GmailWatchBinding,
): boolean {
  return a.mode === b.mode && a.digest === b.digest;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function only(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function isGmailWatchBinding(
  value: unknown,
): value is GmailWatchBinding {
  const r = record(value);
  return (
    !!r &&
    only(r, "mode", "digest") &&
    (r.mode === "local" || r.mode === "gateway") &&
    typeof r.digest === "string" &&
    /^[0-9a-f]{64}$/.test(r.digest)
  );
}

function isThread(r: Record<string, unknown>): boolean {
  return (
    isGmailWatchBinding(r.binding) &&
    isGmailWatchId(r.threadId) &&
    (r.sender === undefined || isGmailWatchSender(r.sender))
  );
}

export function isGmailWatchRequest(
  value: unknown,
): value is GmailWatchRequest {
  const r = record(value);
  if (!r || utf8Bytes(r) > GMAIL_WATCH_MAX_REQUEST_BYTES) return false;
  if (r.kind === "identity") return only(r, "kind");
  return (
    r.kind === "thread" &&
    only(r, "kind", "binding", "threadId", "sender") &&
    isThread(r)
  );
}

function isMessages(value: unknown): value is GmailWatchMessage[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > GMAIL_WATCH_MAX_MESSAGES
  )
    return false;
  const seen = new Set<string>();
  for (const item of value) {
    const m = record(item);
    if (
      !m ||
      !only(m, "id", "qualifies") ||
      !isGmailWatchId(m.id) ||
      typeof m.qualifies !== "boolean" ||
      seen.has(m.id)
    )
      return false;
    seen.add(m.id);
  }
  return true;
}

export function isGmailWatchAnswer(value: unknown): value is GmailWatchAnswer {
  const r = record(value);
  if (!r || utf8Bytes(r) > GMAIL_WATCH_MAX_ANSWER_BYTES) return false;
  if (r.ok === false)
    return (
      only(r, "ok", "code", "retryAfterSeconds") &&
      failures.some((code) => r.code === code) &&
      (r.retryAfterSeconds === undefined ||
        (r.code === "rate_limited" &&
          typeof r.retryAfterSeconds === "number" &&
          Number.isInteger(r.retryAfterSeconds) &&
          r.retryAfterSeconds >= 1 &&
          r.retryAfterSeconds <= 3600))
    );
  const result = record(r.result);
  if (r.ok !== true || !only(r, "ok", "result") || !result) return false;
  switch (result.kind) {
    case "identity":
      return (
        only(result, "kind", "binding") && isGmailWatchBinding(result.binding)
      );
    case "thread":
      return (
        only(result, "kind", "binding", "threadId", "sender", "messages") &&
        isThread(result) &&
        isMessages(result.messages)
      );
    default:
      return false;
  }
}

/** Whether `result` answers exactly `request`: kind, binding, thread and filter. */
export function gmailWatchAnswerCorresponds(
  request: GmailWatchRequest,
  result: GmailWatchResult,
): boolean {
  if (request.kind === "identity") return result.kind === "identity";
  return (
    result.kind === "thread" &&
    sameGmailWatchBinding(result.binding, request.binding) &&
    result.threadId === request.threadId &&
    result.sender === request.sender
  );
}
