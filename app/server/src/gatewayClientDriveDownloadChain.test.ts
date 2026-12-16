/**
 * Client-mode Drive download end to end (Task-1576 AC13, AC16): Pandeck's
 * remote `google_drive_download` through the link, an enrolled relay, the
 * edge's client listener and its real tool host, against the local tool on
 * the same fake Drive. The client's result equals the local tool's, key for
 * key, but for the staged artifact's own identity, and the staged bytes are
 * the same. A refusal reaches the agent as the edge words it and stages
 * nothing. Faked: `fetch` (a fake Drive), the caller's Google credential
 * read on the edge (a fixed access view) and the local tool's OAuth config
 * and access token, since both need Google's token endpoint. Every value is
 * fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test, vi } from "vitest";
import type { EdgeTools, ToolAnswer } from "./gateway/edgeTools.ts";
import type { ToolCaller } from "./gatewayTools/host.ts";

const fakes = vi.hoisted(() => ({ local: "fake-drive-chain-local" }));

vi.mock("./googleSettings.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./googleSettings.ts")>()),
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => fakes.local,
}));

const home = mkdtempSync(join(tmpdir(), "gateway-drive-chain-home-"));
process.env.HOME = home;

const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { startGateway } = await import("./gateway/gateway.ts");
const { enrollRelay, startRelay } = await import("./relay/relay.ts");
const { DATA_DIR } = await import("./config.ts");
const { updateGoogleSettings } = await import("./googleSettings.ts");
const { settingSource, settingsResolutionActive } =
  await import("./gatewaySettingsResolution.ts");
const { createEdgeTools } = await import("./gatewayTools/index.ts");
const { createToolHost } = await import("./gatewayTools/host.ts");
const { EDGE_TOOLS } = await import("./gatewayTools/tools.ts");
const { DRIVE_DOWNLOAD_TEXT } =
  await import("./gatewayTools/googleDriveDownload.ts");
const { remoteToolsFor } = await import("./tools/gateway/remoteToolGroup.ts");
const { UNEXPECTED_FILE_ANSWER } =
  await import("./tools/gateway/remoteReadRules.ts");
const { listSessionArtifacts } =
  await import("./mcp/toolGroups/packRuntime.ts");
const { googleDriveDownloadTool } =
  await import("./tools/google/googleDriveTools.ts");

const TOKEN = "fake-drive-chain-edge";
const VIEW = {
  kind: "google-oauth",
  subject: "subject-drive-chain",
  email: "ada.chain@example.test",
  scope:
    "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.readonly",
  accessToken: TOKEN,
  expiresAt: Date.UTC(2026, 11, 4, 13, 5, 7),
};
const DOC_MIME = "application/vnd.google-apps.document";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const open: { close(): unknown }[] = [];
const edgeLines: string[] = [];
let googleReads = 0;
/** Rewrites the edge's answer before it leaves; a refusal row sets it. */
let tamper: ((answer: ToolAnswer) => ToolAnswer) | undefined;

// --- the fake Drive ----------------------------------------------------------

const FILES: Record<string, Record<string, unknown>> = {
  "pdf-1": {
    id: "pdf-1",
    name: "Q4/plan.pdf",
    mimeType: "application/pdf",
    description: "Quarter plan",
    webViewLink: "https://drive.google.com/file/d/pdf-1/view",
    webContentLink: "https://drive.google.com/uc?id=pdf-1&export=download",
    iconLink: "https://drive-thirdparty.googleusercontent.com/16/pdf",
    createdTime: "2026-11-02T08:00:00.000Z",
    modifiedTime: "2026-12-01T09:30:00.000Z",
    size: "300000",
    parents: ["folder-1"],
    owners: [{ displayName: "Ada", emailAddress: "ada@example.test" }],
    lastModifyingUser: { displayName: "Bo", emailAddress: "bo@example.test" },
  },
  "short-1": {
    id: "short-1",
    name: "Plan shortcut",
    mimeType: "application/vnd.google-apps.shortcut",
    shortcutDetails: { targetId: "doc-1", targetMimeType: DOC_MIME },
  },
  "doc-1": {
    id: "doc-1",
    name: "Plan",
    mimeType: DOC_MIME,
    webViewLink: "https://docs.google.com/document/d/doc-1/edit",
    modifiedTime: "2026-12-02T07:15:00.000Z",
    exportLinks: {
      [DOCX]:
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=docx",
      "application/pdf":
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=pdf",
    },
  },
  "doc-long-236": {
    id: "doc-long-236",
    name: "x".repeat(236),
    mimeType: DOC_MIME,
    exportLinks: {
      [DOCX]:
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-long-236&exportFormat=docx",
    },
  },
  "doc-long-240": {
    id: "doc-long-240",
    name: "x".repeat(240),
    mimeType: DOC_MIME,
    exportLinks: {
      [DOCX]:
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-long-240&exportFormat=docx",
    },
  },
  // Truncation to 240 characters ends on the space: the planned name keeps it.
  "doc-space-241": {
    id: "doc-space-241",
    name: `${"x".repeat(239)} y`,
    mimeType: DOC_MIME,
    exportLinks: {
      [DOCX]:
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-space-241&exportFormat=docx",
    },
  },
  "bin-space-241": {
    id: "bin-space-241",
    name: `${"x".repeat(239)} y`,
    mimeType: "application/octet-stream",
    size: "11",
  },
  // A name already carrying the export's extension keeps it, once.
  "doc-named-docx": {
    id: "doc-named-docx",
    name: "Report.DOCX",
    mimeType: DOC_MIME,
    exportLinks: {
      [DOCX]:
        "https://docs.google.com/feeds/download/documents/export/Export?id=doc-named-docx&exportFormat=docx",
    },
  },
  // Truncation keeps a binary's own extension.
  "bin-long-pdf": {
    id: "bin-long-pdf",
    name: `${"x".repeat(300)}.pdf`,
    mimeType: "application/pdf",
    size: "11",
  },
  // Names the shared plan keeps whole, longer than the on-disk name allows:
  // 304 UTF-8 bytes, and an emoji across the old 180-unit cut.
  "bin-cjk": {
    id: "bin-cjk",
    name: `${"\u4e2d".repeat(100)}.pdf`,
    mimeType: "application/pdf",
    size: "11",
  },
  "bin-emoji": {
    id: "bin-emoji",
    name: `${"a".repeat(179)}\u{1F600}.pdf`,
    mimeType: "application/pdf",
    size: "11",
  },
  "folder-1": {
    id: "folder-1",
    name: "Reports",
    mimeType: "application/vnd.google-apps.folder",
  },
};

/** 300,000 bytes, more than one chunk on every hop. */
const PDF_BYTES = Buffer.alloc(300_000).map((_, i) => (i * 13 + 5) % 256);
const DOCX_BYTES = Buffer.from("PK\u0003\u0004 a docx export");
/** Eleven bytes, each `bin-*` file's own. */
const BIN_BYTES = Buffer.from("binary-body");

function driveFetch(input: URL | string): Response {
  const url = new URL(String(input));
  if (url.origin !== "https://www.googleapis.com")
    throw new Error(`unexpected request ${url.href}`);
  const path = url.pathname.replace(/^\/drive\/v3\/files\//, "");
  if (/^doc-[\w-]+\/export$/.test(path)) return new Response(DOCX_BYTES);
  if (url.searchParams.get("alt") === "media" && path === "pdf-1")
    return new Response(PDF_BYTES);
  if (url.searchParams.get("alt") === "media" && path.startsWith("bin-"))
    return new Response(BIN_BYTES);
  const file = FILES[decodeURIComponent(path)];
  if (file && url.searchParams.has("fields")) return Response.json(file);
  return Response.json({ error: { code: 404 } }, { status: 404 });
}

// --- the chain ---------------------------------------------------------------

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(driveFetch));
  const real = createEdgeTools({ log: () => {} });
  const log = (line: string) => edgeLines.push(line);
  const host = createToolHost(EDGE_TOOLS, { log });
  // The listener's caller, its Google read answering the fixed view.
  const withGoogle = (caller: ToolCaller): ToolCaller => ({
    ...caller,
    credential: (integration, signal) => {
      if (integration !== "google")
        return caller.credential(integration, signal);
      googleReads += 1;
      return Promise.resolve({ ok: true, credential: JSON.stringify(VIEW) });
    },
  });
  const edge: EdgeTools = {
    ...real,
    host: {
      ...host,
      callForClient: (
        ...[name, args, caller]: Parameters<typeof host.callForClient>
      ) =>
        host
          .callForClient(name, args, withGoogle(caller))
          .then((answer) => (tamper ? tamper(answer) : answer)),
    },
  };
  mkdirSync(DATA_DIR, { recursive: true });
  const gateway = await startGateway({
    stateDir: mkdtempSync(join(DATA_DIR, "edge-")),
    log,
    clients: {},
    tools: edge,
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("thasso");
  const relayDir = mkdtempSync(join(tmpdir(), "relay-"));
  open.push({
    close: () => rmSync(relayDir, { recursive: true, force: true }),
  });
  await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: gateway.clients!.enrollPort,
    caPem: gateway.clients!.caPem,
    code: gateway.clients!.registry.createCode("thasso", "devbox"),
  });
  const relay = await startRelay({
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  });
  open.push(relay);
  // On before the link starts: the gateway's settings profile is initialized
  // with it (Task-1652 PR3 AC6), and the box then follows that profile.
  updateGoogleSettings({ enabled: true });
  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  await vi.waitFor(
    () => {
      assert.equal(settingsResolutionActive(), true);
      assert.deepEqual(settingSource("google.enabled"), { source: "gateway" });
    },
    { timeout: 8_000 },
  );
});

afterAll(async () => {
  while (open.length) await open.pop()!.close();
  updateGoogleSettings({ enabled: false });
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

let sessions = 0;

function context(sessionId: string) {
  return {
    toolCallId: "call",
    session: {
      sessionId,
      harness: "pi" as const,
      agentType: "assistant" as const,
    },
    signal: new AbortController().signal,
  };
}

function remoteDownload() {
  const tool = remoteToolsFor("google").find(
    (t) => t.name === "google_drive_download",
  );
  assert.ok(tool, "gateway-google lists the download");
  return tool;
}

/** One run's parsed result, its session's artifacts and the staged bytes. */
async function runOn(
  tool: { execute: (args: never, ctx: never) => Promise<unknown> },
  args: Record<string, unknown>,
) {
  const sessionId = `drive-chain-${sessions++}`;
  const result = (await tool.execute(
    args as never,
    context(sessionId) as never,
  )) as { content: { type: string; text?: string }[] };
  const text =
    result.content[0]?.type === "text" ? result.content[0].text! : "";
  const json = JSON.parse(text) as Record<string, unknown>;
  const artifacts = listSessionArtifacts(sessionId);
  return {
    json,
    artifacts,
    bytes: readFileSync(json.localPath as string),
    sessionId,
  };
}

/** The result with the staged artifact's own identity as placeholders. */
function placeheld(json: Record<string, unknown>, sessionId: string) {
  const artifact = json.artifact as { url: string };
  return JSON.parse(
    JSON.stringify({
      ...json,
      artifact: "<artifact>",
      localPath: "<localPath>",
      markdownDownloadLink: (json.markdownDownloadLink as string).replace(
        artifact.url,
        "<url>",
      ),
    }).replaceAll(sessionId, "<session>"),
  ) as Record<string, unknown>;
}

/** The artifact's fields a session's identity does not decide. */
function artifactShape(artifact: Record<string, unknown>) {
  const {
    id: _id,
    url: _url,
    path: _path,
    createdAt: _at,
    sessionId: _session,
    ...rest
  } = artifact;
  return rest;
}

for (const [label, args, name, bytes] of [
  ["a PDF's own bytes", { fileId: "pdf-1" }, "Q4_plan.pdf", PDF_BYTES],
  [
    "a shortcut to a Doc, exported to docx",
    { fileId: "https://drive.google.com/file/d/short-1/view" },
    "Plan shortcut.docx",
    DOCX_BYTES,
  ],
  [
    "a 236-character Doc name exported to docx",
    { fileId: "doc-long-236" },
    `${"x".repeat(236)}.docx`,
    DOCX_BYTES,
  ],
  [
    "a 240-character Doc name exported to docx",
    { fileId: "doc-long-240" },
    `${"x".repeat(240)}.docx`,
    DOCX_BYTES,
  ],
  [
    "a Doc name truncated to a final space, exported to docx",
    { fileId: "doc-space-241" },
    `${"x".repeat(239)} .docx`,
    DOCX_BYTES,
  ],
  [
    "a binary name truncated to a final space",
    { fileId: "bin-space-241" },
    `${"x".repeat(239)} `,
    BIN_BYTES,
  ],
  [
    "a Doc name already ending in the export's extension",
    { fileId: "doc-named-docx" },
    "Report.DOCX",
    DOCX_BYTES,
  ],
  [
    "an overlong binary name truncated around its extension",
    { fileId: "bin-long-pdf" },
    `${"x".repeat(236)}.pdf`,
    BIN_BYTES,
  ],
  [
    "a 100-character CJK name",
    { fileId: "bin-cjk" },
    `${"\u4e2d".repeat(100)}.pdf`,
    BIN_BYTES,
  ],
  [
    "179 ASCII characters and an emoji",
    { fileId: "bin-emoji" },
    `${"a".repeat(179)}\u{1F600}.pdf`,
    BIN_BYTES,
  ],
] as const)
  test(`the client's result is the local tool's: ${label}`, async () => {
    googleReads = 0;
    const local = await runOn(googleDriveDownloadTool, args);
    const client = await runOn(remoteDownload(), args);
    assert.equal(googleReads, 1);
    assert.deepEqual(Object.keys(client.json), Object.keys(local.json));
    assert.deepEqual(
      placeheld(client.json, client.sessionId),
      placeheld(local.json, local.sessionId),
    );
    assert.deepEqual(
      artifactShape(client.json.artifact as Record<string, unknown>),
      artifactShape(local.json.artifact as Record<string, unknown>),
    );
    assert.equal((client.json.artifact as { name: string }).name, name);
    assert.deepEqual(client.bytes, Buffer.from(bytes));
    assert.deepEqual(local.bytes, Buffer.from(bytes));
    assert.equal(client.artifacts.length, 1);
    assert.equal(local.artifacts.length, 1);
    assert.ok(
      edgeLines.some((line) =>
        line.startsWith("google view google_drive_download client "),
      ),
    );
    assert.ok(!edgeLines.join("\n").includes(TOKEN));
  });

for (const [label, args, message] of [
  ["a folder", { fileId: "folder-1" }, DRIVE_DOWNLOAD_TEXT.folder],
  [
    "a file over the call's limit",
    { fileId: "pdf-1", maxDownloadBytes: 1000 },
    DRIVE_DOWNLOAD_TEXT.tooLarge(1000, 100 * 1024 * 1024),
  ],
  [
    "an export Drive does not offer",
    { fileId: "doc-1", exportMimeType: "text/csv" },
    DRIVE_DOWNLOAD_TEXT.exportNotOffered,
  ],
] as const)
  test(`the edge's refusal reaches the agent as worded and stages nothing: ${label}`, async () => {
    const sessionId = `drive-chain-${sessions++}`;
    await assert.rejects(
      remoteDownload().execute(args as never, context(sessionId) as never),
      { message },
    );
    assert.deepEqual(listSessionArtifacts(sessionId), []);
  });

/** The edge's file answer with `change` applied to its file. */
const fileChanged =
  (change: { name?: string; mimeType?: string }) =>
  (answer: ToolAnswer): ToolAnswer =>
    answer.ok && answer.file
      ? { ...answer, file: { ...answer.file, ...change } }
      : answer;

for (const [label, fileId, change] of [
  ["a traversal name", "doc-1", { name: "../Plan.docx" }],
  ["a control character in the name", "doc-1", { name: "Pl\nan.docx" }],
  ["a safe name not the plan's", "doc-1", { name: "Other.docx" }],
  ["the export's extension doubled", "doc-1", { name: "Plan.docx.docx" }],
  [
    "a truncated export name with its final space trimmed",
    "doc-space-241",
    { name: `${"x".repeat(239)}.docx` },
  ],
  [
    "a truncated binary name with its final space trimmed",
    "bin-space-241",
    { name: "x".repeat(239) },
  ],
  [
    "the source name not truncated",
    "bin-space-241",
    { name: `${"x".repeat(239)} y` },
  ],
  ["a binary traversal name", "pdf-1", { name: "Q4/plan.pdf" }],
  ["an export type not the answer's", "doc-1", { mimeType: "application/pdf" }],
] as const)
  test(`a file answer whose name or type is not the shared plan's stages nothing: ${label}`, async () => {
    const sessionId = `drive-chain-${sessions++}`;
    tamper = fileChanged(change);
    try {
      await assert.rejects(
        remoteDownload().execute(
          { fileId } as never,
          context(sessionId) as never,
        ),
        { message: UNEXPECTED_FILE_ANSWER },
      );
    } finally {
      tamper = undefined;
    }
    assert.deepEqual(listSessionArtifacts(sessionId), []);
  });
