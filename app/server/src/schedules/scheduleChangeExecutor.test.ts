/**
 * The `scheduleChange` card's executor (`docs/schedules.md`, "Who may change
 * what"; plan v10 §3): what an approved card writes, row by row.
 *
 * Real stores, classifier, approval flow and spawn resolver. Faked, and
 * labelled as such: each account's model list and the account router (one
 * fake world feeds them all), and the definition library's directory.
 *
 * Run with:
 *   pnpm --filter @assistant/server test src/schedules/scheduleChangeExecutor.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AccountModelOption,
  ApprovalCard,
  ModelOption,
  ScheduleChangeApprovalBody,
  ScheduleChangeApprovalItem,
  ScheduleChangeField,
  ScheduleChangeResolutionEdits,
  ThinkingLevel,
} from "@assistant/shared";
import {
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
import { permanentAssistantStore } from "../db/permanentAssistantStore.ts";
import { scheduleStore } from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { LibraryStore } from "../library/libraryStore.ts";
import {
  approvalForId,
  createApproval,
  grantApprovalForSession,
  resolveApproval,
  runAutoApprovals,
  setApprovalBroadcastForTests,
  setAutoApprovalDrainForTests,
} from "../pendingApprovals.ts";
import { deleteProject, upsertProject } from "../projectRegistry.ts";
import {
  BERLIN,
  createDaily,
  manageThrows,
  NOV25_0800,
  resetScheduleTools,
  seedSession,
  spawnChild,
  useSettings,
} from "../test/scheduleToolsFixture.ts";
import { setScheduledRuntimeSourcesForTests } from "./scheduledRuntime.ts";
import { SCHEDULE_TARGET_KIND_CHANGED } from "./scheduleTargetKindChangedCopy.ts";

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

const { executeScheduleChange, prepareScheduleChange } =
  await import("./scheduleChangeExecutor.ts");

const USER: ScheduleActor = { kind: "user" };
const ENTERPRISE_REFUSAL =
  "This session requires an enterprise account. Select an account marked as enterprise.";
/** Existing texts the card reuses verbatim, matched whole. */
// `scheduleTargetShapeError` (shared/schedules.ts).
const PERSONA_INCOMPLETE =
  "target.runtime needs provider, modelId and thinkingLevel without target.agent";
// `peerRuntimeUnavailableReason` (shared/peerRuntimes.ts).
const PIN_DISABLED = "“Claude Personal” is disabled.";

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
/** FAKE: runs inside every account-list read, i.e. inside prepare's awaits. */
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

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOV25_0800 });
  await useSettings();
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
  setAutoApprovalDrainForTests(async () => {});
  root = mkdtempSync(join(tmpdir(), "schedule-change-"));
  const library = new LibraryStore(agentKind, root);
  await library.ensureInitialized();
  mkdirSync(join(root, "roadmap"), { recursive: true });
  writeFileSync(
    join(root, "roadmap", "AGENT.md"),
    formatAgentManifest({
      name: "roadmap",
      description: "Writes the roadmap update.",
      persona: "assistant",
      models: ["sonnet", "opus"],
      effort: "high",
      body: "You update the roadmap.",
    }),
  );
  personal = fakeAccount("Claude Personal");
  enterprise = fakeAccount("Claude Enterprise");
  patchCredentialProfile(enterprise.id, { enterprise: true });
  accounts = [personal, enterprise];
  duringResolve = undefined;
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
  projectId = `schedule-change-${projectSeq++}`;
  upsertProject({ id: projectId, name: projectId, key: `SC${projectSeq}` });
  // Visible: a card may target the agent's own session, the user's too.
  agent = visibleSession();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setApprovalBroadcastForTests(null);
  setAutoApprovalDrainForTests(null);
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

/* --------------------------------- builders -------------------------------- */

const DAILY: ScheduleTiming = {
  kind: "daily",
  time: "09:00",
  timeZone: BERLIN,
};

/** A session the user can see: a seeded row with a conversation. */
function visibleSession(): string {
  const id = seedSession();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    messageCount: 1,
  });
  return id;
}

/** The persona triple on `pin`, or Automatic. */
function persona(pin?: string): ScheduleNewSessionTarget {
  return {
    kind: "newSession",
    agentType: "assistant",
    projectId,
    runtime: {
      provider: "claude-sdk",
      modelId: "sonnet",
      thinkingLevel: "high",
      ...(pin ? { credentialProfileId: pin } : {}),
    },
  };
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

/** An agent-created, agent-controlled cardless Schedule. */
function stored(
  target: ScheduleTarget = { kind: "session", sessionId: agent },
  extra: { timing?: ScheduleTiming; requiresEnterprise?: boolean } = {},
): ScheduleSummary {
  const self: ScheduleActor = { kind: "session", sessionId: agent };
  return scheduleStore.create({
    name: "Daily check",
    prompt: "Old prompt",
    timing: extra.timing ?? DAILY,
    target,
    createdBy: self,
    cardless: true,
    ...(extra.requiresEnterprise ? { requiresEnterprise: true } : {}),
  });
}

function snapshotOf(s: ScheduleSummary) {
  return {
    name: s.name,
    prompt: s.prompt,
    timing: s.timing,
    target: s.target,
    enabled: s.enabled,
  };
}

function createRow(
  rowId: string,
  target: ScheduleTarget,
  extra: Partial<ScheduleChangeApprovalItem> = {},
): ScheduleChangeApprovalItem {
  return {
    rowId,
    operation: "create",
    authority: target.kind === "newSession" ? "card" : "grant",
    after: {
      name: `Created ${rowId}`,
      prompt: "Write the roadmap update.",
      timing: DAILY,
      target,
      enabled: true,
    },
    nextOccurrences: [],
    ...extra,
  };
}

function updateRow(
  rowId: string,
  s: ScheduleSummary,
  set: Partial<Pick<ScheduleSummary, "name" | "prompt" | "timing" | "target">>,
  extra: Partial<ScheduleChangeApprovalItem> = {},
): ScheduleChangeApprovalItem {
  return {
    rowId,
    operation: "update",
    scheduleId: s.id,
    authority: "grant",
    changes: Object.keys(set) as ScheduleChangeField[],
    before: snapshotOf(s),
    after: { ...snapshotOf(s), ...set },
    nextOccurrences: [],
    ...extra,
  };
}

function switchRow(
  rowId: string,
  operation: "enable" | "disable" | "delete",
  s: ScheduleSummary,
): ScheduleChangeApprovalItem {
  return {
    rowId,
    operation,
    scheduleId: s.id,
    authority: "grant",
    before: snapshotOf(s),
    after: {
      ...snapshotOf(s),
      enabled: operation === "delete" ? s.enabled : operation === "enable",
    },
    nextOccurrences: [],
  };
}

function card(
  items: ScheduleChangeApprovalItem[],
  requiresEnterprise = false,
): ApprovalCard {
  return createApproval({
    sessionId: agent,
    kind: "scheduleChange",
    title: "Change a Schedule",
    body: {
      kind: "scheduleChange",
      ...(requiresEnterprise ? { requiresEnterprise: true } : {}),
      items,
    },
  });
}

function edits(
  ...items: ScheduleChangeResolutionEdits["items"]
): ScheduleChangeResolutionEdits {
  return { kind: "scheduleChange", items };
}

const bodyOf = (c: ApprovalCard) => c.body as ScheduleChangeApprovalBody;
const rowOf = (c: ApprovalCard, rowId: string) =>
  bodyOf(c).items.find((item) => item.rowId === rowId)!;

async function approve(
  c: ApprovalCard,
  e?: ScheduleChangeResolutionEdits,
): Promise<ApprovalCard> {
  return (await resolveApproval(c.id, "approved", e)).card;
}

/** A whole-message match: `toThrow(string)` alone matches a substring. */
const exactly = (message: string) =>
  new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

/** Approval refused in prepare: the card stays pending and nothing is written. */
async function refused(
  c: ApprovalCard,
  e: ScheduleChangeResolutionEdits | undefined,
  message: string | RegExp,
): Promise<void> {
  const schedules = scheduleStore.list();
  await expect(approve(c, e)).rejects.toThrow(message);
  expect(approvalForId(c.id)?.status).toBe("pending");
  expect(scheduleStore.list()).toEqual(schedules);
}

/** Prepare, then execute the prepared card, with nothing in between. */
async function prepared(c: ApprovalCard, e?: ScheduleChangeResolutionEdits) {
  const body = await prepareScheduleChange(c, e);
  return { ...c, body } as ApprovalCard;
}

/* ---------------------------------- tests ---------------------------------- */

describe("execute", () => {
  test("applies every operation of one card in order, each made the user's", async () => {
    // Over its cardless limit already: an approved write is not cardless.
    await useSettings({ cardlessLimit: 1 });
    const target = visibleSession();
    const a = stored();
    const b = stored();
    const c = stored();
    const d = stored();
    scheduleStore.setEnabled(d.id, false, Date.now(), { graceMs: 0 });

    const done = await approve(
      card([
        createRow("new", { kind: "session", sessionId: target }),
        updateRow("prompt", a, { prompt: "New prompt" }),
        switchRow("off", "disable", b),
        switchRow("same", "enable", stored()),
        switchRow("on", "enable", scheduleStore.get(d.id)!),
        switchRow("gone", "delete", c),
      ]),
    );

    expect(done.status).toBe("executed");
    const created = scheduleStore.get(rowOf(done, "new").result!.scheduleId)!;
    expect(created.target).toEqual({ kind: "session", sessionId: target });
    expect(created.createdBy).toEqual({ kind: "session", sessionId: agent });
    expect(scheduleStore.get(a.id)!.prompt).toBe("New prompt");
    expect(scheduleStore.get(b.id)!.enabled).toBe(false);
    expect(scheduleStore.get(d.id)!.enabled).toBe(true);
    expect(scheduleStore.get(c.id)).toBeUndefined();
    // Every written Schedule, the no-op enable included, is the user's, so
    // none counts toward the agent's cardless limit; a create is not cardless
    // at all, and an edit keeps the creation's flag as the user's edit does.
    for (const rowId of ["new", "prompt", "off", "same", "on"]) {
      const s = scheduleStore.get(rowOf(done, rowId).result!.scheduleId)!;
      expect(s.controlledBy, rowId).toEqual(USER);
    }
    expect(created.cardless).toBe(false);
    expect(bodyOf(done).items.every((item) => !item.error)).toBe(true);
    expect(done.resultSummary).toContain(created.id);
  });

  test("writes only the fields an update lists; a listed equal value still counts", async () => {
    const s = stored();
    const row = updateRow("r", s, { prompt: "Old prompt" });
    const c = card([row]);
    // Changed by someone else after the proposal: `after` is stale for name
    // and timing, which the row never set.
    scheduleStore.update(
      s.id,
      { name: "Renamed meanwhile", timing: { ...DAILY, time: "10:00" } },
      { graceMs: 0 },
    );
    const done = await approve(c);
    const now = scheduleStore.get(s.id)!;
    expect(done.status).toBe("executed");
    expect(now.name).toBe("Renamed meanwhile");
    expect(now.timing.time).toBe("10:00");
    expect(now.prompt).toBe("Old prompt");
    expect(now.controlledBy).toEqual(USER);
  });

  test("a row whose Schedule is gone fails alone; the rest still run", async () => {
    const gone = stored();
    const kept = stored();
    const c = card([
      updateRow("gone", gone, { prompt: "x" }),
      updateRow("kept", kept, { prompt: "Kept prompt" }),
    ]);
    scheduleStore.delete(gone.id);
    const done = await approve(c);
    expect(done.status).toBe("executed");
    expect(rowOf(done, "gone").error).toBe(`Schedule not found: ${gone.id}`);
    expect(scheduleStore.get(kept.id)!.prompt).toBe("Kept prompt");
  });

  test("when every row fails the card fails, naming the first error", async () => {
    const gone = stored();
    const c = card([switchRow("gone", "disable", gone)]);
    scheduleStore.delete(gone.id);
    const done = await approve(c);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(
      `No Schedule change could be applied: Schedule not found: ${gone.id}`,
    );
    expect(rowOf(done, "gone").error).toBe(`Schedule not found: ${gone.id}`);
  });
});

describe("edits", () => {
  test("fold prompt, timing and runtime and add each to what the row changes", async () => {
    const ny = stored(
      { kind: "session", sessionId: agent },
      { timing: { ...DAILY, timeZone: "America/New_York" } },
    );
    const sch = stored(definition());
    const c = card([
      updateRow("ny", ny, { name: "Renamed" }),
      createRow("new", persona()),
      updateRow("rt", sch, { name: "Runtime" }),
    ]);
    const body = await prepareScheduleChange(
      c,
      edits(
        {
          rowId: "ny",
          prompt: "Edited",
          timing: { kind: "daily", time: "07:30" },
        },
        { rowId: "new", timing: { kind: "weekdays", time: "11:00" } },
        { rowId: "rt", runtime: { thinkingLevel: "low" } },
      ),
    );
    const [nyRow, newRow, rtRow] = (body as ScheduleChangeApprovalBody).items;
    expect(nyRow!.changes).toEqual(["name", "prompt", "timing"]);
    expect(nyRow!.after.prompt).toBe("Edited");
    // The stored zone wins on an update, the proposal's on a create.
    expect(nyRow!.after.timing).toEqual({
      kind: "daily",
      time: "07:30",
      timeZone: "America/New_York",
    });
    expect(newRow!.after.timing).toEqual({
      kind: "weekdays",
      time: "11:00",
      timeZone: BERLIN,
    });
    expect(newRow!.changes).toBeUndefined();
    expect(newRow!.nextOccurrences).toHaveLength(3);
    // A runtime edit is a target change, so the row is now card-always.
    expect(rtRow!.changes).toEqual(["name", "target"]);
    expect(rtRow!.authority).toBe("card");
    expect(rtRow!.after.target).toEqual(definition({ thinkingLevel: "low" }));
    expect(rtRow!.runtimePreview).toEqual({
      model: {
        value: {
          provider: "claude-sdk",
          modelId: "sonnet",
          modelName: "sonnet",
        },
        source: "definition",
      },
      thinkingLevel: { value: "low", source: "explicit" },
    });
    // The stored card is the agent's proposal until approval writes it.
    expect(bodyOf(approvalForId(c.id)!).items[0]!.after.prompt).toBe(
      "Old prompt",
    );
  });

  test("a runtime edit replaces the overrides: an omitted field is the agent default", async () => {
    const c = card([
      createRow(
        "new",
        definition({
          provider: "claude-sdk",
          modelId: "opus",
          thinkingLevel: "xhigh",
        }),
      ),
    ]);
    const done = await approve(c, edits({ rowId: "new", runtime: {} }));
    expect(done.status).toBe("executed");
    const s = scheduleStore.get(rowOf(done, "new").result!.scheduleId)!;
    expect(s.target).toEqual(definition({}));
    expect(rowOf(done, "new").runtimePreview?.model.source).toBe("definition");
  });

  test("refuse what no row may take, and keep the card pending", async () => {
    const s = stored();
    const c = card([
      updateRow("a", s, { prompt: "x" }),
      switchRow("b", "delete", s),
    ]);
    // The spawn card's text, verbatim.
    await refused(
      c,
      edits({ rowId: "zz", prompt: "y" }),
      exactly("This card has no row zz — reload the session and decide again."),
    );
    await refused(
      c,
      edits({ rowId: "a", prompt: "  " }),
      exactly("Schedule prompt must be a non-empty string"),
    );
    // A persona target must stay complete: no definition supplies defaults.
    // The target's own shape text, verbatim.
    const p = card([createRow("p", persona())]);
    await refused(
      p,
      edits({ rowId: "p", runtime: { thinkingLevel: "low" } }),
      exactly(PERSONA_INCOMPLETE),
    );
  });
});

describe("timing", () => {
  test("a past one-off time keeps the whole card pending", async () => {
    const s = stored();
    const past: ScheduleTiming = {
      kind: "once",
      date: "2026-11-25",
      time: "07:00",
      timeZone: BERLIN,
    };
    const c = card([
      updateRow("ok", s, { prompt: "Fine" }),
      createRow(
        "past",
        { kind: "session", sessionId: agent },
        {
          after: {
            ...createRow("x", { kind: "session", sessionId: agent }).after,
            timing: past,
          },
        },
      ),
    ]);
    await refused(c, undefined, SCHEDULE_NO_FUTURE_OCCURRENCE);
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
    // The user moves it to the future, and the card runs.
    const done = await approve(
      c,
      edits({
        rowId: "past",
        timing: { kind: "once", date: "2026-11-26", time: "07:00" },
      }),
    );
    expect(done.status).toBe("executed");
    expect(scheduleStore.get(s.id)!.prompt).toBe("Fine");
  });
});

describe("runtime", () => {
  test("a pinned account that is gone keeps the card pending; nothing is substituted", async () => {
    const c = card([createRow("p", persona(personal.id))]);
    patchCredentialProfile(personal.id, { enabled: false });
    await refused(c, undefined, exactly(PIN_DISABLED));
    // Automatic runs on what is there.
    const done = await approve(
      c,
      edits({
        rowId: "p",
        runtime: {
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "high",
        },
      }),
    );
    expect(done.status).toBe("executed");
    expect(rowOf(done, "p").runtimePreview?.accountName).toBeUndefined();
  });

  test("a pinned account must offer the exact effort", async () => {
    const c = card([createRow("p", persona(personal.id))]);
    await refused(
      c,
      edits({
        rowId: "p",
        runtime: {
          provider: "claude-sdk",
          modelId: "sonnet",
          thinkingLevel: "xhigh",
          credentialProfileId: personal.id,
        },
      }),
      exactly("sonnet does not support xhigh thinking."),
    );
  });

  test("the captured requirement refuses a personal pin at prepare", async () => {
    const c = card([createRow("p", persona(personal.id))], true);
    await refused(c, undefined, ENTERPRISE_REFUSAL);
    const done = await approve(
      c,
      edits({
        rowId: "p",
        runtime: { ...persona(enterprise.id).runtime },
      }),
    );
    expect(done.status).toBe("executed");
    const s = scheduleStore.get(rowOf(done, "p").result!.scheduleId)!;
    expect(s.requiresEnterprise).toBe(true);
    expect(rowOf(done, "p").runtimePreview?.accountName).toBe(
      "Claude Enterprise",
    );
  });

  test("a requirement sealed during prepare's await fails the row at its write", async () => {
    const s = stored(definition());
    const other = stored();
    const c = card([
      updateRow(
        "pin",
        s,
        { target: persona(personal.id) },
        { authority: "card" },
      ),
      updateRow("other", other, { prompt: "Still applied" }),
    ]);
    duringResolve = () => {
      duringResolve = undefined;
      scheduleStore.update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
    };
    const done = await approve(c);
    expect(rowOf(done, "pin").error).toBe(ENTERPRISE_REFUSAL);
    expect(scheduleStore.get(s.id)!.target).toEqual(definition());
    expect(scheduleStore.get(other.id)!.prompt).toBe("Still applied");
  });

  test("a requirement sealed right before a later row's write fails that row", async () => {
    const first = stored();
    const s = stored(definition());
    const c = await prepared(
      card([
        updateRow("first", first, { prompt: "First" }),
        updateRow("pin", s, { prompt: "Pinned" }, { authority: "card" }),
      ]),
    );
    // Prepared against a personal pin with no requirement.
    scheduleStore.update(
      s.id,
      { target: definition({ credentialProfileId: personal.id }) },
      { graceMs: 0 },
    );
    const update = scheduleStore.update.bind(scheduleStore);
    vi.spyOn(scheduleStore, "update").mockImplementation(
      (id, patch, policy, now) => {
        const result = update(id, patch, policy, now);
        // LABELLED RACE: a seal landing between the two rows' writes.
        if (id === first.id)
          update(s.id, { requiresEnterprise: true }, { graceMs: 0 });
        return result;
      },
    );
    const outcome = executeScheduleChange(c);
    expect(outcome.resultSummary).toBeTruthy();
    expect(rowOf(c, "pin").error).toBe(ENTERPRISE_REFUSAL);
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
    expect(scheduleStore.get(first.id)!.prompt).toBe("First");
  });

  test("Project and Task are checked at prepare", async () => {
    const c = card([createRow("p", persona())]);
    deleteProject(projectId);
    await refused(c, undefined, `Project not found: ${projectId}`);
  });
});

describe("targets", () => {
  test("a hidden, deleted or Personal Assistant target fails its row at the final write", async () => {
    const deleted = visibleSession();
    const hidden = visibleSession();
    const pa = visibleSession();
    const kept = visibleSession();
    const s = stored();
    const c = await prepared(
      card([
        createRow("deleted", { kind: "session", sessionId: deleted }),
        updateRow("hidden", s, {
          target: { kind: "session", sessionId: hidden },
        }),
        createRow("pa", { kind: "session", sessionId: pa }),
        createRow("kept", { kind: "session", sessionId: kept }),
      ]),
    );
    sessionStore.remove(deleted);
    sessionStore.upsert({
      id: hidden,
      harness: "pi",
      agentType: "developer",
      messageCount: 0,
    });
    const previous = permanentAssistantStore.sessionId();
    permanentAssistantStore.setSessionId(pa);
    try {
      executeScheduleChange(c);
    } finally {
      if (previous) permanentAssistantStore.setSessionId(previous);
      else permanentAssistantStore.clearSessionId();
    }
    expect(rowOf(c, "deleted").error).toBe(`Session not found: ${deleted}`);
    expect(rowOf(c, "hidden").error).toBe(`Session not found: ${hidden}`);
    expect(rowOf(c, "pa").error).toBe(
      "The Personal Assistant can't be a Schedule target",
    );
    expect(rowOf(c, "kept").result).toBeDefined();
    expect(scheduleStore.get(s.id)!.target).toEqual({
      kind: "session",
      sessionId: agent,
    });
  });

  test("the card switches a target's kind both ways", async () => {
    const toNew = stored();
    const toSession = stored(persona());
    const done = await approve(
      card(
        [
          updateRow(
            "toNew",
            toNew,
            { target: definition() },
            { authority: "card" },
          ),
          updateRow(
            "toSession",
            toSession,
            { target: { kind: "session", sessionId: agent } },
            { authority: "card" },
          ),
        ],
        true,
      ),
    );
    expect(done.status).toBe("executed");
    expect(scheduleStore.get(toNew.id)!.target).toEqual(definition());
    expect(scheduleStore.get(toNew.id)!.requiresEnterprise).toBe(true);
    expect(rowOf(done, "toNew").runtimePreview?.model.source).toBe(
      "definition",
    );
    expect(scheduleStore.get(toSession.id)!.target).toEqual({
      kind: "session",
      sessionId: agent,
    });
    expect(rowOf(done, "toSession").runtimePreview).toBeUndefined();
  });
});

describe("authority", () => {
  test("a grant-approved row that turned card-always is handed back at prepare", async () => {
    const s = stored();
    grantApprovalForSession(agent, "schedule");
    const c = card([updateRow("p", s, { prompt: "Granted" })]);
    expect(c.autoApproved).toBe(true);
    // The Schedule became a new-session one after the proposal.
    scheduleStore.update(s.id, { target: persona() }, { graceMs: 0 });
    await runAutoApprovals(agent);
    const now = approvalForId(c.id)!;
    expect(now.status).toBe("pending");
    expect(now.autoApproved).toBeUndefined();
    expect(rowOf(now, "p").authority).toBe("card");
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
    // The user's own click may approve it.
    const done = await approve(now);
    expect(done.status).toBe("executed");
    expect(scheduleStore.get(s.id)!.prompt).toBe("Granted");
  });

  test("an auto-approved row that turns card-always before its write fails, never downgraded", async () => {
    const first = stored();
    const s = stored();
    grantApprovalForSession(agent, "schedule");
    const c = await prepared(
      card([
        updateRow("first", first, { prompt: "First" }),
        updateRow("p", s, { prompt: "Granted" }),
      ]),
    );
    expect(c.autoApproved).toBe(true);
    const update = scheduleStore.update.bind(scheduleStore);
    vi.spyOn(scheduleStore, "update").mockImplementation(
      (id, patch, policy, now) => {
        const result = update(id, patch, policy, now);
        // LABELLED RACE: the Schedule turns new-session between the writes.
        if (id === first.id)
          update(s.id, { target: persona() }, { graceMs: 0 });
        return result;
      },
    );
    executeScheduleChange(c);
    expect(rowOf(c, "first").result).toBeDefined();
    expect(rowOf(c, "p").error).toBe(
      "This change now needs the user's own approval; propose it again.",
    );
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
  });

  test("an ownership change before the write still writes a user-controlled Schedule", async () => {
    const child = spawnChild(agent);
    sessionStore.upsert({
      id: child,
      harness: "pi",
      agentType: "developer",
      messageCount: 1,
    });
    const c = await prepared(
      card([createRow("c", { kind: "session", sessionId: child })]),
    );
    sessionStore.linkSpawned(agent, child, Date.now(), "taken-over");
    executeScheduleChange(c);
    const s = scheduleStore.get(rowOf(c, "c").result!.scheduleId)!;
    expect(s.controlledBy).toEqual(USER);
    expect(s.cardless).toBe(false);
  });
});

describe("D6: rows that follow an earlier row", () => {
  test("a row following a create acts on the Schedule that create wrote", async () => {
    const created = createRow("new", { kind: "session", sessionId: agent });
    const done = await approve(
      card([
        created,
        {
          rowId: "then",
          operation: "update",
          authority: "grant",
          followsRowId: "new",
          changes: ["prompt"],
          before: created.after,
          after: { ...created.after, prompt: "Followed" },
          nextOccurrences: [],
        },
        {
          rowId: "off",
          operation: "disable",
          authority: "grant",
          followsRowId: "then",
          before: created.after,
          after: { ...created.after, prompt: "Followed", enabled: false },
          nextOccurrences: [],
        },
      ]),
    );
    const id = rowOf(done, "new").result!.scheduleId;
    expect(rowOf(done, "then").scheduleId).toBe(id);
    expect(rowOf(done, "off").scheduleId).toBe(id);
    const s = scheduleStore.get(id)!;
    expect(s.prompt).toBe("Followed");
    expect(s.enabled).toBe(false);
    expect(s.controlledBy).toEqual(USER);
  });

  test("a failed row fails the rows that follow it, and only them", async () => {
    const target = visibleSession();
    const unrelated = stored();
    const created = createRow("new", { kind: "session", sessionId: target });
    const c = await prepared(
      card([
        created,
        {
          rowId: "then",
          operation: "update",
          authority: "grant",
          followsRowId: "new",
          changes: ["prompt"],
          after: { ...created.after, prompt: "Followed" },
          nextOccurrences: [],
        },
        updateRow("unrelated", unrelated, { prompt: "Unrelated" }),
      ]),
    );
    sessionStore.remove(target);
    executeScheduleChange(c);
    expect(rowOf(c, "new").error).toBe(`Session not found: ${target}`);
    // The followed row's own error, reused.
    expect(rowOf(c, "then").error).toBe(`Session not found: ${target}`);
    expect(rowOf(c, "then").scheduleId).toBeUndefined();
    expect(scheduleStore.get(unrelated.id)!.prompt).toBe("Unrelated");
    expect(scheduleStore.list().map((s) => s.prompt)).not.toContain("Followed");
  });

  test("a row following a new-session create is card-always at prepare", async () => {
    const created = createRow("new", persona());
    const body = await prepareScheduleChange(
      card([
        created,
        {
          rowId: "then",
          operation: "update",
          authority: "grant",
          followsRowId: "new",
          changes: ["prompt"],
          after: { ...created.after, prompt: "Followed" },
          nextOccurrences: [],
        },
      ]),
      undefined,
    );
    expect((body as ScheduleChangeApprovalBody).items[1]!.authority).toBe(
      "card",
    );
  });
});

/**
 * FAKE seam: act inside the `n`th account-list read of one prepare. A pinned
 * persona's resolution reads the list three times (model, account check,
 * account name), so the third read lands after every resolver check and
 * before the exact settle: the only window where the settle's own account
 * refusals can fire.
 */
function onAccountRead(n: number, act: () => void): void {
  let reads = 0;
  duringResolve = () => {
    reads += 1;
    if (reads < n) return;
    duringResolve = undefined;
    act();
  };
}

describe("card copy, matched exactly", () => {
  test("an account disabled after the resolver's checks: no skip advice", async () => {
    const c = card([createRow("p", persona(personal.id))]);
    onAccountRead(3, () =>
      patchCredentialProfile(personal.id, { enabled: false }),
    );
    await refused(
      c,
      undefined,
      exactly(`The account for "Created p" is not enabled — pick another one.`),
    );
  });

  test("an account un-marked as enterprise after the resolver's checks: no skip advice", async () => {
    const c = card([createRow("p", persona(enterprise.id))], true);
    onAccountRead(3, () =>
      patchCredentialProfile(enterprise.id, { enterprise: false }),
    );
    await refused(
      c,
      undefined,
      exactly(
        `The account for "Created p" is not marked as enterprise — pick an enterprise account.`,
      ),
    );
  });

  test("an account whose own model list no longer has the model: no skip advice", async () => {
    const c = card([createRow("p", persona(personal.id))]);
    // FAKE: the account's own listing drops the model the router still offers.
    listed.set(personal.id, [OPUS]);
    await refused(
      c,
      undefined,
      exactly(
        `"Claude Personal" no longer offers claude-sdk/sonnet — pick another model for "Created p".`,
      ),
    );
  });

  test("the result summary names each applied row and counts the failed ones", async () => {
    const gone = stored();
    const kept = stored();
    const c = card([
      updateRow("gone", gone, { prompt: "x" }),
      updateRow("kept", kept, { prompt: "Kept prompt" }),
    ]);
    scheduleStore.delete(gone.id);
    const done = await approve(c);
    expect(done.resultSummary).toBe(
      `Applied 1 of 2 Schedule changes: update "Daily check" (${kept.id}); 1 failed.`,
    );
  });
});

/**
 * Developer diagnostics. The shipped web client sends no `scheduleChange`
 * edits and no client authors a card body, so each of these needs a
 * hand-made resolve message or a broken producer: built here directly.
 */
describe("developer diagnostics from malformed payloads", () => {
  test("a rowId edited twice", async () => {
    const s = stored();
    const c = card([updateRow("a", s, { prompt: "x" })]);
    await refused(
      c,
      edits({ rowId: "a", prompt: "y" }, { rowId: "a", prompt: "z" }),
      exactly("edits.items rowId a appears more than once"),
    );
  });

  test("an edit to a field the row cannot take", async () => {
    const s = stored();
    const c = card([
      updateRow("a", s, { prompt: "x" }),
      switchRow("b", "delete", s),
    ]);
    await refused(
      c,
      edits({ rowId: "a", runtime: {} }),
      exactly("edits.items runtime is not editable"),
    );
    await refused(
      c,
      edits({ rowId: "b", prompt: "y" }),
      exactly("edits.items prompt is not editable"),
    );
    await refused(
      c,
      edits({ rowId: "b", timing: { kind: "daily", time: "10:00" } }),
      exactly("edits.items timing is not editable"),
    );
    await refused(
      c,
      edits({ rowId: "b", runtime: {} }),
      exactly("edits.items runtime is not editable"),
    );
  });

  test("a row that follows no earlier row of its Schedule", async () => {
    const s = stored();
    const created = createRow("new", { kind: "session", sessionId: agent });
    const follower = (
      rowId: string,
      followsRowId: string,
      extra: Partial<ScheduleChangeApprovalItem> = {},
    ): ScheduleChangeApprovalItem => ({
      rowId,
      operation: "update",
      authority: "grant",
      followsRowId,
      changes: ["prompt"],
      after: { ...created.after, prompt: "Followed" },
      nextOccurrences: [],
      ...extra,
    });
    const broken = (row: ScheduleChangeApprovalItem) =>
      refused(
        card([created, row]),
        undefined,
        exactly(
          `Row ${row.rowId} does not follow an earlier row of the same Schedule.`,
        ),
      );
    await broken(follower("then", "missing"));
    await broken(follower("then", "new", { scheduleId: s.id }));
    await broken({
      ...createRow("then", created.after.target),
      followsRowId: "new",
    });
    await refused(
      card([
        created,
        follower("del", "new", { operation: "delete", changes: [] }),
        follower("then", "del"),
      ]),
      undefined,
      exactly("Row then does not follow an earlier row of the same Schedule."),
    );
  });

  test("a follow row executed without prepare, its followed row absent", () => {
    const c = card([
      {
        rowId: "then",
        operation: "update",
        authority: "grant",
        followsRowId: "missing",
        changes: ["prompt"],
        after: createRow("x", { kind: "session", sessionId: agent }).after,
        nextOccurrences: [],
      },
    ]);
    expect(() => executeScheduleChange(c)).toThrow(
      exactly("No Schedule change could be applied: Row missing did not run."),
    );
    expect(rowOf(c, "then").error).toBe("Row missing did not run.");
  });

  test("a card of another kind handed to this executor", () => {
    const c = card([]);
    expect(() =>
      executeScheduleChange({
        ...c,
        body: { kind: "sessionSpawn", items: [] },
      } as ApprovalCard),
    ).toThrow(exactly("Not a Schedule change approval."));
  });
});

describe("a target kind that changed under a runtime edit", () => {
  // The user-approved text, verbatim: the user command's stale-kind refusal.
  const STALE =
    "This Schedule's target changed while you were editing it. Nothing was saved — reload it and try again.";
  const OPUS_HIGH = {
    provider: "claude-sdk",
    modelId: "opus",
    thinkingLevel: "high",
  } as const;
  const toSession = (id: string) =>
    scheduleStore.update(
      id,
      { target: { kind: "session", sessionId: agent } },
      { graceMs: 0 },
    );

  test("the leaf copy is the approved text", () => {
    expect(SCHEDULE_TARGET_KIND_CHANGED).toBe(STALE);
  });

  test("a runtime edit on a newSession prompt row, switched to a session before Approve, keeps the card pending with the stale text", async () => {
    const s = stored(persona());
    const c = card([updateRow("a", s, { prompt: "New prompt" })]);
    toSession(s.id);
    // The client's literal wire: the editor offered for the sealed newSession.
    await refused(
      c,
      edits({ rowId: "a", runtime: { ...OPUS_HIGH } }),
      exactly(STALE),
    );
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
  });

  test("an earlier row's await switching a later row's kind refuses the card with the stale text", async () => {
    const s = stored(persona());
    const c = card([
      createRow("first", persona()),
      updateRow("a", s, { prompt: "New prompt" }),
    ]);
    duringResolve = () => {
      duringResolve = undefined;
      toSession(s.id);
    };
    // Not `refused`: the race itself writes the store.
    await expect(
      approve(c, edits({ rowId: "a", runtime: { ...OPUS_HIGH } })),
    ).rejects.toThrow(exactly(STALE));
    expect(approvalForId(c.id)?.status).toBe("pending");
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
    expect(scheduleStore.list()).toHaveLength(1);
  });

  test("a runtime edit on a deleted Schedule's row fails that row alone at its write", async () => {
    const gone = stored(persona());
    const kept = stored();
    const c = card([
      updateRow("gone", gone, { prompt: "x" }),
      updateRow("kept", kept, { prompt: "Kept prompt" }),
    ]);
    scheduleStore.delete(gone.id);
    const done = await approve(
      c,
      edits({ rowId: "gone", runtime: { ...OPUS_HIGH } }),
    );
    expect(done.status).toBe("executed");
    expect(rowOf(done, "gone").error).toBe(`Schedule not found: ${gone.id}`);
    expect(scheduleStore.get(kept.id)!.prompt).toBe("Kept prompt");
  });

  test("a kind switched during prepare's await fails the edited row at its write; the switch stands", async () => {
    const s = stored(persona());
    const other = stored();
    const c = card([
      updateRow("a", s, { prompt: "New prompt" }),
      updateRow("other", other, { prompt: "Still applied" }),
    ]);
    duringResolve = () => {
      duringResolve = undefined;
      toSession(s.id);
    };
    const done = await approve(
      c,
      edits({ rowId: "a", runtime: { ...OPUS_HIGH } }),
    );
    expect(done.status).toBe("executed");
    expect(rowOf(done, "a").error).toBe(STALE);
    expect(scheduleStore.get(s.id)!.target).toEqual({
      kind: "session",
      sessionId: agent,
    });
    expect(scheduleStore.get(s.id)!.prompt).toBe("Old prompt");
    expect(scheduleStore.get(other.id)!.prompt).toBe("Still applied");
  });

  test("an agent's newSession target row whose kind another approval switched fails alone", async () => {
    const s = stored(definition());
    const c = await prepared(
      card([updateRow("t", s, { target: persona() }, { authority: "card" })]),
    );
    toSession(s.id);
    expect(() => executeScheduleChange(c)).toThrow(
      exactly(`No Schedule change could be applied: ${STALE}`),
    );
    expect(rowOf(c, "t").error).toBe(STALE);
    expect(scheduleStore.get(s.id)!.target.kind).toBe("session");
  });

  test("an explicit agent-authored session → newSession change with a runtime edit still runs", async () => {
    const s = stored();
    const c = card([
      updateRow("k", s, { target: persona() }, { authority: "card" }),
    ]);
    const done = await approve(
      c,
      edits({ rowId: "k", runtime: { ...OPUS_HIGH } }),
    );
    expect(done.status).toBe("executed");
    expect(rowOf(done, "k").error).toBeUndefined();
    expect(scheduleStore.get(s.id)!.target).toEqual({
      ...persona(),
      runtime: { ...OPUS_HIGH },
    });
  });

  test("an explicit agent-authored newSession → session change still runs", async () => {
    const s = stored(persona());
    const target = { kind: "session" as const, sessionId: agent };
    const done = await approve(
      card([updateRow("k", s, { target }, { authority: "card" })]),
    );
    expect(done.status).toBe("executed");
    expect(scheduleStore.get(s.id)!.target).toEqual(target);
  });
});

describe("cardless is creation provenance; a user-controlled Schedule never counts", () => {
  const LIMIT = (n: number, limit: number) =>
    `This session already controls ${n} Schedules it created (limit ${limit}, disabled ones included); delete one or ask the user.`;
  const another = {
    operation: "create",
    name: "Another check",
    prompt: "Check the nightly build.",
    timing: { kind: "daily", time: "09:00" },
  };

  test("an approved create, update and enable leave nothing in the agent's count", async () => {
    await useSettings({ cardlessLimit: 2 });
    // The agent's own, through the tool: both count, the disabled one too.
    const edited = await createDaily(agent);
    const switched = await createDaily(agent, agent, { enabled: false });
    const full = { ...another, targetSessionId: agent };
    expect(await manageThrows(agent, [full])).toBe(LIMIT(2, 2));

    const done = await approve(
      card([
        createRow("new", { kind: "session", sessionId: agent }),
        updateRow("edit", scheduleStore.get(edited)!, { prompt: "Approved" }),
        switchRow("on", "enable", scheduleStore.get(switched)!),
      ]),
    );
    expect(done.status).toBe("executed");
    const created = rowOf(done, "new").result!.scheduleId;
    for (const id of [created, edited, switched])
      expect(scheduleStore.get(id)!.controlledBy, id).toEqual(USER);
    // Provenance stays: these two were created without a card; the approved
    // create was not.
    expect(scheduleStore.get(edited)!.cardless).toBe(true);
    expect(scheduleStore.get(switched)!.cardless).toBe(true);
    expect(scheduleStore.get(created)!.cardless).toBe(false);

    // None of the three counts: the agent has room for exactly two again.
    await createDaily(agent);
    await createDaily(agent);
    expect(await manageThrows(agent, [full])).toBe(LIMIT(2, 2));
  });
});
