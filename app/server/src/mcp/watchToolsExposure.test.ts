import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sessionStore } from "../db/sessionStore.ts";
import {
  agentToolsFor,
  catalogSearchHintFor,
  eagerToolNamesFor,
} from "../tools/catalog.ts";
import { mcpToolNamesFor } from "./agentToolNames.ts";
import { createSessionToolServer } from "./sessionToolServer.ts";

it("exposes the deferred Watch tools and exact schemas over MCP", async () => {
  const sessionId = randomUUID();
  sessionStore.upsert({
    id: sessionId,
    harness: "claude-sdk",
    agentType: "assistant",
    messageCount: 1,
  });
  const tools = agentToolsFor("assistant");
  const server = createSessionToolServer({
    sessionId,
    harness: "claude-sdk",
    tools: () => tools,
    activeToolNames: () => new Set(tools.map(({ name }) => name)),
    eagerToolNames: () => eagerToolNamesFor("assistant"),
    searchHint: (tool) => catalogSearchHintFor("assistant", tool.name),
    session: () => ({
      sessionId,
      harness: "claude-sdk",
      agentType: "assistant",
    }),
  });
  const client = new Client({ name: "watch-tools-test", version: "0.0.0" });
  const [caller, host] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(caller), server.server.connect(host)]);
    const listed = await client.listTools();
    for (const name of ["watch_read", "watch_manage"]) {
      const entry = listed.tools.find((item) => item.name === name)!;
      expect(entry.inputSchema).toEqual(
        tools.find((item) => item.name === name)?.parameters,
      );
      expect(entry._meta?.["anthropic/alwaysLoad"]).toBeUndefined();
      expect(entry._meta?.["anthropic/searchHint"]).toContain("Jira");
      expect(mcpToolNamesFor("assistant")).toContain(`mcp__pa__${name}`);
      expect(mcpToolNamesFor("workshop")).not.toContain(`mcp__pa__${name}`);
    }
    const read = await client.callTool({ name: "watch_read", arguments: {} });
    expect(read.isError).not.toBe(true);
    expect(read.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          sessionId,
          watches: [],
          count: 0,
          truncated: false,
        }),
      },
    ]);
    const invalid = await client.callTool({
      name: "watch_manage",
      arguments: { request: { operation: "create", owner: "user" } },
    });
    expect(invalid.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
    sessionStore.remove(sessionId);
  }
});
