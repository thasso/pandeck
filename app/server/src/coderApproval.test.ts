import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  GRANTABLE_OPERATIONS,
  approvalGrantKeys,
  requestableUpFront,
  type ApprovalResolutionEdits,
} from "@assistant/shared";
import type {
  CoderParameter,
  CoderProposal,
} from "@assistant/shared/gatewayUi";
import { registerCoderApproval } from "./coderApproval.ts";
import type { CoderClientRequest } from "./coderWire.ts";
import { approvalStore } from "./db/approvalStore.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { CLIENT_LIMITS } from "./gateway/clientListener.ts";
import {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
} from "./gateway/clientMethods.ts";
import { startGatewayClientLink } from "./gatewayClientLink.ts";
import type { ToolCallContext } from "./mcp/tool.ts";
import {
  approvalGrantsForSession,
  approvalsForSession,
  grantApprovalForSession,
  recoverAutoApprovalsOnBoot,
  resolveApproval,
  ROUTE_UNSUPPORTED,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "./pendingApprovals.ts";
import { CODER_CANARY, CODER_ORIGIN, CODER_OWNER } from "./test/coderFake.ts";
import {
  ACTIVE,
  BUILD,
  CREATED,
  NEW_BUILD,
  PRESET,
  SOURCE,
  TEMPLATE,
  WS,
} from "./test/coderWriteFixture.ts";
import { coderTools } from "./tools/coder/coderTools.ts";
import { WorkerConnection } from "./workerProtocol/connection.ts";
import { socketEndpoint } from "./workerProtocol/unixSocketTransport.ts";

const common = {
  v: 1,
  deploymentUrl: CODER_ORIGIN,
  coderUserId: CODER_OWNER,
  coderUsername: "fixture-owner",
} as const;
const target = {
  workspaceId: WS,
  workspaceName: "old-box",
  latestBuildId: BUILD,
} as const;
const create = {
  ...common,
  operation: "create",
  impact: "create_start",
  name: "new-box",
  templateId: TEMPLATE,
  templateName: "fixture",
  versionId: ACTIVE,
  versionName: "active",
  presetId: PRESET,
  presetName: "large",
  choices: [{ name: "tools", value: '["one","two"]' }],
  effective: [
    {
      name: "tools",
      displayName: "Tools",
      value: '["one","two"]',
      masked: false,
      source: "choice",
    },
    {
      name: "hidden",
      displayName: "Hidden",
      value: null,
      masked: true,
      source: "preset",
    },
  ],
} satisfies CoderProposal;
const configure = {
  ...common,
  ...target,
  operation: "configure",
  status: "running",
  impact: "restart_active",
  templateId: TEMPLATE,
  fromVersion: { id: SOURCE, name: "source" },
  toVersion: { id: ACTIVE, name: "active" },
  activeVersionId: ACTIVE,
  changes: [{ name: "disk", displayName: "Disk", from: "64", to: "128" }],
  added: [{ name: "hidden", displayName: "Hidden", value: null, masked: true }],
  removed: [{ name: "retired", displayName: "Retired" }],
} satisfies CoderProposal;
const stop = {
  ...common,
  ...target,
  operation: "stop",
  impact: "stop",
  status: "running",
} satisfies CoderProposal;
const remove = {
  ...common,
  ...target,
  operation: "delete",
  impact: "delete",
  status: "stopped",
  templateName: "fixture",
} satisfies CoderProposal;
const receipt = (
  transition: "start" | "stop" | "delete",
  workspaceId = WS,
  workspaceName = "old-box",
) => ({
  ok: true,
  outcome: "queued",
  workspaceId,
  workspaceName,
  build: { id: NEW_BUILD, number: 8, status: "pending", transition },
});
const config = {
  op: "config",
  workspaceId: WS,
  versionId: ACTIVE,
  changes: { disk: "128" },
} satisfies CoderClientRequest;
const control: CoderParameter = {
  name: "disk",
  displayName: "Disk",
  description: "Disk size",
  type: "number",
  formType: "input",
  mutable: true,
  required: true,
  ephemeral: false,
  masked: false,
  order: 0,
  options: [],
  validation: { min: 64 },
  value: "64",
};
const hidden = {
  ...control,
  name: "hidden",
  displayName: "Hidden",
  masked: true,
  validation: {},
  value: undefined,
};
const uncertain =
  "Coder may have accepted this. Check the workspace before asking again.";

const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => setApprovalBroadcastForTests(() => {}));
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  setApprovalBroadcastForTests(null);
});

// A real client link and protocol codec. Only the edge's answer is a fixture;
// the request port, boot-installed approval capability, store and resolver are real.
async function openEdge(
  response: (request: CoderClientRequest, signal: AbortSignal) => unknown,
) {
  const dir = mkdtempSync(join(tmpdir(), "m5-"));
  const path = join(dir, "edge.sock");
  const seen: CoderClientRequest[] = [];
  const peers: WorkerConnection[] = [];
  const server = net.createServer((socket) => {
    peers.push(
      new WorkerConnection(socketEndpoint(socket), {
        protocol: GATEWAY_CLIENT_PROTOCOL,
        handshake: { role: "server", admit: () => undefined },
        limits: CLIENT_LIMITS,
        handlers: {
          [CLIENT_METHODS.hello]: async () => ({
            json: { clientId: "fixture", userId: "fixture" },
          }),
          [CLIENT_METHODS.listAccounts]: async () => ({
            json: { accounts: [] },
          }),
          [CLIENT_METHODS.reconcileWorker]: async () => ({
            json: { revoked: [] },
          }),
          [CLIENT_METHODS.coderApi]: async (payload, signal) => {
            const request = payload.json as CoderClientRequest;
            seen.push(request);
            return { json: await response(request, signal) };
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  cleanup.push(async () => {
    for (const peer of peers) peer.end("fixture done");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const peer of peers) await peer.handlersSettled();
    rmSync(dir, { recursive: true, force: true });
  });
  const link = startGatewayClientLink({
    socketPath: path,
    relayPort: 1,
    log: () => {},
    installCoderApproval: registerCoderApproval(),
  });
  cleanup.push(() => link.close());
  expect(await link.ready).toBe(true);
  return { link, seen, peers };
}

function context(): ToolCallContext {
  const sessionId = `coder-${randomUUID()}`;
  const session = {
    id: sessionId,
    title: "Synthetic Coder call",
    agentType: "assistant",
    harness: "pi",
  } as const;
  sessionStore.upsert(session);
  return {
    toolCallId: "coder-call",
    session: {
      sessionId,
      agentType: session.agentType,
      harness: session.harness,
    },
  };
}
function tool(
  suffix: string,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
) {
  return coderTools
    .find(({ name }) => name === `coder_${suffix}`)!
    .execute(args, ctx);
}
async function propose(args: Record<string, unknown>, ctx: ToolCallContext) {
  const result = await tool("workspace_manage", args, ctx);
  const card = approvalsForSession(ctx.session.sessionId).at(-1)!;
  expect(result).toMatchObject({ terminate: true });
  expect(JSON.stringify(result.content)).toContain(card.id);
  expect(card).toMatchObject({
    status: "pending",
    kind: "coderWorkspace",
    sourceToolCallId: ctx.toolCallId,
  });
  expect(approvalStore.get(card.id)?.context).toEqual({});
  return card;
}

const proposalCases = [
  {
    proposal: create,
    args: {
      operation: "create",
      name: "new-box",
      versionId: ACTIVE,
      presetId: PRESET,
      choices: { tools: ["one", "two"] },
    },
    changes: { name: "substitute" },
    result: "Creation of new-box queued (build #8). Check that it started.",
    transition: "start",
  },
  {
    proposal: configure,
    args: {
      operation: "configure",
      workspaceId: WS,
      versionId: ACTIVE,
      changes: { disk: "128" },
    },
    changes: { changes: [{ name: "disk", from: "64", to: "512" }] },
    result:
      "Stop of old-box queued (build #8). Coder starts it at the template's active version only after the stop succeeds; check that it started.",
    transition: "stop",
  },
  {
    proposal: {
      ...configure,
      changes: [],
      status: "stopped",
      impact: "start_version",
    },
    args: { operation: "configure", workspaceId: WS, versionId: ACTIVE },
    changes: { changes: [{ name: "disk", from: "64", to: "512" }] },
    result:
      "Start of old-box at active with the new values queued (build #8). Check that it started.",
    transition: "start",
  },
  {
    proposal: stop,
    args: { operation: "stop", workspaceId: WS },
    changes: { workspaceId: CREATED },
    result: "Stop of old-box queued (build #8).",
    transition: "stop",
  },
  {
    proposal: remove,
    args: { operation: "delete", workspaceId: WS },
    changes: { workspaceId: CREATED, workspaceName: "substitute" },
    result:
      "Deletion of old-box queued (build #8). The workspace and its disk are destroyed when the build finishes; check that it is gone.",
    transition: "delete",
  },
] as const;

test.each(proposalCases)(
  "$proposal.impact uses one fresh pending approval and sends the exact stored inputs once",
  async ({ proposal, args, changes, result, transition }) => {
    const { link, seen } = await openEdge((request) =>
      request.op === "prepare"
        ? { ok: true, op: "prepare", proposal }
        : {
            ...receipt(
              transition,
              proposal.operation === "create" ? CREATED : WS,
              proposal.operation === "create" ? proposal.name : "old-box",
            ),
            op: "apply",
            impact: proposal.impact,
            operation: proposal.operation,
          },
    );
    expect(link.coder).not.toHaveProperty("apply");
    expect(link).not.toHaveProperty("coderApproval");
    const ctx = context();
    const session = ctx.session.sessionId;
    // Even all existing grants, including card-only ones, give no Coder authority.
    for (const { key } of GRANTABLE_OPERATIONS)
      approvalStore.insertGrant(session, {
        key,
        sourceApprovalId: "fixture",
        grantedAt: 1,
        inheritable: true,
      });
    const held = approvalGrantsForSession(session);
    expect(held).toHaveLength(GRANTABLE_OPERATIONS.length);
    const card = await propose(args, ctx);
    expect(card.autoApproved).toBeUndefined();
    expect(approvalGrantKeys(card.body)).toEqual([]);
    expect(requestableUpFront("coderWorkspace")).toBeUndefined();
    expect(
      requestableUpFront(`coderWorkspace:${proposal.operation}`),
    ).toBeUndefined();
    grantApprovalForSession(session, "coderWorkspace");
    expect(approvalGrantsForSession(session)).toEqual(held);
    expect(card.body).toEqual({ ...proposal, kind: "coderWorkspace" });
    expect(JSON.stringify(card)).not.toContain(CODER_CANARY);
    await runAutoApprovals(session);
    const request =
      proposal.impact === "start_version"
        ? { ...args, changes: {} }
        : proposal.operation === "create"
          ? { ...args, choices: { tools: '["one","two"]' } }
          : args;
    expect(seen).toEqual([{ op: "prepare", ...request }]);
    const edits = {
      kind: "coderWorkspace",
      ...changes,
    } as unknown as ApprovalResolutionEdits;
    const [resolution] = await Promise.all([
      resolveApproval(card.id, "approved", edits, {
        forSession: true,
        grantInheritable: true,
      }),
      expect(resolveApproval(card.id, "approved")).rejects.toThrow(
        "already executed",
      ),
    ]);
    expect(resolution.card).toMatchObject({
      status: "executed",
      body: card.body,
      resultSummary: result,
    });
    expect(resolution.outcomePrompt).toContain(result);
    expect(resolution.card.grantedForSession).toBeUndefined();
    expect(approvalGrantsForSession(session)).toEqual(held);
    expect(seen).toEqual([
      { op: "prepare", ...request },
      { op: "apply", proposal },
    ]);
  },
);

test("rejection, routed cards, and non-client boot cannot apply; executing cards are not recovered", async () => {
  const { link, seen } = await openEdge(() => ({
    ok: true,
    op: "prepare",
    proposal: remove,
  }));
  const args = { operation: "delete", workspaceId: WS };
  const ctx = context();
  const rejected = await propose(args, ctx);
  expect((await resolveApproval(rejected.id, "rejected")).card.status).toBe(
    "rejected",
  );
  await expect(resolveApproval(rejected.id, "approved")).rejects.toThrow(
    "already rejected",
  );
  const routed = await propose(args, ctx);
  approvalStore.update({ card: routed, context: { via: "gateway" } });
  expect((await resolveApproval(routed.id, "approved")).card).toMatchObject({
    status: "failed",
    error: ROUTE_UNSUPPORTED,
  });
  const executing = await propose(args, ctx);
  approvalStore.update({
    card: { ...executing, status: "executing", decision: "approved" },
    context: {},
  });
  const pending = await propose(args, ctx);
  await link.close();
  registerCoderApproval(); // New non-client boot: register without installing the port.
  const offered = vi.fn();
  recoverAutoApprovalsOnBoot(offered);
  expect(offered).not.toHaveBeenCalled();
  await expect(resolveApproval(executing.id, "approved")).rejects.toThrow(
    "already executing",
  );
  expect((await resolveApproval(pending.id, "approved")).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Nothing was changed in Coder"),
  });
  expect(seen.map(({ op }) => op)).toEqual(Array(4).fill("prepare"));
});

test.each([
  [
    "certified none",
    { ok: false, code: "coder_changed", effects: "none" },
    "Nothing was changed in Coder: Coder changed since the proposal was prepared. Ask for a new proposal if still wanted.",
  ],
  [
    "possible",
    { ok: false, code: "coder_unavailable", effects: "possible" },
    uncertain,
  ],
  ["missing effects", { ok: false, code: "coder_unexpected" }, uncertain],
  [
    "malformed answer",
    {
      ok: false,
      code: "coder_changed",
      effects: "none",
      message: CODER_CANARY,
    },
    uncertain,
  ],
])(
  "applies once and trusts only a validated no-effect answer (%s)",
  async (_case, failure, message) => {
    const { seen } = await openEdge((request) =>
      request.op === "prepare"
        ? { ok: true, op: "prepare", proposal: remove }
        : failure,
    );
    const card = await propose(
      { operation: "delete", workspaceId: WS },
      context(),
    );
    const result = await resolveApproval(card.id, "approved");
    expect(result.card).toMatchObject({ status: "failed", error: message });
    expect(result.outcomePrompt).toContain(message);
    expect(JSON.stringify(result)).not.toContain(CODER_CANARY);
    await expect(resolveApproval(card.id, "approved")).rejects.toThrow(
      "already failed",
    );
    expect(seen.filter(({ op }) => op === "apply")).toEqual([
      { op: "apply", proposal: remove },
    ]);
  },
);

test.each([
  [
    "none",
    { effects: "none" },
    "Nothing was changed in Coder: Coder could not evaluate these parameter choices. Ask for a new proposal if still wanted.",
  ],
  ["possible", { effects: "possible" }, uncertain],
  ["missing", {}, uncertain],
  [
    "rich diagnostics",
    { effects: "none", parameters: [control], diagnostics: [] },
    uncertain,
  ],
  ["unknown field", { effects: "none", message: CODER_CANARY }, uncertain],
] as const)(
  "an approved configure form refusal preserves its write receipt (%s)",
  async (_case, fields, message) => {
    const { seen } = await openEdge((request) =>
      request.op === "prepare"
        ? { ok: true, op: "prepare", proposal: configure }
        : { ok: false, code: "coder_form_error", ...fields },
    );
    const card = await propose(
      {
        operation: "configure",
        workspaceId: WS,
        versionId: ACTIVE,
        changes: { disk: "128" },
      },
      context(),
    );
    const result = await resolveApproval(card.id, "approved");
    expect(result.card).toMatchObject({ status: "failed", error: message });
    expect(result.outcomePrompt).toContain(message);
    expect(seen.filter(({ op }) => op === "apply")).toEqual([
      { op: "apply", proposal: configure },
    ]);
  },
);

test("losing an apply reply fails the card, and reconnect does not replay it", async () => {
  let cut = () => {};
  const { link, seen, peers } = await openEdge((request) => {
    if (request.op === "prepare")
      return { ok: true, op: "prepare", proposal: remove };
    cut();
    return undefined;
  });
  cut = () => peers[0]!.end("lost reply");
  const card = await propose(
    { operation: "delete", workspaceId: WS },
    context(),
  );
  expect((await resolveApproval(card.id, "approved")).card).toMatchObject({
    status: "failed",
    error: uncertain,
  });
  await vi.waitFor(() => expect(link.connectionState()).toBe("connected"), {
    timeout: 5000,
  });
  expect(peers).toHaveLength(2);
  await expect(resolveApproval(card.id, "approved")).rejects.toThrow(
    "already failed",
  );
  expect(seen.map(({ op }) => op)).toEqual(["prepare", "apply"]);
});

test("reads use closed requests and config returns current values without masked data", async () => {
  const { seen } = await openEdge((request) => {
    if (request.op === "config")
      return {
        ok: true,
        op: "config",
        status: "running",
        parameters: [control, hidden],
        diagnostics: [],
        problems: [],
        fromVersion: configure.fromVersion,
        toVersion: configure.toVersion,
        activeVersionId: ACTIVE,
        added: configure.added,
        removed: configure.removed,
      };
    if (request.op === "form")
      return {
        ok: false,
        code: "coder_form_error",
        parameters: [control, hidden],
        diagnostics: [
          { severity: "error", code: "fixture.invalid", parameter: "disk" },
        ],
      };
    if (request.op === "get") return { ok: false, code: "coder_gone" };
    if (request.op === "templates")
      return { ok: true, op: "templates", templates: [] };
    if (request.op === "versions")
      return { ok: true, op: "versions", versions: [] };
    if (request.op === "presets")
      return {
        ok: true,
        op: "presets",
        presets: [
          {
            id: PRESET,
            name: "Fixture",
            description: "",
            default: false,
            values: [{ name: "hidden", masked: true }],
          },
        ],
      };
    return { ok: true, op: request.op, workspaces: [], truncated: false };
  });
  const ctx = context();
  expect(
    (await tool("workspaces_read", { op: "list" }, ctx)).details,
  ).toMatchObject({ workspaces: [] });
  await expect(
    tool("workspaces_read", { op: "get", workspaceId: WS }, ctx),
  ).rejects.toThrow("no longer exists");
  const result = await tool("workspaces_read", config, ctx);
  expect(result.details).toMatchObject({
    parameters: [{ value: "64" }, { masked: true }],
    added: configure.added,
  });
  expect(JSON.stringify(result)).not.toContain(CODER_CANARY);
  expect(
    (await tool("templates_read", { op: "templates" }, ctx)).details,
  ).toMatchObject({ templates: [] });
  expect(
    (
      await tool(
        "templates_read",
        { op: "versions", templateId: TEMPLATE },
        ctx,
      )
    ).details,
  ).toMatchObject({ versions: [] });
  expect(
    (await tool("templates_read", { op: "presets", versionId: ACTIVE }, ctx))
      .details,
  ).toMatchObject({
    presets: [{ values: [{ name: "hidden", masked: true }] }],
  });
  await expect(
    tool(
      "templates_read",
      { op: "form", versionId: ACTIVE, choices: { tools: ["one"] } },
      ctx,
    ),
  ).rejects.toThrow(/Disk.*fixture\.invalid/);
  expect(seen).toEqual([
    { op: "list" },
    { op: "get", workspaceId: WS },
    config,
    { op: "templates" },
    { op: "versions", templateId: TEMPLATE },
    { op: "presets", versionId: ACTIVE },
    { op: "form", versionId: ACTIVE, choices: { tools: '["one"]' } },
  ]);
  expect(approvalsForSession(ctx.session.sessionId)).toEqual([]);
});

test("start and extend send one direct call each, report queue/deadline, and reject alternate inputs", async () => {
  const deadline = "2099-01-01T04:05:06.123456Z";
  const { seen } = await openEdge((request) =>
    request.op === "start"
      ? { ...receipt("start"), op: "start" }
      : {
          ok: true,
          op: "extend",
          workspaceId: WS,
          workspaceName: "old-box",
          outcome: "extended",
          deadline,
        },
  );
  const ctx = context();
  expect(
    (await tool("workspace_start", { workspaceId: WS }, ctx)).details,
  ).toMatchObject({
    outcome: "queued",
    summary: "Start queued for old-box (build #8). Check that it is running.",
  });
  expect(
    (await tool("workspace_extend", { workspaceId: WS, hours: 24 }, ctx))
      .details,
  ).toMatchObject({
    deadline,
    summary: `Deadline for old-box moved to ${deadline}.`,
  });
  for (const [name, args] of [
    ["workspace_manage", { operation: "apply", proposal: remove }],
    [
      "workspace_manage",
      { operation: "delete", workspaceId: WS, proposal: remove },
    ],
    ["workspace_manage", { operation: "delete", workspaceId: [WS, CREATED] }],
    [
      "workspace_manage",
      { operation: "configure", workspaceId: WS, changes: {} },
    ],
    [
      "workspace_manage",
      {
        operation: "create",
        name: "new-box",
        versionId: ACTIVE,
        choices: { bad: [1, CODER_CANARY] },
      },
    ],
    ["workspace_start", { workspaceId: WS, versionId: ACTIVE }],
    ["workspace_extend", { workspaceId: WS, hours: 25 }],
    ["workspaces_read", { op: "apply", proposal: remove }],
    ["templates_read", { op: "form", versionId: ACTIVE, ownerId: CODER_OWNER }],
  ] as const)
    await expect(tool(name, args, ctx)).rejects.toThrow(
      /^Invalid Coder tool inputs\./,
    );
  expect(seen).toEqual([
    { op: "start", workspaceId: WS },
    { op: "extend", workspaceId: WS, hours: 24 },
  ]);
  expect(approvalsForSession(ctx.session.sessionId)).toEqual([]);
});

test("tool failures distinguish unavailable, unconfigured and unconnected Coder, without leaking a malformed answer", async () => {
  const ctx = context();
  const args = { op: "list" };
  await expect(tool("workspaces_read", args, ctx)).rejects.toThrow(
    "not connected to a client gateway",
  );
  const replies = [
    { ok: false, code: "coder_not_configured" },
    { ok: false, code: "coder_not_connected" },
    { ok: false, code: "integration_rejected" },
    {
      ok: false,
      code: "coder_form_error",
      parameters: [{ ...hidden, value: CODER_CANARY }],
      diagnostics: [],
    },
  ];
  const { seen } = await openEdge(() => replies.shift());
  await expect(tool("workspaces_read", args, ctx)).rejects.toThrow(
    "has not configured Coder workspaces",
  );
  await expect(tool("workspaces_read", args, ctx)).rejects.toThrow(
    "Connect your Coder account",
  );
  await expect(tool("workspaces_read", args, ctx)).rejects.toThrow(
    "Coder rejected the token",
  );
  await expect(
    tool("templates_read", { op: "form", versionId: ACTIVE }, ctx),
  ).rejects.toThrow(/^The Coder request did not return a usable answer\.$/);
  expect(seen.map(({ op }) => op)).toEqual(["list", "list", "list", "form"]);
});

test("caller cancellation reaches the peer, is uncertain after send, and cannot create a card", async () => {
  let received = () => {};
  const cancelled = vi.fn();
  const { seen } = await openEdge(
    (request, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled();
            resolve(
              request.op === "prepare"
                ? { ok: true, op: "prepare", proposal: remove }
                : { ...receipt("start"), op: "start" },
            );
          },
          { once: true },
        );
        received();
      }),
  );
  const ctx = context();
  for (const op of ["workspace_start", "workspace_manage"]) {
    const sent = new Promise<void>((resolve) => {
      received = resolve;
    });
    const controller = new AbortController();
    const running = tool(
      op,
      op === "workspace_start"
        ? { workspaceId: WS }
        : { operation: "delete", workspaceId: WS },
      { ...ctx, signal: controller.signal },
    );
    await Promise.all([
      expect(running).rejects.toThrow(
        op === "workspace_start" ? uncertain : "cancelled",
      ),
      sent.then(() => controller.abort()),
    ]);
  }
  await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(2));
  expect(seen.map(({ op }) => op)).toEqual(["start", "prepare"]);
  expect(approvalsForSession(ctx.session.sessionId)).toEqual([]);
});
