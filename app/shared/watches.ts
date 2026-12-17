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
  if (
    !ref ||
    ref.kind !== "jiraComment" ||
    !/^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/.test(ref.site)
  )
    return;
  if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(ref.issueKey)) return;
  if (!/^[1-9]\d{0,31}$/.test(ref.commentId)) return;
  return `https://${ref.site}/browse/${ref.issueKey}?focusedCommentId=${ref.commentId}`;
}

export interface WatchMatchBatch {
  id: string;
  comments: JiraCommentRef[];
  count: number;
  matchedAtMs: number;
}

export interface SessionWatch {
  id: string;
  name: string;
  source: JiraWatchSource;
  reaction: { kind: "promptSession"; prompt: string };
  frequency: "once" | "continuous";
  state: "active" | "paused" | "completed" | "expired";
  expiresAtMs?: number;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: WatchMatchBatch;
  delivery?: {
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
  };
}

export type WatchCommand =
  | {
      kind: "create";
      name: string;
      issueKey: string;
      authorAccountId?: string;
      afterCommentId?: string;
      frequency: SessionWatch["frequency"];
      expiresAtMs?: number;
      prompt: string;
    }
  | { kind: "setPaused"; id: string; paused: boolean }
  | { kind: "delete"; id: string };
