/**
 * Client mode's `jira_download_attachment` end to end (Task-1704 PR-A, A11):
 * Pandeck's remote tool through the link, an enrolled relay, the edge's
 * client listener and its real tool host, with only `fetch` and the
 * Atlassian check faked. A file one byte past the 52,428,800-byte default is
 * refused at the default with the text naming maxBytes and 104857600, and
 * stages whole with `maxBytes: 67108864`, its staged SHA-256 the fixture's
 * own. A declared 104,857,601 bytes is refused even when the call asks for
 * 999,999,999. Limits are the route contract's numbers, never the
 * implementation's constants. Every value is fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test, vi } from "vitest";
import type { EdgeTools } from "./gateway/edgeTools.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-jira-chain-home-"));
process.env.HOME = home;

const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { startGateway } = await import("./gateway/gateway.ts");
const { enrollRelay, startRelay } = await import("./relay/relay.ts");
const { DATA_DIR } = await import("./config.ts");
const { updateJiraSettings } = await import("./jiraSettings.ts");
const { settingSource, settingsResolutionActive } =
  await import("./gatewaySettingsResolution.ts");
const { createEdgeTools } = await import("./gatewayTools/index.ts");
const { createToolHost } = await import("./gatewayTools/host.ts");
const { jiraDownloadAttachment } =
  await import("./gatewayTools/jiraDownload.ts");
const { remoteToolsFor } = await import("./tools/gateway/remoteToolGroup.ts");
const { listSessionAttachments } = await import("./sessionAttachments.ts");
const { FIXTURE_SITE, fixtureBytes, rawAttachment, sha256 } =
  await import("./test/jiraAttachmentFixtures.ts");

const DEFAULT_LIMIT = 52_428_800;
const CAP = 104_857_600;
const ABOVE_DEFAULT = DEFAULT_LIMIT + 1;
const CREDENTIAL = { site: FIXTURE_SITE, email: "a@x.test", token: "fake-a11" };

const open: { close(): unknown }[] = [];
const edgeLines: string[] = [];
/** Content requests, by attachment id. */
const contentRequests: string[] = [];
let aboveDefault: Uint8Array<ArrayBuffer> | undefined;

/**
 * Jira: 10050 is one byte past the default; 10051 declares one byte past
 * the cap and has no content to serve.
 */
async function jiraFetch(input: URL | string): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === "/rest/api/3/attachment/10050")
    return Response.json(
      rawAttachment("10050", { filename: "big.bin", size: ABOVE_DEFAULT }),
    );
  if (url.pathname === "/rest/api/3/attachment/10051")
    return Response.json(
      rawAttachment("10051", { filename: "huge.bin", size: CAP + 1 }),
    );
  if (url.pathname === "/rest/api/3/attachment/content/10050") {
    contentRequests.push("10050");
    aboveDefault ??= fixtureBytes(ABOVE_DEFAULT);
    return new Response(aboveDefault, {
      headers: { "content-type": "application/octet-stream" },
    });
  }
  if (url.pathname.startsWith("/rest/api/3/attachment/content/"))
    contentRequests.push(url.pathname);
  return new Response("", { status: 404 });
}

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(jiraFetch));
  const real = createEdgeTools({ log: () => {} });
  const host = createToolHost([jiraDownloadAttachment], {
    log: (line) => edgeLines.push(line),
  });
  const tools: EdgeTools = {
    ...real,
    host,
    integrations: {
      ...real.integrations,
      atlassian: {
        ...real.integrations.atlassian,
        check: () => Promise.resolve({ ok: true }),
      },
    },
  };
  mkdirSync(DATA_DIR, { recursive: true });
  const gateway = await startGateway({
    stateDir: mkdtempSync(join(DATA_DIR, "edge-")),
    log: (line) => edgeLines.push(line),
    clients: {},
    tools,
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
  await gateway.clients!.userOperations.setAtlassian("thasso", CREDENTIAL);
  // On before the link starts: the gateway's settings profile is initialized
  // with it (Task-1652 PR3 AC6), and the box then follows that profile.
  await updateJiraSettings({ enabled: true });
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
      assert.deepEqual(settingSource("jira.enabled"), { source: "gateway" });
    },
    { timeout: 8_000 },
  );
});

afterAll(async () => {
  while (open.length) await open.pop()!.close();
  await updateJiraSettings({ enabled: false });
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

let sessions = 0;

function downloadTool() {
  const tool = remoteToolsFor("jira").find(
    (t) => t.name === "jira_download_attachment",
  );
  assert.ok(tool, "gateway-jira lists the download");
  return tool;
}

const run = (args: Record<string, unknown>, sessionId: string) =>
  downloadTool().execute(args, {
    session: { sessionId },
    toolCallId: "call-1",
  } as never);

const tooLarge = (limit: number) =>
  `The attachment is larger than the ${limit}-byte limit; nothing was saved. Raise maxBytes (at most ${CAP}) to fetch it.`;

test("client mode lists the download as the local tool, its sideEffects from the catalog's entry", async () => {
  const { jiraDownloadAttachmentTool } =
    await import("./tools/jira/jiraTools.ts");
  const tool = downloadTool();
  assert.equal(tool.label, jiraDownloadAttachmentTool.label);
  assert.equal(tool.description, jiraDownloadAttachmentTool.description);
  assert.equal(tool.parameters, jiraDownloadAttachmentTool.parameters);
  assert.equal(tool.searchHint, jiraDownloadAttachmentTool.searchHint);
  assert.equal(
    (tool as { classifiedByCatalog?: true }).classifiedByCatalog,
    true,
  );
});

test("one byte past the default: refused at the default naming maxBytes and 104857600, nothing requested or staged", async () => {
  const sessionId = `t1704-chain-${sessions++}`;
  contentRequests.length = 0;
  await assert.rejects(run({ attachmentId: "10050" }, sessionId), {
    message: tooLarge(DEFAULT_LIMIT),
  });
  assert.match(tooLarge(DEFAULT_LIMIT), /maxBytes \(at most 104857600\)/);
  assert.deepEqual(contentRequests, []);
  assert.deepEqual(listSessionAttachments(sessionId), []);
});

test("one byte past the default with maxBytes 67108864: staged whole, its SHA-256 the fixture's", async () => {
  const sessionId = `t1704-chain-${sessions++}`;
  contentRequests.length = 0;
  const result = await run(
    { attachmentId: "10050", maxBytes: 67_108_864 },
    sessionId,
  );
  assert.deepEqual(contentRequests, ["10050"]);
  const records = listSessionAttachments(sessionId);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record!.source, "jira");
  assert.equal(record!.name, "big.bin");
  assert.equal(record!.size, ABOVE_DEFAULT);
  const staged = readFileSync(record!.path);
  assert.equal(staged.byteLength, ABOVE_DEFAULT);
  assert.equal(sha256(staged), sha256(fixtureBytes(ABOVE_DEFAULT)));
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.deepEqual(JSON.parse(text), {
    status: "saved_attachment",
    attachment: {
      id: "10050",
      filename: "big.bin",
      mimeType: "application/pdf",
      size: ABOVE_DEFAULT,
      created: "2026-12-01T10:00:00.000+0000",
      author: "Ada Lovelace",
    },
    sessionAttachment: {
      id: record!.id,
      name: "big.bin",
      mimeType: record!.mimeType,
      size: ABOVE_DEFAULT,
      path: record!.path,
    },
  });
}, 120_000);

test("a declared 104857601 bytes is refused even with maxBytes 999999999, nothing requested or staged", async () => {
  const sessionId = `t1704-chain-${sessions++}`;
  contentRequests.length = 0;
  await assert.rejects(
    run({ attachmentId: "10051", maxBytes: 999_999_999 }, sessionId),
    { message: tooLarge(CAP) },
  );
  assert.deepEqual(contentRequests, []);
  assert.deepEqual(listSessionAttachments(sessionId), []);
});
