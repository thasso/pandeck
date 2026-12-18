// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppSettings,
  ClientMessage,
  ContextInfo,
  ServerMessage,
} from "@assistant/shared";
import { useAssistant } from "./useAssistant.ts";
import { resetFailureHomes, setFailureHomes } from "../lib/messageArrival.ts";
import type { GatewayReplaceOutcome } from "../lib/settingSources.ts";
import { newSessionShell } from "../lib/newSessionShell.ts";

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
/** The panel's connection unless a test mounts the main one (F021). */
let isolated = true;

function Harness() {
  latest = useAssistant({ isolated });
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
  isolated = true;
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
    claim("gateway-settings-replace");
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

const C4 = "Your gateway couldn't replace its settings. Try again later.";
const NO_ANSWER = "The server did not answer. Try again.";
const S8 =
  "Your gateway is offline, so this shared setting can't be changed now. Try again later, or change it only on this box.";

/** Views session `s1` with a run in progress and one live stream. */
async function streaming(socket: EchoSocket): Promise<void> {
  const contextInfo: ContextInfo = {
    sessionId: "s1",
    updatedAt: 1,
    messageCounts: {
      user: 0,
      assistant: 0,
      toolCalls: 0,
      toolResults: 0,
      total: 0,
    },
    tokenUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  await receive(
    socket,
    {
      type: "snapshot",
      state: {
        sessionId: "s1",
        harness: "pi",
        agentType: "assistant",
        thinkingLevel: "off",
      },
      contextInfo,
      snapshot: {
        sessionId: "s1",
        runState: "running",
        timeline: [],
        timelineStart: 0,
        totalEntryCount: 0,
        streaming: [],
      },
    } as ServerMessage,
    {
      type: "event",
      sessionId: "s1",
      event: { type: "messageStarted", streamId: "m1" },
    } as ServerMessage,
  );
  expect(latest!.state.runState).toBe("running");
  expect(latest!.state.liveStreams.length).toBe(1);
}

/** The chat as the user sees it: unchanged by any settings failure. */
function expectChatUntouched(): void {
  expect(latest!.state.error).toBeNull();
  expect(latest!.state.runState).toBe("running");
  expect(latest!.state.liveStreams.length).toBe(1);
}

describe("F007 a settings action never sent before its terminal", () => {
  /** Drops the socket, then runs `start` while there is none. */
  async function whileDisconnected(socket: EchoSocket, start: () => void) {
    vi.useFakeTimers();
    await act(async () => socket.close());
    await act(async () => start());
  }

  /** Opens the replacement socket `afterMs` later (1 s retry). */
  async function reconnect(
    previous: EchoSocket,
    afterMs = 60_000,
  ): Promise<EchoSocket> {
    await act(async () => vi.advanceTimersByTime(afterMs));
    const next = EchoSocket.instances.at(-1)!;
    expect(next).not.toBe(previous);
    await act(async () => next.open());
    await receive(next, readyMessage());
    return next;
  }

  for (const type of ["setSettingOverride", "clearSettingOverride"] as const)
    it(`${type}: times out once and never goes on a later socket`, async () => {
      const socket = await connect();
      await whileDisconnected(socket, () => latest!.actions[type](PATHS));
      expect(sentOf(socket, type)).toEqual([]);
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(
        latest!.state.settingOverrideActions["sessionNaming.enabled"],
      ).toMatchObject({ busy: false, error: NO_ANSWER });
      const next = await reconnect(socket);
      expect(sentOf(next, type)).toEqual([]);
      expect(
        latest!.state.settingOverrideActions["sessionNaming.enabled"],
      ).toMatchObject({ busy: false, error: NO_ANSWER });
    });

  it("Replace: fails once with C4 and no destructive Replace goes later", async () => {
    const socket = await connect();
    await receive(socket, {
      type: "settings",
      settings: { skills: {} } as unknown as AppSettings,
      sharedSettings: { state: "live" },
      settingSources: { "sessionNaming.enabled": "gateway" },
      gatewayValues: {},
    } as ServerMessage);
    claim("gateway-settings-replace");
    const outcomes: GatewayReplaceOutcome[] = [];
    await whileDisconnected(socket, () =>
      latest!.actions.replaceGatewaySettings((outcome) =>
        outcomes.push(outcome),
      ),
    );
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(outcomes).toEqual([{ type: "failed", message: C4 }]);
    const next = await reconnect(socket);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(
      EchoSocket.instances.flatMap((one) =>
        sentOf(one, "replaceGatewaySettings"),
      ),
    ).toEqual([]);
    expect(sentOf(next, "replaceGatewaySettings")).toEqual([]);
    expect(outcomes).toHaveLength(1);
    expect(toasts).toEqual([]);
  });

  it("one sent on a socket that opens before its deadline still goes, once", async () => {
    const socket = await connect();
    await whileDisconnected(socket, () =>
      latest!.actions.setSettingOverride(PATHS),
    );
    const next = await reconnect(socket, 2_000);
    const sent = sentOf(next, "setSettingOverride");
    expect(sent).toHaveLength(1);
    const { requestId } = sent[0] as { requestId: string };
    await receive(next, {
      type: "mutationSettled",
      requestId,
    } as ServerMessage);
    expect(latest!.state.settingOverrideActions).toEqual({});
  });
});

describe("F009 a settings refusal stays the settings'", () => {
  it("a late override refusal after its timeout lands on its control, not the chat or its stream", async () => {
    const socket = await connect();
    await streaming(socket);
    claim(CONTROL);
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const requestId = requestIdOf(socket, "setSettingOverride");
    await act(async () => vi.advanceTimersByTime(30_000));
    await receive(socket, {
      type: "error",
      message: "Failed to save settings",
      requestId,
    });
    expectChatUntouched();
    expect(
      latest!.state.settingOverrideActions["sessionNaming.enabled"],
    ).toEqual({ requestId, busy: false, error: "Failed to save settings" });
    expect(toasts).toEqual([]);
  });

  it("a late override refusal after navigating away is announced, not the chat's", async () => {
    const socket = await connect();
    await streaming(socket);
    claim(CONTROL);
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const requestId = requestIdOf(socket, "setSettingOverride");
    claim();
    await act(async () => vi.advanceTimersByTime(30_000));
    await receive(socket, {
      type: "error",
      message: "Failed to save settings",
      requestId,
    });
    expectChatUntouched();
    expect(toasts).toEqual([NO_ANSWER, "Failed to save settings"]);
  });

  it("a late Replace refusal after its timeout is never the chat's", async () => {
    const socket = await connect();
    await streaming(socket);
    claim("gateway-settings-replace");
    vi.useFakeTimers();
    const outcomes: GatewayReplaceOutcome[] = [];
    await act(async () =>
      latest!.actions.replaceGatewaySettings((outcome) =>
        outcomes.push(outcome),
      ),
    );
    const requestId = requestIdOf(socket, "replaceGatewaySettings");
    await act(async () => vi.advanceTimersByTime(30_000));
    await receive(socket, { type: "error", message: C4, requestId });
    expectChatUntouched();
    expect(outcomes).toEqual([{ type: "failed", message: C4 }]);
    expect(toasts).toEqual([]);
  });

  it("an ordinary save's S8 is its toast, as it is, and leaves the chat and its stream alone", async () => {
    const socket = await connect();
    await streaming(socket);
    await act(async () =>
      latest!.actions.updateSettings({
        profile: { displayName: "Box" },
      } as Partial<AppSettings>),
    );
    const requestId = requestIdOf(socket, "updateSettings");
    await receive(socket, { type: "error", message: S8, requestId });
    expectChatUntouched();
    expect(toasts).toEqual([S8]);
  });

  it("a skill toggle's refusal is its toast, not the chat's", async () => {
    const socket = await connect();
    await streaming(socket);
    await act(async () => latest!.actions.setSkillEnabled("example", true));
    const requestId = requestIdOf(socket, "updateSettings");
    await receive(socket, {
      type: "error",
      message: "Failed to save settings: synthetic",
      requestId,
    });
    expectChatUntouched();
    expect(toasts).toEqual(["Failed to save settings: synthetic"]);
  });

  it("an unrelated chat error still reaches the chat", async () => {
    const socket = await connect();
    await streaming(socket);
    await receive(socket, { type: "error", message: "Synthetic chat failure" });
    expect(latest!.state.error).toBe("Synthetic chat failure");
  });
});

const G1 =
  "Your gateway couldn't save this shared setting. Try again later, or change it only on this box.";
const PAUSE_CONTROL = "schedules:pause";

describe("F009 Schedules' Pause all is a settings request", () => {
  it.each([S8, G1])(
    "a late refusal after its timeout is a settings toast, never the chat's: %s",
    async (message) => {
      const socket = await connect();
      await streaming(socket);
      claim(PAUSE_CONTROL);
      vi.useFakeTimers();
      await act(async () => latest!.actions.setSchedulesPaused(true));
      const requestId = requestIdOf(socket, "setSchedulesPaused");
      await act(async () => vi.advanceTimersByTime(30_001));
      expectChatUntouched();
      expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
        status: "error",
        error: NO_ANSWER,
      });
      expect(toasts).toEqual([]);
      // The exact frame the server stamps for a failed queued save.
      await receive(socket, { type: "error", message, requestId });
      expect({
        error: latest!.state.error,
        runState: latest!.state.runState,
        streams: latest!.state.liveStreams.length,
      }).toEqual({ error: null, runState: "running", streams: 1 });
      expect(toasts).toEqual([message]);
      // Owned by its id even once the bounded owner record drops it.
      expect(requestId).toMatch(/^settings:/);
      expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
        status: "error",
        error: NO_ANSWER,
      });
      // An unrelated chat error after it still reaches the chat.
      await receive(socket, {
        type: "error",
        message: "Synthetic chat failure",
      });
      expect(latest!.state.error).toBe("Synthetic chat failure");
    },
  );

  it("a pending refusal stays on its control: one terminal, the lock released, no toast", async () => {
    const socket = await connect();
    await streaming(socket);
    claim(PAUSE_CONTROL);
    await act(async () => latest!.actions.setSchedulesPaused(true));
    const requestId = requestIdOf(socket, "setSchedulesPaused");
    await receive(socket, { type: "error", message: G1, requestId });
    expectChatUntouched();
    expect(toasts).toEqual([]);
    expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
      status: "error",
      error: G1,
    });
    // A second answer for the same request changes nothing.
    await receive(socket, { type: "mutationSettled", requestId });
    expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
      status: "error",
      error: G1,
    });
    await act(async () => latest!.actions.setSchedulesPaused(true));
    expect(sentOf(socket, "setSchedulesPaused")).toHaveLength(2);
  });

  it("a pending refusal whose control has left is announced once", async () => {
    const socket = await connect();
    await streaming(socket);
    await act(async () => latest!.actions.setSchedulesPaused(true));
    const requestId = requestIdOf(socket, "setSchedulesPaused");
    await receive(socket, { type: "error", message: S8, requestId });
    expectChatUntouched();
    expect(toasts).toEqual([S8]);
  });

  it("a settled Pause all is silent and leaves the chat alone", async () => {
    const socket = await connect();
    await streaming(socket);
    claim(PAUSE_CONTROL);
    await act(async () => latest!.actions.setSchedulesPaused(true));
    const requestId = requestIdOf(socket, "setSchedulesPaused");
    await receive(socket, { type: "mutationSettled", requestId });
    expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
      status: "ready",
    });
    expectChatUntouched();
    expect(toasts).toEqual([]);
  });
});

const INTEGRATION_SAVES = [
  "updateJiraSettings",
  "updateConfluenceSettings",
  "updateTempoSettings",
  "updateGoogleSettings",
  "updateSlackSettings",
  "updateBraveSettings",
  "updateContext7Settings",
  "updateGithubSettings",
  "updateForgejoSettings",
] as const;

describe("F009 every settings caller, however many requests follow", () => {
  it.each(INTEGRATION_SAVES)(
    "%s is a settings request: its refusal is its toast, as it is, and leaves the chat and its stream alone",
    async (action) => {
      const socket = await connect();
      await streaming(socket);
      await act(async () =>
        (latest!.actions[action] as (patch: unknown) => void)({
          enabled: true,
        }),
      );
      expect(sentOf(socket, action)).toHaveLength(1);
      const requestId = requestIdOf(socket, action);
      expect(requestId).toMatch(/^settings:/);
      await receive(socket, { type: "error", message: S8, requestId });
      expectChatUntouched();
      expect(toasts).toEqual([S8]);
    },
  );

  it("every settings action names itself in its request id", async () => {
    const socket = await connect();
    await act(async () => {
      latest!.actions.setSettingOverride(PATHS);
      latest!.actions.clearSettingOverride(["sessionNaming.provider"]);
      latest!.actions.replaceGatewaySettings(() => {});
      latest!.actions.updateSettings({
        profile: { displayName: "Box" },
      } as Partial<AppSettings>);
      latest!.actions.setSkillEnabled("example", true);
    });
    for (const type of [
      "setSettingOverride",
      "clearSettingOverride",
      "replaceGatewaySettings",
      "updateSettings",
    ] as const)
      for (const message of sentOf(socket, type))
        expect((message as { requestId: string }).requestId).toMatch(
          /^settings:/,
        );
    expect(sentOf(socket, "updateSettings")).toHaveLength(2);
  });

  it("a late override refusal after 64 newer settings requests is still the settings'", async () => {
    const socket = await connect();
    await streaming(socket);
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const first = requestIdOf(socket, "setSettingOverride");
    await act(async () => vi.advanceTimersByTime(30_000));
    toasts.length = 0;
    for (let i = 0; i < 32; i++)
      await act(async () => {
        latest!.actions.setSettingOverride(PATHS);
        latest!.actions.updateSettings({
          profile: { displayName: `Synthetic ${i}` },
        } as Partial<AppSettings>);
      });
    await act(async () => vi.advanceTimersByTime(30_000));
    toasts.length = 0;
    await receive(socket, {
      type: "error",
      message: "Failed to save settings",
      requestId: first,
    });
    expectChatUntouched();
    expect(toasts).toEqual(["Failed to save settings"]);
  });

  it("an ordinary save still waiting behind 65 newer ones keeps its refusal the settings'", async () => {
    const socket = await connect();
    await streaming(socket);
    for (let i = 0; i < 66; i++)
      await act(async () =>
        latest!.actions.updateSettings({
          profile: { displayName: `Synthetic ${i}` },
        } as Partial<AppSettings>),
      );
    const first = (sentOf(socket, "updateSettings")[0] as { requestId: string })
      .requestId;
    await receive(socket, { type: "error", message: S8, requestId: first });
    expectChatUntouched();
    expect(toasts).toEqual([S8]);
  });

  it("an error for any other request still reaches the chat", async () => {
    const socket = await connect();
    await streaming(socket);
    await receive(socket, {
      type: "error",
      message: "Synthetic chat failure",
      requestId: "synthetic-unrelated",
    });
    expect(latest!.state.error).toBe("Synthetic chat failure");
  });
});

const SAVE_AND_TEST = [
  ["saveAndTestJiraSettings", "jiraStatus"],
  ["saveAndTestConfluenceSettings", "confluenceStatus"],
  ["saveAndTestTempoSettings", "tempoStatus"],
] as const;

describe("F009 Jira, Confluence and Tempo's Save and test save first", () => {
  it.each(SAVE_AND_TEST)(
    "%s: the server's shared-save refusal, answered to the frame sent, is its toast and leaves the chat and its stream alone",
    async (action) => {
      const socket = await connect();
      await streaming(socket);
      await act(async () => latest!.actions[action]({ enabled: true }));
      const [sent, ...more] = sentOf(socket, action);
      expect(more).toEqual([]);
      // The reply the server's `handle` sends: the error stamped with the
      // frame's id, if it had one.
      const requestId = (sent as { requestId?: string } | undefined)?.requestId;
      await receive(socket, {
        type: "error",
        message: S8,
        ...(requestId !== undefined ? { requestId } : {}),
      });
      expectChatUntouched();
      expect(requestId).toMatch(/^settings:/);
      expect(toasts).toEqual([S8]);
    },
  );

  it.each(SAVE_AND_TEST)(
    "%s: a save that lands keeps its status and settles silently",
    async (action, statusType) => {
      const socket = await connect();
      await streaming(socket);
      await act(async () => latest!.actions[action]({ enabled: true }));
      const requestId = requestIdOf(socket, action);
      const status = { ok: true, checkedAt: 1, message: "Synthetic" };
      await receive(
        socket,
        {
          type: statusType,
          status,
          settings: latest!.state.settings,
        } as ServerMessage,
        { type: "mutationSettled", requestId },
      );
      expectChatUntouched();
      expect(toasts).toEqual([]);
      expect(latest!.state[statusType]).toEqual(status);
    },
  );

  it.each(SAVE_AND_TEST)(
    "%s: a refusal after its 30 s deadline is still its toast, never the chat's",
    async (action) => {
      const socket = await connect();
      await streaming(socket);
      vi.useFakeTimers();
      await act(async () => latest!.actions[action]({ enabled: true }));
      const requestId = requestIdOf(socket, action);
      await act(async () => vi.advanceTimersByTime(30_000));
      // Its timeout is said, once, where its refusal goes (F018).
      expect(toasts).toEqual([NO_ANSWER]);
      await receive(socket, { type: "error", message: S8, requestId });
      expectChatUntouched();
      expect(toasts).toEqual([NO_ANSWER, S8]);
    },
  );

  it("the six gateway-checked Save and tests keep their check id and send no request id", async () => {
    const socket = await connect();
    const actions = [
      "saveAndTestGoogleSettings",
      "saveAndTestSlackSettings",
      "saveAndTestBraveSettings",
      "saveAndTestContext7Settings",
      "saveAndTestGithubSettings",
      "saveAndTestForgejoSettings",
    ] as const;
    await act(async () => {
      for (const action of actions)
        (
          latest!.actions[action] as (
            patch: unknown,
            options: { gatewayCheck: boolean },
          ) => void
        )({ enabled: true }, { gatewayCheck: true });
    });
    for (const action of actions) {
      const [sent, ...more] = sentOf(socket, action);
      expect(more).toEqual([]);
      expect(sent).toMatchObject({ checkId: 1 });
      expect("requestId" in sent!).toBe(false);
    }
  });

  it("an unrelated error after a Save and test refusal still reaches the chat", async () => {
    const socket = await connect();
    await streaming(socket);
    await act(async () =>
      latest!.actions.saveAndTestJiraSettings({ enabled: true }),
    );
    const requestId = requestIdOf(socket, "saveAndTestJiraSettings");
    await receive(socket, { type: "error", message: S8, requestId });
    expectChatUntouched();
    await receive(socket, { type: "error", message: "Synthetic chat failure" });
    expect(latest!.state.error).toBe("Synthetic chat failure");
  });
});

describe("F010 a settings timeout with no control on screen", () => {
  it("an override timeout is announced once its control has left", async () => {
    await connect();
    claim(CONTROL);
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    claim();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([NO_ANSWER]);
  });

  it("an override timeout stays in place while its control is on screen", async () => {
    await connect();
    claim(CONTROL);
    vi.useFakeTimers();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([]);
  });

  it("a Replace timeout is announced with C4 once its dialog has left", async () => {
    await connect();
    claim("gateway-settings-replace");
    vi.useFakeTimers();
    const outcomes: GatewayReplaceOutcome[] = [];
    await act(async () =>
      latest!.actions.replaceGatewaySettings((outcome) =>
        outcomes.push(outcome),
      ),
    );
    claim();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([C4]);
    expect(outcomes).toEqual([{ type: "failed", message: C4 }]);
  });
});

/** Drops the socket, then runs `start` while there is none. */
async function startWhileDisconnected(
  socket: EchoSocket,
  start: () => void,
): Promise<void> {
  vi.useFakeTimers();
  await act(async () => socket.close());
  await act(async () => start());
}

/** Opens the replacement socket `afterMs` later (1 s retry). */
async function reopen(previous: EchoSocket, afterMs = 60_000) {
  await act(async () => vi.advanceTimersByTime(afterMs));
  const next = EchoSocket.instances.at(-1)!;
  expect(next).not.toBe(previous);
  await act(async () => next.open());
  await receive(next, readyMessage());
  return next;
}

/** Every frame of `type` any socket ever sent. */
const everSent = (type: ClientMessage["type"]) =>
  EchoSocket.instances.flatMap((one) => sentOf(one, type));

describe("F018 no settings command goes after its terminal", () => {
  const SENDERS: [string, ClientMessage["type"], () => void][] = [
    ...INTEGRATION_SAVES.map(
      (action) =>
        [
          action,
          action,
          () =>
            (latest!.actions[action] as (patch: unknown) => void)({
              enabled: true,
            }),
        ] as [string, ClientMessage["type"], () => void],
    ),
    ...SAVE_AND_TEST.map(
      ([action]) =>
        [action, action, () => latest!.actions[action]({ enabled: true })] as [
          string,
          ClientMessage["type"],
          () => void,
        ],
    ),
    [
      "updateSettings",
      "updateSettings",
      () =>
        latest!.actions.updateSettings({
          profile: { displayName: "Synthetic" },
        } as Partial<AppSettings>),
    ],
    [
      "setSkillEnabled",
      "updateSettings",
      () => latest!.actions.setSkillEnabled("synthetic-skill", true),
    ],
    [
      "setSchedulesPaused",
      "setSchedulesPaused",
      () => latest!.actions.setSchedulesPaused(true),
    ],
  ];

  it.each(SENDERS)(
    "%s: never sent before its timeout, never sent after it, and the timeout is said once",
    async (_name, type, start) => {
      const socket = await connect();
      await startWhileDisconnected(socket, start);
      expect(sentOf(socket, type)).toEqual([]);
      await act(async () => vi.advanceTimersByTime(30_000));
      await reopen(socket);
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(everSent(type)).toEqual([]);
      expect(toasts).toEqual([NO_ANSWER]);
    },
  );

  it("withdraws only the request that ended: a newer one still waiting goes", async () => {
    const socket = await connect();
    await startWhileDisconnected(socket, () =>
      latest!.actions.updateGoogleSettings({ enabled: true }),
    );
    await act(async () => vi.advanceTimersByTime(20_000));
    await act(async () =>
      latest!.actions.updateGoogleSettings({ enabled: false }),
    );
    await act(async () => vi.advanceTimersByTime(10_000));
    const next = await reopen(socket, 1_000);
    expect(
      sentOf(next, "updateGoogleSettings").map(
        (message) => (message as { patch: unknown }).patch,
      ),
    ).toEqual([{ enabled: false }]);
    expect(toasts).toEqual([NO_ANSWER]);
  });

  it("one already sent is not sent again, its timeout is said once, and a late settle adds nothing", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    await act(async () =>
      latest!.actions.updateGoogleSettings({ enabled: true }),
    );
    const requestId = requestIdOf(socket, "updateGoogleSettings");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([NO_ANSWER]);
    await act(async () => socket.close());
    const next = await reopen(socket);
    expect(sentOf(next, "updateGoogleSettings")).toEqual([]);
    expect(everSent("updateGoogleSettings")).toHaveLength(1);
    await receive(next, { type: "mutationSettled", requestId });
    expect(toasts).toEqual([NO_ANSWER]);
  });

  it("a Pause all timeout stays on its control while it is on screen", async () => {
    const socket = await connect();
    claim(PAUSE_CONTROL);
    await startWhileDisconnected(socket, () =>
      latest!.actions.setSchedulesPaused(true),
    );
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
      status: "error",
      error: NO_ANSWER,
    });
    await reopen(socket);
    expect(everSent("setSchedulesPaused")).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it("an untimed command still goes on the next socket", async () => {
    const socket = await connect();
    await startWhileDisconnected(socket, () =>
      latest!.actions.testJiraSettings(),
    );
    const next = await reopen(socket);
    expect(sentOf(next, "testJiraSettings")).toHaveLength(1);
    expect(toasts).toEqual([]);
  });
});

describe("F019 a settings message leaves the chat's failure alone", () => {
  const FAILURE = "Synthetic first-send refusal";
  /** The failed first send's shell, read from the chat's error. */
  const shell = () =>
    newSessionShell({
      isNewChatRoute: true,
      firstSendPending: true,
      autoNamingEnabled: false,
      agentResponding: false,
      worktreeNarrationVisible: false,
      provisionFailed: false,
      error: latest!.state.error,
      sendLanded: false,
    });

  async function failed(socket: EchoSocket): Promise<void> {
    await receive(socket, { type: "error", message: FAILURE });
    expect(latest!.state.error).toBe(FAILURE);
    expect(shell().retryable).toBe(true);
  }

  it("a projection-only settings message keeps the error and its Retry", async () => {
    const socket = await connect();
    await failed(socket);
    await receive(socket, {
      type: "settings",
      settings: latest!.state.settings,
      sharedSettings: { state: "offline" },
      settingSources: { "sessionNaming.enabled": "gateway" },
      gatewayValues: {},
    } as ServerMessage);
    expect(latest!.state.settingSources.sharedSettings?.state).toBe("offline");
    expect(latest!.state.error).toBe(FAILURE);
    expect(shell()).toMatchObject({
      retryable: true,
      narration: { kind: "failed", detail: FAILURE },
    });
  });

  it("a real save's echo applies its values and keeps the error and its Retry", async () => {
    const socket = await connect();
    await failed(socket);
    await act(async () =>
      latest!.actions.updateSettings({
        profile: { displayName: "Synthetic" },
      } as Partial<AppSettings>),
    );
    const requestId = requestIdOf(socket, "updateSettings");
    await receive(
      socket,
      {
        type: "settings",
        settings: {
          ...latest!.state.settings,
          profile: { displayName: "Synthetic" },
        },
      } as ServerMessage,
      { type: "mutationSettled", requestId },
    );
    expect(latest!.state.settings.profile).toEqual({
      displayName: "Synthetic",
    });
    expect(latest!.state.error).toBe(FAILURE);
    expect(shell().retryable).toBe(true);
  });
});

/** Remounts the hook as the app's MAIN connection, with a fresh socket. */
async function mountMain(): Promise<void> {
  act(() => root?.unmount());
  EchoSocket.instances = [];
  isolated = false;
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root!.render(<Harness />);
    await Promise.resolve();
  });
}

/**
 * A staged first send on screen, in flight or failed with its Retry: it
 * claims every failure that names nothing (`arrivalHasHome`), plus `controls`.
 */
function stagedSendClaim(...controls: string[]) {
  setFailureHomes({
    viewedSessionId: null,
    stagedSend: { sessionId: null },
    openObjects: { project: [], task: [], schedule: [] },
    controls,
  });
}

describe("F021 a settings arrival keeps its own home on the main connection", () => {
  const TIMED: [string, ClientMessage["type"], () => void][] = [
    ...INTEGRATION_SAVES.map(
      (action) =>
        [
          action,
          action,
          () =>
            (latest!.actions[action] as (patch: unknown) => void)({
              enabled: true,
            }),
        ] as [string, ClientMessage["type"], () => void],
    ),
    ...SAVE_AND_TEST.map(
      ([action]) =>
        [action, action, () => latest!.actions[action]({ enabled: true })] as [
          string,
          ClientMessage["type"],
          () => void,
        ],
    ),
    [
      "updateSettings",
      "updateSettings",
      () =>
        latest!.actions.updateSettings({
          profile: { displayName: "Synthetic" },
        } as Partial<AppSettings>),
    ],
    [
      "setSkillEnabled",
      "updateSettings",
      () => latest!.actions.setSkillEnabled("synthetic-skill", true),
    ],
  ];

  beforeEach(mountMain);

  it.each(TIMED)(
    "%s: its timeout is its toast, once, while a staged first send claims what names nothing",
    async (_name, type, start) => {
      const socket = await connect();
      vi.useFakeTimers();
      await act(async () => start());
      expect(sentOf(socket, type)).toHaveLength(1);
      stagedSendClaim();
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(toasts).toEqual([NO_ANSWER]);
      expect(latest!.state.error).toBeNull();
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(toasts).toEqual([NO_ANSWER]);
    },
  );

  it.each(
    TIMED.flatMap(([name, type, start]) =>
      (
        [
          ["S8", S8],
          ["G1", G1],
        ] as const
      ).map(([label, message]) => [name, label, type, start, message] as const),
    ),
  )(
    "%s: a late %s refusal after its timeout is its toast, once, during a staged first send",
    async (_name, _label, type, start, message) => {
      const socket = await connect();
      vi.useFakeTimers();
      await act(async () => start());
      const requestId = requestIdOf(socket, type);
      stagedSendClaim();
      await act(async () => vi.advanceTimersByTime(30_000));
      await receive(socket, { type: "error", message, requestId });
      expect(toasts).toEqual([NO_ANSWER, message]);
      expect(latest!.state.error).toBeNull();
    },
  );

  it.each(TIMED)(
    "%s: a refusal before its deadline is its toast during a staged first send",
    async (_name, type, start) => {
      const socket = await connect();
      await act(async () => start());
      stagedSendClaim();
      await receive(socket, {
        type: "error",
        message: S8,
        requestId: requestIdOf(socket, type),
      });
      expect(toasts).toEqual([S8]);
      expect(latest!.state.error).toBeNull();
    },
  );

  it("a late Pause all refusal after its timeout is its toast during a staged first send", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    claim(PAUSE_CONTROL);
    await act(async () => latest!.actions.setSchedulesPaused(true));
    const requestId = requestIdOf(socket, "setSchedulesPaused");
    await act(async () => vi.advanceTimersByTime(30_000));
    // Its timeout is in place on the switch: no toast.
    expect(toasts).toEqual([]);
    stagedSendClaim(PAUSE_CONTROL);
    await receive(socket, { type: "error", message: G1, requestId });
    expect(toasts).toEqual([G1]);
    expect(latest!.state.error).toBeNull();
  });

  it("Pause all keeps its control home: in place while on screen, else its toast", async () => {
    const socket = await connect();
    stagedSendClaim(PAUSE_CONTROL);
    await act(async () => latest!.actions.setSchedulesPaused(true));
    await receive(socket, {
      type: "error",
      message: G1,
      requestId: requestIdOf(socket, "setSchedulesPaused"),
    });
    expect(toasts).toEqual([]);
    expect(latest!.state.scheduleMutations[PAUSE_CONTROL]).toMatchObject({
      status: "error",
      error: G1,
    });
    vi.useFakeTimers();
    stagedSendClaim();
    await act(async () => latest!.actions.setSchedulesPaused(false));
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([NO_ANSWER]);
  });

  it("a live override control still wins: in place on screen, its toast once it has left", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    stagedSendClaim(CONTROL);
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const first = requestIdOf(socket, "setSettingOverride");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([]);
    await receive(socket, { type: "error", message: S8, requestId: first });
    expect(toasts).toEqual([]);
    stagedSendClaim();
    await act(async () => latest!.actions.setSettingOverride(PATHS));
    const second = requestIdOf(socket, "setSettingOverride");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([NO_ANSWER]);
    await receive(socket, { type: "error", message: G1, requestId: second });
    expect(toasts).toEqual([NO_ANSWER, G1]);
    expect(latest!.state.error).toBeNull();
  });

  it("a refusal whose owner record was dropped is still the settings' toast", async () => {
    const socket = await connect();
    vi.useFakeTimers();
    await act(async () =>
      latest!.actions.updateGoogleSettings({ enabled: true }),
    );
    const first = requestIdOf(socket, "updateGoogleSettings");
    await act(async () => vi.advanceTimersByTime(30_000));
    for (let i = 0; i < 65; i++)
      await act(async () =>
        latest!.actions.updateSettings({
          profile: { displayName: `Synthetic ${i}` },
        } as Partial<AppSettings>),
      );
    await act(async () => vi.advanceTimersByTime(30_000));
    toasts.length = 0;
    stagedSendClaim();
    await receive(socket, { type: "error", message: S8, requestId: first });
    expect(toasts).toEqual([S8]);
    expect(latest!.state.error).toBeNull();
  });

  it("the staged first send still owns its own failures", async () => {
    const socket = await connect();
    stagedSendClaim();
    await receive(socket, { type: "error", message: "Synthetic refusal" });
    expect(toasts).toEqual([]);
    expect(latest!.state.error).toBe("Synthetic refusal");
    await receive(socket, {
      type: "error",
      message: "Synthetic other refusal",
      requestId: "synthetic-unrelated",
    });
    expect(toasts).toEqual([]);
    expect(latest!.state.error).toBe("Synthetic other refusal");
  });

  it("a panel connection never had the staged claim: its timeout is its toast too", async () => {
    act(() => root?.unmount());
    EchoSocket.instances = [];
    isolated = true;
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
    });
    const socket = await connect();
    vi.useFakeTimers();
    await act(async () =>
      latest!.actions.updateGoogleSettings({ enabled: true }),
    );
    expect(sentOf(socket, "updateGoogleSettings")).toHaveLength(1);
    stagedSendClaim();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(toasts).toEqual([NO_ANSWER]);
  });
});

/**
 * Task-1657: `writeSettings` sends only what an action changes. It shows the
 * change at once through the server's own `applySettingsWrite`, and a refusal
 * is owned like any settings request: its toast, a re-read, never the chat's.
 */
describe("Task-1657 a path-addressed settings write", () => {
  const CLAUDE = "claude-sdk:claude-sonnet-4-6";
  const GPT = "openai-codex:gpt-5.4";
  const MODELS = {
    hidden: [],
    order: [CLAUDE, GPT],
    compactionWindows: { [CLAUDE]: 150_000 },
  };

  async function withModels(socket: EchoSocket): Promise<void> {
    await receive(socket, {
      type: "settings",
      settings: {
        skills: {},
        profile: { displayName: "Box" },
        models: MODELS,
      } as unknown as AppSettings,
    });
  }

  it("sends the writes with a settings request id and applies one entry optimistically", async () => {
    const socket = await connect();
    await withModels(socket);
    const profile = latest!.state.settings.profile;
    await act(async () =>
      latest!.actions.writeSettings([
        { path: "models.compactionWindows", key: GPT, value: 255_616 },
      ]),
    );
    const [sent] = sentOf(socket, "writeSettings");
    expect(sent).toEqual({
      type: "writeSettings",
      writes: [{ path: "models.compactionWindows", key: GPT, value: 255_616 }],
      requestId: expect.stringMatching(/^settings:/),
    });
    expect(latest!.state.settings.models).toEqual({
      ...MODELS,
      compactionWindows: { [CLAUDE]: 150_000, [GPT]: 255_616 },
    });
    // Another section is the same object; nothing else was rebuilt.
    expect(latest!.state.settings.profile).toBe(profile);
  });

  it("two writes dispatched before a render both show", async () => {
    const socket = await connect();
    await withModels(socket);
    await act(async () => {
      latest!.actions.writeSettings([
        { path: "models.compactionWindows", key: CLAUDE, value: null },
      ]);
      latest!.actions.writeSettings([
        { path: "models.hidden", value: [CLAUDE] },
        { path: "models.order", value: [GPT] },
      ]);
    });
    expect(latest!.state.settings.models).toEqual({
      hidden: [CLAUDE],
      order: [GPT],
      compactionWindows: {},
    });
  });

  it("a refusal is its toast and a re-read, and leaves the chat and its stream alone", async () => {
    const socket = await connect();
    await withModels(socket);
    await streaming(socket);
    await act(async () =>
      latest!.actions.writeSettings([
        { path: "models.compactionWindows", key: GPT, value: 255_616 },
      ]),
    );
    const requestId = requestIdOf(socket, "writeSettings");
    const reads = sentOf(socket, "requestSettings").length;
    await receive(socket, {
      type: "error",
      message: "Failed to save settings: synthetic",
      requestId,
    });
    expectChatUntouched();
    expect(toasts).toEqual(["Failed to save settings: synthetic"]);
    expect(sentOf(socket, "requestSettings")).toHaveLength(reads + 1);
  });

  it("a gateway S8 is its toast, as it is", async () => {
    const socket = await connect();
    await withModels(socket);
    await act(async () =>
      latest!.actions.writeSettings([{ path: "models.hidden", value: [GPT] }]),
    );
    await receive(socket, {
      type: "error",
      message: S8,
      requestId: requestIdOf(socket, "writeSettings"),
    });
    expect(toasts).toEqual([S8]);
  });
});
