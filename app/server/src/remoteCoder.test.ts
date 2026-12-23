import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { CoderProposal } from "@assistant/shared/gatewayUi";
import {
  CODER_ANSWER_BYTES,
  CODER_REQUEST_BYTES,
  type CoderClientRequest,
} from "./coderWire.ts";
import { CLIENT_LIMITS } from "./gateway/clientListener.ts";
import {
  CLIENT_METHODS,
  CODER_API_MINOR,
  GATEWAY_CLIENT_PROTOCOL,
  decodeCoderClientAnswer,
  encodeCoderClientRequest,
  gatewayClientSpeaks,
} from "./gateway/clientMethods.ts";
import {
  createRemoteCoderPorts,
  type RemoteCoderRequests,
} from "./remoteCoder.ts";
import { ACTIVE, BUILD, WS, uuid } from "./test/coderWriteFixture.ts";
import { CODER_ORIGIN, CODER_OWNER } from "./test/coderFake.ts";
import type { Payload } from "./workerProtocol/codec.ts";
import {
  WorkerConnection,
  WorkerMethodError,
  WorkerRequestNotSentError,
  type MethodHandler,
} from "./workerProtocol/connection.ts";
import { createInProcessTransport } from "./workerProtocol/inProcessTransport.ts";

const transport: Parameters<typeof createRemoteCoderPorts>[1] = {
  supports: (version) => gatewayClientSpeaks(version, CODER_API_MINOR),
  encode: encodeCoderClientRequest,
  decode: decodeCoderClientAnswer,
  send: (peer, payload, signal) =>
    peer.request(CLIENT_METHODS.coderApi, payload, signal),
};
const open: WorkerConnection[] = [];
afterEach(async () => {
  for (const connection of open) connection.end("test done");
  for (const connection of open.splice(0)) await connection.handlersSettled();
  vi.useRealTimers();
});

const proposal: CoderProposal = {
  v: 1,
  operation: "delete",
  impact: "delete",
  deploymentUrl: CODER_ORIGIN,
  coderUserId: CODER_OWNER,
  coderUsername: "fixture-owner",
  workspaceId: WS,
  workspaceName: "old-box",
  latestBuildId: BUILD,
  status: "stopped",
  templateName: "fixture",
};
const queued = {
  ok: true,
  op: "apply",
  operation: "delete",
  impact: "delete",
  outcome: "queued",
  workspaceId: WS,
  workspaceName: "old-box",
  build: { id: BUILD, number: 8, status: "pending", transition: "delete" },
} as const;

async function pair(
  handle: MethodHandler,
  version = GATEWAY_CLIENT_PROTOCOL.version,
) {
  const [a, b] = createInProcessTransport();
  const seen: unknown[] = [];
  const server = new WorkerConnection(b, {
    handshake: { role: "server", admit: () => undefined },
    protocol: { ...GATEWAY_CLIENT_PROTOCOL, version },
    limits: CLIENT_LIMITS,
    handlers: {
      sync: async () => ({ json: {} }),
      [CLIENT_METHODS.coderApi]: (payload, signal, context) => {
        seen.push(payload.json);
        return handle(payload, signal, context);
      },
    },
  });
  const client = new WorkerConnection(a, {
    protocol: GATEWAY_CLIENT_PROTOCOL,
    handshake: { role: "worker", workerId: "coder-test" },
  });
  open.push(client, server);
  await client.request("sync", {});
  return { client, server, seen };
}

test("not sent on disconnected and old peers, local rejection, or a definitively unsent frame", async () => {
  const old = await pair(async () => {
    throw new Error("must not send");
  }, "gateway-client/1.21");
  let current: WorkerConnection | undefined;
  const ports = createRemoteCoderPorts(() => current, transport);
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "notSent",
    code: "gateway_unavailable",
  });
  current = old.client;
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "notSent",
    code: "coder_outdated",
  });
  assert.deepEqual(old.seen, []);
  const modern = await pair(async () => ({ json: {} }));
  current = modern.client;
  assert.ok(!("apply" in ports.requests));
  // Simulate a caller bypassing TypeScript, not the runtime safe-port check.
  const untyped = ports.requests as {
    call(input: unknown): ReturnType<RemoteCoderRequests["call"]>;
  };
  assert.deepEqual(await untyped.call({ op: "apply", proposal }), {
    outcome: "notSent",
    code: "invalid_params",
  });
  const operation = vi.fn(() => "start");
  const input = {
    get op() {
      return operation();
    },
    workspaceId: WS,
  };
  assert.deepEqual(await untyped.call(input), { outcome: "undecodable" });
  assert.equal(
    operation.mock.calls.length,
    1,
    "only the serialized snapshot is consulted",
  );
  assert.deepEqual(
    await ports.requests.call(
      { op: "start", workspaceId: WS },
      AbortSignal.abort(),
    ),
    { outcome: "notSent", code: "cancelled" },
  );
  assert.deepEqual(
    await ports.requests.call({
      op: "form",
      versionId: ACTIVE,
      choices: { x: "x".repeat(2 * 1024 * 1024) },
    }),
    { outcome: "notSent", code: "request_too_large" },
  );
  vi.spyOn(modern.client, "request").mockRejectedValueOnce(
    new WorkerRequestNotSentError("fixture"),
  );
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "notSent",
    code: "cancelled",
  });
  assert.deepEqual(modern.seen, [{ op: "start", workspaceId: WS }]);
});

function formRequestOfSize(bytes: number): CoderClientRequest<"form"> {
  const request = {
    op: "form",
    versionId: ACTIVE,
    choices: { x: "" },
  } as const;
  const padding = bytes - Buffer.byteLength(JSON.stringify(request));
  return {
    ...request,
    choices: {
      x: "é".repeat(Math.floor(padding / 2)) + "x".repeat(padding % 2),
    },
  };
}

test("the edge can assemble a Coder request at the sender's JSON cap", async () => {
  // This exercises framing, not the Coder parameter limit.
  const answer = { ok: false, code: "invalid_params", effects: "none" };
  const peer = await pair(async () => ({ json: answer }));
  const ports = createRemoteCoderPorts(() => peer.client, transport);
  const request = formRequestOfSize(CODER_REQUEST_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(request)), CODER_REQUEST_BYTES);
  const result = await ports.requests.call(request);
  assert.deepEqual(
    result,
    { outcome: "answer", answer },
    peer.server.isEnded ? await peer.server.ended : undefined,
  );
  assert.equal(peer.seen.length, 1);
});

test("oversized Coder requests are refused without sending on the shared connection", async () => {
  const peer = await pair(async () => ({ json: {} }));
  const send = vi.fn(transport.send);
  const ports = createRemoteCoderPorts(() => peer.client, {
    ...transport,
    send,
  });
  for (const bytes of [2_097_142, CODER_REQUEST_BYTES + 1]) {
    const request = formRequestOfSize(bytes);
    assert.equal(Buffer.byteLength(JSON.stringify(request)), bytes);
    const result = await ports.requests.call(request);
    assert.deepEqual(
      result,
      { outcome: "notSent", code: "request_too_large" },
      peer.server.isEnded ? await peer.server.ended : undefined,
    );
  }
  assert.equal(send.mock.calls.length, 0);
  assert.equal(peer.seen.length, 0);
  assert.deepEqual((await peer.client.request("sync", {})).json, {});
});

test("only a valid edge answer can establish effects:none; errors and mismatched receipts cannot", async () => {
  const refusal = { ok: false, code: "coder_changed", effects: "none" };
  const replies: Payload[] = [
    { json: refusal },
    { json: { ...refusal, effects: "possible" } },
    { json: { ...refusal, code: "SECRET-UPSTREAM-TEXT" } },
    { json: { ...refusal, message: "SECRET-UPSTREAM-TEXT" } },
    { json: { ...queued, workspaceId: uuid(77) } },
    { json: { ...queued, build: { ...queued.build, transition: "stop" } } },
    { json: queued, text: { body: "SECRET-UPSTREAM-TEXT" } },
    { json: queued },
  ];
  const peer = await pair(async () => {
    const reply = replies.shift();
    if (!reply)
      throw new WorkerMethodError("untrusted", "SECRET-UPSTREAM-TEXT");
    return reply;
  });
  const ports = createRemoteCoderPorts(() => peer.client, transport);
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "answer",
    answer: refusal,
  });
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "answer",
    answer: { ...refusal, effects: "possible" },
  });
  for (let i = 0; i < 5; i++)
    assert.deepEqual(await ports.approval.apply(proposal), {
      outcome: "undecodable",
    });
  assert.deepEqual(await ports.approval.apply(proposal), {
    outcome: "answer",
    answer: queued,
  });
  assert.deepEqual(await ports.approval.apply(proposal), { outcome: "lost" });
  assert.deepEqual(
    peer.seen,
    new Array<unknown>(9).fill({ op: "apply", proposal }),
  );
});

test("timeout and caller cancellation after send retire the old request without decoding or replay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const cancellation = vi.fn();
  const peer = await pair(
    (_payload, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancellation();
            resolve({ json: { ...queued, unexpected: "ignored late reply" } });
          },
          { once: true },
        );
      }),
  );
  const ports = createRemoteCoderPorts(() => peer.client, transport, {
    callMs: 100,
    retireMs: 50,
  });
  const timed = ports.approval.apply(proposal);
  await vi.advanceTimersByTimeAsync(101);
  assert.deepEqual(await timed, { outcome: "timeout" });
  assert.equal(cancellation.mock.calls.length, 1);
  const caller = new AbortController();
  const stopped = ports.requests.call(
    { op: "start", workspaceId: WS },
    caller.signal,
  );
  await vi.advanceTimersByTimeAsync(0);
  caller.abort();
  assert.deepEqual(await stopped, { outcome: "cancelled" });
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(cancellation.mock.calls.length, 2);
  assert.deepEqual(peer.seen, [
    { op: "apply", proposal },
    { op: "start", workspaceId: WS },
  ]);
  assert.equal(peer.client.isEnded, false);
});

test("a non-retiring peer is closed, never its replacement; pending calls are bounded", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const holds: (() => void)[] = [];
  const old = await pair(
    () => new Promise((resolve) => holds.push(() => resolve({ json: {} }))),
  );
  const replacement = await pair(async () => ({
    json: { ok: true, op: "list", workspaces: [], truncated: false },
  }));
  let current = old.client;
  const ports = createRemoteCoderPorts(() => current, transport, {
    callMs: 30,
    retireMs: 50,
  });
  try {
    const pending = Array.from({ length: 8 }, () =>
      ports.requests.call({ op: "get", workspaceId: WS }),
    );
    assert.deepEqual(await ports.approval.apply(proposal), {
      outcome: "notSent",
      code: "coder_busy",
    });
    await vi.advanceTimersByTimeAsync(35);
    assert.deepEqual(
      await Promise.all(pending),
      new Array<unknown>(8).fill({ outcome: "timeout" }),
    );
    assert.equal(old.seen.length, 8);
    current = replacement.client;
    await vi.advanceTimersByTimeAsync(50);
    assert.equal(old.client.isEnded, true);
    assert.equal(replacement.client.isEnded, false);
    assert.deepEqual(replacement.seen, []);
    assert.deepEqual(await ports.requests.call({ op: "list" }), {
      outcome: "answer",
      answer: { ok: true, op: "list", workspaces: [], truncated: false },
    });
  } finally {
    for (const release of holds) release();
  }
});

test("decodes projected template, version and preset discovery without accepting extra fields", () => {
  const template = {
    id: uuid(42),
    name: "small",
    displayName: "Small",
    description: "",
    activeVersionId: ACTIVE,
    requireActiveVersion: false,
    deprecated: false,
  };
  const version = {
    id: ACTIVE,
    name: "active",
    active: true,
    createdAt: "2099-01-01T04:05:06Z",
  };
  const preset = {
    id: uuid(43),
    name: "Small",
    description: "",
    default: true,
    values: [
      { name: "disk", value: "64" },
      { name: "hidden", masked: true },
    ],
  };
  for (const [request, json] of [
    [{ op: "templates" }, { ok: true, op: "templates", templates: [template] }],
    [
      { op: "versions", templateId: template.id },
      { ok: true, op: "versions", versions: [version] },
    ],
    [
      { op: "presets", versionId: ACTIVE },
      { ok: true, op: "presets", presets: [preset] },
    ],
  ] as const)
    assert.deepEqual(decodeCoderClientAnswer(request, { json }), json);
  assert.equal(
    decodeCoderClientAnswer(
      { op: "presets", versionId: ACTIVE },
      {
        json: {
          ok: true,
          op: "presets",
          presets: [
            {
              ...preset,
              values: [{ name: "hidden", masked: true, value: "SECRET-VALUE" }],
            },
          ],
        },
      },
    ),
    undefined,
  );
});

test("rejects extra nested fields, masked values, malformed receipts and oversized Coder answers", () => {
  const request = {
    op: "form",
    versionId: ACTIVE,
  } satisfies CoderClientRequest;
  const control = {
    name: "disk",
    displayName: "Disk",
    description: "",
    type: "number",
    formType: "input",
    mutable: true,
    required: true,
    ephemeral: false,
    masked: false,
    order: 0,
    options: [{ name: "64 GB", description: "", value: "64" }],
    validation: { min: 64 },
  };
  const diagnostics = [
    { severity: "error", code: "bad.value", parameter: "disk" },
  ];
  const error = {
    ok: false,
    code: "coder_form_error",
    parameters: [control],
    diagnostics,
  };
  assert.deepEqual(decodeCoderClientAnswer(request, { json: error }), error);
  for (const json of [
    { ...error, diagnostics: [{ ...diagnostics[0], detail: "SECRET-TEXT" }] },
    {
      ...error,
      parameters: [{ ...control, masked: true, value: "SECRET-VALUE" }],
    },
    { ...error, parameters: [{ ...control, ephemeral: true }] },
    { ...error, parameters: [{ ...control, value: 64 }] },
    { ...error, parameters: [control, control] },
    {
      ...error,
      diagnostics: [
        { severity: "error", code: "x".repeat(CODER_ANSWER_BYTES) },
      ],
    },
  ])
    assert.equal(decodeCoderClientAnswer(request, { json }), undefined);
  const extend = {
    op: "extend",
    workspaceId: WS,
    hours: 2,
  } satisfies CoderClientRequest;
  const extended = {
    ok: true,
    op: "extend",
    outcome: "extended",
    workspaceId: WS,
    workspaceName: "old-box",
    deadline: "2099-01-01T04:05:06Z",
  };
  assert.deepEqual(
    decodeCoderClientAnswer(extend, { json: extended }),
    extended,
  );
  assert.equal(
    decodeCoderClientAnswer(extend, {
      json: { ...extended, deadline: "tomorrow" },
    }),
    undefined,
  );
  assert.equal(decodeCoderClientAnswer(extend, { json: queued }), undefined);
  const prepare = {
    op: "prepare",
    operation: "delete",
    workspaceId: WS,
  } satisfies CoderClientRequest;
  assert.equal(
    decodeCoderClientAnswer(prepare, {
      json: {
        ok: true,
        op: "prepare",
        proposal: { ...proposal, workspaceId: uuid(10) },
      },
    }),
    undefined,
  );
});
