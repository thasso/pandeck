// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AssistantActions,
  HeldInputRemoval,
  UIState,
} from "../../hooks/useAssistant.ts";
import type { SessionChatHost } from "../../hooks/useSessionChat.tsx";
import type { Composer } from "../Composer.tsx";
import type { MessageList } from "../MessageList.tsx";
import { PanelSessionChat } from "./PanelSessionChat.tsx";

const seen = vi.hoisted(() => ({
  transcript: null as ComponentProps<typeof MessageList> | null,
  composer: null as ComponentProps<typeof Composer> | null,
  realComposer: false,
}));
vi.mock("../MessageList.tsx", () => ({
  MessageList: (props: ComponentProps<typeof MessageList>) => {
    seen.transcript = props;
    return <div data-testid="transcript" />;
  },
}));
vi.mock("../Composer.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../Composer.tsx")>();
  return {
    Composer: (props: ComponentProps<typeof Composer>) => {
      seen.composer = props;
      return seen.realComposer ? <actual.Composer {...props} /> : null;
    },
  };
});
// Presentation-only seam: expose the runtime panel while retaining the actual
// Panel -> SessionChat -> Composer -> ModelSelect wiring.
vi.mock("../ChatDockPanel.tsx", () => ({
  ChatDockPanel: ({
    children,
    title,
  }: {
    children: React.ReactNode;
    title: string;
  }) => (title === "Runtime" ? <div>{children}</div> : null),
}));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = {
  sessionId: "s1",
  harness: "pi",
  agentType: "assistant",
  thinkingLevel: "off",
} as NonNullable<UIState["session"]>;

function fixtureState(): UIState {
  return {
    connected: true,
    session: SESSION,
    messages: [],
    timeline: [],
    streaming: false,
    runProgress: null,
    models: [],
    settings: {
      appearance: {},
      models: { hidden: [], order: [] },
      speechToText: { enabled: false },
      speechConversation: {},
      speechSynthesis: {},
    },
    speechToText: null,
    slashCommands: [],
    contextInfo: null,
    timelineStart: 0,
    timelineRangePending: null,
    peerPromptCardOverrides: {},
    promptQueueStates: {},
    pullRequestCards: [],
    approvals: [],
    sessionFailures: {},
    backgroundWorkItems: [],
    liveStreams: [],
    skillLibrary: { status: "idle" },
    backgroundStopPending: [],
    backgroundStopAllPending: [],
  } as unknown as UIState;
}

const actions = {
  prompt: vi.fn(),
  forkSession: vi.fn(),
  createDraftSession: vi.fn(),
  setTopics: vi.fn(),
  resolveApproval: vi.fn(),
  rejectApprovals: vi.fn(),
  respondToQuestion: vi.fn(),
  revealApproval: vi.fn(),
} as unknown as AssistantActions;

const onPanelSessionChange = vi.fn();
const onNavigate = vi.fn();
const onForkSession = vi.fn();
const host = {
  sessions: [],
  view: {},
  accountModels: [],
  credentialProfiles: [],
  onNavigate,
  onOpenSession: vi.fn(),
  onOpenTask: vi.fn(),
  onOpenBackgroundWork: vi.fn(),
  onOpenWorktree: vi.fn(),
  onPanelSessionChange,
  onForkSession,
} as unknown as SessionChatHost;

let container: HTMLDivElement;
let root: Root;

const render = (visible = true, state = fixtureState(), pinned = false) =>
  act(async () => {
    root.render(
      <PanelSessionChat
        state={state}
        actions={actions}
        session={state.session ?? SESSION}
        host={host}
        visible={visible}
        pinned={pinned}
        draftStorageKey="test.panel-draft"
        title="Title"
        onOpenInMain={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  seen.transcript = null;
  seen.composer = null;
  seen.realComposer = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

for (const bound of ["openai-compatible-0123456789ab", "default"]) {
  it(`actual panel Composer disables foreign model controls when started on ${bound}`, async () => {
    seen.realComposer = true;
    Element.prototype.scrollIntoView = vi.fn();
    const endpoint = "openai-compatible-0123456789ab";
    const options = [
      {
        provider: endpoint,
        id: "llama3",
        name: "Endpoint Llama",
        reasoning: false,
        contextWindow: 32000,
      },
      {
        provider: "openai-codex",
        id: "gpt",
        name: "OpenAI GPT",
        reasoning: false,
        contextWindow: 32000,
      },
    ];
    const state = {
      ...fixtureState(),
      models: options,
      session: { ...SESSION, model: options[bound === endpoint ? 0 : 1] },
      messages: [
        {
          id: "m1",
          role: "user",
          blocks: [{ kind: "text", text: "already started" }],
        },
      ],
    } as unknown as UIState;
    const sessionHost = {
      ...host,
      sessions: [{ id: "s1", credentialProfileId: bound }],
      credentialProfiles: [
        {
          id: endpoint,
          name: "Endpoint account",
          provider: "openai-compatible",
          enabled: true,
        },
        {
          id: "default",
          name: "Default OpenAI",
          provider: "openai-codex",
          enabled: true,
        },
      ],
    } as unknown as SessionChatHost;
    await act(async () =>
      root.render(
        <PanelSessionChat
          state={state}
          actions={actions}
          session={state.session!}
          host={sessionHost}
          visible
          draftStorageKey={`picker-${bound}`}
          title="Started"
          onOpenInMain={() => {}}
        />,
      ),
    );
    const trigger = document.body.querySelector<HTMLButtonElement>(
      'button[title="Model"]',
    );
    expect(trigger).toBeTruthy();
    await act(async () => trigger!.click());
    const items = [...document.body.querySelectorAll('[role="option"]')];
    const endpointItem = items.find((item) =>
      item.textContent?.includes("Endpoint Llama"),
    );
    const openaiItem = items.find((item) =>
      item.textContent?.includes("OpenAI GPT"),
    );
    expect(endpointItem).toBeTruthy();
    expect(openaiItem).toBeTruthy();
    expect(endpointItem?.getAttribute("aria-disabled") === "true").toBe(
      bound !== endpoint,
    );
    expect(openaiItem?.getAttribute("aria-disabled") === "true").toBe(
      bound === endpoint,
    );
  });
}

it("retains the transcript without mounting the composer for a saved-only engine", async () => {
  const state = fixtureState();
  state.session = {
    ...SESSION,
    harness: "antigravity",
    pendingRuntime: {
      model: { provider: "claude-sdk", id: "sonnet" },
      thinkingLevel: "off",
      account: { kind: "automatic" },
      setBy: "user",
    },
  };
  await render(true, state, true);
  expect(container.querySelector("[data-testid=transcript]")).not.toBeNull();
  expect(container.textContent).toContain(
    "Antigravity is not available in Pandeck yet.",
  );
  expect(seen.composer).toBeNull();
  expect(seen.transcript).not.toBeNull();
  expect(seen.transcript?.onForkMessage).toBeUndefined();
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    ),
  );
  expect(actions.prompt).not.toHaveBeenCalled();
  expect(actions.createDraftSession).not.toHaveBeenCalled();
  await render(true, fixtureState(), true);
  expect(seen.composer).not.toBeNull();
});

it("lays the transcript in a flex column, the contract of its scroller", async () => {
  await render();
  const transcript = container.querySelector("[data-testid=transcript]");
  expect(transcript?.parentElement?.className).toContain("flex-col");
  expect(transcript?.parentElement?.className).toContain("min-h-0");
});

it("wires the center's approvals and questions to this connection", async () => {
  await render();
  expect(seen.transcript?.onResolveApproval).toBe(actions.resolveApproval);
  seen.transcript?.onRespondToQuestion?.({ requestId: "q" } as never);
  expect(actions.respondToQuestion).toHaveBeenCalledWith({ requestId: "q" });
});

it("hands the transcript the host's model-list state and Project names for its cards", async () => {
  const accountModelsState = { status: "loading" } as const;
  const onRetryAccountModels = vi.fn();
  const projectNames = { "proj-1": "Pandeck" };
  const state = fixtureState();
  await act(async () => {
    root.render(
      <PanelSessionChat
        state={state}
        actions={actions}
        session={state.session ?? SESSION}
        host={
          {
            ...host,
            accountModelsState,
            onRetryAccountModels,
            projectNames,
          } as unknown as SessionChatHost
        }
        visible
        pinned={false}
        draftStorageKey="test.panel-draft"
        title="Title"
        onOpenInMain={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const props = seen.transcript as unknown as Record<string, unknown>;
  expect(props.accountModelsState).toBe(accountModelsState);
  expect(props.onRetryAccountModels).toBe(onRetryAccountModels);
  expect(props.projectNames).toBe(projectNames);
});

it("hands the transcript the host's agent library and Schedule opener for its cards", async () => {
  const agentLibrary = { status: "loading" } as const;
  const onOpenSchedule = vi.fn();
  const state = fixtureState();
  await act(async () => {
    root.render(
      <PanelSessionChat
        state={state}
        actions={actions}
        session={state.session ?? SESSION}
        host={
          {
            ...host,
            agentLibrary,
            onOpenSchedule,
          } as unknown as SessionChatHost
        }
        visible
        pinned={false}
        draftStorageKey="test.panel-draft"
        title="Title"
        onOpenInMain={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const props = seen.transcript as unknown as Record<string, unknown>;
  expect(props.agentLibrary).toBe(agentLibrary);
  expect(props.onOpenSchedule).toBe(onOpenSchedule);
});

it("reports a shown new-session Schedule change card only while the panel is on screen", async () => {
  const onScheduleChangeCardShown = vi.fn();
  const scheduleCard = (targetKind: "newSession" | "session") => ({
    id: `approval-${targetKind}`,
    role: "assistant",
    blocks: [
      {
        kind: "approval",
        approval: {
          renderKind: "approval",
          id: `ap_${targetKind}`,
          sessionId: "s1",
          kind: "scheduleChange",
          // Resolved history counts: its target line still names the Project.
          status: "executed",
          title: "Create a Schedule",
          createdAt: 0,
          body: {
            kind: "scheduleChange",
            items: [
              {
                rowId: "row_0",
                operation: "create",
                authority: "card",
                after: {
                  name: "Roadmap",
                  target:
                    targetKind === "newSession"
                      ? {
                          kind: "newSession",
                          agentType: "assistant",
                          projectId: "proj-1",
                          runtime: {},
                        }
                      : { kind: "session", sessionId: "s2" },
                },
                nextOccurrences: [],
              },
            ],
          },
        },
      },
    ],
  });
  const renderPanel = (
    messages: unknown[],
    visible: boolean,
  ): Promise<void> => {
    const state = { ...fixtureState(), messages } as unknown as UIState;
    return act(async () => {
      root.render(
        <PanelSessionChat
          state={state}
          actions={actions}
          session={state.session ?? SESSION}
          host={
            {
              ...host,
              onScheduleChangeCardShown,
            } as unknown as SessionChatHost
          }
          visible={visible}
          pinned={false}
          draftStorageKey="test.panel-draft"
          title="Title"
          onOpenInMain={() => {}}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const held = () =>
    onScheduleChangeCardShown.mock.calls.reduce(
      (count, [shown]) => count + (shown ? 1 : -1),
      0,
    );

  // An other-session target names no Project and no definition.
  await renderPanel([scheduleCard("session")], true);
  expect(held()).toBe(0);
  await renderPanel([scheduleCard("newSession")], true);
  expect(held()).toBe(1);
  // A hidden tab keeps its transcript but shows nobody the card.
  await renderPanel([scheduleCard("newSession")], false);
  expect(held()).toBe(0);
  await renderPanel([scheduleCard("newSession")], true);
  expect(held()).toBe(1);
  // The card leaving the transcript releases it too.
  await renderPanel([], true);
  expect(held()).toBe(0);
  expect(onScheduleChangeCardShown).toHaveBeenCalled();
});

it("sends a prompt to the session it shows and follows it", async () => {
  await render();
  const token = seen.transcript?.pinToBottomToken;
  await act(async () => seen.composer?.onSend("hello"));
  expect(actions.prompt).toHaveBeenCalledWith("hello", []);
  expect(seen.transcript?.pinToBottomToken).not.toBe(token);
});

it("refuses a send while the session's worktree is gone", async () => {
  const state = fixtureState();
  const session = { ...SESSION, worktreeMissing: true };
  await act(async () => {
    root.render(
      <PanelSessionChat
        state={{ ...state, session }}
        actions={actions}
        session={session}
        host={host}
        visible
        draftStorageKey="test.panel-draft"
        title="Title"
        onOpenInMain={() => {}}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(seen.composer?.disabled).toBe(true);
  seen.composer?.onSend("hello");
  expect(actions.prompt).not.toHaveBeenCalled();
});

it("claims the session's failures only while it is on screen", async () => {
  await render(false);
  expect(onPanelSessionChange).not.toHaveBeenCalled();
  await render(true);
  expect(onPanelSessionChange).toHaveBeenLastCalledWith("s1");
  await render(false);
  expect(onPanelSessionChange).toHaveBeenLastCalledWith(null);
});

it("lands a reveal of its own session here and sends any other to the main pane", async () => {
  await render(true, {
    ...fixtureState(),
    messageReveal: { token: 7, sessionId: "s1", entryId: "e1" },
  } as UIState);
  expect(seen.transcript?.focusEntry).toMatchObject({
    entryId: "e1",
    token: 7,
  });
  expect(onNavigate).not.toHaveBeenCalled();
  await render(true, {
    ...fixtureState(),
    messageReveal: { token: 8, sessionId: "s2", entryId: "e2" },
  } as UIState);
  expect(onNavigate).toHaveBeenCalledWith("/sessions/s2#m-e2");
});

it("forks on the main connection, so this panel stays on its session", async () => {
  await render();
  seen.transcript?.onForkMessage?.("e1", "at");
  expect(onForkSession).toHaveBeenCalledWith("s1", "e1", "at");
  expect(actions.forkSession).not.toHaveBeenCalled();
});

it("creates a draft on its own connection, unless pinned to its session", async () => {
  await render();
  expect(seen.transcript?.onCreateDraftSession).toBe(
    actions.createDraftSession,
  );
  await render(true, fixtureState(), true);
  expect(seen.transcript?.onCreateDraftSession).toBeUndefined();
});

it("subscribes the skills its composer describes, on its own connection", async () => {
  await render();
  expect(actions.setTopics).toHaveBeenLastCalledWith([]);
  const entries = [{ name: "deploy" }];
  await render(true, {
    ...fixtureState(),
    session: { ...SESSION, activeSkills: ["deploy"] },
    skillLibrary: { status: "ready", data: { entries } },
  } as unknown as UIState);
  expect(actions.setTopics).toHaveBeenLastCalledWith(["skills"]);
  expect(seen.composer?.skillSummaries).toEqual(entries);
});

describe("held inputs on the composer's queue strip", () => {
  // A `/skill` a pending runtime selection refused is kept by the SERVER as a
  // held input of the session (`PromptQueueState.held`). The strip offers it
  // back on every device and after every reload, Resend or fork, until the
  // user puts it back or discards it.
  const HELD = "/review-pr 412 --focus security";
  const KEY = "test.panel-draft";
  const queueActions = {
    ...actions,
    promptQueue: vi.fn(),
    removeHeldInput: vi.fn(),
    retireSessionDraft: vi.fn(),
  } as unknown as AssistantActions;
  const withHeld = (
    held = [{ id: "h1", text: HELD, createdAt: 1 }],
    extra: Partial<UIState> = {},
  ) =>
    ({
      ...fixtureState(),
      session: {
        ...SESSION,
        agentType: "developer",
        promptQueue: { items: [], paused: false, held },
      },
      ...extra,
    }) as unknown as UIState;
  const show = (state: UIState) =>
    act(async () => {
      root.render(
        <PanelSessionChat
          state={state}
          actions={queueActions}
          session={state.session!}
          host={host}
          visible
          pinned={false}
          draftStorageKey={KEY}
          title="Title"
          onOpenInMain={() => {}}
        />,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const rows = () =>
    [...container.querySelectorAll<HTMLElement>("[data-held-input]")].map(
      (row) => row.textContent,
    );
  const field = () => container.querySelector("textarea")!;
  const click = async (id: string, label: string) => {
    const button = [
      ...container.querySelectorAll<HTMLButtonElement>(
        `[data-held-input="${id}"] button`,
      ),
    ].find((candidate) => candidate.textContent === label);
    if (!button) throw new Error(`no ${label} on ${id}`);
    await act(async () => button.click());
  };
  const removals = () =>
    vi
      .mocked(queueActions.removeHeldInput)
      .mock.calls.map(([sessionId, id]) => ({ sessionId, id }));

  beforeEach(() => {
    seen.realComposer = true;
    Element.prototype.scrollIntoView = vi.fn();
    window.localStorage.clear();
  });

  it("lists every held input in order, with Put back and Discard", async () => {
    await show(
      withHeld([
        { id: "h1", text: "/first one", createdAt: 1 },
        { id: "h2", text: "/second one", createdAt: 2 },
      ]),
    );
    expect(rows()).toEqual([
      expect.stringContaining("/first one"),
      expect.stringContaining("/second one"),
    ]);
    expect(container.textContent).toContain("2 to put back");
  });

  it("Put back fills an empty field as is, and only then asks the server to drop it", async () => {
    let storedWhenRemoved: string | null = "unset";
    vi.mocked(queueActions.removeHeldInput).mockImplementation(() => {
      storedWhenRemoved = window.localStorage.getItem(KEY);
    });
    await show(withHeld());
    await click("h1", "Put back");
    expect(field().value).toBe(HELD);
    expect(removals()).toEqual([{ sessionId: "s1", id: "h1" }]);
    expect(storedWhenRemoved).toBe(HELD);
  });

  it("Put back over newer text goes above it on its own line, never replacing it", async () => {
    window.localStorage.setItem(KEY, "typed since");
    await show(withHeld());
    await click("h1", "Put back");
    expect(field().value).toBe(`${HELD}\ntyped since`);
  });

  it("Discard asks the server to drop it and leaves the field alone", async () => {
    window.localStorage.setItem(KEY, "typed since");
    await show(withHeld());
    await click("h1", "Discard");
    expect(removals()).toEqual([{ sessionId: "s1", id: "h1" }]);
    expect(field().value).toBe("typed since");
  });

  it("survives a Resend, a fork elsewhere and a reload: the server keeps offering it", async () => {
    // R2-A2-res2 paths 1-3: each replaced or lost the one browser-only slot
    // the command used to live in.
    await show(withHeld());
    // Resend (or any fork handoff) stages its own draft into this composer.
    await show(
      withHeld(undefined, {
        forkDraft: { sessionId: "s1", text: "resent prompt", token: 9 },
      }),
    );
    expect(field().value).toBe("resent prompt");
    expect(rows()).toEqual([expect.stringContaining(HELD)]);
    // A fork to another session moves the same slot elsewhere.
    await show(
      withHeld(undefined, {
        forkDraft: { sessionId: "other", text: "fork text", token: 10 },
      }),
    );
    expect(rows()).toEqual([expect.stringContaining(HELD)]);
    // Reload: a fresh mount from the server's session state.
    await act(async () => root.unmount());
    root = createRoot(container);
    await show(withHeld());
    expect(rows()).toEqual([expect.stringContaining(HELD)]);
    expect(removals()).toEqual([]);
    await click("h1", "Put back");
    expect(field().value).toBe(`${HELD}\nresent prompt`);
  });

  const heldButton = (label: string) =>
    [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-held-input="h1"] button',
      ),
    ].find((candidate) => candidate.textContent === label)!;

  it("Discard is retryable after a reconnect that keeps the held id", async () => {
    await show(withHeld(undefined, { connected: true }));
    await click("h1", "Discard");
    expect(heldButton("Discard").getAttribute("aria-busy")).toBe("true");
    // The socket drops with the request unanswered; the reconnect snapshot
    // still lists the id, so the outcome is unknown and the row is free.
    await show(withHeld(undefined, { connected: false }));
    await show(withHeld(undefined, { connected: true }));
    expect(heldButton("Discard").getAttribute("aria-busy")).toBeNull();
    expect(heldButton("Discard").disabled).toBe(false);
    await click("h1", "Discard");
    expect(removals()).toHaveLength(2);
  });

  it("Put back is retryable after a reconnect that keeps the held id", async () => {
    await show(withHeld(undefined, { connected: true }));
    await click("h1", "Put back");
    await show(withHeld(undefined, { connected: false }));
    await show(withHeld(undefined, { connected: true }));
    expect(heldButton("Put back").getAttribute("aria-busy")).toBeNull();
    expect(heldButton("Put back").disabled).toBe(false);
    await click("h1", "Put back");
    expect(removals()).toHaveLength(2);
  });

  // F029: a row settles only from ITS request's answer (`heldInputAnswer`,
  // reduced into `UIState.heldInputRemovals`), never from session failures.
  const removal = (entry: HeldInputRemoval) => ({
    heldInputRemovals: { s1: { h1: entry } },
  });
  const busy = (label: string) =>
    heldButton(label).getAttribute("aria-busy") === "true";
  const alertsWith = (message: string) =>
    [...container.querySelectorAll('[role="alert"]')].filter((node) =>
      node.textContent?.includes(message),
    );

  it("a refused Discard shows its refusal once, on the row, and can be given again", async () => {
    const refusal = "Unknown session.";
    await show(withHeld());
    await click("h1", "Discard");
    await show(withHeld(undefined, removal({ requestId: "r1" })));
    expect(busy("Discard")).toBe(true);
    await show(
      withHeld(
        undefined,
        removal({ requestId: "r1", answered: true, error: refusal }),
      ),
    );
    expect(rows()).toEqual([expect.stringContaining(refusal)]);
    const homes = alertsWith(refusal);
    expect(homes).toHaveLength(1);
    expect(homes[0]!.closest('[data-held-input="h1"]')).not.toBeNull();
    expect(busy("Discard")).toBe(false);
    expect(heldButton("Discard").disabled).toBe(false);
    expect(heldButton("Put back").disabled).toBe(false);
    // Given again: busy, and the old refusal is not what settles it.
    await click("h1", "Discard");
    expect(busy("Discard")).toBe(true);
    expect(rows()[0]).not.toContain(refusal);
    expect(removals()).toHaveLength(2);
    await show(
      withHeld(
        undefined,
        removal({ requestId: "r1", answered: true, error: refusal }),
      ),
    );
    expect(busy("Discard")).toBe(true);
  });

  it("an unrelated failure of the same session during a Discard neither settles nor marks the row", async () => {
    const unrelated = "The selected runtime model is unavailable";
    await show(withHeld());
    await click("h1", "Discard");
    await show(
      withHeld(undefined, {
        ...removal({ requestId: "r1" }),
        sessionFailures: { s1: unrelated },
      }),
    );
    expect(busy("Discard")).toBe(true);
    expect(rows()[0]).not.toContain(unrelated);
  });

  it("a failure from before the click is never attributed to it, not even when another session's failure arrives", async () => {
    const older = "An older failure before Discard was clicked";
    await show(withHeld(undefined, { sessionFailures: { s1: older } }));
    await click("h1", "Discard");
    await show(
      withHeld(undefined, {
        ...removal({ requestId: "r1" }),
        sessionFailures: { s1: older, s2: "A different session failed" },
      }),
    );
    expect(busy("Discard")).toBe(true);
    expect(rows()[0]).not.toContain(older);
  });

  it("its own success settles the row, and the queue update takes it away", async () => {
    await show(withHeld());
    await click("h1", "Discard");
    await show(
      withHeld(undefined, removal({ requestId: "r1", answered: true })),
    );
    expect(busy("Discard")).toBe(false);
    expect(rows()[0]).toContain("did not run");
    await show(withHeld([], removal({ requestId: "r1", answered: true })));
    expect(rows()).toEqual([]);
  });
});

it("offers Watch for replies for its own session's cards, and a preview offers none", async () => {
  const state = { ...fixtureState(), watchMutations: {} } as UIState;
  const withWatches = {
    ...actions,
    changeWatch: vi.fn(),
    claimWatchControls: vi.fn(),
  } as unknown as AssistantActions;
  const show = (preview: boolean, session = SESSION) =>
    act(async () =>
      root.render(
        <PanelSessionChat
          state={{ ...state, session }}
          actions={withWatches}
          session={session}
          host={host}
          visible
          preview={preview}
          draftStorageKey="test.panel-watch"
          title="Title"
          onOpenInMain={() => {}}
        />,
      ),
    );
  await show(false);
  const offer = seen.transcript?.watchReplies;
  expect(offer?.sessionId).toBe("s1");
  await act(async () =>
    offer!.open({
      sessionId: "s1",
      approvalId: "appr_1",
      itemIndex: 0,
      site: "acme.atlassian.net",
      issueKey: "PA-7",
      commentId: "10042",
    }),
  );
  expect(document.body.querySelector("[role=dialog]")?.textContent).toContain(
    "Watch for replies",
  );
  await show(true);
  expect(seen.transcript?.watchReplies).toBeUndefined();
  expect(document.body.querySelector("[role=dialog]")).toBeNull();
  await show(false, {
    ...SESSION,
    agentType: "personal-assistant",
  } as typeof SESSION);
  expect(seen.transcript?.watchReplies).toBeUndefined();
});

it("opens Watch the resulting build for its own session, and drops it on a session change", async () => {
  const state = { ...fixtureState(), watchMutations: {} } as UIState;
  const changeWatch = vi.fn();
  const withWatches = {
    ...actions,
    changeWatch,
    claimWatchControls: vi.fn(),
  } as unknown as AssistantActions;
  const show = (preview: boolean, session = SESSION) =>
    act(async () =>
      root.render(
        <PanelSessionChat
          state={{ ...state, session }}
          actions={withWatches}
          session={session}
          host={host}
          visible
          preview={preview}
          draftStorageKey="test.panel-watch"
          title="Title"
          onOpenInMain={() => {}}
        />,
      ),
    );
  await show(false);
  const offer = seen.transcript?.watchReplies;
  await act(async () =>
    offer!.openMergedBuild({
      kind: "githubMergedBuild",
      sessionId: "s1",
      approvalId: "appr_merge",
      repo: "acme/web",
      number: 7,
    }),
  );
  const dialog = document.body.querySelector("[role=dialog]");
  expect(dialog?.textContent).toContain("Watch the resulting build");
  expect(dialog?.textContent).toContain("acme/web#7");
  expect(changeWatch).not.toHaveBeenCalled();
  // Another session's chat never shows the form opened for this one.
  await show(false, { ...SESSION, sessionId: "s2" } as typeof SESSION);
  expect(document.body.querySelector("[role=dialog]")).toBeNull();
  await show(false);
  expect(document.body.querySelector("[role=dialog]")).toBeNull();
  expect(changeWatch).not.toHaveBeenCalled();
});
