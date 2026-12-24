/**
 * Jira's and Confluence's `/mcp` uploads (Task-1470 PR1, D7/D9, AC9) through
 * the real edge host: the per-tool `/mcp` schema, the generic `uploadRefs`
 * claim before any credential read, the bridge into prepare and apply keyed
 * by `sourceUploadRef`, the vetted file name that names the upload and its
 * projection with size and digest, per-item success and failure, mixed
 * batches, mismatches, Confluence's exact-title rule for a new version, the
 * fixed refusal for an upload without a claimed transfer, and unchanged
 * action keys and hints. Uploads are sealed in the store as a PUT would; the
 * sites are stubbed. Every value is fake; digests are computed from the
 * fixtures.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  attachmentRow,
  fakeConfluenceAnswer,
  isWrite as isConfluenceWrite,
  json as confluenceJson,
  stubConfluenceWriteFetch,
} from "../test/confluenceMutateFetch.ts";
import { assertNoCredential } from "../test/credentialOracle.ts";
import { json, stubJiraFetch } from "../test/jiraEdgeFetch.ts";
import { fakeJiraAnswer, isWrite } from "../test/jiraMutateFetch.ts";
import { encodeAtlassianCredential } from "./atlassian.ts";
import { confluenceMutatePageTool } from "./confluenceMutatePage.ts";
import type {
  AtlassianCredential,
  AtlassianTokenCredential,
  ToolContext,
  TransferCaller,
} from "./descriptor.ts";
import type { ToolCaller } from "./host.ts";
import { createEdgeTools } from "./index.ts";
import { jiraMutateIssue } from "./jiraMutateIssue.ts";
import { TRANSFER_MISMATCH, TRANSFER_UNKNOWN } from "./uploads.ts";

const FAKE: AtlassianTokenCredential = {
  site: "acme.atlassian.net",
  email: "me@x.test",
  token: "FAKE-TOKEN-SENTINEL-0123456789",
};
const BOTH = ["delete:page:confluence", "delete:attachment:confluence"];
const MIB = 1024 * 1024;
const RELAY: TransferCaller = {
  userId: "user-1",
  binding: { path: "relay", clientId: "client-1" },
  origin: "http://127.0.0.1:4100",
};
const NO_TRANSFER_JIRA =
  "Uploading attachments isn't available on this connection; nothing was written to Jira.";
const NO_TRANSFER_CONFLUENCE =
  "Uploading attachments isn't available on this connection; nothing was written to Confluence.";

const binary = (size: number, seed = 0) =>
  Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i + seed) % 251));
/** Text bytes, so the Confluence fake's UTF-8 view is the file exactly. */
const text = (size: number, seed = 0) =>
  Buffer.from(
    Array.from({ length: size }, (_, i) =>
      String.fromCharCode(97 + ((i + seed) % 26)),
    ).join(""),
  );
const confluenceMutatePage = confluenceMutatePageTool({
  page: true,
  attachment: true,
});
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The real edge tools, with a counting `/mcp` caller and manual holds. */
function setup() {
  const edge = createEdgeTools({ log: () => {}, atlassianScopes: BOTH });
  const holds: (() => void)[] = [];
  let reads = 0;
  const caller: ToolCaller = {
    clientId: "client-1",
    exposed: () => true,
    credential: () => {
      reads += 1;
      return Promise.resolve({
        ok: true,
        credential: encodeAtlassianCredential(FAKE),
      });
    },
    onSettled: (fn) => void holds.push(fn),
    onDelivered: () => {},
    transferCaller: RELAY,
  };
  /** A sealed upload of `files` as named, as their PUTs would leave it. */
  const seal = (files: { fileName: string; bytes: Buffer }[]) => {
    const declared = files.map((file, i) => ({
      ref: `ref${i}`,
      fileName: file.fileName,
      size: file.bytes.byteLength,
      sha256: sha(file.bytes),
    }));
    const opened = edge.uploads.transfers.open(
      { userId: RELAY.userId, binding: RELAY.binding },
      declared,
      () => {},
    );
    if (!opened.ok) throw new Error(opened.message);
    opened.delivered(true);
    files.forEach((file, i) => {
      const writer = edge.uploads.transfers.take(opened.uploadId, `ref${i}`)!;
      for (let offset = 0; offset < file.bytes.byteLength; offset += MIB)
        writer.put(file.bytes.subarray(offset, offset + MIB));
      writer.finish();
    });
    return declared.map((entry) => ({
      sourceUploadRef: entry.ref,
      fileName: entry.fileName,
      size: entry.size,
      sha256: entry.sha256,
    }));
  };
  const call = async (name: string, items: unknown[]) => {
    const answer = await edge.host.mcpCall(name, { items }, caller);
    assertNoCredential(answer.ok ? answer.text : answer.message, FAKE);
    return answer;
  };
  return {
    edge,
    seal,
    call,
    reads: () => reads,
    settle: () => {
      for (const fn of holds.splice(0)) fn();
    },
  };
}

const resultOf = (answer: { ok: boolean; text?: string; message?: string }) => {
  expect(answer.ok, answer.message).toBe(true);
  return JSON.parse(answer.text!) as {
    items: Record<string, unknown>[];
    succeeded?: boolean;
  };
};

describe("jira_mutate_issue", () => {
  test("a mixed batch uploads each file under its vetted name, the bytes whole, projected with size and digest", async () => {
    const s = setup();
    const files = [
      { fileName: "notes.txt", bytes: text(300) },
      { fileName: "blob.bin", bytes: binary(2 * MIB + 7, 5) },
    ];
    const refs = s.seal(files);
    const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
    const answer = await s.call("jira_mutate_issue", [
      { operation: "comment", issue: "OPS-7", commentBody: "Done" },
      ...refs.map((ref) => ({
        operation: "uploadAttachment",
        issue: "OPS-7",
        ...ref,
      })),
    ]);
    const result = resultOf(answer);
    const uploads = seen.filter((request) => request.upload);
    expect(uploads.map((request) => request.upload!.fileName)).toEqual([
      "notes.txt",
      "blob.bin",
    ]);
    expect(uploads.map((request) => sha(request.upload!.bytes))).toEqual(
      files.map((file) => sha(file.bytes)),
    );
    expect(uploads.map((request) => request.upload!.bytes.byteLength)).toEqual([
      300,
      2 * MIB + 7,
    ]);
    const rows = result.items.filter(
      (item) => item.operation === "uploadAttachment",
    );
    expect(
      rows.map(({ fileName, size, sha256 }) => ({ fileName, size, sha256 })),
    ).toEqual(
      files.map((file) => ({
        fileName: file.fileName,
        size: file.bytes.byteLength,
        sha256: sha(file.bytes),
      })),
    );
    expect(s.reads()).toBe(1);
    s.settle();
    expect(s.edge.uploads.transfers.held).toEqual({ uploads: 0, scopes: 0 });
  });

  test("one upload Jira refuses fails that item alone; the other is written", async () => {
    const s = setup();
    const files = [
      { fileName: "a.txt", bytes: text(40) },
      { fileName: "b.txt", bytes: text(50, 3) },
    ];
    const refs = s.seal(files);
    const seen = stubJiraFetch((request) =>
      request.upload?.fileName === "b.txt"
        ? json({ errorMessages: ["fixture refusal"] }, 400)
        : fakeJiraAnswer(request),
    );
    const answer = await s.call(
      "jira_mutate_issue",
      refs.map((ref) => ({
        operation: "uploadAttachment",
        issue: "OPS-7",
        ...ref,
      })),
    );
    expect(answer.ok).toBe(true);
    const sent = seen.filter((request) => request.upload);
    expect(sent.map((request) => request.upload!.fileName)).toEqual([
      "a.txt",
      "b.txt",
    ]);
    const result = resultOf(answer) as unknown as {
      summary: string;
      items: Record<string, unknown>[];
    };
    expect(result.summary).toBe("Applied 1 change(s); 1 failed");
    expect(
      result.items.map(({ ok, fileName, size, sha256, error }) => ({
        ok,
        fileName,
        size,
        sha256,
        error,
      })),
    ).toEqual([
      {
        ok: true,
        fileName: "a.txt",
        size: 40,
        sha256: sha(files[0]!.bytes),
        error: undefined,
      },
      {
        ok: false,
        fileName: "b.txt",
        size: 50,
        sha256: sha(files[1]!.bytes),
        error: "Jira refused the change (HTTP 400): fixture refusal",
      },
    ]);
  });

  test("a digest that differs from the upload is refused before credentials, nothing sent", async () => {
    const s = setup();
    const [ref] = s.seal([{ fileName: "a.txt", bytes: text(40) }]);
    const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
    const answer = await s.call("jira_mutate_issue", [
      {
        operation: "uploadAttachment",
        issue: "OPS-7",
        ...ref!,
        sha256: sha(text(41)),
      },
    ]);
    expect(answer).toEqual({
      ok: false,
      code: "invalid_params",
      message: TRANSFER_MISMATCH,
    });
    expect(s.reads()).toBe(0);
    expect(seen).toEqual([]);
  });

  test("a file name other than the one declared at begin is refused before credentials", async () => {
    const s = setup();
    const [ref] = s.seal([{ fileName: "a.txt", bytes: text(40) }]);
    const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
    const answer = await s.call("jira_mutate_issue", [
      {
        operation: "uploadAttachment",
        issue: "OPS-7",
        ...ref!,
        fileName: "b.txt",
      },
    ]);
    expect(answer.ok ? "" : answer.message).toBe(TRANSFER_MISMATCH);
    expect(s.reads()).toBe(0);
    expect(seen.filter(isWrite)).toEqual([]);
  });

  test("an unknown ref is refused before credentials", async () => {
    const s = setup();
    const seen = stubJiraFetch();
    const answer = await s.call("jira_mutate_issue", [
      {
        operation: "uploadAttachment",
        issue: "OPS-7",
        sourceUploadRef: "nope",
        fileName: "a.txt",
        size: 4,
        sha256: sha(text(4)),
      },
    ]);
    expect(answer.ok ? "" : answer.message).toBe(TRANSFER_UNKNOWN);
    expect(s.reads()).toBe(0);
    expect(seen).toEqual([]);
  });

  test("ten uploads with 255-character names are uploaded and projected whole within the result budget", async () => {
    const s = setup();
    const files = Array.from({ length: 10 }, (_, i) => ({
      fileName: `${String(i).padStart(251, "n")}.txt`,
      bytes: text(9 + i, i),
    }));
    const refs = s.seal(files);
    const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
    const result = resultOf(
      await s.call(
        "jira_mutate_issue",
        refs.map((ref) => ({
          operation: "uploadAttachment",
          issue: "OPS-7",
          ...ref,
        })),
      ),
    );
    expect(
      seen.filter((request) => request.upload).map((r) => r.upload!.fileName),
    ).toEqual(files.map((file) => file.fileName));
    expect(
      result.items.map(({ fileName, size, sha256 }) => ({
        fileName,
        size,
        sha256,
      })),
    ).toEqual(
      files.map((file) => ({
        fileName: file.fileName,
        size: file.bytes.byteLength,
        sha256: sha(file.bytes),
      })),
    );
  });

  test("an upload item reaching execute without a claimed transfer is refused before credentials", async () => {
    const credential = vi.fn();
    await expect(
      jiraMutateIssue.execute(
        {
          items: [
            {
              operation: "uploadAttachment",
              issue: "OPS-7",
              sourceUploadRef: "ref0",
              fileName: "a.txt",
              size: 4,
              sha256: sha(text(4)),
            },
          ],
        },
        {
          credential,
          signal: new AbortController().signal,
          deadlineAt: Date.now() + 60_000,
        } as unknown as ToolContext<AtlassianCredential>,
      ),
    ).rejects.toThrow(NO_TRANSFER_JIRA);
    expect(credential).not.toHaveBeenCalled();
  });
});

describe("confluence_mutate_page", () => {
  test("a new attachment and a new version by exact title, each from its own upload", async () => {
    const s = setup();
    const files = [
      { fileName: "fresh.txt", bytes: text(120) },
      { fileName: "diagram.png", bytes: text(64, 7) },
    ];
    const refs = s.seal(files);
    const seen = stubConfluenceWriteFetch();
    const answer = await s.call("confluence_mutate_page", [
      { operation: "uploadAttachment", page: "123", ...refs[0]! },
      {
        operation: "uploadAttachment",
        page: "123",
        attachmentId: "att1",
        ...refs[1]!,
      },
    ]);
    const result = resultOf(answer);
    const uploads = seen.filter((request) => request.upload);
    expect(
      uploads.map((request) => [request.path, request.upload!.fileName]),
    ).toEqual([
      ["/wiki/rest/api/content/123/child/attachment", "fresh.txt"],
      ["/wiki/rest/api/content/123/child/attachment/att1/data", "diagram.png"],
    ]);
    expect(uploads.map((request) => request.upload!.text)).toEqual(
      files.map((file) => file.bytes.toString("utf8")),
    );
    const projected = result.items.map(
      (item) => item.attachment as Record<string, unknown>,
    );
    expect(
      projected.map(({ fileName, size, sha256 }) => ({
        fileName,
        size,
        sha256,
      })),
    ).toEqual(
      files.map((file) => ({
        fileName: file.fileName,
        size: file.bytes.byteLength,
        sha256: sha(file.bytes),
      })),
    );
    expect(s.reads()).toBe(1);
  });

  test("a new version whose file name is not the attachment's title writes nothing", async () => {
    const s = setup();
    const [ref] = s.seal([{ fileName: "other.png", bytes: text(10) }]);
    const seen = stubConfluenceWriteFetch((request) =>
      request.path === "/wiki/api/v2/attachments/att1"
        ? confluenceJson(attachmentRow())
        : fakeConfluenceAnswer(request),
    );
    const answer = await s.call("confluence_mutate_page", [
      {
        operation: "uploadAttachment",
        page: "123",
        attachmentId: "att1",
        ...ref!,
      },
    ]);
    expect(answer).toEqual({
      ok: false,
      code: "tool_error",
      message:
        'Attachment att1 is named "diagram.png", not "other.png". Pass one or the other. Nothing was written to Confluence.',
    });
    expect(seen.filter(isConfluenceWrite)).toEqual([]);
  });

  test("an upload item reaching execute without a claimed transfer is refused before credentials", async () => {
    const credential = vi.fn();
    await expect(
      confluenceMutatePage.execute(
        {
          items: [
            {
              operation: "uploadAttachment",
              page: "123",
              sourceUploadRef: "ref0",
              fileName: "a.txt",
              size: 4,
              sha256: sha(text(4)),
            },
          ],
        },
        {
          credential,
          signal: new AbortController().signal,
          deadlineAt: Date.now() + 60_000,
        } as unknown as ToolContext<AtlassianCredential>,
      ),
    ).rejects.toThrow(NO_TRANSFER_CONFLUENCE);
    expect(credential).not.toHaveBeenCalled();
  });
});

test("both writes keep their action keys and write hint on /mcp, with the upload fields in their /mcp schema only", () => {
  const { edge } = setup();
  expect(jiraMutateIssue.actionKey).toBe("jira:write");
  expect(confluenceMutatePage.actionKey).toBe("confluence:write");
  const listed = edge.host.mcpListing(() => true);
  for (const name of ["jira_mutate_issue", "confluence_mutate_page"]) {
    const tool = listed.find((entry) => entry.name === name)!;
    expect(tool.effect).toBe("write");
    const item = (
      tool.inputSchema.properties as unknown as {
        items: { items: { properties: Record<string, unknown> } };
      }
    ).items.items.properties;
    for (const field of ["sourceUploadRef", "fileName", "size", "sha256"])
      expect(item).toHaveProperty(field);
    expect(item).not.toHaveProperty("sourcePath");
    expect(item).not.toHaveProperty("sourceAttachmentId");
    const client = edge.host
      .list(() => true)
      .find((entry) => entry.name === name)!;
    const clientItem = (
      client.inputSchema.properties as unknown as {
        items: { items: { properties: Record<string, unknown> } };
      }
    ).items.items.properties;
    expect(clientItem).not.toHaveProperty("sourceUploadRef");
  }
});
