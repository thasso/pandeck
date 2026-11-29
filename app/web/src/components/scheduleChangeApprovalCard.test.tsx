// @vitest-environment jsdom
/**
 * The Schedule change card (`docs/schedules.md`, "Who may change what"; plan
 * v10 §3-§4, D8, S1): each queued row read and adjusted on the card, the
 * adjustments sent WITH Approve as exact `ScheduleChangeResolutionEdits`.
 * Fixtures are disposable in-memory values; nothing reads a provider or a
 * data directory. The R1 operation labels asserted here are the user-approved
 * ones (Create, Change, Switch on, Switch off, Delete).
 *   cd app/web && pnpm exec vitest run src/components/scheduleChangeApprovalCard.test.tsx
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccountModelOption,
  ApprovalCard as ApprovalCardData,
  ApprovalResolutionEdits,
  EntryLibraryList,
  ScheduleChangeApprovalItem,
} from "@assistant/shared";
import type { PaObjectLinkResolution } from "@assistant/shared/objectLinks";
import { formatScheduleInstant } from "@assistant/shared/schedules";
import { schedulePath } from "../hooks/useSessionRouting.ts";
import { failed, loading, ready } from "../lib/loadState.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { PaObjectLinkSourceProvider } from "./PaObjectLinks.tsx";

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
  vi.useRealTimers();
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
];

const ZONE = "Europe/Berlin";
const NEXT = [
  Date.UTC(2026, 11, 7, 10, 0),
  Date.UTC(2026, 11, 14, 10, 0),
  Date.UTC(2026, 11, 21, 10, 0),
];

/** A new-session update of a definition target: prompt and timing change. */
function newSessionUpdate(
  patch: Partial<ScheduleChangeApprovalItem> = {},
): ScheduleChangeApprovalItem {
  const target = {
    kind: "newSession" as const,
    agentType: "assistant" as const,
    agent: "roadmap-agent",
    projectId: "proj-1",
    taskId: "12",
    runtime: { thinkingLevel: "high" as const },
  };
  return {
    rowId: "row_0",
    operation: "update",
    scheduleId: "sched-roadmap",
    authority: "card",
    changes: ["prompt", "timing"],
    before: {
      name: "Roadmap update",
      prompt: "Update the roadmap.",
      timing: { kind: "weekly", days: ["mon"], time: "10:00", timeZone: ZONE },
      target,
      enabled: true,
    },
    after: {
      name: "Roadmap update",
      prompt: "Update the roadmap and the changelog.",
      timing: { kind: "weekly", days: ["mon"], time: "11:00", timeZone: ZONE },
      target,
      enabled: true,
    },
    runtimePreview: {
      model: {
        value: {
          provider: "claude-sdk",
          modelId: "sonnet",
          modelName: "Claude Sonnet",
        },
        source: "definition",
      },
      thinkingLevel: { value: "high", source: "explicit" },
    },
    nextOccurrences: NEXT,
    ...patch,
  };
}

/** An other-session Schedule switched off: no editors, no runtime. */
const otherSessionDisable: ScheduleChangeApprovalItem = {
  rowId: "row_1",
  operation: "disable",
  scheduleId: "sched-standup",
  authority: "grant",
  after: {
    name: "Standup nudge",
    prompt: "Post the standup.",
    timing: { kind: "weekdays", time: "09:00", timeZone: ZONE },
    target: { kind: "session", sessionId: "other-session" },
    enabled: false,
  },
  nextOccurrences: [],
};

function card(
  items: ScheduleChangeApprovalItem[],
  patch: Partial<ApprovalCardData> = {},
): ApprovalCardData {
  return {
    renderKind: "approval",
    id: "ap_sched",
    sessionId: "session-1",
    kind: "scheduleChange",
    status: "pending",
    title:
      items.length > 1
        ? `Change ${items.length} Schedules`
        : "Change a Schedule",
    createdAt: 0,
    body: { kind: "scheduleChange", items },
    ...patch,
  } as ApprovalCardData;
}

type Resolve = (
  id: string,
  decision: string,
  edits?: ApprovalResolutionEdits,
) => void;

function renderCard(
  approval: ApprovalCardData,
  props: Record<string, unknown> = {},
) {
  act(() =>
    root.render(
      <ApprovalCard
        approval={approval}
        accountModels={models}
        {...({
          accountModelsState: ready(models),
          projectNames: { "proj-1": "Pandeck" },
          ...props,
        } as Record<string, unknown> as Record<string, never>)}
      />,
    ),
  );
}

const text = () => container.textContent ?? "";

function row(name: string): HTMLElement {
  const found = [
    ...container.querySelectorAll<HTMLElement>('[role="region"]'),
  ].find((region) => {
    const labelId = region.getAttribute("aria-labelledby");
    const label = labelId ? document.getElementById(labelId) : null;
    return (label?.textContent ?? region.getAttribute("aria-label")) === name;
  });
  if (!found) throw new Error(`No row region named ${name}`);
  return found;
}

function buttonIn(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (element) =>
      element.getAttribute("aria-label") === name ||
      // The model picker's trigger is named by its title (`ModelSelect`).
      element.getAttribute("title") === name ||
      element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

function labelled(scope: HTMLElement, label: string): HTMLInputElement {
  const found = [...scope.querySelectorAll("label")].find(
    (element) => element.textContent?.trim() === label,
  );
  const id = found?.getAttribute("for");
  const control = id ? document.getElementById(id) : null;
  if (!control || !scope.contains(control))
    throw new Error(`No control labelled ${label} inside its row`);
  return control as HTMLInputElement;
}

function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function approve(onResolve: ReturnType<typeof vi.fn>) {
  act(() => buttonIn(container, "Approve").click());
  const call = onResolve.mock.calls.at(-1) as Parameters<Resolve>;
  return call[2];
}

describe("a row reads as the Schedule it changes", () => {
  it("names the row, its operation, its D8 target line and the wordless diff", () => {
    renderCard(card([newSessionUpdate()]));
    const region = row("Roadmap update");
    expect(region.textContent).toContain("Change");
    expect(region.textContent).toContain(
      "New session · roadmap-agent · Pandeck · Task-12",
    );
    const removed = [...region.querySelectorAll("del")].map(
      (element) => element.textContent,
    );
    const added = [...region.querySelectorAll("ins")].map(
      (element) => element.textContent,
    );
    expect(removed).toEqual(["Update the roadmap.", "Weekly on Mon at 10:00"]);
    expect(added).toEqual([
      "Update the roadmap and the changelog.",
      "Weekly on Mon at 11:00",
    ]);
  });

  it("lists the next three occurrences in the Schedule's zone", () => {
    renderCard(card([newSessionUpdate()]));
    const region = row("Roadmap update");
    expect(region.textContent).toContain("Next occurrences");
    const shown = [...region.querySelectorAll("li")].map(
      (element) => element.textContent,
    );
    expect(shown).toEqual(NEXT.map((at) => formatScheduleInstant(at, ZONE)));
  });

  it("marks the runtime: definition default, set here, account Automatic", () => {
    renderCard(card([newSessionUpdate()]));
    const region = row("Roadmap update");
    const model = region.querySelector('[role="group"][aria-label="Model"]');
    const thinking = region.querySelector(
      '[role="group"][aria-label="Thinking level"]',
    );
    expect(model?.textContent).toContain("Agent default (Claude Sonnet)");
    expect(model?.textContent).toContain("from roadmap-agent");
    expect(thinking?.textContent).toContain("set here");
    expect(region.textContent).toContain("Automatic");
  });

  it("marks an explicit model outside the definition, and a pinned account by name", () => {
    renderCard(
      card([
        newSessionUpdate({
          runtimePreview: {
            model: {
              value: { provider: "claude-sdk", modelId: "sonnet" },
              source: "explicit",
              outsideDefinition: true,
            },
            thinkingLevel: { value: "high", source: "definition" },
            accountName: "Work",
          },
        }),
      ]),
    );
    const region = row("Roadmap update");
    expect(region.textContent).toContain("not in roadmap-agent's models");
    expect(region.textContent).toContain("Work");
  });

  it("shows Requires enterprise for a sealed requirement", () => {
    renderCard(
      card([newSessionUpdate()], {
        body: {
          kind: "scheduleChange",
          requiresEnterprise: true,
          items: [newSessionUpdate()],
        },
      } as Partial<ApprovalCardData>),
    );
    expect(text()).toContain("Requires enterprise");
  });
});

describe("a batched card", () => {
  it("gives every row its own region, label and unique control ids, with no Skip", () => {
    const second = newSessionUpdate({
      rowId: "row_2",
      scheduleId: "sched-weekly",
      after: { ...newSessionUpdate().after, name: "Weekly digest" },
      before: { ...newSessionUpdate().before!, name: "Weekly digest" },
    });
    renderCard(card([newSessionUpdate(), otherSessionDisable, second]));
    expect(row("Standup nudge").textContent).toContain("Switch off");
    const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Each row's Time label points at ITS OWN input.
    expect(labelled(row("Roadmap update"), "Time")).not.toBe(
      labelled(row("Weekly digest"), "Time"),
    );
    expect(text()).not.toContain("Skip");
    // A row an enable/disable/delete names has no prompt, timing or runtime editor.
    const standup = row("Standup nudge");
    expect(standup.querySelector("textarea")).toBeNull();
    expect(
      standup.querySelector('[role="group"][aria-label="Model"]'),
    ).toBeNull();
  });

  it("never offers kind, Agent, Project or Task controls", () => {
    renderCard(card([newSessionUpdate()]));
    const region = row("Roadmap update");
    const labels = [...region.querySelectorAll("label")].map((element) =>
      element.textContent?.trim(),
    );
    for (const forbidden of ["Agent", "Project", "Task", "Target"])
      expect(labels).not.toContain(forbidden);
  });
});

describe("Approve sends exactly what the user touched", () => {
  it("an untouched card sends no edits, not an empty runtime", () => {
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate(), otherSessionDisable]), { onResolve });
    expect(approve(onResolve)).toBeUndefined();
  });

  it("a prompt edit sends that row's prompt alone", () => {
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate(), otherSessionDisable]), { onResolve });
    const prompt = row("Roadmap update").querySelector("textarea")!;
    type(prompt, "Only the changelog.");
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", prompt: "Only the changelog." }],
    });
  });

  it("a timing edit sends the zone-less timing and recomputes the next three", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 1, 8, 0));
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate()]), { onResolve });
    type(labelled(row("Roadmap update"), "Time"), "12:30");
    const shown = [...row("Roadmap update").querySelectorAll("li")].map(
      (element) => element.textContent,
    );
    expect(shown).toHaveLength(3);
    for (const line of shown) expect(line).toContain("12:30");
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [
        {
          rowId: "row_0",
          timing: { kind: "weekly", days: ["mon"], time: "12:30" },
        },
      ],
    });
  });

  it("Use agent default sends the whole runtime without that field", () => {
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate()]), { onResolve });
    const thinking = row("Roadmap update").querySelector<HTMLElement>(
      '[role="group"][aria-label="Thinking level"]',
    )!;
    act(() => buttonIn(thinking, "Use agent default").click());
    const edits = approve(onResolve);
    expect(edits).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", runtime: {} }],
    });
  });

  it("every generated item stays inside the server's strict edit keys", () => {
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate()]), { onResolve });
    const region = row("Roadmap update");
    type(region.querySelector("textarea")!, "Edited.");
    type(labelled(region, "Time"), "07:15");
    const edits = approve(onResolve) as {
      items: Array<Record<string, unknown>>;
    };
    expect(edits.items).toHaveLength(1);
    for (const item of edits.items) {
      for (const key of Object.keys(item))
        expect(["rowId", "prompt", "timing", "runtime"]).toContain(key);
      expect(item.timing).not.toHaveProperty("timeZone");
    }
  });
});

describe("refusals and results stay on the card", () => {
  it("a refused approval (past one-off time) stays pending with its reason and the edits", () => {
    const onResolve = vi.fn();
    const first = card([newSessionUpdate()]);
    renderCard(first, { onResolve });
    type(row("Roadmap update").querySelector("textarea")!, "Kept edit.");
    approve(onResolve);
    renderCard(
      { ...first, error: "Schedule timing has no future occurrence" },
      { onResolve },
    );
    expect(text()).toContain("Schedule timing has no future occurrence");
    expect(row("Roadmap update").querySelector("textarea")!.value).toBe(
      "Kept edit.",
    );
    expect(buttonIn(container, "Approve").disabled).toBe(false);
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", prompt: "Kept edit." }],
    });
  });

  it("a partial result links each written Schedule and shows each row error verbatim", () => {
    const onOpenSchedule = vi.fn();
    const rowError =
      'The account for "Standup nudge" is not enabled — pick another one.';
    renderCard(
      card(
        [
          newSessionUpdate({ result: { scheduleId: "sched-roadmap" } }),
          { ...otherSessionDisable, error: rowError },
        ],
        { status: "executed" },
      ),
      { onOpenSchedule },
    );
    const link = row("Roadmap update").querySelector("a");
    expect(link?.getAttribute("href")).toBe(schedulePath("sched-roadmap"));
    act(() => link!.click());
    expect(onOpenSchedule).toHaveBeenCalledWith("sched-roadmap");
    expect(row("Standup nudge").textContent).toContain(rowError);
    // A resolved card is read-only.
    expect(container.querySelector("textarea")).toBeNull();
  });
});

describe("the runtime's model list states", () => {
  it("a list still loading never says No models available", () => {
    renderCard(card([newSessionUpdate()]), {
      accountModels: [],
      accountModelsState: loading(),
    });
    const model = row("Roadmap update").querySelector<HTMLElement>(
      '[role="group"][aria-label="Model"]',
    )!;
    act(() => buttonIn(model, "Model").click());
    expect(document.body.textContent).not.toContain("No models available");
    expect(document.body.textContent).toContain(
      "Loading credential profiles and models",
    );
  });

  it("a failed list read says so on the row, with Retry", () => {
    const onRetryAccountModels = vi.fn();
    renderCard(card([newSessionUpdate()]), {
      accountModels: [],
      accountModelsState: failed("boom"),
      onRetryAccountModels,
    });
    const region = row("Roadmap update");
    expect(region.textContent).toContain(
      "Credential profiles are unavailable: boom",
    );
    act(() => buttonIn(region, "Retry").click());
    expect(onRetryAccountModels).toHaveBeenCalledTimes(1);
  });

  it("an explicit model no account offers stays shown by name", () => {
    renderCard(
      card([
        newSessionUpdate({
          runtimePreview: {
            model: {
              value: {
                provider: "claude-sdk",
                modelId: "haiku-0",
                modelName: "Claude Haiku 0",
              },
              source: "explicit",
            },
            thinkingLevel: { value: "high", source: "definition" },
          },
        }),
      ]),
    );
    const model = row("Roadmap update").querySelector(
      '[role="group"][aria-label="Model"]',
    );
    expect(model?.textContent).toContain("Claude Haiku 0");
  });
});

/*
 * The definition's own defaults and model list come from the agent library
 * (`agentLibrary`), not from the row's `runtimePreview`: the preview names only
 * the model that would run now, so it cannot say what clearing an override
 * falls back to, nor whether a newly picked model is outside the definition.
 */
describe("the runtime reads the definition from the agent library", () => {
  const connected: AccountModelOption[] = [
    ...models,
    {
      ...models[0]!,
      id: "opus",
      name: "Claude Opus",
    },
  ];
  const listedModel = (modelId: string) => ({
    spec: `claude-sdk/${modelId}`,
    provider: "claude-sdk",
    modelId,
    thinkingLevel: "high" as const,
  });
  /** roadmap-agent runs Claude Opus by default and lists only Opus. */
  const agentLibrary: EntryLibraryList = {
    libraryPath: "/disposable/agents",
    entries: [{ name: "roadmap-agent", description: "", path: "roadmap.md" }],
    diagnostics: [],
    agentRuntimes: {
      "roadmap-agent": {
        persona: "assistant",
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "medium",
        models: [listedModel("opus")],
      },
    },
  };
  const explicitSonnet = () => {
    const base = newSessionUpdate();
    const target = {
      ...(base.after.target as Extract<
        ScheduleChangeApprovalItem["after"]["target"],
        { kind: "newSession" }
      >),
      runtime: {
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "high" as const,
      },
    };
    return newSessionUpdate({
      before: { ...base.before!, target },
      after: { ...base.after, target },
      runtimePreview: {
        model: {
          value: {
            provider: "claude-sdk",
            modelId: "sonnet",
            modelName: "Claude Sonnet",
          },
          source: "explicit",
          outsideDefinition: true,
        },
        thinkingLevel: { value: "high", source: "explicit" },
      },
    });
  };

  it("clearing an explicit model shows the definition's real default, not the cleared model", () => {
    const onResolve = vi.fn();
    renderCard(card([explicitSonnet()]), {
      onResolve,
      accountModels: connected,
      accountModelsState: ready(connected),
      agentLibrary: ready(agentLibrary),
    });
    const model = () =>
      row("Roadmap update").querySelector<HTMLElement>(
        '[role="group"][aria-label="Model"]',
      )!;
    expect(model().textContent).toContain("not in roadmap-agent's models");
    act(() => buttonIn(model(), "Use agent default").click());
    expect(model().textContent).toContain("Agent default (Claude Opus)");
    expect(model().textContent).toContain("from roadmap-agent");
    expect(model().textContent).not.toContain("not in roadmap-agent's models");
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", runtime: { thinkingLevel: "high" } }],
    });
  });

  it("a newly picked model the definition does not list is marked outside it", async () => {
    const onResolve = vi.fn();
    renderCard(
      card([
        newSessionUpdate({
          runtimePreview: {
            model: {
              value: {
                provider: "claude-sdk",
                modelId: "opus",
                modelName: "Claude Opus",
              },
              source: "definition",
            },
            thinkingLevel: { value: "high", source: "explicit" },
          },
        }),
      ]),
      {
        onResolve,
        accountModels: connected,
        accountModelsState: ready(connected),
        agentLibrary: ready(agentLibrary),
      },
    );
    const model = () =>
      row("Roadmap update").querySelector<HTMLElement>(
        '[role="group"][aria-label="Model"]',
      )!;
    expect(model().textContent).toContain("Agent default (Claude Opus)");
    await act(async () => buttonIn(model(), "Model").click());
    // Automatic leads; its Sonnet entry is the first one.
    const sonnet = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((element) => element.textContent?.includes("Claude Sonnet"));
    await act(async () => sonnet!.click());
    expect(model().textContent).toContain("set here");
    expect(model().textContent).toContain("not in roadmap-agent's models");
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [
        {
          rowId: "row_0",
          runtime: {
            provider: "claude-sdk",
            modelId: "sonnet",
            thinkingLevel: "high",
          },
        },
      ],
    });
  });
});

describe("an existing-session target", () => {
  it("names the target session by its title", () => {
    const standup: PaObjectLinkResolution = {
      uri: "pa://session/other-session",
      objectType: "session",
      knownType: true,
      id: "other-session",
      href: "/sessions/other-session",
      title: "Standup room",
      typeLabel: "Session",
      existence: "exists",
    };
    act(() =>
      root.render(
        <PaObjectLinkSourceProvider
          value={{ references: [standup], request: () => {}, open: () => {} }}
        >
          <ApprovalCard
            approval={card([otherSessionDisable])}
            accountModels={models}
          />
        </PaObjectLinkSourceProvider>,
      ),
    );
    expect(row("Standup nudge").textContent).toContain("Standup room");
    expect(row("Standup nudge").textContent).not.toContain("other-session");
  });
});

/** A row's Runtime section: its heading's container. */
function runtimeSection(region: HTMLElement): HTMLElement {
  const heading = [...region.querySelectorAll("h4")].find(
    (element) => element.textContent === "Runtime",
  );
  if (!heading?.parentElement) throw new Error("No Runtime section");
  return heading.parentElement;
}

/** A runtime-only change: the D8 target line is the same on both sides. */
function runtimeOnlyUpdate(): ScheduleChangeApprovalItem {
  const base = newSessionUpdate();
  const target = (modelId: string, thinkingLevel: "low" | "high") => ({
    ...base.after.target,
    runtime: { provider: "claude-sdk", modelId, thinkingLevel },
  });
  return newSessionUpdate({
    changes: ["target"],
    before: { ...base.before!, target: target("sonnet", "low") },
    after: { ...base.before!, target: target("opus", "high") },
    runtimePreview: {
      model: {
        value: {
          provider: "claude-sdk",
          modelId: "opus",
          modelName: "Claude Opus",
        },
        source: "explicit",
      },
      thinkingLevel: { value: "high", source: "explicit" },
    },
  });
}

describe("an update's runtime reads before and after", () => {
  it("a runtime-only update strikes the stored runtime and inserts the new one", () => {
    renderCard(card([runtimeOnlyUpdate()]));
    const region = row("Roadmap update");
    const runtime = runtimeSection(region);
    expect(runtime.querySelector("del")?.textContent ?? "").toContain(
      "Claude Sonnet",
    );
    expect(runtime.querySelector("del")?.textContent ?? "").toContain("Low");
    expect(runtime.querySelector("ins")?.textContent ?? "").toContain(
      "Claude Opus",
    );
    expect(runtime.querySelector("ins")?.textContent ?? "").toContain("High");
    // The D8 target line stays one line: it carries no runtime.
    expect(region.querySelectorAll("del")).toHaveLength(1);
  });

  it("a user runtime edit on a prompt row is compared with the stored runtime", () => {
    renderCard(card([newSessionUpdate()]));
    const region = row("Roadmap update");
    expect(runtimeSection(region).querySelector("del")).toBeNull();
    const thinking = region.querySelector<HTMLElement>(
      '[role="group"][aria-label="Thinking level"]',
    )!;
    act(() => buttonIn(thinking, "Use agent default").click());
    const runtime = runtimeSection(row("Roadmap update"));
    expect(runtime.querySelector("del")?.textContent ?? "").toContain("High");
    expect(runtime.querySelector("ins")?.textContent ?? "").not.toContain(
      "High",
    );
  });

  it("an unchanged runtime stays one line", () => {
    const item = newSessionUpdate();
    renderCard(card([item], { status: "executed" }));
    const runtime = runtimeSection(row("Roadmap update"));
    expect(runtime.querySelector("del")).toBeNull();
    expect(runtime.querySelector("ins")).toBeNull();
    expect(runtime.textContent).toContain("Claude Sonnet");
  });
});

describe("a decision in flight locks the editors; a resolved card shows the server's values", () => {
  /** Sets a value the way a DOM event does, even on a disabled control. */
  function forceType(
    element: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) {
    const proto =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(
        element,
        value,
      );
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function editorsDisabled(region: HTMLElement): boolean[] {
    const thinking = region.querySelector<HTMLElement>(
      '[role="group"][aria-label="Thinking level"]',
    )!;
    const model = region.querySelector<HTMLElement>(
      '[role="group"][aria-label="Model"]',
    )!;
    return [
      region.querySelector("textarea")!.disabled,
      labelled(region, "Repeats").disabled,
      labelled(region, "Time").disabled,
      labelled(region, "Starts on").disabled,
      labelled(region, "Ends on").disabled,
      buttonIn(model, "Model").disabled,
      buttonIn(thinking, "Thinking level").disabled,
      buttonIn(thinking, "Use agent default").disabled,
    ];
  }

  it("Approve locks every editor; a later edit is neither accepted nor shown once executed", () => {
    const onResolve = vi.fn();
    const pending = card([newSessionUpdate()]);
    renderCard(pending, { onResolve });
    type(row("Roadmap update").querySelector("textarea")!, "Approved prompt");
    expect(editorsDisabled(row("Roadmap update")).some(Boolean)).toBe(false);
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", prompt: "Approved prompt" }],
    });
    const region = row("Roadmap update");
    expect(editorsDisabled(region).every(Boolean)).toBe(true);
    forceType(region.querySelector("textarea")!, "Unsent prompt");
    expect(region.querySelector("textarea")!.value).toBe("Approved prompt");
    const item = newSessionUpdate();
    renderCard(
      {
        ...pending,
        status: "executed",
        body: {
          kind: "scheduleChange",
          items: [
            {
              ...item,
              after: { ...item.after, prompt: "Approved prompt" },
              result: { scheduleId: "sched-roadmap" },
            },
          ],
        },
      },
      { onResolve },
    );
    expect(container.querySelector("textarea")).toBeNull();
    expect(text()).toContain("Approved prompt");
    expect(text()).not.toContain("Unsent prompt");
  });

  it("an edit forced while busy never reaches the draft a refused Approve keeps", () => {
    const onResolve = vi.fn();
    const pending = card([newSessionUpdate()]);
    renderCard(pending, { onResolve });
    type(row("Roadmap update").querySelector("textarea")!, "Kept edit.");
    approve(onResolve);
    forceType(row("Roadmap update").querySelector("textarea")!, "Lost edit.");
    forceType(labelled(row("Roadmap update"), "Time"), "07:15");
    renderCard({ ...pending, error: "Refused." }, { onResolve });
    const region = row("Roadmap update");
    expect(editorsDisabled(region).some(Boolean)).toBe(false);
    expect(region.querySelector("textarea")!.value).toBe("Kept edit.");
    expect(approve(onResolve)).toEqual({
      kind: "scheduleChange",
      items: [{ rowId: "row_0", prompt: "Kept edit." }],
    });
  });

  it("the failsafe re-enables the editors with the drafts kept", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onResolve = vi.fn();
    renderCard(card([newSessionUpdate()]), { onResolve });
    type(row("Roadmap update").querySelector("textarea")!, "Kept edit.");
    approve(onResolve);
    expect(editorsDisabled(row("Roadmap update")).every(Boolean)).toBe(true);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    const region = row("Roadmap update");
    expect(editorsDisabled(region).some(Boolean)).toBe(false);
    expect(region.querySelector("textarea")!.value).toBe("Kept edit.");
  });

  for (const status of [
    "executing",
    "executed",
    "failed",
    "rejected",
    "superseded",
  ] as const) {
    it(`a ${status} echo shows the server's prompt, timing and runtime over local drafts`, () => {
      const pending = card([newSessionUpdate()]);
      renderCard(pending);
      const draft = row("Roadmap update");
      type(draft.querySelector("textarea")!, "Draft prompt");
      type(labelled(draft, "Time"), "07:15");
      act(() =>
        buttonIn(
          draft.querySelector<HTMLElement>(
            '[role="group"][aria-label="Thinking level"]',
          )!,
          "Use agent default",
        ).click(),
      );
      // Resolved on another surface: no Approve here, the drafts still held.
      const server = runtimeOnlyUpdate();
      renderCard({
        ...pending,
        status,
        body: {
          kind: "scheduleChange",
          items: [
            {
              ...server,
              changes: ["prompt", "timing", "target"],
              after: {
                ...server.after,
                prompt: "Server prompt",
                timing: { ...server.after.timing, time: "13:45" },
              },
            },
          ],
        },
      });
      const region = row("Roadmap update");
      expect(region.querySelector("textarea")).toBeNull();
      expect(region.textContent).toContain("Server prompt");
      expect(region.textContent).toContain("13:45");
      expect(region.textContent).not.toContain("Draft prompt");
      expect(region.textContent).not.toContain("07:15");
      const runtime = runtimeSection(region);
      expect(runtime.querySelector("ins")?.textContent ?? "").toContain(
        "Claude Opus",
      );
      expect(runtime.querySelector("ins")?.textContent ?? "").toContain("High");
    });
  }
});
