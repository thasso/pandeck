import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import {
  createCredentialProfile,
  deleteCredentialProfile,
  patchOpenAiCompatibleEndpoint,
  piAgentDir,
  testOpenAiCompatibleProfile,
} from "../credentialProfiles.ts";
import {
  COMPAT_KEY_A,
  COMPAT_KEY_B,
  fakeCodexStream,
  startEgressObserver,
  startFakeCompatEndpoint,
  startFakeUpstreams,
  startPassThrough,
  type EgressObserver,
  type FakeCompatEndpoint,
  type FakeUpstreams,
  type PassThrough,
  type UpstreamResponder,
} from "../test/gatewayFixtures.ts";
import {
  startGatewayLinkForTests,
  type TestGatewayLink,
} from "../test/gatewayLink.ts";
import type { AgentTool } from "../mcp/tool.ts";
import type { EngineCompatConfig } from "./gatewayPiModelPort.ts";
import {
  piIncompleteStop,
  PiGatewayModelUnavailableError,
  runPiOneShot,
  type PiRegistryModel,
} from "./oneShot.ts";

/** What the one-shot made: its sessions and ports, observed through the real ones. */
const made = vi.hoisted(() => ({
  sessions: [] as {
    options: { modelRuntime?: unknown; model?: { baseUrl?: string } };
    session: { agent: { transport: string } };
  }[],
  ports: [] as { runtime: Promise<unknown>; disposed: number }[],
  compat: {
    profileId: "",
    config: undefined as unknown,
    listeners: new Set<() => void>(),
  },
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: async (
      options: Parameters<typeof actual.createAgentSession>[0],
    ) => {
      const created = await actual.createAgentSession(options);
      made.sessions.push({
        options: options as never,
        session: created.session as never,
      });
      return created;
    },
  };
});
vi.mock("./gatewayPiModelPort.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./gatewayPiModelPort.ts")>();
  return {
    ...actual,
    gatewayPiModelPort: (
      ...args: Parameters<typeof actual.gatewayPiModelPort>
    ) => {
      const port = actual.gatewayPiModelPort(...args);
      const record = { runtime: port.runtime("any"), disposed: 0 };
      made.ports.push(record);
      return {
        ...port,
        routing: port.routing,
        dispose() {
          record.disposed += 1;
          port.dispose();
        },
      };
    },
  };
});
// The server's key-less per-account feed, driven by the test for one account.
vi.mock("./compatProviderFeed.ts", () => ({
  compatProviderFeed: {
    current: (id: string) =>
      id === made.compat.profileId ? made.compat.config : undefined,
    subscribe(id: string, listener: () => void) {
      if (id !== made.compat.profileId) return () => {};
      made.compat.listeners.add(listener);
      return () => made.compat.listeners.delete(listener);
    },
  },
}));

test("a pi turn that did not end with a complete answer is reported", () => {
  // The output limit cuts the answer off: keeping the text as whole would
  // keep a truncated answer.
  assert.equal(piIncompleteStop("length"), "length");
  assert.equal(piIncompleteStop("error"), "error");
  assert.equal(piIncompleteStop("aborted"), "aborted");
  assert.equal(piIncompleteStop("stop"), undefined);
  assert.equal(piIncompleteStop("toolUse"), undefined);
  assert.equal(piIncompleteStop(undefined), undefined);
});

// Synthetic fixture values; none is a real credential.
const FAKE_ACCESS = "fake-codex-access";
const FAKE_ACCOUNT = "acct-one-shot";
/** In pi's built-in Codex catalog, so the gateway port serves it. */
const CODEX_MODEL_ID = "gpt-5.6-luna";

let upstreams: FakeUpstreams;
let respond: UpstreamResponder = fakeCodexStream("leased answer");
let gateway: TestGatewayLink;
let front: PassThrough;
let egress: EgressObserver;
let profileId: string;

beforeAll(async () => {
  upstreams = await startFakeUpstreams({
    codex: (seen, res) => respond(seen, res),
  });
  gateway = await startGatewayLinkForTests({
    upstreams: upstreams.overrides,
  });
  front = await startPassThrough(gateway.link.gateway!.url);
  profileId = createCredentialProfile({
    provider: "openai-codex",
    name: "One-shot lease",
  }).id;
  writeFileSync(
    join(piAgentDir(profileId), "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: FAKE_ACCESS,
        refresh: "fake-refresh",
        expires: Date.now() + 86_400_000,
        accountId: FAKE_ACCOUNT,
      },
    }),
  );
  await settled();
  egress = startEgressObserver([
    `127.0.0.1:${new URL(front.url).port}`,
    `127.0.0.1:${gateway.link.gateway!.port}`,
  ]);
});

afterEach(() => {
  made.sessions.length = 0;
  made.ports.length = 0;
  front.seen.length = 0;
  upstreams.reset();
  respond = fakeCodexStream("leased answer");
  assert.deepEqual(egress.unauthorized(), [], "nothing left for elsewhere");
});

afterAll(async () => {
  egress.close();
  deleteCredentialProfile(profileId);
  await front.close();
  await gateway.close();
  await upstreams.close();
});

/** A request made after a push or registry sync is answered after it: requests take one queue. */
async function settled(): Promise<void> {
  await gateway.link.revokeLease("0".repeat(22), "session-ended");
}

/** A Codex model as the server's catalog answers it: at chatgpt.com. */
function catalogModel(provider: string, id: string): PiRegistryModel {
  return {
    id,
    name: id,
    api: "openai-codex-responses",
    provider,
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  } as PiRegistryModel;
}

async function leasedRun(
  model: PiRegistryModel,
  timeoutMs = 20_000,
  credentialProfileId = profileId,
  tools?: AgentTool[],
): Promise<Awaited<ReturnType<typeof runPiOneShot>>> {
  const access = await gateway.link.serverAccess(credentialProfileId);
  return runPiOneShot({
    model,
    credentialProfileId,
    thinkingLevel: "off",
    systemPrompt: "system",
    prompt: "prompt",
    timeoutMs,
    timeoutMessage: "The fixture timed out.",
    gateway: { baseUrl: front.url, leaseToken: access.leaseToken },
    ...(tools ? { tools } : {}),
  });
}

/** A completed Codex SSE response whose output items are `items`. */
function codexItemsStream(items: Record<string, unknown>[]): UpstreamResponder {
  const response = (status: string, output: unknown[]) => ({
    id: "resp_fake",
    object: "response",
    status,
    model: "fake",
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 7,
      total_tokens: 17,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  });
  const events: ({ type: string } & Record<string, unknown>)[] = [
    { type: "response.created", response: response("in_progress", []) },
  ];
  items.forEach((item, index) => {
    events.push({
      type: "response.output_item.added",
      output_index: index,
      item,
    });
    if (item.type === "message")
      for (const part of item.content as { text: string }[])
        events.push({
          type: "response.output_text.delta",
          output_index: index,
          item_id: item.id,
          content_index: 0,
          delta: part.text,
        });
    events.push({
      type: "response.output_item.done",
      output_index: index,
      item,
    });
  });
  events.push({
    type: "response.completed",
    response: response("completed", items),
  });
  return (_seen, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
    );
  };
}

const codexMessage = (id: string, text: string) => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

test("AC10: a leased Codex one-shot runs on the port's runtime, rebased onto the gateway over SSE, and the port is disposed", async () => {
  const lease = (await gateway.link.serverAccess(profileId)).leaseToken;
  const result = await leasedRun(catalogModel("openai-codex", CODEX_MODEL_ID));
  assert.equal(result.text, "leased answer");
  assert.equal(result.stopReason, undefined);

  assert.equal(made.ports.length, 1);
  assert.equal(made.ports[0]!.disposed, 1);
  assert.equal(made.sessions.length, 1);
  const { options, session } = made.sessions[0]!;
  assert.equal(options.modelRuntime, await made.ports[0]!.runtime);
  assert.equal(options.model?.baseUrl, `${front.url}/chatgpt/backend-api`);
  assert.equal(session.agent.transport, "sse");

  // pi sent the lease to the gateway, and only the gateway the real token.
  assert.deepEqual(
    front.seen.map((seen) => [seen.method, seen.url]),
    [["POST", "/chatgpt/backend-api/codex/responses"]],
  );
  assert.equal(front.seen[0]!.headers.authorization, `Bearer ${lease}`);
  for (const seen of front.seen) {
    const sent = JSON.stringify(seen.headers) + seen.body;
    assert.ok(!sent.includes(FAKE_ACCESS));
  }
  assert.equal(upstreams.chatgpt.length, 1);
  assert.equal(
    upstreams.chatgpt[0]!.headers.authorization,
    `Bearer ${FAKE_ACCESS}`,
  );
  assert.equal(
    upstreams.chatgpt[0]!.headers["chatgpt-account-id"],
    FAKE_ACCOUNT,
  );
});

test("a leased Codex answer that completes with only reasoning reaches the one-shot as no text, its usage kept, over one SSE request", async () => {
  // A synthetic, reachable shape (Task-1654's original trigger is unproven):
  // pi reports it as a complete turn; `runOneShot` is what refuses it.
  const reasoning = {
    type: "reasoning",
    id: "rs_fake",
    summary: [],
    encrypted_content: "fake",
  };
  const response = (status: string, output: unknown[]) => ({
    id: "resp_fake",
    object: "response",
    status,
    model: "fake",
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 7,
      total_tokens: 17,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 7 },
    },
  });
  const events = [
    { type: "response.created", response: response("in_progress", []) },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    {
      type: "response.completed",
      response: response("completed", [reasoning]),
    },
  ];
  respond = (_seen, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
    );
  };
  const result = await leasedRun({
    ...catalogModel("openai-codex", CODEX_MODEL_ID),
    reasoning: true,
  } as PiRegistryModel);
  assert.equal(result.text, "");
  assert.equal(result.stopReason, undefined);
  assert.equal(result.usage.inputTokens, 10);
  assert.equal(result.usage.outputTokens, 7);
  assert.deepEqual(
    front.seen.map((seen) => [seen.method, seen.url]),
    [["POST", "/chatgpt/backend-api/codex/responses"]],
  );
});

test.each([
  ["only reasoning", [{ type: "reasoning", id: "rs_2", summary: [] }], ""],
  ["only whitespace", [codexMessage("msg_2", "  \n")], "  \n"],
  [
    "a whole answer",
    [codexMessage("msg_2", '{"title":"T","description":"D"}')],
    '{"title":"T","description":"D"}',
  ],
])(
  "commentary before a tool call is not the answer: a final turn with %s answers its own text",
  async (_shape, finalItems, answer) => {
    // A synthetic, reachable tool run: a preamble and a tool call, then the
    // final turn once the tool answered.
    const turns = [
      codexItemsStream([
        codexMessage("msg_1", "I will look up the task."),
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "research_read",
          arguments: "{}",
          status: "completed",
        },
      ]),
      codexItemsStream(finalItems),
    ];
    respond = (seen, res) => turns.shift()!(seen, res);
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "context" }],
    }));
    const result = await leasedRun(
      catalogModel("openai-codex", CODEX_MODEL_ID),
      20_000,
      profileId,
      [
        {
          name: "research_read",
          label: "Research",
          description: "Read context",
          parameters: { type: "object", properties: {} },
          execute,
        },
      ],
    );
    assert.equal(execute.mock.calls.length, 1, "the tool ran");
    assert.equal(turns.length, 0, "the final turn was asked for");
    assert.equal(result.text, answer);
    assert.equal(result.stopReason, undefined);
    assert.equal(result.usage.outputTokens, 14);
  },
);

test("AC10: the port is disposed after a failed and a timed-out run", async () => {
  respond = (_seen, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end('{"error":{"message":"fixture failure"}}');
  };
  const failed = await leasedRun(catalogModel("openai-codex", CODEX_MODEL_ID));
  assert.equal(failed.stopReason, "error");
  assert.deepEqual(
    made.ports.map((port) => port.disposed),
    [1],
  );

  respond = () => {};
  await assert.rejects(
    leasedRun(catalogModel("openai-codex", CODEX_MODEL_ID), 300),
    { message: "The fixture timed out." },
  );
  assert.deepEqual(
    made.ports.map((port) => port.disposed),
    [1, 1],
  );
});

test("AC10: a provider the port does not serve fails before any session, and the port is disposed", async () => {
  await assert.rejects(
    leasedRun(catalogModel("anthropic", "claude-sonnet-4-5")),
    PiGatewayModelUnavailableError,
  );
  assert.equal(made.sessions.length, 0);
  assert.deepEqual(
    made.ports.map((port) => port.disposed),
    [1],
  );
  assert.equal(front.seen.length, 0);
});

/**
 * Points the account at `baseUrl` with `apiKey` and has Test rediscover its
 * models there, directly: the link pushes the pair, and the key-less feed
 * follows with the same endpoint.
 */
async function pointCompat(
  id: string,
  baseUrl: string,
  apiKey: string,
): Promise<void> {
  patchOpenAiCompatibleEndpoint(id, { baseUrl, apiKey });
  assert.equal((await testOpenAiCompatibleProfile(id)).status.ok, true);
  made.compat.config = {
    name: "Fixture",
    baseUrl,
    api: "openai-completions",
    models: [
      {
        id: "m",
        name: "m",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4_000,
      },
    ],
  } satisfies EngineCompatConfig;
  for (const listener of [...made.compat.listeners]) listener();
  await settled();
}

/** The chat requests an endpoint got, apart from Test's direct discovery. */
const chats = (endpoint: FakeCompatEndpoint) =>
  endpoint.seen
    .filter((seen) => seen.method === "POST")
    .map((seen) => [seen.url, seen.authorization]);

test("AC12: a compatible account's one-shot spends its pushed key at /compat, and follows a settings change", async () => {
  const first = await startFakeCompatEndpoint(["m"], "first answer");
  const second = await startFakeCompatEndpoint(["m"], "second answer");
  egress.allow(`127.0.0.1:${new URL(first.baseUrl).port}`);
  egress.allow(`127.0.0.1:${new URL(second.baseUrl).port}`);
  const compatId = createCredentialProfile({
    provider: "openai-compatible",
    name: "One-shot endpoint",
  }).id;
  made.compat.profileId = compatId;
  try {
    const lease = (await gateway.link.serverAccess(compatId)).leaseToken;
    const model = {
      ...catalogModel(compatId, "m"),
      api: "openai-completions",
      baseUrl: first.baseUrl,
    } as PiRegistryModel;
    await pointCompat(compatId, first.baseUrl, COMPAT_KEY_A);
    assert.equal(
      (await leasedRun(model, 20_000, compatId)).text,
      "first answer",
    );
    assert.deepEqual(chats(first), [
      ["/v1/chat/completions", `Bearer ${COMPAT_KEY_A}`],
    ]);
    assert.deepEqual(
      front.seen.map((seen) => [seen.url, seen.headers.authorization]),
      [["/compat/v1/chat/completions", `Bearer ${lease}`]],
    );

    // Same base path, another origin and key: the next one-shot follows.
    await pointCompat(compatId, second.baseUrl, COMPAT_KEY_B);
    assert.equal(
      (await leasedRun(model, 20_000, compatId)).text,
      "second answer",
    );
    assert.equal(chats(first).length, 1);
    assert.deepEqual(chats(second), [
      ["/v1/chat/completions", `Bearer ${COMPAT_KEY_B}`],
    ]);
    for (const endpoint of [first, second])
      for (const seen of endpoint.seen)
        assert.ok(!seen.authorization?.includes(lease));
  } finally {
    made.compat.config = undefined;
    made.compat.profileId = "";
    deleteCredentialProfile(compatId);
    await first.close();
    await second.close();
  }
});
