/** Exact read-only Slack operations shared by the app and the edge, with no server state. */
import { credentialForms, credentialMatcher } from "./credentialEcho.ts";
import {
  SlackAnswerError,
  SlackApiError,
  SlackHttpError,
  SlackResponseTooLarge,
  slackApi,
} from "./slackWebApi.ts";
import {
  compareSlackWatchTs,
  isSlackWatchBinding,
  isSlackWatchCursor,
  isSlackWatchRequest,
  isSlackWatchTs,
  isSlackWatchUser,
  sameSlackWatchBinding,
  SLACK_WATCH_EXCERPT_CHARS,
  SLACK_WATCH_PAGE_SIZE,
  type SlackWatchBinding,
  type SlackWatchFailure,
  type SlackWatchReply,
  type SlackWatchRequest,
  type SlackWatchResult,
} from "./slackWatchContract.ts";

const MAX_UPSTREAM_BYTES = 512 * 1024;
const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,62}(?:\.enterprise)?\.slack\.com$/;
const USER_TOKEN = /^(?:xoxp-|xoxe\.xoxp-)[A-Za-z0-9-]{10,250}$/;
const messages: Record<SlackWatchFailure, string> = {
  disabled: "Enable Slack in Settings to use Slack Watches.",
  not_allowed: "The gateway does not allow Slack thread reads for this user.",
  not_connected: "Connect a personal Slack user account to use Slack Watches.",
  identity_changed:
    "The Slack workspace, account or credential source changed. Restore the Watch's connection.",
  invalid: "Choose an exact Slack conversation ID and thread timestamp.",
  not_found:
    "Slack could not find this thread or reply for the connected account.",
  scope: "The Slack connection lacks a permission this thread read needs.",
  rejected: "Slack rejected the personal credential. Reconnect Slack.",
  busy: "Too many Slack Watch reads are running. Try again shortly.",
  rate_limited: "Slack rate limited the thread read. Try again later.",
  invalid_answer: "Slack did not return a verifiable thread answer.",
  too_large: "Slack's answer is too large to check safely.",
  timeout: "The Slack Watch read timed out. Try again later.",
  cancelled: "The Slack Watch read was cancelled.",
  unsupported: "Update the credential gateway to use Slack Watches.",
  unavailable:
    "Couldn't read Slack for this Watch. Check the connection and try again.",
};

export class SlackWatchError extends Error {
  constructor(
    readonly code: SlackWatchFailure,
    readonly retryAfterSeconds?: number,
  ) {
    super(messages[code]);
  }
}

export function slackWatchFailure(error: unknown): SlackWatchError {
  if (error instanceof SlackWatchError) return error;
  if (error instanceof SlackResponseTooLarge)
    return new SlackWatchError("too_large");
  if (error instanceof SlackAnswerError)
    return new SlackWatchError("invalid_answer");
  if (error instanceof SlackHttpError) {
    if (error.status === 429)
      return new SlackWatchError("rate_limited", error.retryAfterS);
    if (error.status === 401) return new SlackWatchError("rejected");
    if (error.status === 403) return new SlackWatchError("scope");
    if (error.status === 404) return new SlackWatchError("not_found");
  }
  if (error instanceof SlackApiError) {
    switch (error.code) {
      case "missing_scope":
      case "not_allowed_token_type":
        return new SlackWatchError("scope");
      case "not_authed":
      case "invalid_auth":
      case "token_revoked":
      case "token_expired":
      case "account_inactive":
        return new SlackWatchError("rejected");
      case "channel_not_found":
      case "not_in_channel":
      case "thread_not_found":
        return new SlackWatchError("not_found");
      case "ratelimited":
        return new SlackWatchError("rate_limited");
      case "invalid_cursor":
        return new SlackWatchError("invalid_answer");
    }
  }
  return new SlackWatchError("unavailable");
}

/** Do not use the account ID cached by Settings. Test the exact active token. */
export async function identifyLocalSlackWatch(
  config: {
    token: string;
    source: "local-settings" | "local-env";
    teamId: string;
    workspaceHost: string;
  },
  signal: AbortSignal,
): Promise<SlackWatchBinding> {
  if (!USER_TOKEN.test(config.token)) throw new SlackWatchError("rejected");
  const row = await slackApi("auth.test", {}, config, {
    signal,
    maxResponseBytes: MAX_UPSTREAM_BYTES,
  });
  const binding: unknown = {
    teamId: row.team_id,
    userId: row.user_id,
    source: config.source,
  };
  if (!isSlackWatchBinding(binding) || row.bot_id !== undefined)
    throw new SlackWatchError("rejected");
  let host: string | undefined;
  if (typeof row.url === "string") {
    try {
      const url = new URL(row.url);
      if (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        WORKSPACE.test(url.host)
      )
        host = url.host;
    } catch {
      /* An unverifiable workspace cannot satisfy a configured pin. */
    }
  }
  if (
    (config.teamId && config.teamId !== binding.teamId) ||
    (config.workspaceHost && config.workspaceHost.toLowerCase() !== host)
  )
    throw new SlackWatchError("identity_changed");
  return noEcho(config.token, binding);
}

function noEcho<T>(token: string, value: T): T {
  if (credentialMatcher(credentialForms(token)).holds(JSON.stringify(value)))
    throw new SlackWatchError("invalid_answer");
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SlackWatchError("invalid_answer");
  return value as Record<string, unknown>;
}

function rowsOf(messages: unknown, limit: number): Record<string, unknown>[] {
  if (!Array.isArray(messages) || messages.length > limit)
    throw new SlackWatchError("invalid_answer");
  return messages.map(object);
}

function isRoot(row: Record<string, unknown>, root: string): boolean {
  return (
    row.type === "message" &&
    row.ts === root &&
    (row.thread_ts === undefined || row.thread_ts === root) &&
    row.hidden !== true &&
    row.subtype !== "message_changed" &&
    row.subtype !== "message_deleted"
  );
}

function replyOf(row: Record<string, unknown>, root: string): SlackWatchReply {
  if (
    row.type !== "message" ||
    !isSlackWatchTs(row.ts) ||
    row.thread_ts !== root ||
    compareSlackWatchTs(row.ts, root) <= 0 ||
    (row.user !== undefined && !isSlackWatchUser(row.user))
  )
    throw new SlackWatchError("invalid_answer");
  const ordinary =
    row.subtype === undefined ||
    row.subtype === "file_share" ||
    row.subtype === "thread_broadcast" ||
    row.subtype === "me_message";
  return {
    ts: row.ts,
    ...(isSlackWatchUser(row.user) ? { userId: row.user } : {}),
    kind:
      ordinary &&
      row.hidden !== true &&
      row.bot_id === undefined &&
      isSlackWatchUser(row.user)
        ? "reply"
        : "other",
    // Never use edited.ts as the event time.
    edited: row.edited !== undefined,
  };
}

function nextCursorOf(
  response: Record<string, unknown>,
  current: string | undefined,
): string | undefined {
  const meta =
    response.response_metadata === undefined
      ? undefined
      : object(response.response_metadata);
  const next = meta?.next_cursor;
  const more = response.has_more;
  if (more !== undefined && typeof more !== "boolean")
    throw new SlackWatchError("invalid_answer");
  if (next !== undefined && next !== "") {
    // A Slack page can be empty, or contain only rows outside the projection.
    if (!isSlackWatchCursor(next) || next === current)
      throw new SlackWatchError("invalid_answer");
    return next;
  }
  // No implicit EOF: an omitted continuation with has_more true (or an answer
  // with no completion indication at all) cannot advance the scan.
  if (more === true || (more !== false && next !== ""))
    throw new SlackWatchError("invalid_answer");
  return undefined;
}

function plaintext(text: string): string {
  return text
    .replace(/<[^<>]*>/g, "[reference]")
    .replace(/&(?:amp|lt|gt);/g, (entity) =>
      entity === "&amp;" ? "&" : entity === "&lt;" ? "<" : ">",
    )
    .replace(
      /(?:https?:\/\/|\/\/|www\.|files\.slack\.com\/|slack-files\.com\/|slack-edge\.com\/)[^\s<>]+/gi,
      "[link]",
    )
    .replace(/\p{Cc}/gu, (char) =>
      char === "\n" || char === "\t" ? char : " ",
    )
    .trim()
    .slice(0, SLACK_WATCH_EXCERPT_CHARS);
}

/** One validated operation under a binding obtained by the trusted caller, not from input. */
export async function readSlackWatch(
  request: SlackWatchRequest,
  binding: SlackWatchBinding,
  token: string,
  signal: AbortSignal,
): Promise<SlackWatchResult> {
  if (!isSlackWatchRequest(request)) throw new SlackWatchError("invalid");
  if (!USER_TOKEN.test(token)) throw new SlackWatchError("rejected");
  if (request.kind === "identity")
    return noEcho(token, { kind: "identity", binding });
  if (!sameSlackWatchBinding(binding, request.binding))
    throw new SlackWatchError("identity_changed");
  const { channelId, threadTs } = request.thread;
  const read = (params: Record<string, string | number>) =>
    slackApi(
      "conversations.replies",
      {
        channel: channelId,
        ts: threadTs,
        ...params,
      },
      { token },
      { signal, maxResponseBytes: MAX_UPSTREAM_BYTES },
    );
  const threadRows = (messages: unknown, limit: number) => {
    const rows = rowsOf(messages, limit);
    if (
      rows.some((row) => row.channel !== undefined && row.channel !== channelId)
    )
      throw new SlackWatchError("invalid_answer");
    return rows;
  };
  if (request.kind === "root") {
    const response = await read({ limit: 1 });
    const [root] = threadRows(response.messages, 1);
    if (!root || !isRoot(root, threadTs))
      throw new SlackWatchError("not_found");
    return { kind: "root" };
  }
  if (request.kind === "excerpt") {
    if (request.userId === binding.userId)
      throw new SlackWatchError("not_found");
    const response = await read({
      oldest: request.ts,
      latest: request.ts,
      inclusive: "true",
      limit: 2,
    });
    const candidates = threadRows(response.messages, 2).filter(
      (row) => !isRoot(row, threadTs),
    );
    const [row] = candidates;
    if (!row || candidates.length !== 1) throw new SlackWatchError("not_found");
    const reply = replyOf(row, threadTs);
    if (
      reply.ts !== request.ts ||
      reply.userId !== request.userId ||
      reply.kind !== "reply"
    )
      throw new SlackWatchError("not_found");
    // Check before truncation, so a credential split at the cap cannot escape.
    const text = typeof row.text === "string" ? noEcho(token, row.text) : "";
    return noEcho(token, { kind: "excerpt", text: plaintext(text) });
  }
  const { after, through } = request.window;
  const response = await read({
    oldest: after,
    latest: through,
    inclusive: "true",
    limit: SLACK_WATCH_PAGE_SIZE,
    ...(request.cursor ? { cursor: request.cursor } : {}),
  });
  const replies: SlackWatchReply[] = [];
  let last = after;
  for (const row of threadRows(response.messages, SLACK_WATCH_PAGE_SIZE)) {
    if (row.ts === threadTs && isRoot(row, threadTs)) continue;
    const reply = replyOf(row, threadTs);
    if (
      compareSlackWatchTs(reply.ts, last) < 0 ||
      compareSlackWatchTs(reply.ts, through) > 0
    )
      throw new SlackWatchError("invalid_answer");
    last = reply.ts;
    if (compareSlackWatchTs(reply.ts, after) > 0) replies.push(reply);
  }
  const nextCursor = nextCursorOf(response, request.cursor);
  return noEcho(token, {
    kind: "page",
    replies,
    ...(nextCursor ? { nextCursor } : {}),
  });
}
