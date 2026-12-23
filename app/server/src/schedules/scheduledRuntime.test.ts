/**
 * A new-session Schedule's runtime (`docs/schedules.md` "A new session", plan
 * §2c): the persona checks, the eight definition rows over model (M), effort
 * (E) and pin (P), the persona triple, and exact hint resolution.
 *
 * One fake account world feeds every seam — the runtime check's connected
 * models, the spawn resolver's router and offers, and this module's own — so
 * the real `resolveAgentSpawn` and `resolveAgentOnRuntime` decide each row.
 *
 * Run with:
 *   pnpm --filter @assistant/server test src/schedules/scheduledRuntime.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AccountModelOption,
  ModelOption,
  ThinkingLevel,
} from "@assistant/shared";
import {
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  type ScheduleNewSessionTarget,
} from "@assistant/shared/schedules";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  AccountPickRequest,
  AccountPickResult,
} from "../accountRouter.ts";
import { agentKind, formatAgentManifest } from "../agents/agentLibrary.ts";
import { setAgentRuntimeSourcesForTests } from "../agents/agentRuntime.ts";
import { setAgentSpawnSourcesForTests } from "../agents/agentSpawn.ts";
import {
  createCredentialProfile,
  credentialProfileById,
  deleteCredentialProfile,
  patchCredentialProfile,
} from "../credentialProfiles.ts";
import { LibraryStore } from "../library/libraryStore.ts";
import {
  resolveScheduleHints,
  resolveScheduledRuntime,
  ScheduledRuntimeRefusedError,
  setScheduledRuntimeSourcesForTests,
} from "./scheduledRuntime.ts";

const flags = vi.hoisted(() => ({ production: false }));
vi.mock("../config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config.ts")>();
  return {
    ...actual,
    get IS_PROD() {
      return flags.production;
    },
  };
});

function model(
  provider: string,
  id: string,
  levels: ThinkingLevel[],
): ModelOption {
  return {
    provider,
    id,
    name: id,
    reasoning: true,
    supportedThinkingLevels: levels,
    contextWindow: 200_000,
  };
}

const OPUS = model("claude-sdk", "opus", [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);
const SONNET = model("claude-sdk", "sonnet", ["low", "medium", "high"]);
const SOL = model("openai-codex", "gpt-6.1-sol", [
  "off",
  "low",
  "medium",
  "high",
]);

/** One account of the fake world: a real profile and the models it offers. */
interface FakeAccount {
  id: string;
  name: string;
  models: ModelOption[];
}

let root: string;
let accounts: FakeAccount[];
/** Models every account in scope is benched for: the router degrades them. */
let benched: Set<string>;
/** Every request the router answered, in order. */
let routed: AccountPickRequest[];
let claudeA: FakeAccount;
let claudeE: FakeAccount;
let codex: FakeAccount;

function account(name: string, provider: "claude" | "openai-codex") {
  const profile = createCredentialProfile({ name, provider });
  return { id: profile.id, name: profile.name, models: [] as ModelOption[] };
}

const enabled = (fake: FakeAccount) =>
  credentialProfileById(fake.id)?.enabled === true;

/** A router with the real one's scope rules and a controllable bench. */
function route(request: AccountPickRequest): AccountPickResult {
  routed.push(request);
  const scope = accounts.filter(
    (fake) =>
      enabled(fake) &&
      fake.models.some(
        (option) =>
          option.provider === request.model.provider &&
          option.id === request.model.modelId,
      ) &&
      (!request.requiresEnterprise ||
        credentialProfileById(fake.id)?.enterprise === true),
  );
  const first = scope[0];
  if (!first)
    return {
      profileId: null,
      degraded: request.requiresEnterprise
        ? "no-enterprise-account"
        : "no-enabled-account",
    };
  return benched.has(request.model.modelId)
    ? { profileId: first.id, degraded: "no-eligible-account" }
    : { profileId: first.id };
}

function options(): AccountModelOption[] {
  return accounts.flatMap((fake) =>
    fake.models.map((option) => ({
      ...option,
      credentialProfileId: fake.id,
      accountName: fake.name,
      ...(enabled(fake) ? {} : { accountDisabled: true }),
    })),
  );
}

/** The enabled accounts' models, once each, as a definition resolves them. */
function connected(): ModelOption[] {
  const byKey = new Map<string, ModelOption>();
  for (const fake of accounts)
    if (enabled(fake))
      for (const option of fake.models)
        byKey.set(`${option.provider}:${option.id}`, option);
  return [...byKey.values()];
}

function define(
  name: string,
  patch: {
    persona?: "assistant" | "developer";
    models?: string[];
    effort?: ThinkingLevel;
    compactionWindow?: number;
  } = {},
): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, name, "AGENT.md"),
    formatAgentManifest({
      name,
      description: "Writes the roadmap update.",
      persona: patch.persona ?? "assistant",
      models: patch.models ?? ["sonnet", "opus"],
      ...(patch.effort ? { effort: patch.effort } : {}),
      ...(patch.compactionWindow
        ? { compactionWindow: patch.compactionWindow }
        : {}),
      body: "You update the roadmap.",
    }),
  );
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "scheduled-runtime-"));
  const store = new LibraryStore(agentKind, root);
  await store.ensureInitialized();
  flags.production = false;
  benched = new Set();
  routed = [];
  claudeA = { ...account("Claude A", "claude"), models: [OPUS, SONNET] };
  claudeE = { ...account("Claude E", "claude"), models: [OPUS, SONNET] };
  patchCredentialProfile(claudeE.id, { enterprise: true });
  codex = { ...account("Codex", "openai-codex"), models: [SOL] };
  accounts = [claudeA, claudeE, codex];
  // The definition's own effort is xhigh: sonnet fits it to high, opus runs it.
  define("roadmap", { effort: "xhigh" });
  setAgentRuntimeSourcesForTests({
    models: async () => connected(),
    skillNames: async () => [],
    toolNames: async () => [],
  });
  setAgentSpawnSourcesForTests({
    library: () => store,
    accountFor: route,
    offers: async (profileId, provider, modelId) =>
      accounts.some(
        (fake) =>
          fake.id === profileId &&
          fake.models.some(
            (option) => option.provider === provider && option.id === modelId,
          ),
      ),
    accountName: (id) => accounts.find((fake) => fake.id === id)?.name,
  });
  setScheduledRuntimeSourcesForTests({
    accountOptions: async () => options(),
    pickAccount: route,
  });
});

afterEach(() => {
  setAgentRuntimeSourcesForTests(null);
  setAgentSpawnSourcesForTests(null);
  setScheduledRuntimeSourcesForTests(null);
  for (const fake of accounts) deleteCredentialProfile(fake.id);
  rmSync(root, { recursive: true, force: true });
});

type Target = ScheduleNewSessionTarget;

const definition = (runtime: Target["runtime"] = {}): Target => ({
  kind: "newSession",
  projectId: "project-1",
  agentType: "assistant",
  agent: "roadmap",
  runtime,
});

const persona = (
  provider: string,
  modelId: string,
  thinkingLevel: ThinkingLevel,
  extra: { credentialProfileId?: string; agentType?: Target["agentType"] } = {},
): Target => ({
  kind: "newSession",
  projectId: "project-1",
  agentType: extra.agentType ?? "assistant",
  runtime: {
    provider,
    modelId,
    thinkingLevel,
    ...(extra.credentialProfileId
      ? { credentialProfileId: extra.credentialProfileId }
      : {}),
  },
});

async function refusal(
  promise: Promise<unknown>,
): Promise<ScheduledRuntimeRefusedError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ScheduledRuntimeRefusedError);
  return error as ScheduledRuntimeRefusedError;
}

const automatic = { requiresEnterprise: false };
const enterprise = { requiresEnterprise: true };

describe("definition target: the eight rows", () => {
  test("none: the definition's first model at its effort, Automatic", async () => {
    const runtime = await resolveScheduledRuntime(definition(), automatic);
    expect(runtime).toMatchObject({
      agentType: "assistant",
      harness: "claude-sdk",
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
      credentialProfileId: claudeA.id,
      accountName: "Claude A",
      source: {
        model: "definition",
        thinkingLevel: "definition",
        account: "automatic",
      },
    });
    expect(runtime.agent).toMatchObject({
      name: "roadmap",
      persona: "assistant",
      provider: "claude-sdk",
      model: "sonnet",
      effort: "high",
      runtimeSource: "definition",
    });
    expect(runtime.outsideDefinition).toBeUndefined();
  });

  test("none: a benched default falls back to the next listed model", async () => {
    benched.add("sonnet");
    const runtime = await resolveScheduledRuntime(definition(), automatic);
    expect(runtime).toMatchObject({ modelId: "opus", thinkingLevel: "xhigh" });
    expect(runtime.agent?.modelFallbackReason).toContain("used opus");
  });

  test("none: a degraded pick on every candidate is refused, never run", async () => {
    benched.add("sonnet");
    benched.add("opus");
    const error = await refusal(
      resolveScheduledRuntime(definition(), automatic),
    );
    expect(error.message).toBe(
      "No enabled account is available for this agent definition.",
    );
  });

  test("none: enterprise routes among enterprise accounts only", async () => {
    const runtime = await resolveScheduledRuntime(definition(), enterprise);
    expect(runtime.credentialProfileId).toBe(claudeE.id);
    expect(routed.every((request) => request.requiresEnterprise)).toBe(true);
  });

  test("E: the effort override is fitted to each candidate, fallback kept", async () => {
    const first = await resolveScheduledRuntime(
      definition({ thinkingLevel: "minimal" }),
      automatic,
    );
    // sonnet has no minimal: it fits up to low.
    expect(first).toMatchObject({ modelId: "sonnet", thinkingLevel: "low" });
    expect(first.source.thinkingLevel).toBe("explicit");
    benched.add("sonnet");
    const fallback = await resolveScheduledRuntime(
      definition({ thinkingLevel: "minimal" }),
      automatic,
    );
    expect(fallback).toMatchObject({
      modelId: "opus",
      thinkingLevel: "minimal",
    });
  });

  test("P: the pinned account runs the default, without routing or fallback", async () => {
    benched.add("sonnet");
    const runtime = await resolveScheduledRuntime(
      definition({ credentialProfileId: claudeE.id }),
      automatic,
    );
    expect(runtime).toMatchObject({
      modelId: "sonnet",
      thinkingLevel: "high",
      credentialProfileId: claudeE.id,
      source: { account: "pinned" },
    });
    expect(runtime.agent?.modelFallbackReason).toBeUndefined();
    expect(routed).toEqual([]);
  });

  test("P: a pin that does not offer the default is refused, never substituted", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ credentialProfileId: codex.id }),
        automatic,
      ),
    );
    expect(error.message).toContain("does not offer claude-sdk/sonnet");
    expect(routed).toEqual([]);
  });

  test("P: a disabled pin is refused", async () => {
    patchCredentialProfile(claudeA.id, { enabled: false });
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ credentialProfileId: claudeA.id }),
        automatic,
      ),
    );
    expect(error.message).toBe("“Claude A” is disabled.");
  });

  test("P: a personal pin under an enterprise requirement is refused before routing", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ credentialProfileId: claudeA.id }),
        enterprise,
      ),
    );
    expect(error.message).toBe(
      "This session requires an enterprise account. Select an account marked as enterprise.",
    );
    expect(routed).toEqual([]);
  });

  test("E+P: the effort override on the pin, no fallback", async () => {
    benched.add("sonnet");
    const runtime = await resolveScheduledRuntime(
      definition({ thinkingLevel: "minimal", credentialProfileId: claudeA.id }),
      automatic,
    );
    expect(runtime).toMatchObject({
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: claudeA.id,
      source: { model: "definition", thinkingLevel: "explicit" },
    });
    expect(routed).toEqual([]);
  });

  test("M: the definition's effort fitted to M, a strict Automatic pick", async () => {
    const runtime = await resolveScheduledRuntime(
      definition({ provider: "openai-codex", modelId: "gpt-6.1-sol" }),
      automatic,
    );
    expect(runtime).toMatchObject({
      harness: "pi",
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
      thinkingLevel: "high",
      credentialProfileId: codex.id,
      outsideDefinition: true,
      source: {
        model: "explicit",
        thinkingLevel: "definition",
        account: "automatic",
      },
    });
    expect(runtime.agent).toMatchObject({
      name: "roadmap",
      model: "gpt-6.1-sol",
      effort: "high",
      runtimeSource: "user",
    });
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({
      model: { provider: "openai-codex", modelId: "gpt-6.1-sol" },
      thinkingLevel: "high",
      requiresEnterprise: false,
    });
  });

  test("M: a listed model at the definition's effort runs as listed", async () => {
    const runtime = await resolveScheduledRuntime(
      definition({ provider: "claude-sdk", modelId: "opus" }),
      automatic,
    );
    expect(runtime).toMatchObject({ modelId: "opus", thinkingLevel: "xhigh" });
    expect(runtime.outsideDefinition).toBeUndefined();
    expect(runtime.agent?.runtimeSource).toBe("definition");
  });

  test("M: a degraded pick is refused, with no fallback to a listed model", async () => {
    benched.add("gpt-6.1-sol");
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ provider: "openai-codex", modelId: "gpt-6.1-sol" }),
        automatic,
      ),
    );
    expect(error.message).toBe(
      "No enabled account is available for this agent definition.",
    );
    expect(routed).toHaveLength(1);
  });

  test("M: enterprise without an enterprise account offering M is refused", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ provider: "openai-codex", modelId: "gpt-6.1-sol" }),
        enterprise,
      ),
    );
    expect(error.message).toBe(
      "No enabled enterprise account is available for this agent definition.",
    );
  });

  test("M: a model no account offers any more fails exactly", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        definition({ provider: "claude-sdk", modelId: "haiku" }),
        automatic,
      ),
    );
    expect(error.message).toBe("Model claude-sdk/haiku isn't available.");
    expect(routed).toEqual([]);
  });

  test("M+E: E fitted to M", async () => {
    const runtime = await resolveScheduledRuntime(
      definition({
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "minimal",
      }),
      automatic,
    );
    expect(runtime).toMatchObject({
      modelId: "sonnet",
      thinkingLevel: "low",
      credentialProfileId: claudeA.id,
      source: {
        model: "explicit",
        thinkingLevel: "explicit",
        account: "automatic",
      },
    });
  });

  test("M+P: the definition's effort fitted to M, on the pin", async () => {
    const runtime = await resolveScheduledRuntime(
      definition({
        provider: "claude-sdk",
        modelId: "sonnet",
        credentialProfileId: claudeE.id,
      }),
      enterprise,
    );
    expect(runtime).toMatchObject({
      modelId: "sonnet",
      thinkingLevel: "high",
      credentialProfileId: claudeE.id,
      source: { account: "pinned" },
    });
    expect(routed).toEqual([]);
  });

  test("M+P: a pin that does not offer M is refused, never routed", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        definition({
          provider: "claude-sdk",
          modelId: "sonnet",
          credentialProfileId: codex.id,
        }),
        automatic,
      ),
    );
    expect(error.message).toBe(
      "That account no longer offers claude-sdk/sonnet.",
    );
    expect(routed).toEqual([]);
  });

  test("M+E+P: E fitted to M on the pin; enterprise refuses a personal pin", async () => {
    const runtime = await resolveScheduledRuntime(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "minimal",
        credentialProfileId: claudeA.id,
      }),
      automatic,
    );
    expect(runtime).toMatchObject({
      modelId: "opus",
      thinkingLevel: "minimal",
      credentialProfileId: claudeA.id,
      source: {
        model: "explicit",
        thinkingLevel: "explicit",
        account: "pinned",
      },
    });
    const error = await refusal(
      resolveScheduledRuntime(
        definition({
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "minimal",
          credentialProfileId: claudeA.id,
        }),
        enterprise,
      ),
    );
    expect(error.message).toBe(
      "This session requires an enterprise account. Select an account marked as enterprise.",
    );
    expect(routed).toEqual([]);
  });

  test("the definition is read again on every call", async () => {
    expect(
      (await resolveScheduledRuntime(definition(), automatic)).modelId,
    ).toBe("sonnet");
    define("roadmap", { models: ["opus"], effort: "low" });
    expect(
      await resolveScheduledRuntime(definition(), automatic),
    ).toMatchObject({ modelId: "opus", thinkingLevel: "low" });
  });

  test("the definition's compaction window and peer defaults come along", async () => {
    define("roadmap", { compactionWindow: 150_000 });
    const runtime = await resolveScheduledRuntime(definition(), automatic);
    expect(runtime.compactionWindow).toBe(150_000);
    const explicit = await resolveScheduledRuntime(
      definition({ provider: "claude-sdk", modelId: "opus" }),
      automatic,
    );
    expect(explicit.compactionWindow).toBe(150_000);
  });
});

describe("persona checks", () => {
  test("a developer definition gets S4", async () => {
    define("roadmap", { persona: "developer" });
    const error = await refusal(
      resolveScheduledRuntime(definition(), automatic),
    );
    expect(error.message).toBe(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
  });

  test("a developer persona target gets S4", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        {
          ...persona("claude-sdk", "opus", "high"),
          agentType: "developer" as never,
        },
        automatic,
      ),
    );
    expect(error.message).toBe(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
  });

  test.each(["personal-assistant", "workflow-coordinator"] as const)(
    "%s is refused through the creation guard, with its text",
    async (agentType) => {
      const error = await refusal(
        resolveScheduledRuntime(
          persona("claude-sdk", "opus", "high", { agentType }),
          automatic,
        ),
      );
      expect(error.message).toBe(`The "${agentType}" agent is not available.`);
      expect(routed).toEqual([]);
    },
  );

  test("Workshop runs where it is available and is refused in production", async () => {
    const target = persona("claude-sdk", "opus", "high", {
      agentType: "workshop",
    });
    expect((await resolveScheduledRuntime(target, automatic)).agentType).toBe(
      "workshop",
    );
    flags.production = true;
    const error = await refusal(resolveScheduledRuntime(target, automatic));
    expect(error.message).toBe('The "workshop" agent is not available.');
  });

  test("a definition whose persona is not the frozen one is refused", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        { ...definition(), agentType: "workshop" },
        automatic,
      ),
    );
    expect(error.message).toBe(
      'Agent "roadmap" now runs as the assistant persona instead of workshop. Pick the agent again on the Schedule to start it.',
    );
  });

  test("a deleted definition fails with the resolver's own reason", async () => {
    const error = await refusal(
      resolveScheduledRuntime({ ...definition(), agent: "gone" }, automatic),
    );
    expect(error.message).toContain('no agent definition named "gone"');
  });
});

test("an unavailable schedule model refuses even if a catalog claims to offer it", async () => {
  const unavailable = model("antigravity", "gemini-fixture", ["low"]);
  codex.models.push(unavailable);
  for (const target of [
    persona(unavailable.provider, unavailable.id, "low", {
      credentialProfileId: codex.id,
    }),
    definition({ provider: unavailable.provider, modelId: unavailable.id }),
  ])
    await expect(resolveScheduledRuntime(target, automatic)).rejects.toThrow(
      "Antigravity is not available in Pandeck yet.",
    );
  await expect(
    resolveScheduleHints(
      { model: { provider: unavailable.provider, modelId: unavailable.id } },
      { kind: "definition" },
    ),
  ).rejects.toThrow("Antigravity is not available in Pandeck yet.");
  expect(routed).toEqual([]);
});

describe("persona target: the frozen triple", () => {
  test("Automatic runs exactly the triple on a non-degraded account", async () => {
    const runtime = await resolveScheduledRuntime(
      persona("openai-codex", "gpt-6.1-sol", "low"),
      automatic,
    );
    expect(runtime).toMatchObject({
      agentType: "assistant",
      harness: "pi",
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
      thinkingLevel: "low",
      credentialProfileId: codex.id,
      accountName: "Codex",
      source: {
        model: "explicit",
        thinkingLevel: "explicit",
        account: "automatic",
      },
    });
    expect(runtime.agent).toBeUndefined();
    expect(routed[0]).toMatchObject({
      model: { provider: "openai-codex", modelId: "gpt-6.1-sol" },
      thinkingLevel: "low",
    });
  });

  test("Automatic refuses a degraded pick", async () => {
    benched.add("opus");
    const error = await refusal(
      resolveScheduledRuntime(persona("claude-sdk", "opus", "high"), automatic),
    );
    expect(error.message).toBe(
      "No enabled account is available for this Schedule's runtime.",
    );
  });

  test("Automatic under enterprise routes among enterprise accounts", async () => {
    const runtime = await resolveScheduledRuntime(
      persona("claude-sdk", "opus", "high"),
      enterprise,
    );
    expect(runtime.credentialProfileId).toBe(claudeE.id);
    const error = await refusal(
      resolveScheduledRuntime(
        persona("openai-codex", "gpt-6.1-sol", "low"),
        enterprise,
      ),
    );
    expect(error.message).toBe(
      "This Schedule requires an enterprise account, but no enabled enterprise account is available for its runtime.",
    );
  });

  test("an effort the model does not support is refused, never fitted", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        persona("claude-sdk", "sonnet", "xhigh"),
        automatic,
      ),
    );
    expect(error.message).toBe("sonnet does not support xhigh thinking.");
    expect(routed).toEqual([]);
  });

  test("a model no account offers fails exactly", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        persona("claude-sdk", "haiku", "high"),
        automatic,
      ),
    );
    expect(error.message).toBe("Model claude-sdk/haiku isn't available.");
  });

  test("a pin runs the triple there; a pin without the model is refused", async () => {
    const runtime = await resolveScheduledRuntime(
      persona("claude-sdk", "opus", "xhigh", {
        credentialProfileId: claudeE.id,
      }),
      automatic,
    );
    expect(runtime).toMatchObject({
      credentialProfileId: claudeE.id,
      source: { account: "pinned" },
    });
    expect(routed).toEqual([]);
    const error = await refusal(
      resolveScheduledRuntime(
        persona("claude-sdk", "opus", "xhigh", {
          credentialProfileId: codex.id,
        }),
        automatic,
      ),
    );
    expect(error.message).toBe(
      "That account no longer offers claude-sdk/opus.",
    );
  });

  test("an enterprise requirement refuses a personal pin", async () => {
    const error = await refusal(
      resolveScheduledRuntime(
        persona("claude-sdk", "opus", "high", {
          credentialProfileId: claudeA.id,
        }),
        enterprise,
      ),
    );
    expect(error.message).toBe(
      "This session requires an enterprise account. Select an account marked as enterprise.",
    );
  });

  test("a removed pin is refused", async () => {
    const gone = account("Gone", "claude");
    deleteCredentialProfile(gone.id);
    const error = await refusal(
      resolveScheduledRuntime(
        persona("claude-sdk", "opus", "high", { credentialProfileId: gone.id }),
        automatic,
      ),
    );
    expect(error.message).toBe(
      "Its account is disabled, removed, or currently offers no models.",
    );
  });
});

describe("exact hints", () => {
  const proposer = {
    kind: "runtime" as const,
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "high" as const,
  };

  test("a persona target takes unnamed fields from the proposer", async () => {
    expect(await resolveScheduleHints({}, proposer)).toEqual({
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "high",
    });
    expect(
      await resolveScheduleHints(
        { model: { provider: "openai-codex", modelId: "gpt-6.1-sol" } },
        proposer,
      ),
    ).toEqual({
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
      thinkingLevel: "high",
    });
  });

  test("a derived effort is fitted to a named model", async () => {
    expect(
      await resolveScheduleHints(
        { model: { provider: "claude-sdk", modelId: "sonnet" } },
        { ...proposer, thinkingLevel: "xhigh" },
      ),
    ).toEqual({
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
    });
  });

  test("an unavailable model with a runnable proposer fails, never substitutes (persona)", async () => {
    const error = await refusal(
      resolveScheduleHints(
        { model: { provider: "claude-sdk", modelId: "haiku" } },
        proposer,
      ),
    );
    expect(error.message).toBe("Model claude-sdk/haiku isn't available.");
  });

  test("an unavailable model fails, never substitutes (definition)", async () => {
    const error = await refusal(
      resolveScheduleHints(
        { model: { provider: "claude-sdk", modelId: "haiku" } },
        { kind: "definition" },
      ),
    );
    expect(error.message).toBe("Model claude-sdk/haiku isn't available.");
  });

  test("a model only an alias token matches is not the named model", async () => {
    const error = await refusal(
      resolveScheduleHints(
        { model: { provider: "openai-codex", modelId: "sol" } },
        proposer,
      ),
    );
    expect(error.message).toBe("Model openai-codex/sol isn't available.");
  });

  test("a disabled account's model is not available", async () => {
    patchCredentialProfile(codex.id, { enabled: false });
    const error = await refusal(
      resolveScheduleHints(
        { model: { provider: "openai-codex", modelId: "gpt-6.1-sol" } },
        proposer,
      ),
    );
    expect(error.message).toBe(
      "Model openai-codex/gpt-6.1-sol isn't available.",
    );
  });

  test("a named effort the model does not support is refused", async () => {
    const error = await refusal(
      resolveScheduleHints(
        {
          model: { provider: "claude-sdk", modelId: "sonnet" },
          thinkingLevel: "xhigh",
        },
        proposer,
      ),
    );
    expect(error.message).toBe("sonnet does not support xhigh thinking.");
    const onBase = await refusal(
      resolveScheduleHints({ thinkingLevel: "off" }, proposer),
    );
    expect(onBase.message).toBe("opus does not support off thinking.");
  });

  test("a proposer runtime that cannot run asks for an explicit model", async () => {
    const error = await refusal(
      resolveScheduleHints(
        { thinkingLevel: "high" },
        { ...proposer, modelId: "haiku" },
      ),
    );
    expect(error.message).toBe("Model claude-sdk/haiku isn't available.");
  });

  test("a definition target keeps unnamed fields derived", async () => {
    expect(await resolveScheduleHints({}, { kind: "definition" })).toEqual({});
    expect(
      await resolveScheduleHints(
        { thinkingLevel: "minimal" },
        { kind: "definition" },
      ),
    ).toEqual({ thinkingLevel: "minimal" });
    expect(
      await resolveScheduleHints(
        { model: { provider: "openai-codex", modelId: "gpt-6.1-sol" } },
        { kind: "definition" },
      ),
    ).toEqual({ provider: "openai-codex", modelId: "gpt-6.1-sol" });
  });

  test("a definition target refuses an effort its named model does not support", async () => {
    const error = await refusal(
      resolveScheduleHints(
        {
          model: { provider: "openai-codex", modelId: "gpt-6.1-sol" },
          thinkingLevel: "xhigh",
        },
        { kind: "definition" },
      ),
    );
    expect(error.message).toBe("gpt-6.1-sol does not support xhigh thinking.");
  });

  test("D11: definition → persona takes the definition's defaults, not the proposer's", async () => {
    const base = {
      kind: "definitionDefaults" as const,
      agent: "roadmap",
      requiresEnterprise: false,
    };
    // The proposer runs opus at high; the definition defaults to sonnet.
    expect(await resolveScheduleHints({}, base)).toEqual({
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
    });
    benched.add("sonnet");
    expect(await resolveScheduleHints({}, base)).toEqual({
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "xhigh",
    });
    // A named model still resolves exactly; the effort stays the definition's.
    expect(
      await resolveScheduleHints(
        { model: { provider: "openai-codex", modelId: "gpt-6.1-sol" } },
        base,
      ),
    ).toEqual({
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
      thinkingLevel: "high",
    });
  });

  test("D11: a definition that cannot run fails with its own reason", async () => {
    benched.add("sonnet");
    benched.add("opus");
    const error = await refusal(
      resolveScheduleHints(
        {},
        {
          kind: "definitionDefaults",
          agent: "roadmap",
          requiresEnterprise: false,
        },
      ),
    );
    expect(error.message).toBe(
      "No enabled account is available for this agent definition.",
    );
  });

  test("D11: fully named hints do not need the definition to run", async () => {
    benched.add("sonnet");
    benched.add("opus");
    expect(
      await resolveScheduleHints(
        {
          model: { provider: "openai-codex", modelId: "gpt-6.1-sol" },
          thinkingLevel: "low",
        },
        {
          kind: "definitionDefaults",
          agent: "roadmap",
          requiresEnterprise: false,
        },
      ),
    ).toEqual({
      provider: "openai-codex",
      modelId: "gpt-6.1-sol",
      thinkingLevel: "low",
    });
  });
});
