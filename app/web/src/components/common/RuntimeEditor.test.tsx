// @vitest-environment jsdom
/**
 * The runtime editor's effort display: a Schedule shows its stored effort
 * exactly, whatever the model list reads; the spawn row and every other
 * caller keep clamping to the model's ladder.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountModelOption, ThinkingLevel } from "@assistant/shared";
import { failed, loading, ready, type LoadState } from "../../lib/loadState.ts";
import { ThinkingSelect } from "./ModelThinkingSelect.tsx";
import { RuntimeEditor } from "./RuntimeEditor.tsx";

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
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function option(
  id: string,
  supportedThinkingLevels: ThinkingLevel[],
): AccountModelOption {
  return {
    provider: "claude-sdk",
    id,
    name: id,
    reasoning: true,
    supportedThinkingLevels,
    contextWindow: 200_000,
    credentialProfileId: "work",
    accountName: "Work",
  };
}

const HIGH = {
  provider: "claude-sdk",
  modelId: "sonnet",
  thinkingLevel: "high",
} as const;

/** The effort trigger's text: the short and the full label. */
function effortShown(): string {
  return (
    [
      ...container.querySelectorAll('[aria-label="Thinking level"] button'),
    ].find((button) => /thinking/i.test(button.getAttribute("title") ?? ""))
      ?.textContent ?? ""
  );
}

function renderSchedule(modelsState: LoadState<readonly AccountModelOption[]>) {
  act(() =>
    root.render(
      <RuntimeEditor
        mode="schedule"
        modelsState={modelsState}
        value={{ ...HIGH }}
        onChange={() => {}}
      />,
    ),
  );
}

describe("a Schedule's stored effort is shown exactly", () => {
  it("while the model list loads", () => {
    renderSchedule(loading());
    expect(effortShown()).toContain("High");
    expect(effortShown()).not.toContain("Off");
  });

  it("when the model list failed with no data", () => {
    renderSchedule(failed("boom"));
    expect(effortShown()).toContain("High");
    expect(effortShown()).not.toContain("Off");
  });

  it("when no account offers the model any more", () => {
    renderSchedule(ready([option("opus", ["off", "low", "high"])]));
    expect(effortShown()).toContain("High");
    expect(effortShown()).not.toContain("Off");
  });

  it("when the offered model has no such level: shown, not substituted", () => {
    renderSchedule(ready([option("sonnet", ["off", "low"])]));
    expect(effortShown()).toContain("High");
    expect(effortShown()).not.toContain("Low");
  });

  it("an offered level reads the same as before", () => {
    renderSchedule(ready([option("sonnet", ["off", "low", "high"])]));
    expect(effortShown()).toContain("High");
  });
});

describe("other callers keep clamping to the model's ladder", () => {
  it("the spawn row with no matched model shows the clamp, locked", () => {
    act(() =>
      root.render(
        <div role="group" aria-label="Thinking level">
          <RuntimeEditor
            mode="spawn"
            models={[]}
            value={{ provider: "claude-sdk", id: "sonnet" }}
            placeholder="Select model"
            onModel={() => {}}
            ladderModel={undefined}
            thinkingLevel="high"
            onThinking={() => {}}
          />
        </div>,
      ),
    );
    expect(effortShown()).toContain("Off");
    expect(effortShown()).not.toContain("High");
  });

  it("ThinkingSelect without exact clamps to the model's highest level", () => {
    act(() =>
      root.render(
        <div role="group" aria-label="Thinking level">
          <ThinkingSelect
            model={option("sonnet", ["off", "low"])}
            value="high"
            onChange={() => {}}
          />
        </div>,
      ),
    );
    expect(effortShown()).toContain("Low");
    expect(effortShown()).not.toContain("High");
  });
});
