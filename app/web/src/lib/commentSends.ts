/**
 * Sending a document's comment tray to an existing session as its next prompt,
 * confirmed by the server (`POST /api/sessions/<id>/queued-prompts`).
 *
 * The tray is not touched until the server answers: the caller passes the
 * comment versions it is sending, and only a 2xx removes exactly those (same
 * id, revision AND body), so a comment edited meanwhile stays. Any failure removes
 * nothing; the caller keeps its dialog open and may retry. The request id is
 * derived from what is sent ({@link commentSendRequestId}), so a retry — from
 * the same sheet, a reopened one, a reload or another tab — is queued once
 * even when an earlier 2xx was lost on the way back.
 */
import type {
  QueuedPromptCreateRequest,
  QueuedPromptCreateResponse,
} from "@assistant/shared";
import {
  serializeChatCommentPrompt,
  type PendingChatComment,
} from "./chatCommentPrompt.ts";
import { removePendingCommentVersions } from "./pendingCommentStore.ts";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";
import { sha256Hex } from "./sha256.ts";

/** How long a send may wait for the server before it counts as failed. */
const SEND_TIMEOUT_MS = 15_000;

/**
 * The server's idempotency key for sending these comments, with this message,
 * to this session: the same bundle gives the same id in every view, tab and
 * reload, with nothing stored. After a confirmed send those exact versions
 * leave the tray, and every add or edit stores a fresh revision, so a later
 * deliberate send always differs — even of text edited back to what an
 * earlier send carried.
 *
 * Encoding: `cs2:` + SHA-256 hex of the JSON array
 * `["cs2", sessionId, trimmed message, [[id, revision, body], …] sorted by id]`
 * (a record stored before revisions existed counts as revision ""). JSON
 * quotes and escapes every string, so no two bundles share an encoding; the
 * version tag changes if the encoding ever does. 68 characters of
 * `[a-z0-9:]`, within the server's 8–128 `[A-Za-z0-9._:-]` rule.
 */
export function commentSendRequestId(
  sessionId: string,
  message: string,
  comments: readonly { id: string; body: string; revision?: string }[],
): string {
  const versions = comments
    .map((comment) => [comment.id, comment.revision ?? "", comment.body])
    .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  return `cs2:${sha256Hex(JSON.stringify(["cs2", sessionId, message.trim(), versions]))}`;
}

export type CommentSendResult =
  /** Queued. `trayError`: delivered, but the tray could not be cleared. */
  { ok: true; trayError?: string } | { ok: false; error: string };

export async function sendCommentsToSession(input: {
  trayKey: string;
  sessionId: string;
  message: string;
  /** The tray's comments as the reader sent them. */
  comments: readonly PendingChatComment[];
  clientRequestId: string;
  timeoutMs?: number;
}): Promise<CommentSendResult> {
  if (input.comments.length === 0)
    return { ok: false, error: "Nothing to send." };
  const request: QueuedPromptCreateRequest = {
    text: serializeChatCommentPrompt(input.message, input.comments),
    clientRequestId: input.clientRequestId,
  };
  let res: Response;
  try {
    res = await fetch(
      `${serverHttpOrigin()}/api/sessions/${encodeURIComponent(input.sessionId)}/queued-prompts`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(input.timeoutMs ?? SEND_TIMEOUT_MS),
      },
    );
  } catch (err) {
    return {
      ok: false,
      error:
        (err as { name?: unknown } | null)?.name === "TimeoutError"
          ? "The server did not answer in time. The comments were not removed; try again."
          : "Couldn't reach the server. The comments were not removed; try again.",
    };
  }
  const body: unknown = await res.json().catch(() => ({}));
  if (
    !res.ok ||
    typeof (body as Partial<QueuedPromptCreateResponse>).queuedId !== "string"
  ) {
    const error = (body as { error?: unknown }).error;
    return {
      ok: false,
      error:
        typeof error === "string"
          ? error
          : `The server could not take the comments (${res.status}).`,
    };
  }
  const cleared = await removePendingCommentVersions(
    input.trayKey,
    input.comments,
  );
  return cleared
    ? { ok: true }
    : {
        ok: true,
        trayError:
          "The comments were sent, but this browser's storage would not remove them here. Remove them before sending again.",
      };
}
