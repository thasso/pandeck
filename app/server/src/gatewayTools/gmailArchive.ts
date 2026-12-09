/**
 * The edge's Gmail archive (Task-1576): `google_gmail_archive` run as the
 * calling user with the vault's Google access view. A client connection
 * runs it in two phases (`tools.prepare`, then `tools.apply` after the
 * user approved Pandeck's local `gmailArchive` card); `/mcp` runs it in one
 * call, with no approval step, as its description says.
 *
 * Prepare, in order: the host's schema check → the thread ids (trimmed,
 * deduplicated, Gmail's id form) → the view → its subject as the proposal's
 * `site` (the client's apply bound, `GOOGLE_SUBJECT_RE`) → the exact
 * `gmail.modify` scope (the area gate counts `gmail.readonly` as Gmail) →
 * one metadata read per thread under the edge's read policy → the inbox
 * messages as the local tool lists them, each shown text cleaned and cut
 * (`edgeField`) → the local refusals → the closed check → the answer, never
 * carrying the token. Prepare sends no write.
 *
 * Apply, in order: the view → `site` is still its subject → the scope → the
 * closed item check → the request, built and checked. Then the fence, one
 * synchronous step with no await before `fetch`: a caller's cancel answers
 * `STOPPED`, the deadline an abort, past `deadlineAt - STOP_CUTOFF_MS`
 * `STOP_TEXT`, all with nothing sent; then the ledger marks every item
 * `possible` and the one `batchModify` leaves. Only the deadline aborts it.
 * After the send, every failure says the emails may already be archived.
 *
 * A caller sees only fixed texts: never Google's body, status line, reason,
 * a header or the token.
 */
import {
  GMAIL_BATCH_MODIFY_PATH,
  GMAIL_ID_RE,
  GMAIL_MODIFY_SCOPE,
  GMAIL_SENDER_MAX,
  GMAIL_SUBJECT_MAX,
  GOOGLE_SUBJECT_RE,
  MAX_ARCHIVE_MESSAGES,
  NO_INBOX_MESSAGES,
  checkGmailArchiveItems,
  collectInboxItems,
  distinctThreadIds,
  gmailArchiveParamsSchema,
  gmailArchiveRequestBody,
  tooManyMessagesText,
  type GmailArchiveItem,
  type GmailArchiveRecord,
  type GmailThreadMetadata,
} from "../gmailArchive.ts";
import {
  GOOGLE_API_BASE,
  GoogleAnswerError,
  googleGetJson,
} from "../googleApi.ts";
import { PROPOSAL_MAX_BYTES, jsonBytes } from "../mutationCheckRules.ts";
import {
  ToolError,
  abortError,
  type GoogleToolDescriptor,
  type ToolContext,
} from "./descriptor.ts";
import type { GoogleAccessView } from "./google.ts";
import { edgeGoogleContext, googleFailure } from "./googleRead.ts";
import {
  ITEMS_INVALID,
  PROPOSAL_INVALID,
  PROPOSAL_TOO_LARGE,
  PROPOSAL_WITHHELD,
  RESULT_WITHHELD,
  STOPPED,
  type ApplyAnswer,
  type PreparedProposal,
} from "./twoPhase.ts";
import { carriesSecret } from "./upstreamText.ts";
import { STOP_CUTOFF_MS, STOP_TEXT, WRITE_DEADLINE_MS } from "./writeCall.ts";

const INPUT_TEXT =
  "threadIds must hold Gmail thread ids from google_gmail_read.";
const SUBJECT_UNBOUND =
  "The gateway's Google account id cannot be bound to a proposal; nothing was written.";
const SCOPE_TEXT =
  "Google did not grant Gmail archive permission; connect Google again on the gateway's page and allow it.";
const ACCOUNT_CHANGED =
  "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.";
/** Any failure once the archive was sent. */
const NOT_CONFIRMED =
  "Gmail did not confirm the archive; some of these emails may already be archived. Check the inbox before asking again.";

/** `/mcp`'s description; a client's agent sees the local tool's. */
const DESCRIPTION =
  "Archives the inbox messages of the given Gmail threads immediately, with no approval step; call it only when the user explicitly asks to archive these threads. First use google_gmail_read to find the exact thread ids, then pass every intended thread in one call. It removes only the INBOX label from the messages in the inbox when it runs, which is reversible in Gmail; it never trashes or deletes mail, and mail arriving in those threads later stays in the inbox. At most 100 threads and 200 inbox messages per call.";

/** The longest `batchModify` answer body read; Gmail answers an empty one. */
const ANSWER_MAX_BYTES = 4_096;

const LONE_SURROGATES =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROLS = /\p{Cc}/gu;

/**
 * A header shown on the card (O001): lone surrogates become U+FFFD and
 * control characters spaces, then the text is trimmed and cut to `max`
 * UTF-16 units, never inside a surrogate pair, with "…" when cut. Empty, the
 * local default applies.
 */
export function edgeField(value: string, max: number): string {
  const clean = value
    .replace(LONE_SURROGATES, "�")
    .replace(CONTROLS, " ")
    .trim();
  if (clean.length <= max) return clean;
  const cut = /[\uD800-\uDBFF]/.test(clean[max - 1] ?? "")
    ? clean.slice(0, max - 1)
    : clean.slice(0, max);
  return `${cut}…`;
}

const isGmailId = (value: unknown): value is string =>
  typeof value === "string" && GMAIL_ID_RE.test(value);

const isOptionalString = (value: unknown) =>
  value === undefined || typeof value === "string";

/**
 * The thread as the collector reads it, or `GoogleAnswerError`: ids of
 * Gmail's form, string label lists and header fields, nothing the card or
 * its link could not carry.
 */
function checkedThread(value: unknown): GmailThreadMetadata {
  const thread = value as { id?: unknown; messages?: unknown };
  if (!isGmailId(thread.id)) throw new GoogleAnswerError();
  for (const message of (thread.messages ?? []) as Array<
    Record<string, unknown>
  >) {
    const { id, threadId, labelIds, payload } = message;
    const headers = (payload as { headers?: unknown } | undefined)?.headers;
    if (
      !isGmailId(id) ||
      (threadId !== undefined && !isGmailId(threadId)) ||
      (labelIds !== undefined &&
        (!Array.isArray(labelIds) ||
          !labelIds.every((label) => typeof label === "string"))) ||
      (payload !== undefined &&
        (typeof payload !== "object" || payload === null)) ||
      (headers !== undefined &&
        (!Array.isArray(headers) ||
          !headers.every(
            (entry) =>
              typeof entry === "object" &&
              entry !== null &&
              isOptionalString((entry as { name?: unknown }).name) &&
              isOptionalString((entry as { value?: unknown }).value),
          )))
    )
      throw new GoogleAnswerError();
  }
  return value as GmailThreadMetadata;
}

/** The call's thread ids, or the tool's input text; before the view. */
function threadIdsOf(params: Record<string, unknown>): string[] {
  const ids = distinctThreadIds(params.threadIds as string[]);
  if (ids.length === 0 || !ids.every(isGmailId))
    throw new ToolError(INPUT_TEXT);
  return ids;
}

const grantsModify = (view: GoogleAccessView): boolean =>
  view.scope.split(/\s+/).includes(GMAIL_MODIFY_SCOPE);

interface Selection {
  view: GoogleAccessView;
  items: GmailArchiveItem[];
  threads: number;
}

/** Prepare's order up to the checked items; see the module comment. */
async function selectInbox(
  params: Record<string, unknown>,
  ctx: ToolContext<GoogleAccessView>,
): Promise<Selection> {
  const threadIds = threadIdsOf(params);
  const view = await ctx.credential();
  if (!GOOGLE_SUBJECT_RE.test(view.subject))
    throw new ToolError(SUBJECT_UNBOUND);
  if (!grantsModify(view)) throw new ToolError(SCOPE_TEXT);
  const read = edgeGoogleContext(view, ctx.signal);
  const items: GmailArchiveItem[] = [];
  const seen = new Set<string>();
  try {
    for (const threadId of threadIds) {
      const thread = await googleGetJson<unknown>(
        read,
        "gmailThread",
        `threads/${threadId}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
      );
      collectInboxItems(
        checkedThread(thread),
        threadId,
        seen,
        items,
        (text, kind) =>
          edgeField(
            text,
            kind === "sender" ? GMAIL_SENDER_MAX : GMAIL_SUBJECT_MAX,
          ),
      );
    }
  } catch (err) {
    googleFailure(err, ctx.signal);
  }
  if (items.length === 0) throw new ToolError(NO_INBOX_MESSAGES);
  if (items.length > MAX_ARCHIVE_MESSAGES)
    throw new ToolError(tooManyMessagesText(items.length));
  if (!checkGmailArchiveItems(items)) throw new ToolError(PROPOSAL_INVALID);
  return { view, items, threads: threadIds.length };
}

/** The one write: Gmail's base only, POST, exactly these ids lose INBOX. */
function archiveRequest(
  view: GoogleAccessView,
  messageIds: readonly string[],
  signal: AbortSignal,
): { url: string; init: RequestInit } {
  const url = `${GOOGLE_API_BASE.gmail}${GMAIL_BATCH_MODIFY_PATH}`;
  if (new URL(url).origin !== "https://gmail.googleapis.com")
    throw new ToolError(PROPOSAL_INVALID);
  return {
    url,
    init: {
      method: "POST",
      headers: {
        Authorization: `Bearer ${view.accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: gmailArchiveRequestBody(messageIds),
      redirect: "manual",
      signal,
    },
  };
}

/**
 * The pre-send fence, synchronous: the caller's cancel, then the deadline,
 * then the stop cutoff. Nothing is sent when it throws.
 */
function fence(
  cancel: AbortSignal,
  signal: AbortSignal,
  deadlineAt: number,
): void {
  if (cancel.aborted) throw new ToolError(STOPPED);
  if (signal.aborted) throw abortError();
  if (Date.now() > deadlineAt - STOP_CUTOFF_MS) throw new ToolError(STOP_TEXT);
}

/** Whether Gmail's 2xx body confirms: empty or `{}`, read bounded. */
async function confirmed(res: Response): Promise<boolean> {
  if (!res.body) return true;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ANSWER_MAX_BYTES) {
      reader.cancel().catch(() => {});
      return false;
    }
    chunks.push(value);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks)).trim();
  if (text === "") return true;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 0
    );
  } catch {
    return false;
  }
}

/**
 * Sends the archive, already fenced and marked. Every failure but the
 * deadline's abort, which the host answers by its signal, is
 * {@link NOT_CONFIRMED}.
 */
async function send(
  signal: AbortSignal,
  sent: Promise<Response>,
): Promise<void> {
  try {
    const res = await sent;
    if (res.status < 200 || res.status > 299) {
      res.body?.cancel().catch(() => {});
      throw new ToolError(NOT_CONFIRMED);
    }
    if (!(await confirmed(res))) throw new ToolError(NOT_CONFIRMED);
  } catch (err) {
    if (signal.aborted) throw err;
    throw err instanceof ToolError ? err : new ToolError(NOT_CONFIRMED);
  }
}

export const googleGmailArchive: GoogleToolDescriptor = {
  name: "google_gmail_archive",
  description: DESCRIPTION,
  inputSchema: gmailArchiveParamsSchema,
  effect: "write",
  actionKey: "google:write",
  integration: "google",
  deadlineMs: WRITE_DEADLINE_MS,
  /** `/mcp`: the whole archive in one call; a cancel is the call's abort. */
  async execute(params, ctx) {
    const { view, items, threads } = await selectInbox(params, ctx);
    const request = archiveRequest(
      view,
      items.map((item) => item.messageId),
      ctx.signal,
    );
    fence(ctx.signal, ctx.signal, ctx.deadlineAt);
    await send(ctx.signal, fetch(request.url, request.init));
    return { status: "archived", messages: items.length, threads };
  },
  phases: {
    async prepare(params, ctx): Promise<PreparedProposal> {
      const { view, items } = await selectInbox(params, ctx);
      const bytes = jsonBytes(items);
      if (bytes === undefined || bytes > PROPOSAL_MAX_BYTES)
        throw new ToolError(PROPOSAL_TOO_LARGE);
      const proposal: PreparedProposal = {
        site: view.subject,
        items,
        warnings: [],
      };
      if (carriesSecret(proposal, view)) throw new ToolError(PROPOSAL_WITHHELD);
      return proposal;
    },
    async apply(request, ctx): Promise<ApplyAnswer> {
      const view = await ctx.credential();
      if (request.site !== view.subject) throw new ToolError(ACCOUNT_CHANGED);
      if (!grantsModify(view))
        throw new ToolError(`${SCOPE_TEXT} Nothing was written.`);
      const { items } = request;
      if (!checkGmailArchiveItems(items))
        throw new ToolError(ITEMS_INVALID, "invalid_params");
      const messageIds = items.map((item) => item.messageId);
      const built = archiveRequest(view, messageIds, ctx.signal);
      // From the fence to `fetch` nothing is awaited: what the fence saw
      // holds when the request leaves, and the ledger marks precede it.
      fence(ctx.cancel, ctx.signal, ctx.deadlineAt);
      const { ledger } = ctx;
      ledger.begin(messageIds.length);
      for (const index of messageIds.keys()) {
        ledger.hooks.startItem(index);
        ledger.hooks.beforeWrite();
      }
      await send(ctx.signal, fetch(built.url, built.init));
      const results: GmailArchiveRecord[] = messageIds.map((messageId) => ({
        messageId,
        effects: "possible",
      }));
      const answer: ApplyAnswer = { ok: true, effects: "possible", results };
      if (carriesSecret(answer, view)) throw new ToolError(RESULT_WITHHELD);
      return answer;
    },
  },
};
