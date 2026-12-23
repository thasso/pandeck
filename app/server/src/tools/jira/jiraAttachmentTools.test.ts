/**
 * The local `jira_download_attachment` (Task-1704 PR-A, A6-A9) through the
 * real Jira client, Atlassian transport and session attachment store, with
 * only the settings and `fetch` stubbed. Limits are the route contract's
 * numbers (50 MiB default 52,428,800; 100 MiB cap 104,857,600), never the
 * implementation's constants; digests come from the fixture bytes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test, vi } from "vitest";
import {
  FIXTURE_API_CONFIG,
  FIXTURE_SITE,
  fixtureBytes,
  paddedJson,
  pendingUntilAbort,
  rawAttachment,
  recordingFetch,
  sha256,
  streamedBody,
} from "../../test/jiraAttachmentFixtures.ts";

vi.mock("../../jiraSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraSettings.ts")>()),
  getJiraToolConfig: () => FIXTURE_API_CONFIG,
}));

const { jiraDownloadAttachmentTool } = await import("./jiraTools.ts");
const { listSessionAttachments } = await import("../../sessionAttachments.ts");

const DEFAULT_LIMIT = 52_428_800;
const CAP = 104_857_600;
const METADATA_PATH = "/rest/api/3/attachment/10042";
const CONTENT_PATH = "/rest/api/3/attachment/content/10042";

afterEach(() => {
  vi.unstubAllGlobals();
});

let sessions = 0;
function newSession(): string {
  return `jira-download-${sessions++}`;
}

function stubFetch(handler: Parameters<typeof recordingFetch>[0]) {
  const { fetch, seen } = recordingFetch(handler);
  vi.stubGlobal("fetch", vi.fn(fetch));
  return seen;
}

/** Metadata for `size`, and the content streamed with its true length. */
function serving(
  bytes: Uint8Array,
  options: { size?: number; contentLength?: string | null } = {},
) {
  return stubFetch((url) => {
    if (url.pathname === METADATA_PATH)
      return Response.json(
        rawAttachment("10042", {
          filename: "report.pdf",
          size: options.size ?? bytes.byteLength,
        }),
      );
    if (url.pathname === CONTENT_PATH) {
      const length =
        options.contentLength === undefined
          ? String(bytes.byteLength)
          : options.contentLength;
      return new Response(streamedBody(bytes), {
        headers: {
          "content-type": "application/octet-stream",
          ...(length === null ? {} : { "content-length": length }),
        },
      });
    }
    return Response.json({}, { status: 404 });
  });
}

function run(
  sessionId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return jiraDownloadAttachmentTool.execute(
    args as never,
    { session: { sessionId }, ...(signal ? { signal } : {}) } as never,
  );
}

function resultOf(result: Awaited<ReturnType<typeof run>>) {
  const block = result.content[0];
  assert.equal(block?.type, "text");
  return JSON.parse(block.type === "text" ? block.text : "") as Record<
    string,
    Record<string, unknown>
  >;
}

test("A6: metadata then content from the site; the staged file is the fixture, in the local shape", async () => {
  const bytes = fixtureBytes(300_000);
  const expectedSha = sha256(fixtureBytes(300_000));
  const seen = serving(bytes);
  const controller = new AbortController();
  const sessionId = newSession();
  const result = resultOf(
    await run(sessionId, { attachmentId: "10042" }, controller.signal),
  );
  assert.deepEqual(
    seen.map((request) => request.url.href),
    [
      `https://${FIXTURE_SITE}${METADATA_PATH}`,
      `https://${FIXTURE_SITE}${CONTENT_PATH}`,
    ],
  );
  assert.ok(seen.every((request) => request.signal === controller.signal));
  assert.deepEqual(Object.keys(result), [
    "status",
    "attachment",
    "sessionAttachment",
  ]);
  assert.equal(result.status, "saved_attachment");
  assert.deepEqual(result.attachment, {
    id: "10042",
    filename: "report.pdf",
    mimeType: "application/pdf",
    size: 300_000,
    created: "2026-12-01T10:00:00.000+0000",
    author: "Ada Lovelace",
  });
  const [staged] = listSessionAttachments(sessionId);
  assert.ok(staged);
  assert.equal(staged.source, "jira");
  assert.deepEqual(result.sessionAttachment, {
    id: staged.id,
    name: "report.pdf",
    mimeType: "application/pdf",
    size: 300_000,
    path: staged.path,
  });
  assert.equal(sha256(readFileSync(staged.path)), expectedSha);
});

test("A6: a long filename is preserved exactly and staged bytes remain readable", async () => {
  const filename = `${"a".repeat(220)}.pdf`;
  const bytes = fixtureBytes(3);
  stubFetch((url) => {
    if (url.pathname === METADATA_PATH)
      return Response.json(rawAttachment("10042", { filename, size: 3 }));
    if (url.pathname === CONTENT_PATH) return new Response(bytes);
    return Response.json({}, { status: 404 });
  });

  const sessionId = newSession();
  await run(sessionId, { attachmentId: "10042" });
  const [staged] = listSessionAttachments(sessionId);
  assert.ok(staged);
  assert.equal(staged.name, filename);
  assert.ok(staged.file.endsWith(".pdf"));
  assert.equal(readFileSync(staged.path).byteLength, 3);
  assert.deepEqual(readFileSync(staged.path), Buffer.from(bytes));
});

test("A7: one byte past the default refuses after the metadata alone, and succeeds with a raised maxBytes", async () => {
  const size = DEFAULT_LIMIT + 1;
  const bytes = fixtureBytes(size);
  const expectedSha = sha256(bytes);

  let seen = serving(bytes);
  const refused = newSession();
  await assert.rejects(
    run(refused, { attachmentId: "10042" }),
    (err: Error) => {
      assert.match(err.message, /maxBytes/);
      assert.match(err.message, new RegExp(`\\b${DEFAULT_LIMIT}\\b`));
      return true;
    },
  );
  assert.deepEqual(
    seen.map((request) => request.url.pathname),
    [METADATA_PATH],
    "no content request",
  );
  assert.deepEqual(listSessionAttachments(refused), []);

  seen = serving(bytes);
  const raised = newSession();
  const result = resultOf(
    await run(raised, { attachmentId: "10042", maxBytes: 67_108_864 }),
  );
  assert.equal(seen.length, 2);
  const [staged] = listSessionAttachments(raised);
  assert.ok(staged);
  assert.equal(staged.size, size);
  assert.equal(result.sessionAttachment!.size, size);
  assert.equal(sha256(readFileSync(staged.path)), expectedSha);
});

test("A7: an over-ask clamps to the 100 MiB cap", async () => {
  const seen = serving(new Uint8Array(0), { size: CAP + 1 });
  const sessionId = newSession();
  await assert.rejects(
    run(sessionId, { attachmentId: "10042", maxBytes: 999_999_999 }),
    (err: Error) => {
      assert.match(err.message, new RegExp(`\\b${CAP}-byte limit`));
      return true;
    },
  );
  assert.equal(seen.length, 1);
  assert.deepEqual(listSessionAttachments(sessionId), []);
});

test("A7: a streamed body past the limit stages nothing, with no or a false content-length", async () => {
  for (const contentLength of [null, "10"]) {
    const seen = serving(fixtureBytes(64), { size: 10, contentLength });
    const sessionId = newSession();
    await assert.rejects(
      run(sessionId, { attachmentId: "10042", maxBytes: 16 }),
      /exceeds the 16-byte limit; raise maxBytes/,
    );
    assert.equal(seen.length, 2, String(contentLength));
    assert.deepEqual(listSessionAttachments(sessionId), []);
  }
});

test("A8: malformed ids refuse before any request", async () => {
  const seen = stubFetch(() => Response.json({}));
  for (const attachmentId of ["../x", "10042/../../", "abc", ""]) {
    const sessionId = newSession();
    await assert.rejects(run(sessionId, { attachmentId }), /attachmentId/);
    assert.deepEqual(listSessionAttachments(sessionId), []);
  }
  assert.equal(seen.length, 0);
});

test("A8: the metadata's content URL is never followed", async () => {
  const seen = stubFetch((url) =>
    url.pathname === METADATA_PATH
      ? Response.json(
          rawAttachment("10042", {
            size: 3,
            content: "https://evil.test/rest/api/3/attachment/content/10042",
          }),
        )
      : url.origin === `https://${FIXTURE_SITE}` &&
          url.pathname === CONTENT_PATH
        ? new Response(fixtureBytes(3))
        : Response.json({}, { status: 404 }),
  );
  const sessionId = newSession();
  await run(sessionId, { attachmentId: "10042" });
  assert.ok(seen.every((request) => request.url.host === FIXTURE_SITE));
  assert.equal(listSessionAttachments(sessionId).length, 1);
});

test("A8: metadata over 256 KiB refuses with a fixed text and stages nothing", async () => {
  const seen = stubFetch(
    () =>
      new Response(
        paddedJson(
          rawAttachment("10042", { filename: "META-MARKER" }),
          262_144 + 1,
        ),
      ),
  );
  const sessionId = newSession();
  await assert.rejects(run(sessionId, { attachmentId: "10042" }), {
    message:
      "The metadata of attachment 10042 is larger than the 256 KiB read limit; nothing was saved.",
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(listSessionAttachments(sessionId), []);
});

test("A9: an abort during the metadata read rejects with the abort and stages nothing", async () => {
  const controller = new AbortController();
  let requested!: () => void;
  const started = new Promise<void>((resolve) => (requested = resolve));
  const seen = stubFetch((_url, init) => {
    requested();
    return pendingUntilAbort(init.signal);
  });
  const sessionId = newSession();
  const call = run(sessionId, { attachmentId: "10042" }, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(
    call,
    (err: unknown) => err === controller.signal.reason,
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.signal, controller.signal);
  assert.deepEqual(listSessionAttachments(sessionId), []);
});

test("A9: an abort during the content stream rejects with the abort and stages nothing", async () => {
  const controller = new AbortController();
  let streaming!: () => void;
  const started = new Promise<void>((resolve) => (streaming = resolve));
  const seen = stubFetch((url, init) => {
    if (url.pathname === METADATA_PATH)
      return Response.json(rawAttachment("10042", { size: 4096 }));
    streaming();
    return new Response(
      streamedBody(fixtureBytes(4096), {
        chunkBytes: 1024,
        hangAfter: 1,
        signal: init.signal,
      }),
    );
  });
  const sessionId = newSession();
  const call = run(sessionId, { attachmentId: "10042" }, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(
    call,
    (err: unknown) => err === controller.signal.reason,
  );
  assert.equal(seen.length, 2);
  assert.ok(seen.every((request) => request.signal === controller.signal));
  assert.deepEqual(listSessionAttachments(sessionId), []);
});
