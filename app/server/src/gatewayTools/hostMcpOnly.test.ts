/**
 * The `mcpOnly` marker (Task-1551 B1 V1): an `/mcp`-only tool is in `/mcp`'s
 * listing and runs there, and the client link neither lists it nor knows
 * its name, whatever the caller's policy says. Every client entry (`call`,
 * `callForClient`, `prepare`, `apply`) answers "No such tool." with zero
 * credential reads, logged as an unknown name. The host refuses at
 * construction a marker the client link would need. Every value is fake.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import type { SlackToolDescriptor, ToolDescriptor } from "./descriptor.ts";
import { createEdgeTools } from "./index.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

const NO_SUCH = {
  ok: false,
  code: "unknown_tool",
  message: "No such tool.",
} as const;

function counted(): ToolCaller & { reads: number } {
  const caller = {
    clientId: "client-1",
    reads: 0,
    // The policy offers everything: the marker decides, not the policy.
    exposed: () => true,
    credential: (): Promise<CredentialOutcome> => {
      caller.reads += 1;
      return Promise.resolve({ ok: true, credential: "token" });
    },
    githubPat: (): Promise<CredentialOutcome> => {
      caller.reads += 1;
      return Promise.resolve({ ok: false, absent: true });
    },
  };
  return caller;
}

const slack = (
  name: string,
  effect: "read" | "write",
  extra: Partial<SlackToolDescriptor> = {},
): SlackToolDescriptor => ({
  name,
  integration: "slack",
  effect,
  actionKey: `slack:${effect}`,
  description: `${name} fixture.`,
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  execute: () => Promise.resolve({ ran: name }),
  ...extra,
});

const FIXTURES: ToolDescriptor[] = [
  slack("both_read", "read"),
  slack("mcp_read", "read", { mcpOnly: true }),
  slack("mcp_write", "write", { mcpOnly: true }),
];

function hostOf() {
  const lines: string[] = [];
  const host = createToolHost(FIXTURES, { log: (line) => lines.push(line) });
  return { host, lines };
}

test("an mcp-only read and write are on /mcp's listing and absent from the client link's", () => {
  const { host } = hostOf();
  assert.deepEqual(
    host.list(() => true).map((tool) => tool.name),
    ["both_read"],
  );
  assert.deepEqual(
    host.mcpList(() => true).map((tool) => [tool.name, tool.effect]),
    [
      ["both_read", "read"],
      ["mcp_read", "read"],
      ["mcp_write", "write"],
    ],
  );
  assert.deepEqual(host.mcpNames(), ["both_read", "mcp_read", "mcp_write"]);
  assert.deepEqual(host.clientOnlyNames(), []);
});

test("every client entry answers No such tool. for an mcp-only name before any credential read, whatever the policy says", async () => {
  const { host, lines } = hostOf();
  const caller = counted();
  for (const name of ["mcp_read", "mcp_write"]) {
    assert.deepEqual(await host.call(name, {}, caller), NO_SUCH, name);
    assert.deepEqual(await host.callForClient(name, {}, caller), NO_SUCH);
    assert.deepEqual(await host.prepare(name, {}, caller), NO_SUCH);
    assert.deepEqual(await host.apply(name, {} as never, caller), {
      ...NO_SUCH,
      effects: "none",
    });
  }
  // Also with the policy turning it off: unknown, never "turned off".
  const off = { ...counted(), exposed: () => false };
  assert.deepEqual(await host.call("mcp_read", {}, off), NO_SUCH);
  assert.deepEqual(await host.callForClient("mcp_write", {}, off), NO_SUCH);
  assert.equal(caller.reads, 0);
  assert.equal(off.reads, 0);
  // Logged like any unknown name: no tool name from the request.
  assert.equal(lines.length, 10);
  for (const line of lines)
    assert.match(
      line,
      /^tool \(unknown\)( prepare| apply)? client client-1 unknown_tool \d+ms$/,
    );
});

test("/mcp runs an mcp-only read and write in one call", async () => {
  const { host } = hostOf();
  const caller = counted();
  assert.deepEqual(await host.mcpCall("mcp_read", {}, caller), {
    ok: true,
    text: '{"ran":"mcp_read"}',
  });
  assert.deepEqual(await host.mcpCall("mcp_write", {}, caller), {
    ok: true,
    text: '{"ran":"mcp_write"}',
  });
});

test("construction refuses mcpOnly with clientOnly, a file or phases", () => {
  assert.throws(
    () =>
      createToolHost([slack("x", "read", { mcpOnly: true, clientOnly: true })]),
    /^Error: mcp-only tool x: an mcp-only tool is not client-only$/,
  );
  assert.throws(
    () =>
      createToolHost([
        slack("x", "read", {
          mcpOnly: true,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { maxBytes: { type: "number" } },
          },
          file: { limitParam: "maxBytes", defaultBytes: 1, maxBytes: 2 },
        }),
      ]),
    /^Error: mcp-only tool x: an mcp-only tool has no file$/,
  );
  const atlassian = EDGE_TOOLS.find(
    (tool) => tool.integration === "atlassian" && tool.phases,
  )!;
  assert.throws(
    () => createToolHost([{ ...atlassian, mcpOnly: true }]),
    new RegExp(
      `^Error: mcp-only tool ${atlassian.name}: an mcp-only tool has no phases$`,
    ),
  );
});

test("the edge's MCP-only GitHub tools never reach any client entry point", async () => {
  const host = createEdgeTools({ log: () => {} }).host;
  const mcpOnly = EDGE_TOOLS.filter((tool) => tool.mcpOnly);
  assert.deepEqual(
    mcpOnly.map((tool) => [tool.name, tool.effect]),
    [
      ["github_get_ref_checks", "read"],
      ["github_mutate_issue", "write"],
      ["github_rerun_actions_run", "write"],
      ["github_delete_branch", "write"],
      // Task-1630: the eight pull-request writes.
      ["github_create_pull_request", "write"],
      ["github_edit_pull_request", "write"],
      ["github_ready_pull_request", "write"],
      ["github_review_pull_request", "write"],
      ["github_comment_pull_request", "write"],
      ["github_resolve_review_thread", "write"],
      ["github_assign_pull_request", "write"],
      ["github_close_pull_request", "write"],
    ],
  );
  const client = new Set(host.list(() => true).map((tool) => tool.name));
  const caller = counted();
  const direct = createToolHost(EDGE_TOOLS, { log: () => {} });
  for (const { name } of mcpOnly) {
    assert.ok(!client.has(name), name);
    assert.deepEqual(await direct.call(name, {}, caller), NO_SUCH);
    assert.deepEqual(await host.callForClient(name, {}, caller), NO_SUCH);
    assert.deepEqual(await host.prepare(name, {}, caller), NO_SUCH);
    assert.deepEqual(await host.apply(name, {} as never, caller), {
      ...NO_SUCH,
      effects: "none",
    });
  }
  assert.equal(caller.reads, 0);
});
