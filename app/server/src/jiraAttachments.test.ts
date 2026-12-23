/**
 * The shared attachment core (Task-1704 PR-A, A1-A3, A8, A9) through the real
 * Jira client and Atlassian transport, with only `fetch` stubbed. Expected
 * bounds are the contract's numbers, not the module's constants: a 4 MiB
 * list read (4,194,304 bytes), a 256 KiB metadata read (262,144 bytes) and a
 * 50,000-character listing page.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import {
  JiraAttachmentReadError,
  downloadJiraAttachment,
  lookupJiraAttachments,
} from "./jiraAttachments.ts";
import { runJiraLookup } from "./jiraLookup.ts";
import { JiraReadRefusal } from "./jiraRead.ts";
import {
  FIXTURE_API_CONFIG,
  FIXTURE_BEARER_CONFIG,
  FIXTURE_CLOUD_ID,
  FIXTURE_SITE,
  fixtureBytes,
  paddedJson,
  pendingUntilAbort,
  rawAttachment,
  recordingFetch,
  sha256,
  streamedBody,
} from "./test/jiraAttachmentFixtures.ts";

const LIST_READ_BYTES = 4_194_304;
const METADATA_READ_BYTES = 262_144;
const PAGE_MAX_CHARS = 50_000;
const ENTRY_KEYS = ["id", "filename", "mimeType", "size", "created", "author"];

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(
  handler: Parameters<typeof recordingFetch>[0],
): ReturnType<typeof recordingFetch>["seen"] {
  const { fetch, seen } = recordingFetch(handler);
  vi.stubGlobal("fetch", vi.fn(fetch));
  return seen;
}

function issueAnswer(attachments: unknown[], key = "OPS-1") {
  return { id: "10001", key, fields: { attachment: attachments } };
}

const LOOKUP_DEPS = {
  fieldMap: () => Promise.reject(new Error("unused")),
  issueLinkTypes: () => Promise.reject(new Error("unused")),
};

describe("kind=attachments listing", () => {
  test("A1: one bounded issue read carrying the signal; six fields, newest first, ties by id", async () => {
    const attachments = [
      rawAttachment("9", { created: "2026-12-01T10:00:00.000+0000" }),
      rawAttachment("10", { created: "2026-12-01T10:00:00.000+0000" }),
      // 09:30 UTC: after "9" and "10", before "12".
      rawAttachment("11", { created: "2026-12-01T10:30:00.000+0100" }),
      rawAttachment("12", { created: "2026-12-02T08:00:00.000+0000" }),
      rawAttachment("13", { author: null, mimeType: undefined }),
    ];
    const seen = stubFetch(() => Response.json(issueAnswer(attachments)));
    const controller = new AbortController();
    const payload = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: " OPS-1 " },
      controller.signal,
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "GET");
    assert.equal(
      seen[0]!.url.href,
      `https://${FIXTURE_SITE}/rest/api/3/issue/OPS-1?fields=attachment`,
    );
    assert.equal(seen[0]!.signal, controller.signal);
    assert.deepEqual(payload, {
      kind: "attachments",
      issue: {
        key: "OPS-1",
        issueUrl: `https://${FIXTURE_SITE}/browse/OPS-1`,
      },
      total: 5,
      startAt: 0,
      returned: 5,
      attachments: [
        {
          id: "12",
          filename: "file-12.pdf",
          mimeType: "application/pdf",
          size: 3,
          created: "2026-12-02T08:00:00.000+0000",
          author: "Ada Lovelace",
        },
        {
          id: "13",
          filename: "file-13.pdf",
          mimeType: null,
          size: 3,
          created: "2026-12-01T10:00:00.000+0000",
          author: null,
        },
        {
          id: "10",
          filename: "file-10.pdf",
          mimeType: "application/pdf",
          size: 3,
          created: "2026-12-01T10:00:00.000+0000",
          author: "Ada Lovelace",
        },
        {
          id: "9",
          filename: "file-9.pdf",
          mimeType: "application/pdf",
          size: 3,
          created: "2026-12-01T10:00:00.000+0000",
          author: "Ada Lovelace",
        },
        {
          id: "11",
          filename: "file-11.pdf",
          mimeType: "application/pdf",
          size: 3,
          created: "2026-12-01T10:30:00.000+0100",
          author: "Ada Lovelace",
        },
      ],
    });
    // No content, thumbnail or self URL leaks into the answer.
    assert.doesNotMatch(JSON.stringify(payload), /\/rest\/api\/3\/attachment/);
  });

  test("A1: fractional maxResults still advances, while non-positive and invalid values retain defaults", async () => {
    const attachments = Array.from({ length: 60 }, (_, i) =>
      rawAttachment(String(1000 + i)),
    );
    stubFetch(() => Response.json(issueAnswer(attachments)));

    const fractional = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1", maxResults: 0.5 },
      undefined,
    );
    assert.equal(fractional.returned, 1);
    assert.equal(fractional.nextStartAt, 1);
    const continuation = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1", maxResults: 0.5, startAt: fractional.nextStartAt },
      undefined,
    );
    assert.equal(continuation.returned, 1);
    assert.equal(continuation.nextStartAt, 2);

    for (const maxResults of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const page = await lookupJiraAttachments(
        FIXTURE_API_CONFIG,
        { issue: "OPS-1", maxResults },
        undefined,
      );
      assert.equal(page.returned, 50);
      assert.equal(page.nextStartAt, 50);
    }
  });

  test("A1: maxResults defaults to 50 and clamps to 100", async () => {
    const attachments = Array.from({ length: 120 }, (_, i) =>
      rawAttachment(String(1000 + i)),
    );
    stubFetch(() => Response.json(issueAnswer(attachments)));
    const first = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1" },
      undefined,
    );
    assert.equal(first.returned, 50);
    assert.equal(first.nextStartAt, 50);
    assert.equal(first.total, 120);
    assert.equal(first.truncated, undefined);
    const wide = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1", maxResults: 500 },
      undefined,
    );
    assert.equal(wide.returned, 100);
    assert.equal(wide.nextStartAt, 100);
    const last = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1", startAt: 100, maxResults: 100 },
      undefined,
    );
    assert.equal(last.returned, 20);
    assert.equal(last.nextStartAt, undefined);
  });

  test("A2: long entries page within 50,000 characters and continuation is lossless", async () => {
    const created = (i: number) =>
      `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T10:00:00.000+0000`;
    const attachments = Array.from({ length: 100 }, (_, i) =>
      rawAttachment(String(20_000 + i), {
        // Quotes and control characters lengthen the escaped JSON.
        filename: `${'"\u0001'.repeat(10)}${String(i).padStart(3, "0")}${"n".repeat(600)}`,
        mimeType: `application/${"t".repeat(400)}`,
        created: created(i),
        author: { displayName: "A".repeat(400) },
      }),
    );
    const expectedOrder = attachments
      .map((entry, i) => ({ id: entry.id as string, time: created(i) }))
      .sort((a, b) =>
        a.time !== b.time
          ? a.time < b.time
            ? 1
            : -1
          : Number(b.id) - Number(a.id),
      )
      .map((entry) => entry.id);
    stubFetch(() => Response.json(issueAnswer(attachments)));
    const ids: string[] = [];
    let startAt: number | undefined = 0;
    let pages = 0;
    while (startAt !== undefined) {
      const page = await lookupJiraAttachments(
        FIXTURE_API_CONFIG,
        { issue: "OPS-1", startAt, maxResults: 100 },
        undefined,
      );
      pages += 1;
      assert.ok(pages <= 100, "paging terminates");
      assert.ok(JSON.stringify(page).length <= PAGE_MAX_CHARS);
      const entries = page.attachments as Array<Record<string, unknown>>;
      assert.ok(entries.length >= 1, "every page advances");
      assert.equal(page.returned, entries.length);
      for (const entry of entries) {
        assert.deepEqual(Object.keys(entry), ENTRY_KEYS);
        const filename = entry.filename as string;
        assert.equal(filename.length, 512);
        assert.ok(filename.endsWith("…"));
        assert.equal((entry.mimeType as string).length, 255);
        ids.push(entry.id as string);
      }
      if (page.nextStartAt !== undefined) {
        assert.equal(page.nextStartAt, startAt + entries.length);
        assert.equal(page.truncated, true);
      }
      startAt = page.nextStartAt as number | undefined;
    }
    assert.ok(pages >= 2, "the bound cut at least one page");
    assert.deepEqual(ids, expectedOrder);
  });

  test("A3: an issue body over 4 MiB refuses with the fixed text and cancels the body", async () => {
    const marker = "UPSTREAM-MARKER-7f3a";
    let cancelled = false;
    const body = new TextEncoder().encode(
      paddedJson(
        issueAnswer([rawAttachment("1", { filename: marker })]),
        // Past the bound by more than the stream's lookahead, so there is
        // still a body to cancel once the read stops.
        LIST_READ_BYTES + 512 * 1024,
      ),
    );
    stubFetch(
      () =>
        new Response(
          streamedBody(body, {
            chunkBytes: 64 * 1024,
            onCancel: () => (cancelled = true),
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const err = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1" },
      undefined,
    ).catch((error: unknown) => error);
    assert.ok(err instanceof JiraAttachmentReadError);
    assert.equal(err.reason, "list_too_large");
    assert.equal(
      err.message,
      "The attachment list of OPS-1 is larger than the 4 MiB read limit; nothing was listed.",
    );
    assert.ok(!err.message.includes(marker));
    assert.ok(cancelled, "the body was cancelled");
  });

  test("A3: one byte past 4 MiB already refuses", async () => {
    stubFetch(
      () =>
        new Response(
          paddedJson(issueAnswer([rawAttachment("1")]), LIST_READ_BYTES + 1),
        ),
    );
    await assert.rejects(
      lookupJiraAttachments(FIXTURE_API_CONFIG, { issue: "OPS-1" }, undefined),
      (err: unknown) =>
        err instanceof JiraAttachmentReadError &&
        err.reason === "list_too_large",
    );
  });

  test("A3: an issue body of exactly 4 MiB is read", async () => {
    stubFetch(
      () =>
        new Response(
          paddedJson(issueAnswer([rawAttachment("1")]), LIST_READ_BYTES),
        ),
    );
    const payload = await lookupJiraAttachments(
      FIXTURE_API_CONFIG,
      { issue: "OPS-1" },
      undefined,
    );
    assert.equal(payload.returned, 1);
  });

  test("a missing issue refuses through jira_lookup before any request", async () => {
    const seen = stubFetch(() => Response.json({}));
    for (const issue of [undefined, "", "   "])
      await assert.rejects(
        runJiraLookup(
          FIXTURE_API_CONFIG,
          { kind: "attachments", ...(issue === undefined ? {} : { issue }) },
          LOOKUP_DEPS,
        ),
        (err: unknown) =>
          err instanceof JiraReadRefusal &&
          err.code === "attachments_issue_missing",
      );
    assert.equal(seen.length, 0);
  });

  test("jira_lookup dispatches kind=attachments to the listing", async () => {
    stubFetch(() => Response.json(issueAnswer([rawAttachment("5")])));
    const payload = await runJiraLookup(
      FIXTURE_API_CONFIG,
      { kind: "attachments", issue: "OPS-1" },
      LOOKUP_DEPS,
    );
    assert.equal(payload.kind, "attachments");
    assert.equal(payload.returned, 1);
  });
});

describe("downloadJiraAttachment", () => {
  test("A8: malformed ids refuse before any request", async () => {
    const seen = stubFetch(() => Response.json({}));
    for (const id of [
      "../x",
      "10042/../../",
      "abc",
      "",
      "0",
      "01",
      "1".repeat(20),
    ])
      await assert.rejects(
        downloadJiraAttachment(FIXTURE_API_CONFIG, id, 1024),
        (err: unknown) =>
          err instanceof JiraAttachmentReadError && err.reason === "invalid_id",
        id,
      );
    assert.equal(seen.length, 0);
  });

  test("A8: the gateway config variant refuses listing and download before any request", async () => {
    const seen = stubFetch(() => Response.json({}));
    const gateway = { jiraHost: FIXTURE_SITE, gateway: true as const };
    await assert.rejects(
      downloadJiraAttachment(gateway, "10042", 1024),
      (err: unknown) =>
        err instanceof JiraAttachmentReadError &&
        err.reason === "gateway_config",
    );
    await assert.rejects(
      lookupJiraAttachments(gateway, { issue: "OPS-1" }, undefined),
      (err: unknown) =>
        err instanceof JiraAttachmentReadError &&
        err.reason === "gateway_config",
    );
    assert.equal(seen.length, 0);
  });

  test("A8: content comes from the site by id, whatever the metadata's content URL names", async () => {
    const bytes = fixtureBytes(1000);
    const seen = stubFetch((url) =>
      url.pathname === "/rest/api/3/attachment/10042"
        ? Response.json(
            rawAttachment("10042", {
              size: 1000,
              content: "https://evil.test/steal?x=1",
            }),
          )
        : url.pathname === "/rest/api/3/attachment/content/10042"
          ? new Response(bytes, {
              headers: { "content-type": "application/pdf" },
            })
          : Response.json({}, { status: 404 }),
    );
    const controller = new AbortController();
    const result = await downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      1024,
      controller.signal,
    );
    assert.deepEqual(
      seen.map((request) => request.url.href),
      [
        `https://${FIXTURE_SITE}/rest/api/3/attachment/10042`,
        `https://${FIXTURE_SITE}/rest/api/3/attachment/content/10042`,
      ],
    );
    assert.ok(seen.every((request) => request.signal === controller.signal));
    assert.ok(
      seen.every((request) => request.authorization?.startsWith("Basic ")),
    );
    assert.equal(sha256(result.bytes), sha256(fixtureBytes(1000)));
    assert.equal(result.contentType, "application/pdf");
    assert.deepEqual(result.metadata, {
      id: "10042",
      filename: "file-10042.pdf",
      mimeType: "application/pdf",
      size: 1000,
      created: "2026-12-01T10:00:00.000+0000",
      author: "Ada Lovelace",
    });
  });

  test("A8: Bearer reads metadata and content from the fixed API base", async () => {
    const base = `https://api.atlassian.com/ex/jira/${FIXTURE_CLOUD_ID}`;
    const seen = stubFetch((url) =>
      url.pathname.endsWith("/rest/api/3/attachment/10042")
        ? Response.json(rawAttachment("10042", { size: 3 }))
        : new Response(fixtureBytes(3)),
    );
    await downloadJiraAttachment(FIXTURE_BEARER_CONFIG, "10042", 1024);
    assert.deepEqual(
      seen.map((request) => request.url.href),
      [
        `${base}/rest/api/3/attachment/10042`,
        `${base}/rest/api/3/attachment/content/10042`,
      ],
    );
    assert.ok(
      seen.every(
        (request) => request.authorization === "Bearer fake-jira-bearer-token",
      ),
    );
  });

  test("A8: metadata over 256 KiB refuses with a fixed text and no content request", async () => {
    const marker = "META-MARKER-91c2";
    const seen = stubFetch(
      () =>
        new Response(
          paddedJson(
            rawAttachment("10042", { filename: marker }),
            METADATA_READ_BYTES + 1,
          ),
        ),
    );
    const err = await downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      1024,
    ).catch((error: unknown) => error);
    assert.ok(err instanceof JiraAttachmentReadError);
    assert.equal(err.reason, "metadata_too_large_response");
    assert.equal(
      err.message,
      "The metadata of attachment 10042 is larger than the 256 KiB read limit; nothing was saved.",
    );
    assert.equal(seen.length, 1);
  });

  test("A8: metadata of exactly 256 KiB is read", async () => {
    const seen = stubFetch((url) =>
      url.pathname === "/rest/api/3/attachment/10042"
        ? new Response(
            paddedJson(
              rawAttachment("10042", { size: 3 }),
              METADATA_READ_BYTES,
            ),
          )
        : new Response(fixtureBytes(3)),
    );
    const result = await downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      1024,
    );
    assert.equal(result.bytes.byteLength, 3);
    assert.equal(seen.length, 2);
  });

  test("a declared size over the limit refuses with no content request", async () => {
    const seen = stubFetch(() =>
      Response.json(rawAttachment("10042", { size: 1025 })),
    );
    const err = await downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      1024,
    ).catch((error: unknown) => error);
    assert.ok(err instanceof JiraAttachmentReadError);
    assert.equal(err.reason, "metadata_too_large");
    assert.equal(
      err.message,
      "file-10042.pdf is 1025 bytes, above the 1024-byte limit; raise maxBytes to fetch it.",
    );
    assert.equal(seen.length, 1);
  });

  test("A9: an abort during the metadata read rejects with the abort", async () => {
    const controller = new AbortController();
    let requested!: () => void;
    const started = new Promise<void>((resolve) => (requested = resolve));
    const seen = stubFetch((_url, init) => {
      requested();
      return pendingUntilAbort(init.signal);
    });
    const download = downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      1024,
      controller.signal,
    );
    await started;
    controller.abort();
    await assert.rejects(
      download,
      (err: unknown) => err === controller.signal.reason,
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.signal, controller.signal);
  });

  test("A9: an abort during the content stream rejects with the abort", async () => {
    const controller = new AbortController();
    let streaming!: () => void;
    const started = new Promise<void>((resolve) => (streaming = resolve));
    const seen = stubFetch((url, init) => {
      if (url.pathname === "/rest/api/3/attachment/10042")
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
    const download = downloadJiraAttachment(
      FIXTURE_API_CONFIG,
      "10042",
      8192,
      controller.signal,
    );
    await started;
    controller.abort();
    await assert.rejects(
      download,
      (err: unknown) => err === controller.signal.reason,
    );
    assert.equal(seen.length, 2);
    assert.ok(seen.every((request) => request.signal === controller.signal));
  });
});
