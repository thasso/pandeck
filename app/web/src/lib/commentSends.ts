/**
 * Sending a document's comment tray to an existing session as its next prompt,
 * confirmed by the server (`POST /api/sessions/<id>/queued-prompts`).
 *
 * The tray is not touched until the server answers: the caller passes the
 * comment versions it is sending, and only a 2xx removes exactly those (same
 * id AND body), so a comment edited meanwhile stays. Any failure removes
 * nothing; the caller keeps its dialog open and may retry with the same
 * `clientRequestId`, which the server uses to queue the prompt once even when
 * an earlier 2xx was lost on the way back.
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

/** How long a send may wait for the server before it counts as failed. */
const SEND_TIMEOUT_MS = 15_000;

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
