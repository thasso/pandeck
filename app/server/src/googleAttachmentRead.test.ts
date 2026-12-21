import assert from "node:assert/strict";
import { createInflateRaw } from "node:zlib";
import { test, vi } from "vitest";
import {
  AttachmentExtractionTooLarge,
  htmlToText,
  readDocxText,
  readHtmlText,
  ATTACHMENT_EXTRACTION_LIMITS,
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
  assert.deepEqual(await readDocxText(archive, limits, 1000), {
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
    (await readDocxText(archive, limits, 1000)).text,
    "Hello & goodbye",
  );
  assert.equal(vi.mocked(createInflateRaw).mock.calls.length, 1);
});
test("tiny actual-output byte caps keep usable prefixes; empty prefixes and count caps refuse", async () => {
  const archive = docxFixture([document]);
  assert.deepEqual(
    await readDocxText(archive, { ...limits, maxEntryBytes: 12 }, 1000),
    { text: "Hello", truncated: true },
  );
  await assert.rejects(
    readDocxText(archive, { ...limits, maxEntryBytes: 2 }, 1000),
    AttachmentExtractionTooLarge,
  );
  const two = docxFixture([
    document,
    { name: "word/footer1.xml", text: "<w:p>Footer</w:p>" },
  ]);
  const result = await readDocxText(
    two,
    { ...limits, maxTotalBytes: document.text.length + 12 },
    1000,
  );
  assert.ok(result.text.startsWith("Hello & goodbye"));
  assert.equal(result.truncated, true);
  await assert.rejects(
    readDocxText(two, { ...limits, maxEntries: 1 }, 1000),
    AttachmentExtractionTooLarge,
  );
});
test("ordinary long document XML retains its 40000-character opening, not a skip", async () => {
  // Ordinary repeated prose, not an exhaustion archive.
  const prose = "An ordinary paragraph about a quiet afternoon. ".repeat(9000);
  const result = await readDocxText(
    docxFixture([{ name: "word/document.xml", text: `<w:p>${prose}</w:p>` }]),
    ATTACHMENT_EXTRACTION_LIMITS,
    40_000,
  );
  assert.equal(result.text, prose.slice(0, 40_000).trim());
  assert.equal(result.truncated, true);
});
test("HTML suppresses script/style and truncates first at text and resource budgets", async () => {
  const html = Buffer.from(
    "<style>hidden</style><p>Hello &amp; goodbye</p><script>hidden</script><div>More</div>",
  );
  assert.deepEqual(await readHtmlText(html, limits, 1000), {
    text: "Hello & goodbye\nMore",
    truncated: false,
  });
  const small = await readHtmlText(html, limits, 5);
  assert.equal(small.text, "Hello");
  assert.equal(small.truncated, true);
  const bounded = await readHtmlText(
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
      await readHtmlText(
        Buffer.from(`<p>Before</p>${raw}<p>After</p>`),
        ATTACHMENT_EXTRACTION_LIMITS,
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
        await readHtmlText(html, ATTACHMENT_EXTRACTION_LIMITS, 1000),
        { text: "Before\nAfter", truncated: false },
      );
    }
  },
);
test("raw-text closing matches only its own name and keeps truncation bounds", async () => {
  const html = Buffer.from(
    '<p>Before</p><script>const text = "</scripture><style>";</SCRIPT \n><p>After</p>',
  );
  assert.deepEqual(
    await readHtmlText(html, ATTACHMENT_EXTRACTION_LIMITS, 1000),
    {
      text: "Before\nAfter",
      truncated: false,
    },
  );
  const textLimited = await readHtmlText(html, ATTACHMENT_EXTRACTION_LIMITS, 9);
  assert.equal(textLimited.text, "Before\nAf");
  assert.equal(textLimited.truncated, true);
  const resourceLimited = await readHtmlText(
    html,
    { ...limits, maxEntryBytes: 32 },
    1000,
  );
  assert.equal(resourceLimited.text, "Before");
  assert.equal(resourceLimited.truncated, true);
});
test("raw-text suppression remains cooperatively cancellable", async () => {
  const c = new AbortController();
  const pending = readHtmlText(
    Buffer.from(
      `<script>${"ordinary raw text ".repeat(1500)}</script><p>After</p>`,
    ),
    ATTACHMENT_EXTRACTION_LIMITS,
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
    readDocxText(docxFixture([document]), limits, 1000, c.signal),
    /cancelled/,
  );
  const active = new AbortController();
  const pending = readHtmlText(
    Buffer.from("ordinary text".repeat(2000)),
    ATTACHMENT_EXTRACTION_LIMITS,
    40_000,
    active.signal,
  );
  setImmediate(() => active.abort(new Error("deadline")));
  await assert.rejects(pending, /deadline/);
});

// Task-1650 PR2: Calendar descriptions. Old = the removed regex stripHtml plus
// slice; new = the shared scanner. Expected strings are hand-traced (plan v02).
const descriptionRows: [string, string, string][] = [
  ["D1a whitespace runs collapse", "a  \t b\r\nc", "a b \nc"],
  ["D1b &nbsp; collapses", "a&nbsp;&nbsp;b", "a b"],
  ["D1c 3+ newlines become two", "a\n\n\n\nb", "a\n\nb"],
  ["D2 numeric entities decode", "&#8364; &#x41;", "€ A"],
  [
    "D3 script/style content dropped",
    "a<script>x()</script>b<style>p{}</style>c",
    "a b c",
  ],
  ["D4 </div> is a newline", "<div>One</div><div>Two</div>", "One\nTwo"],
  ["D5 unterminated < drops the rest", "Price < 5", "Price…"],
  ["D6 other tags become a space", "A<b>B</b>C", "A B C"],
  ["D7 <br> with attributes", 'A<br class="x">B', "A\nB"],
  ["D8 entities decode once", "&amp;lt;", "&lt;"],
  [
    "D9 exact fill then trimmed newline",
    `<p>${"x".repeat(4000)}</p>`,
    `${"x".repeat(4000)}…`,
  ],
  [
    "D10 decoded supplementary entity at the cap",
    `${"a".repeat(3999)}&#128512;`,
    `${"a".repeat(3999)}😀`,
  ],
  ["parity paragraphs", "<p>One</p><p>Two</p>", "One\nTwo"],
  [
    "parity named entities",
    "Tom &amp; Jerry &quot;x&quot; &#39;y&#39; &lt;b&gt;",
    "Tom & Jerry \"x\" 'y' <b>",
  ],
  ["parity <br/>", "A<br/>B", "A\nB"],
  ["parity <br />", "A<br />B", "A\nB"],
  ["parity empty", "", ""],
  ["parity exact cap", "x".repeat(4000), "x".repeat(4000)],
  ["parity one past the cap", "x".repeat(4001), `${"x".repeat(4000)}…`],
  [
    "parity raw surrogate pair split at the cap",
    `a${"😀".repeat(2000)}`,
    `a${"😀".repeat(1999)}\uD83D…`,
  ],
];
test.each(descriptionRows)(
  "htmlToText %s gives the exact output",
  (_name, input, expected) => {
    assert.equal(htmlToText(input, 4000), expected);
  },
);
test("D10 output ends one unit past the cap without an ellipsis", () => {
  assert.equal(htmlToText(`${"a".repeat(3999)}&#128512;`, 4000).length, 4001);
});
test.each(descriptionRows)(
  "htmlToText %s matches the async scanner",
  async (_name, input) => {
    const { text, truncated } = await readHtmlText(
      Buffer.from(input),
      { maxEntryBytes: 1 << 22, maxTotalBytes: 1 << 22, maxEntries: 256 },
      4000,
    );
    assert.equal(htmlToText(input, 4000), truncated ? `${text}…` : text);
  },
);
test("htmlToText scans the whole input with no input ceiling", () => {
  const input = `Head${"<span></span>".repeat(23_631)}Tail words`;
  assert.equal(input.length, 307_217);
  assert.equal(htmlToText(input, 4000), "Head Tail words");
});
test("htmlToText bounds a 1 MiB unterminated tag", () => {
  const input = `Lead words ${"<a".repeat(524_288)}`;
  assert.equal(input.length, 1_048_587);
  const output = htmlToText(input, 4000);
  assert.equal(output, "Lead words…");
  assert.ok(output.length <= 4001);
});
test("htmlToText caps at maxChars and appends … only when cut", () => {
  assert.equal(htmlToText("x".repeat(2001), 2000), `${"x".repeat(2000)}…`);
  assert.equal(htmlToText("x".repeat(2000), 2000), "x".repeat(2000));
});
