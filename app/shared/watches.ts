export interface JiraWatchSource {
  kind: "jiraComment";
  site: string;
  issueKey: string;
  issueId: string;
  authorAccountId?: string;
  start: { kind: "now" } | { kind: "afterComment"; commentId: string };
}

export interface SlackThreadWatchSource {
  kind: "slackThreadReply";
  channelId: string;
  threadTs: string;
  actorUserId?: string;
  start: { kind: "now" } | { kind: "afterRoot" };
}

/** Slack conversation, user and timestamp IDs exactly as Watches accept them. */
export const SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]{2,30}$/;
export const SLACK_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
export const SLACK_TS = /^(?:0|[1-9]\d{0,15})\.\d{6}$/;

export interface SlackReplyRef {
  kind: "slackThreadReply";
  channelId: string;
  threadTs: string;
  ts: string;
  userId: string;
}

/** Links use only validated locators, including for origins read from imported logs. */
export function slackThreadHref(
  channelId: unknown,
  threadTs: unknown,
  replyTs?: unknown,
): string | undefined {
  const ts = (v: unknown): v is string =>
    typeof v === "string" && SLACK_TS.test(v);
  if (
    typeof channelId !== "string" ||
    !SLACK_CHANNEL_ID.test(channelId) ||
    !ts(threadTs)
  )
    return;
  const path = `https://app.slack.com/archives/${channelId}/p`;
  if (replyTs === undefined) return path + threadTs.replace(".", "");
  if (
    !ts(replyTs) ||
    replyTs.length < threadTs.length ||
    (replyTs.length === threadTs.length && replyTs <= threadTs)
  )
    return;
  return `${path}${replyTs.replace(".", "")}?thread_ts=${threadTs}&cid=${channelId}`;
}

export interface JiraCommentRef {
  kind: "jiraComment";
  site: string;
  issueKey: string;
  issueId: string;
  commentId: string;
  createdAtMs: number;
}

export function jiraCommentHref(ref: JiraCommentRef): string | undefined {
  // Transcript origins can come from older logs or an imported session.
  if (!ref || ref.kind !== "jiraComment") return;
  const issue = jiraIssueHref(ref.site, ref.issueKey);
  if (!issue || !/^[1-9]\d{0,31}$/.test(ref.commentId)) return;
  return `${issue}?focusedCommentId=${ref.commentId}`;
}

/** Which item of which approval card posted the comment a Watch starts after. */
export interface WatchPostedComment {
  approvalId: string;
  /** Zero-based index in the approval card's original item order. */
  itemIndex: number;
}

/**
 * A configured Jira host as a Watch names its site: the bare HTTPS host,
 * with a port when it has one. Undefined for anything else.
 */
export function jiraSiteOf(host: string | undefined): string | undefined {
  if (!host) return;
  let url: URL;
  try {
    url = new URL(host.includes("://") ? host : `https://${host}`);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(url.host)
  )
    return;
  return url.host;
}

/** One person a Watch author search found: never an email or avatar. */
export interface JiraUserOption {
  accountId: string;
  displayName: string;
  active: boolean;
}

/** `GET /api/jira/users`: whom Jira found, on which site. */
export interface JiraUserSearchResponse {
  site: string;
  users: JiraUserOption[];
}

/** The issue's Jira page, only for a plain host and an ordinary issue key. */
export function jiraIssueHref(
  site: string,
  issueKey: string,
): string | undefined {
  if (!/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(site)) return;
  if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issueKey)) return;
  return `https://${site}/browse/${issueKey}`;
}

/** The Jira branch retains the format of persisted batches and app-log origins. */
export type WatchEventRefs =
  | { comments: JiraCommentRef[]; replies?: never }
  | { replies: SlackReplyRef[]; comments?: never };

export type WatchMatchBatch = WatchEventRefs & {
  id: string;
  count: number;
  matchedAtMs: number;
};

/** A batch's latest delivery outcome. */
export interface WatchDelivery {
  state:
    | "pending"
    | "delivering"
    | "delivered"
    | "interrupted"
    | "failed"
    | "uncertain"
    | "expired";
  atMs: number;
  detail?: string;
}

/**
 * The `watches` topic item (`docs/watches.md`): what the page, the inspector
 * and the session header read. It names the issue but carries no prompt,
 * author filter or start anchor; those are the detail read.
 */
export interface WatchSummary {
  id: string;
  sessionId: string;
  name: string;
  source:
    | Pick<JiraWatchSource, "kind" | "site" | "issueKey" | "issueId">
    | Pick<SlackThreadWatchSource, "kind" | "channelId" | "threadTs">;
  frequency: "once" | "continuous";
  state: "active" | "paused" | "completed" | "expired";
  expiresAtMs?: number;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: WatchMatchBatch;
  delivery?: WatchDelivery;
}

/** One match batch and the outcome it reached, newest first in a detail. */
export type WatchHistoryEntry = WatchMatchBatch & { delivery?: WatchDelivery };

/** One Watch's on-demand detail: its full definition and bounded history. */
export interface WatchDetail {
  id: string;
  /**
   * The definition edit this reflects; an update must name it. The settings
   * below are all as of this version, so an edit form builds on this read
   * alone, never on a summary that may be older or newer.
   */
  version: number;
  name: string;
  frequency: WatchSummary["frequency"];
  expiresAtMs?: number;
  source: JiraWatchSource | SlackThreadWatchSource;
  prompt: string;
  history: WatchHistoryEntry[];
}

/** The fields an update may change. `null` clears the expiry. */
export interface WatchEdit {
  name?: string;
  prompt?: string;
  frequency?: WatchSummary["frequency"];
  expiresAtMs?: number | null;
}

/** What every create sets, whichever source it watches. */
interface WatchCreateSettings {
  kind: "create";
  sessionId: string;
  name: string;
  frequency: WatchSummary["frequency"];
  expiresAtMs?: number;
  prompt: string;
}

/** A Jira comment Watch. It names no `source`, unlike every other kind. */
export interface JiraWatchCreate extends WatchCreateSettings {
  source?: never;
  issueKey: string;
  authorAccountId?: string;
  afterCommentId?: string;
  /**
   * The Jira site the form's issue, author and starting point were chosen
   * on; the server refuses the create when Jira is now another site.
   */
  site?: string;
  /**
   * Start after a comment this session's Jira approval card confirmed
   * posting (`docs/watches.md`). The server reads the card itself and
   * binds its session, site, issue and comment; the issue key and
   * `afterCommentId` above must name the same.
   */
  postedComment?: WatchPostedComment;
}

/**
 * A Slack thread reply Watch on the connected personal account: exact IDs
 * only, never a link, a name or the connected account itself.
 */
export interface SlackWatchCreate extends WatchCreateSettings {
  source: "slackThreadReply";
  /** A channel, private channel or DM ID: `C…`, `G…` or `D…`. */
  channelId: string;
  /** The root message's `ts`, with Slack's six fractional digits. */
  threadTs: string;
  /** An exact Slack user ID: `U…` or `W…`. */
  actorUserId?: string;
  /** `afterRoot` includes replies already in the thread. */
  start: SlackThreadWatchSource["start"]["kind"];
}

export type WatchCreate = JiraWatchCreate | SlackWatchCreate;

export type WatchCommand =
  | WatchCreate
  | { kind: "update"; id: string; version: number; edit: WatchEdit }
  | { kind: "setPaused"; id: string; paused: boolean }
  | { kind: "delete"; id: string };

/** Whether a Watch can still check or deliver; ended ones can only be removed. */
export function watchEnded(watch: Pick<WatchSummary, "state">): boolean {
  return watch.state === "completed" || watch.state === "expired";
}

/** A match waits for, or is in, delivery under the current prompt. */
export function watchHasPendingMatch(
  watch: Pick<WatchSummary, "delivery">,
): boolean {
  return (
    watch.delivery?.state === "pending" ||
    watch.delivery?.state === "delivering"
  );
}
