// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AppSettings,
  ClientMessage,
  ServerMessage,
  SkillToggles,
} from "@assistant/shared";
import { useAssistant } from "./useAssistant.ts";
import { useGatewayCheck } from "./useGatewayCheck.ts";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class EchoSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static instances: EchoSocket[] = [];
  readyState = EchoSocket.CONNECTING;
  sent: ClientMessage[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    EchoSocket.instances.push(this);
  }

  open(): void {
    this.readyState = EchoSocket.OPEN;
    this.onopen?.();
  }

  receive(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  send(source: string): void {
    this.sent.push(JSON.parse(source) as ClientMessage);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

let root: Root | null = null;
let latest: ReturnType<typeof useAssistant> | null = null;

function Harness() {
  latest = useAssistant({ isolated: true });
  return null;
}

function readyMessage(): ServerMessage {
  return {
    type: "ready",
    state: null,
    models: [],
    agents: [],
    settings: { skills: {} },
    speechToText: null,
    serverBuild: { version: "test" },
    slashCommands: [],
    contextInfo: null,
  } as unknown as ServerMessage;
}

beforeEach(async () => {
  EchoSocket.instances = [];
  vi.stubGlobal("WebSocket", EchoSocket);
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root!.render(<Harness />);
    await Promise.resolve();
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  latest = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connect(): Promise<EchoSocket> {
  const socket = EchoSocket.instances[0]!;
  await act(async () => socket.open());
  await act(async () => socket.receive(readyMessage()));
  return socket;
}

function writes(socket: EchoSocket) {
  return socket.sent.flatMap((message) =>
    message.type === "writeSettings" ? [message] : [],
  );
}

function requestIdOf(socket: EchoSocket, index: number): string {
  const requestId = writes(socket)[index]?.requestId;
  if (!requestId) throw new Error(`no settings write #${index}`);
  return requestId;
}

/** A skill toggle's one entry write (Task-1661). */
const skill = (name: string, value: "on" | "off") => [
  { path: "skills", key: name, value },
];

/**
 * One write's answer, in the order the server really produces it: the settings
 * echo comes out of `onWriteSettings`, then `handle` sends the settle naming
 * the request (`app/server/src/connection.ts`). Tests that skip the settle are
 * testing an echo that never says which write it belongs to.
 */
async function answer(
  socket: EchoSocket,
  requestId: string,
  skills: SkillToggles,
): Promise<void> {
  await act(async () => {
    socket.receive({
      type: "settings",
      settings: { skills } as unknown as AppSettings,
    });
    socket.receive({ type: "mutationSettled", requestId } as ServerMessage);
  });
}

it("does not reduce a skills write until the settings echo arrives", async () => {
  const socket = await connect();

  expect(latest!.state.settings.skills).toEqual({});

  await act(async () => latest!.actions.setSkillEnabled("notes", true));

  expect(latest!.state.settings.skills).toEqual({});
  const [update] = writes(socket);
  if (!update) throw new Error("missing settings write");
  expect(update.writes).toEqual(skill("notes", "on"));
  expect(update.requestId).toBeTypeOf("string");

  await act(async () => {
    socket.receive({
      type: "mutationSettled",
      requestId: update.requestId!,
    } as ServerMessage);
    socket.receive({
      type: "settings",
      settings: { skills: { notes: "on" } } as unknown as AppSettings,
    });
  });

  expect(latest!.state.settings.skills).toEqual({ notes: "on" });
});

it("sends two quick toggles as two independent entry writes", async () => {
  // Each write names only its own skill (Task-1661), so the second never has
  // to carry the first: the server applies both to what it holds.
  const socket = await connect();

  await act(async () => latest!.actions.setSkillEnabled("notes", true));
  await act(async () => latest!.actions.setSkillEnabled("triage", true));

  expect(writes(socket).map((write) => write.writes)).toEqual([
    skill("notes", "on"),
    skill("triage", "on"),
  ]);
  const [first, second] = [requestIdOf(socket, 0), requestIdOf(socket, 1)];
  expect(first).not.toBe(second);
  // Still nothing claimed on screen: both wait for the server.
  expect(latest!.state.settings.skills).toEqual({});

  await answer(socket, first, { notes: "on" });
  await answer(socket, second, { notes: "on", triage: "on" });

  expect(latest!.state.settings.skills).toEqual({ notes: "on", triage: "on" });
});

it("turning a pending skill back off writes only that skill off", async () => {
  const socket = await connect();

  await act(async () => latest!.actions.setSkillEnabled("notes", true));
  await act(async () => latest!.actions.setSkillEnabled("notes", false));

  expect(writes(socket).at(-1)?.writes).toEqual(skill("notes", "off"));
});

it("never carries an answered or stale echo into the next toggle", async () => {
  // An echo that disagrees with what was sent (the server dropped an entry),
  // or one that lags behind a later write, is never resent: each toggle
  // writes its own entry and nothing else.
  const socket = await connect();

  await act(async () => latest!.actions.setSkillEnabled("notes", true));
  await act(async () => latest!.actions.setSkillEnabled("triage", true));
  await answer(socket, requestIdOf(socket, 0), {});
  await act(async () => latest!.actions.setSkillEnabled("digest", true));

  expect(writes(socket).at(-1)?.writes).toEqual(skill("digest", "on"));
  expect(latest!.state.settings.skills).toEqual({});
});

it("re-reads the settings when a toggle is refused, and never re-sends it", async () => {
  const socket = await connect();

  await act(async () => latest!.actions.setSkillEnabled("notes", true));
  const reads = () =>
    socket.sent.filter((message) => message.type === "requestSettings").length;
  const before = reads();
  await act(async () =>
    socket.receive({
      type: "error",
      message: "Failed to save settings: EACCES",
      requestId: requestIdOf(socket, 0),
    } as ServerMessage),
  );
  expect(reads()).toBe(before + 1);
  await act(async () => latest!.actions.setSkillEnabled("triage", true));

  expect(writes(socket).map((write) => write.writes)).toEqual([
    skill("notes", "on"),
    skill("triage", "on"),
  ]);
  expect(latest!.state.settings.skills).toEqual({});
});

// --- Task-1631 plan v03 AC14: a gateway check whose reply the socket lost ---

let gatewayHarness: ReturnType<typeof useAssistant> | null = null;

/** A mounted client-mode GitHub section: the hook plus its section's check. */
function GatewayHarness() {
  const assistant = useAssistant({ isolated: true });
  gatewayHarness = assistant;
  useGatewayCheck(
    true,
    assistant.state.gatewayChecks.github,
    assistant.state.connected,
    () => assistant.actions.testGithubSettings({ gatewayCheck: true }),
  );
  return null;
}

function githubChecks(socket: EchoSocket) {
  return socket.sent.flatMap((message) =>
    message.type === "testGithubSettings" ? [message] : [],
  );
}

async function replyGithub(
  socket: EchoSocket,
  checkId: number | undefined,
  login: string,
): Promise<void> {
  await act(async () =>
    socket.receive({
      type: "githubStatus",
      status: {
        ok: true,
        checkedAt: 1,
        message: "No token on this machine.",
        gatewayPat: { state: "connected", login },
      },
      settings: gatewayHarness!.state.settings,
      ...(checkId !== undefined ? { checkId } : {}),
    } as ServerMessage),
  );
}

it("a disconnect retires a pending gateway check with its data; the mounted section checks again on reconnect and that reply settles", async () => {
  act(() => root?.unmount());
  EchoSocket.instances = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<GatewayHarness />);
      await Promise.resolve();
    });
    const first = await connect();
    // The section checked on open; the reply settles it.
    const [opened] = githubChecks(first);
    expect(opened?.checkId).toBe(1);
    await replyGithub(first, opened!.checkId, "acme-dev");
    expect(gatewayHarness!.state.gatewayChecks.github).toEqual({
      status: "ready",
      data: { state: "connected", login: "acme-dev" },
    });

    // "Check again", then the socket drops before the reply.
    await act(async () =>
      gatewayHarness!.actions.testGithubSettings({ gatewayCheck: true }),
    );
    expect(githubChecks(first).map((m) => m.checkId)).toEqual([1, 2]);
    expect(gatewayHarness!.state.gatewayChecks.github.status).toBe(
      "refreshing",
    );
    await act(async () => first.close());
    expect(gatewayHarness!.state.gatewayChecks.github).toEqual({
      status: "error",
      error: "connection_lost",
      data: { state: "connected", login: "acme-dev" },
    });

    // The reconnect: the section's one re-check goes on the new socket.
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    const second = EchoSocket.instances[1]!;
    await act(async () => second.open());
    expect(githubChecks(second).map((m) => m.checkId)).toEqual([3]);
    expect(gatewayHarness!.state.gatewayChecks.github).toEqual({
      status: "refreshing",
      data: { state: "connected", login: "acme-dev" },
    });
    // A reply to the lost check, were one to arrive, settles nothing.
    await replyGithub(second, 2, "stale-login");
    expect(gatewayHarness!.state.gatewayChecks.github.status).toBe(
      "refreshing",
    );
    await replyGithub(second, 3, "acme-new");
    expect(gatewayHarness!.state.gatewayChecks.github).toEqual({
      status: "ready",
      data: { state: "connected", login: "acme-new" },
    });
    expect(githubChecks(second)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    gatewayHarness = null;
  }
});

// --- Task-1632 AC16: the same lost reply on a client-mode Forgejo section ---

let forgejoHarness: ReturnType<typeof useAssistant> | null = null;

/** A mounted client-mode Forgejo section: the hook plus its section's check. */
function ForgejoGatewayHarness() {
  const assistant = useAssistant({ isolated: true });
  forgejoHarness = assistant;
  useGatewayCheck(
    true,
    assistant.state.gatewayChecks.forgejo,
    assistant.state.connected,
    () => assistant.actions.testForgejoSettings({ gatewayCheck: true }),
  );
  return null;
}

function forgejoChecks(socket: EchoSocket) {
  return socket.sent.flatMap((message) =>
    message.type === "testForgejoSettings" ? [message] : [],
  );
}

async function replyForgejo(
  socket: EchoSocket,
  checkId: number | undefined,
  login: string,
): Promise<void> {
  await act(async () =>
    socket.receive({
      type: "forgejoStatus",
      status: {
        ok: true,
        checkedAt: 1,
        message: `Authenticated as ${login}.`,
        gateway: { state: "connected", login },
      },
      settings: forgejoHarness!.state.settings,
      ...(checkId !== undefined ? { checkId } : {}),
    } as ServerMessage),
  );
}

it("Forgejo: a disconnect retires a pending gateway check with its data; the mounted section checks again on reconnect and that reply settles", async () => {
  act(() => root?.unmount());
  EchoSocket.instances = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<ForgejoGatewayHarness />);
      await Promise.resolve();
    });
    const first = await connect();
    const [opened] = forgejoChecks(first);
    expect(opened?.checkId).toBe(1);
    await replyForgejo(first, opened!.checkId, "alice");
    expect(forgejoHarness!.state.gatewayChecks.forgejo).toEqual({
      status: "ready",
      data: { state: "connected", login: "alice" },
    });

    await act(async () =>
      forgejoHarness!.actions.testForgejoSettings({ gatewayCheck: true }),
    );
    expect(forgejoChecks(first).map((m) => m.checkId)).toEqual([1, 2]);
    expect(forgejoHarness!.state.gatewayChecks.forgejo.status).toBe(
      "refreshing",
    );
    await act(async () => first.close());
    expect(forgejoHarness!.state.gatewayChecks.forgejo).toEqual({
      status: "error",
      error: "connection_lost",
      data: { state: "connected", login: "alice" },
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    const second = EchoSocket.instances[1]!;
    await act(async () => second.open());
    expect(forgejoChecks(second).map((m) => m.checkId)).toEqual([3]);
    expect(forgejoHarness!.state.gatewayChecks.forgejo).toEqual({
      status: "refreshing",
      data: { state: "connected", login: "alice" },
    });
    await replyForgejo(second, 2, "stale-login");
    expect(forgejoHarness!.state.gatewayChecks.forgejo.status).toBe(
      "refreshing",
    );
    await replyForgejo(second, 3, "bob");
    expect(forgejoHarness!.state.gatewayChecks.forgejo).toEqual({
      status: "ready",
      data: { state: "connected", login: "bob" },
    });
    expect(forgejoChecks(second)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    forgejoHarness = null;
  }
});

it("server mode: the Forgejo, Context7 and Brave tests send no checkId and leave their slices idle", async () => {
  const socket = await connect();
  await act(async () => {
    latest!.actions.testForgejoSettings();
    latest!.actions.saveAndTestForgejoSettings({ enabled: true });
    latest!.actions.testContext7Settings();
    latest!.actions.saveAndTestContext7Settings({ enabled: true });
    latest!.actions.testBraveSettings();
    latest!.actions.saveAndTestBraveSettings({ enabled: true });
  });
  const tests = socket.sent.filter((message) =>
    /^(saveAndT|t)est(Forgejo|Context7|Brave)Settings$/.test(message.type),
  );
  expect(tests).toHaveLength(6);
  for (const message of tests) expect("checkId" in message).toBe(false);
  for (const integration of ["forgejo", "context7", "brave"] as const)
    expect(latest!.state.gatewayChecks[integration]).toEqual({
      status: "idle",
    });
});
