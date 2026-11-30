/**
 * The user's edit of a new-session Schedule's target and runtime
 * (`updateScheduleAsUser`; plan v10 §3 "User command", D11, D13).
 *
 * Real stores, user command, spawn resolver and approved-runtime check.
 * Faked, and labelled as such: each account's model list and the account
 * router (one fake world feeds them all), and the definition library's
 * directory.
 *
 * Run with:
 *   pnpm --filter @assistant/server exec vitest run src/schedules/scheduleUserNewSession.test.ts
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
  SCHEDULE_NO_FUTURE_OCCURRENCE,
  type ScheduleActor,
  type ScheduleNewSessionTarget,
  type ScheduleSummary,
  type ScheduleTarget,
  type ScheduleTiming,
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
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { LibraryStore } from "../library/libraryStore.ts";
import { deleteProject, upsertProject } from "../projectRegistry.ts";
import {
  BERLIN,
  NOV25_0800,
  resetScheduleTools,
  seedSession,
  useSettings,
} from "../test/scheduleToolsFixture.ts";
import { archiveTask, createTask, deleteTask, updateTask } from "../tasks.ts";
import { setScheduledRuntimeSourcesForTests } from "./scheduledRuntime.ts";

/** FAKE: each account's model list, as `settleApprovedRuntime` reads it. */
const listed = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("../harnesses/models.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harnesses/models.ts")>()),
  modelsForAccount: vi.fn(async (profile: { id: string }) => {
    const models = listed.get(profile.id);
    if (!models) throw new Error("listing failed");
    return models;
  }),
}));

/**
 * SEAM (real settlement, observed): every `settleApprovedRuntime` call runs
 * the real one, is recorded with its requirement, and `afterSettle` runs once
 * it has SUCCEEDED, i.e. after the pin was accepted and before the command's
 * final synchronous check.
 */
const settle = vi.hoisted(() => ({
  calls: [] as boolean[],
  afterSettle: undefined as (() => void) | undefined,
}));
vi.mock("../approvedRuntime.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../approvedRuntime.ts")>();
  return {
    ...real,
    settleApprovedRuntime: vi.fn(
      async (...args: Parameters<typeof real.settleApprovedRuntime>) => {
        settle.calls.push(args[1].requiresEnterprise === true);
        const settled = await real.settleApprovedRuntime(...args);
        settle.afterSettle?.();
        return settled;
      },
    ),
  };
});

const {
  answerScheduleRetargetRuntime,
  previewScheduleRetargetRuntime,
  updateScheduleAsUser,
  SCHEDULE_TARGET_KIND_CHANGED_PENDING_COPY: KIND_CHANGED,
} = await import("./scheduleUserCommands.ts");

const USER: ScheduleActor = { kind: "user" };
// `SCHEDULED_ENTERPRISE_ACCOUNT_REFUSAL`, the runtime's existing text.
// `peerRuntimeUnavailableReason` (shared/peerRuntimes.ts), via settlement.
const PIN_DISABLED = "“Claude Personal” is disabled.";
// `personaRuntime`'s existing text (scheduledRuntime.ts).
const NO_ENTERPRISE_ACCOUNT =
  "This Schedule requires an enterprise account, but no enabled enterprise account is available for its runtime.";
const ENTERPRISE_REFUSAL =
  "This session requires an enterprise account. Select an account marked as enterprise.";
// The existing unavailable-model refusal, as for any explicit runtime.
const SHOWN_MODEL_GONE = "Model claude-sdk/sonnet isn't available.";

function model(id: string, levels: ThinkingLevel[]): ModelOption {
  return {
    provider: "claude-sdk",
    id,
    name: id,
    reasoning: true,
    supportedThinkingLevels: levels,
    contextWindow: 200_000,
  };
}
const OPUS = model("opus", ["low", "medium", "high", "xhigh"]);
const SONNET = model("sonnet", ["low", "medium", "high"]);

interface FakeAccount {
  id: string;
  name: string;
  models: ModelOption[];
}

let root: string;
let accounts: FakeAccount[];
let personal: FakeAccount;
let enterprise: FakeAccount;
/** FAKE: runs inside every account-list read, i.e. inside the command's awaits. */
let duringResolve: (() => void) | undefined;
let agent: string;
let projectId: string;

const enabled = (fake: FakeAccount) =>
  credentialProfileById(fake.id)?.enabled === true;

function fakeAccount(name: string): FakeAccount {
  const profile = createCredentialProfile({ name, provider: "claude" });
  listed.set(profile.id, [OPUS, SONNET]);
  return { id: profile.id, name: profile.name, models: [OPUS, SONNET] };
}

/** FAKE router: the first enabled account in scope; never degraded. */
function route(request: AccountPickRequest): AccountPickResult {
  const scope = accounts.filter(
    (fake) =>
      enabled(fake) &&
      fake.models.some((option) => option.id === request.model.modelId) &&
      (!request.requiresEnterprise ||
        credentialProfileById(fake.id)?.enterprise === true),
  );
  return scope[0]
    ? { profileId: scope[0].id }
    : { profileId: null, degraded: "no-enabled-account" };
}

function options(): AccountModelOption[] {
  duringResolve?.();
  return accounts.flatMap((fake) =>
    fake.models.map((option) => ({
      ...option,
      credentialProfileId: fake.id,
      accountName: fake.name,
      ...(enabled(fake) ? {} : { accountDisabled: true }),
    })),
  );
}

let projectSeq = 0;

function definitionFile(
  name: string,
  persona: "assistant" | "developer",
  models: string[],
) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(
    join(root, name, "AGENT.md"),
    formatAgentManifest({
      name,
      description: `The ${name} agent.`,
      persona,
      models,
      effort: "high",
      body: `You are ${name}.`,
    }),
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOV25_0800 });
  await useSettings();
  root = mkdtempSync(join(tmpdir(), "schedule-user-new-session-"));
  const library = new LibraryStore(agentKind, root);
  await library.ensureInitialized();
  definitionFile("roadmap", "assistant", ["sonnet", "opus"]);
  definitionFile("reviewer", "assistant", ["opus"]);
  definitionFile("coder", "developer", ["opus"]);
  personal = fakeAccount("Claude Personal");
  enterprise = fakeAccount("Claude Enterprise");
  patchCredentialProfile(enterprise.id, { enterprise: true });
  accounts = [personal, enterprise];
  duringResolve = undefined;
  settle.calls.length = 0;
  settle.afterSettle = undefined;
  const connected = () =>
    [OPUS, SONNET].filter(() => accounts.some((fake) => enabled(fake)));
  setAgentRuntimeSourcesForTests({
    models: async () => connected(),
    skillNames: async () => [],
    toolNames: async () => [],
  });
  setAgentSpawnSourcesForTests({
    library: () => library,
    accountFor: route,
    offers: async (profileId, _provider, modelId) =>
      accounts.some(
        (fake) =>
          fake.id === profileId &&
          fake.models.some((option) => option.id === modelId),
      ),
    accountName: (id) => accounts.find((fake) => fake.id === id)?.name,
  });
  setScheduledRuntimeSourcesForTests({
    accountOptions: async () => options(),
    pickAccount: route,
  });
  projectId = `schedule-user-ns-${projectSeq++}`;
  upsertProject({ id: projectId, name: projectId, key: `SUN${projectSeq}` });
  agent = seedSession();
  sessionStore.upsert({
    id: agent,
    harness: "pi",
    agentType: "developer",
    messageCount: 1,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setAgentRuntimeSourcesForTests(null);
  setAgentSpawnSourcesForTests(null);
  setScheduledRuntimeSourcesForTests(null);
  for (const fake of accounts) deleteCredentialProfile(fake.id);
  listed.clear();
  rmSync(root, { recursive: true, force: true });
  try {
    deleteProject(projectId);
  } catch {
    // A test deleted it already.
  }
  resetScheduleTools();
});

function persona(
  runtime: ScheduleNewSessionTarget["runtime"] = {
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "low",
  },
): ScheduleNewSessionTarget {
  return { kind: "newSession", agentType: "assistant", projectId, runtime };
}

function definition(
  runtime: ScheduleNewSessionTarget["runtime"] = {},
  name = "roadmap",
): ScheduleNewSessionTarget {
  return {
    kind: "newSession",
    agentType: "assistant",
    agent: name,
    projectId,
    runtime,
  };
}

/** An agent-created, agent-controlled cardless Schedule. */
function stored(
  target: ScheduleTarget,
  requiresEnterprise = false,
  timing: ScheduleTiming = { kind: "daily", time: "09:00", timeZone: BERLIN },
): ScheduleSummary {
  return scheduleStore.create({
    name: "Weekly roadmap",
    prompt: "Update the roadmap",
    timing,
    target,
    createdBy: { kind: "session", sessionId: agent },
    cardless: true,
    ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
  });
}

function row(id: string) {
  const { revision: _r, ...rest } = { ...scheduleStore.get(id)!, revision: 0 };
  return rest;
}

const scope = (target: ScheduleNewSessionTarget) => ({
  agentType: target.agentType,
  ...(target.agent !== undefined ? { agent: target.agent } : {}),
  projectId: target.projectId,
  ...(target.taskId !== undefined ? { taskId: target.taskId } : {}),
});

describe("D11 transitions", () => {
  test("persona → definition resets every override, the pin included", async () => {
    const s = stored(
      persona({ ...persona().runtime, credentialProfileId: personal.id }),
    );
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition()),
    });
    expect(saved.item.target).toEqual(definition({}));
    expect(saved.item.controlledBy).toEqual(USER);
    expect(saved.item.createdBy).toEqual(s.createdBy);
    expect(saved.item.cardless).toBe(true);
  });

  test("persona → definition keeps exactly the fields the same save names", async () => {
    const s = stored(persona());
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition()),
      runtime: { thinkingLevel: "low" },
    });
    expect(saved.item.target).toEqual(definition({ thinkingLevel: "low" }));
  });

  test("definition → persona takes the definition's current defaults, not the old overrides", async () => {
    const s = stored(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "xhigh",
        credentialProfileId: personal.id,
      }),
    );
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    // roadmap: first listed model sonnet, effort high; no pin survives.
    expect(saved.item.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "high",
      }),
    );
  });

  test("definition → persona fills unnamed fields from the definition's defaults", async () => {
    const s = stored(definition());
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
      runtime: { provider: "claude-sdk", modelId: "opus" },
    });
    expect(saved.item.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "high",
      }),
    );
  });

  test("the same definition keeps every override, the pin included", async () => {
    const overrides = {
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "low" as const,
      credentialProfileId: personal.id,
    };
    const s = stored(definition(overrides));
    const kept = await updateScheduleAsUser(s.id, { prompt: "New" });
    expect(kept.item.target).toEqual(definition(overrides));
    const same = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition()),
    });
    expect(same.item.target).toEqual(definition(overrides));
  });

  test("definition → another definition keeps every override, the pin included", async () => {
    const overrides = {
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "low" as const,
      credentialProfileId: personal.id,
    };
    const s = stored(definition(overrides));
    const moved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition({}, "reviewer")),
    });
    expect(moved.item.target).toEqual(definition(overrides, "reviewer"));
    expect(row(s.id).target).toEqual(definition(overrides, "reviewer"));
  });

  test("definition → another definition with a runtime in the same save is exactly that runtime", async () => {
    const s = stored(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "low",
        credentialProfileId: personal.id,
      }),
    );
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition({}, "reviewer")),
      runtime: { thinkingLevel: "medium" },
    });
    expect(saved.item.target).toEqual(
      definition({ thinkingLevel: "medium" }, "reviewer"),
    );
  });
});

describe("the retarget-runtime read (F010)", () => {
  /** Sonnet only on the personal account, Opus only on the enterprise one. */
  function splitOfferings() {
    personal.models = [SONNET];
    listed.set(personal.id, [SONNET]);
    enterprise.models = [OPUS];
    listed.set(enterprise.id, [OPUS]);
  }

  test("enterprise: shows the runtime a target-only save stores, the requirement kept", async () => {
    splitOfferings();
    const s = stored(definition({ thinkingLevel: "low" }), true);
    const before = row(s.id);
    const preview = await previewScheduleRetargetRuntime(
      s.id,
      scope(persona()),
    );
    // roadmap lists sonnet then opus; only opus runs on an enterprise account.
    expect(preview).toEqual({
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "high",
    });
    expect(row(s.id)).toEqual(before);
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    expect(saved.item.requiresEnterprise).toBe(true);
    expect(saved.item.target).toEqual(persona(preview));
  });

  test("no requirement: the ordinary default, equal to the save", async () => {
    splitOfferings();
    const s = stored(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        credentialProfileId: personal.id,
      }),
    );
    const preview = await previewScheduleRetargetRuntime(
      s.id,
      scope(persona()),
    );
    expect(preview).toEqual({
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
    });
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    expect(saved.item.target).toEqual(persona(preview));
  });

  test("a listed default no account runs falls back exactly as the save does", async () => {
    personal.models = [OPUS];
    listed.set(personal.id, [OPUS]);
    enterprise.models = [OPUS];
    listed.set(enterprise.id, [OPUS]);
    const s = stored(definition());
    const preview = await previewScheduleRetargetRuntime(
      s.id,
      scope(persona()),
    );
    expect(preview.modelId).toBe("opus");
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    expect(saved.item.target).toEqual(persona(preview));
  });

  test("a library change between the read and the save: the save stores the new derivation", async () => {
    const s = stored(definition());
    const preview = await previewScheduleRetargetRuntime(
      s.id,
      scope(persona()),
    );
    expect(preview.modelId).toBe("sonnet");
    definitionFile("roadmap", "assistant", ["opus", "sonnet"]);
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    expect(
      (saved.item.target as ScheduleNewSessionTarget).runtime.modelId,
    ).toBe("opus");
    expect(
      await previewScheduleRetargetRuntime(s.id, scope(persona())),
    ).toEqual((saved.item.target as ScheduleNewSessionTarget).runtime);
  });

  test("refuses as the save does, verbatim, with nothing written", async () => {
    enterprise.models = [];
    listed.set(enterprise.id, []);
    const s = stored(definition(), true);
    const before = row(s.id);
    const answer = await answerScheduleRetargetRuntime(
      s.id,
      new URLSearchParams(scope(persona())),
    );
    const refusal = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    }).then(
      () => "saved",
      (error: Error) => error.message,
    );
    expect(refusal).toMatch(/enterprise account/);
    expect(answer).toEqual({ status: 422, body: { error: refusal } });
    expect(row(s.id)).toEqual(before);
  });

  test("a gone Schedule and a session target refuse with the save's texts", async () => {
    const query = new URLSearchParams(scope(persona()));
    expect(await answerScheduleRetargetRuntime("sch_missing", query)).toEqual({
      status: 422,
      body: { error: "Schedule not found: sch_missing" },
    });
    const session = stored({ kind: "session", sessionId: agent });
    expect(await answerScheduleRetargetRuntime(session.id, query)).toEqual({
      status: 422,
      body: { error: KIND_CHANGED },
    });
  });

  test("answers 200 with the runtime, and 400 for a malformed scope", async () => {
    const s = stored(definition());
    expect(
      await answerScheduleRetargetRuntime(
        s.id,
        new URLSearchParams(scope(persona())),
      ),
    ).toEqual({
      status: 200,
      body: {
        runtime: {
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "high",
        },
      },
    });
    const foreign = await answerScheduleRetargetRuntime(
      s.id,
      new URLSearchParams({ ...scope(persona()), kind: "session" }),
    );
    expect(foreign).toEqual({
      status: 400,
      body: { error: "patch.newSessionTarget.kind is not editable" },
    });
    const missing = await answerScheduleRetargetRuntime(
      s.id,
      new URLSearchParams({ agentType: "assistant" }),
    );
    expect(missing.status).toBe(400);
  });
});

// User decision 2026-11-29 (Task 1501, F010): the page's definition → persona
// Save sends the ready read's runtime as shown, even untouched. The save stores
// exactly that or refuses it, writing nothing; it never derives another.
describe("definition → persona saves the runtime shown (F010)", () => {
  async function shown(s: ScheduleSummary) {
    return {
      newSessionTarget: scope(persona()),
      runtime: await previewScheduleRetargetRuntime(s.id, scope(persona())),
    };
  }

  test("a definition changed after the read: the save stores the model and effort shown", async () => {
    const s = stored(definition());
    const patch = await shown(s);
    expect(patch.runtime).toEqual({
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
    });
    mkdirSync(join(root, "roadmap"), { recursive: true });
    writeFileSync(
      join(root, "roadmap", "AGENT.md"),
      formatAgentManifest({
        name: "roadmap",
        description: "The roadmap agent.",
        persona: "assistant",
        models: ["opus", "sonnet"],
        effort: "low",
        body: "You are roadmap.",
      }),
    );
    const saved = await updateScheduleAsUser(s.id, patch);
    expect(saved.item.target).toEqual(persona(patch.runtime));
  });

  test("the model shown gone from every account: refused, never the other model", async () => {
    const s = stored(definition());
    const patch = await shown(s);
    for (const fake of accounts) {
      fake.models = [OPUS];
      listed.set(fake.id, [OPUS]);
    }
    const before = row(s.id);
    await expect(updateScheduleAsUser(s.id, patch)).rejects.toThrow(
      SHOWN_MODEL_GONE,
    );
    expect(row(s.id)).toEqual(before);
  });

  test("a requirement risen after the read: the personal-only model shown is refused, not swapped", async () => {
    personal.models = [SONNET];
    listed.set(personal.id, [SONNET]);
    enterprise.models = [OPUS];
    listed.set(enterprise.id, [OPUS]);
    const s = stored(definition());
    const patch = await shown(s);
    expect(patch.runtime.modelId).toBe("sonnet");
    scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    const before = row(s.id);
    await expect(updateScheduleAsUser(s.id, patch)).rejects.toThrow(
      NO_ENTERPRISE_ACCOUNT,
    );
    expect(row(s.id)).toEqual(before);
  });

  test("an authored pin is kept exactly, and refused once its account is disabled", async () => {
    const s = stored(definition());
    const patch = await shown(s);
    const pinned = { ...patch.runtime, credentialProfileId: personal.id };
    const other = stored(definition());
    const saved = await updateScheduleAsUser(other.id, {
      ...patch,
      runtime: pinned,
    });
    expect(saved.item.target).toEqual(persona(pinned));
    patchCredentialProfile(personal.id, { enabled: false });
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, { ...patch, runtime: pinned }),
    ).rejects.toThrow(PIN_DISABLED);
    expect(row(s.id)).toEqual(before);
  });
});

describe("runtime edits", () => {
  test("a runtime replaces the overrides; an absent field is the definition's default", async () => {
    const s = stored(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "low",
      }),
    );
    const saved = await updateScheduleAsUser(s.id, { runtime: {} });
    expect(saved.item.target).toEqual(definition({}));
  });

  test("a persona's partial runtime is completed from its stored runtime", async () => {
    const s = stored(persona());
    const saved = await updateScheduleAsUser(s.id, {
      runtime: { thinkingLevel: "xhigh" },
    });
    expect(saved.item.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "xhigh",
      }),
    );
  });

  test("the user pins an account; Automatic is a runtime without one", async () => {
    const s = stored(persona());
    const pinned = await updateScheduleAsUser(s.id, {
      runtime: { ...persona().runtime, credentialProfileId: personal.id },
    });
    expect(pinned.item.target).toEqual(
      persona({ ...persona().runtime, credentialProfileId: personal.id }),
    );
    const automatic = await updateScheduleAsUser(s.id, {
      runtime: persona().runtime,
    });
    expect(automatic.item.target).toEqual(persona());
  });

  test("an unavailable model is refused, never substituted", async () => {
    const s = stored(definition());
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: { provider: "claude-sdk", modelId: "haiku" },
      }),
    ).rejects.toThrow("Model claude-sdk/haiku isn't available.");
    expect(row(s.id)).toEqual(before);
  });

  test("an effort the model does not support is refused", async () => {
    const s = stored(persona());
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: {
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "xhigh",
        },
      }),
    ).rejects.toThrow("sonnet does not support xhigh thinking.");
    expect(row(s.id)).toEqual(before);
  });

  test("a disabled pinned account is refused", async () => {
    const s = stored(persona());
    patchCredentialProfile(personal.id, { enabled: false });
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: { ...persona().runtime, credentialProfileId: personal.id },
      }),
    ).rejects.toThrow(PIN_DISABLED);
    expect(row(s.id).target).toEqual(persona());
  });
});

describe("targets", () => {
  test("a developer definition is refused (S4)", async () => {
    const s = stored(persona());
    await expect(
      updateScheduleAsUser(s.id, {
        newSessionTarget: { agentType: "assistant", agent: "coder", projectId },
      }),
    ).rejects.toThrow(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
  });

  test("a definition's own persona governs, not the persona the edit names", async () => {
    const s = stored(persona());
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: { agentType: "workshop", agent: "roadmap", projectId },
    });
    // roadmap is an assistant definition.
    expect(saved.item.target).toEqual(definition({}));
    expect(row(s.id).target).toEqual(definition({}));
  });

  test("a deleted definition is refused, nothing written", async () => {
    const s = stored(persona());
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, {
        newSessionTarget: { agentType: "assistant", agent: "gone", projectId },
      }),
    ).rejects.toThrow(/gone/);
    expect(row(s.id)).toEqual(before);
  });

  test("a deleted Project is refused by the context check, nothing written", async () => {
    const s = stored(persona());
    const before = row(s.id);
    deleteProject(projectId);
    await expect(
      updateScheduleAsUser(s.id, { runtime: persona().runtime }),
    ).rejects.toThrow(`Project not found: ${projectId}`);
    expect(row(s.id)).toEqual(before);
  });

  test("a completed and archived Task stays a valid target; a deleted one is refused", async () => {
    const task = createTask({
      title: "Roadmap Task",
      status: "todo",
      source: { createdBy: "user" },
    });
    updateTask(task.id, { status: "done" });
    archiveTask(task.id);
    const s = stored(persona());
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: { ...scope(persona()), taskId: task.id },
    });
    expect(saved.item.target).toEqual({ ...persona(), taskId: task.id });
    const gone = createTask({
      title: "Vanishing",
      status: "todo",
      source: { createdBy: "user" },
    });
    deleteTask(gone.id);
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, {
        newSessionTarget: { ...scope(persona()), taskId: gone.id },
      }),
    ).rejects.toThrow(`Task not found: ${gone.id}`);
    expect(row(s.id)).toEqual(before);
  });

  test("no kind switch: a session Schedule refuses a new-session edit with the changed-target text", async () => {
    const s = stored({ kind: "session", sessionId: agent });
    const before = row(s.id);
    await expect(
      updateScheduleAsUser(s.id, { runtime: {} }),
    ).rejects.toHaveProperty("message", KIND_CHANGED);
    await expect(
      updateScheduleAsUser(s.id, { newSessionTarget: scope(persona()) }),
    ).rejects.toHaveProperty("message", KIND_CHANGED);
    expect(row(s.id)).toEqual(before);
  });

  test("an existing-session edit is unchanged", async () => {
    const s = stored({ kind: "session", sessionId: agent });
    const saved = await updateScheduleAsUser(s.id, { prompt: "New" });
    expect(saved.item.prompt).toBe("New");
    expect(saved.item.target).toEqual({ kind: "session", sessionId: agent });
  });
});

describe("the enterprise requirement across the await", () => {
  test("rising while validating: a personal pin is refused, the seal kept", async () => {
    const s = stored(persona());
    let once = true;
    duringResolve = () => {
      if (!once) return;
      once = false;
      scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    };
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: { ...persona().runtime, credentialProfileId: personal.id },
      }),
    ).rejects.toThrow(ENTERPRISE_REFUSAL);
    const after = row(s.id);
    expect(after.requiresEnterprise).toBe(true);
    expect(after.target).toEqual(persona());
  });

  test("rising while validating: an enterprise pin passes on re-validation", async () => {
    const s = stored(persona());
    let once = true;
    duringResolve = () => {
      if (!once) return;
      once = false;
      scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    };
    const saved = await updateScheduleAsUser(s.id, {
      runtime: { ...persona().runtime, credentialProfileId: enterprise.id },
    });
    expect(saved.item.requiresEnterprise).toBe(true);
    expect(saved.item.target).toEqual(
      persona({ ...persona().runtime, credentialProfileId: enterprise.id }),
    );
  });

  test("rising while validating: an enterprise pin passes, re-validated under the requirement", async () => {
    const s = stored(persona());
    let once = true;
    duringResolve = () => {
      if (!once) return;
      once = false;
      scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    };
    await updateScheduleAsUser(s.id, {
      runtime: { ...persona().runtime, credentialProfileId: enterprise.id },
    });
    // Settled twice: under the stored requirement, then under the risen one.
    expect(settle.calls).toEqual([false, true]);
  });

  test("rising while validating: an Automatic runtime no enterprise account runs is refused on re-validation", async () => {
    enterprise.models = [SONNET];
    listed.set(enterprise.id, [SONNET]);
    const s = stored(persona());
    const before = row(s.id);
    let once = true;
    duringResolve = () => {
      if (!once) return;
      once = false;
      scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    };
    await expect(
      updateScheduleAsUser(s.id, { runtime: persona().runtime }),
    ).rejects.toThrow(NO_ENTERPRISE_ACCOUNT);
    expect(row(s.id)).toEqual({ ...before, requiresEnterprise: true });
  });

  test("a pin un-marked as enterprise after its settlement is refused by the final check", async () => {
    const s = stored(persona(), true);
    const before = row(s.id);
    settle.afterSettle = () =>
      patchCredentialProfile(enterprise.id, { enterprise: false });
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: { ...persona().runtime, credentialProfileId: enterprise.id },
      }),
    ).rejects.toThrow(ENTERPRISE_REFUSAL);
    // Settlement accepted the pin under the seal: the refusal is the final one.
    expect(settle.calls).toEqual([true]);
    const after = row(s.id);
    expect(after).toEqual(before);
    expect(after.requiresEnterprise).toBe(true);
    expect(after.controlledBy).toEqual(s.controlledBy);
    expect(after.createdBy).toEqual(s.createdBy);
    expect(after.cardless).toBe(true);
  });

  test("a Schedule deleted meanwhile is refused", async () => {
    const s = stored(persona());
    duringResolve = () => scheduleStore.delete(s.id, Date.now());
    await expect(
      updateScheduleAsUser(s.id, { runtime: persona().runtime }),
    ).rejects.toThrow(`Schedule not found: ${s.id}`);
  });

  test("the user's write never captures nor clears the requirement", async () => {
    const open = stored(persona());
    const sealed = stored(persona(), true);
    const a = await updateScheduleAsUser(open.id, {
      runtime: persona().runtime,
    });
    const b = await updateScheduleAsUser(sealed.id, {
      runtime: persona().runtime,
    });
    expect(a.item.requiresEnterprise).toBeUndefined();
    expect(b.item.requiresEnterprise).toBe(true);
  });

  test("a Schedule switched to a session target meanwhile refuses a runtime or target edit", async () => {
    const switched = { kind: "session" as const, sessionId: agent };
    const s = stored(persona());
    duringResolve = () =>
      scheduleStore.update(s.id, { target: switched }, { graceMs: 0 });
    await expect(
      updateScheduleAsUser(s.id, { runtime: persona().runtime }),
    ).rejects.toHaveProperty("message", KIND_CHANGED);
    expect(row(s.id).target).toEqual(switched);
    // A pinned definition is settled: the switch lands after that await.
    duringResolve = undefined;
    const t = stored(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "low",
        credentialProfileId: personal.id,
      }),
    );
    settle.afterSettle = () =>
      scheduleStore.update(t.id, { target: switched }, { graceMs: 0 });
    await expect(
      updateScheduleAsUser(t.id, {
        newSessionTarget: scope(definition({}, "reviewer")),
      }),
    ).rejects.toHaveProperty("message", KIND_CHANGED);
    expect(settle.calls).toEqual([false]);
    expect(row(t.id).target).toEqual(switched);
  });
});

/**
 * Batch4 F007/F008: the save's validation awaits, so the clock moves and other
 * writers land meanwhile. Only the fields this save authored travel; every
 * other target field is the live one, and the result is validated as written.
 */
describe("writes that land while the save validates", () => {
  const PINNED = {
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "low" as const,
  };

  test("a one-off that passes while validating is refused, nothing written", async () => {
    vi.setSystemTime(NOV25_0800 + 59_900);
    const s = stored(persona());
    const before = row(s.id);
    duringResolve = () => {
      duringResolve = undefined;
      vi.setSystemTime(NOV25_0800 + 60_100);
    };
    await expect(
      updateScheduleAsUser(s.id, {
        runtime: persona().runtime,
        timing: { kind: "once", date: "2026-11-25", time: "08:01" },
      }),
    ).rejects.toThrow(SCHEDULE_NO_FUTURE_OCCURRENCE);
    expect(Date.now()).toBe(NOV25_0800 + 60_100);
    expect(row(s.id)).toEqual(before);
  });

  test("a one-off still future after validating saves, stamped at the write instant", async () => {
    vi.setSystemTime(NOV25_0800 + 59_900);
    const s = stored(persona());
    duringResolve = () => {
      duringResolve = undefined;
      vi.setSystemTime(NOV25_0800 + 60_100);
    };
    const saved = await updateScheduleAsUser(s.id, {
      runtime: persona().runtime,
      timing: { kind: "once", date: "2026-11-25", time: "08:02" },
    });
    expect(saved.item.nextDueAtMs).toBe(NOV25_0800 + 120_000);
    expect(saved.item.updatedAtMs).toBe(NOV25_0800 + 60_100);
  });

  test("the edit cuts over at the write instant: a due time passed while validating is settled under the old timing", async () => {
    vi.setSystemTime(NOV25_0800 + 59_900);
    const s = stored(persona(), false, {
      kind: "daily",
      time: "08:01",
      timeZone: BERLIN,
    });
    expect(s.nextDueAtMs).toBe(NOV25_0800 + 60_000);
    duringResolve = () => {
      duringResolve = undefined;
      vi.setSystemTime(NOV25_0800 + 60_100);
    };
    const saved = await updateScheduleAsUser(s.id, {
      runtime: persona().runtime,
      timing: { kind: "daily", time: "09:00" },
    });
    // The 08:01 due time came before the write: one late claim (grace 60m).
    expect(
      scheduleStore.history(s.id).map(({ dueAtMs, state, claimedAtMs }) => ({
        dueAtMs,
        state,
        claimedAtMs,
      })),
    ).toEqual([
      {
        dueAtMs: NOV25_0800 + 60_000,
        state: "claimed",
        claimedAtMs: NOV25_0800 + 60_100,
      },
    ]);
    expect(saved.item.nextDueAtMs).toBe(NOV25_0800 + 3_600_000);
    expect(saved.item.updatedAtMs).toBe(NOV25_0800 + 60_100);
  });

  test("a runtime-only save keeps a definition changed meanwhile", async () => {
    const s = stored(definition());
    const replacement = definition({}, "reviewer");
    let concurrentWrite = false;
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(s.id, { target: replacement }, { graceMs: 0 });
      concurrentWrite = true;
    };
    const saved = await updateScheduleAsUser(s.id, { runtime: PINNED });
    expect(concurrentWrite).toBe(true);
    expect(saved.item.target).toEqual(definition(PINNED, "reviewer"));
    expect(row(s.id).target).toEqual(definition(PINNED, "reviewer"));
  });

  test("a runtime-only save keeps a Project and Task changed meanwhile", async () => {
    const other = `${projectId}-other`;
    upsertProject({ id: other, name: other, key: `SUX${projectSeq}` });
    const task = createTask({
      title: "Moved Task",
      status: "todo",
      source: { createdBy: "user" },
    });
    try {
      const s = stored(persona());
      const moved = { ...persona(), projectId: other, taskId: task.id };
      duringResolve = () => {
        duringResolve = undefined;
        scheduleStore.update(s.id, { target: moved }, { graceMs: 0 });
      };
      const runtime = { ...PINNED, thinkingLevel: "high" as const };
      const saved = await updateScheduleAsUser(s.id, { runtime });
      // The concurrent write ran inside the save's validation.
      expect(duringResolve).toBeUndefined();
      expect(saved.item.target).toEqual({ ...moved, runtime });
      expect(row(s.id).target).toEqual({ ...moved, runtime });
    } finally {
      deleteTask(task.id);
      deleteProject(other);
    }
  });

  test("a target-only save keeps a runtime changed meanwhile (D11: definition → definition keeps it)", async () => {
    const s = stored(
      definition({ ...PINNED, credentialProfileId: personal.id }),
    );
    const newer = {
      ...PINNED,
      thinkingLevel: "medium" as const,
      credentialProfileId: enterprise.id,
    };
    settle.afterSettle = () => {
      settle.afterSettle = undefined;
      scheduleStore.update(s.id, { target: definition(newer) }, { graceMs: 0 });
    };
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(definition({}, "reviewer")),
    });
    expect(saved.item.target).toEqual(definition(newer, "reviewer"));
    expect(row(s.id).target).toEqual(definition(newer, "reviewer"));
    // The kept newer pin was settled too: the target actually written.
    expect(settle.calls).toEqual([false, false]);
  });

  test("D11 follows the live target: persona → definition meanwhile, then a persona save takes that definition's defaults", async () => {
    const s = stored(persona());
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(
        s.id,
        { target: definition({ thinkingLevel: "xhigh" }) },
        { graceMs: 0 },
      );
    };
    const saved = await updateScheduleAsUser(s.id, {
      newSessionTarget: scope(persona()),
    });
    // roadmap's current defaults: sonnet, effort high; no stale persona runtime.
    expect(saved.item.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "high",
      }),
    );
  });

  test("authored fields still win over the same fields changed meanwhile", async () => {
    const other = `${projectId}-other`;
    upsertProject({ id: other, name: other, key: `SUY${projectSeq}` });
    try {
      const s = stored(persona());
      duringResolve = () => {
        duringResolve = undefined;
        scheduleStore.update(
          s.id,
          {
            target: persona({ ...PINNED, thinkingLevel: "medium" }),
          },
          { graceMs: 0 },
        );
      };
      const runtime = { ...PINNED, thinkingLevel: "high" as const };
      const a = await updateScheduleAsUser(s.id, { runtime });
      // The concurrent write ran inside the save's validation.
      expect(duringResolve).toBeUndefined();
      expect(a.item.target).toEqual(persona(runtime));
      duringResolve = () => {
        duringResolve = undefined;
        scheduleStore.update(
          s.id,
          { target: { ...persona(runtime), projectId: other } },
          { graceMs: 0 },
        );
      };
      const b = await updateScheduleAsUser(s.id, {
        newSessionTarget: scope(persona()),
      });
      // The concurrent write ran inside the save's validation.
      expect(duringResolve).toBeUndefined();
      expect(b.item.target).toEqual(persona(runtime));
    } finally {
      deleteProject(other);
    }
  });

  test("the merged target is validated: a Task set and deleted meanwhile is refused, nothing written", async () => {
    const s = stored(persona());
    const task = createTask({
      title: "Short-lived",
      status: "todo",
      source: { createdBy: "user" },
    });
    const withTask = { ...persona(), taskId: task.id };
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(s.id, { target: withTask }, { graceMs: 0 });
      deleteTask(task.id);
    };
    await expect(
      updateScheduleAsUser(s.id, { runtime: PINNED }),
    ).rejects.toThrow(`Task not found: ${task.id}`);
    expect(row(s.id).target).toEqual(withTask);
    expect(row(s.id).controlledBy).toEqual(s.controlledBy);
  });

  test("a rise and a definition change in one window: re-validated once under the requirement, both kept", async () => {
    const s = stored(definition());
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(
        s.id,
        { target: definition({}, "reviewer"), requiresEnterprise: true },
        { graceMs: 0 },
      );
    };
    const pinned = { ...PINNED, credentialProfileId: enterprise.id };
    const saved = await updateScheduleAsUser(s.id, { runtime: pinned });
    expect(saved.item.target).toEqual(definition(pinned, "reviewer"));
    expect(saved.item.requiresEnterprise).toBe(true);
    expect(settle.calls).toEqual([false, true]);
    // A personal pin is still refused under the risen requirement.
    const t = stored(definition());
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(
        t.id,
        { target: definition({}, "reviewer"), requiresEnterprise: true },
        { graceMs: 0 },
      );
    };
    await expect(
      updateScheduleAsUser(t.id, {
        runtime: { ...PINNED, credentialProfileId: personal.id },
      }),
    ).rejects.toThrow(ENTERPRISE_REFUSAL);
    expect(row(t.id).target).toEqual(definition({}, "reviewer"));
  });

  test("changes across several validations: a rise, then a definition change, both kept", async () => {
    const s = stored(definition());
    const pinned = { ...PINNED, credentialProfileId: enterprise.id };
    settle.afterSettle = () => {
      if (settle.calls.length === 1)
        scheduleStore.update(
          s.id,
          { requiresEnterprise: true },
          { graceMs: 0 },
        );
      if (settle.calls.length === 2)
        scheduleStore.update(
          s.id,
          { target: definition({}, "reviewer") },
          { graceMs: 0 },
        );
    };
    const saved = await updateScheduleAsUser(s.id, { runtime: pinned });
    expect(settle.calls).toEqual([false, true, true]);
    expect(saved.item.target).toEqual(definition(pinned, "reviewer"));
    expect(saved.item.requiresEnterprise).toBe(true);
  });

  test("a kind switch or deletion after a same-kind change is still refused", async () => {
    const pinned = { ...PINNED, credentialProfileId: personal.id };
    const switched = { kind: "session" as const, sessionId: agent };
    const s = stored(definition());
    settle.afterSettle = () => {
      if (settle.calls.length === 1)
        scheduleStore.update(
          s.id,
          { target: definition({}, "reviewer") },
          { graceMs: 0 },
        );
      if (settle.calls.length === 2)
        scheduleStore.update(s.id, { target: switched }, { graceMs: 0 });
    };
    await expect(
      updateScheduleAsUser(s.id, { runtime: pinned }),
    ).rejects.toHaveProperty("message", KIND_CHANGED);
    expect(row(s.id).target).toEqual(switched);
    settle.calls.length = 0;
    const t = stored(definition());
    settle.afterSettle = () => {
      if (settle.calls.length === 1)
        scheduleStore.update(
          t.id,
          { target: definition({}, "reviewer") },
          { graceMs: 0 },
        );
      if (settle.calls.length === 2) scheduleStore.delete(t.id, Date.now());
    };
    await expect(
      updateScheduleAsUser(t.id, { runtime: pinned }),
    ).rejects.toThrow(`Schedule not found: ${t.id}`);
  });
});
