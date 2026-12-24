/**
 * `google_drive_download` on the edge (Task-1576 AC8, AC8b, AC9): one Drive
 * file's bytes as a file answer, through the tool host over `EDGE_TOOLS`
 * with global `fetch` stubbed. The rows: a file's own bytes and a Workspace
 * export with the local names and formats; folders and a shortcut resolved
 * once; the declared and streamed size against the call's limit and the
 * gateway's cap; the byte read's destination, redirects, `content-length`
 * and cancellation; the closed metadata projection; the Drive area gate; the
 * host's log line; and the `/mcp` form. Every token, id and name is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES,
  checkDriveFileProjection,
  driveDownloadName,
} from "../googleDriveDownload.ts";
import { driveFileFields } from "../googleDriveRead.ts";
import { GOOGLE_TEST_TOKEN } from "../test/googleReadFixtures.ts";
import { pngOf } from "../test/imageHeaders.ts";
import { DRIVE_DOWNLOAD_TEXT } from "./googleDriveDownload.ts";
import { createFileBudget, createToolHost, type ToolCaller } from "./host.ts";
import { createMcpTransfers } from "./mcpTransfers.ts";
import { createUploadStore } from "./uploads.ts";
import { MCP_FILE_MAX_BYTES, classifyFile } from "./mcpFileResult.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const DRIVE = "https://www.googleapis.com/drive/v3/";
const DOC_MIME = "application/vnd.google-apps.document";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CAP = GATEWAY_DRIVE_DOWNLOAD_MAX_BYTES;

test("the planned name: cleaned, at most 240 characters, then the export's extension", () => {
  const PPTX =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const cases: Array<[{ id: string; name?: string }, string | null, string]> = [
    [{ id: "f", name: "x".repeat(240) }, PPTX, `${"x".repeat(240)}.pptx`],
    // Truncation may end on a space, which the extension then follows.
    [
      { id: "f", name: `${"x".repeat(239)} y` },
      DOCX,
      `${"x".repeat(239)} .docx`,
    ],
    [{ id: "f", name: `${"x".repeat(239)} y` }, null, `${"x".repeat(239)} `],
    [
      { id: "f", name: `${"x".repeat(300)}.pdf` },
      null,
      `${"x".repeat(236)}.pdf`,
    ],
    [{ id: "f", name: "Report.DOCX" }, DOCX, "Report.DOCX"],
    [{ id: "f", name: "../a\\b\nc" }, null, ".._a_b_c"],
    [{ id: "f", name: ".." }, "text/x-unknown", "download.bin"],
    [{ id: "doc-9" }, DOCX, "doc-9.docx"],
  ];
  for (const [file, exportMimeType, expected] of cases)
    assert.equal(driveDownloadName(file, exportMimeType), expected);
});

const SCOPE = (...names: string[]) =>
  names.map((name) => `https://www.googleapis.com/auth/${name}`).join(" ");
const ALL_SCOPES = `openid ${SCOPE(
  "userinfo.email",
  "gmail.modify",
  "drive.readonly",
  "calendar.readonly",
  "meetings.space.readonly",
)}`;
/** 2026-12-04T13:05:07.890Z: the log line keeps the second. */
const EXPIRES_AT = Date.UTC(2026, 11, 4, 13, 5, 7, 890);

const UNREADABLE = "Google's answer could not be read.";
const NOT_FOUND = "Google found no such item, or this user cannot read it.";

function viewOf(overrides: Record<string, unknown> = {}) {
  return {
    kind: "google-oauth",
    subject: "subject-a",
    email: "ada.edge@example.test",
    scope: ALL_SCOPES,
    accessToken: GOOGLE_TEST_TOKEN,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

function callerOf(
  view: object = viewOf(),
  signal?: AbortSignal,
): ToolCaller & { reads: string[] } {
  const reads: string[] = [];
  return {
    clientId: "client-google-1",
    exposed: () => true,
    reads,
    ...(signal ? { signal } : {}),
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve<CredentialOutcome>({
        ok: true,
        credential: JSON.stringify(view),
      });
    },
    onSettled: (fn: () => void) => queueMicrotask(fn),
  };
}

let lines: string[] = [];

function host() {
  return createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });
}

const call = (args: Record<string, unknown>, caller = callerOf()) =>
  host().call("google_drive_download", args, caller);

const mcpCall = (args: Record<string, unknown>, caller = callerOf()) =>
  host().mcpCall("google_drive_download", args, caller);

// --- the fake Drive ----------------------------------------------------------

interface Seen {
  url: string;
  auth: string | null;
  redirect: RequestRedirect | undefined;
}

type Answer = (url: URL, signal?: AbortSignal | null) => Response | undefined;

/** Every request, in order; answers from `answer`, else 404. */
let seen: Seen[] = [];

function stubDrive(answer: Answer): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({
        url: url.href,
        auth: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return (
        answer(url, init?.signal) ??
        Response.json({ error: { code: 404, message: "no" } }, { status: 404 })
      );
    }),
  );
}

const metadataUrl = (id: string) =>
  `${DRIVE}files/${id}?fields=${encodeURIComponent(driveFileFields)}&supportsAllDrives=true`;
const mediaUrl = (id: string) =>
  `${DRIVE}files/${id}?alt=media&supportsAllDrives=true`;
const exportUrl = (id: string, mimeType: string) =>
  `${DRIVE}files/${id}/export?mimeType=${encodeURIComponent(mimeType)}`;

/** Answers each file's metadata by id, and `bytes` for its media or export. */
function serve(
  files: Record<string, Record<string, unknown>>,
  bytes: (url: URL, signal?: AbortSignal | null) => Response | undefined = () =>
    undefined,
): void {
  stubDrive((url, signal) => {
    if (url.searchParams.has("fields")) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const file = files[id];
      return file ? Response.json(file) : undefined;
    }
    return bytes(url, signal);
  });
}

/** A stream that counts what it was asked for and whether it was cancelled. */
function countedStream(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
) {
  const state = { pulled: 0, cancelled: false };
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = chunks[state.pulled];
          state.pulled += 1;
          if (next) controller.enqueue(next);
          else controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { status: 200, headers },
  );
  return { response, state };
}

const PDF = {
  id: "pdf-1",
  name: "Q4/plan.pdf",
  mimeType: "application/pdf",
  size: "11",
  webViewLink: "https://drive.google.com/file/d/pdf-1/view",
  modifiedTime: "2026-07-01T10:00:00.000Z",
  owners: [{ displayName: "Ada Example", emailAddress: "ada@example.com" }],
};
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n%%");

const DOC = {
  id: "doc-1",
  name: "Plan",
  mimeType: DOC_MIME,
  webViewLink: "https://docs.google.com/document/d/doc-1/edit",
  modifiedTime: "2026-07-02T08:00:00.000Z",
  exportLinks: {
    [DOCX]:
      "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=docx",
    "application/pdf":
      "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=pdf",
    "text/plain":
      "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=txt",
  },
};

const FOLDER = { id: "folder-1", name: "Reports", mimeType: FOLDER_MIME };

const bytesOf = (body: Uint8Array) =>
  new Response(new Uint8Array(body), { status: 200 });

beforeEach(() => {
  lines = [];
  seen = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The tool error's text, after asserting the answer is one. */
async function failsWith(
  args: Record<string, unknown>,
  message: string,
  caller = callerOf(),
) {
  const answer = await call(args, caller);
  assert.deepEqual(answer, { ok: false, code: "tool_error", message });
}

// --- a file's bytes and a Workspace export (AC8) ------------------------------

test("a PDF: its exact bytes, cleaned name and type, the JSON's four keys, two requests as the user", async () => {
  serve({ "pdf-1": PDF }, (url) =>
    url.href === mediaUrl("pdf-1") ? bytesOf(PDF_BYTES) : undefined,
  );
  const answer = await call({ fileId: "pdf-1" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  const json = JSON.parse(answer.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), [
    "status",
    "driveFile",
    "exportMimeType",
    "sourceBytes",
  ]);
  assert.deepEqual(json, {
    status: "downloaded_file",
    driveFile: PDF,
    exportMimeType: null,
    sourceBytes: PDF_BYTES.byteLength,
  });
  assert.deepEqual(checkDriveFileProjection(json.driveFile), PDF);
  assert.equal(answer.file!.name, "Q4_plan.pdf");
  assert.equal(answer.file!.mimeType, "application/pdf");
  assert.deepEqual(Buffer.from(answer.file!.bytes), Buffer.from(PDF_BYTES));
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("pdf-1"), mediaUrl("pdf-1")],
  );
  for (const request of seen) {
    assert.equal(request.auth, `Bearer ${GOOGLE_TEST_TOKEN}`);
    assert.equal(request.redirect, "manual");
  }
  assert.ok(
    lines.includes(
      "google view google_drive_download client client-google-1 expires 2026-12-04T13:05:07Z",
    ),
    lines.join("\n"),
  );
  assert.ok(!lines.join("\n").includes(GOOGLE_TEST_TOKEN));
});

test("a Drive URL reads as its id", async () => {
  serve({ "pdf-1": PDF }, () => bytesOf(PDF_BYTES));
  const answer = await call({
    fileId: "https://drive.google.com/file/d/pdf-1/view?usp=sharing",
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(seen[0]!.url, metadataUrl("pdf-1"));
});

test("a Doc exports to docx by default, then to an offered requested type, under the local names", async () => {
  const docx = new TextEncoder().encode("PK docx");
  serve({ "doc-1": DOC }, (url) =>
    url.pathname.endsWith("/export") ? bytesOf(docx) : undefined,
  );
  const byDefault = await call({ fileId: "doc-1" });
  assert.equal(byDefault.ok, true, JSON.stringify(byDefault));
  if (!byDefault.ok) return;
  assert.deepEqual(JSON.parse(byDefault.text), {
    status: "downloaded_file",
    driveFile: DOC,
    exportMimeType: DOCX,
    sourceBytes: docx.byteLength,
  });
  assert.equal(byDefault.file!.name, "Plan.docx");
  assert.equal(byDefault.file!.mimeType, DOCX);
  assert.equal(seen[1]!.url, exportUrl("doc-1", DOCX));

  seen = [];
  const pdf = await call({
    fileId: "doc-1",
    exportMimeType: "application/pdf",
  });
  assert.equal(pdf.ok, true, JSON.stringify(pdf));
  if (!pdf.ok) return;
  assert.equal(pdf.file!.name, "Plan.pdf");
  assert.equal(pdf.file!.mimeType, "application/pdf");
  assert.equal(
    (JSON.parse(pdf.text) as { exportMimeType: string }).exportMimeType,
    "application/pdf",
  );
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("doc-1"), exportUrl("doc-1", "application/pdf")],
  );
});

test("an export type Drive does not offer, or none at all, is refused before any byte request", async () => {
  serve({ "doc-1": DOC, "doc-2": { ...DOC, id: "doc-2", exportLinks: {} } });
  await failsWith(
    { fileId: "doc-1", exportMimeType: "text/csv" },
    DRIVE_DOWNLOAD_TEXT.exportNotOffered,
  );
  await failsWith({ fileId: "doc-2" }, DRIVE_DOWNLOAD_TEXT.noExport);
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("doc-1"), metadataUrl("doc-2")],
  );
});

test("the schema refuses a malformed exportMimeType and an over-long fileId before the vault", async () => {
  serve({});
  for (const args of [
    { fileId: "doc-1", exportMimeType: "pdf" },
    { fileId: "doc-1", exportMimeType: `text/${"x".repeat(256)}` },
    { fileId: "x".repeat(2049) },
    {},
  ]) {
    const caller = callerOf();
    const answer = await call(args, caller);
    assert.equal(answer.ok, false, JSON.stringify(args));
    if (answer.ok) return;
    assert.equal(answer.code, "invalid_params", JSON.stringify(args));
    assert.deepEqual(caller.reads, []);
  }
  const caller = callerOf();
  await failsWith({ fileId: "  " }, DRIVE_DOWNLOAD_TEXT.fileIdMissing, caller);
  assert.deepEqual(caller.reads, []);
  assert.deepEqual(seen, []);
});

// --- folders and shortcuts (AC8) ---------------------------------------------

test("a folder, and a shortcut to one, are refused with no byte request", async () => {
  serve({
    "folder-1": FOLDER,
    "short-1": {
      id: "short-1",
      name: "Reports link",
      mimeType: SHORTCUT_MIME,
      shortcutDetails: { targetId: "folder-1", targetMimeType: FOLDER_MIME },
    },
  });
  await failsWith({ fileId: "folder-1" }, DRIVE_DOWNLOAD_TEXT.folder);
  await failsWith({ fileId: "short-1" }, DRIVE_DOWNLOAD_TEXT.folder);
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("folder-1"), metadataUrl("short-1"), metadataUrl("folder-1")],
  );
});

test("a shortcut resolves once, named as the shortcut; a shortcut to a shortcut is not followed", async () => {
  serve(
    {
      "short-1": {
        id: "short-1",
        name: "Plan shortcut",
        mimeType: SHORTCUT_MIME,
        shortcutDetails: { targetId: "doc-1" },
      },
      "short-2": {
        id: "short-2",
        name: "Second link",
        mimeType: SHORTCUT_MIME,
        shortcutDetails: { targetId: "short-1" },
      },
      "short-3": { id: "short-3", name: "Dangling", mimeType: SHORTCUT_MIME },
      "doc-1": DOC,
    },
    (url) =>
      url.pathname.endsWith("/export")
        ? bytesOf(new TextEncoder().encode("x"))
        : undefined,
  );
  const answer = await call({ fileId: "short-1" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.equal(answer.file!.name, "Plan shortcut.docx");
  assert.deepEqual(
    (JSON.parse(answer.text) as { driveFile: unknown }).driveFile,
    { ...DOC, name: "Plan shortcut" },
  );
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("short-1"), metadataUrl("doc-1"), exportUrl("doc-1", DOCX)],
  );
  seen = [];
  // The second hop is a shortcut again: it is no file, and nothing is read.
  const twice = await call({ fileId: "short-2" });
  assert.equal(twice.ok, false);
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("short-2"), metadataUrl("short-1")],
  );
  await failsWith({ fileId: "short-3" }, DRIVE_DOWNLOAD_TEXT.noShortcutTarget);
});

// --- the limit and the cap (AC8b) ----------------------------------------------

test("a declared size over the call's limit is refused unread, naming how to raise it", async () => {
  serve({ "pdf-1": { ...PDF, size: "2000" } });
  await failsWith(
    { fileId: "pdf-1", maxDownloadBytes: 1000 },
    DRIVE_DOWNLOAD_TEXT.tooLarge(1000, CAP),
  );
  assert.equal(
    DRIVE_DOWNLOAD_TEXT.tooLarge(1000, CAP),
    "The file is larger than the 1000-byte limit; nothing was saved. Raise maxDownloadBytes (at most 104857600) to fetch it.",
  );
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("pdf-1")],
  );
});

test("a declared size over the cap is refused at the cap, pointing at webViewLink; a larger limit is clamped", async () => {
  serve({ "pdf-1": { ...PDF, size: String(CAP + 1) } });
  await failsWith(
    { fileId: "pdf-1", maxDownloadBytes: CAP * 2 },
    "The file is larger than 104857600 bytes, the most the gateway downloads; nothing was saved. Open its webViewLink to get it from Drive.",
  );
  assert.equal(seen.length, 1);
});

test("an export of unknown size that streams past the limit is cancelled at the crossing chunk", async () => {
  const chunk = new Uint8Array(400);
  const stream = countedStream([chunk, chunk, chunk, chunk, chunk]);
  serve({ "doc-1": DOC }, (url) =>
    url.pathname.endsWith("/export") ? stream.response : undefined,
  );
  await failsWith(
    { fileId: "doc-1", maxDownloadBytes: 1000 },
    DRIVE_DOWNLOAD_TEXT.tooLarge(1000, CAP),
  );
  assert.equal(stream.state.pulled, 3);
  assert.equal(stream.state.cancelled, true);
});

test("a content-length over the limit is refused before one byte is pulled", async () => {
  const stream = countedStream([new Uint8Array(10)], {
    "content-length": "5000",
  });
  serve({ "pdf-1": { ...PDF, size: "10" } }, () => stream.response);
  await failsWith(
    { fileId: "pdf-1", maxDownloadBytes: 1000 },
    DRIVE_DOWNLOAD_TEXT.tooLarge(1000, CAP),
  );
  assert.equal(stream.state.pulled, 0);
  assert.equal(stream.state.cancelled, true);
});

test("bytes exactly at the limit are answered", async () => {
  const bytes = new Uint8Array(1000).fill(7);
  serve({ "pdf-1": { ...PDF, size: "1000" } }, () => bytesOf(bytes));
  const answer = await call({ fileId: "pdf-1", maxDownloadBytes: 1000 });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.equal(answer.file!.size, 1000);
  assert.equal(
    (JSON.parse(answer.text) as { sourceBytes: number }).sourceBytes,
    1000,
  );
});

// --- failures (AC8b) -------------------------------------------------------------

test("a 404 on the metadata or the bytes answers the fixed text", async () => {
  serve({});
  await failsWith({ fileId: "gone-1" }, NOT_FOUND);
  serve({ "pdf-1": PDF });
  await failsWith({ fileId: "pdf-1" }, NOT_FOUND);
});

test("a redirect on the byte read is not followed: its status, one request", async () => {
  serve(
    { "pdf-1": PDF },
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example.test/bytes" },
      }),
  );
  await failsWith({ fileId: "pdf-1" }, "Google answered HTTP 302.");
  assert.deepEqual(
    seen.map((request) => request.url),
    [metadataUrl("pdf-1"), mediaUrl("pdf-1")],
  );
});

test("a body that fails mid-read answers that Google did not answer", async () => {
  serve({ "pdf-1": PDF }, () => {
    let sent = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(4));
            return;
          }
          controller.error(new Error("reset"));
        },
      }),
    );
  });
  await failsWith({ fileId: "pdf-1" }, "Google did not answer; try again.");
});

test("an abort during the byte read cancels the call", async () => {
  const controller = new AbortController();
  serve({ "pdf-1": PDF }, (_url, signal) => {
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.enqueue(new Uint8Array(4));
        controller.abort();
        return new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => {
            stream.error(signal.reason);
            resolve();
          });
          if (signal?.aborted) {
            stream.error(signal.reason);
            resolve();
          }
        });
      },
    });
    return new Response(body);
  });
  const answer = await call(
    { fileId: "pdf-1" },
    callerOf(viewOf(), controller.signal),
  );
  assert.equal(answer.ok, false);
  if (answer.ok) return;
  assert.equal(answer.code, "cancelled");
});

test("metadata outside the closed projection's bounds is refused unread, never clipped", async () => {
  serve(
    {
      "long-name": { ...PDF, id: "long-name", name: "n".repeat(1025) },
      "http-link": {
        ...PDF,
        id: "http-link",
        webViewLink: "http://drive.google.com/file/d/x/view",
      },
      "bad-size": { ...PDF, id: "bad-size", size: "12kB" },
    },
    () => bytesOf(PDF_BYTES),
  );
  for (const fileId of ["long-name", "http-link", "bad-size"])
    await failsWith({ fileId }, UNREADABLE);
  assert.deepEqual(
    seen.map((request) => request.url),
    [
      metadataUrl("long-name"),
      metadataUrl("http-link"),
      metadataUrl("bad-size"),
    ],
  );
});

test("keys outside the projection are dropped: no shortcutDetails, no unknown field", async () => {
  serve(
    {
      "pdf-1": {
        ...PDF,
        thumbnailLink: "https://lh3.googleusercontent.com/t",
        owners: [
          {
            displayName: "Ada Example",
            emailAddress: "ada@example.com",
            photoLink: "https://lh3.googleusercontent.com/p",
          },
        ],
      },
    },
    () => bytesOf(PDF_BYTES),
  );
  const answer = await call({ fileId: "pdf-1" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.deepEqual(
    (JSON.parse(answer.text) as { driveFile: unknown }).driveFile,
    PDF,
  );
});

test("without the Drive area nothing reaches Google", async () => {
  serve({ "pdf-1": PDF }, () => bytesOf(PDF_BYTES));
  await failsWith(
    { fileId: "pdf-1" },
    "Google did not grant Drive; connect Google again on the gateway's page and allow it.",
    callerOf(viewOf({ scope: `openid ${SCOPE("gmail.modify")}` })),
  );
  assert.deepEqual(seen, []);
});

// --- /mcp (AC9) ----------------------------------------------------------------

test("/mcp: a text file and a PNG come back classified, with the small closed projection and the Drive id's URI", async () => {
  const text = new TextEncoder().encode("hello, drive\n");
  const png = pngOf(2, 3, 64);
  serve(
    {
      "txt-1": {
        ...PDF,
        id: "txt-1",
        name: "notes.txt",
        mimeType: "text/plain",
        size: String(text.byteLength),
      },
      "png-1": {
        ...PDF,
        id: "png-1",
        name: "dot.png",
        mimeType: "image/png",
        size: String(png.byteLength),
      },
    },
    (url) => bytesOf(url.pathname.includes("txt-1") ? text : png),
  );
  const asText = await mcpCall({ fileId: "txt-1" });
  assert.equal(asText.ok, true, JSON.stringify(asText));
  if (!asText.ok) return;
  assert.deepEqual(JSON.parse(asText.text), {
    status: "downloaded_file",
    file: {
      id: "txt-1",
      name: "notes.txt",
      mimeType: "text/plain",
      size: text.byteLength,
      modifiedTime: PDF.modifiedTime,
    },
    exportMimeType: null,
    sourceBytes: text.byteLength,
  });
  assert.equal(asText.file!.uri, "pandeck-gateway://google/drive/txt-1");
  assert.equal(
    classifyFile(asText.file!.bytes, asText.file!.mimeType).as,
    "text",
  );
  // Never a link, an owner or a parent on /mcp.
  assert.ok(!asText.text.includes("drive.google.com"));
  assert.ok(!asText.text.includes("ada@example.com"));

  const asImage = await mcpCall({ fileId: "png-1" });
  assert.equal(asImage.ok, true, JSON.stringify(asImage));
  if (!asImage.ok) return;
  assert.equal(
    classifyFile(asImage.file!.bytes, asImage.file!.mimeType).as,
    "image",
  );
});

test("/mcp: the client cap, declared or streamed, named in the over-limit text (Task-1714 AC1)", async () => {
  const atCap = DRIVE_DOWNLOAD_TEXT.tooLarge(CAP, CAP);
  assert.match(atCap, /larger than 104857600 bytes/);
  serve({ "pdf-1": { ...PDF, size: String(CAP + 1) } });
  const declared = await mcpCall({ fileId: "pdf-1", maxDownloadBytes: CAP });
  assert.deepEqual(declared, {
    ok: false,
    code: "tool_error",
    message: atCap,
  });
  assert.equal(seen.length, 1);

  // A limit above the inline threshold still refuses a longer stream.
  const limit = MCP_FILE_MAX_BYTES + 1;
  const overLimit = DRIVE_DOWNLOAD_TEXT.tooLarge(limit, CAP);
  const mib = new Uint8Array(1024 * 1024);
  const stream = countedStream(Array.from({ length: 12 }, () => mib));
  serve({ "doc-1": DOC }, (url) =>
    url.pathname.endsWith("/export") ? stream.response : undefined,
  );
  const streamed = await mcpCall({ fileId: "doc-1", maxDownloadBytes: limit });
  assert.deepEqual(streamed, {
    ok: false,
    code: "tool_error",
    message: overLimit,
  });
  assert.equal(stream.state.cancelled, true);
  assert.equal(stream.state.pulled, 12);
});

test("/mcp: above 11534336 bytes the answer keeps the projected file and adds transport and a download address (Task-1714 AC2)", async () => {
  const size = MCP_FILE_MAX_BYTES + 1;
  const bytes = new Uint8Array(size).map((_b, i) => i % 251);
  serve({ "pdf-1": { ...PDF, size: String(size) } }, () => bytesOf(bytes));
  const fileBudget = createFileBudget();
  const transfers = createMcpTransfers({
    store: createUploadStore({ fileBudget }).transfers,
    admits: () => true,
    log: () => {},
  });
  const withAddress = createToolHost(EDGE_TOOLS, {
    log: (line) => lines.push(line),
    fileBudget,
    downloads: transfers,
  });
  const delivered: ((flushed: boolean) => void)[] = [];
  const outputs: (() => void)[] = [];
  const answer = await withAddress.mcpCall(
    "google_drive_download",
    { fileId: "pdf-1" },
    {
      ...callerOf(),
      // The output settles only after the answer, as on `/mcp`.
      onSettled: (fn) => outputs.push(fn),
      transferCaller: {
        userId: "user-1",
        binding: { path: "relay", clientId: "client-1" },
        origin: "https://edge.test:4443",
      },
      onDelivered: (fn) => delivered.push(fn),
    },
  );
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (!answer.ok) return;
  assert.equal(answer.file, undefined);
  const json = JSON.parse(answer.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), [
    "status",
    "file",
    "exportMimeType",
    "sourceBytes",
    "transport",
    "download",
    "next",
  ]);
  assert.deepEqual(json.file, {
    id: "pdf-1",
    name: "Q4/plan.pdf",
    mimeType: "application/pdf",
    size,
    modifiedTime: PDF.modifiedTime,
  });
  assert.deepEqual(json.transport, {
    name: driveDownloadName(PDF, null),
    mimeType: "application/pdf",
    size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    deliveredAs: "address",
  });
  assert.equal(transfers.addresses, 1);
  assert.equal(delivered.length, 1);
  // The output settles: the address still holds the permit.
  for (const fn of outputs.splice(0)) fn();
  assert.equal(fileBudget.reserved, 2 * 50 * 1024 * 1024 + 2 * 1024 * 1024);
  // An unflushed answer burns the address and frees the permit.
  delivered[0]!(false);
  assert.equal(transfers.addresses, 0);
  assert.equal(fileBudget.reserved, 0);
});
