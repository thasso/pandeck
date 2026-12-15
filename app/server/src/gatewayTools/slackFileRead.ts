/**
 * `slack_file_read` on the edge (Task-1614): the local tool's core, schema
 * and description (`slackFileRead.ts`), run as the calling user with the
 * Slack access view the vault hands the edge. Read-only, no approval, on the
 * client link only (no `file.mcp`).
 *
 * Order: the credential, before any Slack request → the core with the
 * call's byte limit → a plain answer fitted to the answer budget, or a
 * binary as a file answer (`status: "downloaded_file"`, which Pandeck stages
 * and answers as `saved_attachment`) → the credential scan → the answer.
 *
 * Fitting (requester ruling D2): a plain answer whose compact JSON is over
 * {@link ANSWER_BUDGET} keeps the longest prefix of `content`, cut on a code
 * point and ended with "…", that fits with `contentTruncated: true`. With
 * no `content`, or when even an empty one does not fit, the answer is left
 * for the host to refuse as too large.
 *
 * The credential scan (ruling D3): the view's token T and its JSON-escaped
 * form E(T) may occur in no decoded key or string value of the answer's
 * JSON, in its compact serialization, in the file's name or MIME type, or
 * in the assembled file bytes. On a hit the whole answer is withheld with a
 * fixed text and nothing is answered: never redacted. Partial, transformed
 * or derived encodings are not detected.
 *
 * Every failure is a fixed text built from an error's class and integer
 * fields: never a Slack code, body, header, URL, input or the token. An
 * abort is thrown on for the host.
 */
import { Buffer } from "node:buffer";
import {
  SLACK_FILE_DEFAULT_BYTES,
  SLACK_FILE_DOWNLOAD_TIMEOUT_MS,
  SLACK_FILE_MAX_BYTES,
  SLACK_FILE_READ_DESCRIPTION,
  SlackDownloadError,
  runSlackFileRead,
  slackFileReadParamsSchema,
  type SlackFileReadOutcome,
  type SlackFileReadParams,
} from "../slackFileRead.ts";
import { FILE_DEADLINE_MS } from "./confluenceDownload.ts";
import {
  FileResult,
  ToolError,
  type SlackToolDescriptor,
} from "./descriptor.ts";
import { slackReadFailure } from "./slackRead.ts";

/** The compact JSON a plain answer may take: the host's and the link's bound. */
const ANSWER_BUDGET = 60_000;

const SLACK_FILE_TEXT = {
  withheld:
    "The gateway withheld this Slack file: its content contains the gateway's own Slack credential.",
  timedOut: "Slack file download timed out after 15 seconds.",
} as const;

/** A download failure as its fixed text; only integer fields are printed. */
function downloadText(err: SlackDownloadError): string {
  const status = Number.isSafeInteger(err.status) ? err.status : undefined;
  switch (err.code) {
    case "invalid_url":
      return "Slack returned an invalid private file URL.";
    case "unsafe_url":
      return "Slack returned an unsafe private file URL.";
    case "redirect_limit":
      return "Slack file download exceeded the redirect limit.";
    case "unsafe_redirect":
      return "Slack file download redirected to an unsafe URL.";
    case "inaccessible":
      return status !== undefined
        ? `Slack file download is inaccessible (HTTP ${status}).`
        : "Slack file download failed.";
    case "http":
      return status !== undefined
        ? `Slack file download failed with HTTP ${status}.`
        : "Slack file download failed.";
    case "rate_limited":
      return Number.isSafeInteger(err.retryAfterS)
        ? `Slack file download rate limited; retry after ${err.retryAfterS} seconds.`
        : "Slack file download rate limited; try again in a minute.";
    case "failed":
      return "Slack file download failed.";
  }
}

/**
 * The longest prefix of `text` with `n` UTF-16 units at most that does not
 * end inside a surrogate pair: a trailing high surrogate is dropped.
 */
function cut(text: string, n: number): string {
  const code = n > 0 ? text.charCodeAt(n - 1) : 0;
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** `payload` within {@link ANSWER_BUDGET}, as the module comment says. */
function fitted(payload: Record<string, unknown>): Record<string, unknown> {
  const size = (value: unknown) => JSON.stringify(value).length;
  if (size(payload) <= ANSWER_BUDGET) return payload;
  const original = payload.content;
  if (typeof original !== "string" || original.length === 0) return payload;
  const candidate = (n: number) => ({
    ...payload,
    content: `${cut(original, n)}…`,
    contentTruncated: true,
  });
  if (size(candidate(0)) > ANSWER_BUDGET) return payload;
  // The measure is non-decreasing in n, since no cut ends inside a pair:
  // the largest fitting n in [0, length - 1] by bisection.
  let low = 0;
  let high = original.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(candidate(mid)) <= ANSWER_BUDGET) low = mid;
    else high = mid - 1;
  }
  return candidate(low);
}

/** Whether a string, key or nested value of `value` holds one of `forms`. */
function holdsForm(value: unknown, forms: readonly string[]): boolean {
  if (typeof value === "string") return forms.some((f) => value.includes(f));
  if (Array.isArray(value)) return value.some((item) => holdsForm(item, forms));
  if (typeof value === "object" && value !== null)
    return Object.entries(value).some(
      ([key, item]) =>
        forms.some((f) => key.includes(f)) || holdsForm(item, forms),
    );
  return false;
}

/**
 * Throws the withheld text when T or E(T) is anywhere the answer reaches:
 * `json`'s keys and strings, its compact serialization, the file's name and
 * MIME type, and its bytes as one assembled array.
 */
function refuseCredentialEcho(
  token: string,
  json: unknown,
  file?: { name: string; mimeType: string; bytes: Uint8Array },
): void {
  const forms = [...new Set([token, JSON.stringify(token).slice(1, -1)])];
  const serialized = JSON.stringify(json);
  const bytes = file
    ? Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.length)
    : undefined;
  if (
    holdsForm(json, forms) ||
    holdsForm(serialized, forms) ||
    (file !== undefined && holdsForm([file.name, file.mimeType], forms)) ||
    (bytes !== undefined &&
      forms.some((form) => bytes.includes(Buffer.from(form, "utf8"))))
  )
    throw new ToolError(SLACK_FILE_TEXT.withheld);
}

export const slackFileRead: SlackToolDescriptor = {
  name: "slack_file_read",
  description: SLACK_FILE_READ_DESCRIPTION,
  inputSchema: slackFileReadParamsSchema,
  effect: "read",
  actionKey: "slack:read",
  integration: "slack",
  deadlineMs: FILE_DEADLINE_MS,
  maxResultChars: ANSWER_BUDGET,
  file: {
    limitParam: "maxDownloadBytes",
    defaultBytes: SLACK_FILE_DEFAULT_BYTES,
    maxBytes: SLACK_FILE_MAX_BYTES,
  },
  async execute(params, ctx) {
    const maxBytes = ctx.maxFileBytes;
    if (maxBytes === undefined) throw new Error("no file limit");
    // Nothing goes to Slack before the credential.
    const view = await ctx.credential();
    let timeout: AbortSignal | undefined;
    let outcome: SlackFileReadOutcome;
    try {
      outcome = await runSlackFileRead(
        params as SlackFileReadParams,
        {
          token: view.accessToken,
          teamId: view.teamId,
          workspaceHost: view.workspaceHost,
          source: "gateway-user-oauth",
        },
        {
          signal: ctx.signal,
          maxBytes,
          downloadTimeout: () =>
            (timeout = AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS)),
        },
      );
    } catch (err) {
      // By which signal aborted: the caller's first, then the download's.
      if (ctx.signal.aborted) throw err;
      if (timeout?.aborted) throw new ToolError(SLACK_FILE_TEXT.timedOut);
      if (err instanceof SlackDownloadError)
        throw new ToolError(downloadText(err));
      slackReadFailure(err);
    }
    if (outcome.kind === "json") {
      const payload = fitted(outcome.payload);
      refuseCredentialEcho(view.accessToken, payload);
      return payload;
    }
    const json = { ...outcome.payload, status: "downloaded_file" };
    refuseCredentialEcho(view.accessToken, json, outcome.file);
    return new FileResult(json, outcome.file);
  },
};
