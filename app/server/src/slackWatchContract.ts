/** Internal Slack Watch client/edge contract. No imports, upstream paths or token fields. */
export const SLACK_WATCH_PAGE_SIZE = 15;
export const SLACK_WATCH_EXCERPT_CHARS = 2000;
export const SLACK_WATCH_TOOL = "slack_thread_read";

export type SlackWatchBinding = {
  teamId: string;
  userId: string;
  source: "local-settings" | "local-env" | "gateway-oauth" | "gateway-token";
};
export type SlackWatchThread = { channelId: string; threadTs: string };
export type SlackWatchWindow = { after: string; through: string };
export type SlackWatchReply = {
  ts: string;
  userId?: string;
  /** Other Slack rows count for pagination but cannot trigger a Watch. */
  kind: "reply" | "other";
  /** Slack's edit flag; `ts` always names the original message time. */
  edited: boolean;
};
type SlackWatchPage = {
  replies: SlackWatchReply[];
  nextCursor?: string;
};

type ThreadRequest = { binding: SlackWatchBinding; thread: SlackWatchThread };
export type SlackWatchRequest =
  | { kind: "identity" }
  | ({ kind: "root" } & ThreadRequest)
  | ({
      kind: "page";
      window: SlackWatchWindow;
      cursor?: string;
    } & ThreadRequest)
  | ({ kind: "excerpt"; ts: string; userId: string } & ThreadRequest);

export type SlackWatchResult =
  | { kind: "identity"; binding: SlackWatchBinding }
  | { kind: "root" }
  | ({ kind: "page" } & SlackWatchPage)
  | { kind: "excerpt"; text: string };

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
export type SlackWatchFailure = (typeof failures)[number];
export type SlackWatchAnswer =
  | { ok: true; result: SlackWatchResult }
  | { ok: false; code: SlackWatchFailure; retryAfterSeconds?: number };

export const isSlackWatchTs = (v: unknown): v is string =>
  typeof v === "string" && /^(?:0|[1-9]\d{0,15})\.\d{6}$/.test(v);
export const isSlackWatchUser = (v: unknown): v is string =>
  typeof v === "string" && /^[UW][A-Z0-9]{2,30}$/.test(v);
export const isSlackWatchCursor = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9+/_=-]{1,512}$/.test(v);

/** Turn a server wall-clock instant into a Slack bound, never the reverse. */
export function slackWatchTsAtMs(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}000`;
}

/** Only call with validated timestamps: never round Slack's six fractional digits. */
export function compareSlackWatchTs(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export function sameSlackWatchBinding(
  a: SlackWatchBinding,
  b: SlackWatchBinding,
): boolean {
  return (
    a.teamId === b.teamId && a.userId === b.userId && a.source === b.source
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function only(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function isSlackWatchBinding(
  value: unknown,
): value is SlackWatchBinding {
  const r = record(value);
  return (
    !!r &&
    only(r, "teamId", "userId", "source") &&
    typeof r.teamId === "string" &&
    /^T[A-Z0-9]{2,30}$/.test(r.teamId) &&
    isSlackWatchUser(r.userId) &&
    (r.source === "local-settings" ||
      r.source === "local-env" ||
      r.source === "gateway-oauth" ||
      r.source === "gateway-token")
  );
}

export function isSlackWatchRequest(
  value: unknown,
): value is SlackWatchRequest {
  const r = record(value);
  if (!r) return false;
  if (r.kind === "identity") return only(r, "kind");
  const target = record(r.thread);
  if (
    !isSlackWatchBinding(r.binding) ||
    !target ||
    !only(target, "channelId", "threadTs") ||
    typeof target.channelId !== "string" ||
    !/^[CGD][A-Z0-9]{2,30}$/.test(target.channelId) ||
    !isSlackWatchTs(target.threadTs)
  )
    return false;
  switch (r.kind) {
    case "root":
      return only(r, "kind", "binding", "thread");
    case "page": {
      const w = record(r.window);
      return (
        only(r, "kind", "binding", "thread", "window", "cursor") &&
        !!w &&
        only(w, "after", "through") &&
        isSlackWatchTs(w.after) &&
        isSlackWatchTs(w.through) &&
        compareSlackWatchTs(w.after, w.through) < 0 &&
        (r.cursor === undefined || isSlackWatchCursor(r.cursor))
      );
    }
    case "excerpt":
      return (
        only(r, "kind", "binding", "thread", "ts", "userId") &&
        isSlackWatchUser(r.userId) &&
        isSlackWatchTs(r.ts) &&
        compareSlackWatchTs(r.ts, target.threadTs) > 0
      );
    default:
      return false;
  }
}

function isReply(value: unknown): value is SlackWatchReply {
  const r = record(value);
  return (
    !!r &&
    only(r, "ts", "userId", "kind", "edited") &&
    isSlackWatchTs(r.ts) &&
    (r.userId === undefined || isSlackWatchUser(r.userId)) &&
    (r.kind === "other" ||
      (r.kind === "reply" && isSlackWatchUser(r.userId))) &&
    typeof r.edited === "boolean"
  );
}

export function isSlackWatchAnswer(value: unknown): value is SlackWatchAnswer {
  const r = record(value);
  if (!r) return false;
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
        only(result, "kind", "binding") && isSlackWatchBinding(result.binding)
      );
    case "root":
      return only(result, "kind");
    case "page":
      return (
        only(result, "kind", "replies", "nextCursor") &&
        Array.isArray(result.replies) &&
        result.replies.length <= SLACK_WATCH_PAGE_SIZE &&
        result.replies.every(isReply) &&
        (result.nextCursor === undefined ||
          isSlackWatchCursor(result.nextCursor))
      );
    case "excerpt":
      return (
        only(result, "kind", "text") &&
        typeof result.text === "string" &&
        result.text.length <= SLACK_WATCH_EXCERPT_CHARS
      );
    default:
      return false;
  }
}
