/**
 * The edge's MCP endpoint end to end (Task-1397): the MCP SDK's own client
 * (1.30.1) through a real enrolled relay to the edge's `/mcp` gate, the tool
 * host and an in-process vault, against a stubbed Atlassian `fetch`. Two
 * users, three clients; credentials set over gateway client 1.0 through each
 * relay's socket. Every value is fake.
 *
 * And one Atlassian OAuth record end to end (Task-1411): connected through a
 * real vault process's link against the loopback Atlassian fake, then read
 * by an edge on that vault's link for an MCP call that reaches the stubbed
 * Jira with Bearer on the fixed API base; a refused refresh becomes the
 * fixed reconnect text and the status problem `rejected`.
 *
 * And GitHub records (Task-1449): connected in a vault process against the
 * loopback GitHub fake, read per call by the edge for each user's
 * `github_get_issue` on `/mcp`, with Bearer to `api.github.com` only.
 *
 * And a Google record (Task-1574): connected in a vault process against the
 * loopback Google OAuth fake, read by the edge for `google_drive_search_files`
 * on `/mcp`, with Bearer to Google's Drive API only and the `google view`
 * line logged.
 *
 * And Drive's upload on `/mcp` (Task-1713 M3): begin, the PUT through the
 * relay and `google_drive_upload` against a stubbed Drive, with a decoded
 * Google view at the edge's credential seam.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, relative } from "node:path";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterAll, afterEach, beforeEach, test, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { createFileBudget } from "./host.ts";
import {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
  encodeClientMessage,
} from "../gateway/clientMethods.ts";
import type { ModelDeadlines } from "../gateway/clientListener.ts";
import type { CredentialOutcome, EdgeTools } from "../gateway/edgeTools.ts";
import {
  startGateway,
  type GatewayOptions,
  type RunningGateway,
} from "../gateway/gateway.ts";
import { encodeGithubPatRecord } from "../gateway/githubPat.ts";
import { enrollRelay, startRelay, type RunningRelay } from "../relay/relay.ts";
import {
  WorkerConnection,
  WorkerRequestError,
} from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import { dialUnixSocket } from "../workerProtocol/unixSocketTransport.ts";
import {
  createRemoteVault,
  type RemoteVaultOptions,
} from "../gateway/remoteVault.ts";
import { startVaultServer } from "../gateway/vaultServer.ts";
import { selfSignedIdentity } from "../gateway/x509.ts";
import {
  FAKE_CLIENT,
  FAKE_CLOUD_ID,
  FAKE_CODE,
  FAKE_REDIRECT,
  FAKE_SITE,
  jsonResponder,
  startAtlassianFake,
} from "../test/atlassianFake.ts";
import {
  AUTH_TEST_OK,
  FAKE_SLACK_CLIENT,
  FAKE_SLACK_CODE,
  FAKE_SLACK_REDIRECT,
  FAKE_SLACK_SCOPE,
  FAKE_TEAM_ID,
  FAKE_TEAM_NAME,
  FAKE_USER_ID,
  slackJson,
  startSlackFake,
} from "../test/slackFake.ts";
import {
  FAKE_GITHUB_CODE,
  FAKE_GITHUB_OTHER,
  FAKE_GITHUB_REDIRECT,
  FAKE_GITHUB_USER,
  fakeGithubApp,
  startGithubFake,
} from "../test/githubFake.ts";
import { GITHUB_SEARCH_TYPE_REFUSAL } from "../githubRead.ts";
import {
  FAKE_GOOGLE_CLIENT,
  FAKE_GOOGLE_CODE,
  FAKE_GOOGLE_EMAIL,
  FAKE_GOOGLE_REDIRECT,
  FAKE_GOOGLE_SUB,
  startGoogleOAuthFake,
} from "../test/googleOAuthFake.ts";
import {
  assertClosingExpectationRefusal,
  assertTransferExpectationGuard,
} from "../test/expectationRefusal.ts";
import { makeShortSocketDir } from "../test/shortSocketDir.ts";
import { stubJiraFetch } from "../test/jiraEdgeFetch.ts";
import { fakeJiraAnswer } from "../test/jiraMutateFetch.ts";
import { clearSlackMetadataCaches } from "../slackRead.ts";
import { createEdgeTools } from "./index.ts";
import {
  DRIVE_FOLDER,
  DRIVE_SESSION_ID,
  DRIVE_TARGET,
  DRIVE_TOKEN,
  NEW_FILE_ID,
  NEW_FILE_LINK,
  driveView,
  driveWrites,
  stubDriveFetch,
} from "../test/driveUploadFetch.ts";
import { DRIVE_UPLOAD_NOTE } from "./googleDriveUpload.ts";
import { DOWNLOAD_RELAY_TOO_OLD, TRANSFER_TEXT } from "./mcpTransfers.ts";
import { TRANSFER_UNKNOWN } from "./uploads.ts";

const realFetch = globalThis.fetch;
const relayRoot = makeShortSocketDir();
const open: { close(): unknown }[] = [];

const A_TOKEN = "FAKE-ATL-TOKEN-A-SENTINEL";
const A_TOKEN_2 = "FAKE-ATL-TOKEN-A2-SENTINEL";
const B_TOKEN = "FAKE-ATL-TOKEN-B-SENTINEL";
const A_SITE = "alpha.atlassian.net";
const B_SITE = "beta.atlassian.net";
const basic = (email: string, token: string) =>
  `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

interface Outbound {
  url: URL;
  auth: string | null;
}
let outbound: Outbound[] = [];
/** What a stubbed issue read does; answers the issue unless replaced. */
let onIssue: (url: URL, signal: AbortSignal | undefined) => Promise<Response>;

function issueAnswer(url: URL): Promise<Response> {
  const key = decodeURIComponent(url.pathname.split("/").pop()!);
  return Promise.resolve(
    new Response(
      JSON.stringify({
        id: "1",
        key,
        fields: { summary: `issue on ${url.host}` },
      }),
    ),
  );
}

beforeEach(() => {
  outbound = [];
  onIssue = issueAnswer;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      outbound.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      if (url.pathname === "/rest/api/3/myself")
        return new Response(
          JSON.stringify({ displayName: "Fake User", accountId: "acc" }),
        );
      return onIssue(url, init?.signal ?? undefined);
    }),
  );
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => rmSync(relayRoot, { recursive: true, force: true }));

/** Seams on the vault reads the tools see: lock, hold, and the signals. */
interface Seams {
  locked: boolean;
  hold: boolean;
  releases: (() => void)[];
  signals: AbortSignal[];
  githubPorts: Array<{ pat: boolean; coverage: boolean }>;
  transferHeld(): { uploads: number; scopes: number };
  fileBudget: { readonly reserved: number };
  /**
   * Drop the relay's origin from `/mcp` callers, as the listener does for a
   * relay too old to send its port header (`clientListener.ts`).
   */
  oldRelay: boolean;
}

interface Edge {
  gateway: RunningGateway;
  stateDir: string;
  lines: string[];
  seams: Seams;
  relay(userId: string): Promise<{
    clientId: string;
    relay: RunningRelay;
    url: string;
    /** The relay's state directory, its client identity files in it. */
    dir: string;
  }>;
}

async function edgeWith({
  deadlineMs,
  vault,
  githubPersonalTokens = false,
  githubApiEndpoint,
  githubPatFixture,
  approvalOrigin,
  modelDeadlines,
  googleView,
}: {
  approvalOrigin?: string;
  /** A decoded Google access view every `google` read answers (Task-1713). */
  googleView?: object;
  deadlineMs?: number;
  modelDeadlines?: ModelDeadlines;
  vault?: RemoteVaultOptions;
  githubPersonalTokens?: boolean;
  githubApiEndpoint?: GatewayOptions["githubApiEndpoint"];
  githubPatFixture?: CredentialOutcome;
}): Promise<Edge> {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const fileBudget = createFileBudget();
  const inner = createEdgeTools({
    log,
    fileBudget,
    ...(deadlineMs ? { deadlineMs } : {}),
  });
  const seams: Seams = {
    locked: false,
    hold: false,
    releases: [],
    signals: [],
    githubPorts: [],
    transferHeld: () => inner.uploads.transfers.held,
    fileBudget,
    oldRelay: false,
  };
  const tools: EdgeTools = {
    ...inner,
    handleMcp: (req, res, caller) => {
      seams.githubPorts.push({
        pat: !!caller.githubPat,
        coverage: !!caller.githubCoverage,
      });
      return inner.handleMcp(req, res, {
        ...caller,
        // Supply a decoded vault record at the PAT read seam without sealing
        // a real record for this routing test. Never add a port the listener omitted.
        ...(githubPatFixture && caller.githubPat
          ? { githubPat: async () => githubPatFixture }
          : {}),
        ...(seams.oldRelay && caller.transferCaller
          ? {
              transferCaller: {
                userId: caller.transferCaller.userId,
                binding: caller.transferCaller.binding,
              },
            }
          : {}),
        // The listener's per-user `/mcp` predicate, passed through.
        exposed: (name) => caller.exposed(name),
        credential: async (integration, signal) => {
          seams.signals.push(signal);
          if (seams.locked) return { ok: false, locked: true };
          if (googleView && integration === "google")
            return { ok: true, credential: JSON.stringify(googleView) };
          const real = await caller.credential(integration, signal);
          if (!seams.hold) return real;
          return new Promise<CredentialOutcome>((resolve) =>
            seams.releases.push(() => resolve(real)),
          );
        },
      });
    },
  };
  mkdirSync(DATA_DIR, { recursive: true });
  const stateDir = mkdtempSync(join(DATA_DIR, "mcp-edge-"));
  const gateway = await startGateway({
    stateDir,
    log,
    clients: {
      githubPersonalTokens,
      ...(approvalOrigin ? { approvalOrigin } : {}),
    },
    tools,
    ...(vault ? { vault } : {}),
    ...(githubApiEndpoint ? { githubApiEndpoint } : {}),
    ...(modelDeadlines ? { modelDeadlines } : {}),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("A");
  gateway.clients!.registry.addUser("B");
  return {
    gateway,
    stateDir,
    lines,
    seams,
    async relay(userId) {
      const dir = mkdtempSync(join(relayRoot, "r-"));
      const clientId = await enrollRelay({
        stateDir: dir,
        host: "127.0.0.1",
        enrollPort: gateway.clients!.enrollPort,
        caPem: gateway.clients!.caPem,
        code: gateway.clients!.registry.createCode(userId, `relay-${userId}`),
      });
      const relay = await startRelay({
        stateDir: dir,
        port: 0,
        socketPath: join(dir, "s.sock"),
        log,
      });
      open.push(relay);
      return { clientId, relay, url: `${relay.url}/mcp`, dir };
    },
  };
}

/** Gateway client 1.0 over the relay's socket, as Pandeck's link speaks it. */
async function clientLink(relay: RunningRelay) {
  const connection = new WorkerConnection(
    await dialUnixSocket(relay.socketPath),
    {
      handshake: { role: "worker", workerId: "test-server" },
      protocol: GATEWAY_CLIENT_PROTOCOL,
      handlers: Object.fromEntries(
        [CLIENT_METHODS.accountsChanged, CLIENT_METHODS.loginEvent].map((m) => [
          m,
          () => Promise.resolve(encodeClientMessage({})),
        ]),
      ),
    },
  );
  open.push({ close: () => connection.end("test done") });
  const call = async (method: string, json: object) =>
    ((await connection.request(method, encodeClientMessage(json))) as Payload)
      .json as Record<string, unknown>;
  return {
    set: (json: object) =>
      call(CLIENT_METHODS.integrationSet, {
        integration: "atlassian",
        ...json,
      }),
    clear: (json: object = {}) =>
      call(CLIENT_METHODS.integrationClear, {
        integration: "atlassian",
        ...json,
      }),
    status: (json: object = {}) =>
      call(CLIENT_METHODS.integrationStatus, {
        integration: "atlassian",
        ...json,
      }),
    tool: (json: object) => call(CLIENT_METHODS.toolsCall, json),
  };
}

async function mcpClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "edge-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: realFetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  // The SDK's own class misses `exactOptionalPropertyTypes` on its handlers.
  await client.connect(transport as Transport);
  open.push({ close: () => client.close().catch(() => {}) });
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((part) => part.text).join("");
}

/** A raw request to the relay's `/mcp`. */
function raw(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: options.method ?? "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "raw", version: "1" },
  },
});

/** Two users' clients with their credentials set. */
async function twoUsers(deadlineMs?: number, modelDeadlines?: ModelDeadlines) {
  const e = await edgeWith({
    ...(deadlineMs ? { deadlineMs } : {}),
    ...(modelDeadlines ? { modelDeadlines } : {}),
  });
  const a1 = await e.relay("A");
  const a2 = await e.relay("A");
  const b1 = await e.relay("B");
  const registry = e.gateway.clients!.registry;
  const tokens = {
    a1: registry.setMcpToken(a1.clientId),
    a2: registry.setMcpToken(a2.clientId),
    b1: registry.setMcpToken(b1.clientId),
  };
  const linkA = await clientLink(a1.relay);
  const linkB = await clientLink(b1.relay);
  assert.deepEqual(
    await linkA.set({ site: A_SITE, email: "a@x.test", token: A_TOKEN }),
    {
      connected: true,
      kind: "token",
      connectWith: "token",
      site: A_SITE,
      email: "a@x.test",
      displayName: "Fake User",
      accountId: "acc",
    },
  );
  await linkB.set({ site: B_SITE, email: "b@x.test", token: B_TOKEN });
  outbound = [];
  return { e, a1, a2, b1, tokens, linkA, linkB };
}

test("the relay lists Jira's, Confluence's, Slack's, GitHub's and Google's read tools as read-only, with their schemas whole, and runs jira_lookup", async () => {
  const { a1, tokens } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  const { tools } = await client.listTools();
  // The downloads are listed with their `/mcp` form (Task-1441 P7b,
  // Task-1566 github_download_file, Task-1576 google_drive_download,
  // Task-1704 jira_download_attachment); Google's five reads (Task-1574) and
  // the Gmail archive (Task-1576); GitHub's notifications and /mcp-only ref
  // checks (Task-1551 B1); the upload issuer, read-only, while an upload
  // consumer is listed (Task-1470 AC8, D5).
  assert.equal(tools.length, 36);
  // Every tool but the write tools (Task-1463, Task-1576) is read-only.
  const writes = new Set([
    "jira_mutate_issue",
    "confluence_mutate_page",
    "google_gmail_archive",
  ]);
  for (const tool of tools)
    assert.equal(
      tool.annotations?.readOnlyHint,
      !writes.has(tool.name),
      tool.name,
    );
  const lookup = tools.find((tool) => tool.name === "jira_lookup")!;
  assert.deepEqual(
    (lookup.inputSchema.properties as Record<string, { enum?: string[] }>).kind!
      .enum,
    ["fields", "projects", "users", "issueLinkTypes", "sprints", "attachments"],
  );
  onIssue = (url) =>
    Promise.resolve(
      new Response(
        JSON.stringify(
          url.pathname === "/rest/api/3/issueLinkType"
            ? {
                issueLinkTypes: [
                  {
                    id: "1",
                    name: "Blocks",
                    inward: "is blocked by",
                    outward: "blocks",
                  },
                ],
              }
            : {},
        ),
      ),
    );
  const answer = await client.callTool({
    name: "jira_lookup",
    arguments: { kind: "issueLinkTypes" },
  });
  assert.equal(answer.isError, undefined);
  assert.deepEqual(JSON.parse(textOf(answer)), {
    kind: "issueLinkTypes",
    jiraHost: A_SITE,
    returned: 1,
    totalMatched: 1,
    exhausted: true,
    linkTypes: [
      { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
    ],
  });
  assert.equal(outbound.at(-1)!.url.host, A_SITE);
  assert.equal(outbound.at(-1)!.auth, basic("a@x.test", A_TOKEN));
});

test("an SDK client lists and calls jira_get_issue through the relay, with its own user's credential", async () => {
  const { a1, a2, b1, tokens } = await twoUsers();
  const clientA = await mcpClient(a1.url, tokens.a1);
  const listed = await clientA.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    [
      "jira_get_issue",
      "jira_search_issues",
      "jira_lookup",
      "jira_download_attachment",
      "confluence_search",
      "confluence_get_page",
      "confluence_lookup",
      "confluence_download_attachment",
      "slack_search",
      "slack_conversation_read",
      "slack_thread_read",
      "slack_unread",
      "github_list_repositories",
      "github_search_repositories",
      "github_search_code",
      "github_get_content",
      "github_search_issues",
      "github_get_issue",
      "github_get_pull_request",
      "github_org_activity",
      "github_list_actions_runs",
      "github_get_actions_run",
      "github_get_actions_job_log",
      "github_list_notifications",
      "github_get_ref_checks",
      "github_download_file",
      "google_calendar_list_events",
      "google_drive_search_files",
      "google_drive_get_file",
      "google_gmail_read",
      "google_meet_list_records",
      "google_drive_download",
      "jira_mutate_issue",
      "confluence_mutate_page",
      "google_gmail_archive",
      "gateway_upload_begin",
    ],
  );
  assert.deepEqual(listed.tools[0]!.inputSchema.required, ["issue"]);
  const a = await clientA.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-73" },
  });
  assert.equal(a.isError, undefined);
  assert.equal(
    (JSON.parse(textOf(a)) as { jiraHost: string }).jiraHost,
    A_SITE,
  );
  assert.equal(outbound.at(-1)!.url.host, A_SITE);
  assert.equal(outbound.at(-1)!.auth, basic("a@x.test", A_TOKEN));

  const clientB = await mcpClient(b1.url, tokens.b1);
  await clientB.callTool({
    name: "jira_get_issue",
    arguments: { issue: "X-1" },
  });
  assert.equal(outbound.at(-1)!.url.host, B_SITE);
  assert.equal(outbound.at(-1)!.auth, basic("b@x.test", B_TOKEN));

  // A's second client, with its own token, reads A's credential: by user.
  const clientA2 = await mcpClient(a2.url, tokens.a2);
  await clientA2.callTool({
    name: "jira_get_issue",
    arguments: { issue: "Y-2" },
  });
  assert.equal(outbound.at(-1)!.auth, basic("a@x.test", A_TOKEN));

  // But A2's token is not A1's: by client.
  const refused = await raw(a1.url, {
    headers: { authorization: `Bearer ${tokens.a2}` },
    body: INIT,
  });
  assert.equal(refused.status, 401);
  assert.deepEqual(JSON.parse(refused.text), { error: "mcp token required" });
});

test("Task-1551: a tool A turned off for /mcp is gone from A's tools/list and refused unread; B, and A's Pandeck channel, still run it", async () => {
  const { e, a1, b1, tokens, linkA } = await twoUsers();
  assert.deepEqual(
    e.gateway.clients!.toolExposure.set("A", "jira_get_issue", "mcp", false),
    { ok: true },
  );
  const clientA = await mcpClient(a1.url, tokens.a1);
  const namesA = (await clientA.listTools()).tools.map((tool) => tool.name);
  assert.equal(namesA.includes("jira_get_issue"), false);
  assert.ok(namesA.includes("jira_search_issues"));
  const before = e.seams.signals.length;
  const refused = await clientA.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-73" },
  });
  assert.equal(refused.isError, true);
  assert.equal(
    textOf(refused),
    "This tool is turned off for /mcp on the gateway page.",
  );
  // No credential was asked for and nothing went out.
  assert.equal(e.seams.signals.length, before);
  assert.equal(outbound.length, 0);
  assert.ok(
    e.lines.some((line) =>
      new RegExp(`^tool jira_get_issue client ${a1.clientId} off \\d+ms$`).test(
        line,
      ),
    ),
  );

  const clientB = await mcpClient(b1.url, tokens.b1);
  const namesB = (await clientB.listTools()).tools.map((tool) => tool.name);
  assert.ok(namesB.includes("jira_get_issue"));
  const b = await clientB.callTool({
    name: "jira_get_issue",
    arguments: { issue: "X-1" },
  });
  assert.equal(b.isError, undefined);
  assert.equal(outbound.at(-1)!.url.host, B_SITE);

  // A's Pandeck channel is its own switch: still on.
  const viaLink = await linkA.tool({
    name: "jira_get_issue",
    args: { issue: "OPS-73" },
  });
  assert.equal(viaLink.ok, true);
  assert.equal(outbound.at(-1)!.url.host, A_SITE);
});

test("Coder workspace management is not listed or callable over edge /mcp", async () => {
  const { e, a1, tokens } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(({ name }) => name === "jira_get_issue"));
  assert.ok(tools.every(({ name }) => !name.startsWith("coder_")));
  const readCount = e.seams.signals.length;
  const refused = await client.callTool({
    name: "coder_workspace_manage",
    arguments: { operation: "delete" },
  });
  assert.equal(refused.isError, true);
  assert.equal(e.seams.signals.length, readCount);
  assert.equal(outbound.length, 0);
});

test("a userId in an integration payload is ignored: only the client's user is touched", async () => {
  const { linkA, linkB } = await twoUsers();
  await linkA.set({
    userId: "B",
    site: A_SITE,
    email: "a@x.test",
    token: A_TOKEN_2,
  });
  assert.equal((await linkB.status({ userId: "A" })).email, "b@x.test");
  await linkA.clear({ userId: "B" });
  assert.deepEqual(await linkA.status({ userId: "B" }), {
    connected: false,
    connectWith: "token",
  });
  assert.equal((await linkB.status()).connected, true);
});

test("each call reads the vault: a replaced token goes out next, a cleared one fails with no request", async () => {
  const { a1, tokens, linkA } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  await linkA.set({ site: A_SITE, email: "a@x.test", token: A_TOKEN_2 });
  outbound = [];
  await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(outbound.at(-1)!.auth, basic("a@x.test", A_TOKEN_2));
  await linkA.clear();
  outbound = [];
  const cleared = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(cleared.isError, true);
  assert.equal(
    textOf(cleared),
    "Jira is not connected for this user; connect it in Pandeck's Settings.",
  );
  assert.deepEqual(outbound, []);
});

test("a locked vault answers the fixed error with no request", async () => {
  const { e, a1, tokens } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  e.seams.locked = true;
  const answer = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(answer.isError, true);
  assert.equal(textOf(answer), "The vault is locked.");
  assert.deepEqual(outbound, []);
});

test("a held vault read times out on schedule and its late credential sends nothing", async () => {
  const { e, a1, tokens } = await twoUsers(150);
  const client = await mcpClient(a1.url, tokens.a1);
  e.seams.hold = true;
  const started = Date.now();
  const answer = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(answer.isError, true);
  assert.equal(textOf(answer), "The tool timed out.");
  assert.ok(Date.now() - started < 3_000);
  for (const release of e.seams.releases.splice(0)) release();
  await delay(50);
  assert.deepEqual(outbound, []);
});

test("an MCP client that goes away aborts the call and closes the SDK instances", async () => {
  const connects = vi.spyOn(Server.prototype, "connect");
  const serverCloses = vi.spyOn(Server.prototype, "close");
  const transportCloses = vi.spyOn(
    WebStandardStreamableHTTPServerTransport.prototype,
    "close",
  );
  const { e, a1, tokens } = await twoUsers();

  // Held in the vault read.
  e.seams.hold = true;
  const first = await mcpClient(a1.url, tokens.a1);
  const pending = first
    .callTool({ name: "jira_get_issue", arguments: { issue: "OPS-1" } })
    .catch(() => undefined);
  for (let i = 0; i < 100 && e.seams.releases.length === 0; i++)
    await delay(10);
  const heldSignal = e.seams.signals.at(-1)!;
  await first.close();
  await pending;
  for (let i = 0; i < 100 && !heldSignal.aborted; i++) await delay(10);
  assert.equal(heldSignal.aborted, true);
  for (const release of e.seams.releases.splice(0)) release();
  await delay(50);
  assert.deepEqual(outbound, []);

  // In the Jira request itself.
  e.seams.hold = false;
  let jiraSignal: AbortSignal | undefined;
  onIssue = (_url, signal) => {
    jiraSignal = signal;
    return new Promise<Response>((_resolve, reject) =>
      signal?.addEventListener("abort", () => reject(signal.reason as Error)),
    );
  };
  const second = await mcpClient(a1.url, tokens.a1);
  const inFlight = second
    .callTool({ name: "jira_get_issue", arguments: { issue: "OPS-2" } })
    .catch(() => undefined);
  for (let i = 0; i < 100 && !jiraSignal; i++) await delay(10);
  await second.close();
  await inFlight;
  for (let i = 0; i < 100 && !jiraSignal?.aborted; i++) await delay(10);
  assert.equal(jiraSignal?.aborted, true);

  await delay(50);
  assert.ok(connects.mock.calls.length > 0);
  assert.equal(serverCloses.mock.calls.length, connects.mock.calls.length);
  assert.equal(transportCloses.mock.calls.length, connects.mock.calls.length);
});

test("the gate refuses a missing, wrong, cleared or revoked token, an Origin, other methods and a large body", async () => {
  const { e, a1, a2, tokens } = await twoUsers();
  const registry = e.gateway.clients!.registry;
  const post = (token?: string, headers: Record<string, string> = {}) =>
    raw(a1.url, {
      headers: {
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: INIT,
    });
  assert.equal((await post(tokens.a1)).status, 200);
  assert.equal((await post()).status, 401);
  assert.equal((await post("pgmcp_wrong")).status, 401);
  assert.equal((await post(`${tokens.a1} extra`)).status, 401);

  const origin = await post(tokens.a1, { origin: "http://evil-origin.test" });
  assert.equal(origin.status, 403);
  assert.deepEqual(JSON.parse(origin.text), { error: "origin not allowed" });

  // One message per POST; no SDK text or request text comes back.
  const batch = await raw(a1.url, {
    headers: { authorization: `Bearer ${tokens.a1}` },
    body: JSON.stringify([JSON.parse(INIT), JSON.parse(INIT)]),
  });
  assert.equal(batch.status, 400);
  assert.match(batch.text, /Batches are not supported\./);
  const version = await post(tokens.a1, {
    "mcp-protocol-version": "SENTINEL-REQUEST-SECRET",
  });
  assert.equal(version.status, 400);
  assert.doesNotMatch(version.text, /SENTINEL/);

  for (const method of ["GET", "DELETE"])
    assert.equal(
      (
        await raw(a1.url, {
          method,
          headers: { authorization: `Bearer ${tokens.a1}` },
        })
      ).status,
      405,
    );
  const large = await raw(a1.url, {
    headers: { authorization: `Bearer ${tokens.a1}` },
    body: Buffer.alloc(1024 * 1024 + 10, 0x20),
  });
  assert.equal(large.status, 413);

  assert.equal(registry.clearMcpToken(a1.clientId), true);
  assert.equal((await post(tokens.a1)).status, 401);

  // A revoked client is refused at the edge, whatever its token.
  assert.equal(
    (
      await raw(a2.url, {
        headers: { authorization: `Bearer ${tokens.a2}` },
        body: INIT,
      })
    ).status,
    200,
  );
  registry.revoke(a2.clientId);
  const revoked = await raw(a2.url, {
    headers: { authorization: `Bearer ${tokens.a2}` },
    body: INIT,
  });
  assert.ok([403, 502].includes(revoked.status), String(revoked.status));
  assert.doesNotMatch(e.lines.join("\n"), /evil-origin|SENTINEL/);
});

test("no token or credential reaches a log, an MCP error, a method error or the edge's own files", async () => {
  const { e, a1, tokens, linkA } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  onIssue = () =>
    Promise.resolve(
      new Response(`echo ${A_TOKEN} ${basic("a@x.test", A_TOKEN)}`, {
        status: 401,
      }),
    );
  const rejected = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(rejected.isError, true);
  assert.equal(
    textOf(rejected),
    "Atlassian rejected the credential; reconnect Jira in Pandeck's Settings.",
  );

  // A rejected set: the Atlassian body never reaches the method error.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(`denied ${A_TOKEN_2}`, {
          status: 401,
        }),
    ),
  );
  const error = await linkA
    .set({ site: A_SITE, email: "a@x.test", token: A_TOKEN_2 })
    .then(
      () => undefined,
      (err: unknown) => err,
    );
  assert.ok(error instanceof WorkerRequestError);
  assert.equal(error.code, "integration_rejected");
  assert.doesNotMatch(error.message, /SENTINEL/);
  const invalid = await linkA
    .set({ site: "evil.com", email: "a@x.test", token: A_TOKEN_2 })
    .then(
      () => undefined,
      (err: unknown) => err,
    );
  assert.ok(invalid instanceof WorkerRequestError);
  assert.equal(invalid.code, "integration_invalid");

  const sentinels = [
    A_TOKEN,
    A_TOKEN_2,
    B_TOKEN,
    tokens.a1,
    tokens.a2,
    tokens.b1,
  ];
  const all = [...e.lines, JSON.stringify(rejected)].join("\n");
  for (const sentinel of sentinels)
    assert.ok(!all.includes(sentinel), sentinel);
  assert.doesNotMatch(all, /Basic [A-Za-z0-9+/=]{8}/);

  // The edge's state holds no token outside the vault's own accounts/.
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
  for (const file of files(e.stateDir)) {
    if (relative(e.stateDir, file).startsWith("accounts")) continue;
    const text = readFileSync(file, "utf8");
    for (const sentinel of sentinels)
      assert.ok(!text.includes(sentinel), `${file} holds a token`);
  }
  // clients.json holds the MCP tokens only as hashes.
  const clients = readFileSync(join(e.stateDir, "clients.json"), "utf8");
  assert.match(clients, /"mcpTokenHash": ?"[0-9a-f]{64}"/);
});

test("an OAuth record connected in a vault process reaches Jira with Bearer through the vault link, the relay and /mcp", async () => {
  const atl = await startAtlassianFake();
  open.push({ close: () => atl.close() });
  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  const vaultLines: string[] = [];
  const vaultDir = mkdtempSync(join(relayRoot, "vault-"));
  const vault = await startVaultServer({
    stateDir: vaultDir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket: join(vaultDir, "control.sock"),
    log: (line) => vaultLines.push(line),
    integrationClients: { atlassian: FAKE_CLIENT },
    atlassianEndpoint: atl.endpoint,
  });
  open.push(vault);
  const link = {
    host: "127.0.0.1",
    port: vault.port,
    tls: {
      keyPem: edgeId.keyPem,
      certPem: edgeId.certPem,
      peerCertPem: vaultId.certPem,
    },
  };

  // Every access token is due within the vault's refresh margin.
  atl.expiresInS = 60;
  // PR1 has no browser connect: the code goes in over the vault link, as
  // the edge's connect will, before the edge itself links.
  const connector = createRemoteVault(link, {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: () => {},
  });
  for (let i = 0; i < 200 && !connector.connected(); i++) await delay(25);
  assert.deepEqual(
    await connector.integrationConnect("A", "atlassian", {
      code: FAKE_CODE,
      redirectUri: FAKE_REDIRECT,
    }),
    { ok: true, site: FAKE_SITE, cloudId: FAKE_CLOUD_ID },
  );
  connector.close();

  const e = await edgeWith({ vault: link });
  const a1 = await e.relay("A");
  const token = e.gateway.clients!.registry.setMcpToken(a1.clientId);
  const linkA = await clientLink(a1.relay);
  let status: Record<string, unknown> = {};
  for (let i = 0; i < 200; i++) {
    status = await linkA.status();
    if (status.connected) break;
    await delay(25);
  }
  // An OAuth record has a site and no email.
  assert.deepEqual(status, {
    connected: true,
    kind: "oauth",
    connectWith: "token",
    site: FAKE_SITE,
  });

  const client = await mcpClient(a1.url, token);
  outbound = [];
  const answer = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-1" },
  });
  assert.equal(answer.isError, undefined, textOf(answer));
  assert.equal(outbound.length, 1);
  assert.equal(
    `${outbound[0]!.url.origin}${outbound[0]!.url.pathname}`,
    `https://api.atlassian.com/ex/jira/${FAKE_CLOUD_ID}/rest/api/3/issue/OPS-1`,
  );
  const access = outbound[0]!.auth!;
  assert.match(access, /^Bearer fake-atl-access-\d+$/);
  const result = JSON.parse(textOf(answer)) as {
    jiraHost: string;
    issue: { issueUrl: string };
  };
  assert.equal(result.jiraHost, FAKE_SITE);
  assert.equal(result.issue.issueUrl, `https://${FAKE_SITE}/browse/OPS-1`);

  // A search Jira rejects with the call's own access token among its
  // reasons answers the fixed text, never the token (Task-1439 D4-yes, F6).
  outbound = [];
  let echoed = "";
  onIssue = (url) => {
    if (!url.pathname.endsWith("/rest/api/3/search/jql"))
      return Promise.resolve(new Response("[]"));
    echoed = outbound.at(-1)!.auth!.replace(/^Bearer /, "");
    return Promise.resolve(
      new Response(
        JSON.stringify({ errorMessages: [`The value '${echoed}' is odd.`] }),
        { status: 400 },
      ),
    );
  };
  const refusedSearch = await client.callTool({
    name: "jira_search_issues",
    arguments: { jql: "project = OPS", maxResults: 5 },
  });
  assert.equal(refusedSearch.isError, true);
  assert.equal(
    textOf(refusedSearch),
    "Jira refused the search (HTTP 400); check the JQL, and resolve project, user and field names with jira_lookup.",
  );
  assert.match(echoed, /^fake-atl-access-\d+$/);
  assert.ok(!JSON.stringify(refusedSearch).includes(echoed));
  onIssue = issueAnswer;

  // Every get refreshes (the token expires within the margin); a refused
  // refresh is the fixed reconnect text, with no Jira request, and the
  // status problem `rejected`.
  atl.token = jsonResponder(400, { error: "invalid_grant" });
  outbound = [];
  const rejected = await client.callTool({
    name: "jira_get_issue",
    arguments: { issue: "OPS-2" },
  });
  assert.equal(rejected.isError, true);
  assert.equal(
    textOf(rejected),
    "Atlassian rejected the refresh; use Sign in with Atlassian on the gateway's page.",
  );
  assert.equal(outbound.length, 0);
  assert.deepEqual(await linkA.status(), {
    connected: false,
    kind: "oauth",
    connectWith: "token",
    problem: "rejected",
  });

  // No refresh token or client secret reached the edge, a log or an answer.
  const seen = [
    ...e.lines,
    ...vaultLines,
    JSON.stringify(answer),
    JSON.stringify(refusedSearch),
    JSON.stringify(rejected),
    JSON.stringify(status),
  ].join("\n");
  assert.doesNotMatch(seen, /fake-atl-refresh|fake-atl-access/);
  assert.ok(!seen.includes(FAKE_CLIENT.clientSecret));
});

test("Slack records connected in a vault process reach slack.com/api as each user, with their own lists and profile zones", async () => {
  clearSlackMetadataCaches();
  const slack = await startSlackFake();
  open.push({ close: () => slack.close() });
  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  const vaultLines: string[] = [];
  const vaultDir = mkdtempSync(join(relayRoot, "vault-"));
  const vault = await startVaultServer({
    stateDir: vaultDir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket: join(vaultDir, "control.sock"),
    log: (line) => vaultLines.push(line),
    integrationClients: { slack: FAKE_SLACK_CLIENT },
    slackEndpoint: slack.endpoint,
  });
  open.push(vault);
  const link = {
    host: "127.0.0.1",
    port: vault.port,
    tls: {
      keyPem: edgeId.keyPem,
      certPem: edgeId.certPem,
      peerCertPem: vaultId.certPem,
    },
  };

  // A with the fake's defaults; B a second Slack user of the same team.
  const B_USER = "UFAKE0002";
  const B_ACCESS = "fake-slack-access-b";
  const connector = createRemoteVault(link, {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: () => {},
  });
  for (let i = 0; i < 200 && !connector.connected(); i++) await delay(25);
  const connected = {
    ok: true,
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
  };
  const connect = (userId: string) =>
    connector.integrationConnect(userId, "slack", {
      code: FAKE_SLACK_CODE,
      redirectUri: FAKE_SLACK_REDIRECT,
    });
  assert.deepEqual(await connect("A"), connected);
  const A_ACCESS = slack.issuedAccess[0]!;
  slack.access = slackJson(200, {
    ok: true,
    app_id: "AFAKE0001",
    authed_user: {
      id: B_USER,
      scope: FAKE_SLACK_SCOPE,
      access_token: B_ACCESS,
      expires_in: 43_200,
      refresh_token: "fake-slack-refresh-b",
      token_type: "user",
    },
    team: { id: FAKE_TEAM_ID, name: FAKE_TEAM_NAME },
    enterprise: null,
    is_enterprise_install: false,
  });
  slack.authTest = slackJson(200, { ...AUTH_TEST_OK, user_id: B_USER });
  assert.deepEqual(await connect("B"), connected);
  connector.close();

  // Slack's Web API, answered per bearer token.
  const SENTINEL = "SLACK-SENTINEL-do-not-echo";
  const rooms: Record<string, { id: string; name: string }> = {
    [A_ACCESS]: { id: "C0A1", name: "alpha-room" },
    [B_ACCESS]: { id: "C0B1", name: "beta-room" },
  };
  const zones: Record<string, string | undefined> = {
    [FAKE_USER_ID]: "Europe/Berlin",
    [B_USER]: undefined,
  };
  let failSearch: (() => Response) | undefined;
  const calls: { url: URL; token: string; form: URLSearchParams }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const token = (
        new Headers(init?.headers).get("authorization") ?? ""
      ).replace(/^Bearer /, "");
      const form = new URLSearchParams(String(init?.body));
      calls.push({ url, token, form });
      const json = (body: object) => new Response(JSON.stringify(body));
      switch (url.pathname.replace("/api/", "")) {
        case "conversations.list":
          return json({
            ok: true,
            channels: [
              {
                ...rooms[token],
                last_read: "1773000000.000000",
                unread_count: 0,
              },
            ],
          });
        case "users.list":
          return json({ ok: true, members: [] });
        case "users.info": {
          const user = form.get("user")!;
          const tz = zones[user];
          return json({ ok: true, user: { id: user, ...(tz ? { tz } : {}) } });
        }
        case "conversations.history":
          return json({
            ok: true,
            messages: [{ ts: "1773144000.000000", text: "noon" }],
          });
        case "conversations.replies":
          return json({ ok: true, messages: [] });
        case "search.messages":
          return failSearch
            ? failSearch()
            : json({ ok: true, messages: { total: 0, matches: [] } });
        default:
          return new Response("{}", { status: 404 });
      }
    }),
  );

  const e = await edgeWith({ vault: link });
  e.gateway.clients!.registry.addUser("C");
  const clientOf = async (userId: string) => {
    const r = await e.relay(userId);
    return mcpClient(
      r.url,
      e.gateway.clients!.registry.setMcpToken(r.clientId),
    );
  };
  const [a, b, c] = [
    await clientOf("A"),
    await clientOf("B"),
    await clientOf("C"),
  ];
  const call = (client: Client, name: string, args: object) =>
    client.callTool({ name, arguments: { ...args } });
  const ok = async (client: Client, name: string, args: object) => {
    const answer = await call(client, name, args);
    assert.equal(answer.isError, undefined, `${name}: ${textOf(answer)}`);
    return JSON.parse(textOf(answer)) as Record<string, unknown>;
  };

  // A name only in A's list: A resolves it, B does not, A again from cache.
  const first = await ok(a, "slack_conversation_read", {
    conversation: "alpha-room",
  });
  assert.equal((first.conversation as { id: string }).id, "C0A1");
  const notB = await call(b, "slack_conversation_read", {
    conversation: "alpha-room",
  });
  assert.equal(notB.isError, true);
  assert.equal(
    textOf(notB),
    "No accessible Slack conversation matches; use a channel or DM id, an accessible channel name, or an unambiguous person name.",
  );
  await ok(a, "slack_conversation_read", { conversation: "alpha-room" });
  const lists = (token: string) =>
    calls.filter(
      (seen) =>
        seen.token === token && seen.url.pathname === "/api/conversations.list",
    ).length;
  assert.deepEqual([lists(A_ACCESS), lists(B_ACCESS)], [1, 1]);

  // A day in each user's own profile zone: A Berlin (UTC+1 in March before
  // the change), B none so UTC; 12:00Z is 13:00 for A and 12:00 for B.
  const day = async (client: Client, conversation: string, token: string) => {
    const payload = await ok(client, "slack_conversation_read", {
      conversation,
      date: "2026-03-10",
    });
    const history = calls.filter(
      (seen) =>
        seen.token === token &&
        seen.url.pathname === "/api/conversations.history",
    );
    return {
      oldest: history.at(-1)!.form.get("oldest"),
      localTime: (payload.messages as { localTime: string }[])[0]!.localTime,
    };
  };
  const dayA = await day(a, "C0A1", A_ACCESS);
  const dayB = await day(b, "C0B1", B_ACCESS);
  assert.equal(dayA.oldest, "1773097200");
  assert.equal(dayB.oldest, "1773100800");
  assert.match(dayA.localTime, /\b1:00:00\b/);
  assert.match(dayB.localTime, /\b12:00:00\b/);

  // The other three tools answer once each.
  await ok(a, "slack_search", { query: "noon" });
  await ok(a, "slack_thread_read", {
    conversation: "C0A1",
    threadTs: "1773144000.000000",
  });
  const unread = await ok(a, "slack_unread", {});
  assert.equal(unread.capability, "unread");

  // Every request went to slack.com/api with the caller's own token.
  for (const seen of calls) {
    assert.equal(seen.url.origin, "https://slack.com");
    assert.ok(seen.url.pathname.startsWith("/api/"), seen.url.pathname);
    assert.ok([A_ACCESS, B_ACCESS].includes(seen.token), seen.url.pathname);
  }
  assert.match(A_ACCESS, /^fake-slack-access-\d+$/);

  // C has no Slack record: the fixed text and no Slack request.
  const before = calls.length;
  const absent = await call(c, "slack_search", { query: "x" });
  assert.equal(absent.isError, true);
  assert.equal(
    textOf(absent),
    "Slack is not connected for this user; connect it on the gateway's page.",
  );
  assert.equal(calls.length, before);

  // The same reads over the client link's `tools.call`: the user is the
  // registry's, never the payload's, so forged identity fields select
  // nothing. Fresh caches, so every list and profile read shows its token.
  clearSlackMetadataCaches();
  const linkOf = async (userId: string) =>
    clientLink((await e.relay(userId)).relay);
  const [linkA, linkB] = [await linkOf("A"), await linkOf("B")];
  const forged = { userId: "A", teamId: FAKE_TEAM_ID, user: FAKE_USER_ID };
  const sinceLink = calls.length;
  const viaLink = await linkB.tool({
    name: "slack_conversation_read",
    args: { conversation: "beta-room" },
    ...forged,
  });
  assert.equal(viaLink.ok, true, JSON.stringify(viaLink));
  const linkPayload = JSON.parse(String(viaLink.text)) as {
    conversation: { id: string };
  };
  assert.equal(linkPayload.conversation.id, "C0B1");
  const linkCalls = calls.slice(sinceLink);
  assert.deepEqual(
    linkCalls.map((seen) => seen.url.pathname),
    [
      "/api/users.info",
      "/api/conversations.list",
      "/api/conversations.history",
    ],
  );
  for (const seen of linkCalls) assert.equal(seen.token, B_ACCESS);
  assert.equal(linkCalls[0]!.form.get("user"), B_USER);
  // A's name is still not B's, whatever the payload claims.
  const forgedRoom = await linkB.tool({
    name: "slack_conversation_read",
    args: { conversation: "alpha-room" },
    ...forged,
  });
  assert.deepEqual(forgedRoom, {
    ok: false,
    code: "tool_error",
    message:
      "No accessible Slack conversation matches; use a channel or DM id, an accessible channel name, or an unambiguous person name.",
  });
  // B's list served B's second call; A's first call lists with A's token.
  assert.deepEqual([lists(A_ACCESS), lists(B_ACCESS)], [1, 2]);
  const linkFirstA = await linkA.tool({
    name: "slack_conversation_read",
    args: { conversation: "alpha-room" },
  });
  assert.equal(linkFirstA.ok, true, JSON.stringify(linkFirstA));
  assert.deepEqual([lists(A_ACCESS), lists(B_ACCESS)], [2, 2]);

  // A malformed payload is refused before the host, with no Slack request
  // and none of its content in the refusal.
  const beforeMalformed = calls.length;
  for (const json of [
    { name: "slack_search", args: SENTINEL },
    { name: "slack_search", args: [SENTINEL] },
    { name: `slack_search ${SENTINEL}` },
  ]) {
    const refusal = await linkA.tool(json).then(
      () => undefined,
      (err: unknown) => err,
    );
    assert.ok(refusal instanceof WorkerRequestError, JSON.stringify(json));
    assert.equal(refusal.code, "invalid_params");
    assert.ok(!refusal.message.includes(SENTINEL));
  }
  // A wrong argument type is the host's refusal, also before any request.
  assert.deepEqual(
    await linkA.tool({ name: "slack_search", args: { query: 5 } }),
    {
      ok: false,
      code: "invalid_params",
      message: "Invalid arguments: query must be a string.",
    },
  );
  assert.equal(calls.length, beforeMalformed);

  // Slack's failure is the fixed text in the tool's answer, which holds
  // neither Slack's text nor a token.
  failSearch = () =>
    new Response(
      JSON.stringify({ ok: false, error: SENTINEL, echoed: A_ACCESS }),
    );
  const linkRefused = await linkA.tool({
    name: "slack_search",
    args: { query: SENTINEL },
  });
  assert.deepEqual(linkRefused, {
    ok: false,
    code: "tool_error",
    message: "Slack refused search.messages.",
  });
  failSearch = () =>
    new Response(JSON.stringify({ ok: false, error: "invalid_auth" }));
  assert.deepEqual(
    await linkA.tool({ name: "slack_search", args: { query: "x" } }),
    {
      ok: false,
      code: "tool_error",
      message:
        "Slack rejected the credential; reconnect Slack on the gateway's page.",
    },
  );
  const linkSeen = JSON.stringify([viaLink, forgedRoom, linkRefused]);
  for (const secret of [SENTINEL, A_ACCESS, B_ACCESS])
    assert.ok(!linkSeen.includes(secret), secret);
  failSearch = undefined;

  // Slack's error text, body and the token itself never reach an answer, a
  // log or the edge's files.
  failSearch = () =>
    new Response(
      JSON.stringify({ ok: false, error: SENTINEL, echoed: A_ACCESS }),
    );
  const refused = await call(a, "slack_search", { query: SENTINEL });
  assert.equal(textOf(refused), "Slack refused search.messages.");
  failSearch = () => new Response(`${SENTINEL} ${A_ACCESS}`, { status: 500 });
  const broken = await call(a, "slack_search", { query: "x" });
  assert.equal(textOf(broken), "Slack answered HTTP 500.");
  const seen = [
    ...e.lines,
    ...vaultLines,
    JSON.stringify(refused),
    JSON.stringify(broken),
    JSON.stringify(notB),
    JSON.stringify(absent),
  ].join("\n");
  for (const secret of [SENTINEL, A_ACCESS, B_ACCESS])
    assert.ok(!seen.includes(secret), secret);
  assert.doesNotMatch(seen, /fake-slack-refresh/);
  assert.ok(!seen.includes(FAKE_SLACK_CLIENT.clientSecret));
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
  for (const file of files(e.stateDir)) {
    const text = readFileSync(file, "utf8");
    for (const secret of [SENTINEL, A_ACCESS, B_ACCESS])
      assert.ok(!text.includes(secret), `${file} holds ${secret}`);
  }
});

test("GitHub records connected in a vault process reach api.github.com as each user through /mcp, and D7 sends nothing", async () => {
  const github = await startGithubFake();
  open.push({ close: () => github.close() });
  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  const vaultLines: string[] = [];
  const vaultDir = mkdtempSync(join(relayRoot, "vault-"));
  const app = fakeGithubApp();
  const vault = await startVaultServer({
    stateDir: vaultDir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket: join(vaultDir, "control.sock"),
    log: (line) => vaultLines.push(line),
    integrationClients: { github: app.client },
    githubEndpoint: github.endpoint,
  });
  open.push(vault);
  const link = {
    host: "127.0.0.1",
    port: vault.port,
    tls: {
      keyPem: edgeId.keyPem,
      certPem: edgeId.certPem,
      peerCertPem: vaultId.certPem,
    },
  };
  // The code goes in over the vault link, as the gateway page's connect
  // sends it; A as one GitHub user, B as another.
  const connector = createRemoteVault(link, {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: () => {},
  });
  for (let i = 0; i < 200 && !connector.connected(); i++) await delay(25);
  for (const [userId, as] of [
    ["A", FAKE_GITHUB_USER],
    ["B", FAKE_GITHUB_OTHER],
  ] as const) {
    github.identity = as;
    assert.deepEqual(
      await connector.integrationConnect(userId, "github", {
        code: FAKE_GITHUB_CODE,
        redirectUri: FAKE_GITHUB_REDIRECT,
      }),
      { ok: true, login: as.login },
    );
  }
  connector.close();
  const [A_ACCESS, B_ACCESS] = github.issuedAccess;
  assert.ok(A_ACCESS && B_ACCESS && A_ACCESS !== B_ACCESS);

  const e = await edgeWith({ vault: link });
  const a1 = await e.relay("A");
  const b1 = await e.relay("B");
  const registry = e.gateway.clients!.registry;
  const clientA = await mcpClient(a1.url, registry.setMcpToken(a1.clientId));
  const clientB = await mcpClient(b1.url, registry.setMcpToken(b1.clientId));
  onIssue = (url) =>
    Promise.resolve(
      url.origin === "https://api.github.com" &&
        url.pathname === "/repos/acme/app/issues/8"
        ? new Response(
            JSON.stringify({
              number: 8,
              title: "Widget crashes",
              state: "open",
              html_url: "https://github.com/acme/app/issues/8",
              user: { login: "alice" },
              body: "",
            }),
          )
        : new Response("{}", { status: 404 }),
    );

  const listed = await clientA.listTools();
  const getIssue = listed.tools.find(
    (tool) => tool.name === "github_get_issue",
  );
  assert.ok(getIssue);
  assert.equal(getIssue.annotations?.readOnlyHint, true);
  assert.deepEqual(getIssue.inputSchema.required, ["repo", "number"]);

  // The edge's vault link comes up after the edge: the first calls may
  // find the vault not yet answering.
  const get = (client: Client) =>
    client.callTool({
      name: "github_get_issue",
      arguments: { repo: "acme/app", number: 8 },
    });
  let a = await get(clientA);
  for (let i = 0; i < 200 && a.isError; i++) {
    assert.equal(textOf(a), "The vault did not answer; try again.");
    await delay(25);
    a = await get(clientA);
  }
  assert.equal(a.isError, undefined, textOf(a));
  assert.equal(
    (JSON.parse(textOf(a)) as { issue: { title: string } }).issue.title,
    "Widget crashes",
  );
  assert.equal(
    `${outbound.at(-1)!.url.origin}${outbound.at(-1)!.url.pathname}`,
    "https://api.github.com/repos/acme/app/issues/8",
  );
  assert.equal(outbound.at(-1)!.auth, `Bearer ${A_ACCESS}`);

  const b = await get(clientB);
  assert.equal(b.isError, undefined, textOf(b));
  assert.equal(outbound.at(-1)!.auth, `Bearer ${B_ACCESS}`);

  // A forged userId selects nothing (V2h). In the client link's
  // `tools.call` payload it is ignored: B's call goes out with B's own
  // token. In the /mcp arguments it is an unknown property, refused before
  // the vault and any request.
  outbound = [];
  const linkB = await clientLink(b1.relay);
  const forgedLink = await linkB.tool({
    name: "github_get_issue",
    args: { repo: "acme/app", number: 8 },
    userId: "A",
  });
  assert.equal(forgedLink.ok, true, JSON.stringify(forgedLink));
  assert.deepEqual(
    outbound.map((seen) => [seen.url.pathname, seen.auth]),
    [["/repos/acme/app/issues/8", `Bearer ${B_ACCESS}`]],
  );
  const readsBeforeForged = e.seams.signals.length;
  const forgedArgs = await clientB.callTool({
    name: "github_get_issue",
    arguments: { repo: "acme/app", number: 8, userId: "A" },
  });
  assert.equal(forgedArgs.isError, true);
  assert.equal(
    textOf(forgedArgs),
    "Invalid arguments: an unknown property was given.",
  );
  assert.equal(e.seams.signals.length, readsBeforeForged);
  assert.equal(outbound.length, 1);

  // D7: refused on /mcp with its text, before the vault and any request.
  outbound = [];
  const reads = e.seams.signals.length;
  const untyped = await clientA.callTool({
    name: "github_search_issues",
    arguments: { q: "repo:acme/app widget" },
  });
  assert.equal(untyped.isError, true);
  assert.equal(textOf(untyped), GITHUB_SEARCH_TYPE_REFUSAL);
  assert.equal(e.seams.signals.length, reads);
  assert.equal(outbound.length, 0);

  // GitHub's error body with the token in it never reaches an answer.
  onIssue = () =>
    Promise.resolve(
      new Response(JSON.stringify({ message: `bad ${A_ACCESS}` }), {
        status: 403,
      }),
    );
  const refused = await get(clientA);
  assert.equal(refused.isError, true);
  assert.equal(
    textOf(refused),
    "GitHub refused the request: permission, SSO or rate limit.",
  );

  const seen = [
    ...e.lines,
    ...vaultLines,
    JSON.stringify([a, b, untyped, refused]),
  ].join("\n");
  for (const secret of [A_ACCESS, B_ACCESS])
    assert.ok(!seen.includes(secret), secret);
  assert.doesNotMatch(seen, /fake-gh-refresh/);
  assert.ok(!seen.includes(app.client.clientSecret));
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
  for (const file of files(e.stateDir)) {
    const text = readFileSync(file, "utf8");
    for (const secret of [A_ACCESS, B_ACCESS])
      assert.ok(!text.includes(secret), `${file} holds ${secret}`);
  }

  // V2: the client listener attaches both ports only when switched on;
  // the real MCP adapter must forward the C′ check, not a read preflight.
  assert.ok(e.seams.githubPorts.length > 0);
  assert.ok(
    e.seams.githubPorts.every(({ pat, coverage }) => !pat && !coverage),
  );
  const pat = github.addPat(FAKE_GITHUB_USER);
  github.script.repo = (request, res) => {
    const fullName = request.path.slice("/repos/".length);
    res.status(200, {
      full_name: fullName,
      private: false,
      id: fullName === "acme/covered" ? 901 : 902,
    });
  };
  github.script.userInstallations = (_request, res) =>
    res.status(200, { total_count: 1, installations: [{ id: 11 }] });
  github.script.userInstallationRepos = (_request, res) =>
    res.status(200, { total_count: 1, repositories: [{ id: 901 }] });
  const writeEdge = await edgeWith({
    vault: link,
    githubPersonalTokens: true,
    githubApiEndpoint: github.endpoint,
    githubPatFixture: {
      ok: true,
      credential: encodeGithubPatRecord({
        login: FAKE_GITHUB_USER.login,
        githubUserId: FAKE_GITHUB_USER.id,
        token: pat,
        tokenKind: "classic",
        addedAt: 1234,
      }),
    },
  });
  const writeRelay = await writeEdge.relay("A");
  const clients = writeEdge.gateway.clients!;
  assert.deepEqual(
    clients.toolExposure.set("A", "github_mutate_issue", "mcp", true),
    { ok: true },
  );
  const writeClient = await mcpClient(
    writeRelay.url,
    clients.registry.setMcpToken(writeRelay.clientId),
  );
  const write = (repo: string) =>
    writeClient.callTool({
      name: "github_mutate_issue",
      arguments: {
        repo,
        operation: "comment",
        number: 8,
        comment: "Coverage fixture",
      },
    });
  onIssue = async () => Response.json({});
  outbound = [];
  const from = github.seen.length;
  let covered = await write("acme/covered");
  for (
    let i = 0;
    i < 200 &&
    covered.isError &&
    textOf(covered) === "The vault did not answer; try again.";
    i++
  ) {
    await delay(25);
    covered = await write("acme/covered");
  }
  assert.equal(covered.isError, undefined, textOf(covered));
  const uncovered = await write("acme/uncovered");
  assert.equal(uncovered.isError, undefined, textOf(uncovered));
  assert.ok(writeEdge.seams.githubPorts.length > 0);
  assert.ok(
    writeEdge.seams.githubPorts.every(({ pat, coverage }) => pat && coverage),
  );
  assert.deepEqual(
    github.seen.slice(from).map(({ path }) => path),
    [
      "/repos/acme/covered",
      "/user/installations?per_page=100&page=1",
      "/user/installations/11/repositories?per_page=100&page=1",
      "/repos/acme/uncovered",
      "/user/installations?per_page=100&page=1",
      "/user/installations/11/repositories?per_page=100&page=1",
    ],
  );
  assert.deepEqual(
    outbound.map(({ url, auth }) => [url.pathname, auth]),
    [
      ["/repos/acme/covered/issues/8/comments", `Bearer ${A_ACCESS}`],
      ["/repos/acme/uncovered/issues/8/comments", `Bearer ${pat}`],
    ],
  );
  assert.ok(
    writeEdge.lines.includes(
      `github route github_mutate_issue client ${writeRelay.clientId} user`,
    ),
  );
  assert.ok(
    writeEdge.lines.includes(
      `github route github_mutate_issue client ${writeRelay.clientId} pat`,
    ),
  );
  for (const text of [...writeEdge.lines, textOf(covered), textOf(uncovered)]) {
    assert.ok(!text.includes(A_ACCESS));
    assert.ok(!text.includes(pat));
  }
});

test("a Google record connected in a vault process reaches Google's Drive API through /mcp, with the google view line", async () => {
  const google = await startGoogleOAuthFake();
  open.push({ close: () => google.close() });
  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  const vaultLines: string[] = [];
  const vaultDir = mkdtempSync(join(relayRoot, "vault-"));
  const vault = await startVaultServer({
    stateDir: vaultDir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket: join(vaultDir, "control.sock"),
    log: (line) => vaultLines.push(line),
    integrationClients: { google: FAKE_GOOGLE_CLIENT },
    googleEndpoint: google.endpoint,
  });
  open.push(vault);
  const link = {
    host: "127.0.0.1",
    port: vault.port,
    tls: {
      keyPem: edgeId.keyPem,
      certPem: edgeId.certPem,
      peerCertPem: vaultId.certPem,
    },
  };
  const connector = createRemoteVault(link, {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: () => {},
  });
  for (let i = 0; i < 200 && !connector.connected(); i++) await delay(25);
  const connected = await connector.integrationConnect("A", "google", {
    code: FAKE_GOOGLE_CODE,
    redirectUri: FAKE_GOOGLE_REDIRECT,
  });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  connector.close();
  const [ACCESS] = google.issuedAccess;
  assert.ok(ACCESS);

  const e = await edgeWith({ vault: link });
  const a1 = await e.relay("A");
  const client = await mcpClient(
    a1.url,
    e.gateway.clients!.registry.setMcpToken(a1.clientId),
  );
  onIssue = (url) =>
    Promise.resolve(
      url.origin === "https://www.googleapis.com" &&
        url.pathname === "/drive/v3/files"
        ? new Response(
            JSON.stringify({
              files: [
                {
                  id: "file-1",
                  name: "Plan",
                  mimeType: "text/plain",
                  modifiedTime: "2026-07-06T08:00:00Z",
                },
              ],
            }),
          )
        : new Response("{}", { status: 404 }),
    );

  const { tools } = await client.listTools();
  const google5 = tools.filter((tool) => tool.name.startsWith("google_"));
  // The five reads, the Drive download, then the archive (Task-1576), the
  // one write.
  assert.deepEqual(
    google5.map((tool) => [tool.name, tool.annotations?.readOnlyHint]),
    [
      ["google_calendar_list_events", true],
      ["google_drive_search_files", true],
      ["google_drive_get_file", true],
      ["google_gmail_read", true],
      ["google_meet_list_records", true],
      ["google_drive_download", true],
      ["google_gmail_archive", false],
    ],
  );

  const search = () =>
    client.callTool({
      name: "google_drive_search_files",
      arguments: { query: "Plan", timeZone: "Europe/Berlin" },
    });
  let answer = await search();
  for (let i = 0; i < 200 && answer.isError; i++) {
    assert.equal(textOf(answer), "The vault did not answer; try again.");
    await delay(25);
    answer = await search();
  }
  assert.equal(answer.isError, undefined, textOf(answer));
  const result = JSON.parse(textOf(answer)) as {
    files: Array<{ id: string }>;
    timeZone: string;
  };
  assert.deepEqual(
    result.files.map((file) => file.id),
    ["file-1"],
  );
  assert.equal(result.timeZone, "Europe/Berlin");
  assert.deepEqual(
    outbound.map((seen) => [
      `${seen.url.origin}${seen.url.pathname}`,
      seen.auth,
    ]),
    [["https://www.googleapis.com/drive/v3/files", `Bearer ${ACCESS}`]],
  );

  const viewLines = e.lines.filter((line) => line.startsWith("google view"));
  assert.equal(viewLines.length, 1);
  assert.match(
    viewLines[0]!,
    new RegExp(
      `^google view google_drive_search_files client ${a1.clientId} expires \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$`,
    ),
  );
  const at = e.lines.indexOf(viewLines[0]!);
  assert.match(
    e.lines[at + 1] ?? "",
    new RegExp(
      `^tool google_drive_search_files client ${a1.clientId} ok \\d+ms$`,
    ),
  );
  const seen = [...e.lines, ...vaultLines].join("\n");
  for (const secret of [
    ACCESS,
    ...google.issuedRefresh,
    FAKE_GOOGLE_EMAIL,
    FAKE_GOOGLE_SUB,
    FAKE_GOOGLE_CLIENT.clientSecret,
    "auth/drive.readonly",
  ])
    assert.ok(!seen.includes(secret), secret);
});

// --- Task-1470 PR1: `/mcp` upload addresses on the real listeners ---------

const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const binary = (size: number, seed = 0) =>
  Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i + seed) % 251));

interface Address {
  sourceUploadRef: string;
  fileName: string;
  size: number;
  sha256: string;
  url: string;
  secret: string;
  id: string;
}

/** A begin answer's files, each with its address's secret and id. */
function addressesOf(text: string): Address[] {
  const answer = JSON.parse(text) as {
    files: (Omit<Address, "url" | "secret" | "id"> & {
      put: { url: string; command: string };
    })[];
  };
  return answer.files.map(({ put, ...file }) => ({
    ...file,
    url: put.url,
    secret: /'(pgt_[^']+)'/.exec(put.command)![1]!,
    id: new URL(put.url).pathname.split("/").pop()!,
  }));
}

const beginCall = (files: { fileName: string; bytes: Buffer }[]) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "gateway_upload_begin",
      arguments: {
        files: files.map((file) => ({
          fileName: file.fileName,
          size: file.bytes.byteLength,
          sha256: sha256Hex(file.bytes),
        })),
      },
    },
  });

/** A raw `tools/call` answer's first text. */
const rpcText = (answer: { status: number; text: string }) => {
  assert.equal(answer.status, 200, answer.text);
  const json = JSON.parse(answer.text) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  assert.notEqual(json.result.isError, true, json.result.content[0]!.text);
  return json.result.content[0]!.text;
};

/** The address's PUT, as its command sends it. */
function putTo(
  url: string,
  secret: string,
  body: Buffer,
): Promise<{
  status: number;
  text: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: "PUT",
        agent: false,
        headers: {
          authorization: `Bearer ${secret}`,
          "content-length": String(body.byteLength),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** Every file under `dir`. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

test("Task-1470: an upload through the relay seals at the edge and reaches Jira whole; no line, record or file holds its secret or id", async () => {
  const { e, a1, tokens } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  const files = [
    { fileName: "notes.txt", bytes: Buffer.from("hello gateway\n".repeat(20)) },
    { fileName: "blob.bin", bytes: binary(70_000, 3) },
  ];
  const begun = await client.callTool({
    name: "gateway_upload_begin",
    arguments: {
      files: files.map((file) => ({
        fileName: file.fileName,
        size: file.bytes.byteLength,
        sha256: sha256Hex(file.bytes),
      })),
    },
  });
  assert.notEqual(begun.isError, true, textOf(begun));
  const addresses = addressesOf(textOf(begun));
  // The relay named its own port on `/mcp`: the addresses are its.
  for (const address of addresses)
    assert.ok(
      address.url.startsWith(`${a1.relay.url}/mcp-transfer/`),
      address.url,
    );
  // A wrong secret is refused at the edge and keeps the address.
  const first = addresses[0]!;
  const wrong = await putTo(
    first.url,
    `${first.secret.slice(0, -1)}${first.secret.endsWith("A") ? "B" : "A"}`,
    files[0]!.bytes,
  );
  assert.equal(wrong.status, 404);
  for (const [i, address] of addresses.entries()) {
    const put = await putTo(address.url, address.secret, files[i]!.bytes);
    assert.equal(put.status, 200, put.text);
    assert.equal(put.text, TRANSFER_TEXT.received);
    assert.equal(put.headers.connection, "close");
  }
  const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
  const written = await client.callTool({
    name: "jira_mutate_issue",
    arguments: {
      items: addresses.map((address) => ({
        operation: "uploadAttachment",
        issue: "TW-1",
        sourceUploadRef: address.sourceUploadRef,
        fileName: address.fileName,
        size: address.size,
        sha256: address.sha256,
      })),
    },
  });
  assert.notEqual(written.isError, true, textOf(written));
  const uploads = seen.filter((request) => request.upload);
  assert.deepEqual(
    uploads.map((request) => [
      request.path,
      request.upload!.fileName,
      request.upload!.bytes.byteLength,
      sha256Hex(request.upload!.bytes),
    ]),
    files.map((file) => [
      "/rest/api/3/issue/TW-1/attachments",
      file.fileName,
      file.bytes.byteLength,
      sha256Hex(file.bytes),
    ]),
  );
  for (const request of uploads)
    assert.equal(request.auth, basic("a@x.test", A_TOKEN));
  const projected = (
    JSON.parse(textOf(written)) as { items: Record<string, unknown>[] }
  ).items.map(({ fileName, size, sha256 }) => ({ fileName, size, sha256 }));
  assert.deepEqual(
    projected,
    files.map((file) => ({
      fileName: file.fileName,
      size: file.bytes.byteLength,
      sha256: sha256Hex(file.bytes),
    })),
  );

  // Every record shows only the fixed path; nothing anywhere holds a secret
  // or an id.
  const records = e.gateway.requests!.since("A", undefined, 0, 1000).records;
  const transfers = records.filter((record) =>
    record.path.startsWith("/mcp-transfer"),
  );
  assert.equal(transfers.length, 3);
  for (const record of transfers) assert.equal(record.path, "/mcp-transfer");
  const sentinels = addresses.flatMap((address) => [
    address.secret,
    address.id,
  ]);
  const all = [...e.lines, JSON.stringify(records)].join("\n");
  for (const sentinel of sentinels)
    assert.ok(!all.includes(sentinel), `a line or record holds ${sentinel}`);
  for (const file of [...filesUnder(e.stateDir), ...filesUnder(a1.dir)]) {
    if (file.endsWith(".sock")) continue;
    const text = readFileSync(file, "latin1");
    for (const sentinel of sentinels)
      assert.ok(!text.includes(sentinel), `${file} holds ${sentinel}`);
  }
});

/** A download address's GET, as its command sends it. */
function getFrom(
  url: string,
  secret: string,
): Promise<{
  status: number;
  body: Buffer;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {
        method: "GET",
        agent: false,
        headers: { authorization: `Bearer ${secret}` },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks),
            headers: response.headers,
          }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/**
 * A stubbed Confluence attachment: its v2 metadata, then its bytes from the
 * download link. Every value is fake.
 */
function confluenceAttachment(bytes: Buffer, title: string) {
  onIssue = (url) => {
    if (url.pathname.includes("/wiki/api/v2/attachments/"))
      return Promise.resolve(
        Response.json({
          id: "att101",
          title,
          pageId: "123",
          mediaType: "application/octet-stream",
          fileSize: bytes.byteLength,
          version: { number: 1 },
          downloadLink: `/download/attachments/123/${title}?version=1&api=v2`,
        }),
      );
    if (url.pathname.includes("/wiki/download/attachments/123/"))
      return Promise.resolve(
        new Response(new Uint8Array(bytes), {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(bytes.byteLength),
          },
        }),
      );
    return issueAnswer(url);
  };
}

test("Task-1714: a 12 MiB Confluence attachment through the relay answers a one-time address whose GET through the relay returns the same bytes once; an old relay is refused with the fixed text; a small one stays inline; no line, record or file holds the id or secret", async () => {
  const { e, a1, tokens } = await twoUsers();
  const client = await mcpClient(a1.url, tokens.a1);
  const call = () =>
    client.callTool({
      name: "confluence_download_attachment",
      arguments: { attachmentId: "att101" },
    });
  const released = () =>
    vi.waitFor(() => assert.equal(e.seams.fileBudget.reserved, 0), {
      timeout: 5_000,
      interval: 20,
    });

  // A small attachment: today's inline answer, its bytes in the file part.
  const small = binary(1_000, 9);
  confluenceAttachment(small, "small.bin");
  const inline = await call();
  assert.notEqual(inline.isError, true, textOf(inline));
  const parts = inline.content as {
    type: string;
    resource?: { blob: string };
  }[];
  assert.equal(parts.length, 2);
  assert.ok(
    Buffer.from(parts[1]!.resource!.blob, "base64").equals(small),
    "inline bytes",
  );
  await released();

  // 12 MiB: above the inline threshold, an address on the relay's origin.
  const bytes = binary(12 * 1024 * 1024, 5);
  confluenceAttachment(bytes, "big.bin");
  const answered = await call();
  assert.notEqual(answered.isError, true, textOf(answered));
  assert.equal((answered.content as unknown[]).length, 1, "no file part");
  const json = JSON.parse(textOf(answered)) as {
    transport: Record<string, unknown>;
    download: {
      method: string;
      url: string;
      command: string;
      expiresInSeconds: number;
    };
  };
  assert.deepEqual(json.transport, {
    name: "big.bin",
    mimeType: "application/octet-stream",
    size: bytes.byteLength,
    sha256: sha256Hex(bytes),
    deliveredAs: "address",
  });
  assert.equal(json.download.method, "GET");
  assert.equal(json.download.expiresInSeconds, 120);
  assert.match(
    json.download.url,
    new RegExp(`^${a1.relay.url}/mcp-transfer/[0-9a-f]{32}$`),
  );
  const secret = /'(pgt_[^']+)'/.exec(json.download.command)![1]!;
  const id = json.download.url.split("/").pop()!;
  assert.ok(e.seams.fileBudget.reserved > 0, "held until the GET");
  const got = await getFrom(json.download.url, secret);
  assert.equal(got.status, 200);
  assert.equal(got.headers["content-type"], "application/octet-stream");
  assert.equal(Number(got.headers["content-length"]), bytes.byteLength);
  assert.equal(sha256Hex(got.body), sha256Hex(bytes));
  assert.ok(got.body.equals(bytes), "the same bytes");
  await released();
  assert.equal((await getFrom(json.download.url, secret)).status, 404);

  // A relay too old to name its port: refused, nothing issued or held.
  e.seams.oldRelay = true;
  const refused = await call();
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), DOWNLOAD_RELAY_TOO_OLD);
  await released();
  e.seams.oldRelay = false;

  // Every record shows only the fixed path; nothing holds the secret or id.
  const records = e.gateway.requests!.since("A", undefined, 0, 1000).records;
  const transfers = records.filter((record) =>
    record.path.startsWith("/mcp-transfer"),
  );
  assert.equal(transfers.length, 2);
  for (const record of transfers) assert.equal(record.path, "/mcp-transfer");
  assert.ok(
    e.lines.includes("mcp-transfer relay served"),
    e.lines.filter((line) => line.startsWith("mcp-transfer")).join("\n"),
  );
  const all = [...e.lines, JSON.stringify(records)].join("\n");
  for (const sentinel of [secret, id])
    assert.ok(!all.includes(sentinel), `a line or record holds ${sentinel}`);
  for (const file of [...filesUnder(e.stateDir), ...filesUnder(a1.dir)]) {
    if (file.endsWith(".sock")) continue;
    const text = readFileSync(file, "latin1");
    for (const sentinel of [secret, id])
      assert.ok(!text.includes(sentinel), `${file} holds ${sentinel}`);
  }
}, 60_000);

test("Task-1713 M3: Drive's upload on /mcp through the relay: begin is listed only once its switch is on; a create and a replace reach Drive whole, with what fileName meant", async () => {
  const e = await edgeWith({ googleView: driveView() });
  const a1 = await e.relay("A");
  const token = e.gateway.clients!.registry.setMcpToken(a1.clientId);
  const exposure = e.gateway.clients!.toolExposure;
  // Jira's and Confluence's uploads off for A: only Drive's can admit begin.
  for (const name of ["jira_mutate_issue", "confluence_mutate_page"])
    assert.deepEqual(exposure.set("A", name, "mcp", false), { ok: true });
  const off = (await (await mcpClient(a1.url, token)).listTools()).tools.map(
    (tool) => tool.name,
  );
  // Off by default: neither Drive's upload nor the issuer is listed.
  assert.ok(!off.includes("google_drive_upload"));
  assert.ok(!off.includes("gateway_upload_begin"));
  assert.deepEqual(exposure.set("A", "google_drive_upload", "mcp", true), {
    ok: true,
  });
  const client = await mcpClient(a1.url, token);
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "gateway_upload_begin"));
  const drive = tools.find((tool) => tool.name === "google_drive_upload")!;
  assert.equal(drive.annotations?.readOnlyHint, false);
  const item = (
    drive.inputSchema.properties as {
      items: { items: { properties: Record<string, unknown> } };
    }
  ).items.items;
  assert.deepEqual(Object.keys(item.properties).sort(), [
    "convertTo",
    "fileId",
    "fileName",
    "operation",
    "parentId",
    "sha256",
    "size",
    "sourceUploadRef",
  ]);

  /** Begin and PUT one file; its address. */
  const upload = async (fileName: string, bytes: Buffer) => {
    const begun = await client.callTool({
      name: "gateway_upload_begin",
      arguments: {
        files: [{ fileName, size: bytes.byteLength, sha256: sha256Hex(bytes) }],
      },
    });
    assert.notEqual(begun.isError, true, textOf(begun));
    const [address] = addressesOf(textOf(begun));
    assert.ok(address!.url.startsWith(`${a1.relay.url}/mcp-transfer/`));
    const put = await putTo(address!.url, address!.secret, bytes);
    assert.equal(put.status, 200, put.text);
    assert.equal(put.text, TRANSFER_TEXT.received);
    return address!;
  };
  const refOf = (address: Address) => ({
    sourceUploadRef: address.sourceUploadRef,
    fileName: address.fileName,
    size: address.size,
    sha256: address.sha256,
  });

  // create: report.docx converted into the Google Doc "report".
  const report = binary(90_000, 5);
  const created = await upload("report.docx", report);
  const seen = stubDriveFetch();
  const written = await client.callTool({
    name: "google_drive_upload",
    arguments: {
      items: [
        {
          operation: "create",
          ...refOf(created),
          parentId: DRIVE_FOLDER.id,
          convertTo: "document",
        },
      ],
    },
  });
  assert.notEqual(written.isError, true, textOf(written));
  const createWrites = driveWrites(seen);
  assert.deepEqual(
    createWrites.map((request) => request.method),
    ["POST", "PUT"],
  );
  assert.deepEqual(JSON.parse(createWrites[0]!.body!), {
    name: "report",
    parents: [DRIVE_FOLDER.id],
    mimeType: "application/vnd.google-apps.document",
  });
  assert.equal(createWrites[0]!.authorization, `Bearer ${DRIVE_TOKEN}`);
  assert.equal(createWrites[1]!.authorization, null);
  assert.equal(sha256Hex(createWrites[1]!.bytes!), sha256Hex(report));
  assert.deepEqual(JSON.parse(textOf(written)), {
    status: "uploaded",
    operation: "create",
    file: {
      id: NEW_FILE_ID,
      name: "report",
      mimeType: "application/vnd.google-apps.document",
      webViewLink: NEW_FILE_LINK,
    },
    source: {
      fileName: "report.docx",
      size: report.byteLength,
      sha256: sha256Hex(report),
    },
    note: DRIVE_UPLOAD_NOTE.converted,
  });
  // The claim used the upload: the same refs again are refused unread.
  const again = await client.callTool({
    name: "google_drive_upload",
    arguments: { items: [{ operation: "create", ...refOf(created) }] },
  });
  assert.equal(again.isError, true);
  assert.equal(textOf(again), TRANSFER_UNKNOWN);

  // replace: fileName names the source only; the target keeps its name.
  const pdf = binary(40_000, 9);
  const replaced = await upload("new.pdf", pdf);
  const seenReplace = stubDriveFetch();
  const replacedAnswer = await client.callTool({
    name: "google_drive_upload",
    arguments: {
      items: [
        { operation: "replace", ...refOf(replaced), fileId: DRIVE_TARGET.id },
      ],
    },
  });
  assert.notEqual(replacedAnswer.isError, true, textOf(replacedAnswer));
  const replaceWrites = driveWrites(seenReplace);
  assert.deepEqual(
    replaceWrites.map((request) => request.method),
    ["PATCH", "PUT"],
  );
  assert.deepEqual(JSON.parse(replaceWrites[0]!.body!), {});
  assert.equal(sha256Hex(replaceWrites[1]!.bytes!), sha256Hex(pdf));
  assert.deepEqual(JSON.parse(textOf(replacedAnswer)), {
    status: "uploaded",
    operation: "replace",
    file: {
      id: DRIVE_TARGET.id,
      name: DRIVE_TARGET.name,
      mimeType: DRIVE_TARGET.mimeType,
      webViewLink: DRIVE_TARGET.webViewLink,
    },
    source: {
      fileName: "new.pdf",
      size: pdf.byteLength,
      sha256: sha256Hex(pdf),
    },
    note: DRIVE_UPLOAD_NOTE.replace,
  });

  // No line or record holds the token, the session URI or an address.
  const records = e.gateway.requests!.since("A", undefined, 0, 1000).records;
  const all = [...e.lines, JSON.stringify(records)].join("\n");
  for (const sentinel of [
    DRIVE_TOKEN,
    DRIVE_SESSION_ID,
    created.secret,
    created.id,
    replaced.secret,
    replaced.id,
  ])
    assert.ok(!all.includes(sentinel), `a line or record holds ${sentinel}`);
});

/** One raw mTLS connection to the edge's model port as `relay`'s client. */
async function modelSocket(e: Edge, relay: { dir: string }) {
  // TLS over a TCP socket of its own, which a test can reset.
  const tcp = net.connect(e.gateway.clients!.modelPort, "127.0.0.1");
  tcp.on("error", () => {});
  const socket = tls.connect({
    socket: tcp,
    key: readFileSync(join(relay.dir, "client-key.pem")),
    cert: readFileSync(join(relay.dir, "client-cert.pem")),
    ca: e.gateway.clients!.caPem,
    servername: "localhost",
  });
  open.push({ close: () => socket.destroy() });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  let received = "";
  socket.on("data", (chunk: Buffer) => (received += chunk.toString("latin1")));
  socket.on("error", () => {});
  const started = performance.now();
  const closed = new Promise<number>((resolve) =>
    socket.once("close", () => resolve(performance.now() - started)),
  );
  return { socket, tcp, received: () => received, closed };
}

const rawHead = (lines: string[]) => `${lines.join("\r\n")}\r\n\r\n`;

/** A begin over `/mcp` through the relay: one address for `bytes`. */
async function relayAddress(
  url: string,
  token: string,
  bytes: Buffer,
): Promise<Address> {
  const [address] = addressesOf(
    rpcText(
      await raw(url, {
        headers: {
          authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2025-06-18",
        },
        body: beginCall([{ fileName: "f.bin", bytes }]),
      }),
    ),
  );
  return address!;
}

/** The upload's head on the model port, as the relay forwards it. */
const transferPut = (address: Address, size: number, extra: string[] = []) =>
  rawHead([
    `PUT ${new URL(address.url).pathname} HTTP/1.1`,
    "Host: edge",
    `Authorization: Bearer ${address.secret}`,
    `Content-Length: ${size}`,
    ...extra,
  ]);

/** `/mcp`'s initialize on the model port, asking for 100. */
const mcpInit = (token: string) =>
  rawHead([
    "POST /mcp HTTP/1.1",
    "Host: edge",
    `Authorization: Bearer ${token}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    "Expect: 100-continue",
    `Content-Length: ${Buffer.byteLength(INIT)}`,
  ]);

/** `address`'s upload as one `jira_mutate_issue` item, over `client`'s `/mcp`. */
const writeUpload = (client: Client, address: Address) =>
  client.callTool({
    name: "jira_mutate_issue",
    arguments: {
      items: [
        {
          operation: "uploadAttachment",
          issue: "TW-1",
          sourceUploadRef: address.sourceUploadRef,
          fileName: address.fileName,
          size: address.size,
          sha256: address.sha256,
        },
      ],
    },
  });

/** The `mcp-transfer` outcome lines logged since `from`. */
const transferLines = (e: Edge, from: number) =>
  e.lines.slice(from).filter((line) => line.startsWith("mcp-transfer "));

/**
 * What an upload whose body never verifiably ended leaves, the same on both
 * runtimes (Task-1470 F007): within about a second nothing is held or
 * reserved; its ref is refused as unknown before any credential read or Jira
 * request; its address is gone.
 */
async function assertDiscarded(
  e: Edge,
  relay: { url: string; token: string },
  address: Address,
  bytes: Buffer,
  from: number,
  name: string,
) {
  await vi.waitFor(
    () => {
      assert.deepEqual(e.seams.transferHeld(), { uploads: 0, scopes: 0 }, name);
      assert.equal(e.seams.fileBudget.reserved, 0, name);
    },
    { timeout: 1_000, interval: 20 },
  );
  assert.deepEqual(
    transferLines(e, from),
    ["mcp-transfer relay aborted"],
    name,
  );
  const reads = e.seams.signals.length;
  const seen = stubJiraFetch();
  const refused = await writeUpload(
    await mcpClient(relay.url, relay.token),
    address,
  );
  assert.equal(refused.isError, true, name);
  assert.ok(
    textOf(refused).includes(TRANSFER_UNKNOWN),
    `${name}: ${textOf(refused)}`,
  );
  assert.equal(e.seams.signals.length, reads, `${name}: a credential was read`);
  assert.deepEqual(seen, [], `${name}: Jira was called`);
  assert.equal(
    (await putTo(address.url, address.secret, bytes)).status,
    404,
    `${name}: the address is still there`,
  );
}

/**
 * A sealed upload's write: Jira gets exactly the verified bytes, after a
 * credential read, and both holds then release everything.
 */
async function assertWrittenWhole(
  e: Edge,
  relay: { url: string; token: string },
  address: Address,
  bytes: Buffer,
  name: string,
) {
  const reads = e.seams.signals.length;
  const seen = stubJiraFetch((request) => fakeJiraAnswer(request));
  const written = await writeUpload(
    await mcpClient(relay.url, relay.token),
    address,
  );
  assert.notEqual(written.isError, true, `${name}: ${textOf(written)}`);
  assert.deepEqual(
    seen
      .filter((request) => request.upload)
      .map((request) => [
        request.upload!.bytes.byteLength,
        sha256Hex(request.upload!.bytes),
      ]),
    [[bytes.byteLength, sha256Hex(bytes)]],
    name,
  );
  assert.ok(e.seams.signals.length > reads, `${name}: no credential read`);
  await vi.waitFor(() => {
    assert.deepEqual(e.seams.transferHeld(), { uploads: 0, scopes: 0 }, name);
    assert.equal(e.seams.fileBudget.reserved, 0, name);
  });
}

test("F010: the model port's alternative expectation event honours the transfer socket guard", async () => {
  const servers = vi.spyOn(http, "createServer");
  const e = await edgeWith({});
  const parsers = servers.mock.results
    .map((result) => result.value as http.Server)
    .filter((server) => !server.listening);
  servers.mockRestore();
  assert.equal(parsers.length, 1);
  const parser = parsers[0]!;
  const enrolled = await e.relay("A");
  const peer = new Promise<net.Socket>((resolve) =>
    parser.once("connection", resolve),
  );
  await modelSocket(e, enrolled);
  const socket = await peer;
  const calls = e.seams.githubPorts.length;
  const records = () =>
    e.gateway.requests!.since("A", undefined, 0, 1000).records;
  const before = records();
  assertTransferExpectationGuard(
    parser,
    socket,
    e.gateway.clients!.heldByTransfer,
  );
  assert.equal(e.seams.githubPorts.length, calls);
  assert.deepEqual(records(), before);
});

test.each(["ordinary", "transfer"])(
  "F010: the model port refuses a complete %s request with an unsupported expectation",
  async (target) => {
    const { e, a1, tokens } = await twoUsers();
    const bytes = Buffer.from("{}");
    const address = await relayAddress(a1.url, tokens.a1, bytes);
    const calls = e.seams.githubPorts.length;
    const records = () =>
      e.gateway.requests!.since("A", undefined, 0, 1000).records;
    const before = records();
    const from = e.lines.length;
    const model = await modelSocket(e, a1);
    const expect = "Expect: unsupported";
    const [headers, body] =
      target === "transfer"
        ? [transferPut(address, bytes.length, [expect]), bytes]
        : [
            mcpInit(tokens.a1).replace("Expect: 100-continue", expect),
            Buffer.from(INIT),
          ];
    model.socket.write(Buffer.concat([Buffer.from(headers), body]));
    await assertClosingExpectationRefusal(model.closed, model.received);
    assert.equal(e.seams.githubPorts.length, calls);
    assert.deepEqual(records(), before);
    assert.deepEqual(transferLines(e, from), []);

    const accepted = await modelSocket(e, a1);
    accepted.socket.write(
      Buffer.concat([
        Buffer.from(
          transferPut(address, bytes.length, ["Expect: 100-continue"]),
        ),
        bytes,
      ]),
    );
    await vi.waitFor(() =>
      assert.ok(accepted.received().endsWith(TRANSFER_TEXT.received)),
    );
    assert.deepEqual(accepted.received().match(/^HTTP\/1\.1 \d{3}/gm), [
      "HTTP/1.1 100",
      "HTTP/1.1 200",
    ]);
    assert.deepEqual(transferLines(e, from), ["mcp-transfer relay sealed"]);
  },
);

test("Task-1470 AC4: on the model port, a request pipelined after an upload is not dispatched; closed with the transfer", async () => {
  const { e, a1, tokens } = await twoUsers();
  const bytes = binary(4096);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const mcpCalls = e.seams.githubPorts.length;
  const from = e.lines.length;
  const model = await modelSocket(e, a1);
  // One write: the upload, then `/mcp` with its token, asking for 100.
  model.socket.write(
    Buffer.concat([
      Buffer.from(transferPut(address, bytes.byteLength)),
      bytes,
      Buffer.from(mcpInit(tokens.a1)),
    ]),
  );
  await model.closed;
  const received = model.received();
  assert.equal(e.seams.githubPorts.length, mcpCalls, "the /mcp never ran");
  if (process.versions.bun) {
    // Bun 1.4.2's unlistened parser destroys a pipelined model-port socket
    // before the transfer reply (docs/deployment.md). If a later Bun serves
    // the pipeline, this pin fails and must be replaced with the Node
    // assertions below. The upload must still never seal.
    assert.equal(
      received,
      "",
      "the parser ends the connection without a reply",
    );
    await assertDiscarded(
      e,
      { url: a1.url, token: tokens.a1 },
      address,
      bytes,
      from,
      "pipelined",
    );
  } else {
    assert.deepEqual(received.match(/^HTTP\/1\.1 \d{3}/gm), ["HTTP/1.1 200"]);
    assert.doesNotMatch(received, /100 Continue/);
  }
});

test("Task-1470 F007: on the model port, a connection that dies before the body ends discards the upload at once, on both runtimes", async () => {
  const { e, a1, tokens } = await twoUsers();
  const bytes = binary(64 * 1024);
  const cases: {
    name: string;
    body: Buffer;
    die: (model: Awaited<ReturnType<typeof modelSocket>>) => void;
  }[] = [
    {
      name: "client destroy mid-body",
      body: bytes.subarray(0, bytes.byteLength / 2),
      die: (model) => model.socket.destroy(),
    },
    {
      name: "client reset mid-body",
      body: bytes.subarray(0, bytes.byteLength / 2),
      die: (model) => model.tcp.resetAndDestroy(),
    },
    {
      name: "client destroy after the take, before any body byte",
      body: Buffer.alloc(0),
      die: (model) => model.socket.destroy(),
    },
  ];
  for (const { name, body, die } of cases) {
    const address = await relayAddress(a1.url, tokens.a1, bytes);
    const from = e.lines.length;
    const model = await modelSocket(e, a1);
    model.socket.write(
      Buffer.concat([
        Buffer.from(transferPut(address, bytes.byteLength)),
        body,
      ]),
    );
    // Long enough for the edge to admit, take and read what was sent.
    await delay(150);
    assert.deepEqual(transferLines(e, from), [], `${name}: settled early`);
    die(model);
    await model.closed;
    assert.equal(model.received(), "", name);
    await assertDiscarded(
      e,
      { url: a1.url, token: tokens.a1 },
      address,
      bytes,
      from,
      name,
    );
  }
});

test("Task-1470 F007: on the model port, the model body deadline ends a stalled upload and discards it at once, on both runtimes", async () => {
  const deadlines = { headersMs: 60_000, requestMs: 1_000, idleMs: 5_000 };
  const { e, a1, tokens } = await twoUsers(undefined, deadlines);
  const bytes = binary(64 * 1024);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const from = e.lines.length;
  const model = await modelSocket(e, a1);
  model.socket.write(
    Buffer.concat([
      Buffer.from(transferPut(address, bytes.byteLength)),
      bytes.subarray(0, bytes.byteLength / 2),
    ]),
  );
  // The client stays open and silent: only the edge's own timer ends this.
  const closedAfter = await model.closed;
  assert.ok(
    closedAfter >= deadlines.requestMs - 100 &&
      closedAfter <= deadlines.requestMs + 1_500,
    `closed after ${closedAfter} ms`,
  );
  assert.equal(model.received(), "");
  await assertDiscarded(
    e,
    { url: a1.url, token: tokens.a1 },
    address,
    bytes,
    from,
    "body deadline",
  );
});

test("Task-1470 F007: on the model port, a whole body keeps its verified bytes whatever the connection does next, on both runtimes", async () => {
  const { e, a1, tokens } = await twoUsers();
  const relay = { url: a1.url, token: tokens.a1 };
  const bytes = binary(64 * 1024);
  const head = (address: Address) =>
    Buffer.from(transferPut(address, bytes.byteLength));
  const replied = (model: Awaited<ReturnType<typeof modelSocket>>) =>
    vi.waitFor(() =>
      assert.ok(model.received().endsWith(TRANSFER_TEXT.received)),
    );
  // Each must seal: the body's end was read before anything else happened.
  const sealing: {
    name: string;
    send: (
      model: Awaited<ReturnType<typeof modelSocket>>,
      address: Address,
    ) => Promise<void>;
  }[] = [
    {
      name: "destroyed after its reply",
      send: async (model, address) => {
        model.socket.write(Buffer.concat([head(address), bytes]));
        await replied(model);
        model.socket.destroy();
      },
    },
    {
      name: "the body in three writes, 20 ms apart",
      send: async (model, address) => {
        model.socket.write(head(address));
        for (const part of [0, 1, 2]) {
          await delay(20);
          model.socket.write(
            bytes.subarray(
              (part * bytes.byteLength) / 4,
              part === 2 ? undefined : ((part + 1) * bytes.byteLength) / 4,
            ),
          );
        }
        await replied(model);
      },
    },
  ];
  for (const { name, send } of sealing) {
    const address = await relayAddress(a1.url, tokens.a1, bytes);
    const from = e.lines.length;
    const model = await modelSocket(e, a1);
    await send(model, address);
    assert.match(model.received(), /^HTTP\/1\.1 200 /, name);
    assert.deepEqual(
      transferLines(e, from),
      ["mcp-transfer relay sealed"],
      name,
    );
    model.socket.destroy();
    await assertWrittenWhole(e, relay, address, bytes, name);
  }
  // The body's end and the connection's end arrive together: either outcome
  // is allowed, but a sealed upload always holds exactly the verified bytes.
  const racing: {
    name: string;
    end: (model: Awaited<ReturnType<typeof modelSocket>>) => void;
  }[] = [
    { name: "then a half-close at once", end: (model) => model.socket.end() },
    { name: "then a destroy at once", end: (model) => model.socket.destroy() },
  ];
  for (const { name, end } of racing) {
    const address = await relayAddress(a1.url, tokens.a1, bytes);
    const from = e.lines.length;
    const model = await modelSocket(e, a1);
    // At once once the whole upload has left this process.
    model.socket.write(Buffer.concat([head(address), bytes]), () => end(model));
    await model.closed;
    await vi.waitFor(() => assert.equal(transferLines(e, from).length, 1));
    const [line] = transferLines(e, from);
    if (line === "mcp-transfer relay sealed")
      await assertWrittenWhole(e, relay, address, bytes, name);
    else await assertDiscarded(e, relay, address, bytes, from, name);
  }
});

test("Task-1470 AC4: on the model port, a request after a finished upload's reply is destroyed before dispatch, on both runtimes", async () => {
  // Production deadlines: a close well inside them is the done rule's.
  const { e, a1, tokens } = await twoUsers();
  const bytes = binary(4096);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const mcpCalls = e.seams.githubPorts.length;
  const model = await modelSocket(e, a1);
  model.socket.write(
    Buffer.concat([Buffer.from(transferPut(address, bytes.byteLength)), bytes]),
  );
  await vi.waitFor(() =>
    assert.ok(model.received().endsWith(TRANSFER_TEXT.received)),
  );
  const sentAt = performance.now();
  // Node closes on the reply's `connection: close` by itself; Bun 1.4.2 can
  // leave the socket open, and then this request reaches the done rule.
  model.socket.write(mcpInit(tokens.a1));
  model.socket.write(INIT);
  await model.closed;
  const closedAfter = performance.now() - sentAt;
  assert.ok(closedAfter < 1_000, `closed ${closedAfter} ms after the request`);
  const received = model.received();
  assert.deepEqual(received.match(/HTTP\/1\.1 \d{3}/g), ["HTTP/1.1 200"]);
  assert.doesNotMatch(received, /100 Continue/);
  assert.equal(e.seams.githubPorts.length, mcpCalls, "the /mcp never ran");
  await assertWrittenWhole(
    e,
    { url: a1.url, token: tokens.a1 },
    address,
    bytes,
    "done socket",
  );
});

test("Task-1470 AC4: on the model port, a silent socket after a finished upload closes at the model idle deadline, on both runtimes", async () => {
  const deadlines = { headersMs: 1_500, requestMs: 300_000, idleMs: 700 };
  const { e, a1, tokens } = await twoUsers(undefined, deadlines);
  const bytes = binary(4096);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const model = await modelSocket(e, a1);
  model.socket.write(
    Buffer.concat([Buffer.from(transferPut(address, bytes.byteLength)), bytes]),
  );
  await vi.waitFor(() =>
    assert.ok(model.received().endsWith(TRANSFER_TEXT.received)),
  );
  const repliedAt = performance.now();
  // The client sends nothing more and never closes.
  await model.closed;
  const closedAfter = performance.now() - repliedAt;
  assert.ok(
    closedAfter <= deadlines.headersMs + 1_000,
    `closed ${closedAfter} ms after the reply`,
  );
  assert.deepEqual(model.received().match(/HTTP\/1\.1 \d{3}/g), [
    "HTTP/1.1 200",
  ]);
});

test("Task-1470 AC4: on the model port, a CONNECT pipelined after an upload is not dispatched; closed with the transfer", async () => {
  const { e, a1, tokens } = await twoUsers();
  const bytes = binary(4096);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const model = await modelSocket(e, a1);
  // One write: the upload, then a CONNECT, which Node hands to its own
  // `connect` event rather than `request`.
  model.socket.write(
    Buffer.concat([
      Buffer.from(transferPut(address, bytes.byteLength)),
      bytes,
      Buffer.from(
        rawHead([
          "CONNECT example.test:443 HTTP/1.1",
          "Host: example.test:443",
        ]),
      ),
    ]),
  );
  await model.closed;
  const received = model.received();
  assert.deepEqual(received.match(/HTTP\/1\.1 \d{3}/g), ["HTTP/1.1 200"]);
  assert.ok(received.endsWith(TRANSFER_TEXT.received), received);
  // The CONNECT reached neither admission's records nor the method floor.
  const records = e.gateway.requests!.since("A", undefined, 0, 1000).records;
  assert.deepEqual(
    records.filter((record) => record.method === "CONNECT"),
    [],
  );
  assert.equal(
    records.filter((record) => record.path === "/mcp-transfer").length,
    1,
  );
});

test("Task-1470 AC4/D11: an upload refused before its gate (a replayed relay id, the registry unreadable) says connection: close, reads no body, dispatches nothing after it and closes; the address stays usable", async () => {
  const { e, a1, tokens } = await twoUsers();
  const bytes = binary(4096);
  const address = await relayAddress(a1.url, tokens.a1, bytes);
  const mcpCalls = e.seams.githubPorts.length;
  const boot = randomBytes(16).toString("hex");
  let sequence = 0;
  /**
   * A model socket that has had one answered request, so the edge admitted
   * it at the handshake; with a relay id, the edge has now seen that id.
   */
  const primed = async (rid?: string) => {
    const model = await modelSocket(e, a1);
    model.socket.write(
      rawHead(["GET /unknown HTTP/1.1", "Host: edge", ...(rid ? [rid] : [])]),
    );
    await vi.waitFor(() => {
      const text = model.received();
      const head = /^HTTP\/1\.1 \d{3}[\s\S]*?\r\n\r\n/.exec(text);
      assert.ok(head);
      const length = /\r\ncontent-length: (\d+)\r\n/i.exec(head[0]);
      assert.equal(text.length, head[0].length + Number(length?.[1] ?? 0));
    });
    assert.doesNotMatch(model.received(), /\r\nconnection: close\r\n/i);
    const primedLength = model.received().length;
    return { ...model, after: () => model.received().slice(primedLength) };
  };
  const replayedRid = () => `x-pandeck-relay-id: ${boot}:${++sequence}`;
  const cases: { name: string; status: RegExp; breakRegistry?: true }[] = [
    { name: "replayed relay id", status: /^HTTP\/1\.1 409 / },
    {
      name: "registry unreadable",
      status: /^HTTP\/1\.1 503 /,
      breakRegistry: true,
    },
  ];
  for (const { name, status, breakRegistry } of cases) {
    const unreadRid = breakRegistry ? [] : [replayedRid()];
    const pipelinedRid = breakRegistry ? [] : [replayedRid()];
    const unread = await primed(unreadRid[0]);
    const pipelined = await primed(pipelinedRid[0]);
    const file = join(e.stateDir, "clients.json");
    const good = readFileSync(file, "utf8");
    if (breakRegistry) writeFileSync(file, "temporarily invalid JSON");
    try {
      // Asks for 100 and sends no body: refused unread, then closed.
      unread.socket.write(
        transferPut(address, bytes.byteLength, [
          ...unreadRid,
          "Expect: 100-continue",
        ]),
      );
      // The whole upload, then `/mcp`: only the refusal answers.
      pipelined.socket.write(
        Buffer.concat([
          Buffer.from(transferPut(address, bytes.byteLength, pipelinedRid)),
          bytes,
          Buffer.from(mcpInit(tokens.a1)),
        ]),
      );
      const [unreadClosed] = await Promise.all([
        unread.closed,
        pipelined.closed,
      ]);
      assert.ok(
        unreadClosed < 3_000,
        `${name}: closed after ${unreadClosed} ms`,
      );
    } finally {
      writeFileSync(file, good);
    }
    for (const model of [unread, pipelined]) {
      // After the priming answer: the refusal, and nothing more.
      const text = model.after();
      assert.match(text, status, name);
      assert.match(text, /\r\nconnection: close\r\n/i, name);
      assert.doesNotMatch(text, /100 Continue/, name);
      assert.equal(text.match(/HTTP\/1\.1 \d{3}/g)?.length, 1, name);
    }
  }
  assert.equal(e.seams.githubPorts.length, mcpCalls, "the /mcp never ran");
  // Nothing was taken: the same address still takes the upload.
  const put = await putTo(address.url, address.secret, bytes);
  assert.equal(put.status, 200, put.text);
});

/** An edge with one direct grant, behind a stand-in for the page's dispatch. */
async function directGrant() {
  const e = await edgeWith({ approvalOrigin: "https://gateway.test" });
  const listener = e.gateway.clients!;
  const minted = listener.mcpGrants.create({
    userId: "A",
    clientId: "harness",
    clientName: "Harness",
    scopes: ["jira:write"],
  });
  assert.notEqual(minted, "limit_reached");
  const grantId = (minted as Exclude<typeof minted, "limit_reached">).grant.id;
  // `/mcp` and its addresses go to the listener, as `gatewayEdge.ts` routes
  // the page's.
  const server = http.createServer((req, res) => {
    if (listener.heldByTransfer(req)) return;
    if (req.url?.startsWith("/mcp-transfer/"))
      return listener.handleGrantTransfer(req, res, { admitLongBody() {} });
    listener.handleGrantMcp(req, res, { userId: "A", grantId });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const bytes = binary(1000);
  const [address] = addressesOf(
    rpcText(
      await raw(`${origin}/mcp`, {
        headers: { "mcp-protocol-version": "2025-06-18" },
        body: beginCall([{ fileName: "f.bin", bytes }]),
      }),
    ),
  );
  // Direct addresses live at the page's public origin.
  assert.ok(address!.url.startsWith("https://gateway.test/mcp-transfer/"));
  const local = `${origin}${new URL(address!.url).pathname}`;
  return {
    listener,
    grantId,
    put: () => putTo(local, address!.secret, bytes),
  };
}

test("Task-1470 D3: a direct address is admitted only while its grant's scopes and the user's switch offer an upload tool, read at the PUT", async () => {
  const { listener, grantId, put } = await directGrant();
  // The grant's scope narrowed after begin: refused, the address kept.
  assert.ok(listener.mcpGrants.setScopes("A", grantId, ["jira:read"]));
  assert.equal((await put()).status, 403);
  assert.ok(listener.mcpGrants.setScopes("A", grantId, ["jira:write"]));
  // The user's `/mcp` switch off for the one upload tool the grant allows.
  listener.toolExposure.set("A", "jira_mutate_issue", "mcp", false);
  assert.equal((await put()).status, 403);
  listener.toolExposure.set("A", "jira_mutate_issue", "mcp", true);
  const admitted = await put();
  assert.equal(admitted.status, 200, admitted.text);
});

test("Task-1470 D3: a direct address whose grant was revoked after begin is refused", async () => {
  const { listener, grantId, put } = await directGrant();
  assert.ok(listener.mcpGrants.revoke("A", grantId));
  assert.equal((await put()).status, 403);
});
