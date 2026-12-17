export interface JiraWatchSource {
  kind: "jiraComment";
  site: string;
  issueKey: string;
  issueId: string;
  authorAccountId?: string;
  start: { kind: "now" } | { kind: "afterComment"; commentId: string };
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

/** The issue's Jira page, only for a plain host and an ordinary issue key. */
export function jiraIssueHref(
  site: string,
  issueKey: string,
): string | undefined {
  if (!/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(site)) return;
  if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issueKey)) return;
  return `https://${site}/browse/${issueKey}`;
}

export interface WatchMatchBatch {
  id: string;
  comments: JiraCommentRef[];
  count: number;
  matchedAtMs: number;
}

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
  source: Pick<JiraWatchSource, "kind" | "site" | "issueKey" | "issueId">;
  frequency: "once" | "continuous";
  state: "active" | "paused" | "completed" | "expired";
  expiresAtMs?: number;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: WatchMatchBatch;
  delivery?: WatchDelivery;
}

/** One match batch and the outcome it reached, newest first in a detail. */
export interface WatchHistoryEntry extends WatchMatchBatch {
  delivery?: WatchDelivery;
}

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
  source: JiraWatchSource;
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

export type WatchCommand =
  | {
      kind: "create";
      sessionId: string;
      name: string;
      issueKey: string;
      authorAccountId?: string;
      afterCommentId?: string;
      frequency: WatchSummary["frequency"];
      expiresAtMs?: number;
      prompt: string;
    }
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
