import { describe, expect, it } from "vitest";
import type {
  CredentialProfileProvider,
  EntryLibraryList,
} from "@assistant/shared";
import {
  agentAcrossPersonaSwitch,
  agentDraft,
  agentWindowDefault,
  leftNewSessionPage,
  offersNewSessionWindow,
  reconcileStagedAgent,
  reissuedFirstSend,
  stagedSessionRecord,
  withoutAgent,
} from "./stagedSession.ts";

/**
 * What a new-session draft keeps across restages (`docs/agent-definitions.md`
 * "UI"): a picked agent definition rides on the record, so only a restage
 * that keeps the agent's runtime carries it, and leaving the page drops it.
 */
describe("staged session record", () => {
  const agentDraft = stagedSessionRecord({
    id: "draft",
    harness: "claude-sdk",
    agentType: "developer",
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "high",
    mode: "plan",
    agent: "test-reviewer",
  });

  it("carries the agent only when a restage passes it on", () => {
    expect(agentDraft.agent).toBe("test-reviewer");
    // A model, effort or account pick passes it on (App's pickers do); a
    // restage that does not, a persona pick or a fresh start, drops it.
    const repicked = stagedSessionRecord({
      id: agentDraft.id,
      harness: "claude-sdk",
      agentType: "developer",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
      mode: agentDraft.mode,
    });
    expect(repicked.agent).toBeUndefined();
    expect(repicked.mode).toBe("plan");
  });

  it("keeps the agent across a same-persona restage, never across a persona switch", () => {
    expect(agentAcrossPersonaSwitch(agentDraft, "developer")).toBe(
      "test-reviewer",
    );
    expect(agentAcrossPersonaSwitch(agentDraft, "assistant")).toBeUndefined();
    expect(agentAcrossPersonaSwitch(null, "developer")).toBeUndefined();
  });

  it("drops Plan and the agent once the user leaves the page, keeping the runtime", () => {
    const left = leftNewSessionPage(agentDraft);
    expect(left).toEqual({
      id: "draft",
      harness: "claude-sdk",
      agentType: "developer",
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "high",
    });
    expect(leftNewSessionPage(left)).toBe(left);
    expect(leftNewSessionPage(null)).toBeNull();
  });
});

describe("re-issuing a failed first send", () => {
  const held = {
    id: "draft",
    harness: "claude-sdk" as const,
    agentType: "developer" as const,
    text: "first try",
    modelProvider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "high" as const,
    agent: "test-reviewer",
    credentialProfileId: "claude-work",
    attachTaskId: "780",
    worktreeId: "wt-1",
    clientRequestId: "req-1",
  };

  it("keeps the consumed context and request, and sends what the pickers show now", () => {
    expect(
      reissuedFirstSend(
        held,
        {
          harness: "claude-sdk",
          agentType: "developer",
          credentialProfileId: "claude-work",
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "low",
        },
        { text: "second try" },
      ),
    ).toEqual({
      id: "draft",
      harness: "claude-sdk",
      agentType: "developer",
      text: "second try",
      modelProvider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: "claude-work",
      attachTaskId: "780",
      worktreeId: "wt-1",
      clientRequestId: "req-1",
    });
  });

  it("follows the draft's engine, persona and account, not the held ones", () => {
    // After a refused Claude agent send the user moves to an OpenAI account
    // and the assistant persona: the retry is what they see now.
    expect(
      reissuedFirstSend(
        held,
        {
          harness: "pi",
          agentType: "assistant",
          credentialProfileId: "openai-work",
          provider: "openai-codex",
          modelId: "gpt-6-luna",
          thinkingLevel: "medium",
        },
        { text: "third try" },
      ),
    ).toEqual({
      id: "draft",
      harness: "pi",
      agentType: "assistant",
      credentialProfileId: "openai-work",
      text: "third try",
      modelProvider: "openai-codex",
      modelId: "gpt-6-luna",
      thinkingLevel: "medium",
      attachTaskId: "780",
      worktreeId: "wt-1",
      clientRequestId: "req-1",
    });
  });

  it("carries the agent only while the draft still has it", () => {
    expect(
      reissuedFirstSend(
        held,
        {
          harness: "claude-sdk",
          agentType: "developer",
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          agent: "test-reviewer",
        },
        { text: "again" },
      ).agent,
    ).toBe("test-reviewer");
  });

  it.each([
    [false, true],
    [true, false],
  ])(
    "takes the enterprise requirement from the draft (held %s, now %s)",
    (before, now) => {
      const sent = reissuedFirstSend(
        { ...held, ...(before ? { requiresEnterprise: true } : {}) },
        {
          harness: "claude-sdk",
          agentType: "developer",
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          requiresEnterprise: now,
          agent: "test-reviewer",
        },
        { text: "again" },
      );
      if (now) expect(sent.requiresEnterprise).toBe(true);
      else expect("requiresEnterprise" in sent).toBe(false);
    },
  );

  it("lands on the draft's own id when a restage gave it a new one", () => {
    const draft = {
      harness: "claude-sdk" as const,
      agentType: "developer" as const,
      provider: "claude-sdk",
      modelId: "opus",
    };
    expect(
      reissuedFirstSend(held, { ...draft, id: "restaged" }, { text: "again" })
        .id,
    ).toBe("restaged");
    expect(reissuedFirstSend(held, draft, { text: "again" }).id).toBe("draft");
  });
});

describe("staging an agent definition", () => {
  const list: EntryLibraryList = {
    libraryPath: "/data/agents",
    entries: [],
    diagnostics: [],
    agentRuntimes: {
      "test-reviewer": {
        persona: "developer",
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "high",
        models: [],
      },
      stale: { problem: "No model." },
    },
  };
  const accounts: { id: string; provider: CredentialProfileProvider }[] = [
    { id: "openai-1", provider: "openai-codex" },
    { id: "claude-1", provider: "claude" },
    { id: "claude-2", provider: "claude" },
  ];

  it("stages the definition's runtime on an account of its provider", () => {
    expect(agentDraft(list, "test-reviewer", accounts, "claude-2")).toEqual({
      harness: "claude-sdk",
      agentType: "developer",
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "high",
      agent: "test-reviewer",
      accountId: "claude-2",
    });
    // A picked account of another provider gives way to the first Claude one.
    expect(
      agentDraft(list, "test-reviewer", accounts, "openai-1")?.accountId,
    ).toBe("claude-1");
    expect(agentDraft(list, "stale", accounts, "claude-1")).toBeUndefined();
    // No account of its provider (or none read yet): nothing is staged.
    expect(agentDraft(list, "test-reviewer", [], undefined)).toBeUndefined();
    expect(
      agentDraft(list, "test-reviewer", [accounts[0]!], "openai-1"),
    ).toBeUndefined();
    expect(agentDraft(list, "nobody", accounts, "claude-1")).toBeUndefined();
  });

  it("does not stage an unavailable model from a stale library projection", () => {
    const stale = {
      ...list,
      agentRuntimes: {
        stale: {
          persona: "assistant",
          provider: "antigravity",
          modelId: "gemini-fixture",
          thinkingLevel: "off",
          models: [],
        },
      },
    } satisfies EntryLibraryList;
    expect(agentDraft(stale, "stale", accounts, "openai-1")).toBeUndefined();
  });

  it("follows the library: keep its role whatever runs it, drop when gone", () => {
    const record = stagedSessionRecord({
      id: "draft",
      ...agentDraft(list, "test-reviewer", accounts, "claude-1")!,
      mode: undefined,
    });
    expect(reconcileStagedAgent(record, list)).toBe("keep");
    expect(reconcileStagedAgent(record, undefined)).toBe("keep");
    expect(
      reconcileStagedAgent(record, {
        ...list,
        agentRuntimes: {
          "test-reviewer": {
            persona: "developer",
            provider: "claude-sdk",
            modelId: "opus",
            thinkingLevel: "medium",
            models: [],
          },
        },
      }),
    ).toBe("keep");
    // A definition whose default cannot run still has its role.
    expect(
      reconcileStagedAgent(record, {
        ...list,
        agentRuntimes: {
          "test-reviewer": {
            problem: "Its default cannot run.",
            persona: "developer",
            models: [],
          },
        },
      }),
    ).toBe("keep");
    // A persona change is dropped, not restaged: the draft keeps the persona
    // its context was staged for.
    expect(
      reconcileStagedAgent(record, {
        ...list,
        agentRuntimes: {
          "test-reviewer": {
            persona: "assistant",
            provider: "claude-sdk",
            modelId: "opus",
            thinkingLevel: "high",
            models: [],
          },
        },
      }),
    ).toBe("drop");
    expect(
      reconcileStagedAgent(record, {
        ...list,
        agentRuntimes: { "test-reviewer": { problem: "Gone." } },
      }),
    ).toBe("drop");
    expect(reconcileStagedAgent(record, { ...list, agentRuntimes: {} })).toBe(
      "drop",
    );
    expect(withoutAgent(record).agent).toBeUndefined();
    expect(withoutAgent(record).modelId).toBe("opus");
  });
});

describe("the new-session compaction window", () => {
  const held = {
    id: "draft",
    harness: "claude-sdk" as const,
    agentType: "developer" as const,
    text: "first try",
    modelProvider: "claude-sdk",
    modelId: "opus",
    compactionWindow: 400_000,
  };
  const draft = {
    harness: "claude-sdk" as const,
    agentType: "developer" as const,
    provider: "claude-sdk",
    thinkingLevel: "high" as const,
  };

  it("a retry sends the draft's window now, not the held one", () => {
    // Edited since the failure.
    expect(
      reissuedFirstSend(
        held,
        { ...draft, modelId: "opus", compactionWindow: 200_000 },
        { text: "again" },
      ).compactionWindow,
    ).toBe(200_000);
    expect(
      reissuedFirstSend(
        held,
        { ...draft, modelId: "opus", compactionWindow: null },
        { text: "again" },
      ).compactionWindow,
    ).toBeNull();
    // No pick shown (a model re-picked since, or Use default): none is sent.
    expect(
      reissuedFirstSend(
        held,
        { ...draft, modelId: "sonnet" },
        { text: "again" },
      ),
    ).not.toHaveProperty("compactionWindow");
  });

  it("is offered only where the first send can carry it", () => {
    const draft = {
      started: false,
      staged: true,
      reviewStaged: false,
      held: null,
    };
    expect(offersNewSessionWindow(draft)).toBe(true);
    // A failed plain first send held for retry: the retry carries the pick.
    expect(
      offersNewSessionWindow({ ...draft, held: { input: { id: "x" } } }),
    ).toBe(true);
    expect(offersNewSessionWindow({ ...draft, started: true })).toBe(false);
    expect(offersNewSessionWindow({ ...draft, staged: false })).toBe(false);
    // A worktree-comment review, staged and then sent and held for retry: its
    // handoff takes no window either way.
    expect(offersNewSessionWindow({ ...draft, reviewStaged: true })).toBe(
      false,
    );
    expect(offersNewSessionWindow({ ...draft, held: { input: null } })).toBe(
      false,
    );
  });

  it("reads an agent definition's default only from a runnable one", () => {
    const list = {
      agentRuntimes: {
        windowed: {
          persona: "developer",
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "high",
          compactionWindow: 300_000,
          models: [],
        },
        broken: { problem: "No model." },
      },
    } as unknown as EntryLibraryList;
    expect(agentWindowDefault(list, "windowed")).toBe(300_000);
    expect(agentWindowDefault(list, "broken")).toBeUndefined();
    expect(agentWindowDefault(list, "missing")).toBeUndefined();
  });
});
