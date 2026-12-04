/**
 * Sending a document's comment tray to an existing session as its next prompt,
 * confirmed by the server (`POST /api/sessions/<id>/queued-prompts`).
 *
 * The comments leave the tray only into a durable send record
 * (`pendingCommentStore.claimTrayForSend`), and the record goes only on the
 * server's answer: a 2xx forgets it, a 4xx puts the comments back into the
 * tray, and anything else — offline, a 5xx, a lost answer — keeps it for
 * {@link replayCommentSends} to retry with the SAME `clientRequestId`, which
 * the server uses to queue the prompt once.
 */
import type {
  QueuedPromptCreateRequest,
  QueuedPromptCreateResponse,
} from "@assistant/shared";
import type { PendingChatComment } from "./chatCommentPrompt.ts";
import {
  claimTrayForSend,
  dropCommentSend,
  readCommentSends,
  restoreCommentSend,
  type CommentSendRecord,
} from "./pendingCommentStore.ts";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";

/** How one attempt ended, for the caller to report. */
export type CommentSendOutcome =
  | { kind: "sent"; count: number; sessionTitle: string }
  /** Not answered: kept, and retried on reconnect and at the next start. */
  | { kind: "pending"; count: number; sessionTitle: string }
  /** The server refused it: the comments are back in their tray. */
  | { kind: "refused"; count: number; sessionTitle: string; error: string }
  /** Nothing was sent, or storage would not record the outcome. */
  | { kind: "failed"; error: string };

/** Sends with a request in flight in this tab, so a replay never doubles one. */
const inFlight = new Set<string>();

/**
 * Claim `trayKey`'s comments for `sessionId` and send them. The prompt text is
 * built from the claimed comments, so it names exactly what left the tray.
 */
export async function sendTrayToSession(input: {
  trayKey: string;
  sessionId: string;
  sessionTitle: string;
  text: (comments: readonly PendingChatComment[]) => string;
}): Promise<CommentSendOutcome> {
  const claimed = await claimTrayForSend(input);
  if ("error" in claimed) return { kind: "failed", error: claimed.error };
  return deliver(claimed.record);
}

/** Retry every send still waiting for an answer; reports each outcome. */
export async function replayCommentSends(
  report: (outcome: CommentSendOutcome) => void,
): Promise<void> {
  for (const record of readCommentSends()) {
    if (inFlight.has(record.clientRequestId)) continue;
    const outcome = await deliver(record);
    // A replay that is still unanswered stays quiet: it was reported once.
    if (outcome.kind !== "pending") report(outcome);
  }
}

async function deliver(record: CommentSendRecord): Promise<CommentSendOutcome> {
  const count = record.comments.length;
  const { sessionTitle } = record;
  inFlight.add(record.clientRequestId);
  try {
    const answer = await post(record);
    if (answer.kind === "ok") {
      return (await dropCommentSend(record.clientRequestId))
        ? { kind: "sent", count, sessionTitle }
        : {
            kind: "failed",
            error: `The comments reached ${sessionTitle}, but this browser's storage would not record it; they may be sent again.`,
          };
    }
    if (answer.kind === "refused") {
      return (await restoreCommentSend(record.clientRequestId))
        ? { kind: "refused", count, sessionTitle, error: answer.error }
        : {
            kind: "failed",
            error: `${answer.error} The comments could not be put back here: this browser's storage is full or unavailable.`,
          };
    }
    return { kind: "pending", count, sessionTitle };
  } finally {
    inFlight.delete(record.clientRequestId);
  }
}

type PostAnswer =
  { kind: "ok" } | { kind: "refused"; error: string } | { kind: "unanswered" };

async function post(record: CommentSendRecord): Promise<PostAnswer> {
  const request: QueuedPromptCreateRequest = {
    text: record.text,
    clientRequestId: record.clientRequestId,
  };
  let res: Response;
  try {
    res = await fetch(
      `${serverHttpOrigin()}/api/sessions/${encodeURIComponent(record.sessionId)}/queued-prompts`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify(request),
      },
    );
  } catch {
    return { kind: "unanswered" };
  }
  const body: unknown = await res.json().catch(() => ({}));
  if (res.ok) {
    const queuedId = (body as Partial<QueuedPromptCreateResponse>).queuedId;
    return typeof queuedId === "string"
      ? { kind: "ok" }
      : { kind: "unanswered" };
  }
  // A timeout or rate limit is worth retrying; any other 4xx is an answer.
  if (
    res.status >= 400 &&
    res.status < 500 &&
    ![408, 429].includes(res.status)
  ) {
    const error = (body as { error?: unknown }).error;
    return {
      kind: "refused",
      error:
        typeof error === "string"
          ? error
          : `The server refused the comments (${res.status}).`,
    };
  }
  return { kind: "unanswered" };
}
