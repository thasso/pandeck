// @vitest-environment jsdom
/**
 * Direct `/mcp` connections on the gateway page: the consent dialog takes the
 * `#mcp-authorize=` request out of the address, ticks reads, and sends the
 * browser to the harness only after Approve or Deny; the Connected apps card
 * edits a connection's scopes in place and revokes after a confirmation.
 * Every value is fake.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  GatewayUiMcpAuthorization,
  GatewayUiMcpConnections,
} from "@assistant/shared/gatewayUi";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  GatewayMcpAuthorize,
  takeMcpAuthorizeRequest,
} from "./GatewayMcpAuthorize.tsx";
import { GatewayMcpConnections } from "./GatewayMcpConnections.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SCOPES = [
  {
    scope: "jira:read",
    integration: "jira",
    effect: "read" as const,
    tools: ["jira_get_issue"],
  },
  {
    scope: "jira:write",
    integration: "jira",
    effect: "write" as const,
    tools: ["jira_mutate_issue"],
  },
  {
    scope: "slack:read",
    integration: "slack",
    effect: "read" as const,
    tools: ["slack_search"],
  },
];

let root: Root | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  sessionStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root = createRoot(host);
    root.render(node);
  });
  await act(async () => {});
}

const byLabel = (label: string) =>
  document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );

async function click(target: HTMLElement | null | undefined) {
  expect(target).toBeTruthy();
  await act(async () => target!.click());
  await act(async () => {});
}

test("the request leaves the address and waits in sessionStorage", () => {
  window.history.replaceState(null, "", "/#mcp-authorize=abc_DEF-123");
  expect(takeMcpAuthorizeRequest()).toBe("abc_DEF-123");
  expect(window.location.hash).toBe("");
  expect(takeMcpAuthorizeRequest()).toBe("abc_DEF-123");
  window.history.replaceState(null, "", "/#mcp-authorize=not valid!");
  expect(takeMcpAuthorizeRequest()).toBe("abc_DEF-123");
});

test("consent ticks reads, approves the chosen scopes and goes to the harness", async () => {
  sessionStorage.setItem("pandeck-gateway:mcp-authorize", "req");
  const authorization: GatewayUiMcpAuthorization = {
    clientName: "Claude Code",
    callback: "127.0.0.1:53127",
    scopes: SCOPES,
    defaultScopes: ["jira:read", "slack:read"],
  };
  const describe = vi.fn(async () => authorization);
  const decide = vi.fn(async () => "http://127.0.0.1:53127/callback?code=c");
  const navigate = vi.fn();
  await render(
    <GatewayMcpAuthorize
      request="req"
      email="person@example.org"
      userId="u1"
      describe={describe}
      decide={decide}
      navigate={navigate}
      onClose={() => {}}
    />,
  );
  expect(describe).toHaveBeenCalledWith("req");
  expect(document.body.textContent).toContain("Connect Claude Code");
  expect(document.body.textContent).toContain("127.0.0.1:53127");
  expect(decide).not.toHaveBeenCalled();
  await click(byLabel("Jira write (1 tool)"));
  await click(byLabel("Slack read (1 tool)"));
  await click(button("Approve"));
  expect(decide).toHaveBeenCalledWith({
    request: "req",
    userId: "u1",
    approve: true,
    scopes: ["jira:read", "jira:write"],
  });
  expect(navigate).toHaveBeenCalledWith(
    "http://127.0.0.1:53127/callback?code=c",
  );
  expect(sessionStorage.getItem("pandeck-gateway:mcp-authorize")).toBeNull();
});

test("deny answers the harness too", async () => {
  const decide = vi.fn(async () => "http://127.0.0.1:1/cb?error=access_denied");
  const navigate = vi.fn();
  await render(
    <GatewayMcpAuthorize
      request="req"
      email="person@example.org"
      userId="u1"
      describe={async () => ({
        clientName: "x",
        callback: "127.0.0.1:1",
        scopes: SCOPES,
        defaultScopes: [],
      })}
      decide={decide}
      navigate={navigate}
      onClose={() => {}}
    />,
  );
  expect(button("Approve")?.disabled).toBe(true);
  await click(button("Deny"));
  expect(decide).toHaveBeenCalledWith({
    request: "req",
    userId: "u1",
    approve: false,
    scopes: [],
  });
  expect(navigate).toHaveBeenCalled();
});

test("Connected apps edits scopes in place and revokes after confirming", async () => {
  const data: GatewayUiMcpConnections = {
    endpoint: "https://gateway.example.org/mcp",
    scopes: SCOPES,
    grants: [
      {
        id: "mg_000000000000000000000001",
        clientName: "Codex",
        scopes: ["jira:read"],
        createdAt: 1,
        lastUsedAt: 2,
        expiresAt: 3,
      },
    ],
  };
  const setScopes = vi.fn(async () => data);
  const revoke = vi.fn(async () => data);
  await render(
    <GatewayMcpConnections
      connections={{ status: "ready", data }}
      setScopes={setScopes}
      revoke={revoke}
    />,
  );
  expect(
    [...document.querySelectorAll("input")].some(
      (input) => input.value === "https://gateway.example.org/mcp",
    ),
  ).toBe(true);
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenCalledWith("mg_000000000000000000000001", [
    "jira:read",
    "slack:read",
  ]);
  await click(button("Revoke"));
  expect(revoke).not.toHaveBeenCalled();
  const confirm = [
    ...document.querySelectorAll(
      '[role="alertdialog"] button, [role="dialog"] button',
    ),
  ].find((b) => b.textContent?.trim() === "Revoke") as HTMLElement | undefined;
  await click(confirm);
  expect(revoke).toHaveBeenCalledWith("mg_000000000000000000000001");
});

test("no card where the gateway offers no direct connections", async () => {
  await render(
    <GatewayMcpConnections
      connections={{ status: "ready", data: null }}
      setScopes={vi.fn()}
      revoke={vi.fn()}
    />,
  );
  expect(byLabel("Connected apps")).toBeNull();
});

test("a second change starts from the first change's answer, not a stale list", async () => {
  const grant = {
    id: "mg_000000000000000000000002",
    clientName: "pi",
    scopes: ["jira:read", "jira:write"],
    createdAt: 1,
    lastUsedAt: 2,
    expiresAt: 3,
  };
  const listed: GatewayUiMcpConnections = {
    endpoint: "https://gateway.example.org/mcp",
    scopes: SCOPES,
    grants: [grant],
  };
  // The gateway's answer: write removed. The list prop is never refreshed.
  const afterFirst: GatewayUiMcpConnections = {
    ...listed,
    grants: [{ ...grant, scopes: ["jira:read"] }],
  };
  const setScopes = vi
    .fn<(id: string, scopes: string[]) => Promise<GatewayUiMcpConnections>>()
    .mockResolvedValueOnce(afterFirst)
    .mockResolvedValueOnce(afterFirst);
  await render(
    <GatewayMcpConnections
      connections={{ status: "ready", data: listed }}
      setScopes={setScopes}
      revoke={vi.fn()}
    />,
  );
  await click(byLabel("Jira write (1 tool)"));
  expect(setScopes).toHaveBeenLastCalledWith(grant.id, ["jira:read"]);
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenLastCalledWith(grant.id, [
    "jira:read",
    "slack:read",
  ]);
});

test("a list read before a change never replaces the change's answer", async () => {
  const grant = {
    id: "mg_000000000000000000000003",
    clientName: "Codex",
    scopes: ["jira:read", "jira:write"],
    createdAt: 1,
    lastUsedAt: 2,
    expiresAt: 3,
  };
  const before: GatewayUiMcpConnections = {
    endpoint: "https://gateway.example.org/mcp",
    scopes: SCOPES,
    grants: [grant],
  };
  const after: GatewayUiMcpConnections = {
    ...before,
    grants: [{ ...grant, scopes: ["jira:read"] }],
  };
  const setScopes = vi
    .fn<(id: string, scopes: string[]) => Promise<GatewayUiMcpConnections>>()
    .mockResolvedValue(after);
  const card = (data: GatewayUiMcpConnections) => (
    <GatewayMcpConnections
      connections={{ status: "ready", data }}
      setScopes={setScopes}
      revoke={vi.fn()}
    />
  );
  await render(card(before));
  await click(byLabel("Jira write (1 tool)"));
  // A stale read (a copy of the old list) lands after the change.
  await act(async () => root!.render(card({ ...before })));
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenLastCalledWith(grant.id, [
    "jira:read",
    "slack:read",
  ]);
});

test("after a failed change the card takes no edit until a fresh list arrives", async () => {
  const grant = {
    id: "mg_000000000000000000000004",
    clientName: "OpenCode",
    scopes: ["jira:read", "jira:write"],
    createdAt: 1,
    lastUsedAt: 2,
    expiresAt: 3,
  };
  const before: GatewayUiMcpConnections = {
    endpoint: "https://gateway.example.org/mcp",
    scopes: SCOPES,
    grants: [grant],
  };
  const after: GatewayUiMcpConnections = {
    ...before,
    grants: [{ ...grant, scopes: ["jira:read"] }],
  };
  const setScopes = vi
    .fn<(id: string, scopes: string[]) => Promise<GatewayUiMcpConnections>>()
    .mockResolvedValueOnce(after)
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValue(after);
  const card = (data: GatewayUiMcpConnections) => (
    <GatewayMcpConnections
      connections={{ status: "ready", data }}
      setScopes={setScopes}
      revoke={vi.fn()}
    />
  );
  await render(card(before));
  await click(byLabel("Jira write (1 tool)"));
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenCalledTimes(2);
  // Locked: an edit now does nothing, the old list still showing.
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenCalledTimes(2);
  // The list read after the failure arrives: edits start from it.
  await act(async () => root!.render(card({ ...after })));
  await click(byLabel("Slack read (1 tool)"));
  expect(setScopes).toHaveBeenLastCalledWith(grant.id, [
    "jira:read",
    "slack:read",
  ]);
});

test("while waiting for a fresh list, Revoke cannot be confirmed again", async () => {
  const grant = {
    id: "mg_000000000000000000000005",
    clientName: "Claude Code",
    scopes: ["jira:read"],
    createdAt: 1,
    lastUsedAt: 2,
    expiresAt: 3,
  };
  const data: GatewayUiMcpConnections = {
    endpoint: "https://gateway.example.org/mcp",
    scopes: SCOPES,
    grants: [grant],
  };
  const revoke = vi
    .fn<(id: string) => Promise<GatewayUiMcpConnections>>()
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValue({ ...data, grants: [] });
  await render(
    <GatewayMcpConnections
      connections={{ status: "ready", data }}
      setScopes={vi.fn()}
      revoke={revoke}
    />,
  );
  await click(button("Revoke"));
  const confirm = () =>
    [
      ...document.querySelectorAll(
        '[role="alertdialog"] button, [role="dialog"] button',
      ),
    ].find((b) => b.textContent?.trim() === "Revoke") as
      HTMLButtonElement | undefined;
  await click(confirm());
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(confirm()?.disabled).toBe(true);
  await click(confirm());
  expect(revoke).toHaveBeenCalledTimes(1);
});
