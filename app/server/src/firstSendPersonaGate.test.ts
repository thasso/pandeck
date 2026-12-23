/**
 * The persona creation guard of a first send (`Connection.handleFirstSend`):
 * each engine names its gate (`harnesses/firstSend.ts` `personaGate`), and the
 * guard refuses before the view is claimed or anything is looked up.
 *
 * - pi passes the environment gate (`isAgentAvailable`).
 * - Claude refuses only the server-owned personas, so a Claude workshop stays
 *   creatable where pi's gate would refuse it.
 * - Claude's ownership refusal comes before the persona guard.
 *
 *   pnpm --filter @assistant/server test src/firstSendPersonaGate.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ServerMessage } from "@assistant/shared";
import type { WebSocket } from "ws";

const tmp = mkdtempSync(join(tmpdir(), "first-send-persona-gate-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(join(tmp, "data", "settings"), { recursive: true });
writeFileSync(
  join(tmp, "data", "settings", "app.json"),
  JSON.stringify({ claudeSdk: { enabled: true } }),
);

// The environment gate, steered per test; everything else is the real one.
const available = vi.fn<(kind: string) => boolean>(() => true);
vi.mock("./agents.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agents.ts")>()),
  isAgentAvailable: (kind: string) => available(kind),
}));

const { Connection } = await import("./connection.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const { piStore } = await import("./piSdk/piStore.ts");
const models = await import("./piSdk/models.ts");
const { createCredentialProfile } = await import("./credentialProfiles.ts");
const { attachClientMessageSocket } = await import("./clientMessageSocket.ts");
const { runFirstSend } = await import("./firstSendFlow.ts");
const { createSession } = await import("./harnesses/create.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { hub } = await import("./hub.ts");
const accounts = await import("./sessionAccount.ts");
const settings = await import("./settings.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  available.mockReset();
  available.mockReturnValue(true);
});

const claudeProfile = createCredentialProfile({
  name: "Claude account",
  provider: "claude",
});
const piProfile = createCredentialProfile({
  name: "Pi account",
  provider: "openai-codex",
});

/** A first send on a fresh connection, with every later step observed. */
function firstSend(msg: Record<string, unknown>) {
  const sent: Array<{ type: string; message?: string }> = [];
  const conn = new (
    Connection as unknown as new (ws: unknown) => {
      handleFirstSend: (msg: Record<string, unknown>) => Promise<void>;
      claimViewRequest: (target?: string) => number;
    }
  )({
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  });
  const claim = vi.spyOn(conn, "claimViewRequest");
  const claudeCreate = vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation(() => {
      throw new Error("reached the session");
    });
  const piCreate = vi.spyOn(piStore, "acquireNew").mockImplementation(() => {
    throw new Error("reached the session");
  });
  const modelLookup = vi.spyOn(models, "findModelForProfile");
  return {
    sent,
    claim,
    claudeCreate,
    piCreate,
    modelLookup,
    run: () =>
      conn.handleFirstSend({ text: "hello", clientRequestId: "creq", ...msg }),
  };
}

const unavailable = "Antigravity is not available in Pandeck yet.";

test("the socket refuses unavailable first sends, bootstrap, handoff and model changes before effects", async () => {
  const real = settings.getSettings();
  vi.spyOn(settings, "getSettings").mockReturnValue({
    ...real,
    claudeSdk: { ...real.claudeSdk, enabled: false },
  });
  const sent: ServerMessage[] = [];
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    send: (frame: string) => sent.push(JSON.parse(frame)),
  }) as unknown as WebSocket;
  const conn = new Connection(ws);
  const internals = conn as unknown as {
    claimViewRequest: () => void;
    provisionFirstSendWorktree: () => void;
    withViewedSession: () => void;
    ownershipForComment: () => {
      target: { kind: "worktree"; worktreeId: string };
    };
  };
  const claim = vi.spyOn(internals, "claimViewRequest");
  const provision = vi.spyOn(internals, "provisionFirstSendWorktree");
  const viewed = vi.spyOn(internals, "withViewedSession");
  vi.spyOn(internals, "ownershipForComment").mockReturnValue({
    target: { kind: "worktree", worktreeId: "fixture" },
  });
  const acquire = vi.spyOn(hub, "acquireById");
  const resolveAccount = vi.spyOn(accounts, "resolveSessionAccount");
  const handle = vi.spyOn(conn, "handle");
  attachClientMessageSocket(ws, conn);
  const send = async (msg: Record<string, unknown>) => {
    const calls = handle.mock.calls.length;
    ws.emit("message", JSON.stringify(msg));
    const result = handle.mock.results[calls];
    if (result?.type === "return") await result.value;
    return sent.at(-1);
  };
  const first = {
    type: "harnessSend",
    id: "draft-registered",
    agentType: "assistant",
    text: "hello",
    clientRequestId: "first-request",
    createWorktreeInProjectId: "fixture",
  };
  const boot = { type: "newSession", agentType: "assistant" };
  const handoff = { type: "attachComments", threadIds: ["fixture-thread"] };
  const model = { provider: "antigravity", id: "gemini-fixture" };
  try {
    for (const msg of [
      { ...first, harness: "antigravity" },
      { ...boot, harness: "antigravity" },
      { ...handoff, session: { kind: "new", harness: "antigravity" } },
    ])
      expect(await send(msg)).toEqual({
        type: "error",
        message: `Rejected ${msg.type} message: ${unavailable}`,
      });
    for (const msg of [
      {
        ...first,
        harness: "pi",
        modelProvider: model.provider,
        modelId: model.id,
        agent: "fixture-agent",
      },
      { ...first, harness: "claude-sdk", modelProvider: model.provider },
    ])
      expect(await send(msg)).toEqual({
        type: "error",
        message: unavailable,
        target: { type: "session", id: first.id },
        failedPromptClientRequestId: first.clientRequestId,
      });
    for (const msg of [
      { ...boot, model },
      { type: "setModel", ...model },
    ])
      expect(await send(msg)).toEqual({ type: "error", message: unavailable });
    expect(
      await send({
        ...handoff,
        session: { kind: "new", harness: "pi", modelProvider: model.provider },
      }),
    ).toMatchObject({
      type: "error",
      message: `Failed to attach comments: ${unavailable}`,
    });
    expect(claim).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    expect(viewed).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(resolveAccount).not.toHaveBeenCalled();
    expect(sessionStore.get(first.id)).toBeUndefined();
  } finally {
    conn.dispose();
  }
});

test("direct first send and create paths refuse before touching accounts or stores", async () => {
  const claimView = vi.fn();
  const refuse = vi.fn();
  const resolveAccount = vi.spyOn(accounts, "resolveSessionAccount");
  const open = vi.spyOn(piStore, "acquireNew");
  const provider = "antigravity";
  for (const [harness, modelProvider] of [
    ["pi", provider],
    ["antigravity", undefined],
  ] as const) {
    await expect(
      runFirstSend(
        {
          type: "harnessSend",
          harness: harness as never,
          id: "direct-first",
          agentType: "assistant",
          text: "hello",
          ...(modelProvider ? { modelProvider } : {}),
        },
        {
          claimView,
          refuse,
        } as never,
      ),
    ).resolves.toBeUndefined();
  }
  expect(refuse.mock.calls).toEqual(
    Array(2).fill([{ message: unavailable, onSession: true }]),
  );
  await expect(
    createSession({
      harness: "antigravity",
      agentType: "assistant",
      credentialProfileId: piProfile.id,
    } as never),
  ).rejects.toThrow(unavailable);
  await expect(
    createSession({
      harness: "pi",
      agentType: "assistant",
      credentialProfileId: piProfile.id,
      model: { provider, id: "fixture" } as never,
    }),
  ).rejects.toThrow(unavailable);
  expect(claimView).not.toHaveBeenCalled();
  expect(resolveAccount).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

test("a Claude send for a server-owned persona is refused before anything", async () => {
  for (const agentType of ["personal-assistant", "workflow-coordinator"]) {
    const send = firstSend({
      harness: "claude-sdk",
      id: `owned-${agentType}`,
      agentType,
      credentialProfileId: claudeProfile.id,
    });
    await send.run();
    assert.deepEqual(send.sent.at(-1), {
      type: "error",
      message: `The "${agentType}" agent cannot be created.`,
    });
    assert.equal(send.claim.mock.calls.length, 0, "no view claimed");
    assert.equal(send.claudeCreate.mock.calls.length, 0, "no session");
  }
});

test("a Claude workshop stays creatable where pi's environment gate refuses it", async () => {
  available.mockImplementation((kind) => kind !== "workshop");
  const send = firstSend({
    harness: "claude-sdk",
    id: "claude-workshop",
    agentType: "workshop",
    credentialProfileId: claudeProfile.id,
  });
  await assert.rejects(send.run(), /reached the session/);
  assert.ok(!send.sent.some((m) => m.type === "error"));
});

test("a pi send passes the environment gate before its account or model", async () => {
  available.mockImplementation((kind) => kind !== "workshop");
  const send = firstSend({
    harness: "pi",
    id: "pi-workshop",
    agentType: "workshop",
    credentialProfileId: piProfile.id,
    modelProvider: "openai-codex",
    modelId: "gpt-5",
  });
  await send.run();
  assert.deepEqual(send.sent.at(-1), {
    type: "error",
    message: `The "workshop" agent is not available.`,
  });
  assert.equal(send.claim.mock.calls.length, 0, "no view claimed");
  assert.equal(send.modelLookup.mock.calls.length, 0, "no model lookup");
  assert.equal(send.piCreate.mock.calls.length, 0, "no session");
});

test("Claude's ownership refusal comes before the persona guard", async () => {
  vi.spyOn(piStore, "getLiveById").mockImplementation((id) =>
    id === "pi-held" ? ({ id } as never) : undefined,
  );
  const send = firstSend({
    harness: "claude-sdk",
    id: "pi-held",
    agentType: "personal-assistant",
    credentialProfileId: claudeProfile.id,
  });
  await send.run();
  assert.equal(
    send.sent.at(-1)?.message,
    "Session pi-held belongs to the pi harness.",
  );
});
