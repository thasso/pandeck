import { afterEach, expect, test, vi } from "vitest";
import * as settings from "../settings.ts";
import type { PiModel, SessionStart } from "./create.ts";
import * as models from "./models.ts";
import {
  prepareAssistantRuntime,
  prepareMergeRuntime,
  prepareNamedRuntime,
  runtimeSessionSpec,
} from "./runtimeSession.ts";

const start = {
  agentType: "developer",
  credentialProfileId: "chosen-account",
  thinkingLevel: "high",
  title: "Exact model",
} satisfies SessionStart;
const pi = { provider: "openai-compatible-0123456789ab", modelId: "requested" };
const claude = { provider: "claude-sdk", modelId: "claude-opus-legacy" };
const exact = {
  provider: pi.provider,
  id: pi.modelId,
  contextWindow: 192_000,
} as PiModel;
const helper = { provider: "openai-codex", id: "helper" } as PiModel;

function claudeEnabled(enabled: boolean) {
  const real = settings.getSettings();
  vi.spyOn(settings, "getSettings").mockReturnValue({
    ...real,
    claudeSdk: { ...real.claudeSdk, enabled },
  });
}

afterEach(() => vi.restoreAllMocks());

test("exact pi resolves once on the selected account and reuses the handle for the window", async () => {
  const deps = {
    findPiModel: vi.fn().mockResolvedValue(exact),
    newSessionId: vi.fn(),
  };
  const preparation = prepareNamedRuntime(start, pi, deps);
  expect(preparation).toBeInstanceOf(Promise);
  const prepared = await preparation;
  expect(prepared?.spec).toEqual({ ...start, harness: "pi", model: exact });
  expect(prepared?.spec.harness === "pi" && prepared.spec.model).toBe(exact);
  expect(prepared?.windowModel).toBe(exact);
  expect(deps.findPiModel.mock.calls).toEqual([
    [start.credentialProfileId, pi.provider, pi.modelId],
  ]);
  expect(deps.newSessionId).not.toHaveBeenCalled();
});

test("exact pi propagates a lookup miss or exception instead of trying the slot fallback", async () => {
  const failure = new Error("catalog unavailable");
  const lookup = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(failure);
  const fallback = vi.spyOn(models, "piModelForSlot").mockResolvedValue(helper);
  const deps = { findPiModel: lookup, newSessionId: vi.fn() };
  await expect(prepareNamedRuntime(start, pi, deps)).resolves.toBeUndefined();
  await expect(prepareNamedRuntime(start, pi, deps)).rejects.toBe(failure);
  expect(lookup.mock.calls).toEqual(
    Array(2).fill([start.credentialProfileId, pi.provider, pi.modelId]),
  );
  expect(fallback).not.toHaveBeenCalled();
});

test("named Claude is synchronous, keeps the exact model id, and has a provider-only window for unknown models", () => {
  const deps = { findPiModel: vi.fn(), newSessionId: vi.fn(() => "named-id") };
  const prepared = prepareNamedRuntime(start, claude, deps);
  expect(prepared).toEqual({
    spec: {
      ...start,
      harness: "claude-sdk",
      modelId: claude.modelId,
      id: "named-id",
    },
    windowModel: expect.objectContaining({
      provider: "claude-sdk",
      id: "opus",
    }),
  });
  const unknown = prepareNamedRuntime(
    start,
    { ...claude, modelId: "unknown" },
    deps,
  );
  expect(unknown).toEqual({
    spec: {
      ...start,
      harness: "claude-sdk",
      modelId: "unknown",
      id: "named-id",
    },
    windowModel: { provider: "claude-sdk" },
  });
  expect(deps.findPiModel).not.toHaveBeenCalled();
  expect(deps.newSessionId).toHaveBeenCalledTimes(2);
});

test("enabled Claude slots omit the ID; merge alone normalizes the model", () => {
  claudeEnabled(true);
  const exactLookup = vi
    .spyOn(models, "piModelForAccount")
    .mockResolvedValue(exact);
  const slotLookup = vi
    .spyOn(models, "piModelForSlot")
    .mockResolvedValue(helper);
  const assistantStart = { ...start, agentType: "personal-assistant" as const };
  const assistant = prepareAssistantRuntime(
    assistantStart,
    claude,
    "Profile instructions",
  );
  expect(assistant).toMatchObject({
    spec: {
      ...assistantStart,
      harness: "claude-sdk",
      modelId: claude.modelId,
      additionalSystemPrompt: "Profile instructions",
    },
  });
  expect(assistant).not.toHaveProperty("spec.id");
  const merge = prepareMergeRuntime(start, claude);
  expect(merge).toMatchObject({
    spec: { ...start, harness: "claude-sdk", modelId: "opus" },
  });
  expect(merge).not.toHaveProperty("spec.id");
  expect(exactLookup).not.toHaveBeenCalled();
  expect(slotLookup).not.toHaveBeenCalled();
});

test("only the assistant may use the pi slot fallback, including for a disabled Claude slot", async () => {
  claudeEnabled(false);
  const slotLookup = vi
    .spyOn(models, "piModelForSlot")
    .mockResolvedValue(helper);
  const exactLookup = vi
    .spyOn(models, "piModelForAccount")
    .mockResolvedValue(undefined);
  for (const slot of [pi, claude])
    expect(await prepareAssistantRuntime(start, slot, "profile")).toEqual({
      spec: { ...start, harness: "pi", model: helper },
      windowModel: helper,
    });
  expect(slotLookup.mock.calls).toEqual([
    [pi, start.credentialProfileId],
    [claude, start.credentialProfileId],
  ]);
  expect(exactLookup).not.toHaveBeenCalled();
  expect(() => prepareMergeRuntime(start, claude)).toThrow(
    "Claude SDK is disabled; configure a pi model for the merge agent.",
  );
  await expect(prepareMergeRuntime(start, pi)).resolves.toBeUndefined();
  expect(exactLookup.mock.calls).toEqual([
    [start.credentialProfileId, pi.provider, pi.modelId],
  ]);
  expect(slotLookup).toHaveBeenCalledTimes(2);
});

test("an unavailable selection never reaches named, assistant, merge or frozen dispatch", async () => {
  const unavailable = { provider: "antigravity", modelId: "gemini-fixture" };
  const reason = "Antigravity is not available in Pandeck yet.";
  const exactLookup = vi
    .spyOn(models, "piModelForAccount")
    .mockResolvedValue(exact);
  const fallback = vi.spyOn(models, "piModelForSlot").mockResolvedValue(helper);
  const deps = {
    findPiModel: vi.fn().mockResolvedValue(exact),
    newSessionId: vi.fn(),
  };
  expect(() => prepareNamedRuntime(start, unavailable, deps)).toThrow(reason);
  expect(() => prepareAssistantRuntime(start, unavailable, "profile")).toThrow(
    reason,
  );
  expect(() => prepareMergeRuntime(start, unavailable)).toThrow(reason);
  for (const harness of ["pi", "claude-sdk"] as const)
    await expect(
      runtimeSessionSpec(start, { ...unavailable, harness }),
    ).rejects.toThrow(reason);
  await expect(
    runtimeSessionSpec(start, { ...pi, harness: "antigravity" as never }),
  ).rejects.toThrow(reason);
  expect(deps.findPiModel).not.toHaveBeenCalled();
  expect(deps.newSessionId).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  expect(exactLookup).not.toHaveBeenCalled();
});

test("the schedule resolver dispatches by the frozen harness, not a fresh provider classification", async () => {
  const lookup = vi.spyOn(models, "piModelForAccount").mockResolvedValue(exact);
  const spec = await runtimeSessionSpec(start, {
    ...pi,
    harness: "claude-sdk",
  });
  expect(spec).toEqual({
    ...start,
    harness: "claude-sdk",
    modelId: pi.modelId,
    id: expect.any(String),
  });
  expect(lookup).not.toHaveBeenCalled();
});
