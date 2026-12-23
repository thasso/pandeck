/**
 * The tool exposure policy in the host (Task-1551 V2, V3): the caller's
 * `exposed` predicate filters both listings, and every entry refuses an
 * unexposed tool with its channel's fixed text before arguments, uploads
 * and any credential read, logged as `off`. `/mcp` through the real MCP
 * handler: an off tool is absent from `tools/list` and its call answers the
 * `/mcp` text; an unknown name stays "No such tool.". Every value is fake.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "vitest";
import type { CredentialOutcome } from "./toolCredential.ts";
import { createEdgeTools } from "./index.ts";
import type { ToolCaller } from "./host.ts";
import type { UploadScope } from "./uploads.ts";

// Pinned as literals: the texts the user sees.
const PANDECK_OFF = "This tool is turned off for Pandeck on the gateway page.";
const MCP_OFF = "This tool is turned off for /mcp on the gateway page.";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});

function counted(off: readonly string[]): ToolCaller & { reads: number } {
  const caller = {
    clientId: "client-1",
    reads: 0,
    exposed: (name: string) => !off.includes(name),
    credential: (): Promise<CredentialOutcome> => {
      caller.reads += 1;
      return Promise.resolve({ ok: false, absent: true });
    },
    githubPat: (): Promise<CredentialOutcome> => {
      caller.reads += 1;
      return Promise.resolve({ ok: false, absent: true });
    },
  };
  return caller;
}

function edge() {
  const lines: string[] = [];
  const tools = createEdgeTools({ log: (line) => lines.push(line) });
  return { tools, host: tools.host, lines };
}

const OFF = ["slack_search", "jira_mutate_issue"];

test("both listings drop what the predicate turns off; mcpNames stays the whole admission", () => {
  const { host } = edge();
  const all = host.list(() => true).map((tool) => tool.name);
  const listed = host.list((name) => !OFF.includes(name)).map((t) => t.name);
  assert.deepEqual(
    listed,
    all.filter((name) => !OFF.includes(name)),
  );
  assert.ok(all.includes("slack_search") && all.includes("jira_mutate_issue"));
  const mcp = host.mcpList((name) => !OFF.includes(name)).map((t) => t.name);
  assert.equal(mcp.includes("slack_search"), false);
  assert.equal(mcp.includes("jira_mutate_issue"), false);
  // The admission is the policy's whole view plus the upload issuer, which
  // the policy never sees (Task-1470 D5).
  assert.deepEqual(host.mcpNames(), [
    ...host.mcpList(() => true).map((tool) => tool.name),
    "gateway_upload_begin",
  ]);
  assert.ok(host.mcpNames().includes("slack_search"));
});

test("call, callForClient and mcpCall refuse an off tool before any read, logged off", async () => {
  const { host, lines } = edge();
  const caller = counted(OFF);
  const pandeck = { ok: false, code: "tool_error", message: PANDECK_OFF };
  // Arguments are not checked first: an off tool with bad ones is still off.
  assert.deepEqual(
    await host.call("slack_search", { nope: 1 }, caller),
    pandeck,
  );
  assert.deepEqual(
    await host.callForClient("slack_search", { query: "x" }, caller),
    pandeck,
  );
  // An off write is off, not the two-phase refusal.
  assert.deepEqual(
    await host.callForClient("jira_mutate_issue", { items: [] }, caller),
    pandeck,
  );
  assert.deepEqual(await host.mcpCall("slack_search", {}, caller), {
    ok: false,
    code: "tool_error",
    message: MCP_OFF,
  });
  assert.deepEqual(await host.mcpCall("jira_mutate_issue", {}, caller), {
    ok: false,
    code: "tool_error",
    message: MCP_OFF,
  });
  assert.equal(caller.reads, 0);
  for (const line of lines.filter((l) => l.startsWith("tool ")))
    assert.match(
      line,
      /^tool (slack_search|jira_mutate_issue) client client-1 off \d+ms$/,
    );
  assert.equal(lines.filter((l) => / off \d+ms$/.test(l)).length, 5);

  // An unknown name keeps its own answer.
  assert.deepEqual(await host.call("no_such_tool", {}, caller), {
    ok: false,
    code: "unknown_tool",
    message: "No such tool.",
  });
  // An exposed tool goes on to its credential read.
  const read = await host.call("slack_unread", {}, caller);
  assert.equal(read.ok, false);
  assert.equal(caller.reads, 1);
});

test("prepare and apply refuse an off write before any read; apply says effects none and consumes no upload", async () => {
  const { host, lines } = edge();
  const caller = counted(OFF);
  assert.deepEqual(
    await host.prepare("jira_mutate_issue", { items: [] }, caller),
    { ok: false, code: "tool_error", message: PANDECK_OFF },
  );
  let consumed = 0;
  const scope = {
    consume: () => {
      consumed += 1;
      throw new Error("not consumed");
    },
  } as unknown as UploadScope;
  assert.deepEqual(
    await host.apply(
      "jira_mutate_issue",
      { site: "x.atlassian.net", items: [{}] },
      { ...caller, onSettled: () => {} },
      { upload: { id: "upload-1", scope } },
    ),
    {
      ok: false,
      code: "tool_error",
      message: PANDECK_OFF,
      effects: "none",
    },
  );
  assert.equal(consumed, 0);
  assert.equal(caller.reads, 0);
  assert.ok(
    lines.some((l) =>
      /^tool jira_mutate_issue prepare client client-1 off \d+ms$/.test(l),
    ),
  );
  assert.ok(
    lines.some((l) =>
      /^tool jira_mutate_issue apply client client-1 off \d+ms$/.test(l),
    ),
  );
  // An exposed write prepares as before: its own answer, not the off text.
  const answer = await host.prepare(
    "jira_mutate_issue",
    { items: [] },
    counted([]),
  );
  assert.equal(answer.ok, false);
  assert.notEqual(!answer.ok && answer.message, PANDECK_OFF);
});

async function serveMcp(off: readonly string[]) {
  const { tools } = edge();
  const caller = counted(off);
  const server = http.createServer((req, res) =>
    tools.handleMcp(req, res, caller),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const rpc = async (method: string, params: object) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await response.text();
    const data = text.startsWith("event:")
      ? text
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice("data: ".length)
      : text;
    return JSON.parse(data) as { result: Record<string, unknown> };
  };
  return { caller, rpc };
}

test("/mcp: an off read and an off write are absent from tools/list and refused with the /mcp text, unread", async () => {
  const { caller, rpc } = await serveMcp(OFF);
  const listed = (await rpc("tools/list", {})).result.tools as {
    name: string;
  }[];
  const names = listed.map((tool) => tool.name);
  assert.equal(names.includes("slack_search"), false);
  assert.equal(names.includes("jira_mutate_issue"), false);
  assert.ok(names.includes("slack_unread"));
  for (const name of OFF)
    assert.deepEqual(
      (await rpc("tools/call", { name, arguments: {} })).result,
      { content: [{ type: "text", text: MCP_OFF }], isError: true },
    );
  assert.deepEqual(
    (await rpc("tools/call", { name: "no_such_tool", arguments: {} })).result,
    { content: [{ type: "text", text: "No such tool." }], isError: true },
  );
  assert.equal(caller.reads, 0);
});
