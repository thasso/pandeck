/**
 * The Gmail archive's shared leaf (Task-1576, D-LEAF/D-CHECK): what the local
 * `google_gmail_archive` (`tools/google/googleGmailArchiveTools.ts`), the
 * edge's two-phase tool (`gatewayTools/gmailArchive.ts`) and the client's
 * gateway write and apply (`tools/gateway/remoteWrites.ts`, `remoteApply.ts`)
 * share: the limits, the local schema, label and description, the card's
 * title, summary and texts, the thread-to-items collector, the closed item
 * check, the apply result record and the `batchModify` body.
 *
 * The item type is structural (`GmailArchiveApprovalItem` in the shared
 * protocol has the same five keys): the edge may not import the wire model.
 * Imports only the closed rule kit (`workerBoundary.test.ts`).
 */
import { arrayOf, closed, req, type Check } from "./mutationCheckRules.ts";

export const GMAIL_ARCHIVE_TOOL = "google_gmail_archive";
export const GMAIL_ARCHIVE_LABEL = "Gmail: Archive Emails";
export const MAX_ARCHIVE_THREADS = 100;
// Approval cards are permanent audit records in one JSON store. Keep a batch
// large enough for cleanup, but small enough to review and re-read cheaply.
export const MAX_ARCHIVE_MESSAGES = 200;
export const GMAIL_MODIFY_SCOPE =
  "https://www.googleapis.com/auth/gmail.modify";
/** The Gmail endpoint the apply sends, relative to the Gmail API base. */
export const GMAIL_BATCH_MODIFY_PATH = "messages/batchModify";

/** One archived message as the card lists it. */
export interface GmailArchiveItem {
  messageId: string;
  threadId: string;
  sender: string;
  subject: string;
  gmailUrl: string;
}

export const gmailArchiveParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["threadIds"],
  properties: {
    threadIds: {
      type: "array",
      minItems: 1,
      maxItems: MAX_ARCHIVE_THREADS,
      items: { type: "string" },
      description:
        "Gmail thread ids returned by google_gmail_read. Every message currently carrying the INBOX label in these threads is listed on one all-or-nothing approval card; later mail in the same threads is not included.",
    },
  },
} as const;

export const GMAIL_ARCHIVE_DESCRIPTION =
  "Prepare an all-or-nothing Gmail archive proposal, only when the user explicitly asks to archive email. First use google_gmail_read to identify the exact thread ids, then pass all intended threads in one call. This tool fetches metadata, lists the sender and subject of every inbox message on a confirmation card, and stops. Nothing is archived until the user approves the card. Approval removes only the INBOX label from the message ids shown; it never trashes or deletes mail, and mail arriving in those threads after the proposal stays in the inbox.";

/** The local refusal when no selected thread has an inbox message. */
export const NO_INBOX_MESSAGES =
  "None of the selected Gmail threads contains a message in the inbox.";

/** The local refusal over {@link MAX_ARCHIVE_MESSAGES}; counts only. */
export function tooManyMessagesText(count: number): string {
  return `The selected threads contain ${count} inbox messages. Gmail allows at most ${MAX_ARCHIVE_MESSAGES} messages in one archive approval; narrow the selection and try again.`;
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

export function gmailArchiveTitle(count: number): string {
  return count === 1 ? "Archive 1 email" : `Archive ${count} emails`;
}

export function gmailArchiveSummary(count: number, threads: number): string {
  return `${plural(count, "email")} in ${plural(threads, "thread")}`;
}

/** The tool's text beside the card, `reference` its card reference. */
export function gmailArchiveProposalText(
  count: number,
  reference: string,
): string {
  return `Prepared one Gmail approval for ${plural(count, "email")}. Nothing has been archived yet. Do not claim the archive happened until the approved result appears. ${reference}`;
}

/** The approved card's result: the one summary owner of both applies. */
export function summarizeGmailArchive(count: number): string {
  return `Archived ${plural(count, "email")}`;
}

/** The ids trimmed, empties dropped and duplicates removed, in order. */
export function distinctThreadIds(value: readonly string[]): string[] {
  return [...new Set(value.map((id) => id.trim()).filter(Boolean))];
}

function gmailThreadUrl(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`;
}

/** A thread's metadata as `threads/<id>?format=metadata` answers it. */
export interface GmailThreadMetadata {
  id?: string;
  messages?: Array<{
    id?: string;
    threadId?: string;
    labelIds?: string[];
    payload?: { headers?: Array<{ name?: string; value?: string }> };
  }>;
}

type GmailMessageMetadata = NonNullable<GmailThreadMetadata["messages"]>[0];

function header(message: GmailMessageMetadata, name: string): string {
  return (
    message.payload?.headers
      ?.find((entry) => entry.name?.toLowerCase() === name.toLowerCase())
      ?.value?.trim() ?? ""
  );
}

/**
 * Appends `thread`'s inbox messages to `items`, each message id once across
 * the whole proposal (`seen`). `field` shapes a header value before the
 * default applies: the local tool keeps it as it is, the edge cuts it.
 */
export function collectInboxItems(
  thread: GmailThreadMetadata,
  requestedId: string,
  seen: Set<string>,
  items: GmailArchiveItem[],
  field: (value: string, kind: "sender" | "subject") => string = (value) =>
    value,
): void {
  for (const message of thread.messages ?? []) {
    if (!message.id || !message.labelIds?.includes("INBOX")) continue;
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    const threadId = message.threadId ?? thread.id ?? requestedId;
    items.push({
      messageId: message.id,
      threadId,
      sender: field(header(message, "From"), "sender") || "(unknown sender)",
      subject: field(header(message, "Subject"), "subject") || "(no subject)",
      gmailUrl: gmailThreadUrl(threadId),
    });
  }
}

/** The `batchModify` body: exactly the approved ids lose INBOX. */
export function gmailArchiveRequestBody(messageIds: readonly string[]): string {
  return JSON.stringify({ ids: messageIds, removeLabelIds: ["INBOX"] });
}

/** A Gmail message or thread id the gateway accepts. */
export const GMAIL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The gateway's Google account id as a two-phase `site`: printable ASCII,
 * within the client's apply decoder's 253 bound (`gateway/clientMethods.ts`).
 */
export const GOOGLE_SUBJECT_RE = /^[\x21-\x7e]{1,253}$/;

/** The edge's cuts: a sender of 320 UTF-16 units, a subject of 500, plus "…". */
export const GMAIL_SENDER_MAX = 320;
export const GMAIL_SUBJECT_MAX = 500;

const CONTROL_RE = /\p{Cc}/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A shown text: non-empty, within `max` units, no control or lone surrogate. */
function shownText(max: number): Check<string> {
  return (value): value is string =>
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= max &&
    !CONTROL_RE.test(value) &&
    !LONE_SURROGATE_RE.test(value);
}

const gmailId: Check<string> = (value): value is string =>
  typeof value === "string" && GMAIL_ID_RE.test(value);

const itemShape = closed<GmailArchiveItem>({
  messageId: req(gmailId),
  threadId: req(gmailId),
  sender: req(shownText(GMAIL_SENDER_MAX + 1)),
  subject: req(shownText(GMAIL_SUBJECT_MAX + 1)),
  gmailUrl: req((value): value is string => typeof value === "string"),
});

/**
 * The closed proposal check (D-CHECK), on the edge before it answers or
 * applies and on the client before it shows or sends a card: 1 to 200
 * items of exactly the five keys, ids of Gmail's form, each message once,
 * each link the thread's own, and the texts within the edge's cuts.
 */
export function checkGmailArchiveItems(
  value: unknown,
): value is GmailArchiveItem[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !arrayOf(itemShape, MAX_ARCHIVE_MESSAGES)(value, 0)
  )
    return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (seen.has(item.messageId)) return false;
    seen.add(item.messageId);
    if (item.gmailUrl !== gmailThreadUrl(item.threadId)) return false;
  }
  return true;
}

/** One apply result record: the sent message id, possibly archived. */
export interface GmailArchiveRecord {
  messageId: string;
  effects: "possible";
}

/** Whether `record` is exactly the edge's record for `messageId`. */
export function checkGmailArchiveRecord(
  record: unknown,
  messageId: string,
): record is GmailArchiveRecord {
  if (typeof record !== "object" || record === null || Array.isArray(record))
    return false;
  const keys = Object.keys(record);
  const { messageId: id, effects } = record as Record<string, unknown>;
  return (
    keys.length === 2 &&
    keys.includes("messageId") &&
    keys.includes("effects") &&
    id === messageId &&
    effects === "possible"
  );
}
