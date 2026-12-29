// @vitest-environment jsdom
/**
 * Claude's exact versions in the shared pickers: a search for a version
 * matches only that version, and the quick row keeps one pill per alias,
 * which offers its versions when pressed again.
 */
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelOption } from "@assistant/shared";
import { modelSearchFilter } from "./ModelThinkingSelect.tsx";
import { ModelQuickRow } from "./RuntimePicker.tsx";

const model = (over: Partial<ModelOption> & { id: string; name: string }) =>
  ({
    provider: "claude-sdk",
    reasoning: true,
    contextWindow: 1_000_000,
    ...over,
  }) satisfies ModelOption;
const opus = model({
  id: "opus",
  name: "Opus",
  follows: { id: "claude-opus-5-6", name: "Opus-5.6", latest: true },
});
const opus56 = model({
  id: "claude-opus-5-6",
  name: "Opus-5.6",
  versionOf: "opus",
});
const opus55 = model({
  id: "claude-opus-5-5",
  name: "Opus-5.5",
  versionOf: "opus",
});

describe("model search", () => {
  const score = (m: ModelOption, search: string) =>
    modelSearchFilter(`claude-sdk/${m.id}`, search, [
      m.name,
      "Claude SDK",
      m.id,
    ]);

  it("matches a version term only where it appears as typed", () => {
    expect(score(opus55, "Opus-5.5")).toBeGreaterThan(0);
    expect(score(opus56, "Opus-5.5")).toBe(0);
    expect(score(opus, "Opus-5.5")).toBe(0);
    expect(score(opus55, "claude-opus-5-5")).toBeGreaterThan(0);
  });

  it("matches whole version components, never a longer number", () => {
    const fable = (id: string, name: string) =>
      model({ id, name, versionOf: "fable" });
    expect(
      score(fable("claude-fable-5-1", "Fable-5.1"), "Fable-5.1"),
    ).toBeGreaterThan(0);
    expect(score(fable("claude-fable-5-10", "Fable-5.10"), "Fable-5.1")).toBe(
      0,
    );
    // Still typing: a trailing separator runs on.
    expect(score(opus55, "opus-5.")).toBeGreaterThan(0);
  });

  it("finds an account's models by a label holding a digit", () => {
    expect(
      modelSearchFilter("account:t2/claude-sdk/opus", "Team 2", [
        "Opus",
        "Team 2",
        "opus",
      ]),
    ).toBeGreaterThan(0);
  });

  it("keeps a family search fuzzy", () => {
    for (const m of [opus, opus56, opus55])
      expect(score(m, "opus"), m.name).toBeGreaterThan(0);
  });
});

describe("the model quick row", () => {
  const gpt = model({ id: "gpt-6", name: "GPT-6", provider: "openai-codex" });
  let host: HTMLDivElement;
  let root: Root;
  const picked: string[] = [];

  function Row({ initial }: { initial: ModelOption }) {
    const [selected, setSelected] = useState(initial);
    return (
      <ModelQuickRow
        models={[opus, opus56, opus55, gpt]}
        selected={selected}
        onSelect={(next) => {
          picked.push(next.id);
          setSelected(next);
        }}
      />
    );
  }
  const show = (initial: ModelOption) =>
    act(async () => root.render(<Row initial={initial} />));
  const pills = () => [
    ...host.querySelectorAll<HTMLElement>('[role="option"]'),
  ];
  const menuItems = () => [
    ...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ];
  // A quick tap: the whole press lands before the frame a menu opens on.
  const press = (element: HTMLElement | undefined) =>
    act(async () => {
      element?.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerType: "touch",
        }),
      );
      element?.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
      element?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      element?.click();
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Element.prototype.scrollIntoView ??= () => {};
    picked.length = 0;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("marks only a model with versions, selected or not", async () => {
    await show(gpt);
    const carets = () =>
      pills().map((pill) => pill.getAttribute("aria-haspopup"));
    expect(pills().map((pill) => pill.textContent)).toEqual([
      "Opus5.6",
      "GPT-6",
    ]);
    expect(carets()).toEqual(["menu", null]);
  });

  it("selects on the first press and offers the versions on the next", async () => {
    await show(gpt);
    await press(pills()[0]);
    expect(picked).toEqual(["opus"]);
    expect(menuItems()).toEqual([]);

    await press(pills()[0]);
    expect(menuItems().map((item) => item.textContent)).toEqual([
      "Latest5.6",
      "5.6",
      "5.5",
    ]);
    await press(menuItems()[2]);
    expect(picked).toEqual(["opus", "claude-opus-5-5"]);
  });

  it("keeps a pinned version on its alias's pill", async () => {
    await show(opus55);
    expect(
      pills().map((pill) => [
        pill.textContent,
        pill.getAttribute("aria-selected"),
      ]),
    ).toEqual([
      ["Opus5.5", "true"],
      ["GPT-6", "false"],
    ]);
    await press(pills()[0]);
    await press(menuItems()[0]);
    expect(picked).toEqual(["opus"]);
    expect(pills()[0]?.textContent).toBe("Opus5.6");
  });
});
