import assert from "node:assert/strict";
import { createInflateRaw } from "node:zlib";
import { test, vi } from "vitest";
import {
  AttachmentExtractionTooLarge,
  readEdgeDocxText,
  readEdgeHtmlText,
  EDGE_ATTACHMENT_LIMITS,
} from "./googleAttachmentRead.ts";
import { docxFixture } from "./test/docxFixture.ts";
vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return { ...actual, createInflateRaw: vi.fn(actual.createInflateRaw) };
});
const limits = { maxEntryBytes: 128, maxTotalBytes: 256, maxEntries: 4 };
const document = {
  name: "word/document.xml",
  text: "<w:p>Hello &amp; goodbye</w:p>",
};

test("benign DOCX handles stored/deflated required XML in document order", async () => {
  const archive = docxFixture([
    { name: "word/header1.xml", text: "<w:p>Header</w:p>", method: 0 },
    document,
  ]);
  assert.deepEqual(await readEdgeDocxText(archive, limits, 1000), {
    text: "Hello & goodbye\n\nHeader",
    truncated: false,
  });
});
test("irrelevant entries are filtered before decompression", async () => {
  vi.mocked(createInflateRaw).mockClear();
  const archive = docxFixture([
    { name: "media/unused", text: "unused" },
    document,
  ]);
  assert.equal(
    (await readEdgeDocxText(archive, limits, 1000)).text,
    "Hello & goodbye",
  );
  assert.equal(vi.mocked(createInflateRaw).mock.calls.length, 1);
});
test("tiny actual-output byte caps keep usable prefixes; empty prefixes and count caps refuse", async () => {
  const archive = docxFixture([document]);
  assert.deepEqual(
    await readEdgeDocxText(archive, { ...limits, maxEntryBytes: 12 }, 1000),
    { text: "Hello", truncated: true },
  );
  await assert.rejects(
    readEdgeDocxText(archive, { ...limits, maxEntryBytes: 2 }, 1000),
    AttachmentExtractionTooLarge,
  );
  const two = docxFixture([
    document,
    { name: "word/footer1.xml", text: "<w:p>Footer</w:p>" },
  ]);
  const result = await readEdgeDocxText(
    two,
    { ...limits, maxTotalBytes: document.text.length + 12 },
    1000,
  );
  assert.ok(result.text.startsWith("Hello & goodbye"));
  assert.equal(result.truncated, true);
  await assert.rejects(
    readEdgeDocxText(two, { ...limits, maxEntries: 1 }, 1000),
    AttachmentExtractionTooLarge,
  );
});
test("ordinary long document XML retains its 40000-character opening, not a skip", async () => {
  // Ordinary repeated prose, not an exhaustion archive.
  const prose = "An ordinary paragraph about a quiet afternoon. ".repeat(9000);
  const result = await readEdgeDocxText(
    docxFixture([{ name: "word/document.xml", text: `<w:p>${prose}</w:p>` }]),
    EDGE_ATTACHMENT_LIMITS,
    40_000,
  );
  assert.equal(result.text, prose.slice(0, 40_000).trim());
  assert.equal(result.truncated, true);
});
test("HTML suppresses script/style and truncates first at text and resource budgets", async () => {
  const html = Buffer.from(
    "<style>hidden</style><p>Hello &amp; goodbye</p><script>hidden</script><div>More</div>",
  );
  assert.deepEqual(await readEdgeHtmlText(html, limits, 1000), {
    text: "Hello & goodbye\nMore",
    truncated: false,
  });
  const small = await readEdgeHtmlText(html, limits, 5);
  assert.equal(small.text, "Hello");
  assert.equal(small.truncated, true);
  const bounded = await readEdgeHtmlText(
    Buffer.from("<p>Opening words and more</p>"),
    { ...limits, maxEntryBytes: 10 },
    1000,
  );
  assert.equal(bounded.text, "Opening");
  assert.equal(bounded.truncated, true);
});
test.each([
  '<script>if (a < b) console.log("ok");</script>',
  '<style>.note::before { content: "<"; }</style>',
  '<script>const text = "<style>";</script>',
  '<STYLE>.note::before { content: "<script>"; }</sTyLe>',
])(
  "HTML raw text does not swallow later visible paragraphs: %s",
  async (raw) => {
    assert.deepEqual(
      await readEdgeHtmlText(
        Buffer.from(`<p>Before</p>${raw}<p>After</p>`),
        EDGE_ATTACHMENT_LIMITS,
        1000,
      ),
      { text: "Before\nAfter", truncated: false },
    );
  },
);
test.each(["script", "style"])(
  "%s closing markers survive every feed split",
  async (tag) => {
    const marker = `</${tag.toUpperCase()}>`;
    for (let split = 1; split < marker.length; split++) {
      const prefix = `<p>Before</p><${tag}>`;
      const padding = " ".repeat(16_384 - prefix.length - split);
      const html = Buffer.from(`${prefix}${padding}${marker}<p>After</p>`);
      assert.deepEqual(
        await readEdgeHtmlText(html, EDGE_ATTACHMENT_LIMITS, 1000),
        { text: "Before\nAfter", truncated: false },
      );
    }
  },
);
test("raw-text closing matches only its own name and keeps truncation bounds", async () => {
  const html = Buffer.from(
    '<p>Before</p><script>const text = "</scripture><style>";</SCRIPT \n><p>After</p>',
  );
  assert.deepEqual(await readEdgeHtmlText(html, EDGE_ATTACHMENT_LIMITS, 1000), {
    text: "Before\nAfter",
    truncated: false,
  });
  const textLimited = await readEdgeHtmlText(html, EDGE_ATTACHMENT_LIMITS, 9);
  assert.equal(textLimited.text, "Before\nAf");
  assert.equal(textLimited.truncated, true);
  const resourceLimited = await readEdgeHtmlText(
    html,
    { ...limits, maxEntryBytes: 32 },
    1000,
  );
  assert.equal(resourceLimited.text, "Before");
  assert.equal(resourceLimited.truncated, true);
});
test("raw-text suppression remains cooperatively cancellable", async () => {
  const c = new AbortController();
  const pending = readEdgeHtmlText(
    Buffer.from(
      `<script>${"ordinary raw text ".repeat(1500)}</script><p>After</p>`,
    ),
    EDGE_ATTACHMENT_LIMITS,
    1000,
    c.signal,
  );
  setImmediate(() => c.abort(new Error("cancelled raw text")));
  await assert.rejects(pending, /cancelled raw text/);
});
test("cancellation is observed before extraction and during cooperative scanning", async () => {
  const c = new AbortController();
  c.abort(new Error("cancelled"));
  await assert.rejects(
    readEdgeDocxText(docxFixture([document]), limits, 1000, c.signal),
    /cancelled/,
  );
  const active = new AbortController();
  const pending = readEdgeHtmlText(
    Buffer.from("ordinary text".repeat(2000)),
    EDGE_ATTACHMENT_LIMITS,
    40_000,
    active.signal,
  );
  setImmediate(() => active.abort(new Error("deadline")));
  await assert.rejects(pending, /deadline/);
});
