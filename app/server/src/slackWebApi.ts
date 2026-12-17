/** One Slack Web API call, without metadata caches or server state. */
export type SlackMethod =
  | "auth.test"
  | "search.messages"
  | "conversations.history"
  | "conversations.replies"
  | "conversations.list"
  | "conversations.members"
  | "users.list"
  | "users.info"
  | "usergroups.list"
  | "files.info";

/** Slack answered `ok: false`; `code` is Slack's `error` string. */
export class SlackApiError extends Error {
  constructor(
    readonly method: SlackMethod,
    readonly code: string,
  ) {
    super(`Slack API ${method} failed: ${code}`);
  }
}

/** A non-success status. `retryAfterS` is a validated 429 `Retry-After`, if any. */
export class SlackHttpError extends Error {
  constructor(
    readonly method: SlackMethod,
    readonly status: number,
    readonly retryAfterS: number | undefined,
    localMessage: string,
  ) {
    super(localMessage);
  }
}

export class SlackAnswerError extends Error {}
export class SlackResponseTooLarge extends SlackAnswerError {}

type SlackApiResponse = Record<string, any> & {
  ok?: boolean;
  error?: string;
  response_metadata?: { next_cursor?: string };
};

/** The `Retry-After` header as 1-3600 whole seconds, else `undefined`. */
export function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null || !/^\d{1,4}$/.test(header)) return undefined;
  const seconds = Number(header);
  return seconds >= 1 && seconds <= 3600 ? seconds : undefined;
}

/** `POST https://slack.com/api/<method>`, with no retry or redirects. */
export async function slackApi(
  method: SlackMethod,
  params: Record<string, unknown>,
  config: { token: string },
  ctx: { signal?: AbortSignal | undefined; maxResponseBytes?: number },
): Promise<SlackApiResponse> {
  if (ctx.signal?.aborted) throw new Error("Slack request aborted.");
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && value !== null && value !== "")
      body.set(key, String(value));
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      "user-agent": "personal-assistant-slack/1.0",
    },
    body,
    redirect: "error",
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });
  // Strict readers don't need or expose bytes in non-success responses.
  let text = "";
  if (ctx.maxResponseBytes === undefined) text = await response.text();
  else if (response.ok)
    text = await slackResponseText(response, ctx.maxResponseBytes);
  else void response.body?.cancel().catch(() => {});
  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");
    throw new SlackHttpError(
      method,
      429,
      retryAfterSeconds(retryAfter),
      `Slack rate limited ${method}; retry after ${retryAfter ?? "unknown"} seconds.`,
    );
  }
  if (!response.ok)
    throw new SlackHttpError(
      method,
      response.status,
      undefined,
      `Slack HTTP ${response.status} for ${method}: ${text.length <= 500 ? text : `${text.slice(0, 499)}…`}`,
    );
  let json: SlackApiResponse;
  try {
    json = JSON.parse(text) as SlackApiResponse;
  } catch {
    throw new SlackAnswerError(`Slack returned invalid JSON for ${method}.`);
  }
  if (
    ctx.maxResponseBytes !== undefined &&
    (!json ||
      typeof json !== "object" ||
      Array.isArray(json) ||
      typeof json.ok !== "boolean")
  )
    throw new SlackAnswerError("Slack returned an invalid answer.");
  if (!json.ok)
    throw new SlackApiError(method, String(json.error ?? "unknown_error"));
  return json;
}

async function slackResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  try {
    if (Number(response.headers.get("content-length")) > maxBytes)
      throw new SlackResponseTooLarge();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new SlackResponseTooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
