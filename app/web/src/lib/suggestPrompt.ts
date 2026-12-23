import type {
  DisplayMessage,
  PromptSuggestRequest,
  PromptSuggestResponse,
} from "@assistant/shared";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";

/** The next prompt to offer after the session's latest reply, if any. */
export async function suggestPrompt(sessionId: string): Promise<string | null> {
  const request: PromptSuggestRequest = { sessionId };
  const response = await fetch(`${serverHttpOrigin()}/api/prompt/suggest`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify(request),
  });
  if (!response.ok)
    throw new Error(`Prompt suggestion failed (${response.status}).`);
  const payload = (await response.json()) as Partial<PromptSuggestResponse>;
  return payload.suggestion?.trim() || null;
}

/** Opening an older chat is browsing: it is not worth a model call. */
const SUGGESTION_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The reply a next prompt may be suggested for: the transcript's last message,
 * when it is a recent answer that finished with something to read.
 */
export function suggestibleReplyId(
  messages: readonly DisplayMessage[],
  now: number,
): string | undefined {
  const last = messages.at(-1);
  if (!last || last.role !== "assistant") return undefined;
  if (last.streaming || last.error || last.id === "live") return undefined;
  if (last.stopReason === "aborted" || last.stopReason === "error")
    return undefined;
  if (!last.blocks.some((block) => block.kind === "text" && block.text.trim()))
    return undefined;
  const at = Date.parse(last.completedAt ?? last.createdAt ?? "");
  return now - at < SUGGESTION_MAX_AGE_MS ? last.id : undefined;
}
