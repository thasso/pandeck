/**
 * Client-mode Gmail archive end to end (Task-1576 AC20): Pandeck's remote
 * `google_gmail_archive` and the approval runner, through the link, an
 * enrolled relay, the edge's client listener and the real tool host, with
 * 200 inbox messages prepared and applied over the real wire and decoders.
 * Faked: `fetch` (a fake Gmail) and the caller's Google credential read,
 * which answers a fixed access view, since the vault's Google refresh needs
 * Google's token endpoint (`gateway/vaultGoogle.test.ts` covers it). Every
 * value is fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalCard } from "@assistant/shared";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import type { EdgeTools } from "./gateway/edgeTools.ts";
import type { ToolCaller } from "./gatewayTools/host.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-archive-chain-home-"));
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
const { remoteToolsFor } = await import("./tools/gateway/remoteToolGroup.ts");
const {
  approvalForId,
  approvalsForSession,
  resolveApproval,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} = await import("./pendingApprovals.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
// The local executor registers on import; the gateway card bypasses it.
await import("./tools/google/googleGmailArchiveTools.ts");

const TOKEN = "fake-archive-chain-token";
const VIEW = {
  kind: "google-oauth",
  subject: "subject-chain",
  email: "ada.chain@example.test",
  scope:
    "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify",
  accessToken: TOKEN,
  expiresAt: Date.UTC(2026, 11, 4, 13, 5, 7),
};
const BATCH_URL =
  "https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify";
const COUNT = 200;
const THREADS = ["thread-x", "thread-y"];

const open: { close(): unknown }[] = [];
const edgeLines: string[] = [];
let googleReads = 0;

// --- the fake Gmail ----------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  body?: string;
}
let seen: Seen[] = [];
let localFetches: string[] = [];

const messageAt = (n: number) => ({
  id: `message-${n}`,
  threadId: THREADS[n % 2]!,
  labelIds: ["INBOX"],
  payload: {
    headers: [
      { name: "From", value: `Sender ${n} <s${n}@example.com>` },
      { name: "Subject", value: `Subject ${n}` },
    ],
  },
});

function gmailFetch(input: URL | string, init?: RequestInit): Response {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  if (url.origin !== "https://gmail.googleapis.com") {
    localFetches.push(url.href);
    throw new Error(`unexpected request ${url.href}`);
  }
  seen.push({
    method,
    url: url.href,
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
  });
  const thread = /\/threads\/([^/]+)$/.exec(url.pathname)?.[1];
  if (method === "GET" && thread && THREADS.includes(thread))
    return Response.json({
      id: thread,
      messages: Array.from({ length: COUNT }, (_, n) => messageAt(n)).filter(
        (message) => message.threadId === thread,
      ),
    });
  if (method === "POST" && url.href === BATCH_URL)
    return new Response(null, { status: 204 });
  return Response.json({ error: { code: 404 } }, { status: 404 });
}

// --- the chain ---------------------------------------------------------------

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(gmailFetch));
  setApprovalBroadcastForTests(() => {});
  setAutoApprovalDrainForTests(async () => {});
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
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  while (open.length) await open.pop()!.close();
  updateGoogleSettings({ enabled: false });
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

let sessions = 0;
let sessionId = "";

beforeEach(() => {
  seen = [];
  localFetches = [];
  googleReads = 0;
  sessionId = `archive-chain-${sessions++}`;
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
});

async function propose(threadIds: string[]): Promise<ApprovalCard> {
  const tool = remoteToolsFor("google").find(
    (entry) => entry.name === "google_gmail_archive",
  );
  assert.ok(tool);
  await tool.execute({ threadIds }, {
    session: { sessionId },
    toolCallId: "call-1",
  } as never);
  const pending = approvalsForSession(sessionId).filter(
    (card) => card.status === "pending",
  );
  assert.equal(pending.length, 1);
  return pending[0]!;
}

test("200 inbox messages are prepared over the wire, approved, and archived in one request", async () => {
  const card = await propose(THREADS);
  assert.equal(card.kind, "gmailArchive");
  assert.equal(card.title, `Archive ${COUNT} emails`);
  assert.equal(card.summary, `${COUNT} emails in 2 threads`);
  const items = (card.body as { items: { messageId: string }[] }).items;
  assert.equal(items.length, COUNT);
  assert.deepEqual(items[0], {
    messageId: "message-0",
    threadId: "thread-x",
    sender: "Sender 0 <s0@example.com>",
    subject: "Subject 0",
    gmailUrl: "https://mail.google.com/mail/u/0/#all/thread-x",
  });
  // Prepare read only.
  assert.deepEqual(
    seen.map((request) => request.method),
    ["GET", "GET"],
  );

  const { card: decided } = await resolveApproval(card.id, "approved");
  assert.equal(decided.status, "executed", decided.error);
  assert.equal(decided.resultSummary, `Archived ${COUNT} emails`);
  const posts = seen.filter((request) => request.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0]!.body!), {
    ids: items.map((entry) => entry.messageId),
    removeLabelIds: ["INBOX"],
  });
  assert.deepEqual(
    (approvalForId(card.id)!.body as { items: unknown[] }).items,
    items,
  );
  assert.equal(googleReads, 2);
  assert.deepEqual(localFetches, []);
  const toolLines = edgeLines.filter((line) =>
    line.startsWith("tool google_gmail_archive"),
  );
  assert.match(toolLines.at(-2)!, / prepare client .+ ok \d+ms$/);
  assert.match(toolLines.at(-1)!, / apply client .+ ok \d+ms$/);
  assert.ok(!edgeLines.join("\n").includes(TOKEN));
});

test("a refusal crosses the wire with nothing written", async () => {
  const card = await propose(["thread-x"]);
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
  assert.deepEqual(
    seen.filter((request) => request.method === "POST"),
    [],
  );
});
