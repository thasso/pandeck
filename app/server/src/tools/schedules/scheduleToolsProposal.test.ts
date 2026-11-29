/**
 * `schedule_manage` proposals (`docs/schedules.md`, "Who may change what";
 * plan v10 §3): the first-match table through the real tool, one
 * `scheduleChange` card per call, D6 follow rows, the enterprise capture and
 * the D11 runtime transitions of a new-session target.
 *
 * Real stores, classifier, approval flow, executor and runtime resolvers.
 * Faked, and labelled as such: each account's model list and the account
 * router (one fake world feeds them all), and the definition library's
 * directory.
 *
 *   pnpm --filter @assistant/server test src/tools/schedules/scheduleToolsProposal.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalGrantKeys,
  type AccountModelOption,
  type ApprovalCard,
  type ModelOption,
  type ScheduleChangeApprovalBody,
  type ThinkingLevel,
} from "@assistant/shared";
import {
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  type ScheduleActor,
  type ScheduleNewSessionTarget,
  type ScheduleSummary,
  type ScheduleTarget,
} from "@assistant/shared/schedules";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  AccountPickRequest,
  AccountPickResult,
} from "../../accountRouter.ts";
import { agentKind, formatAgentManifest } from "../../agents/agentLibrary.ts";
import { setAgentRuntimeSourcesForTests } from "../../agents/agentRuntime.ts";
import { setAgentSpawnSourcesForTests } from "../../agents/agentSpawn.ts";
import {
  createCredentialProfile,
  credentialProfileById,
  deleteCredentialProfile,
  patchCredentialProfile,
} from "../../credentialProfiles.ts";
import { scheduleStore } from "../../db/scheduleStore.ts";
import { sessionStore } from "../../db/sessionStore.ts";
import { LibraryStore } from "../../library/libraryStore.ts";
import type { ToolResult } from "../../mcp/tool.ts";
import {
  approvalForId,
  grantApprovalForSession,
  resolveApproval,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} from "../../pendingApprovals.ts";
import { deleteProject, upsertProject } from "../../projectRegistry.ts";
import { setScheduledRuntimeSourcesForTests } from "../../schedules/scheduledRuntime.ts";
import {
  BERLIN,
  NOV25_0800,
  readOne,
  resetScheduleTools,
  seedSession,
  spawnChild,
  useSettings,
} from "../../test/scheduleToolsFixture.ts";
import { scheduleTools } from "./scheduleTools.ts";

/** FAKE: each account's model list. */
const listed = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("../../harnesses/models.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../harnesses/models.ts")>()),
  modelsForAccount: vi.fn(async (profile: { id: string }) => {
    const models = listed.get(profile.id);
    if (!models) throw new Error("listing failed");
    return models;
  }),
}));

const USER: ScheduleActor = { kind: "user" };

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

let root: string;
let accountId: string;
let projectId: string;
let me: string;
/** FAKE: runs inside every account-list read, i.e. inside the tool's awaits. */
let duringResolve: (() => void) | undefined;
let projectSeq = 0;

/** FAKE router: the one account, never degraded. */
function route(request: AccountPickRequest): AccountPickResult {
  return [OPUS, SONNET].some((m) => m.id === request.model.modelId)
    ? { profileId: accountId }
    : { profileId: null, degraded: "no-enabled-account" };
}

function options(): AccountModelOption[] {
  duringResolve?.();
  return [OPUS, SONNET].map((option) => ({
    ...option,
    credentialProfileId: accountId,
    accountName: "Claude Personal",
  }));
}

/** A session the user can see, running claude-sdk opus at xhigh. */
function visibleSession(extra: { requiresEnterprise?: boolean } = {}): string {
  const id = seedSession(extra);
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    messageCount: 1,
    provider: "claude-sdk",
    model: "opus",
    thinkingLevel: "xhigh",
  });
  return id;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOV25_0800 });
  await useSettings();
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
  setAutoApprovalDrainForTests(async () => {});
  root = mkdtempSync(join(tmpdir(), "schedule-proposal-"));
  const library = new LibraryStore(agentKind, root);
  await library.ensureInitialized();
  for (const [name, persona] of [
    ["roadmap", "assistant"],
    ["reviewer", "assistant"],
    ["builder", "developer"],
  ] as const) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(
      join(root, name, "AGENT.md"),
      formatAgentManifest({
        name,
        description: `The ${name} agent.`,
        persona,
        models: ["sonnet", "opus"],
        effort: "high",
        body: `You are ${name}.`,
      }),
    );
  }
  const profile = createCredentialProfile({
    name: "Claude Personal",
    provider: "claude",
  });
  accountId = profile.id;
  listed.set(accountId, [OPUS, SONNET]);
  duringResolve = undefined;
  setAgentRuntimeSourcesForTests({
    models: async () => [OPUS, SONNET],
    skillNames: async () => [],
    toolNames: async () => [],
  });
  setAgentSpawnSourcesForTests({
    library: () => library,
    accountFor: route,
    offers: async (_profileId, _provider, modelId) =>
      [OPUS, SONNET].some((option) => option.id === modelId),
    accountName: () => "Claude Personal",
  });
  setScheduledRuntimeSourcesForTests({
    accountOptions: async () => options(),
    pickAccount: route,
  });
  projectId = `schedule-proposal-${projectSeq++}`;
  upsertProject({ id: projectId, name: projectId, key: `SP${projectSeq}` });
  me = visibleSession();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
  setAgentRuntimeSourcesForTests(null);
  setAgentSpawnSourcesForTests(null);
  setScheduledRuntimeSourcesForTests(null);
  deleteCredentialProfile(accountId);
  listed.clear();
  rmSync(root, { recursive: true, force: true });
  try {
    deleteProject(projectId);
  } catch {
    // A test deleted it already.
  }
  resetScheduleTools();
});

/* --------------------------------- helpers -------------------------------- */

interface Row {
  operation?: string;
  ok: boolean;
  id?: string;
  error?: string;
  pending?: string;
  rowId?: string;
  schedule?: { id: string };
}

interface Call {
  result: ToolResult;
  rows: Row[];
  card?: ApprovalCard;
  body?: ScheduleChangeApprovalBody;
}

async function call(caller: string, operations: unknown[]): Promise<Call> {
  const tool = scheduleTools({ now: () => Date.now() }).find(
    (t) => t.name === "schedule_manage",
  )!;
  const result = await tool.execute(
    { operations },
    {
      toolCallId: `proposal-${Math.random()}`,
      session: { sessionId: caller, harness: "pi", agentType: "developer" },
    },
  );
  const block = result.content[0];
  const text = block?.type === "text" ? block.text : "";
  const payload = JSON.parse(text) as {
    results: Row[];
    approvalCardReference?: string;
  };
  expect(payload).toEqual(result.details);
  const cardId = payload.approvalCardReference?.match(
    /approval\/([^)\s]+)\)/,
  )?.[1];
  const card = cardId ? approvalForId(cardId) : undefined;
  return {
    result,
    rows: payload.results,
    ...(card ? { card } : {}),
    ...(card?.body.kind === "scheduleChange" ? { body: card.body } : {}),
  };
}

async function throws(caller: string, operations: unknown[]): Promise<string> {
  try {
    await call(caller, operations);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("schedule_manage should have thrown");
}

function stored(
  target: ScheduleTarget,
  controlledBy: ScheduleActor = { kind: "session", sessionId: me },
  extra: { requiresEnterprise?: boolean } = {},
): ScheduleSummary {
  return scheduleStore.create({
    name: "Daily check",
    prompt: "Old prompt",
    timing: { kind: "daily", time: "09:00", timeZone: BERLIN },
    target,
    createdBy: { kind: "session", sessionId: me },
    controlledBy,
    cardless: controlledBy.kind === "session",
    ...(extra.requiresEnterprise ? { requiresEnterprise: true } : {}),
  });
}

function persona(
  runtime: ScheduleNewSessionTarget["runtime"] = {
    provider: "claude-sdk",
    modelId: "sonnet",
    thinkingLevel: "high",
  },
): ScheduleNewSessionTarget {
  return { kind: "newSession", agentType: "assistant", projectId, runtime };
}

function definition(
  runtime: ScheduleNewSessionTarget["runtime"] = {},
): ScheduleNewSessionTarget {
  return {
    kind: "newSession",
    agentType: "assistant",
    agent: "roadmap",
    projectId,
    runtime,
  };
}

const create = (extra: Record<string, unknown>) => ({
  operation: "create",
  name: "Roadmap update",
  prompt: "Update the roadmap.",
  timing: { kind: "weekly", days: ["mon"], time: "11:00" },
  ...extra,
});

/* ---------------------------------- table --------------------------------- */

describe("the first-match table, through the tool", () => {
  test("a near cardless row writes now; grant and card rows queue on ONE card and terminate", async () => {
    const userOwned = stored({ kind: "session", sessionId: me }, USER);
    const before = scheduleStore.get(userOwned.id);
    const { result, rows, card, body } = await call(me, [
      create({ targetSessionId: me, name: "Mine" }),
      { operation: "disable", id: userOwned.id },
      create({ newSession: { agent: "roadmap", projectId } }),
    ]);
    expect(result.terminate).toBe(true);
    expect(rows.map((r) => [r.ok, r.pending ?? "written"])).toEqual([
      [true, "written"],
      [true, "approval"],
      [true, "approval"],
    ]);
    // Nothing queued was written.
    expect(scheduleStore.get(userOwned.id)).toEqual(before);
    expect(scheduleStore.list()).toHaveLength(2);
    expect(card?.kind).toBe("scheduleChange");
    expect(card?.title).toBe("Change 2 Schedules");
    expect(card?.sessionId).toBe(me);
    expect(body?.items.map((i) => [i.operation, i.authority])).toEqual([
      ["disable", "grant"],
      ["create", "card"],
    ]);
    expect(body?.items.map((i) => i.rowId)).toEqual([
      rows[1]!.rowId,
      rows[2]!.rowId,
    ]);
    expect(body?.items[1]?.after.target).toEqual(definition());
    expect(body?.items[1]?.runtimePreview).toEqual({
      model: {
        value: {
          provider: "claude-sdk",
          modelId: "sonnet",
          modelName: "sonnet",
        },
        source: "definition",
      },
      thinkingLevel: { value: "high", source: "definition" },
    });
    expect(body?.items[1]?.nextOccurrences).toHaveLength(3);
  });

  test("other-session targets and Schedules this session does not control queue as grant", async () => {
    const takenOver = spawnChild(me, "taken-over");
    sessionStore.upsert({
      id: takenOver,
      harness: "pi",
      agentType: "developer",
      messageCount: 1,
    });
    const other = visibleSession();
    const othersSchedule = stored(
      { kind: "session", sessionId: other },
      {
        kind: "session",
        sessionId: other,
      },
    );
    const { rows, body } = await call(me, [
      create({ targetSessionId: takenOver }),
      { operation: "update", id: othersSchedule.id, prompt: "Changed" },
    ]);
    expect(rows.every((r) => r.pending === "approval")).toBe(true);
    expect(body?.items.map((i) => i.authority)).toEqual(["grant", "grant"]);
    expect(body?.items[1]?.changes).toEqual(["prompt"]);
    expect(approvalGrantKeys(body!)).toEqual(["schedule"]);
  });

  test("a new-session Schedule's prompt or target is card; its name, timing, on/off and delete are grant", async () => {
    const roadmap = stored(definition(), { kind: "session", sessionId: me });
    const { body } = await call(me, [
      { operation: "update", id: roadmap.id, name: "Renamed" },
      { operation: "update", id: roadmap.id, prompt: "New prompt" },
    ]);
    expect(
      body?.items.map((i) => [i.authority, i.changes, i.followsRowId]),
    ).toEqual([
      ["grant", ["name"], undefined],
      ["card", ["prompt"], body?.items[0]?.rowId],
    ]);
    const second = await call(me, [
      { operation: "disable", id: roadmap.id },
      { operation: "update", id: roadmap.id, targetSessionId: me },
    ]);
    expect(second.body?.items.map((i) => i.authority)).toEqual([
      "grant",
      "card",
    ]);
  });

  test("an existing-session Schedule can turn new-session through the card, and back", async () => {
    const mine = stored({ kind: "session", sessionId: me });
    const roadmap = stored(definition());
    const { body } = await call(me, [
      {
        operation: "update",
        id: mine.id,
        newSession: { agent: "roadmap", projectId },
      },
      { operation: "update", id: roadmap.id, targetSessionId: me },
    ]);
    expect(body?.items.map((i) => [i.authority, i.after.target])).toEqual([
      ["card", definition()],
      ["card", { kind: "session", sessionId: me }],
    ]);
    expect(body?.items[1]?.runtimePreview).toBeUndefined();
  });

  test("a grant covers an all-grant card, never one with a card row; nothing unauthorized is written", async () => {
    grantApprovalForSession(me, "schedule");
    const userOwned = stored({ kind: "session", sessionId: me }, USER);
    const granted = await call(me, [
      { operation: "disable", id: userOwned.id },
    ]);
    expect(granted.card?.autoApproved).toBe(true);
    const mixed = await call(me, [
      { operation: "enable", id: userOwned.id },
      create({ newSession: { agent: "roadmap", projectId } }),
    ]);
    expect(mixed.card?.autoApproved).toBeUndefined();
    expect(mixed.card?.status).toBe("pending");
    expect(scheduleStore.list()).toHaveLength(1);
  });
});

/* ------------------------------ row refusals ------------------------------ */

describe("row refusals", () => {
  test("a missing Schedule, a hidden or Personal-Assistant-free target fail alone, before any card", async () => {
    const hidden = seedSession();
    const results = await call(me, [
      { operation: "delete", id: "sch_missing" },
      create({ targetSessionId: hidden }),
      create({ targetSessionId: me }),
    ]);
    expect(results.rows.map((r) => r.error ?? "ok")).toEqual([
      "Schedule not found: sch_missing",
      `Session not found: ${hidden}`,
      "ok",
    ]);
    expect(results.card).toBeUndefined();
    expect(results.result.terminate).toBeUndefined();
  });

  test("the cardless limit applies to cardless rows only", async () => {
    await useSettings({ cardlessLimit: 1 });
    const { rows } = await call(me, [
      create({ targetSessionId: me }),
      create({ targetSessionId: me }),
      create({ newSession: { agent: "roadmap", projectId } }),
    ]);
    expect(rows.map((r) => r.pending ?? r.error ?? "ok")).toEqual([
      "ok",
      "This session already controls 1 Schedules it created (limit 1, disabled ones included); delete one or ask the user.",
      "approval",
    ]);
  });

  test("a developer persona or definition gets S4; an unconnected hint is refused, not substituted", async () => {
    const results = await call(me, [
      create({ newSession: { agentType: "developer", projectId } }),
      create({ newSession: { agent: "builder", projectId } }),
      create({
        newSession: {
          agent: "roadmap",
          projectId,
          provider: "claude-sdk",
          modelId: "haiku",
        },
      }),
      create({ targetSessionId: me }),
    ]);
    expect(results.rows.map((r) => r.error ?? "ok")).toEqual([
      SCHEDULE_DEVELOPER_TARGET_REFUSAL,
      SCHEDULE_DEVELOPER_TARGET_REFUSAL,
      "Model claude-sdk/haiku isn't available.",
      "ok",
    ]);
  });

  test("every row failing still throws the first error", async () => {
    expect(
      await throws(me, [
        { operation: "delete", id: "sch_a" },
        { operation: "delete", id: "sch_b" },
      ]),
    ).toBe("Schedule not found: sch_a");
  });
});

/* ------------------------------------ D6 ---------------------------------- */

describe("D6: a later row naming a queued Schedule follows it", () => {
  test("follow rows chain, keep exactly their authored fields, and run in order", async () => {
    const userOwned = stored({ kind: "session", sessionId: me }, USER);
    const { body, card } = await call(me, [
      { operation: "update", id: userOwned.id, name: "Daily check" },
      { operation: "update", id: userOwned.id, prompt: "Chained" },
      { operation: "disable", id: userOwned.id },
    ]);
    const [a, b, c] = body!.items;
    expect([a?.followsRowId, b?.followsRowId, c?.followsRowId]).toEqual([
      undefined,
      a?.rowId,
      b?.rowId,
    ]);
    // A same-value name is still the authored change.
    expect(a?.changes).toEqual(["name"]);
    expect(b?.changes).toEqual(["prompt"]);
    expect(b?.before?.prompt).toBe("Old prompt");
    expect(b?.after.prompt).toBe("Chained");
    expect(c?.after.prompt).toBe("Chained");
    await resolveApproval(card!.id, "approved");
    const after = scheduleStore.get(userOwned.id)!;
    expect([after.prompt, after.enabled, after.controlledBy]).toEqual([
      "Chained",
      false,
      USER,
    ]);
  });

  test("an own near Schedule queued earlier cannot take a cardless row later", async () => {
    const mine = stored({ kind: "session", sessionId: me });
    const { body, rows } = await call(me, [
      {
        operation: "update",
        id: mine.id,
        newSession: { agent: "roadmap", projectId },
      },
      { operation: "update", id: mine.id, name: "Renamed" },
    ]);
    expect(rows.map((r) => r.pending)).toEqual(["approval", "approval"]);
    expect(body?.items.map((i) => i.authority)).toEqual(["card", "grant"]);
    expect(scheduleStore.get(mine.id)?.name).toBe("Daily check");
  });
});

/* -------------------------------- enterprise ------------------------------- */

describe("the enterprise requirement is captured before the first await", () => {
  test("a caller that stops requiring it mid-resolve does not erase the capture", async () => {
    patchCredentialProfile(accountId, { enterprise: true });
    const caller = visibleSession({ requiresEnterprise: true });
    duringResolve = () =>
      sessionStore.upsert({
        id: caller,
        harness: "pi",
        agentType: "developer",
        requiresEnterprise: false,
      });
    const { rows, body } = await call(caller, [
      // The exact hint reads the account list: the flip lands inside an await.
      create({
        newSession: {
          agent: "roadmap",
          projectId,
          provider: "claude-sdk",
          modelId: "opus",
        },
      }),
      create({ targetSessionId: caller }),
    ]);
    expect(rows.map((r) => r.error ?? "ok")).toEqual(["ok", "ok"]);
    expect(body?.requiresEnterprise).toBe(true);
    expect(scheduleStore.get(rows[1]!.schedule!.id)?.requiresEnterprise).toBe(
      true,
    );
  });
});

/* ------------------------------------ D11 ---------------------------------- */

describe("D11 runtime transitions", () => {
  test("a new persona target takes the proposer's runtime for unnamed fields", async () => {
    const { body } = await call(me, [
      create({ newSession: { projectId, thinkingLevel: "high" } }),
    ]);
    expect(body?.items[0]?.after.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "high",
      }),
    );
  });

  test("persona → definition resets to agent defaults except what the call hints", async () => {
    const fromPersona = stored(persona());
    const { body } = await call(me, [
      {
        operation: "update",
        id: fromPersona.id,
        newSession: { agent: "roadmap", projectId, thinkingLevel: "low" },
      },
    ]);
    expect(body?.items[0]?.after.target).toEqual(
      definition({ thinkingLevel: "low" }),
    );
    expect(body?.items[0]?.changes).toEqual(["target"]);
  });

  test("definition → persona starts from the definition's defaults, not the proposer's runtime", async () => {
    const fromDefinition = stored(definition());
    const { body } = await call(me, [
      {
        operation: "update",
        id: fromDefinition.id,
        newSession: { projectId },
      },
    ]);
    expect(body?.items[0]?.after.target).toEqual(
      persona({
        provider: "claude-sdk",
        modelId: "sonnet",
        thinkingLevel: "high",
      }),
    );
  });

  test("definition → definition keeps the overrides and adds the hints", async () => {
    const fromDefinition = stored(definition({ thinkingLevel: "low" }));
    const { body } = await call(me, [
      {
        operation: "update",
        id: fromDefinition.id,
        newSession: {
          agent: "roadmap",
          projectId,
          provider: "claude-sdk",
          modelId: "opus",
        },
      },
    ]);
    expect(body?.items[0]?.after.target).toEqual(
      definition({
        provider: "claude-sdk",
        modelId: "opus",
        thinkingLevel: "low",
      }),
    );
  });
});

describe("D11 through approval", () => {
  test("definition → another definition keeps every override, the pin included, on the card and once approved", async () => {
    const overrides = {
      provider: "claude-sdk",
      modelId: "opus",
      thinkingLevel: "low" as const,
      credentialProfileId: accountId,
    };
    const pinned = stored(definition(overrides), USER);
    const { body, card } = await call(me, [
      {
        operation: "update",
        id: pinned.id,
        newSession: { agent: "reviewer", projectId },
      },
    ]);
    const moved = { ...definition(overrides), agent: "reviewer" };
    expect(body?.items[0]?.after.target).toEqual(moved);
    await resolveApproval(card!.id, "approved");
    expect(scheduleStore.get(pinned.id)?.target).toEqual(moved);
  });
});

/* ------------------------------- schedule_read ---------------------------- */

describe("schedule_read of a new-session target", () => {
  test("marks each runtime field as set here or the agent's default", async () => {
    const roadmap = stored(definition({ thinkingLevel: "low" }));
    const read = (await readOne(me, roadmap.id)) as unknown as {
      target: Record<string, unknown>;
    };
    expect(read.target).toEqual({
      kind: "newSession",
      agentType: "assistant",
      agent: "roadmap",
      projectId,
      runtime: {
        model: {
          value: { provider: "claude-sdk", modelId: "sonnet" },
          source: "definition",
        },
        thinkingLevel: { value: "low", source: "explicit" },
        account: "automatic",
      },
    });
    expect(credentialProfileById(accountId)).toBeDefined();
  });
});
