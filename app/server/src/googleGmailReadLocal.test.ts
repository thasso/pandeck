/**
 * Local Gmail reads use the shared bounded extractor (Task-1621): no
 * synchronous inflation, and HTML bodies bounded in message mode. Kept apart
 * so the `node:zlib` module mock reaches no unrelated test. Every value is
 * fake.
 */
import assert from "node:assert/strict";
import { createInflateRaw, inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  clearGmailLabelCaches,
  readGmailThreadPreview,
  runGmailRead,
} from "./googleGmailRead.ts";
import { docxFixture } from "./test/docxFixture.ts";
import { localGoogleContext } from "./tools/google/googleLocalContext.ts";

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return {
    ...actual,
    createInflateRaw: vi.fn(actual.createInflateRaw),
    inflateRawSync: vi.fn(actual.inflateRawSync),
  };
});

beforeEach(() => {
  vi.mocked(createInflateRaw).mockClear();
  vi.mocked(inflateRawSync).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearGmailLabelCaches();
});

const json = (body: unknown) => new Response(JSON.stringify(body));
const b64 = (value: string | Buffer) =>
  Buffer.from(value).toString("base64url");

function stubGmail(message: object, attachment?: Buffer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = String(input);
      if (url.includes("/labels")) return json({ labels: [] });
      if (url.includes("/attachments/") && attachment)
        return json({ data: b64(attachment), size: attachment.length });
      if (url.includes("/threads/"))
        return json({ id: "t1", messages: [message] });
      if (url.includes("/messages/")) return json(message);
      throw new Error("Unexpected fake request");
    }),
  );
}

test("T1 a local DOCX attachment inflates by stream, never synchronously", async () => {
  const docx = docxFixture([
    { name: "word/document.xml", text: "<w:p>Benign local document</w:p>" },
  ]);
  stubGmail(
    {
      id: "m1",
      threadId: "t1",
      payload: {
        mimeType: "multipart/mixed",
        headers: [],
        parts: [
          { mimeType: "text/plain", body: { data: b64("mail") } },
          {
            filename: "notes.docx",
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            body: { attachmentId: "a1", size: docx.length },
          },
        ],
      },
    },
    docx,
  );
  const result = await readGmailThreadPreview(
    localGoogleContext("fake", "UTC"),
    "t1",
    1000,
  );
  assert.ok(result.messages[0]?.text.includes("Benign local document"));
  assert.equal(result.truncated, false);
  assert.equal(vi.mocked(inflateRawSync).mock.calls.length, 0);
  assert.ok(vi.mocked(createInflateRaw).mock.calls.length >= 1);
});

test("T4b a local message-mode HTML body stops at the per-part input cap", async () => {
  const html =
    "<p>Opening words</p>" +
    "<span></span>".repeat(Math.ceil((400 * 1024) / 13)) +
    "<p>Tail words</p>";
  stubGmail({
    id: "m1",
    threadId: "t1",
    payload: { mimeType: "text/html", headers: [], body: { data: b64(html) } },
  });
  const result = await runGmailRead(
    { mode: "message", messageId: "m1", maxChars: 1000 },
    localGoogleContext("fake", "UTC"),
  );
  assert.equal(result.mode, "message");
  if (result.mode !== "message") return;
  assert.ok(result.message.text.includes("Opening words"));
  assert.equal(result.message.text.includes("Tail words"), false);
  assert.equal(result.message.truncated, true);
});
