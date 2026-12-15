/**
 * `slack_file_read` local and through the gateway (Task-1614 V6): the same
 * Slack answers run by the local tool and by the edge's real host, the edge's
 * answer settled by Pandeck's Slack adapter. The agent's text is the local
 * one but for the identity's source and the staged attachment's id, and the
 * staged bytes are the same. A credential echo is refused and stages
 * nothing. Every value is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test, vi } from "vitest";
import type { RemoteFileAnswer } from "../../remoteTools.ts";

const TOKEN = "xoxp-t1614-parity-0001";
const OAUTH_TOKEN = 'fake"oauth\\parity-sentinel-do-not-echo';
const OAUTH_ESCAPED = JSON.stringify(OAUTH_TOKEN).slice(1, -1);
const TEAM = { teamId: "TEDGE01", workspaceHost: "acme.slack.com" };

vi.mock("../../slackSettings.ts", () => ({
  getSlackPublicApiConfig: () => ({
    enabled: true,
    token: TOKEN,
    tokenMode: "user",
    workspaceHost: "acme.slack.com",
    teamId: "TEDGE01",
    timezone: "Europe/Berlin",
    defaultMaxResults: 20,
    source: "personal-user-oauth",
    grantedUserScopes: [],
  }),
}));

const { clearSlackMetadataCaches, slackFileReadTool } =
  await import("./slackTools.ts");
const { createToolHost } = await import("../../gatewayTools/host.ts");
const { EDGE_TOOLS } = await import("../../gatewayTools/tools.ts");
const { FILE_ADAPTERS, settleFileAnswer } =
  await import("../gateway/remoteFiles.ts");
const { listSessionAttachments, readSessionAttachmentBytes } =
  await import("../../sessionAttachments.ts");

const FILES_INFO = "https://slack.com/api/files.info";
type Route = () => Response;
let routes: Record<string, Route> = {};
let sessions = 0;

beforeEach(() => {
  vi.restoreAllMocks();
  clearSlackMetadataCaches();
  routes = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const route = routes[String(input)];
    if (!route) throw new Error("unexpected request");
    return route();
  });
});

/** The vault's view: a pasted user token, or an OAuth grant's token. */
const view = (accessToken: string) =>
  JSON.stringify(
    accessToken.startsWith("xoxp-")
      ? {
          kind: "slack-user-token",
          v: 1,
          ...TEAM,
          userId: "UEDGE01",
          scope: "files:read",
          accessToken,
          addedAt: 1_700_000_000_000,
        }
      : {
          kind: "slack-oauth",
          ...TEAM,
          userId: "UEDGE01",
          scope: "files:read",
          accessToken,
          expiresAt: 4_102_444_800_000,
        },
  );

/** The local tool's result and what it staged. */
async function local(args: Record<string, unknown>) {
  const sessionId = `t1614-parity-local-${sessions++}`;
  const result = await slackFileReadTool.execute(args as never, {
    toolCallId: "call",
    session: { sessionId, harness: "pi", agentType: "assistant" },
    signal: new AbortController().signal,
  });
  return { result, sessionId };
}

/** The edge's answer through the host, decoded as the link decodes it. */
async function edgeAnswer(
  args: Record<string, unknown>,
  token = TOKEN,
): Promise<RemoteFileAnswer> {
  const host = createToolHost(EDGE_TOOLS, { log: () => {} });
  const answer = await host.call("slack_file_read", args, {
    clientId: "client-1",
    exposed: () => true,
    credential: () =>
      Promise.resolve({ ok: true as const, credential: view(token) }),
    onSettled: (fn: () => void) => fn(),
  });
  if (!answer.ok)
    return { kind: "failure", code: answer.code, message: answer.message };
  if (!answer.file) return { kind: "plain", text: answer.text };
  const { bytes, ...file } = answer.file;
  return { kind: "file", text: answer.text, file, bytes };
}

/** The edge's answer settled by Pandeck's adapter, and what it staged. */
async function viaGateway(args: Record<string, unknown>, token = TOKEN) {
  const sessionId = `t1614-parity-gateway-${sessions++}`;
  const answer = await edgeAnswer(args, token);
  const result = await settleFileAnswer(
    "slack_file_read",
    FILE_ADAPTERS.slack_file_read.adapter,
    answer,
    sessionId,
  ).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error: error as Error }),
  );
  return { result, sessionId };
}

/** `text` with the edge's source and `id` as the local one's. */
const asLocal = (text: string, id?: string, localId?: string) => {
  const swapped = text.replace(
    '"source": "gateway-user-oauth"',
    '"source": "personal-user-oauth"',
  );
  return id && localId
    ? swapped.replace(`"id": "${id}"`, `"id": "${localId}"`)
    : swapped;
};

const textOf = (result: { content: { type: string; text?: string }[] }) => {
  const [first] = result.content;
  assert.equal(first?.type, "text");
  return first.text ?? "";
};

const FIXTURES: Array<[string, () => void, Record<string, unknown>]> = [
  [
    "a text file",
    () => {
      routes[FILES_INFO] = () =>
        Response.json({
          ok: true,
          file: {
            id: "F1",
            name: "notes.txt",
            title: "Notes",
            mimetype: "text/plain",
            filetype: "text",
            size: 11,
            permalink: "https://acme.slack.com/files/U1/F1/notes.txt",
            mode: "hosted",
            is_external: false,
            url_private_download:
              "https://files.slack.com/files-pri/T1-F1/notes.txt",
          },
        });
      routes["https://files.slack.com/files-pri/T1-F1/notes.txt"] = () =>
        new Response("hello world", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
    },
    {
      fileId: "F1",
      conversation: "C1",
      messageTs: "1717426730.000001",
      threadTs: "1717426700.000100",
    },
  ],
  [
    "a PDF",
    () => {
      routes[FILES_INFO] = () =>
        Response.json({
          ok: true,
          file: {
            id: "F6",
            name: "doc.pdf",
            title: "Doc",
            mimetype: "application/pdf",
            filetype: "pdf",
            size: 5,
            url_private_download:
              "https://files.slack.com/files-pri/T1-F6/doc.pdf",
          },
        });
      routes["https://files.slack.com/files-pri/T1-F6/doc.pdf"] = () =>
        new Response("%PDF-", {
          headers: { "content-type": "application/pdf" },
        });
    },
    { fileId: "F6", conversation: "C1" },
  ],
  [
    "an external file",
    () => {
      routes[FILES_INFO] = () =>
        Response.json({
          ok: true,
          file: {
            id: "F8",
            title: "Design doc",
            mimetype: "application/vnd.google-apps.document",
            permalink: "https://acme.slack.com/files/U1/F8/design_doc",
            mode: "external",
            is_external: true,
            external_type: "gdrive",
          },
        });
    },
    { fileId: "F8" },
  ],
  [
    "a missing file",
    () => {
      routes[FILES_INFO] = () =>
        Response.json({ ok: false, error: "file_not_found" });
    },
    { fileId: "F10", messageTs: "1717426730.000001" },
  ],
];

for (const [label, arrange, args] of FIXTURES) {
  test(`through the gateway the agent reads the local result: ${label}`, async () => {
    arrange();
    const mine = await local(args);
    arrange();
    const theirs = await viaGateway(args);
    assert.ok(theirs.result.ok, label);
    const [localStaged] = listSessionAttachments(mine.sessionId);
    const staged = listSessionAttachments(theirs.sessionId);
    assert.equal(
      staged.length,
      listSessionAttachments(mine.sessionId).length,
      label,
    );
    assert.equal(
      asLocal(textOf(theirs.result.value), staged[0]?.id, localStaged?.id),
      textOf(mine.result),
      label,
    );
    if (localStaged) {
      const [record] = staged;
      assert.ok(record);
      assert.equal(record.source, localStaged.source);
      assert.equal(record.name, localStaged.name);
      assert.equal(record.mimeType, localStaged.mimeType);
      const bytesOf = (sessionId: string, id: string) =>
        readSessionAttachmentBytes(sessionId, id)?.bytes;
      const ours = bytesOf(theirs.sessionId, record.id);
      assert.ok(ours);
      assert.deepEqual(ours, bytesOf(mine.sessionId, localStaged.id));
      assert.equal(
        createHash("sha256").update(ours).digest("hex"),
        createHash("sha256").update("%PDF-").digest("hex"),
      );
    }
  });
}

test("a credential echo reaches the agent as the edge's refusal, nothing staged", async () => {
  const withheld =
    "The gateway withheld this Slack file: its content contains the gateway's own Slack credential.";
  // (f 2) The pasted token in a binary body.
  routes[FILES_INFO] = () =>
    Response.json({
      ok: true,
      file: {
        id: "F2",
        name: "doc.pdf",
        mimetype: "application/pdf",
        url_private: "https://files.slack.com/files-pri/T1-F2/doc.pdf",
      },
    });
  routes["https://files.slack.com/files-pri/T1-F2/doc.pdf"] = () =>
    new Response(`%PDF-${TOKEN}`);
  const binary = await viaGateway({ fileId: "F2" });
  assert.ok(!binary.result.ok);
  assert.equal(binary.result.error.message, withheld);
  assert.deepEqual(listSessionAttachments(binary.sessionId), []);
  // (f 6b) E(T) of an OAuth token in an external file's title.
  routes[FILES_INFO] = () =>
    Response.json({
      ok: true,
      file: { id: "F3", title: OAUTH_ESCAPED, is_external: true },
    });
  const escaped = await viaGateway({ fileId: "F3" }, OAUTH_TOKEN);
  assert.ok(!escaped.result.ok);
  assert.equal(escaped.result.error.message, withheld);
  assert.deepEqual(listSessionAttachments(escaped.sessionId), []);
});
