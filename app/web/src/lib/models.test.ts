import { expect, test } from "vitest";
import { modelKey, type ModelOption } from "@assistant/shared";
import { visibleModels } from "./models.ts";

test("a stale catalog cannot offer a reserved provider even if it is first in saved order", () => {
  const reserved: ModelOption = {
    id: "gemini-fixture",
    provider: "antigravity",
    name: "Colliding registry option",
    reasoning: false,
    contextWindow: 200_000,
  };
  const upstream = { ...reserved, provider: "google-antigravity" };
  expect(
    visibleModels([reserved, upstream], {
      models: {
        hidden: [],
        order: [modelKey(reserved), modelKey(upstream)],
        compactionWindows: {},
        compactionSummaryTokenCap: 32_000,
      },
    }),
  ).toEqual([upstream]);
});

test("reserved models and hidden aliases are filtered before stable picker ordering", () => {
  const hiddenAlias: ModelOption = {
    id: "opus",
    provider: "claude-sdk",
    name: "Opus",
    reasoning: true,
    contextWindow: 200_000,
  };
  const hiddenVersion: ModelOption = {
    ...hiddenAlias,
    id: "claude-opus-5-5",
    name: "Opus-5.5",
    versionOf: hiddenAlias.id,
  };
  const visibleVersion: ModelOption = {
    ...hiddenVersion,
    id: "claude-sonnet-5-6",
    name: "Sonnet-5.6",
    versionOf: "sonnet",
  };
  // Hiding the Claude alias must not hide another provider's matching id.
  const upstream = { ...hiddenAlias, provider: "google-antigravity" };
  const reserved = { ...upstream, provider: "antigravity" };
  const ordered = { ...upstream, id: "ordered-fixture" };
  expect(
    visibleModels(
      [reserved, hiddenAlias, upstream, hiddenVersion, visibleVersion, ordered],
      {
        models: {
          hidden: [modelKey(hiddenAlias)],
          order: [
            modelKey(reserved),
            modelKey(hiddenVersion),
            modelKey(ordered),
          ],
          compactionWindows: {},
          compactionSummaryTokenCap: 32_000,
        },
      },
    ),
  ).toEqual([ordered, upstream, visibleVersion]);
});
