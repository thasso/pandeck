import { describe, expect, it } from "vitest";
import { hasModeAxis, startedModelDisabled } from "./sessionCapabilities";

describe("hasModeAxis", () => {
  it("offers Build/Plan to every interactive persona", () => {
    for (const agentType of [
      "assistant",
      "personal-assistant",
      "workshop",
      "developer",
    ] as const)
      expect(hasModeAxis({ agentType })).toBe(true);
  });

  it("keeps the server-owned workflow coordinator mode-less", () => {
    expect(hasModeAxis({ agentType: "workflow-coordinator" })).toBe(false);
    expect(hasModeAxis({})).toBe(false);
  });
});

describe("startedModelDisabled", () => {
  const endpointA = {
    id: "openai-compatible",
    provider: "openai-compatible",
  } as const;
  const endpointB = {
    id: "openai-compatible-0123456789ab",
    provider: "openai-compatible",
  } as const;
  const login = { id: "default", provider: "openai-codex" } as const;
  const model = (provider: string) => ({ provider, id: "m" });
  const pi = (account: typeof login | typeof endpointA | typeof endpointB) => ({
    harness: "pi" as const,
    started: true,
    account,
  });

  it("keeps a started pi session on its bound account's models", () => {
    expect(startedModelDisabled(pi(endpointA), model(endpointA.id))).toBe(
      false,
    );
    expect(startedModelDisabled(pi(endpointA), model(endpointB.id))).toBe(true);
    expect(startedModelDisabled(pi(endpointA), model("openai-codex"))).toBe(
      true,
    );
    expect(startedModelDisabled(pi(login), model("openai-codex"))).toBe(false);
    expect(startedModelDisabled(pi(login), model(endpointA.id))).toBe(true);
    expect(startedModelDisabled(pi(login), model("claude-sdk"))).toBe(true);
  });

  it("uses the pi account when known and does not treat its listing as authoritative", () => {
    const listed = { ...pi(endpointA), accountModels: [model(endpointB.id)] };
    expect(startedModelDisabled(listed, model(endpointA.id))).toBe(false);
    expect(startedModelDisabled(listed, model(endpointB.id))).toBe(true);
    const unbound = { ...listed, account: undefined };
    expect(startedModelDisabled(unbound, model(endpointA.id))).toBe(false);
    expect(startedModelDisabled(unbound, model("claude"))).toBe(false);
    expect(startedModelDisabled(unbound, model("claude-sdk"))).toBe(true);
  });

  it("lets a started Claude session pick the Claude models its account offers", () => {
    const claudeAccount = { id: "work", provider: "claude" } as const;
    const claude = (
      accountModels?: readonly { provider: string; id: string }[],
    ) => ({
      harness: "claude-sdk" as const,
      started: true,
      account: claudeAccount,
      accountModels,
    });
    const opus = { provider: "claude-sdk", id: "opus" };
    const haiku = { provider: "claude-sdk", id: "haiku" };
    // Its list unknown: every Claude model, no other harness's.
    expect(startedModelDisabled(claude(), opus)).toBe(false);
    expect(startedModelDisabled(claude(), haiku)).toBe(false);
    expect(startedModelDisabled(claude(), model("openai-codex"))).toBe(true);
    expect(
      startedModelDisabled(claude(), { ...opus, provider: "claude" }),
    ).toBe(true);
    // Its list known: only what it offers, matching both provider and id.
    expect(startedModelDisabled(claude([]), opus)).toBe(true);
    expect(
      startedModelDisabled(claude([{ ...opus, provider: "claude" }]), opus),
    ).toBe(true);
    expect(startedModelDisabled(claude([opus]), opus)).toBe(false);
    expect(startedModelDisabled(claude([opus]), haiku)).toBe(true);
    expect(startedModelDisabled(claude([opus]), model("openai-codex"))).toBe(
      true,
    );
  });

  it("keeps a started session of unknown harness read-only", () => {
    for (const harness of [undefined, "constructor" as never])
      for (const provider of ["openai-codex", "claude-sdk"])
        expect(
          startedModelDisabled(
            { harness, started: true, account: undefined },
            model(provider),
          ),
        ).toBe(true);
  });

  it("refuses the reserved provider before and after the first turn", () => {
    for (const started of [false, true]) {
      const session = { ...pi(login), started };
      expect(startedModelDisabled(session, model("antigravity"))).toBe(true);
      expect(startedModelDisabled(session, model("google-antigravity"))).toBe(
        false,
      );
    }
  });

  it("offers executable choices across accounts before the first turn", () => {
    expect(
      startedModelDisabled(
        { harness: "pi", started: false, account: endpointA },
        model("openai-codex"),
      ),
    ).toBe(false);
  });
});
