/**
 * The harness table and the translation between a harness's id and its
 * model-picker provider. Which account runs a model is `accountKinds.ts`.
 */
import { expect, test } from "vitest";
import {
  backgroundWorkBackendsForHarness,
  CLAUDE_SDK_PROVIDER,
  HARNESSES,
  REGISTERED_HARNESSES,
  executableHarnessForModelProvider,
  harnessForModelProvider,
  harnessSupportsBackgroundWorkBackend,
  isHarness,
  isSavedHarness,
  modelCompactionWindowRange,
  registeredHarness,
  savedHarnessDriveRefusal,
  unavailableHarnessReason,
  type Harness,
} from "./harnesses.ts";

const HARNESS_IDS: Harness[] = ["pi", "claude-sdk"];

test("exactly two executable harnesses and one unavailable registration", () => {
  expect(Object.keys(HARNESSES)).toEqual(HARNESS_IDS);
  expect(Object.keys(REGISTERED_HARNESSES)).toEqual([
    ...HARNESS_IDS,
    "antigravity",
  ]);
  for (const id of HARNESS_IDS) {
    expect(isHarness(id)).toBe(true);
    expect(registeredHarness(id)).toMatchObject({
      id,
      availability: "executable",
    });
  }
  expect(registeredHarness("antigravity")).toEqual({
    id: "antigravity",
    modelProvider: "antigravity",
    availability: "unavailable",
    label: "Antigravity",
    reason: "Antigravity is not available in Pandeck yet.",
  });
  expect(isHarness("antigravity")).toBe(false);
  for (const unknown of [
    "google-antigravity",
    "Antigravity",
    "__proto__",
    undefined,
  ])
    expect(registeredHarness(unknown)).toBeUndefined();
  expect(harnessForModelProvider("antigravity")).toBe("antigravity");
  expect(executableHarnessForModelProvider("antigravity")).toBeUndefined();
  expect(unavailableHarnessReason("pi", "antigravity")).toBe(
    "Antigravity is not available in Pandeck yet.",
  );
  expect(unavailableHarnessReason("antigravity", CLAUDE_SDK_PROVIDER)).toBe(
    "Antigravity is not available in Pandeck yet.",
  );
});

test("saved binding identity never uses the model-provider fallback", () => {
  for (const id of HARNESS_IDS) {
    expect(isSavedHarness(id)).toBe(true);
    expect(savedHarnessDriveRefusal(id)).toBeUndefined();
  }
  expect(isSavedHarness("antigravity")).toBe(true);
  expect(savedHarnessDriveRefusal("antigravity")).toBe(
    "Antigravity is not available in Pandeck yet.",
  );
  expect(modelCompactionWindowRange({ provider: "antigravity" })).toEqual({
    unavailable: savedHarnessDriveRefusal("antigravity"),
  });
  expect(registeredHarness("antigravity")).not.toHaveProperty("defaultModel");
  for (const other of [
    null,
    "claude",
    "google-antigravity",
    "Antigravity",
    "__proto__",
    "constructor",
    "toString",
    "openai-compatible-0123456789ab",
  ])
    expect(isSavedHarness(other)).toBe(false);
});

test("Claude owns its picker provider; unreserved upstream providers belong to pi", () => {
  expect(harnessForModelProvider(CLAUDE_SDK_PROVIDER)).toBe("claude-sdk");
  for (const upstream of [
    "github-copilot",
    "openai-codex",
    "openai-compatible-0123456789ab",
    "claude",
    "Claude-sdk",
    "google-antigravity",
    "Antigravity",
    "antigravity-preview",
    "",
    "__proto__",
    "constructor",
    "toString",
    undefined,
  ])
    expect(harnessForModelProvider(upstream)).toBe("pi");
});

test("only a harness with one picker provider names it", () => {
  expect(HARNESSES["claude-sdk"].modelProvider).toBe(CLAUDE_SDK_PROVIDER);
  expect(HARNESSES.pi.modelProvider).toBeUndefined();
  for (const id of HARNESS_IDS) {
    const provider = HARNESSES[id].modelProvider;
    if (provider !== undefined)
      expect(harnessForModelProvider(provider)).toBe(id);
  }
});

test("only executable harnesses own background-work backends", () => {
  for (const id of HARNESS_IDS) {
    expect(backgroundWorkBackendsForHarness(id).length).toBeGreaterThan(0);
  }
  // The native backend first: it is the one each harness's own tools admit
  // under. Both may own server tasks, which neither engine runs.
  expect(backgroundWorkBackendsForHarness("pi")).toEqual([
    "host-process",
    "server-task",
  ]);
  expect(backgroundWorkBackendsForHarness("claude-sdk")).toEqual([
    "claude-query",
    "server-task",
  ]);
  for (const id of HARNESS_IDS)
    expect(harnessSupportsBackgroundWorkBackend(id, "server-task")).toBe(true);
  expect(backgroundWorkBackendsForHarness("antigravity")).toEqual([]);
  expect(
    harnessSupportsBackgroundWorkBackend("antigravity", "server-task"),
  ).toBe(false);
});
