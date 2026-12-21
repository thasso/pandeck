/**
 * Fixtures for Jira's attachment listing and download (Task-1704): a fake
 * site and cloud id, deterministic bytes whose digest the tests compute from
 * the fixture itself, and a recording `fetch` stub with streamed bodies that
 * honour the request's signal and record a cancel. Every value is fake; no
 * request leaves the process.
 */
import { createHash } from "node:crypto";

export const FIXTURE_SITE = "example.atlassian.net";
/** A UUID, as Atlassian's are; visibly not a real one. */
export const FIXTURE_CLOUD_ID = "00000000-0000-4000-8000-0000000a77ac";
export const FIXTURE_API_CONFIG = {
  jiraHost: FIXTURE_SITE,
  atlassianEmail: "me@example.test",
  atlassianToken: "fake-jira-api-token",
};
export const FIXTURE_BEARER_CONFIG = {
  jiraHost: FIXTURE_SITE,
  cloudId: FIXTURE_CLOUD_ID,
  bearerToken: "fake-jira-bearer-token",
};

/** `size` bytes of the `i % 251` pattern. */
export function fixtureBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 251;
  return bytes;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** One attachment as Jira's REST API v3 describes it, URLs included. */
export function rawAttachment(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    self: `https://${FIXTURE_SITE}/rest/api/3/attachment/${id}`,
    id,
    filename: `file-${id}.pdf`,
    author: {
      accountId: "5b10ac8d82e05b22cc7d4ef5",
      displayName: "Ada Lovelace",
      self: `https://${FIXTURE_SITE}/rest/api/3/user?accountId=x`,
    },
    created: "2026-12-01T10:00:00.000+0000",
    size: 3,
    mimeType: "application/pdf",
    content: `https://${FIXTURE_SITE}/rest/api/3/attachment/content/${id}`,
    thumbnail: `https://${FIXTURE_SITE}/rest/api/3/attachment/thumbnail/${id}`,
    ...overrides,
  };
}

/** A JSON body padded with trailing spaces to exactly `bytes` UTF-8 bytes. */
export function paddedJson(value: unknown, bytes: number): string {
  const json = JSON.stringify(value);
  const used = Buffer.byteLength(json);
  if (used > bytes) throw new Error(`fixture JSON is ${used} bytes`);
  return json + " ".repeat(bytes - used);
}

interface SeenRequest {
  url: URL;
  method: string;
  signal: AbortSignal | undefined;
  authorization: string | null;
}

/**
 * A body streamed in `chunkBytes` pieces. With `hangAfter`, it stops after
 * that many chunks until `signal` aborts, then errors with its reason, as
 * fetch's body does. `onCancel` runs when the reader cancels.
 */
export function streamedBody(
  bytes: Uint8Array,
  options: {
    chunkBytes?: number;
    hangAfter?: number;
    signal?: AbortSignal | null | undefined;
    onCancel?: () => void;
  } = {},
): ReadableStream<Uint8Array> {
  const chunk = options.chunkBytes ?? 1024 * 1024;
  let offset = 0;
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.hangAfter !== undefined && sent >= options.hangAfter) {
        const signal = options.signal;
        return new Promise<void>((resolve) => {
          const fail = () => {
            controller.error(signal?.reason);
            resolve();
          };
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        });
      }
      if (offset >= bytes.byteLength) controller.close();
      else {
        controller.enqueue(bytes.slice(offset, offset + chunk));
        offset += chunk;
        sent += 1;
      }
      return undefined;
    },
    cancel() {
      options.onCancel?.();
    },
  });
}

/** A response that waits for `signal` to abort and rejects with its reason. */
export function pendingUntilAbort(
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  return new Promise((_resolve, reject) => {
    // An aborted fetch rejects with the signal's reason, an AbortError.
    const fail = () => reject(signal?.reason as Error);
    if (signal?.aborted) fail();
    else signal?.addEventListener("abort", fail, { once: true });
  });
}

/** A `fetch` that records every request and answers through `handler`. */
export function recordingFetch(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
): {
  fetch: (input: URL | string, init?: RequestInit) => Promise<Response>;
  seen: SeenRequest[];
} {
  const seen: SeenRequest[] = [];
  return {
    seen,
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      seen.push({
        url,
        method: init.method ?? "GET",
        signal: init.signal ?? undefined,
        authorization: new Headers(init.headers).get("authorization"),
      });
      return handler(url, init);
    },
  };
}

/**
 * Jira's issue read for OPS-1's attachments (A4): two entries that tie on
 * `created`, a newer one in another offset without an author, and one
 * without a numeric id, which the listing drops.
 */
export function issueAttachmentsBody(): Record<string, unknown> {
  return {
    id: "20001",
    key: "OPS-1",
    self: `https://${FIXTURE_SITE}/rest/api/3/issue/20001`,
    fields: {
      attachment: [
        rawAttachment("10001", { filename: "a.pdf" }),
        rawAttachment("abc", { filename: "dropped.bin" }),
        rawAttachment("10003", {
          filename: "b.png",
          mimeType: "image/png",
          size: 2048,
          created: "2026-12-01T11:30:00.000+0100",
          author: undefined,
        }),
        rawAttachment("10002", {
          filename: "c.txt",
          mimeType: "text/plain",
          size: 12,
        }),
      ],
    },
  };
}

/**
 * `jira_lookup {kind: "attachments", issue: "OPS-1", maxResults: 2}` over
 * {@link issueAttachmentsBody}, written out by hand: 10003 (10:30Z) first,
 * then the tie at 10:00Z by id descending, so 10002; 10001 is on page two.
 */
export function attachmentsLookupPayload(host: string) {
  return {
    kind: "attachments",
    issue: { key: "OPS-1", issueUrl: `https://${host}/browse/OPS-1` },
    total: 3,
    startAt: 0,
    returned: 2,
    nextStartAt: 2,
    attachments: [
      {
        id: "10003",
        filename: "b.png",
        mimeType: "image/png",
        size: 2048,
        created: "2026-12-01T11:30:00.000+0100",
        author: null,
      },
      {
        id: "10002",
        filename: "c.txt",
        mimeType: "text/plain",
        size: 12,
        created: "2026-12-01T10:00:00.000+0000",
        author: "Ada Lovelace",
      },
    ],
  };
}
