/**
 * The Gmail read core (Task-1574): `google_gmail_read` and the thread
 * preview without local state. The label cache is keyed by the context's
 * `cacheKey` (one key for the local user) and bounded in keys.
 */
import { inflateRawSync } from "node:zlib";
import {
  AttachmentExtractionTooLarge,
  readEdgeDocxText,
  readEdgeHtmlText,
} from "./googleAttachmentRead.ts";
import {
  type GoogleReadContext,
  GoogleReadRefusal,
  googleGetJson,
} from "./googleApi.ts";
import type { GoogleJsonEndpoint } from "./googleAnswerShapes.ts";
import { formatLocalDateTime } from "./googleReadTime.ts";

type GmailReadMode = "search" | "thread" | "message";

export type GmailReadParams = {
  mode: GmailReadMode;
  query?: string;
  threadId?: string;
  messageId?: string;
  labelIds?: string[];
  includeSpamTrash?: boolean;
  maxResults?: number;
  maxChars?: number;
  render?: boolean;
};

type GmailListThreadsPage = {
  threads?: Array<{ id?: string; snippet?: string; historyId?: string }>;
  nextPageToken?: string;
  resultSizeEstimate?: number;
};

type GmailLabel = {
  id?: string;
  name?: string;
  type?: "system" | "user";
};

type GmailLabelsResponse = { labels?: GmailLabel[] };

type GmailMessagePartBody = {
  attachmentId?: string;
  size?: number;
  data?: string;
};
type GmailAttachmentResponse = { data?: string; size?: number };

type GmailMessagePart = {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: GmailMessagePartBody;
  parts?: GmailMessagePart[];
};

type GmailMessage = {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  sizeEstimate?: number;
  payload?: GmailMessagePart;
};

type GmailThread = {
  id?: string;
  historyId?: string;
  snippet?: string;
  messages?: GmailMessage[];
};

type NormalizedGmailMessageSummary = {
  id: string | null;
  threadId: string | null;
  date: string | null;
  localDate: string | null;
  from: string | null;
  fromName: string | null;
  fromEmail: string | null;
  to: string | null;
  subject: string;
  snippet: string;
  unread: boolean;
  labels: string[];
  labelIds: string[];
  gmailUrl: string | null;
};

type NormalizedGmailThreadSummary = {
  id: string;
  gmailUrl: string;
  subject: string;
  snippet: string;
  unread: boolean;
  inbox: boolean;
  starred: boolean;
  important: boolean;
  messageCount: number;
  firstDate: string | null;
  latestDate: string | null;
  localFirstDate: string | null;
  localLatestDate: string | null;
  latestFrom: string | null;
  participants: Array<{
    name: string | null;
    email: string | null;
    label: string;
  }>;
  labels: string[];
  labelIds: string[];
  messages: NormalizedGmailMessageSummary[];
};

type NormalizedGmailMessageFull = NormalizedGmailMessageSummary & {
  text: string;
  textCharCount: number;
  truncated: boolean;
  attachments: Array<{
    filename: string;
    mimeType: string | null;
    attachmentId: string | null;
    size: number | null;
  }>;
};

const METADATA_HEADERS = [
  "Subject",
  "From",
  "To",
  "Cc",
  "Date",
  "Message-ID",
  "In-Reply-To",
  "References",
];
const LABEL_CACHE_TTL_MS = 10 * 60 * 1000;
const LABEL_CACHE_MAX_KEYS = 256;
const labelCaches = new Map<
  string,
  { fetchedAt: number; labels: Map<string, string> }
>();

/** Reads Gmail as `google_gmail_read` does and returns the tool's payload. */
export async function runGmailRead(
  params: GmailReadParams,
  ctx: GoogleReadContext,
) {
  const labelMap = await getLabelMap(ctx);

  if (params.mode === "search") {
    const query = params.query?.trim() || "in:inbox";
    const maxResults = clamp(params.maxResults ?? 10, 1, 50);
    const page = await searchThreads({
      ctx,
      query,
      ...(params.labelIds !== undefined ? { labelIds: params.labelIds } : {}),
      includeSpamTrash: params.includeSpamTrash === true,
      maxResults,
    });
    const threads = [] as NormalizedGmailThreadSummary[];
    for (const item of page.threads ?? []) {
      if (!item.id) continue;
      const thread = await getThreadMetadata(item.id, ctx);
      threads.push(normalizeThreadSummary(thread, labelMap, ctx.timeZone));
    }
    threads.sort((a, b) => dateMs(b.latestDate) - dateMs(a.latestDate));
    const renderRequested = params.render === true;
    const payload = {
      mode: "search" as const,
      query,
      resultSizeEstimate: page.resultSizeEstimate ?? null,
      returned: threads.length,
      renderRequested,
      ...(renderRequested
        ? { availableCategories: availableGmailCategories(labelMap) }
        : {}),
      presentationGuidance:
        params.render === true
          ? "The UI renders these Gmail threads as a wide table. Search results intentionally contain metadata/snippets only; expanding a row in the browser loads the thread body without adding it to assistant context. Use mode=thread only if the assistant needs selected body text as context."
          : "Search results are thread-level metadata/snippets only. Use mode=thread with a selected threadId before summarizing email body contents.",
      threads: renderRequested ? threads : threads.map(compactThreadSummary),
    };
    return payload;
  }

  if (params.mode === "thread") {
    const threadId = threadIdOf(params);
    const maxChars = clamp(params.maxChars ?? 12_000, 1_000, 100_000);
    const payload = await getGmailThreadPreview(
      threadId,
      maxChars,
      ctx,
      labelMap,
    );
    return { ...payload, renderRequested: params.render === true };
  }

  if (params.mode === "message") {
    const messageId = messageIdOf(params);
    const maxChars = clamp(params.maxChars ?? 12_000, 1_000, 100_000);
    const message = await getMessageFull(messageId, ctx);
    const normalized = await normalizeMessageFull(
      message,
      labelMap,
      ctx.timeZone,
      maxChars,
      undefined,
      ctx,
    );
    const payload = {
      mode: "message" as const,
      messageId,
      threadId: message.threadId ?? null,
      renderRequested: params.render === true,
      presentationGuidance:
        "This is one selected Gmail message body. Cite gmailUrl when useful.",
      message: normalized,
    };
    return payload;
  }

  throw unsupportedMode(params);
}

function threadIdOf(params: GmailReadParams): string {
  const threadId = params.threadId?.trim();
  if (!threadId)
    throw new GoogleReadRefusal(
      "input",
      "threadId is required when mode=thread.",
    );
  return threadId;
}

function messageIdOf(params: GmailReadParams): string {
  const messageId = params.messageId?.trim();
  if (!messageId)
    throw new GoogleReadRefusal(
      "input",
      "messageId is required when mode=message.",
    );
  return messageId;
}

function unsupportedMode(params: GmailReadParams): GoogleReadRefusal {
  return new GoogleReadRefusal(
    "input",
    `Unsupported Gmail read mode: ${(params as { mode?: string }).mode ?? "(missing)"}`,
    "Unsupported Gmail read mode.",
  );
}

/**
 * `runGmailRead`'s input refusals without a request: the edge raises them
 * before its credential read (the local tool, after the labels, as today).
 */
export function checkGmailReadParams(params: GmailReadParams): void {
  if (params.mode === "search") return;
  if (params.mode === "thread") threadIdOf(params);
  else if (params.mode === "message") messageIdOf(params);
  else throw unsupportedMode(params);
}

/** Forgets every cached label map (tests). */
export function clearGmailLabelCaches(): void {
  labelCaches.clear();
}

/** The thread preview: the thread with its readable attachments' text. */
export async function readGmailThreadPreview(
  ctx: GoogleReadContext,
  threadId: string,
  maxChars: number,
) {
  const labelMap = await getLabelMap(ctx);
  return getGmailThreadPreview(threadId, maxChars, ctx, labelMap, {
    includeReadableAttachments: true,
  });
}

function gmailJson<T>(
  endpoint: GoogleJsonEndpoint,
  pathOrUrl: string,
  ctx: GoogleReadContext,
): Promise<T> {
  return googleGetJson<T>(ctx, endpoint, pathOrUrl);
}

async function getGmailThreadPreview(
  threadId: string,
  maxChars: number,
  ctx: GoogleReadContext,
  labelMap: Map<string, string>,
  options?: { includeReadableAttachments?: boolean },
) {
  const thread = await getThreadFull(threadId, ctx);
  const budget = { remaining: clamp(maxChars, 1_000, 100_000) };
  const fullMessages = sortMessages(thread.messages ?? []);
  const messages: NormalizedGmailMessageFull[] = [];
  for (const message of fullMessages) {
    messages.push(
      await normalizeMessageFull(
        message,
        labelMap,
        ctx.timeZone,
        budget.remaining,
        budget,
        ctx,
      ),
    );
  }
  if (options?.includeReadableAttachments) {
    for (let i = 0; i < messages.length && budget.remaining > 0; i++) {
      const message = messages[i];
      if (message)
        await appendReadableAttachmentText(
          message,
          fullMessages[i],
          ctx,
          budget,
        );
    }
  }
  const summary = normalizeThreadSummary(thread, labelMap, ctx.timeZone);
  const payload = {
    mode: "thread" as const,
    threadId,
    gmailUrl: gmailThreadUrl(threadId),
    subject: summary.subject,
    unread: summary.unread,
    messageCount: messages.length,
    latestDate: summary.latestDate,
    localLatestDate: summary.localLatestDate,
    participants: summary.participants,
    labels: summary.labels,
    labelIds: summary.labelIds,
    availableCategories: availableGmailCategories(labelMap),
    totalTextCharCount: messages.reduce(
      (sum, message) => sum + message.textCharCount,
      0,
    ),
    truncated: messages.some((message) => message.truncated),
    presentationGuidance:
      "This thread body was loaded on demand. Cite gmailUrl when useful; do not duplicate long email text unless the user asks.",
    messages,
  };
  return payload;
}

async function searchThreads({
  ctx,
  query,
  labelIds,
  includeSpamTrash,
  maxResults,
}: {
  ctx: GoogleReadContext;
  query: string;
  labelIds?: string[];
  includeSpamTrash: boolean;
  maxResults: number;
}): Promise<GmailListThreadsPage> {
  const params = new URLSearchParams({
    q: query,
    maxResults: String(maxResults),
    includeSpamTrash: String(includeSpamTrash),
  });
  for (const labelId of labelIds ?? []) {
    const clean = labelId.trim();
    if (clean) params.append("labelIds", clean);
  }
  return gmailJson<GmailListThreadsPage>(
    "gmailThreads",
    `threads?${params}`,
    ctx,
  );
}

async function getThreadMetadata(
  threadId: string,
  ctx: GoogleReadContext,
): Promise<GmailThread> {
  const params = metadataParams();
  return gmailJson<GmailThread>(
    "gmailThread",
    `threads/${encodeURIComponent(threadId)}?${params}`,
    ctx,
  );
}

async function getThreadFull(
  threadId: string,
  ctx: GoogleReadContext,
): Promise<GmailThread> {
  return gmailJson<GmailThread>(
    "gmailThread",
    `threads/${encodeURIComponent(threadId)}?format=full`,
    ctx,
  );
}

async function getMessageFull(
  messageId: string,
  ctx: GoogleReadContext,
): Promise<GmailMessage> {
  return gmailJson<GmailMessage>(
    "gmailMessage",
    `messages/${encodeURIComponent(messageId)}?format=full`,
    ctx,
  );
}

async function getMessageAttachment(
  messageId: string,
  attachmentId: string,
  ctx: GoogleReadContext,
): Promise<GmailAttachmentResponse> {
  return gmailJson<GmailAttachmentResponse>(
    "gmailAttachment",
    `messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    ctx,
  );
}

function metadataParams(): URLSearchParams {
  const params = new URLSearchParams({ format: "metadata" });
  for (const header of METADATA_HEADERS)
    params.append("metadataHeaders", header);
  return params;
}

async function getLabelMap(
  ctx: GoogleReadContext,
): Promise<Map<string, string>> {
  const cached = labelCaches.get(ctx.cacheKey);
  if (cached && Date.now() - cached.fetchedAt < LABEL_CACHE_TTL_MS)
    return cached.labels;
  const response = await googleGetJson<GmailLabelsResponse>(
    ctx,
    "gmailLabels",
    "labels",
  );
  const map = new Map<string, string>();
  for (const label of response.labels ?? []) {
    if (label.id) map.set(label.id, label.name || label.id);
  }
  labelCaches.delete(ctx.cacheKey);
  labelCaches.set(ctx.cacheKey, { fetchedAt: Date.now(), labels: map });
  while (labelCaches.size > LABEL_CACHE_MAX_KEYS) {
    const oldest = labelCaches.keys().next().value;
    if (oldest === undefined) break;
    labelCaches.delete(oldest);
  }
  return map;
}

function normalizeThreadSummary(
  thread: GmailThread,
  labelMap: Map<string, string>,
  timeZone: string,
): NormalizedGmailThreadSummary {
  const messages = sortMessages(thread.messages ?? []);
  const summaries = messages.map((message) =>
    normalizeMessageSummary(message, labelMap, timeZone),
  );
  const allLabelIds = unique(
    messages.flatMap((message) => message.labelIds ?? []),
  );
  const latest = messages[messages.length - 1];
  const first = messages[0];
  const subject = latest
    ? header(latest, "Subject") ||
      summaries.find((m) => m.subject)?.subject ||
      "(no subject)"
    : "(no subject)";
  const participants = participantList(messages);
  return {
    id: thread.id ?? latest?.threadId ?? "",
    gmailUrl: gmailThreadUrl(thread.id ?? latest?.threadId ?? ""),
    subject,
    snippet: cleanSnippet(
      thread.snippet ||
        latest?.snippet ||
        summaries[summaries.length - 1]?.snippet ||
        "",
    ),
    unread: allLabelIds.includes("UNREAD"),
    inbox: allLabelIds.includes("INBOX"),
    starred: allLabelIds.includes("STARRED"),
    important: allLabelIds.includes("IMPORTANT"),
    messageCount: messages.length,
    firstDate: first ? isoDate(first) : null,
    latestDate: latest ? isoDate(latest) : null,
    localFirstDate: first
      ? formatLocalDateTime(isoDate(first), timeZone)
      : null,
    localLatestDate: latest
      ? formatLocalDateTime(isoDate(latest), timeZone)
      : null,
    latestFrom: latest ? header(latest, "From") || null : null,
    participants,
    labels: labelsFor(allLabelIds, labelMap),
    labelIds: allLabelIds,
    messages: summaries,
  };
}

function compactThreadSummary(thread: NormalizedGmailThreadSummary) {
  return {
    id: thread.id,
    gmailUrl: thread.gmailUrl,
    subject: thread.subject,
    snippet: thread.snippet,
    unread: thread.unread,
    messageCount: thread.messageCount,
    localLatestDate: thread.localLatestDate,
    latestFrom: thread.latestFrom,
    participants: thread.participants,
    labels: thread.labels,
  };
}

function normalizeMessageSummary(
  message: GmailMessage,
  labelMap: Map<string, string>,
  timeZone: string,
): NormalizedGmailMessageSummary {
  const labelIds = message.labelIds ?? [];
  const from = header(message, "From") || null;
  const parsedFrom = parseAddress(from);
  const date = isoDate(message);
  return {
    id: message.id ?? null,
    threadId: message.threadId ?? null,
    date,
    localDate: formatLocalDateTime(date, timeZone),
    from,
    fromName: parsedFrom.name,
    fromEmail: parsedFrom.email,
    to: header(message, "To") || null,
    subject: header(message, "Subject") || "(no subject)",
    snippet: cleanSnippet(message.snippet ?? ""),
    unread: labelIds.includes("UNREAD"),
    labels: labelsFor(labelIds, labelMap),
    labelIds,
    gmailUrl: message.threadId ? gmailThreadUrl(message.threadId) : null,
  };
}

async function normalizeMessageFull(
  message: GmailMessage,
  labelMap: Map<string, string>,
  timeZone: string,
  maxChars: number,
  sharedBudget?: { remaining: number },
  ctx?: GoogleReadContext,
): Promise<NormalizedGmailMessageFull> {
  const summary = normalizeMessageSummary(message, labelMap, timeZone);
  const extracted = await extractMessageText(
    message.payload,
    ctx,
    sharedBudget?.remaining ?? maxChars,
  );
  const available = sharedBudget
    ? Math.max(0, sharedBudget.remaining)
    : maxChars;
  const text =
    extracted.text.length > available
      ? `${extracted.text.slice(0, Math.max(0, available))}…`
      : extracted.text;
  if (sharedBudget)
    sharedBudget.remaining = Math.max(0, sharedBudget.remaining - text.length);
  return {
    ...summary,
    text,
    textCharCount: text.length,
    truncated: extracted.truncated || extracted.text.length > available,
    attachments: extracted.attachments,
  };
}

function sortMessages(messages: GmailMessage[]): GmailMessage[] {
  return [...messages].sort((a, b) => dateMs(isoDate(a)) - dateMs(isoDate(b)));
}

function header(message: GmailMessage, name: string): string {
  const value = message.payload?.headers?.find(
    (h) => h.name?.toLowerCase() === name.toLowerCase(),
  )?.value;
  return value?.trim() ?? "";
}

function isoDate(message: GmailMessage): string | null {
  const internal = Number(message.internalDate);
  if (Number.isFinite(internal) && internal > 0)
    return new Date(internal).toISOString();
  const rawDate = header(message, "Date");
  if (!rawDate) return null;
  const parsed = new Date(rawDate);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function participantList(
  messages: GmailMessage[],
): Array<{ name: string | null; email: string | null; label: string }> {
  const out: Array<{
    name: string | null;
    email: string | null;
    label: string;
  }> = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const parsed = parseAddress(header(message, "From") || null);
    const key = (parsed.email || parsed.label).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= 8) break;
  }
  return out;
}

function parseAddress(value: string | null): {
  name: string | null;
  email: string | null;
  label: string;
} {
  const clean = (value ?? "").trim();
  if (!clean) return { name: null, email: null, label: "" };
  const match = clean.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>/);
  const email =
    (
      match?.[2] ??
      clean.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ??
      ""
    ).trim() || null;
  const rawName = (match?.[1] ?? "").trim().replace(/^"|"$/g, "") || null;
  const label = rawName && email ? `${rawName} <${email}>` : email || clean;
  return { name: rawName, email, label };
}

function labelsFor(
  labelIds: string[],
  labelMap: Map<string, string>,
): string[] {
  return unique(labelIds.map((id) => labelMap.get(id) ?? id));
}

function availableGmailCategories(
  labelMap: Map<string, string>,
): Array<{ id: string; name: string }> {
  return [...labelMap.entries()]
    .filter(([id]) => id.startsWith("CATEGORY_"))
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function extractMessageText(
  payload: GmailMessagePart | undefined,
  ctx?: GoogleReadContext,
  maxChars = 100_000,
): Promise<{
  text: string;
  truncated: boolean;
  attachments: Array<{
    filename: string;
    mimeType: string | null;
    attachmentId: string | null;
    size: number | null;
  }>;
}> {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: Array<{
    filename: string;
    mimeType: string | null;
    attachmentId: string | null;
    size: number | null;
  }> = [];

  const visit = (part: GmailMessagePart | undefined) => {
    if (!part) return;
    const filename = part.filename?.trim();
    const attachmentId = part.body?.attachmentId ?? null;
    if (filename || attachmentId) {
      attachments.push({
        filename: filename || "attachment",
        mimeType: part.mimeType ?? null,
        attachmentId,
        size: part.body?.size ?? null,
      });
      return;
    }
    const decoded = part.body?.data ? decodeBase64Url(part.body.data) : "";
    if (decoded && part.mimeType === "text/plain") plain.push(decoded);
    else if (decoded && part.mimeType === "text/html") html.push(decoded);
    for (const child of part.parts ?? []) visit(child);
  };

  visit(payload);
  let truncated = false;
  let text = plain.join("\n\n");
  if (!plain.length) {
    const parts: string[] = [];
    let remaining = maxChars;
    let byteBudget = ctx?.policy.attachmentExtraction?.maxTotalBytes ?? 0;
    for (const raw of html) {
      if (ctx?.policy.attachmentExtraction) {
        if (remaining <= 0 || byteBudget <= 0) {
          truncated = true;
          break;
        }
        const buffer = Buffer.from(raw);
        const limits = {
          ...ctx.policy.attachmentExtraction,
          maxTotalBytes: byteBudget,
        };
        const result = await readEdgeHtmlText(
          buffer,
          limits,
          remaining,
          ctx.signal,
        );
        parts.push(result.text);
        remaining = Math.max(0, remaining - result.text.length - 2);
        byteBudget -= Math.min(
          buffer.length,
          limits.maxEntryBytes,
          limits.maxTotalBytes,
        );
        truncated ||= result.truncated;
        if (result.truncated) break;
      } else parts.push(stripHtml(raw));
    }
    text = parts.join("\n\n");
  }
  return { text: text.trim(), attachments, truncated };
}

function decodeBase64Url(value: string): string {
  return decodeBase64UrlBuffer(value).toString("utf8");
}

function decodeBase64UrlBuffer(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
}

async function appendReadableAttachmentText(
  message: NormalizedGmailMessageFull,
  raw: GmailMessage | undefined,
  ctx: GoogleReadContext,
  budget: { remaining: number },
): Promise<void> {
  if (!raw?.id || budget.remaining <= 0) return;
  const blocks: string[] = [];
  let attachmentTruncated = false;
  for (const attachment of message.attachments) {
    if (
      !attachment.attachmentId ||
      budget.remaining <= 0 ||
      !isReadableAttachment(attachment.filename, attachment.mimeType)
    )
      continue;
    const skip = () => {
      const note = `Attachment: ${attachment.filename} (not read through the gateway: too large)`;
      const separatorChars = blocks.length || message.text ? 7 : 0;
      const block = note.slice(
        0,
        Math.max(0, budget.remaining - separatorChars),
      );
      budget.remaining = Math.max(
        0,
        budget.remaining - separatorChars - block.length,
      );
      if (block) blocks.push(block);
      attachmentTruncated = true;
    };
    if (!ctx.policy.attachmentFits(attachment.size)) {
      skip();
      continue;
    }
    const response = await getMessageAttachment(
      raw.id,
      attachment.attachmentId,
      ctx,
    );
    if (!response.data) continue;
    const header = `Attachment: ${attachment.filename}${attachment.mimeType ? ` (${attachment.mimeType})` : ""}`;
    const available = Math.max(0, budget.remaining - header.length - 2);
    let extracted: { text: string; truncated: boolean };
    try {
      const buffer = decodeBase64UrlBuffer(response.data);
      const mime = attachment.mimeType?.toLowerCase();
      const docx =
        attachment.filename.toLowerCase().endsWith(".docx") ||
        mime ===
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const html =
        mime === "text/html" || /\.html?$/i.test(attachment.filename);
      extracted =
        ctx.policy.attachmentExtraction && (docx || html)
          ? await (docx ? readEdgeDocxText : readEdgeHtmlText)(
              buffer,
              ctx.policy.attachmentExtraction,
              available,
              ctx.signal,
            )
          : extractReadableAttachmentText(
              buffer,
              attachment.filename,
              attachment.mimeType,
            );
      if (!extracted.text && extracted.truncated) {
        skip();
        continue;
      }
    } catch (err) {
      if (!(err instanceof AttachmentExtractionTooLarge)) throw err;
      skip();
      continue;
    }
    if (!extracted.text.trim()) continue;
    const body =
      extracted.text.length > available
        ? `${extracted.text.slice(0, available)}…`
        : extracted.text;
    attachmentTruncated =
      attachmentTruncated ||
      extracted.truncated ||
      extracted.text.length > available;
    budget.remaining = Math.max(
      0,
      budget.remaining - header.length - body.length - 2,
    );
    blocks.push(`${header}\n${body}`);
  }
  if (!blocks.length) {
    message.truncated ||= attachmentTruncated;
    return;
  }
  const appended = `${message.text ? `${message.text}\n\n---\n\n` : ""}${blocks.join("\n\n---\n\n")}`;
  message.text = appended;
  message.textCharCount = appended.length;
  message.truncated =
    message.truncated || attachmentTruncated || budget.remaining <= 0;
}

function isReadableAttachment(
  filename: string,
  mimeType: string | null,
): boolean {
  const lower = filename.toLowerCase();
  const mime = (mimeType ?? "").toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    lower.endsWith(".docx") ||
    lower.endsWith(".txt") ||
    lower.endsWith(".md") ||
    lower.endsWith(".html") ||
    lower.endsWith(".htm")
  );
}

function extractReadableAttachmentText(
  buffer: Buffer,
  filename: string,
  mimeType: string | null,
): { text: string; truncated: boolean } {
  const lower = filename.toLowerCase();
  const mime = (mimeType ?? "").toLowerCase();
  if (
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    lower.endsWith(".docx")
  ) {
    return { text: extractDocxText(buffer), truncated: false };
  }
  const raw = buffer.toString("utf8");
  if (mime === "text/html" || lower.endsWith(".html") || lower.endsWith(".htm"))
    return { text: stripHtml(raw), truncated: false };
  return { text: raw.trim(), truncated: false };
}

function extractDocxText(buffer: Buffer): string {
  const parts = readZipEntries(buffer)
    .filter((entry) =>
      /^word\/(document|header\d*|footer\d*)\.xml$/i.test(entry.name),
    )
    .sort((a, b) =>
      a.name === "word/document.xml"
        ? -1
        : b.name === "word/document.xml"
          ? 1
          : a.name.localeCompare(b.name),
    )
    .map((entry) => docxXmlToText(entry.data.toString("utf8")))
    .filter(Boolean);
  return parts.join("\n\n").trim();
}

type ZipEntry = { name: string; data: Buffer };

function readZipEntries(buffer: Buffer): ZipEntry[] {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) return [];
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];
  let offset = centralDirectoryOffset;
  while (
    offset + 46 <= buffer.length &&
    buffer.readUInt32LE(offset) === 0x02014b50
  ) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart =
      localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const data =
      method === 0
        ? compressed
        : method === 8
          ? inflateRawSync(compressed)
          : Buffer.alloc(0);
    if (data.length) entries.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 66_000);
  for (let offset = buffer.length - 22; offset >= min; offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function docxXmlToText(xml: string): string {
  return decodeHtmlEntities(
    xml
      .replace(/<w:tab\b[^>]*\/>/gi, "\t")
      .replace(/<w:br\b[^>]*\/>/gi, "\n")
      .replace(/<\/w:p>/gi, "\n")
      .replace(/<\/w:tr>/gi, "\n")
      .replace(/<\/w:tc>/gi, "\t")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripHtml(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    );
}

function gmailThreadUrl(threadId: string): string {
  return threadId
    ? `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`
    : "";
}

function cleanSnippet(value: string): string {
  return decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
}

function dateMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
