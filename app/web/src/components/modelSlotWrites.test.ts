import { describe, expect, test } from "vitest";
import { applyModelSlotChange, modelSlotWrites } from "./AgentModelFields.tsx";

describe("modelSlotWrites (Task-1661)", () => {
  test("Automatic without a level writes the pin empty and no level", () => {
    expect(
      modelSlotWrites("sessionNaming", { provider: "p", modelId: "m" }),
    ).toEqual([
      { path: "sessionNaming.provider", value: "p" },
      { path: "sessionNaming.modelId", value: "m" },
      { path: "sessionNaming.credentialProfileId", value: "" },
    ]);
  });

  test("an account pick with a level writes all four leaves", () => {
    expect(
      modelSlotWrites("worktrees.mergeAgent", {
        provider: "claude-sdk",
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "high",
        credentialProfileId: "cp_work",
      }),
    ).toEqual([
      { path: "worktrees.mergeAgent.provider", value: "claude-sdk" },
      { path: "worktrees.mergeAgent.modelId", value: "claude-sonnet-4-6" },
      { path: "worktrees.mergeAgent.credentialProfileId", value: "cp_work" },
      { path: "worktrees.mergeAgent.thinkingLevel", value: "high" },
    ]);
  });

  test("names only leaves applyModelSlotChange changes, never a sibling", () => {
    const slot = {
      enabled: true,
      provider: "old",
      modelId: "old-model",
      thinkingLevel: "low" as const,
      credentialProfileId: "cp_old",
    };
    const change = { provider: "p", modelId: "m" };
    const applied = applyModelSlotChange(slot, change);
    const writes = modelSlotWrites("sessionNaming", change);
    for (const write of writes) {
      const leaf = write.path.slice("sessionNaming.".length);
      const after = (applied as Record<string, unknown>)[leaf];
      // `""` is the wire form of a removed pin.
      expect(write.value).toBe(after ?? "");
    }
    expect(writes.map((write) => write.path)).not.toContain(
      "sessionNaming.enabled",
    );
    // The stored level survives a change that carries none.
    expect(applied.thinkingLevel).toBe("low");
  });
});
