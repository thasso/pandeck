/**
 * Client-mode Google Drive upload end to end (Task-1713 M2): Pandeck's
 * remote `google_drive_upload` and the approval runner, through the link, an
 * enrolled relay, the edge's client listener, its upload store and the real
 * shared apply, over the real wire and decoders. Faked: `fetch` (a fake
 * Drive, `test/driveUploadFetch.ts`, that fails any other request) and the
 * caller's Google credential read, which answers a fixed access view, since
 * the vault's Google refresh needs Google's token endpoint
 * (`gateway/vaultGoogle.test.ts` covers it). Every value is fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalCard } from "@assistant/shared";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import type { EdgeTools } from "./gateway/edgeTools.ts";
import type { ToolCaller } from "./gatewayTools/host.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-drive-upload-chain-home-"));
process.env.HOME = home;

const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { startGateway } = await import("./gateway/gateway.ts");
const { enrollRelay, startRelay } = await import("./relay/relay.ts");
const { DATA_DIR } = await import("./config.ts");
const { updateGoogleSettings } = await import("./googleSettings.ts");
const { settingSource, settingsResolutionActive } =
  await import("./gatewaySettingsResolution.ts");
const { createEdgeTools } = await import("./gatewayTools/index.ts");
const { createFileBudget, createToolHost } =
  await import("./gatewayTools/host.ts");
const { EDGE_TOOLS } = await import("./gatewayTools/tools.ts");
const { createUploadStore } = await import("./gatewayTools/uploads.ts");
const { remoteToolsFor } = await import("./tools/gateway/remoteToolGroup.ts");
const {
  approvalsForSession,
  resolveApproval,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} = await import("./pendingApprovals.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const {
  DOCX,
  DRIVE_FOLDER,
  DRIVE_SESSION_ID,
  DRIVE_TOKEN,
  NEW_FILE_ID,
  NEW_FILE_LINK,
  driveSessionUri,
  driveView,
  driveWrites,
  stubDriveFetch,
} = await import("./test/driveUploadFetch.ts");
// The local executor registers on import; the gateway card routes past it.
await import("./tools/google/googleDriveUploadTools.ts");
type SeenDrive = import("./test/driveUploadFetch.ts").SeenDrive;

const VIEW = driveView();
const HOST = mkdtempSync(join(tmpdir(), "gateway-drive-upload-chain-files-"));
const open: { close(): unknown }[] = [];
const edgeLines: string[] = [];
let fileBudget!: ReturnType<typeof createFileBudget>;
let googleReads = 0;
let seen: SeenDrive[] = [];

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// --- the chain ---------------------------------------------------------------

beforeAll(async () => {
  stubDriveFetch();
  setApprovalBroadcastForTests(() => {});
  setAutoApprovalDrainForTests(async () => {});
  const real = createEdgeTools({ log: () => {} });
  fileBudget = createFileBudget();
  const log = (line: string) => edgeLines.push(line);
  const host = createToolHost(EDGE_TOOLS, { log, fileBudget });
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
    uploads: createUploadStore({ fileBudget }),
    host: {
      ...host,
      prepare: (
        ...[name, args, caller, options]: Parameters<typeof host.prepare>
      ) => host.prepare(name, args, withGoogle(caller), options),
      apply: (
        ...[name, request, caller, options]: Parameters<typeof host.apply>
      ) => host.apply(name, request, withGoogle(caller), options),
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
  // On before the link starts: the box follows the gateway's profile.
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
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  while (open.length) await open.pop()!.close();
  updateGoogleSettings({ enabled: false });
  vi.unstubAllGlobals();
  rmSync(HOST, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

let sessions = 0;
let sessionId = "";

beforeEach(async () => {
  seen = stubDriveFetch();
  googleReads = 0;
  sessionId = `drive-upload-chain-${sessions++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
  // Each test starts with the edge's file permit free.
  await vi.waitFor(() => assert.equal(fileBudget.reserved, 0), {
    timeout: 5_000,
  });
});

function hostFile(name: string, content: Uint8Array): string {
  const path = join(mkdtempSync(join(HOST, "f-")), name);
  writeFileSync(path, content);
  return path;
}

async function propose(item: object): Promise<ApprovalCard> {
  const tool = remoteToolsFor("google").find(
    (entry) => entry.name === "google_drive_upload",
  );
  assert.ok(tool);
  await tool.execute({ items: [item] }, {
    session: { sessionId },
    toolCallId: "call-1",
  } as never);
  const pending = approvalsForSession(sessionId).filter(
    (card) => card.status === "pending",
  );
  assert.equal(pending.length, 1);
  return pending[0]!;
}

const BYTES = new Uint8Array(Array.from({ length: 3000 }, (_, i) => i % 256));

test("a host file is prepared over the wire, approved, streamed and uploaded to Drive; the result links the new file", async () => {
  const path = hostFile("Quarterly Plan.docx", BYTES);
  const card = await propose({
    operation: "create",
    sourcePath: path,
    parentId: DRIVE_FOLDER.id,
  });
  assert.equal(card.kind, "googleDriveUpload");
  assert.equal(card.title, "Upload Quarterly Plan.docx to Google Drive");
  const [item] = (card.body as { items: Record<string, unknown>[] }).items;
  assert.deepEqual(item!.attachment, {
    fileName: "Quarterly Plan.docx",
    mediaType: DOCX,
    size: BYTES.byteLength,
    source: path,
    stagedAttachmentId: (item!.attachment as { stagedAttachmentId: string })
      .stagedAttachmentId,
    sha256: sha(BYTES),
  });
  // Prepare read only.
  assert.deepEqual(driveWrites(seen), []);

  const { card: decided } = await resolveApproval(card.id, "approved");
  assert.equal(decided.status, "executed", decided.error);
  assert.equal(
    decided.resultSummary,
    "Uploaded Quarterly Plan.docx to Google Drive.",
  );
  assert.equal(decided.resultUrl, NEW_FILE_LINK);
  const writes = driveWrites(seen);
  assert.deepEqual(
    writes.map((request) => request.method),
    ["POST", "PUT"],
  );
  assert.equal(writes[0]!.authorization, `Bearer ${DRIVE_TOKEN}`);
  assert.deepEqual(JSON.parse(writes[0]!.body!), {
    name: "Quarterly Plan.docx",
    parents: [DRIVE_FOLDER.id],
  });
  assert.equal(writes[1]!.url, driveSessionUri());
  assert.equal(writes[1]!.authorization, null);
  assert.equal(sha(writes[1]!.bytes!), sha(BYTES));
  const [result] = (decided.body as { items: Record<string, unknown>[] }).items;
  assert.deepEqual(result!.result, {
    fileId: NEW_FILE_ID,
    name: "Quarterly Plan.docx",
    mimeType: DOCX,
    webViewLink: NEW_FILE_LINK,
  });
  assert.equal(googleReads, 2);
  const toolLines = edgeLines.filter((line) =>
    line.startsWith("tool google_drive_upload"),
  );
  assert.match(toolLines.at(-2)!, / prepare client .+ ok \d+ms$/);
  assert.match(toolLines.at(-1)!, / apply client .+ ok \d+ms$/);
  for (const secret of [DRIVE_TOKEN, DRIVE_SESSION_ID]) {
    assert.ok(!edgeLines.join("\n").includes(secret));
    assert.ok(!JSON.stringify(decided).includes(secret));
  }
  await vi.waitFor(() => assert.equal(fileBudget.reserved, 0));
});

test("a refusal crosses the wire with nothing written", async () => {
  const card = await propose({
    operation: "create",
    sourcePath: hostFile("Plan.docx", BYTES),
  });
  const original = VIEW.subject;
  VIEW.subject = "subject-other";
  try {
    const { card: decided } = await resolveApproval(card.id, "approved");
    assert.equal(decided.status, "failed");
    assert.equal(
      decided.error,
      "The gateway's Google account changed since this proposal was prepared; nothing was written. Ask for a new proposal.",
    );
  } finally {
    VIEW.subject = original;
  }
  assert.deepEqual(driveWrites(seen), []);
});
