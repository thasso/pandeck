/**
 * Local/edge parity for `jira_download_attachment` (Task-1704 PR-A, A15):
 * one fake Jira drives the local tool and the edge's real host plus client
 * mode's adapter. For every case both answers carry the same `attachment`
 * fields and stage the same bytes, and both equal what the case states
 * independently: the hand-written fields and the SHA-256 of the fixture's
 * own `i % 251` bytes. Only `fetch` and the local settings are stubbed.
 * Every value is fake.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  FIXTURE_API_CONFIG,
  FIXTURE_SITE,
  fixtureBytes,
  rawAttachment,
  sha256,
} from "../../test/jiraAttachmentFixtures.ts";

vi.mock("../../jiraSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../jiraSettings.ts")>()),
  getJiraToolConfig: () => FIXTURE_API_CONFIG,
}));

const { jiraDownloadAttachmentTool } = await import("./jiraTools.ts");
const { listSessionAttachments } = await import("../../sessionAttachments.ts");
const { createToolHost } = await import("../../gatewayTools/host.ts");
const { jiraDownloadAttachment } =
  await import("../../gatewayTools/jiraDownload.ts");
const { encodeAtlassianCredential } =
  await import("../../gatewayTools/atlassian.ts");
const { FILE_ADAPTERS, settleFileAnswer } =
  await import("../gateway/remoteFiles.ts");

interface OracleCase {
  name: string;
  id: string;
  /** What Jira's metadata read answers, beyond the fixture's defaults. */
  metadata: Record<string, unknown>;
  contentType: string | null;
  size: number;
  /** The `attachment` both routes answer, written out by hand. */
  attachment: Record<string, unknown>;
  /** The staged attachment's name and type. */
  staged: { name: string; mimeType: string };
}

const ORACLE: readonly OracleCase[] = [
  {
    name: "a PDF with its type",
    id: "10042",
    metadata: { filename: "report.pdf", size: 5000 },
    contentType: "application/pdf",
    size: 5000,
    attachment: {
      id: "10042",
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 5000,
      created: "2026-12-01T10:00:00.000+0000",
      author: "Ada Lovelace",
    },
    staged: { name: "report.pdf", mimeType: "application/pdf" },
  },
  {
    name: "no metadata type: the download's Content-Type decides",
    id: "10043",
    metadata: {
      filename: "data.csv",
      mimeType: undefined,
      size: 251,
      author: null,
    },
    contentType: "text/csv",
    size: 251,
    attachment: {
      id: "10043",
      filename: "data.csv",
      mimeType: null,
      size: 251,
      created: "2026-12-01T10:00:00.000+0000",
      author: null,
    },
    staged: { name: "data.csv", mimeType: "text/csv" },
  },
  {
    name: "no file name: the id names the file",
    id: "10044",
    metadata: { filename: "", mimeType: "image/png", size: 1 },
    contentType: null,
    size: 1,
    attachment: {
      id: "10044",
      filename: "",
      mimeType: "image/png",
      size: 1,
      created: "2026-12-01T10:00:00.000+0000",
      author: "Ada Lovelace",
    },
    staged: { name: "10044", mimeType: "image/png" },
  },
];

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string) => {
      const url = new URL(String(input));
      for (const entry of ORACLE) {
        if (url.pathname === `/rest/api/3/attachment/${entry.id}`)
          return Response.json(rawAttachment(entry.id, entry.metadata));
        if (url.pathname === `/rest/api/3/attachment/content/${entry.id}`)
          return new Response(
            fixtureBytes(entry.size),
            entry.contentType
              ? { headers: { "content-type": entry.contentType } }
              : {},
          );
      }
      return new Response("", { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

let sessions = 0;

/** The single staged attachment of `sessionId`, with its bytes. */
function stagedOf(sessionId: string) {
  const records = listSessionAttachments(sessionId);
  assert.equal(records.length, 1);
  const [record] = records;
  return { record: record!, bytes: readFileSync(record!.path) };
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content[0]?.type === "text" ? result.content[0].text! : "";

async function runLocal(id: string) {
  const sessionId = `jira-oracle-local-${sessions++}`;
  const result = await jiraDownloadAttachmentTool.execute(
    { attachmentId: id },
    { session: { sessionId } } as never,
  );
  return { json: JSON.parse(textOf(result)), ...stagedOf(sessionId) };
}

/** The edge's real host, then client mode's adapter on its file answer. */
async function runEdgeAndAdapter(id: string) {
  const host = createToolHost([jiraDownloadAttachment], { log: () => {} });
  const answer = await host.callForClient(
    "jira_download_attachment",
    { attachmentId: id },
    {
      clientId: "client-1",
      exposed: () => true,
      credential: () =>
        Promise.resolve({
          ok: true,
          credential: encodeAtlassianCredential({
            site: FIXTURE_SITE,
            email: "a@x.test",
            token: "fake-a15",
          }),
        }),
      onSettled: (fn) => queueMicrotask(fn),
    },
  );
  assert.ok(answer.ok && answer.file, JSON.stringify(answer));
  const { bytes, ...file } = answer.file;
  const sessionId = `jira-oracle-edge-${sessions++}`;
  const result = await settleFileAnswer(
    "jira_download_attachment",
    FILE_ADAPTERS.jira_download_attachment.adapter,
    { kind: "file", text: answer.text, file, bytes },
    sessionId,
  );
  return { json: JSON.parse(textOf(result)), ...stagedOf(sessionId) };
}

for (const entry of ORACLE)
  test(`local and edge plus adapter answer the same attachment and bytes: ${entry.name}`, async () => {
    const digest = sha256(fixtureBytes(entry.size));
    const local = await runLocal(entry.id);
    const remote = await runEdgeAndAdapter(entry.id);
    for (const side of [local, remote]) {
      assert.deepEqual(Object.keys(side.json), [
        "status",
        "attachment",
        "sessionAttachment",
      ]);
      assert.equal(side.json.status, "saved_attachment");
      assert.deepEqual(side.json.attachment, entry.attachment);
      assert.equal(sha256(side.bytes), digest);
      assert.equal(side.record.source, "jira");
      assert.equal(side.record.name, entry.staged.name);
      assert.equal(side.record.mimeType, entry.staged.mimeType);
      assert.deepEqual(side.json.sessionAttachment, {
        id: side.record.id,
        name: side.record.name,
        mimeType: side.record.mimeType,
        size: entry.size,
        path: side.record.path,
      });
    }
    // Byte for byte the same text, but for the staged record's own id/path.
    const placeheld = (side: typeof local) =>
      JSON.stringify(side.json)
        .replaceAll(JSON.stringify(side.record.path).slice(1, -1), "<path>")
        .replaceAll(side.record.id, "<id>");
    assert.equal(placeheld(remote), placeheld(local));
  });
