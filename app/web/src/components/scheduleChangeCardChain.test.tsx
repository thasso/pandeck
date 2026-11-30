// @vitest-environment jsdom
/**
 * A Schedule change card shown in a chat, through the real transcript chain
 * MessageList → AssistantMessage → lazy ApprovalCard: the account/model list's
 * load state and the Project names reach the card, so a list still loading is
 * never drawn as "No models available" and the target line names its Project
 * while no Schedule page or detail is open. Fixtures are disposable.
 *   cd app/web && pnpm exec vitest run src/components/scheduleChangeCardChain.test.tsx
 */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AccountModelOption,
  ApprovalCard as ApprovalCardData,
  DisplayMessage,
  EntryLibraryList,
} from "@assistant/shared";
import { mount } from "../test/mount.tsx";
import { failed, loading, ready } from "../lib/loadState.ts";
import { schedulePath } from "../hooks/useSessionRouting.ts";
import { MessageList } from "./MessageList.tsx";
import type { TranscriptViewPrefs } from "./transcriptView.ts";

const view: TranscriptViewPrefs = {
  showThinking: false,
  showTools: true,
  expandThinking: false,
  expandTools: false,
  wrapToolLines: false,
};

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
});
afterEach(() => vi.unstubAllGlobals());

const approval: ApprovalCardData = {
  renderKind: "approval",
  id: "ap_sched",
  sessionId: "s1",
  kind: "scheduleChange",
  status: "pending",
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
          name: "Roadmap update",
          prompt: "Update the roadmap.",
          timing: {
            kind: "weekly",
            days: ["mon"],
            time: "11:00",
            timeZone: "Europe/Berlin",
          },
          target: {
            kind: "newSession",
            agentType: "assistant",
            agent: "roadmap-agent",
            projectId: "proj-1",
            runtime: {},
          },
          enabled: true,
        },
        runtimePreview: {
          model: {
            value: { provider: "claude-sdk", modelId: "sonnet" },
            source: "definition",
          },
          thinkingLevel: { value: "high", source: "definition" },
        },
        nextOccurrences: [],
      },
    ],
  },
} as ApprovalCardData;

const messages: DisplayMessage[] = [
  {
    id: "approval-ap_sched",
    role: "assistant",
    createdAt: new Date(Date.UTC(2026, 10, 29, 10, 0)).toISOString(),
    blocks: [{ kind: "approval", approval }],
  } as DisplayMessage,
];

async function mountChain(
  list: DisplayMessage[],
  extra: Record<string, unknown>,
) {
  const mounted = mount();
  await act(async () => {
    mounted.render(
      <MessageList
        sessionId="s1"
        messages={list}
        view={view}
        accountModels={[]}
        {...(extra as Record<string, never>)}
      />,
    );
    // The card is a lazy chunk.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // The lazy chunk resolves on a later tick; wait for its fallback to go.
  for (
    let tick = 0;
    tick < 100 && document.body.textContent?.includes("Opening card");
    tick++
  )
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  // The lazy card itself loaded: its shared chrome is drawn.
  expect(document.body.textContent).toContain("Create a Schedule");
  return mounted;
}

async function renderChain(extra: Record<string, unknown>) {
  const mounted = await mountChain(messages, extra);
  expect(document.body.textContent).toContain("Approve");
  return mounted;
}

function regionNamed(name: string): HTMLElement {
  const found = [
    ...document.querySelectorAll<HTMLElement>('[role="region"]'),
  ].find((region) => {
    const labelId = region.getAttribute("aria-labelledby");
    return (
      (labelId ? document.getElementById(labelId)?.textContent : null) === name
    );
  });
  if (!found) throw new Error(`No row region named ${name}`);
  return found;
}

it("a chat card's model list still loading says so, never No models available", async () => {
  await renderChain({
    accountModelsState: loading(),
    projectNames: { "proj-1": "Pandeck" },
  });
  const model = regionNamed("Roadmap update").querySelector<HTMLElement>(
    '[role="group"][aria-label="Model"]',
  )!;
  const trigger = [...model.querySelectorAll("button")].find(
    (element) =>
      element.getAttribute("aria-label") === "Model" ||
      element.getAttribute("title") === "Model",
  )!;
  await act(async () => trigger.click());
  expect(document.body.textContent).not.toContain("No models available");
  expect(document.body.textContent).toContain(
    "Loading credential profiles and models",
  );
});

it("a chat card's failed model list offers Retry from the host", async () => {
  const onRetryAccountModels = vi.fn();
  await renderChain({
    accountModelsState: failed("offline"),
    onRetryAccountModels,
  });
  const region = regionNamed("Roadmap update");
  expect(region.textContent).toContain(
    "Credential profiles are unavailable: offline",
  );
  const retry = [...region.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === "Retry",
  )!;
  await act(async () => retry.click());
  expect(onRetryAccountModels).toHaveBeenCalledTimes(1);
});

it("a chat card names its target's Project from the host's names", async () => {
  await renderChain({
    accountModelsState: loading(),
    projectNames: { "proj-1": "Pandeck" },
  });
  expect(regionNamed("Roadmap update").textContent).toContain(
    "New session · roadmap-agent · Pandeck",
  );
});

it("a chat card's definition defaults come from the host's agent library", async () => {
  // The row's preview names Sonnet as the definition's model; the library is
  // the authority for what the definition really runs and lists.
  const opus: AccountModelOption = {
    provider: "claude-sdk",
    id: "opus",
    name: "Claude Opus",
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 200_000,
    credentialProfileId: "work",
    accountName: "Work",
  };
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
        models: [
          {
            spec: "claude-sdk/opus",
            provider: "claude-sdk",
            modelId: "opus",
            thinkingLevel: "high",
          },
        ],
      },
    },
  };
  await renderChain({
    accountModels: [opus],
    accountModelsState: ready([opus]),
    agentLibrary: ready(agentLibrary),
  });
  const model = regionNamed("Roadmap update").querySelector<HTMLElement>(
    '[role="group"][aria-label="Model"]',
  )!;
  expect(model.textContent).toContain("Agent default (Claude Opus)");
  expect(model.textContent).toContain("from roadmap-agent");
});

it("a chat card's written Schedule opens through the host", async () => {
  const onOpenSchedule = vi.fn();
  const executed = {
    ...approval,
    status: "executed",
    decision: "approved",
    body: {
      kind: "scheduleChange",
      items: [
        {
          ...(approval.body as { items: object[] }).items[0],
          result: { scheduleId: "sched-roadmap" },
        },
      ],
    },
  } as ApprovalCardData;
  await mountChain(
    [{ ...messages[0]!, blocks: [{ kind: "approval", approval: executed }] }],
    { onOpenSchedule },
  );
  const link = regionNamed("Roadmap update").querySelector("a");
  expect(link?.getAttribute("href")).toBe(schedulePath("sched-roadmap"));
  await act(async () => link!.click());
  expect(onOpenSchedule).toHaveBeenCalledWith("sched-roadmap");
});
