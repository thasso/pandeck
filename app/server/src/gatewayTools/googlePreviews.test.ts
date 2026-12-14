import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  clearGmailLabelCaches,
  readGmailThreadPreview,
} from "../googleGmailRead.ts";
import { edgeReadPolicy, LOCAL_POLICY } from "../googleApi.ts";
import { docxFixture } from "../test/docxFixture.ts";
import {
  createToolHost,
  effectiveDeadlineMs,
  type ToolCaller,
} from "./host.ts";
import { EDGE_TOOLS } from "./tools.ts";

const names = ["google_drive_preview", "google_gmail_thread_preview"];
const scope =
  "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly";
function caller(grants = scope) {
  const credential = vi.fn(async () => ({
    ok: true as const,
    credential: JSON.stringify({
      kind: "google-oauth",
      subject: "preview-test",
      email: "fake@example.test",
      scope: grants,
      accessToken: "fake",
      expiresAt: Date.now() + 60_000,
    }),
  }));
  return {
    clientId: "preview-test",
    credential,
    exposed: () => true,
  } satisfies ToolCaller;
}
afterEach(() => {
  vi.unstubAllGlobals();
  clearGmailLabelCaches();
});
const host = () => createToolHost(EDGE_TOOLS, { log: () => {} });
const json = (body: unknown) => new Response(JSON.stringify(body));

function gmail(
  body = "mail",
  big = false,
  docx?: Buffer,
  filename = "notes.docx",
  bodyHtml = false,
  attachmentMime?: string,
) {
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("/labels")) return json({ labels: [] });
      if (url.includes("/attachments/small"))
        return json({
          data: (docx ?? Buffer.from("attachment body")).toString("base64url"),
          size: 15,
        });
      if (url.includes("/threads/"))
        return json({
          id: "t1",
          messages: [
            {
              id: "m1",
              threadId: "t1",
              payload: {
                mimeType: "multipart/mixed",
                headers: [],
                parts: [
                  {
                    mimeType: bodyHtml ? "text/html" : "text/plain",
                    body: { data: Buffer.from(body).toString("base64url") },
                  },
                  ...(big
                    ? [
                        {
                          filename: "big.docx",
                          mimeType:
                            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                          body: { attachmentId: "big", size: 13 * 1024 * 1024 },
                        },
                      ]
                    : []),
                  {
                    filename: docx ? filename : "notes.txt",
                    mimeType:
                      attachmentMime ??
                      (docx
                        ? filename.endsWith(".html")
                          ? "text/html"
                          : "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        : "text/plain"),
                    body: { attachmentId: "small", size: 15 },
                  },
                ],
              },
            },
          ],
        });
      throw new Error("Unexpected fake request");
    }),
  );
  return seen;
}
async function preview(args: object = {}) {
  const answer = await host().call(
    names[1]!,
    { threadId: "t1", timeZone: "UTC", ...args },
    caller(),
  );
  assert.ok(answer.ok, JSON.stringify(answer));
  return JSON.parse(answer.text);
}
test("F001 expanded DOCX caps use the exact gateway skip outcome, local parsing unchanged", async () => {
  const docx = docxFixture([
    { name: "word/document.xml", text: "<w:p>Small benign document</w:p>" },
  ]);
  gmail("mail", false, docx);
  const policy = {
    ...edgeReadPolicy({
      signal: new AbortController().signal,
      describeFailure: () => "fixed",
    }),
    attachmentExtraction: {
      maxEntryBytes: 2,
      maxTotalBytes: 16,
      maxEntries: 4,
    },
  };
  const context = {
    accessToken: "fake",
    timeZone: "UTC",
    cacheKey: "fixture",
    policy,
  };
  const result = await readGmailThreadPreview(context, "t1", 1000);
  assert.equal(
    result.messages[0]?.text,
    "mail\n\n---\n\nAttachment: notes.docx (not read through the gateway: too large)",
  );
  assert.equal(result.messages[0]?.truncated, true);
  assert.equal(result.truncated, true);
  const local = await readGmailThreadPreview(
    { ...context, policy: LOCAL_POLICY },
    "t1",
    1000,
  );
  assert.ok(local.messages[0]?.text.includes("Small benign document"));
  assert.equal(local.truncated, false);
  const edge = await preview();
  assert.ok(edge.messages[0].text.includes("Small benign document"));
});

test("edge HTML attachments suppress scripts/styles and retain a truncated opening", async () => {
  gmail(
    "mail",
    false,
    Buffer.from(
      "<style>hidden</style><p>Opening words</p><script>hidden</script><p>" +
        "ordinary prose ".repeat(200) +
        "</p>",
    ),
    "notes.html",
  );
  const result = await preview({ maxChars: 1000 });
  assert.ok(result.messages[0].text.includes("Opening words"));
  assert.equal(result.messages[0].text.includes("hidden"), false);
  assert.equal(result.messages[0].text.includes("not read through"), false);
  assert.equal(result.truncated, true);
});

test("edge HTML message bodies use the cooperative scanner and preserve normal local output", async () => {
  gmail(
    "<style>hidden</style><p>Opening words</p><script>hidden</script><div>More words</div>",
    false,
    undefined,
    "unused",
    true,
  );
  const edge = await preview();
  const local = await readGmailThreadPreview(
    {
      accessToken: "fake",
      timeZone: "UTC",
      cacheKey: "fixture",
      policy: LOCAL_POLICY,
    },
    "t1",
    1000,
  );
  assert.equal(edge.messages[0].text, local.messages[0]?.text);
  assert.equal(edge.messages[0].text.includes("hidden"), false);
});

test.each([
  "TEXT/HTML",
  "APPLICATION/VND.OPENXMLFORMATS-OFFICEDOCUMENT.WORDPROCESSINGML.DOCUMENT",
])("case-insensitive %s cannot fall back to the local parser", async (mime) => {
  const buffer =
    mime === "TEXT/HTML"
      ? Buffer.from("<p>Opening words</p>")
      : docxFixture([
          { name: "word/document.xml", text: "<w:p>Opening words</w:p>" },
        ]);
  gmail("mail", false, buffer, "notes", false, mime);
  const policy = {
    ...edgeReadPolicy({
      signal: new AbortController().signal,
      describeFailure: () => "fixed",
    }),
    attachmentExtraction: { maxEntryBytes: 2, maxTotalBytes: 4, maxEntries: 4 },
  };
  const result = await readGmailThreadPreview(
    { accessToken: "fake", timeZone: "UTC", cacheKey: "fixture", policy },
    "t1",
    1000,
  );
  assert.ok(
    result.messages[0]?.text.includes(
      "Attachment: notes (not read through the gateway: too large)",
    ),
  );
  assert.equal(result.truncated, true);
});

test.each([
  '<script>if (a < b) console.log("ok");</script>',
  '<style>.note::before { content: "<"; }</style>',
  '<script>const text = "<style>";</script>',
])(
  "F002 body and attachment raw text preserve visible output: %s",
  async (raw) => {
    const html = `<p>Before</p>${raw}<p>After</p>`;
    for (const body of [true, false]) {
      gmail(
        body ? html : "mail",
        false,
        body ? undefined : Buffer.from(html),
        "notes.html",
        body,
      );
      const edge = await preview();
      const local = await readGmailThreadPreview(
        {
          accessToken: "fake",
          timeZone: "UTC",
          cacheKey: "fixture",
          policy: LOCAL_POLICY,
        },
        "t1",
        1000,
      );
      assert.equal(edge.messages[0].text, local.messages[0]?.text);
      assert.ok(edge.messages[0].text.includes("Before\nAfter"));
      assert.equal(edge.messages[0].truncated, false);
      assert.equal(edge.truncated, false);
    }
  },
);

test("E1 Gmail preview reads readable attachment bodies", async () => {
  gmail();
  const result = await preview();
  assert.equal(result.mode, "thread");
  assert.equal(result.timeZone, "UTC");
  assert.ok(
    result.messages[0].text.includes(
      "Attachment: notes.txt (text/plain)\nattachment body",
    ),
  );
});
test("E5 oversized declared attachments are skipped without a fetch", async () => {
  const seen = gmail("mail", true);
  const result = await preview();
  assert.ok(
    result.messages[0].text.includes(
      "Attachment: big.docx (not read through the gateway: too large)",
    ),
  );
  assert.ok(result.messages[0].text.includes("attachment body"));
  assert.equal(result.messages[0].truncated, true);
  assert.equal(result.truncated, true);
  assert.equal(
    seen.some((url) => url.includes("/attachments/big")),
    false,
  );
});
test("O4 skipped notes consume the remaining text budget", async () => {
  const seen = gmail("x".repeat(980), true);
  const result = await preview({ maxChars: 1000 });
  assert.equal(
    result.messages[0].text,
    `${"x".repeat(980)}\n\n---\n\n${"Attachment: big.docx (not read through the gateway: too large)".slice(0, 13)}`,
  );
  assert.equal(result.messages[0].text.length, 1000);
  assert.equal(
    result.messages[0].textCharCount,
    result.messages[0].text.length,
  );
  assert.equal(result.totalTextCharCount, result.messages[0].text.length);
  assert.equal(result.truncated, true);
  assert.equal(
    seen.some((url) => url.includes("/attachments/")),
    false,
  );
});
test("E2 Drive preview retains its exact payload and truncation", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) =>
      String(input).includes("/export")
        ? new Response("x".repeat(1500))
        : json({
            id: "f1",
            name: "Fake",
            mimeType: "application/vnd.google-apps.document",
          }),
    ),
  );
  const answer = await host().call(
    names[0]!,
    { fileId: "f1", maxChars: 1000, timeZone: "UTC" },
    caller(),
  );
  assert.ok(answer.ok, JSON.stringify(answer));
  const result = JSON.parse(answer.text);
  assert.deepEqual(
    Object.keys(result).sort(),
    [
      "file",
      "exportMimeType",
      "truncated",
      "textCharCount",
      "text",
      "timeZone",
    ].sort(),
  );
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 1001);
});
test("E3 area and input checks precede Google and vault reads", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const c = caller("https://www.googleapis.com/auth/drive.readonly");
  assert.deepEqual(
    await host().call(names[1]!, { threadId: "t1", timeZone: "UTC" }, c),
    {
      ok: false,
      code: "tool_error",
      message:
        "Google did not grant Gmail; connect Google again on the gateway's page and allow it.",
    },
  );
  assert.equal(fetch.mock.calls.length, 0);
  for (const [name, id] of [
    [names[0]!, "fileId"],
    [names[1]!, "threadId"],
  ]) {
    const c = caller();
    const answer = await host().call(name!, { [id!]: "  " }, c);
    assert.equal(answer.ok, false);
    assert.equal(c.credential.mock.calls.length, 0);
  }
});
test("Task-1551 D2: a predicate that turns everything off still lists and runs both previews; other tools are off", async () => {
  const h = host();
  assert.deepEqual([...h.clientOnlyNames()].sort(), names);
  assert.deepEqual(
    h
      .list(() => false)
      .map((tool) => tool.name)
      .sort(),
    names,
  );
  assert.equal(
    h.mcpList(() => true).some((t) => names.includes(t.name)),
    false,
  );
  gmail();
  const allOff = { ...caller(), exposed: () => false };
  const answer = await h.call(
    names[1]!,
    { threadId: "t1", timeZone: "UTC" },
    allOff,
  );
  assert.ok(answer.ok, JSON.stringify(answer));
  const other = { ...caller(), exposed: () => false };
  const refused = await h.call(
    "google_drive_get_file",
    { fileId: "f1" },
    other,
  );
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.code, "tool_error");
  assert.equal(other.credential.mock.calls.length, 0);
});

test("E4 client-only previews are hidden and refused by MCP before validation", async () => {
  const h = host();
  const c = caller();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const name of names) {
    assert.ok(h.list(() => true).some((tool) => tool.name === name));
    assert.equal(
      h.mcpList(() => true).some((tool) => tool.name === name),
      false,
    );
    assert.deepEqual(await h.mcpCall(name, {}, c), {
      ok: false,
      code: "unknown_tool",
      message: "No such tool.",
    });
    const descriptor = EDGE_TOOLS.find((tool) => tool.name === name)!;
    assert.equal(
      effectiveDeadlineMs(descriptor),
      name === names[0] ? 30_000 : 120_000,
    );
  }
  assert.equal(c.credential.mock.calls.length, 0);
  assert.equal(fetch.mock.calls.length, 0);
});
