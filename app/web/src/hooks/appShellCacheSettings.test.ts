// @vitest-environment jsdom
import { PI_COMPACTION_SUMMARY_TOKEN_CAP_LIMITS } from "@assistant/shared";
import { afterEach, expect, it } from "vitest";
import { writeAppShellCacheRecord } from "../lib/appShellCacheStore.ts";
import { createInitialState } from "./useAssistant.ts";

/**
 * A shell cache saved before a settings part existed still hydrates every
 * part: the new-session page and Settings → Models index
 * `settings.models.compactionWindows` on the first render.
 */

afterEach(() => window.localStorage.clear());

it("a cache from before model compaction windows hydrates them empty", () => {
  writeAppShellCacheRecord({
    version: 1,
    savedAt: Date.now(),
    models: [],
    agents: [],
    sessions: [],
    slashCommands: [],
    settings: { models: { hidden: ["p:x"], order: ["p:y"] } },
  });
  const state = createInitialState();
  expect(state.hydrated).toBe(true);
  expect(state.settings.models).toEqual({
    hidden: ["p:x"],
    order: ["p:y"],
    compactionWindows: {},
    compactionSummaryTokenCap: PI_COMPACTION_SUMMARY_TOKEN_CAP_LIMITS.default,
  });
});
