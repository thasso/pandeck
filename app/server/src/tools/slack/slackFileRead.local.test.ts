/**
 * The local `slack_file_read`, frozen in full (Task-1614 V0, AC6): every
 * status as the whole `details` object and the exact result text, and every
 * local error as its exact message. The expectations are hand-written
 * literals, proven against the implementation before the shared core was
 * extracted, and never edited after. Every value is fake.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

vi.mock("../../slackSettings.ts", () => ({
  getSlackPublicApiConfig: () => ({
    enabled: true,
    token: "xoxp-frozen-baseline",
    tokenMode: "user",
    workspaceHost: "example.slack.com",
    teamId: "T1",
    timezone: "Europe/Berlin",
    defaultMaxResults: 20,
    source: "personal-user-oauth",
    grantedUserScopes: [],
  }),
}));

import { clearSlackMetadataCaches, slackFileReadTool } from "./slackTools.ts";

const ctx = {
  toolCallId: "call",
  session: {
    sessionId: "slack-file-read-v0",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

const IDENTITY = {
  provider: "slack",
  credential: "personal_user_oauth",
  teamId: "T1",
  workspaceHost: "example.slack.com",
  source: "personal-user-oauth",
};

type Answer = () => Response;
let routes: Record<string, Answer> = {};
let requested: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
  clearSlackMetadataCaches();
  routes = {};
  requested = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    requested.push(url);
    const answer = routes[url];
    if (!answer) throw new Error(`unexpected ${url}`);
    return answer();
  });
});

const FILES_INFO = "https://slack.com/api/files.info";
const filesInfo = (file: Record<string, unknown>) => {
  routes[FILES_INFO] = () => new Response(JSON.stringify({ ok: true, file }));
};
const filesInfoError = (error: string) => {
  routes[FILES_INFO] = () => new Response(JSON.stringify({ ok: false, error }));
};

/** The whole result: `details` and the exact text of the literal expected. */
async function resultIs(
  params: Parameters<typeof slackFileReadTool.execute>[0],
  expected: Record<string, unknown>,
) {
  const result = await slackFileReadTool.execute(params, ctx);
  assert.deepEqual(result.details, expected);
  assert.deepEqual(result.content, [
    { type: "text", text: JSON.stringify(expected, null, 2) },
  ]);
}

async function failsWith(
  params: Parameters<typeof slackFileReadTool.execute>[0],
  message: string,
) {
  await assert.rejects(slackFileReadTool.execute(params, ctx), { message });
}

describe("local slack_file_read, frozen (Task-1614 V0)", () => {
  test("content: a text file inline, with the full file, detected MIME, permalink and origin", async () => {
    filesInfo({
      id: "F1",
      name: "notes.txt",
      title: "Notes",
      mimetype: "text/plain",
      filetype: "text",
      size: 11,
      permalink: "https://example.slack.com/files/U1/F1/notes.txt",
      mode: "hosted",
      is_external: false,
      url_private_download: "https://files.slack.com/files-pri/T1-F1/notes.txt",
    });
    routes["https://files.slack.com/files-pri/T1-F1/notes.txt"] = () =>
      new Response("hello world", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    await resultIs(
      {
        fileId: "F1",
        conversation: "C1",
        messageTs: "1717426730.000001",
        threadTs: "1717426700.000100",
      },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F1",
          name: "notes.txt",
          title: "Notes",
          mimetype: "text/plain",
          filetype: "text",
          size: 11,
          permalink: "https://example.slack.com/files/U1/F1/notes.txt",
          mode: "hosted",
          isExternal: false,
          detectedMimeType: "text/plain",
        },
        origin: {
          conversation: "C1",
          messageTs: "1717426730.000001",
          threadTs: "1717426700.000100",
        },
        status: "content",
        content: "hello world",
        contentTruncated: false,
        downloadedBytes: 11,
      },
    );
  });

  test("content: cut to maxCharacters, and a served text MIME inlines a declared binary", async () => {
    filesInfo({
      id: "F2",
      name: "data.bin",
      mimetype: "application/octet-stream",
      url_private: "https://files.slack.com/files-pri/T1-F2/data.bin",
    });
    routes["https://files.slack.com/files-pri/T1-F2/data.bin"] = () =>
      new Response('{"a":1,"b":2}', {
        headers: { "content-type": "application/json" },
      });
    await resultIs(
      { fileId: "F2", maxCharacters: 5 },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F2",
          name: "data.bin",
          mimetype: "application/octet-stream",
          detectedMimeType: "application/json",
        },
        origin: {},
        status: "content",
        content: '{"a"…',
        contentTruncated: true,
        downloadedBytes: 13,
      },
    );
  });

  test("download_limit_reached: a declared size over the limit downloads nothing", async () => {
    filesInfo({
      id: "F3",
      name: "big.txt",
      mimetype: "text/plain",
      size: 1000,
      url_private: "https://files.slack.com/files-pri/T1-F3/big.txt",
    });
    await resultIs(
      { fileId: "F3", maxDownloadBytes: 10 },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F3",
          name: "big.txt",
          mimetype: "text/plain",
          size: 1000,
        },
        origin: {},
        status: "download_limit_reached",
        downloadedBytes: 0,
      },
    );
    assert.deepEqual(requested, [FILES_INFO]);
  });

  test("download_limit_reached: a text stream cut at the byte limit", async () => {
    filesInfo({
      id: "F4",
      name: "stream.txt",
      mimetype: "text/plain",
      url_private: "https://files.slack.com/files-pri/T1-F4/stream.txt",
    });
    routes["https://files.slack.com/files-pri/T1-F4/stream.txt"] = () =>
      new Response("abcdefghijkl", {
        headers: { "content-type": "text/plain" },
      });
    await resultIs(
      { fileId: "F4", maxDownloadBytes: 5 },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F4",
          name: "stream.txt",
          mimetype: "text/plain",
          detectedMimeType: "text/plain",
        },
        origin: {},
        status: "download_limit_reached",
        content: "abcde",
        contentTruncated: true,
        downloadedBytes: 5,
      },
    );
  });

  test("download_limit_reached: an empty binary is not staged", async () => {
    filesInfo({
      id: "F5",
      name: "empty.pdf",
      mimetype: "application/pdf",
      url_private: "https://files.slack.com/files-pri/T1-F5/empty.pdf",
    });
    routes["https://files.slack.com/files-pri/T1-F5/empty.pdf"] = () =>
      new Response("", { headers: { "content-type": "application/pdf" } });
    await resultIs(
      { fileId: "F5" },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F5",
          name: "empty.pdf",
          mimetype: "application/pdf",
          detectedMimeType: "application/pdf",
        },
        origin: {},
        status: "download_limit_reached",
        downloadedBytes: 0,
      },
    );
  });

  test("saved_attachment: a binary is staged as a session attachment", async () => {
    filesInfo({
      id: "F6",
      name: "doc.pdf",
      title: "Doc",
      mimetype: "application/pdf",
      filetype: "pdf",
      size: 5,
      url_private_download: "https://files.slack.com/files-pri/T1-F6/doc.pdf",
    });
    routes["https://files.slack.com/files-pri/T1-F6/doc.pdf"] = () =>
      new Response("%PDF-", { headers: { "content-type": "application/pdf" } });
    const result = await slackFileReadTool.execute(
      { fileId: "F6", conversation: "C1" },
      ctx,
    );
    const id = (result.details as { attachment?: { id?: unknown } }).attachment
      ?.id;
    assert.equal(typeof id, "string");
    assert.match(id as string, /^\d+-[a-z0-9]+$/);
    const expected = {
      capability: "file_read",
      identity: IDENTITY,
      file: {
        id: "F6",
        name: "doc.pdf",
        title: "Doc",
        mimetype: "application/pdf",
        filetype: "pdf",
        size: 5,
        detectedMimeType: "application/pdf",
      },
      origin: { conversation: "C1" },
      status: "saved_attachment",
      attachment: {
        id,
        name: "doc.pdf",
        mimeType: "application/pdf",
        size: 5,
      },
      downloadedBytes: 5,
    };
    assert.deepEqual(result.details, expected);
    assert.deepEqual(result.content, [
      { type: "text", text: JSON.stringify(expected, null, 2) },
    ]);
  });

  test("deleted, external_metadata_only and download_unavailable answer metadata only", async () => {
    filesInfo({ id: "F7", name: "gone.txt", mode: "tombstone" });
    await resultIs(
      { fileId: "F7" },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: { id: "F7", name: "gone.txt", mode: "tombstone" },
        origin: {},
        status: "deleted",
      },
    );
    filesInfo({
      id: "F8",
      title: "Design doc",
      mimetype: "application/vnd.google-apps.document",
      permalink: "https://example.slack.com/files/U1/F8/design_doc",
      mode: "external",
      is_external: true,
      external_type: "gdrive",
      url_private: "https://docs.google.com/document/d/x",
    });
    await resultIs(
      { fileId: "F8" },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: {
          id: "F8",
          title: "Design doc",
          mimetype: "application/vnd.google-apps.document",
          permalink: "https://example.slack.com/files/U1/F8/design_doc",
          mode: "external",
          isExternal: true,
          externalType: "gdrive",
        },
        origin: {},
        status: "external_metadata_only",
      },
    );
    filesInfo({
      id: "F9",
      name: "nolink.txt",
      mimetype: "text/plain",
      permalink: "https://files.slack.com/files-pri/T1-F9/nolink.txt",
    });
    await resultIs(
      { fileId: "F9" },
      {
        capability: "file_read",
        identity: IDENTITY,
        file: { id: "F9", name: "nolink.txt", mimetype: "text/plain" },
        origin: {},
        status: "download_unavailable",
      },
    );
    assert.deepEqual(requested, [FILES_INFO, FILES_INFO, FILES_INFO]);
  });

  test("files.info refusals answer a status with the file id only", async () => {
    const cases: [string, string][] = [
      ["file_not_found", "inaccessible_or_deleted"],
      ["not_found", "inaccessible_or_deleted"],
      ["missing_scope", "files_read_scope_missing"],
      ["no_permission", "permission_restricted"],
      ["channel_not_found", "permission_restricted"],
      ["not_in_channel", "permission_restricted"],
    ];
    for (const [code, status] of cases) {
      filesInfoError(code);
      await resultIs(
        { fileId: "F10", messageTs: "1717426730.000001" },
        {
          capability: "file_read",
          identity: IDENTITY,
          file: { id: "F10" },
          origin: { messageTs: "1717426730.000001" },
          status,
        },
      );
    }
  });

  test("input refusals", async () => {
    await failsWith(
      { fileId: "x1" },
      "fileId must be a Slack file id such as F123.",
    );
    await failsWith(
      { fileId: "F1", messageTs: "x" },
      "messageTs must be a Slack timestamp such as 1717426730.123456.",
    );
    await failsWith(
      { fileId: "F1", threadTs: "x" },
      "threadTs must be a Slack timestamp such as 1717426730.123456.",
    );
    assert.deepEqual(requested, []);
  });

  test("download URL refusals send nothing to the refused host", async () => {
    filesInfo({ id: "F1", mimetype: "text/plain", url_private: "not a url" });
    await failsWith(
      { fileId: "F1" },
      "Slack returned an invalid private file URL.",
    );
    filesInfo({
      id: "F1",
      mimetype: "text/plain",
      url_private: "https://evil.example/F1",
    });
    await failsWith(
      { fileId: "F1" },
      "Slack returned an unsafe private file URL.",
    );
    filesInfo({
      id: "F1",
      mimetype: "text/plain",
      url_private: "https://files.slack.com/files-pri/T1-F1/a.txt",
    });
    routes["https://files.slack.com/files-pri/T1-F1/a.txt"] = () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/stolen" },
      });
    await failsWith(
      { fileId: "F1" },
      "Slack file download redirected to an unsafe URL.",
    );
    assert.deepEqual(requested, [
      FILES_INFO,
      FILES_INFO,
      FILES_INFO,
      "https://files.slack.com/files-pri/T1-F1/a.txt",
    ]);
  });

  test("redirect limit: a fourth redirect, or one without a location", async () => {
    filesInfo({
      id: "F1",
      mimetype: "text/plain",
      url_private: "https://files.slack.com/r0",
    });
    for (const hop of [0, 1, 2, 3])
      routes[`https://files.slack.com/r${hop}`] = () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://files.slack.com/r${hop + 1}` },
        });
    await failsWith(
      { fileId: "F1" },
      "Slack file download exceeded the redirect limit.",
    );
    assert.equal(requested.length, 5);
    routes["https://files.slack.com/r0"] = () =>
      new Response(null, { status: 302 });
    await failsWith(
      { fileId: "F1" },
      "Slack file download exceeded the redirect limit.",
    );
  });

  test("download HTTP failures", async () => {
    filesInfo({
      id: "F1",
      mimetype: "text/plain",
      url_private: "https://files.slack.com/files-pri/T1-F1/a.txt",
    });
    const download = (answer: Answer) => {
      routes["https://files.slack.com/files-pri/T1-F1/a.txt"] = answer;
    };
    for (const status of [401, 403, 404]) {
      download(() => new Response("denied", { status }));
      await failsWith(
        { fileId: "F1" },
        `Slack file download is inaccessible (HTTP ${status}).`,
      );
    }
    download(() => new Response("boom", { status: 500 }));
    await failsWith(
      { fileId: "F1" },
      "Slack file download failed with HTTP 500.",
    );
    download(
      () =>
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
    );
    await failsWith(
      { fileId: "F1" },
      "Slack file download rate limited; retry after 30 seconds.",
    );
    download(() => new Response("slow down", { status: 429 }));
    await failsWith(
      { fileId: "F1" },
      "Slack file download rate limited; retry after unknown seconds.",
    );
  });

  test("files.info failures other than the status codes", async () => {
    filesInfoError("invalid_auth");
    await failsWith(
      { fileId: "F1" },
      "Slack API files.info failed: invalid_auth",
    );
  });
});
