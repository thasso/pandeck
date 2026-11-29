// @vitest-environment jsdom
/**
 * A new-session Schedule's detail Target and Runtime sections and its target
 * line (`docs/schedules.md`, Web; plan v10 §4, D8, D11, S1, S4). Fixtures are
 * disposable in-memory values; nothing reads a provider or a data directory.
 *   cd app/web && pnpm exec vitest run src/components/schedules/scheduleNewSessionDetail.test.tsx
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountModelOption,
  EntryLibraryList,
  ProjectSummary,
  TaskSummary,
} from "@assistant/shared";
import {
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  type ScheduleNewSessionTarget,
  type ScheduleSummary,
} from "@assistant/shared/schedules";
import { failed, ready, type LoadState } from "../../lib/loadState.ts";
import { ScheduleDetailPage } from "./ScheduleDetailPage.tsx";
import { SchedulesPage } from "./SchedulesPage.tsx";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView)
    Element.prototype.scrollIntoView = () => {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const models: AccountModelOption[] = [
  {
    provider: "claude-sdk",
    id: "sonnet",
    name: "Claude Sonnet",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 200_000,
    credentialProfileId: "work",
    accountName: "Work",
  },
  {
    provider: "claude-sdk",
    id: "opus",
    name: "Claude Opus",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 200_000,
    credentialProfileId: "work",
    accountName: "Work",
  },
];

const entry = (name: string) => ({ name, description: "", path: `${name}.md` });
const listed = (modelId: string) => ({
  spec: `claude-sdk/${modelId}`,
  provider: "claude-sdk",
  modelId,
  thinkingLevel: "high" as const,
});
const library: EntryLibraryList = {
  libraryPath: "/disposable/agents",
  entries: [entry("reviewer"), entry("writer"), entry("coder")],
  diagnostics: [],
  agentRuntimes: {
    reviewer: {
      persona: "assistant",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
      models: [listed("sonnet")],
    },
    writer: {
      persona: "assistant",
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "medium",
      models: [listed("opus")],
    },
    coder: {
      persona: "developer",
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "high",
      models: [listed("opus")],
    },
  },
};

const projects = [
  { id: "p1", name: "Pandeck", key: "PD" },
  { id: "p2", name: "Website", key: "WS" },
] as ProjectSummary[];

const task = (id: string, patch: Partial<TaskSummary> = {}) =>
  ({
    id,
    title: `Task ${id}`,
    status: "todo",
    projectId: "p1",
    ...patch,
  }) as TaskSummary;
const tasks: TaskSummary[] = [
  task("1"),
  task("2", { status: "doing" }),
  task("3", { status: "done" }),
  task("4", { archivedAt: 5 }),
  task("5", { projectId: "p2" }),
  task("7", { status: "done", title: "Old work" }),
];

function newSession(
  target: Partial<Omit<ScheduleNewSessionTarget, "agent">> & {
    /** `undefined` makes a persona target. */
    agent?: string | undefined;
  } = {},
  patch: Partial<ScheduleSummary> = {},
): ScheduleSummary {
  const { agent, ...rest } = target;
  const named = "agent" in target ? agent : "reviewer";
  return {
    id: "a",
    name: "Roadmap update",
    prompt: "Update the roadmap",
    enabled: true,
    timing: {
      kind: "weekly",
      days: ["mon"],
      time: "11:00",
      timeZone: "Europe/Berlin",
    },
    target: {
      kind: "newSession",
      agentType: "assistant",
      ...(named !== undefined ? { agent: named } : {}),
      projectId: "p1",
      runtime: {},
      ...rest,
    },
    createdBy: { kind: "user" },
    controlledBy: { kind: "user" },
    cardless: false,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...patch,
  };
}

type ModelsState =
  | { status: "loading" }
  | { status: "error"; error: string; onRetry: () => void }
  | { status: "ready" };

function renderDetail(
  schedule: ScheduleSummary,
  options: {
    onSave?: (id: string, patch: unknown) => void;
    mutations?: Record<string, LoadState<true>>;
    accountModels?: AccountModelOption[];
    accountModelsState?: ModelsState;
  } = {},
) {
  act(() =>
    root.render(
      <ScheduleDetailPage
        id="a"
        schedule={schedule}
        answered
        listError={null}
        onRetry={vi.fn()}
        history={{ load: ready([]), revision: 2 }}
        mutations={options.mutations ?? {}}
        attempts={{}}
        failure={undefined}
        liveSessions={[]}
        archived={{ sessions: [], loaded: true, pending: false, error: null }}
        onRequestArchived={vi.fn()}
        onSave={options.onSave ?? vi.fn()}
        onDelete={vi.fn()}
        onOpenHistory={vi.fn()}
        onCloseHistory={vi.fn()}
        onRetryHistory={vi.fn()}
        onOpen={vi.fn()}
        onClaimControls={vi.fn()}
        agentTypes={["assistant", "developer", "workshop"]}
        agentLibrary={ready(library)}
        projects={projects}
        tasks={tasks}
        accountModels={options.accountModels ?? models}
        accountModelsState={options.accountModelsState ?? { status: "ready" }}
      />,
    ),
  );
}

const text = () => document.body.textContent ?? "";

function group(name: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(
    `[role="group"][aria-label="${name}"]`,
  );
  if (!found) throw new Error(`No group ${name}`);
  return found;
}

function buttonIn(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (element) =>
      element.getAttribute("aria-label") === name ||
      element.getAttribute("title") === name ||
      element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

async function pick(trigger: HTMLElement, option: string) {
  await act(async () => trigger.click());
  const found = [
    ...document.querySelectorAll<HTMLElement>(
      '[role="option"], [role="menuitem"]',
    ),
  ].find((element) => element.textContent?.trim().startsWith(option));
  if (!found) throw new Error(`No option ${option}`);
  await act(async () => found.click());
}

async function optionsOf(trigger: HTMLElement): Promise<string[]> {
  await act(async () => trigger.click());
  const names = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].map((element) => element.textContent?.trim() ?? "");
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  return names;
}

const selectNamed = (name: string) => {
  const found = document.body.querySelector<HTMLElement>(
    `[aria-label="${name}"]`,
  );
  if (!found) throw new Error(`No select ${name}`);
  return found;
};

const save = () => act(() => buttonIn(document.body, "Save").click());

describe("a new-session Schedule's Target section", () => {
  it("shows Agent, Project and Task, with no kind selector", () => {
    renderDetail(newSession());
    expect(text()).toContain("Target");
    expect(text()).toContain("Runtime");
    expect(selectNamed("Agent").textContent).toContain("reviewer");
    expect(selectNamed("Project").textContent).toContain("Pandeck");
    expect(selectNamed("Task").textContent).toContain("No Task");
    // An existing-session picker is the other kind; the page never offers it.
    expect(
      document.body.querySelector('[aria-labelledby="schedule-target"]'),
    ).toBeNull();
  });

  it("offers personas minus developer and the non-developer definitions", async () => {
    renderDetail(newSession());
    expect(await optionsOf(selectNamed("Agent"))).toEqual([
      "Assistant",
      "Workshop",
      "reviewer",
      "writer",
    ]);
  });

  it("offers the Project's open Tasks plus the current Task in any state", async () => {
    renderDetail(newSession({ taskId: "7" }));
    expect(selectNamed("Task").textContent).toContain("Task-7: Old work");
    expect(await optionsOf(selectNamed("Task"))).toEqual([
      "No Task",
      "Task-1: Task 1",
      "Task-2: Task 2",
      "Task-7: Old work",
    ]);
  });

  it("a Task change sends the whole target and no runtime", async () => {
    const onSave = vi.fn();
    renderDetail(newSession({ runtime: { thinkingLevel: "low" } }), { onSave });
    await pick(selectNamed("Task"), "Task-2: Task 2");
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      newSessionTarget: {
        agentType: "assistant",
        agent: "reviewer",
        projectId: "p1",
        taskId: "2",
      },
    });
  });
});

describe("the Runtime section (S1, D11)", () => {
  it("marks the definition's defaults and an explicit model outside it", () => {
    renderDetail(
      newSession({
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          credentialProfileId: "work",
        },
      }),
    );
    const model = group("Model");
    expect(model.textContent).toContain("Claude Opus · Work");
    expect(model.textContent).toContain("set here");
    expect(model.textContent).toContain("not in reviewer's models");
    const thinking = group("Thinking level");
    expect(thinking.textContent).toContain("Agent default (High)");
    expect(thinking.textContent).toContain("from reviewer");
    expect(() => buttonIn(thinking, "Use agent default")).toThrow();
  });

  it("Use agent default clears the model and its pin", () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          credentialProfileId: "work",
          thinkingLevel: "low",
        },
      }),
      { onSave },
    );
    act(() => buttonIn(group("Model"), "Use agent default").click());
    expect(group("Model").textContent).toContain(
      "Agent default (Claude Sonnet)",
    );
    expect(group("Model").textContent).toContain("from reviewer");
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      runtime: { thinkingLevel: "low" },
    });
  });

  it("a runtime edit sends the whole runtime and no target", async () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          credentialProfileId: "work",
        },
      }),
      { onSave },
    );
    await pick(buttonIn(group("Thinking level"), "Thinking level"), "Low");
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      runtime: {
        provider: "claude-sdk",
        modelId: "opus",
        credentialProfileId: "work",
        thinkingLevel: "low",
      },
    });
  });

  it("an Automatic model choice drops the pin", async () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          credentialProfileId: "work",
        },
      }),
      { onSave },
    );
    const automatic = models[1]!;
    await act(async () => buttonIn(group("Model"), "Model").click());
    const options = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    // Automatic leads; its Opus entry is the first one.
    const first = options.find((element) =>
      element.textContent?.includes(automatic.name),
    );
    await act(async () => first!.click());
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      runtime: { provider: "claude-sdk", modelId: "opus" },
    });
  });

  it("D11 definition A→B keeps the whole runtime, pin included", async () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        runtime: {
          provider: "claude-sdk",
          modelId: "sonnet",
          credentialProfileId: "work",
        },
      }),
      { onSave },
    );
    await pick(selectNamed("Agent"), "writer");
    expect(group("Model").textContent).toContain("Claude Sonnet · Work");
    expect(group("Model").textContent).toContain("not in writer's models");
    expect(group("Thinking level").textContent).toContain(
      "Agent default (Medium)",
    );
    expect(group("Thinking level").textContent).toContain("from writer");
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      newSessionTarget: {
        agentType: "assistant",
        agent: "writer",
        projectId: "p1",
      },
    });
  });

  it("D11 persona→definition resets every field to Agent default", async () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        agent: undefined,
        runtime: {
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "low",
          credentialProfileId: "work",
        },
      }),
      { onSave },
    );
    expect(() => buttonIn(group("Model"), "Use agent default")).toThrow();
    await pick(selectNamed("Agent"), "reviewer");
    expect(group("Model").textContent).toContain(
      "Agent default (Claude Sonnet)",
    );
    expect(group("Thinking level").textContent).toContain(
      "Agent default (High)",
    );
    save();
    expect(onSave).toHaveBeenCalledWith("a", {
      newSessionTarget: {
        agentType: "assistant",
        agent: "reviewer",
        projectId: "p1",
      },
    });
  });

  it("D11 definition→persona prefills the definition's current defaults, without a pin", async () => {
    const onSave = vi.fn();
    renderDetail(
      newSession({
        runtime: { thinkingLevel: "low", credentialProfileId: "work" },
      }),
      { onSave },
    );
    await pick(selectNamed("Agent"), "Assistant");
    expect(group("Model").textContent).toContain("Claude Sonnet");
    expect(group("Model").textContent).not.toContain("Work");
    expect(group("Thinking level").textContent).toContain("High");
    expect(text()).not.toContain("Use agent default");
    expect(text()).not.toContain("from reviewer");
    save();
    expect(onSave).toHaveBeenLastCalledWith("a", {
      newSessionTarget: { agentType: "assistant", projectId: "p1" },
    });
    await pick(buttonIn(group("Thinking level"), "Thinking level"), "Low");
    save();
    expect(onSave).toHaveBeenLastCalledWith("a", {
      newSessionTarget: { agentType: "assistant", projectId: "p1" },
      runtime: {
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "low",
      },
    });
  });
});

describe("the Runtime section's model list states", () => {
  it("a list still loading never says No models available", async () => {
    renderDetail(newSession(), {
      accountModels: [],
      accountModelsState: { status: "loading" },
    });
    await act(async () => buttonIn(group("Model"), "Model").click());
    expect(text()).not.toContain("No models available");
    expect(text()).toContain("Loading credential profiles and models");
  });

  it("a failed list read says so on the section, with Retry", () => {
    const onRetry = vi.fn();
    renderDetail(newSession(), {
      accountModels: [],
      accountModelsState: { status: "error", error: "boom", onRetry },
    });
    expect(text()).toContain("Credential profiles are unavailable: boom");
    act(() => buttonIn(document.body, "Retry").click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps a selected model no account offers visible, never as a choice", async () => {
    renderDetail(
      newSession({ runtime: { provider: "claude-sdk", modelId: "haiku-0" } }),
    );
    expect(group("Model").textContent).toContain("haiku-0");
    expect(group("Model").textContent).toContain("set here");
    const offered = await optionsOf(buttonIn(group("Model"), "Model"));
    expect(offered.some((name) => name.includes("haiku-0"))).toBe(false);
  });
});

describe("refusals land on the Schedule", () => {
  it.each([
    SCHEDULE_DEVELOPER_TARGET_REFUSAL,
    "This Schedule's target changed while you were editing it. Nothing was saved — reload it and try again.",
  ])("renders %s through Couldn't save, keeping the draft", async (reason) => {
    const onSave = vi.fn();
    renderDetail(newSession(), { onSave });
    await pick(selectNamed("Agent"), "writer");
    save();
    renderDetail(newSession(), {
      onSave,
      mutations: { "a:update": failed(`Failed to update Schedule: ${reason}`) },
    });
    expect(text()).toContain(`Couldn't save: ${reason}`);
    expect(selectNamed("Agent").textContent).toContain("writer");
  });
});

describe("the target line (D8)", () => {
  it("fills a new-session Schedule's Target cell", () => {
    act(() =>
      root.render(
        <SchedulesPage
          schedules={[
            newSession({ taskId: "7" }),
            newSession(
              { agent: undefined, agentType: "workshop" },
              { id: "b", name: "Other" },
            ),
          ]}
          answered
          listError={null}
          onRetry={vi.fn()}
          paused={false}
          mutations={{}}
          attempts={{}}
          onSetPaused={vi.fn()}
          onSetEnabled={vi.fn()}
          onDelete={vi.fn()}
          onOpen={vi.fn()}
          onClaimControls={vi.fn()}
          projects={projects}
        />,
      ),
    );
    expect(text()).toContain("New session · reviewer · Pandeck · Task-7");
    expect(text()).toContain("New session · Workshop · Pandeck");
  });
});
