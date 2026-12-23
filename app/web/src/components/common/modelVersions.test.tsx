// @vitest-environment jsdom
/**
 * Claude's exact versions in the shared pickers: a search for a version
 * matches only that version, and the quick row keeps one pill per alias.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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
  const pills = (selected: ModelOption) =>
    [
      ...new DOMParser()
        .parseFromString(
          renderToStaticMarkup(
            <ModelQuickRow
              models={[opus, opus56, opus55]}
              selected={selected}
              onSelect={() => {}}
            />,
          ),
          "text/html",
        )
        .querySelectorAll('[role="option"]'),
    ].map((pill) => pill.getAttribute("title"));

  it("offers the alias, naming its version, and the versions behind one trigger", () => {
    expect(pills(opus)).toEqual(["Use Opus (runs Opus-5.6)"]);
  });

  it("shows a selected exact version as its own pill", () => {
    expect(pills(opus55)).toEqual(["Use Opus (runs Opus-5.6)", "Use Opus-5.5"]);
  });
});
