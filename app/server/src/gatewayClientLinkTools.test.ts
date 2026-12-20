/**
 * Client mode's tool exposure (Task-1551 V4, V8): the link serves the edge's
 * `tools.changed` by listing again, one listing at a time with at most one
 * more queued; a failed relist keeps the current tools; `localToolsOff` is
 * kept, an older edge's missing one is none; the hidden names are every
 * known tool the latest listing dropped plus the ones turned off. A
 * Pandeck-hosted tool's `github.api` request names its tool to a 1.13 edge
 * only, decided per send on the connection that carries it, across a
 * reconnect too. A stub edge over a Unix socket; every value is fake.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { makeShortSocketDir } from "./test/shortSocketDir.ts";
import type { Payload } from "./workerProtocol/codec.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-client-tools-home-"));
process.env.HOME = home;

const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const remoteTools = await import("./remoteTools.ts");
const { subscribeIntegrationToolChanges } =
  await import("./integrationToolChanges.ts");
const { updateJiraSettings } = await import("./jiraSettings.ts");
const { currentIntegrationToolGates } = await import("./tools/toolPolicy.ts");
const { githubGatewayPatConfig, githubToolConfig } =
  await import("./remoteGithub.ts");
const { githubRequest } = await import("./githubClient.ts");
const { remoteJiraPort } = await import("./remoteJira.ts");
const { keyedGatewayPort } = await import("./remoteKeyedApi.ts");
const { tempoGatewayPort } = await import("./remoteTempo.ts");
const { WorkerConnection, WorkerMethodError } =
  await import("./workerProtocol/connection.ts");
const { socketEndpoint } =
  await import("./workerProtocol/unixSocketTransport.ts");
const {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
  encodeClientMessage,
  encodeGithubApiAnswer,
} = await import("./gateway/clientMethods.ts");

const open: { close(): unknown }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

await updateJiraSettings({ enabled: true });

const tool = (name: string) => ({
  name,
  description: "A stub read tool.",
  inputSchema: { type: "object", properties: {} },
  effect: "read",
  actionKey: "jira:read",
});

type Handler = (payload: Payload) => Promise<Payload>;

/**
 * A stub edge on one socket path; each accepted connection announces the
 * version current at accept time, so a test can make the next dial older.
 */
async function stubEdge(handlers: Record<string, Handler>) {
  const dir = makeShortSocketDir();
  const socketPath = join(dir, "edge.sock");
  const state = {
    version: "gateway-client/1.13",
    connections: [] as InstanceType<typeof WorkerConnection>[],
  };
  const server = net.createServer((socket) => {
    state.connections.push(
      new WorkerConnection(socketEndpoint(socket), {
        protocol: { ...GATEWAY_CLIENT_PROTOCOL, version: state.version },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: () =>
            Promise.resolve(
              encodeClientMessage({ clientId: "c-stub", userId: "u-stub" }),
            ),
          [CLIENT_METHODS.listAccounts]: () =>
            Promise.resolve(encodeClientMessage({ accounts: [] })),
          [CLIENT_METHODS.reconcileWorker]: () =>
            Promise.resolve(encodeClientMessage({ revoked: [] })),
          ...handlers,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  open.push({
    close: async () => {
      for (const connection of state.connections) connection.end("closed");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  });
  return { socketPath, state };
}

function linkTo(socketPath: string, lines: string[] = []) {
  const link = startGatewayClientLink({
    socketPath,
    relayPort: 1,
    log: (line) => lines.push(line),
  });
  open.push(link);
  return link;
}

const pushChanged = (connection: InstanceType<typeof WorkerConnection>) =>
  connection.request(CLIENT_METHODS.toolsChanged, encodeClientMessage({}));

test.each(["gateway-client/1.20", "gateway-client/1.21"])(
  "gates tool card opt-in and answers against peer %s",
  async (version) => {
    const name = "google_calendar_list_events";
    const calls: unknown[] = [];
    const answer = {
      ok: true,
      text: '{"cardShown":true}',
      cardPayload: '{"events":[]}',
    };
    const edge = await stubEdge({
      [CLIENT_METHODS.toolsList]: async () =>
        encodeClientMessage({ tools: [] }),
      [CLIENT_METHODS.toolsCall]: async (payload) => {
        calls.push(payload.json);
        // Deliberately send it even when the caller did not ask.
        return encodeClientMessage(answer);
      },
    });
    edge.state.version = version;
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    const port = remoteTools.remoteToolPort()!;
    const args = { date: "2026-07-06" };
    const signal = new AbortController().signal;
    const plain = { ok: true, text: answer.text };
    assert.deepEqual(await port.call(name, args, signal), plain);
    const requested = await port.call(name, args, signal, {
      cardPayload: true,
    });
    if (version.endsWith(".21")) {
      assert.deepEqual(requested, answer);
      assert.deepEqual(calls, [
        { name, args },
        { name, args, cardPayload: true },
      ]);
    } else {
      assert.deepEqual(requested, plain);
      assert.deepEqual(calls, [
        { name, args },
        { name, args },
      ]);
    }
  },
);

test("tools.changed lists again: dropped tools and turned-off Pandeck tools are hidden, sorted, and reach the gates", async () => {
  let listing: object = {
    tools: [tool("jira_stub_a"), tool("jira_stub_b")],
    localToolsOff: [],
  };
  let lists = 0;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () => {
      lists += 1;
      return Promise.resolve(encodeClientMessage(listing));
    },
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  assert.equal(lists, 1);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), []);
  assert.ok(lines.includes("the gateway speaks gateway-client/1.13"));

  let changes = 0;
  const unsubscribe = subscribeIntegrationToolChanges(() => (changes += 1));
  listing = {
    tools: [tool("jira_stub_a")],
    // Repeated and unknown names are dropped; the rest is sorted.
    localToolsOff: [
      "github_mutate_issue",
      "github_close_pull_request",
      "github_mutate_issue",
      "not_a_pandeck_tool",
    ],
  };
  // The link answers the push at once, with `{}`.
  assert.deepEqual((await pushChanged(edge.state.connections[0]!)).json, {});
  await vi.waitFor(() => assert.equal(lists, 2));
  await vi.waitFor(() =>
    assert.deepEqual(remoteTools.remoteHiddenToolNames(), [
      "github_close_pull_request",
      "github_mutate_issue",
      "jira_stub_b",
    ]),
  );
  assert.deepEqual(currentIntegrationToolGates().gatewayToolsHidden, [
    "github_close_pull_request",
    "github_mutate_issue",
    "jira_stub_b",
  ]);
  assert.ok(changes >= 1);
  assert.equal(remoteTools.remoteToolDispatchable("jira_stub_b"), false);
  assert.ok(
    lines.includes("tools listed again: 1 tool(s), 2 turned off"),
    lines.join("\n"),
  );

  // Reset: offered again, nothing hidden.
  listing = {
    tools: [tool("jira_stub_a"), tool("jira_stub_b")],
    localToolsOff: [],
  };
  await pushChanged(edge.state.connections[0]!);
  await vi.waitFor(() =>
    assert.deepEqual(remoteTools.remoteHiddenToolNames(), []),
  );
  assert.equal(remoteTools.remoteToolDispatchable("jira_stub_b"), true);
  unsubscribe();
});

test("a burst of tools.changed runs one listing in flight and one more after it", async () => {
  let release!: () => void;
  let held: Promise<void> | undefined;
  let lists = 0;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: async () => {
      lists += 1;
      if (held) await held;
      return encodeClientMessage({ tools: [tool("jira_stub_a")] });
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  assert.equal(lists, 1);
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const connection = edge.state.connections[0]!;
  await Promise.all([1, 2, 3, 4, 5].map(() => pushChanged(connection)));
  await vi.waitFor(() => assert.equal(lists, 2));
  // Held: the other four wait as one.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lists, 2);
  release();
  await vi.waitFor(() => assert.equal(lists, 3));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lists, 3);
});

test("a failed relist keeps the current tools and hidden names", async () => {
  let fail = false;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      fail
        ? Promise.reject(new WorkerMethodError("failed", "no"))
        : Promise.resolve(
            encodeClientMessage({
              tools: [tool("jira_stub_a")],
              localToolsOff: ["github_delete_branch"],
            }),
          ),
  });
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), [
    "github_delete_branch",
  ]);
  fail = true;
  await pushChanged(edge.state.connections[0]!);
  await vi.waitFor(() =>
    assert.ok(
      lines.includes("tools.list: failed; keeping the current tools"),
      lines.join("\n"),
    ),
  );
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), [
    "github_delete_branch",
  ]);
  assert.equal(remoteTools.remoteToolDispatchable("jira_stub_a"), true);
});

test("a 1.12 edge sends no localToolsOff: nothing is turned off, and its version is logged", async () => {
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [tool("jira_stub_a")] })),
  });
  edge.state.version = "gateway-client/1.12";
  const lines: string[] = [];
  const link = linkTo(edge.socketPath, lines);
  assert.equal(await link.ready, true);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), []);
  assert.ok(lines.includes("the gateway speaks gateway-client/1.12"));
});

test("github.api names a Pandeck tool only to a 1.13 edge, decided per send across a reconnect (V8)", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [] })),
    [CLIENT_METHODS.githubApi]: (payload) => {
      const request = payload.json as Record<string, unknown>;
      seen.push(request);
      return Promise.resolve(
        encodeGithubApiAnswer({
          status: 200,
          headers: {},
          body:
            request.path === "/user/installations"
              ? JSON.stringify({ installations: [] })
              : "{}",
          login: "octo-user",
        }),
      );
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  // Resolved once, under the 1.13 edge, and used before and after a reconnect.
  const pat = githubGatewayPatConfig();
  assert.ok(pat);
  const tagged = githubToolConfig(pat, "github_mutate_issue");
  // Everything but the request's tool is the config's own.
  assert.equal(tagged.credential, "pat");
  assert.equal(tagged.apiBaseUrl, pat.apiBaseUrl);

  await githubRequest(tagged, "GET", "/repos/acme/one");
  await githubRequest(pat, "GET", "/repos/acme/untagged");
  assert.deepEqual(
    seen
      .filter((r) => String(r.path).startsWith("/repos/"))
      .map((r) => [r.path, r.tool]),
    [
      ["/repos/acme/one", "github_mutate_issue"],
      ["/repos/acme/untagged", undefined],
    ],
  );
  assert.equal(tagged.gateway.login, "octo-user");

  // The edge restarts older (1.12, before the policy): the same config's next
  // request carries no tool.
  edge.state.version = "gateway-client/1.12";
  edge.state.connections[0]!.end("edge restarted");
  await vi.waitFor(() => assert.equal(edge.state.connections.length, 2), {
    timeout: 5_000,
  });
  await vi.waitFor(() => assert.ok(remoteTools.remoteToolsConnected()), {
    timeout: 5_000,
  });
  seen.length = 0;
  await githubRequest(tagged, "GET", "/repos/acme/two");
  const two = seen.find((r) => r.path === "/repos/acme/two");
  assert.ok(two);
  assert.equal(Object.hasOwn(two, "tool"), false);
  assert.equal(two.credential, "pat");

  // And back to 1.13: the tool goes out again.
  edge.state.version = "gateway-client/1.13";
  edge.state.connections[1]!.end("edge restarted");
  await vi.waitFor(() => assert.equal(edge.state.connections.length, 3), {
    timeout: 5_000,
  });
  await vi.waitFor(() => assert.ok(remoteTools.remoteToolsConnected()), {
    timeout: 5_000,
  });
  seen.length = 0;
  await githubRequest(tagged, "GET", "/repos/acme/three");
  assert.equal(
    seen.find((r) => r.path === "/repos/acme/three")?.tool,
    "github_mutate_issue",
  );
}, 20_000);

test("Task-1551 D2: jira.api goes out with every listed tool gone and every Pandeck tool off; it names no tool", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(
        encodeClientMessage({
          tools: [],
          localToolsOff: ["github_mutate_issue", "github_get_ref_checks"],
        }),
      ),
    [CLIENT_METHODS.jiraApi]: (payload) => {
      sent.push(payload.json as Record<string, unknown>);
      return Promise.resolve(
        encodeClientMessage({ ok: true, body: '{"accountId":"user"}' }),
      );
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), [
    "github_get_ref_checks",
    "github_mutate_issue",
  ]);
  const port = remoteJiraPort()!;
  assert.equal(port.available(), true);
  const request = {
    site: "a.atlassian.net",
    method: "GET" as const,
    path: "/rest/api/3/myself",
  };
  assert.deepEqual(await port.call(request, new AbortController().signal), {
    ok: true,
    body: '{"accountId":"user"}',
  });
  assert.deepEqual(sent, [request]);
});

test("Task-1551 D2: keyed.api and tempo.api go out with every listed tool gone and every Pandeck tool off; they name no tool", async () => {
  const sent: Array<[string, Record<string, unknown>]> = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(
        encodeClientMessage({
          tools: [],
          localToolsOff: ["github_mutate_issue", "github_get_ref_checks"],
        }),
      ),
    [CLIENT_METHODS.keyedApi]: (payload) => {
      sent.push(["keyed", payload.json as Record<string, unknown>]);
      return Promise.resolve(
        encodeClientMessage({ ok: true, body: '{"results":[]}' }),
      );
    },
    [CLIENT_METHODS.tempoApi]: (payload) => {
      sent.push(["tempo", payload.json as Record<string, unknown>]);
      return Promise.resolve(
        encodeClientMessage({
          ok: true,
          status: 200,
          body: '{"results":[]}',
          retryAfter: null,
        }),
      );
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  assert.deepEqual(remoteTools.remoteHiddenToolNames(), [
    "github_get_ref_checks",
    "github_mutate_issue",
  ]);
  const keyed = keyedGatewayPort()!;
  const tempo = tempoGatewayPort()!;
  assert.equal(keyed.state(), "ready");
  assert.equal(tempo.state(), "ready");
  const search = {
    service: "brave" as const,
    route: "web.search" as const,
    query: { q: "pandeck" },
  };
  const list = {
    route: "worklogs.list" as const,
    query: { from: "2026-11-01", to: "2026-11-30" },
  };
  assert.deepEqual(await keyed.call(search, new AbortController().signal), {
    ok: true,
    body: '{"results":[]}',
  });
  assert.deepEqual(await tempo.call(list, new AbortController().signal), {
    ok: true,
    status: 200,
    body: '{"results":[]}',
    retryAfter: null,
  });
  assert.deepEqual(sent, [
    ["keyed", search],
    ["tempo", list],
  ]);
});
