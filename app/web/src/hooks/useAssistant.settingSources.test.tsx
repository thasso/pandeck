// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppSettings,
  ClientMessage,
  ServerMessage,
} from "@assistant/shared";
import { useAssistant } from "./useAssistant.ts";
import { resetFailureHomes, setFailureHomes } from "../lib/messageArrival.ts";
import type { GatewayReplaceOutcome } from "../lib/settingSources.ts";

const toasts: string[] = [];
vi.mock("../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showToast: (message: string) => toasts.push(message),
}));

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
  toasts.length = 0;
  resetFailureHomes();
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
  vi.useRealTimers();
  resetFailureHomes();
});

async function connect(): Promise<EchoSocket> {
  const socket = EchoSocket.instances[0]!;
  await act(async () => socket.open());
  await act(async () => socket.receive(readyMessage()));
  return socket;
}

const PATHS = ["sessionNaming.enabled"];
const CONTROL = "setting-override:sessionNaming.enabled";

function sentOf(socket: EchoSocket, type: ClientMessage["type"]) {
  return socket.sent.filter((message) => message.type === type);
}

function requestIdOf(socket: EchoSocket, type: ClientMessage["type"]): string {
  const message = sentOf(socket, type).at(-1) as
    { requestId?: string } | undefined;
  if (!message?.requestId) throw new Error(`no ${type} sent`);
  return message.requestId;
}

async function receive(socket: EchoSocket, ...messages: ServerMessage[]) {
  await act(async () => {
    for (const message of messages) socket.receive(message);
  });
}

function claim(...controls: string[]) {
  setFailureHomes({
    viewedSessionId: null,
    stagedSend: null,
    openObjects: { project: [], task: [], schedule: [] },
    controls,
  });
}

describe("the settings projection", () => {
  it("keeps where each value comes from, and forgets it when a message has none", async () => {
    const socket = await connect();
    await receive(socket, {
      type: "settings",
      settings: { skills: {} } as unknown as AppSettings,
      sharedSettings: { state: "live" },
      settingSources: { "sessionNaming.enabled": "box" },
      gatewayValues: { "sessionNaming.enabled": true },
    } as ServerMessage);
    expect(latest!.state.settingSources).toEqual({
      sharedSettings: { state: "live" },
      settingSources: { "sessionNaming.enabled": "box" },
      gatewayValues: { "sessionNaming.enabled": true },
    });

    await receive(socket, {
      type: "settings",
      settings: { skills: {} } as unknown as AppSettings,
    } as ServerMessage);
    expect(latest!.state.settingSources).toEqual({});
  });
});

describe("an override control", () => {
  it("sends the row's paths and stays busy until the write settles", async () => {
    const socket = await connect();
    await act(async () => latest!.actions.setSettingOverride(PATHS));

    const requestId = requestIdOf(socket, "setSettingOverride");
    expect(sentOf(socket, "setSettingOverride")).toEqual([
      { type: "setSettingOverride", paths: PATHS, requestId },
    ]);
    expect(
      latest!.state.settingOverrideActions["sessionNaming.enabled"],
    ).toEqual({ requestId, busy: true });

    // The echo alone does not end it: only the request's own answer does.
    await receive(socket, {
      type: "settings",
      settings: { skills: {} } as unknown as AppSettings,
    } as ServerMessage);
    expect(
      latest!.state.settingOverrideActions["sessionNaming.enabled"]?.busy,
    ).toBe(true);

    await receive(socket, {
      type: "mutationSettled",
      requestId,
    } as ServerMessage);
    expect(latest!.state.settingOverrideActions).toEqual({});
  });

  it("sends a model slot's four leaves to Use gateway value", async () => {
    const socket = await connect();
    const slot = [
      "sessionNaming.provider",
      "sessionNaming.modelId",
      "sessionNaming.thinkingLevel",
      "sessionNaming.credentialProfileId",
    ];
    await act(async () => latest!.actions.clearSettingOverride(slot));
    expect(sentOf(socket, "clearSettingOverride")).toEqual([
      {
        type: "clearSettingOverride",
        paths: slot,
        requestId: requestIdOf(socket, "clearSettingOverride"),
      },
    ]);
  });

  it("keeps a refusal on its control, not the chat, while it is on screen", async () => {
    const socket = await connect();
    claim(CONTROL);
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const requestId = requestIdOf(socket, "setSettingOverride");

    await receive(
      socket,
      { type: "error", message: "Failed to save settings", requestId },
      { type: "mutationSettled", requestId } as ServerMessage,
    );

    expect(
      latest!.state.settingOverrideActions["sessionNaming.enabled"],
    ).toEqual({ requestId, busy: false, error: "Failed to save settings" });
    expect(latest!.state.error).toBeNull();
    expect(toasts).toEqual([]);
  });

  it("announces a refusal whose control has left the page", async () => {
    const socket = await connect();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const requestId = requestIdOf(socket, "setSettingOverride");

    await receive(socket, {
      type: "error",
      message: "Failed to save settings",
      requestId,
    });

    expect(toasts).toEqual(["Failed to save settings"]);
    expect(latest!.state.error).toBeNull();
  });

  it("says the server did not answer when no answer comes", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const requestId = requestIdOf(socket, "setSettingOverride");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(
      latest!.state.settingOverrideActions["sessionNaming.enabled"],
    ).toEqual({
      requestId,
      busy: false,
      error: "The server did not answer. Try again.",
    });
  });

  it("stops being busy without a refusal when the connection drops", async () => {
    const socket = await connect();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    await act(async () => socket.close());
    expect(latest!.state.settingOverrideActions).toEqual({});
  });
});

describe("Replace gateway settings", () => {
  async function replace(socket: EchoSocket) {
    const outcomes: GatewayReplaceOutcome[] = [];
    await act(async () =>
      latest!.actions.replaceGatewaySettings((outcome) =>
        outcomes.push(outcome),
      ),
    );
    return {
      outcomes,
      requestId: requestIdOf(socket, "replaceGatewaySettings"),
    };
  }

  it("confirms with a toast once the gateway has replaced them", async () => {
    const socket = await connect();
    const { outcomes, requestId } = await replace(socket);
    expect(sentOf(socket, "replaceGatewaySettings")).toEqual([
      { type: "replaceGatewaySettings", requestId },
    ]);
    expect(outcomes).toEqual([]);

    await receive(socket, {
      type: "mutationSettled",
      requestId,
    } as ServerMessage);
    expect(outcomes).toEqual([{ type: "replaced" }]);
    expect(toasts).toEqual(["Gateway settings replaced with this box's."]);
  });

  it("hands a refusal to the open dialog and nowhere else", async () => {
    const socket = await connect();
    claim("gateway-settings-replace");
    const { outcomes, requestId } = await replace(socket);
    const offline =
      "Your gateway is offline, so its settings can't be replaced now. Try again when it's back.";

    await receive(socket, { type: "error", message: offline, requestId }, {
      type: "mutationSettled",
      requestId,
    } as ServerMessage);

    expect(outcomes).toEqual([{ type: "failed", message: offline }]);
    expect(toasts).toEqual([]);
    expect(latest!.state.error).toBeNull();
  });

  it("says the gateway couldn't replace them when no answer comes", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    const { outcomes } = await replace(socket);
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(outcomes).toEqual([
      {
        type: "failed",
        message: "Your gateway couldn't replace its settings. Try again later.",
      },
    ]);
    expect(toasts).toEqual([]);
  });

  it("reports an unknown outcome when the connection drops first", async () => {
    const socket = await connect();
    const { outcomes } = await replace(socket);
    await act(async () => socket.close());
    expect(outcomes).toEqual([{ type: "unknown" }]);
    expect(toasts).toEqual([]);
  });
});
