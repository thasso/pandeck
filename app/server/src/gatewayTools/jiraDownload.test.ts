/**
 * The edge's `jira_download_attachment` (Task-1704 PR-A, A10) through the
 * real host's file path, with only `fetch` stubbed: the local tool's schema
 * and description, the file answer's bytes equal to the fixture's, and every
 * failure branch as its fixed text. A marker in each body, name and URL Jira
 * or the caller sends never reaches an answer or a log line. Input refusals
 * send nothing and read no credential. Limits are the route contract's
 * numbers (52,428,800 and 104,857,600), never the implementation's
 * constants; digests come from the fixture bytes. Every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { setRetrySleepForTests } from "../httpRetry.ts";
import {
  FIXTURE_CLOUD_ID,
  FIXTURE_SITE,
  fixtureBytes,
  paddedJson,
  pendingUntilAbort,
  rawAttachment,
  recordingFetch,
  sha256,
  streamedBody,
} from "../test/jiraAttachmentFixtures.ts";
import {
  JIRA_DOWNLOAD_DESCRIPTION,
  JIRA_DOWNLOAD_SCHEMA,
} from "../jiraAttachments.ts";
import { encodeAtlassianCredential } from "./atlassian.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import { JIRA_DOWNLOAD_TEXT, jiraDownloadAttachment } from "./jiraDownload.ts";
import { EDGE_TOOLS } from "./tools.ts";

const MARK = "MARKER-a10-3d9e";
const DEFAULT_LIMIT = 52_428_800;
const CAP = 104_857_600;
const FAKE = { site: FIXTURE_SITE, email: "a@x.test", token: "fake-a10" };
const ACCESS = "fake-a10-access";
const BASIC_REJECTED =
  "Atlassian rejected the credential; reconnect Jira in Pandeck's Settings.";
const OAUTH_REJECTED =
  "Atlassian rejected the credential; sign in with Atlassian again on the gateway's page.";
const METADATA_PATH = "/rest/api/3/attachment/10042";
const CONTENT_PATH = "/rest/api/3/attachment/content/10042";
const PDF = fixtureBytes(4096);

// Retries of a network failure or a 5xx run without their backoff.
beforeEach(() => {
  setRetrySleepForTests(() => Promise.resolve());
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRetrySleepForTests(null);
});

/** A caller with the output seam, settled at once; counts credential reads. */
function caller(
  options: { signal?: AbortSignal; oauth?: boolean } = {},
): ToolCaller & { reads: number } {
  const credential = options.oauth
    ? JSON.stringify({
        kind: "atlassian-oauth",
        site: FAKE.site,
        cloudId: FIXTURE_CLOUD_ID,
        accessToken: ACCESS,
        expiresAt: Date.now() + 60_000,
      })
    : encodeAtlassianCredential(FAKE);
  const result = {
    clientId: "client-1",
    exposed: () => true,
    reads: 0,
    credential: () => {
      result.reads += 1;
      return Promise.resolve({ ok: true as const, credential });
    },
    onSettled: (fn: () => void) => queueMicrotask(fn),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  return result;
}

function edge(tool = jiraDownloadAttachment) {
  const lines: string[] = [];
  const host = createToolHost([tool], { log: (line) => lines.push(line) });
  return { host, lines };
}

/** The Jira path, without an OAuth `/ex/jira/<cloudId>` prefix. */
const pathOf = (url: URL) => url.pathname.replace(/^\/ex\/jira\/[^/]+/, "");

/**
 * `fetch` answering `answer` first, else a PDF attachment 10042 of the
 * fixture's bytes; records each request.
 */
function stubFetch(
  answer?: (
    path: string,
    init: RequestInit,
  ) => Response | Promise<Response> | undefined,
) {
  const { fetch, seen } = recordingFetch(async (url, init) => {
    const path = pathOf(url);
    const answered = await answer?.(path, init);
    if (answered) return answered;
    if (path === METADATA_PATH)
      return Response.json(
        rawAttachment("10042", {
          filename: "report.pdf",
          size: PDF.byteLength,
        }),
      );
    if (path === CONTENT_PATH)
      return new Response(new Uint8Array(PDF), {
        headers: { "content-type": "application/pdf" },
      });
    return new Response("", { status: 404 });
  });
  vi.stubGlobal("fetch", vi.fn(fetch));
  return seen;
}

test("the edge tool has the local tool's schema and description, a 150 s deadline and the file limits", async () => {
  const { jiraDownloadAttachmentTool } =
    await import("../tools/jira/jiraTools.ts");
  assert.equal(jiraDownloadAttachment.inputSchema, JIRA_DOWNLOAD_SCHEMA);
  assert.deepEqual(
    jiraDownloadAttachmentTool.parameters,
    jiraDownloadAttachment.inputSchema,
  );
  assert.equal(
    jiraDownloadAttachmentTool.description,
    jiraDownloadAttachment.description,
  );
  assert.equal(jiraDownloadAttachment.description, JIRA_DOWNLOAD_DESCRIPTION);
  assert.equal(jiraDownloadAttachment.deadlineMs, 150_000);
  assert.equal(jiraDownloadAttachment.effect, "read");
  assert.equal(jiraDownloadAttachment.actionKey, "jira:read");
  assert.equal(jiraDownloadAttachment.integration, "atlassian");
  const { limitParam, defaultBytes, maxBytes, mcp } =
    jiraDownloadAttachment.file!;
  assert.deepEqual(
    { limitParam, defaultBytes, maxBytes },
    { limitParam: "maxBytes", defaultBytes: DEFAULT_LIMIT, maxBytes: CAP },
  );
  // Its `/mcp` form, pinned in `mcpFiles.test.ts`.
  assert.ok(mcp);
  const listed = createToolHost(EDGE_TOOLS, { log: () => {} })
    .list(() => true)
    .find((tool) => tool.name === "jira_download_attachment");
  assert.ok(listed?.file);
});

test("through the real host the file answer is the fixture's bytes beside the attachment's fields", async () => {
  const seen = stubFetch();
  const { host } = edge();
  const answer = await host.callForClient(
    "jira_download_attachment",
    { attachmentId: " 10042 " },
    caller(),
  );
  assert.ok(answer.ok && answer.file, JSON.stringify(answer));
  assert.equal(
    answer.text,
    JSON.stringify({
      status: "saved_attachment",
      attachment: {
        id: "10042",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 4096,
        created: "2026-12-01T10:00:00.000+0000",
        author: "Ada Lovelace",
      },
    }),
  );
  assert.equal(answer.file.name, "report.pdf");
  assert.equal(answer.file.mimeType, "application/pdf");
  assert.equal(answer.file.size, 4096);
  assert.equal(answer.file.sha256, sha256(fixtureBytes(4096)));
  assert.deepEqual(answer.file.bytes, fixtureBytes(4096));
  assert.deepEqual(
    seen.map((request) => `${request.url.origin}${request.url.pathname}`),
    [
      `https://${FIXTURE_SITE}${METADATA_PATH}`,
      `https://${FIXTURE_SITE}${CONTENT_PATH}`,
    ],
  );
  for (const request of seen) assert.ok(request.signal);
});

test("the OAuth path reads and downloads through the API gateway prefix with Bearer", async () => {
  const seen = stubFetch();
  const { host } = edge();
  const answer = await host.callForClient(
    "jira_download_attachment",
    { attachmentId: "10042" },
    caller({ oauth: true }),
  );
  assert.ok(answer.ok && answer.file?.size === 4096);
  assert.equal(seen.length, 2);
  for (const request of seen) {
    assert.equal(request.url.origin, "https://api.atlassian.com");
    assert.ok(
      request.url.pathname.startsWith(`/ex/jira/${FIXTURE_CLOUD_ID}/`),
      request.url.pathname,
    );
    assert.equal(request.authorization, `Bearer ${ACCESS}`);
  }
});

test("the metadata's content URL is never followed", async () => {
  const seen = stubFetch((path) =>
    path === METADATA_PATH
      ? Response.json(
          rawAttachment("10042", {
            filename: "report.pdf",
            size: PDF.byteLength,
            content: `https://evil.test/${MARK}`,
            self: `https://evil.test/${MARK}/self`,
          }),
        )
      : undefined,
  );
  const { host } = edge();
  const answer = await host.callForClient(
    "jira_download_attachment",
    { attachmentId: "10042" },
    caller(),
  );
  assert.ok(answer.ok && answer.file);
  assert.ok(seen.every((request) => request.url.host === FIXTURE_SITE));
  assert.ok(!answer.text.includes(MARK));
});

const marked = (status: number) =>
  new Response(`${MARK} body https://${MARK}.invalid/x`, { status });

/** Metadata naming the marker, with `size` declared (or not). */
const markedMetadata = (size?: number) =>
  Response.json(
    rawAttachment("10042", {
      filename: `${MARK}.pdf`,
      content: `https://${MARK}.invalid/content`,
      size,
    }),
  );

/** One branch: the call's args, the fetch answer, the expected text. */
interface Branch {
  name: string;
  args?: Record<string, unknown>;
  answer: (path: string) => Response | Promise<Response> | undefined;
  oauth?: boolean;
  expected: string;
  /** Whether the content was requested. */
  content: boolean;
}

const BRANCHES: Branch[] = [
  ...([401, 403] as const).flatMap((status) => [
    {
      name: `metadata ${status}`,
      answer: (path: string) =>
        path === METADATA_PATH ? marked(status) : undefined,
      expected: BASIC_REJECTED,
      content: false,
    },
    {
      name: `metadata ${status} (OAuth)`,
      oauth: true,
      answer: (path: string) =>
        path === METADATA_PATH ? marked(status) : undefined,
      expected: OAUTH_REJECTED,
      content: false,
    },
    {
      name: `content ${status}`,
      answer: (path: string) =>
        path === CONTENT_PATH ? marked(status) : undefined,
      expected: BASIC_REJECTED,
      content: true,
    },
  ]),
  {
    name: "metadata 404",
    answer: (path) => (path === METADATA_PATH ? marked(404) : undefined),
    expected: JIRA_DOWNLOAD_TEXT.notFound,
    content: false,
  },
  {
    name: "content 404",
    answer: (path) => (path === CONTENT_PATH ? marked(404) : undefined),
    expected: JIRA_DOWNLOAD_TEXT.notFound,
    content: true,
  },
  {
    name: "metadata 500",
    answer: (path) => (path === METADATA_PATH ? marked(500) : undefined),
    expected: JIRA_DOWNLOAD_TEXT.downloadFailed,
    content: false,
  },
  {
    name: "content 500",
    answer: (path) => (path === CONTENT_PATH ? marked(500) : undefined),
    expected: JIRA_DOWNLOAD_TEXT.downloadFailed,
    content: true,
  },
  {
    name: "metadata unparsable",
    answer: (path) =>
      path === METADATA_PATH ? new Response(`{${MARK}`) : undefined,
    expected: JIRA_DOWNLOAD_TEXT.downloadFailed,
    content: false,
  },
  {
    name: "a network failure",
    answer: (path) =>
      path === CONTENT_PATH
        ? Promise.reject(new TypeError(`fetch failed ${MARK}`))
        : undefined,
    expected: JIRA_DOWNLOAD_TEXT.downloadFailed,
    content: true,
  },
  {
    name: "metadata over the 256 KiB read",
    answer: (path) =>
      path === METADATA_PATH
        ? new Response(
            paddedJson(
              rawAttachment("10042", { filename: `${MARK}.pdf` }),
              256 * 1024 + 1,
            ),
          )
        : undefined,
    expected: JIRA_DOWNLOAD_TEXT.metadataTooLarge,
    content: false,
  },
  {
    name: "the declared size one past the default",
    answer: (path) =>
      path === METADATA_PATH ? markedMetadata(DEFAULT_LIMIT + 1) : undefined,
    expected: JIRA_DOWNLOAD_TEXT.tooLarge(DEFAULT_LIMIT, CAP),
    content: false,
  },
  {
    name: "the declared size one past the cap, despite an over-ask",
    args: { attachmentId: "10042", maxBytes: 999_999_999 },
    answer: (path) =>
      path === METADATA_PATH ? markedMetadata(CAP + 1) : undefined,
    expected: JIRA_DOWNLOAD_TEXT.tooLarge(CAP, CAP),
    content: false,
  },
  {
    name: "the content-length over the limit",
    args: { attachmentId: "10042", maxBytes: 4 },
    answer: (path) =>
      path === METADATA_PATH
        ? markedMetadata()
        : path === CONTENT_PATH
          ? new Response("hello", { headers: { "content-length": "5" } })
          : undefined,
    expected: JIRA_DOWNLOAD_TEXT.tooLarge(4, CAP),
    content: true,
  },
  {
    name: "the streamed size over the limit",
    args: { attachmentId: "10042", maxBytes: 4 },
    answer: (path) =>
      path === METADATA_PATH
        ? markedMetadata(3)
        : path === CONTENT_PATH
          ? new Response(streamedBody(new TextEncoder().encode(`${MARK}!`)))
          : undefined,
    expected: JIRA_DOWNLOAD_TEXT.tooLarge(4, CAP),
    content: true,
  },
];

for (const branch of BRANCHES)
  test(`a failure answers its fixed text, no marker in it or the log: ${branch.name}`, async () => {
    const seen = stubFetch(branch.answer);
    const { host, lines } = edge();
    const answer = await host.callForClient(
      "jira_download_attachment",
      branch.args ?? { attachmentId: "10042" },
      caller(branch.oauth ? { oauth: true } : {}),
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: branch.expected,
    });
    assert.equal(
      seen.some((request) => pathOf(request.url) === CONTENT_PATH),
      branch.content,
    );
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.doesNotMatch(line, new RegExp(MARK));
      assert.doesNotMatch(line, /10042|example\.atlassian|https?:/);
    }
  });

test("the over-limit texts name maxBytes, the limit and the cap", () => {
  assert.equal(
    JIRA_DOWNLOAD_TEXT.tooLarge(DEFAULT_LIMIT, CAP),
    "The attachment is larger than the 52428800-byte limit; nothing was saved. Raise maxBytes (at most 104857600) to fetch it.",
  );
});

// The schema's own refusals come first, from the host, before execute.
for (const [name, args, message] of [
  ["nothing given", {}, "Invalid arguments: attachmentId is required."],
  [
    "a number",
    { attachmentId: 10042 },
    "Invalid arguments: attachmentId must be a string.",
  ],
] as const)
  test(`a schema refusal sends nothing and reads no credential: ${name}`, async () => {
    const seen = stubFetch();
    const { host } = edge();
    const who = caller();
    assert.deepEqual(
      await host.callForClient("jira_download_attachment", args, who),
      { ok: false, code: "invalid_params", message },
    );
    assert.equal(seen.length, 0);
    assert.equal(who.reads, 0);
  });

for (const [name, args] of [
  ["a blank id", { attachmentId: "  " }],
  ["a traversal", { attachmentId: "../x" }],
  ["a traversal after digits", { attachmentId: "10042/../../" }],
  ["letters", { attachmentId: "abc" }],
  ["an empty id", { attachmentId: "" }],
  ["a leading zero", { attachmentId: "010042" }],
  ["a URL with the marker", { attachmentId: `https://${MARK}.invalid/1` }],
  ["twenty digits", { attachmentId: "12345678901234567890" }],
] as const)
  test(`an input refusal sends nothing and reads no credential: ${name}`, async () => {
    const seen = stubFetch();
    const { host, lines } = edge();
    const who = caller();
    const answer = await host.callForClient(
      "jira_download_attachment",
      args,
      who,
    );
    assert.deepEqual(answer, {
      ok: false,
      code: "tool_error",
      message: JIRA_DOWNLOAD_TEXT.invalidAttachmentId,
    });
    assert.equal(seen.length, 0);
    assert.equal(who.reads, 0);
    assert.ok(lines.every((line) => !line.includes(MARK)));
  });

/** A content stream that sends one chunk, then waits for the abort. */
function hangingDownload(): { started: Promise<void> } {
  let start = (): void => {};
  const started = new Promise<void>((resolve) => (start = resolve));
  stubFetch((path, init) => {
    if (path !== CONTENT_PATH) return undefined;
    start();
    return new Response(
      streamedBody(fixtureBytes(8), {
        chunkBytes: 4,
        hangAfter: 1,
        signal: init.signal,
      }),
    );
  });
  return { started };
}

test("a cancel during the metadata read answers cancelled", async () => {
  let reached = (): void => {};
  const atMetadata = new Promise<void>((resolve) => (reached = resolve));
  stubFetch((path, init) => {
    if (path !== METADATA_PATH) return undefined;
    reached();
    return pendingUntilAbort(init.signal);
  });
  const { host } = edge();
  const controller = new AbortController();
  const pending = host.callForClient(
    "jira_download_attachment",
    { attachmentId: "10042" },
    caller({ signal: controller.signal }),
  );
  await atMetadata;
  controller.abort();
  assert.deepEqual(await pending, {
    ok: false,
    code: "cancelled",
    message: "The call was cancelled.",
  });
});

test("a cancel mid-download answers cancelled", async () => {
  const { started } = hangingDownload();
  const { host } = edge();
  const controller = new AbortController();
  const pending = host.callForClient(
    "jira_download_attachment",
    { attachmentId: "10042" },
    caller({ signal: controller.signal }),
  );
  await started;
  controller.abort();
  assert.deepEqual(await pending, {
    ok: false,
    code: "cancelled",
    message: "The call was cancelled.",
  });
});

test("the deadline mid-download answers timeout", async () => {
  const { started } = hangingDownload();
  const { host } = edge({ ...jiraDownloadAttachment, deadlineMs: 50 });
  const pending = host.callForClient(
    "jira_download_attachment",
    { attachmentId: "10042" },
    caller(),
  );
  await started;
  assert.deepEqual(await pending, {
    ok: false,
    code: "timeout",
    message: "The tool timed out.",
  });
});
