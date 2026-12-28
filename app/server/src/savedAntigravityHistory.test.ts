import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import type {
  ClientMessage,
  ServerMessage,
  SessionPendingRuntime,
} from "@assistant/shared";
import type { SessionMeta } from "./db/sessionStore.ts";
import type { SessionEngineBinding } from "./db/sessionEngineBinding.ts";
import type { PermanentAssistantDelivery } from "./permanentAssistant.ts";
import { parseServerFrame } from "./test/serverFrames.ts";

const tmp = mkdtempSync(join(tmpdir(), "saved-engine-history-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

const { closeDb, getDb } = await import("./db/index.ts");
const assistant = await import("./permanentAssistant.ts");
const { permanentAssistantStore } =
  await import("./db/permanentAssistantStore.ts");
const create = await import("./harnesses/create.ts");
const slots = await import("./settingsModelSlots.ts");
const settings = await import("./settings.ts");
const hold = await import("./automaticTurnHold.ts");
const { memoryScheduler } = await import("./memory/memoryScheduler.ts");
const { seedLegacyDefaultAccounts } =
  await import("./test/legacyDefaultAccounts.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { Connection } = await import("./connection.ts");
const { hub } = await import("./hub.ts");
const { harnessRegistry } = await import("./harnesses/registry.ts");
const { piStore } = await import("./piSdk/piStore.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const { ClaudeSdkSession } = await import("./test/claudeSdkSession.ts");
const { FakeRuntimeDriver } = await import("./test/fakeRuntimeDriver.ts");
const { prepareEngineSwitch } = await import("./harnesses/engineSwitch.ts");
const { isSwitchingEngines } = await import("./harnesses/engineSwitchFence.ts");
const {
  beginRuntimeProviderTurn,
  ensureRuntimeSessionWithRuntime,
  promptRuntimeSession,
} = await import("./session/runtimePrompt.ts");
const { sessionRuntime } = await import("./session/runtimeInstance.ts");
const { SessionLogStore } = await import("./session/log/store.ts");
const { canonicalPiSessionPath, canonicalSessionLogPath } =
  await import("./sessionStorage.ts");
const { resolveInspectableSession, sessionMetaProjection } =
  await import("./tools/sessions/sessionInspection.ts");
const { resolveAuditSource } = await import("./sessionAuditSources.ts");
const { usageProfileForSession } = await import("./harnesses/usage.ts");
const { promptQueueStore } = await import("./db/promptQueueStore.ts");
const { backgroundWorkStore } = await import("./db/backgroundWorkStore.ts");
const { deliverPostReloadContinuation } =
  await import("./postReloadContinuation.ts");
const { agentHandoffStore } = await import("./db/agentHandoffStore.ts");
const { createDeliveryScheduler } = await import("./deliveryScheduler.ts");
const { sessionDeliveryLanes } = await import("./sessionDeliveryLanes.ts");
const { BackgroundCompletionDelivery } =
  await import("./backgroundWork/completionDelivery.ts");
const { sendPeerPrompt } = await import("./peerPrompt.ts");
const { peerPromptStore } = await import("./db/peerPromptStore.ts");

const refusal = "Antigravity is not available in Pandeck yet.";
const target: SessionPendingRuntime = {
  model: { provider: "claude-sdk", id: "sonnet" },
  thinkingLevel: "off",
  account: { kind: "automatic" },
  setBy: "user",
};
const opened: InstanceType<typeof Connection>[] = [];
afterEach(() => {
  for (const connection of opened.splice(0)) connection.dispose();
  vi.restoreAllMocks();
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

function connect(id?: string) {
  const sent: ServerMessage[] = [];
  const socket = {
    OPEN: 1,
    readyState: 1,
    send: (frame: string | Buffer) => sent.push(parseServerFrame(frame)),
  } as unknown as ConstructorParameters<typeof Connection>[0];
  const connection = new Connection(socket, id ? { sessionId: id } : undefined);
  opened.push(connection);
  return { connection, sent };
}

/** Synthetic read results only. SQLite's production checks stay intact. */
function history(id: string, extra: Partial<SessionMeta> = {}) {
  const row: SessionMeta = {
    id,
    harness: "antigravity",
    agentType: "assistant",
    title: `Title ${id}`,
    scope: "user",
    purpose: "chat",
    createdAt: 1,
    updatedAt: 2,
    readAt: 2,
    messageCount: 3,
    forkAutoRenamePending: false,
    providerSessionId: "synthetic-native-id",
    credentialProfileId: "synthetic-local-profile",
    thinkingLevel: "unsupported-effort",
    requiresEnterprise: true,
    ...extra,
  };
  const binding: SessionEngineBinding = {
    sessionId: id,
    seq: 1,
    harness: "antigravity",
    createdAt: 1,
    startedSeq: 0,
    nativeSessionId: "synthetic-native-id",
    credentialProfileId: "synthetic-local-profile",
  };
  let visible = true;
  const original = { ...sessionStore };
  vi.spyOn(sessionStore, "get").mockImplementation((wanted) =>
    wanted === id && visible
      ? row.deletedAt === undefined
        ? row
        : undefined
      : original.get(wanted),
  );
  vi.spyOn(sessionStore, "getIncludingDeleted").mockImplementation((wanted) =>
    wanted === id && visible ? row : original.getIncludingDeleted(wanted),
  );
  vi.spyOn(sessionStore, "activeBinding").mockImplementation((wanted) =>
    wanted === id && visible ? binding : original.activeBinding(wanted),
  );
  vi.spyOn(sessionStore, "bindings").mockImplementation((wanted) =>
    wanted === id && visible ? [binding] : original.bindings(wanted),
  );
  vi.spyOn(sessionStore, "list").mockImplementation((opts) => {
    const rows = original.list(opts);
    if (
      visible &&
      row.scope === "user" &&
      row.deletedAt === undefined &&
      !(opts?.excludeArchived && row.archivedAt !== undefined) &&
      (!opts?.ids || opts.ids.includes(id))
    )
      rows.push(row);
    return rows;
  });
  const log = new SessionLogStore().open(id);
  log.append({
    type: "message",
    role: "user",
    origin: { kind: "human" },
    content: [{ type: "text", text: "Visible first" }],
  });
  log.append({
    type: "message",
    role: "user",
    origin: { kind: "system", source: "synthetic" },
    hidden: true,
    content: [{ type: "text", text: "Hidden sentinel" }],
  });
  log.append({
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "Visible second" }],
  });
  const path = canonicalSessionLogPath(id);
  const before = readFileSync(path, "utf8");
  return {
    row,
    path,
    before,
    setVisible: (next: boolean) => {
      visible = next;
    },
  };
}

function failEffect(): never {
  throw new Error("Unavailable session reached an engine effect");
}

function writeCollidingPiLog(id: string) {
  const path = canonicalPiSessionPath(id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "colliding pi transcript");
}

function snapshot(sent: ServerMessage[]) {
  const msg = sent.findLast((frame) => frame.type === "snapshot");
  expect(msg).toBeDefined();
  return msg!;
}

describe("the saved-only Personal Assistant singleton", () => {
  async function bind(id: string, extra: Partial<SessionMeta> = {}) {
    await seedLegacyDefaultAccounts();
    const app = settings.getSettings();
    vi.spyOn(settings, "getSettings").mockReturnValue({
      ...app,
      claudeSdk: { ...app.claudeSdk, enabled: true },
      permanentAssistant: {
        ...app.permanentAssistant,
        provider: "claude-sdk",
        modelId: "sonnet",
      },
    });
    const stored = history(id, { agentType: "personal-assistant", ...extra });
    permanentAssistantStore.setSessionId(id);
    const cwd = vi.spyOn(harnessRegistry, "cwdForSession");
    const route = vi.spyOn(slots, "accountForSlot");
    const flush = vi
      .spyOn(memoryScheduler, "flushBeforeReset")
      .mockResolvedValue();
    const replacement = vi
      .spyOn(create, "createSession")
      .mockImplementation(failEffect);
    return {
      ...stored,
      expectPreserved() {
        expect(permanentAssistantStore.sessionId()).toBe(id);
        expect(flush).not.toHaveBeenCalled();
        expect(route).not.toHaveBeenCalled();
        expect(replacement).not.toHaveBeenCalled();
        expect(cwd).not.toHaveBeenCalled();
        expect(readFileSync(stored.path, "utf8")).toBe(stored.before);
      },
    };
  }

  afterEach(async () => {
    await vi.waitUntil(() => assistant.permanentAssistantIsBusy() === false);
    assistant.stopPermanentAssistant();
    permanentAssistantStore.clearSessionId();
    getDb().prepare("DELETE FROM permanent_assistant_queue").run();
  });

  test("opens the bound archived history and refuses direct web intake", async () => {
    const id = "saved-pa-open";
    const saved = await bind(id, { archivedAt: 3 });
    const acquire = vi.spyOn(hub, "acquireById").mockImplementation(failEffect);
    const { connection, sent } = connect();
    await connection.handle({ type: "openPermanentAssistant" });
    const frame = snapshot(sent);
    expect(frame.state).toMatchObject({
      sessionId: id,
      harness: "antigravity",
      agentType: "personal-assistant",
    });
    expect(frame.state).not.toHaveProperty("sessionFile");
    expect(JSON.stringify(frame)).toContain("Visible second");
    expect(JSON.stringify(frame)).not.toContain("Hidden sentinel");
    const navigationFrames = sent.filter(
      (message) =>
        message.type === "snapshot" ||
        message.type === "permanentAssistantOpened" ||
        message.type === "error",
    );
    expect(navigationFrames).toEqual([
      expect.objectContaining({
        type: "snapshot",
        state: expect.objectContaining({
          sessionId: id,
          harness: "antigravity",
        }),
      }),
      expect.objectContaining({
        type: "permanentAssistantOpened",
        state: expect.objectContaining({
          sessionId: id,
          harness: "antigravity",
        }),
      }),
    ]);
    await connection.handle({
      type: "prompt",
      text: "Do not queue",
      clientRequestId: "saved-pa-direct",
    });
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      message: refusal,
      failedPromptClientRequestId: "saved-pa-direct",
      target: { type: "session", id },
    });
    expect(permanentAssistantStore.find("web:saved-pa-direct")).toBeUndefined();
    expect(acquire).not.toHaveBeenCalled();
    saved.expectPreserved();
  });

  test.each<Partial<SessionMeta>>([
    { scope: "internal" },
    { deletedAt: 3 },
    { agentType: "assistant" },
  ])("does not expose or replace an inaccessible binding %j", async (extra) => {
    const saved = await bind("saved-pa-inaccessible", extra);
    const { connection, sent } = connect();
    await connection.handle({ type: "openPermanentAssistant" });
    expect(sent).toEqual([
      {
        type: "error",
        message: "The Personal Assistant session is not available.",
      },
    ]);
    saved.expectPreserved();
  });

  test("acquisition refuses the owner before probing or replacing it", async () => {
    const saved = await bind("saved-pa-acquire");
    const acquire = vi.spyOn(hub, "acquireById").mockImplementation(failEffect);
    await expect(assistant.permanentAssistantSessionId()).rejects.toThrow(
      refusal,
    );
    expect(acquire).not.toHaveBeenCalled();
    saved.expectPreserved();
  });

  test("startup, intake wakes and Resume leave saved-only work queued and uncharged", async () => {
    const id = "saved-pa-queue";
    const saved = await bind(id);
    const events = vi.fn<(delivery: PermanentAssistantDelivery) => void>();
    const unsubscribe = assistant.subscribePermanentAssistant(events);
    try {
      const old = permanentAssistantStore.enqueue({
        dedupeKey: "old-web",
        source: "web",
        text: "Already queued",
      });
      assistant.startPermanentAssistant();
      await vi.waitFor(() =>
        expect(assistant.permanentAssistantIsBusy()).toBe(false),
      );
      const { connection, sent } = connect();
      await connection.handle({ type: "resumePromptQueue", sessionId: id });
      expect(sent.at(-1)).toMatchObject({ type: "error", message: refusal });
      assistant.resumePermanentAssistantIntake(id);
      await vi.waitFor(() =>
        expect(assistant.permanentAssistantIsBusy()).toBe(false),
      );
      expect(permanentAssistantStore.find(old.dedupeKey)).toEqual(old);
      expect(events).not.toHaveBeenCalled();
      expect(hold.automaticTurnsHeld(id)).toBe(false);

      // Slack enters here after awaiting its placeholder. Accept the durable
      // intake without spending the captured authority or sending either item.
      hold.holdAutomaticTurns(id);
      const resumeHold = assistant.capturePermanentAssistantResume();
      expect(resumeHold).toMatchObject({ sessionId: id });
      const slack = assistant.enqueuePermanentAssistant(
        {
          dedupeKey: "new-slack",
          source: "slack",
          text: "Durable Slack intake",
        },
        resumeHold ? { resumeHold } : {},
      );
      await vi.waitFor(() =>
        expect(assistant.permanentAssistantIsBusy()).toBe(false),
      );
      expect(permanentAssistantStore.find(slack.dedupeKey)).toEqual(slack);
      expect(permanentAssistantStore.find(old.dedupeKey)).toEqual(old);
      expect(events.mock.calls.map(([delivery]) => delivery.state)).toEqual([
        "queued",
      ]);
      expect(hold.automaticTurnsHeld(id)).toBe(true);
      saved.expectPreserved();
    } finally {
      unsubscribe();
    }
  });

  test("an owner becoming unavailable during acquisition is not returned or charged", async () => {
    const id = "saved-pa-changing";
    const saved = await bind(id);
    saved.setVisible(false);
    sessionStore.upsert({
      id,
      harness: "claude-sdk",
      agentType: "personal-assistant",
    });
    const supportedCwd = join(tmp, "data", "personal-assistant");
    vi.mocked(harnessRegistry.cwdForSession).mockReturnValue(supportedCwd);
    let release!: () => void;
    const opening = new Promise<void>((resolve) => {
      release = resolve;
    });
    const acquire = vi
      .spyOn(hub, "acquireById")
      .mockImplementation(async () => {
        await opening;
        return new ClaudeSdkSession(id, {
          seam: failEffect,
          agentType: "personal-assistant",
        });
      });
    const item = permanentAssistantStore.enqueue({
      dedupeKey: "changing",
      source: "slack",
      text: "Stay queued",
    });
    const events = vi.fn();
    const unsubscribe = assistant.subscribePermanentAssistant(events);
    try {
      assistant.startPermanentAssistant();
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(id));
      const inFlight = assistant.permanentAssistantSessionId();
      saved.setVisible(true);
      release();
      await expect(inFlight).rejects.toThrow(refusal);
      await vi.waitFor(() =>
        expect(assistant.permanentAssistantIsBusy()).toBe(false),
      );
      expect(permanentAssistantStore.find(item.dedupeKey)).toEqual(item);
      expect(events).not.toHaveBeenCalled();
      expect(permanentAssistantStore.sessionId()).toBe(id);
    } finally {
      release();
      unsubscribe();
    }
  });
});

test("lists, deep links, and reattaches to the canonical log without opening a native record", async () => {
  const id = "antigravity-view";
  const { row, path, before } = history(id, { pendingRuntime: target });
  writeCollidingPiLog(id);
  const projects = join(
    tmp,
    "profiles",
    row.credentialProfileId!,
    "claude",
    "projects",
    "collision",
  );
  mkdirSync(projects, { recursive: true });
  writeFileSync(
    join(projects, `${row.providerSessionId}.jsonl`),
    "colliding Claude transcript",
  );
  const acquire = vi.spyOn(hub, "acquireById").mockImplementation(failEffect);
  const pi = vi.spyOn(piStore, "resolvePiImage").mockImplementation(failEffect);
  const claude = vi
    .spyOn(claudeSdkStore, "acquire")
    .mockImplementation(failEffect);

  const items = hub.listSessions({ onlyIds: new Set([id]) });
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    id,
    harness: "antigravity",
    file: id,
    messageCount: 3,
  });
  expect(items[0]).not.toHaveProperty("credentialProfileId");
  row.archivedAt = 3;
  expect(hub.listSessions({ onlyIds: new Set([id]) })).toEqual([]);
  expect(
    hub.listSessions({ onlyIds: new Set([id]), includeArchived: true })[0]?.id,
  ).toBe(id);
  delete row.archivedAt;

  expect(
    await sessionMetaProjection(resolveInspectableSession(id)),
  ).toMatchObject({
    harness: "antigravity",
    logAvailability: "available",
    resumable: false,
    notResumableReason: refusal,
  });
  expect(
    resolveAuditSource(id, { credentialProfilesRoot: join(tmp, "profiles") }),
  ).toMatchObject({
    logPath: path,
    warnings: expect.arrayContaining([
      "This saved engine has no native audit reader.",
    ]),
  });
  expect(resolveAuditSource(id)).not.toHaveProperty("callTranscript");
  expect(usageProfileForSession(row)).toBeNull();
  expect(
    usageProfileForSession(row, {
      harness: "pi",
      credentialProfileId: "prior-profile",
    }),
  ).toBe("prior-profile");
  expect(harnessRegistry.cwdForSession(id)).toBeUndefined();
  expect(harnessRegistry.interruptedTurn(id, 0)).toBeUndefined();
  await expect(
    harnessRegistry.transcriptImage("assistant", id, "image", 0),
  ).resolves.toBeUndefined();

  // A stale Claude resident cannot overlay the storage-backed row or supply
  // runtime state when another viewer arrives.
  const stale = new ClaudeSdkSession(id, {
    seam: failEffect,
    agentType: "assistant",
  });
  vi.spyOn(claudeSdkStore, "list").mockReturnValue([stale]);
  const owned = claudeSdkStore.get.bind(claudeSdkStore);
  vi.spyOn(claudeSdkStore, "get").mockImplementation((wanted) =>
    wanted === id ? stale : owned(wanted),
  );
  const staleAdapter = vi
    .spyOn(stale, "createRuntimeAdapter")
    .mockImplementation(failEffect);
  const staleItem = vi.spyOn(stale, "listItem").mockImplementation(failEffect);
  expect(
    hub.listSessions({ onlyIds: new Set([id]), includeArchived: true })[0]
      ?.harness,
  ).toBe("antigravity");
  expect(staleItem).not.toHaveBeenCalled();
  const deepLink = connect(id);
  await deepLink.connection.init();
  const regular = connect();
  await regular.connection.handle({ type: "loadSession", id });
  for (const { sent } of [deepLink, regular]) {
    const msg = snapshot(sent);
    expect(msg.state).toMatchObject({
      sessionId: id,
      harness: "antigravity",
      thinkingLevel: "off",
      canSteer: false,
      pendingRuntime: target,
      requiresEnterprise: true,
    });
    for (const key of [
      "sessionFile",
      "model",
      "browserRuntimes",
      "skillInvocations",
      "compactionWindow",
      "toolExposure",
    ])
      expect(msg.state).not.toHaveProperty(key);
    const json = JSON.stringify(msg.snapshot);
    expect(json.match(/Visible first/g)).toHaveLength(1);
    expect(json.match(/Visible second/g)).toHaveLength(1);
    expect(json.indexOf("Visible first")).toBeLessThan(
      json.indexOf("Visible second"),
    );
    expect(json).not.toContain("Hidden sentinel");
    expect(JSON.stringify(sent)).not.toMatch(
      /synthetic-native-id|synthetic-local-profile|sessionUnavailable/,
    );
  }
  const { timelineCache } = snapshot(regular.sent).snapshot;
  expect(timelineCache).toBeDefined();
  await regular.connection.handle({
    type: "loadSession",
    id,
    timelineCache: timelineCache!,
  });
  expect(snapshot(regular.sent).snapshot).toMatchObject({
    timelineBase: timelineCache,
    timeline: [],
  });
  await regular.connection.handle({
    type: "loadTimelineRange",
    sessionId: id,
    beforeSeq: 2,
  });
  const range = regular.sent.findLast((msg) => msg.type === "timelineRange");
  expect(range?.entries).toHaveLength(2);
  expect(JSON.stringify(range)).toContain("Visible first");
  expect(JSON.stringify(range)).not.toContain("Hidden sentinel");
  expect(sessionRuntime.get(id)?.isDetached).toBe(true);
  expect(
    await sessionMetaProjection(resolveInspectableSession(id)),
  ).toMatchObject({ resumable: false, notResumableReason: refusal });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(acquire).not.toHaveBeenCalled();
  expect(pi).not.toHaveBeenCalled();
  expect(claude).not.toHaveBeenCalled();
  expect(staleAdapter).not.toHaveBeenCalled();
});

test.each([{ scope: "internal" }, { deletedAt: 4 }] as const)(
  "id-only history does not bypass %j",
  async (extra) => {
    const id = `hidden-${Object.keys(extra).length ? JSON.stringify(extra).replace(/\W/g, "") : "no-scope"}`;
    history(id, extra);
    writeCollidingPiLog(id);
    const { connection, sent } = connect(id);
    await connection.init();
    await connection.handle({ type: "loadSession", id });
    expect(connection.viewingSessionId()).toBeUndefined();
    expect(sent.some((msg) => msg.type === "snapshot")).toBe(false);
    expect(JSON.stringify(sent)).not.toContain("Visible first");
  },
);

test.each([false, true])(
  "same-id commands cannot act on an unavailable binding (pending=%s)",
  async (pending) => {
    const id = `saved-drive-${pending}`;
    const { path, before } = history(
      id,
      pending ? { pendingRuntime: target } : {},
    );
    const { connection, sent } = connect();
    await connection.handle({ type: "loadSession", id });
    const acquire = vi.spyOn(hub, "acquireById").mockImplementation(failEffect);
    const remove = vi
      .spyOn(backgroundWorkStore, "deleteOwnerSession")
      .mockImplementation(failEffect);
    const setPending = vi
      .spyOn(sessionStore, "setPendingRuntime")
      .mockImplementation(failEffect);
    const commands: ClientMessage[] = [
      { type: "prompt", text: "normal", clientRequestId: "normal" },
      {
        type: "prompt",
        text: "/synthetic args",
        skill: "synthetic",
        clientRequestId: "skill",
      },
      {
        type: "harnessSend",
        id,
        harness: "claude-sdk",
        agentType: "assistant",
        text: "first",
        clientRequestId: "first",
      },
      { type: "abort" },
      { type: "runSlashCommand", name: "clear", rawArgs: "" },
      { type: "setThinkingLevel", level: "high" },
      { type: "setSessionMode", mode: "plan" },
      { type: "setCompactionWindow", sessionId: id, tokens: null },
      { type: "forkSession", id, entryId: "any", position: "at" },
      { type: "deleteSession", id },
      { type: "renameSession", id, title: "Replacement" },
      { type: "queuePrompt", sessionId: id, text: "queued" },
      { type: "resumePromptQueue", sessionId: id },
      { type: "sendQueuedPromptNow", sessionId: id, id: "queued" },
      { type: "recoverBackgroundUpdates", sessionId: id, items: [] },
      {
        type: "setPendingRuntime",
        sessionId: id,
        requestId: "set",
        model: target.model,
      },
      { type: "clearPendingRuntime", sessionId: id, requestId: "clear" },
      {
        type: "continueOnModel",
        sessionId: id,
        requestId: "continue",
        model: target.model,
        failureAt: 1,
      },
    ];
    for (const command of commands) await connection.handle(command);
    for (const request of ["normal", "skill", "first"])
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: "error",
          failedPromptClientRequestId: request,
          target: { type: "session", id },
          message: refusal,
        }),
      );
    for (const requestId of ["set", "clear"])
      expect(sent).toContainEqual({
        type: "pendingRuntimeAnswer",
        requestId,
        sessionId: id,
        error: refusal,
      });
    expect(sent).toContainEqual({
      type: "continueOnModelAnswer",
      requestId: "continue",
      sessionId: id,
      error: refusal,
    });
    expect(sent.filter((msg) => msg.type === "error")).toHaveLength(
      commands.length - 3,
    );
    expect(connection.viewingSessionId()).toBe(id);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(promptQueueStore.list(id)).toEqual([]);
    expect(acquire).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(setPending).not.toHaveBeenCalled();
  },
);

test("a saved owner beats disk, stale residents, and registration during a switch", async () => {
  const id = "saved-ownership";
  history(id);
  writeCollidingPiLog(id);
  const driver = new FakeRuntimeDriver(id);
  const bind = vi
    .spyOn(driver, "createRuntimeAdapter")
    .mockImplementation(failEffect);
  const forDrive = vi
    .spyOn(piStore, "getForDrive")
    .mockImplementation(failEffect);
  const piRegistration = vi.spyOn(piStore, "setRegistrationCheck");
  const claudeRegistration = vi.spyOn(claudeSdkStore, "setRegistrationCheck");
  vi.spyOn(piStore, "setHost").mockImplementation(() => {});
  vi.spyOn(claudeSdkStore, "setOnChange").mockImplementation(() => {});
  vi.spyOn(claudeSdkStore, "setStateBuilder").mockImplementation(() => {});
  harnessRegistry.setHost({
    sessionRowsChanged: failEffect,
    noteRunStarted: failEffect,
    checkPendingReload: failEffect,
    isReloadQueued: failEffect,
    buildSessionState: failEffect,
  });
  for (const spy of [piRegistration, claudeRegistration]) {
    const check = spy.mock.lastCall![0];
    for (const forSwitch of [false, true])
      expect(check(id, forSwitch)?.message).toBe(refusal);
  }
  expect(harnessRegistry.otherHolder(id, "pi", { onDisk: false })).toBe(
    "antigravity",
  );
  expect(harnessRegistry.engineOf(id)).toBe("antigravity");
  await expect(harnessRegistry.acquireById(id)).rejects.toThrow(refusal);
  expect(forDrive).not.toHaveBeenCalled();
  expect(() => ensureRuntimeSessionWithRuntime(sessionRuntime, driver)).toThrow(
    refusal,
  );
  await expect(
    beginRuntimeProviderTurn(driver, { kind: "system", source: "test" }),
  ).rejects.toThrow(refusal);
  for (const options of [{}, { steer: true }, { continuation: true }]) {
    const receipt = promptRuntimeSession(driver, "Must not append", options);
    await expect(receipt).rejects.toThrow(refusal);
    expect(receipt.refusedBeforeAppend).toBe(true);
    expect(receipt.provider).toBe("not-called");
  }
  const admit = vi.fn(failEffect);
  await expect(
    prepareEngineSwitch(
      id,
      {
        ...target,
        harness: "claude-sdk",
        credentialProfileId: "never-look-up",
      },
      target,
      admit,
    ),
  ).rejects.toThrow(refusal);
  expect(bind).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  expect(isSwitchingEngines(id)).toBe(false);
  const reopen = vi.fn(failEffect);
  await deliverPostReloadContinuation(
    { sessionId: id, message: "durable pledge" },
    reopen,
  );
  expect(reopen).not.toHaveBeenCalled();
  expect(agentHandoffStore.listForSession(id).map((row) => row.prompt)).toEqual(
    ["durable pledge"],
  );
});

test("automatic wake preserves durable debt without approving, opening or charging retries", async () => {
  const id = "saved-automatic-debt";
  const other = Object.assign(
    new FakeRuntimeDriver("supported-automatic-debt"),
    {
      kind: "assistant" as const,
      beginSyntheticTool: failEffect,
      updateSyntheticTool: failEffect,
      finishSyntheticTool: failEffect,
      discardSyntheticTool: failEffect,
      finishSyntheticCard: failEffect,
      compactContext: failEffect,
      clearContext: failEffect,
      commitWorkflowContext: failEffect,
    },
  );
  const { path, before } = history(id, { pendingRuntime: target });
  sessionStore.upsert({ id: other.id, harness: "pi", agentType: "assistant" });
  promptQueueStore.append({
    id: "blocked-queued",
    sessionId: id,
    text: "Retained queue",
  });
  promptQueueStore.append({
    id: "supported-queued",
    sessionId: other.id,
    text: "Supported queue",
  });
  const handoff = agentHandoffStore.enqueue({
    sessionId: id,
    prompt: "Retained handoff",
    hidden: false,
    origin: { kind: "system", source: "test" },
  });
  const queueBefore = promptQueueStore.state(id);
  const approvals = vi.fn(async () => {});
  const acquire = vi.fn(async (wanted: string) =>
    wanted === other.id ? other : failEffect(),
  );
  const reportError = vi.fn();
  const enqueuePeer = vi
    .spyOn(peerPromptStore, "enqueueRouted")
    .mockImplementation(failEffect);
  const background = new BackgroundCompletionDelivery({
    offer: async () => "busy",
  });
  try {
    const scheduler = createDeliveryScheduler({
      ...sessionDeliveryLanes(background),
      runAutoApprovals: approvals,
      live: () => undefined,
      acquire,
      held: () => false,
      shutdown: () => false,
      reportError,
    });
    await scheduler.wake(id);
    await scheduler.boot([id]);
    await scheduler.offerReminders(id, "idle-run");
    await expect(
      sendPeerPrompt({
        senderSessionId: other.id,
        targetSessionId: id,
        prompt: "No new debt",
        responseRequested: true,
      }),
    ).rejects.toThrow(refusal);
    expect(enqueuePeer).not.toHaveBeenCalled();
    expect(approvals).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    expect(agentHandoffStore.next(id)).toEqual(handoff);
    expect(promptQueueStore.state(id)).toEqual(queueBefore);
    expect(readFileSync(path, "utf8")).toBe(before);
    await scheduler.wake(other.id);
    expect(acquire).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(other.promptTexts).toEqual(["Supported queue"]);
  } finally {
    background.stop();
  }
});

test("rechecks the original id after an awaited acquisition without driving the new view", async () => {
  const id = "saved-late-owner";
  const supported = "supported-neighbor";
  const { setVisible, path, before } = history(id);
  setVisible(false);
  for (const currentId of [id, supported])
    sessionStore.upsert({
      id: currentId,
      harness: "pi",
      agentType: "assistant",
    });
  const { connection, sent } = connect();
  await connection.handle({ type: "loadSession", id });
  let complete!: (session: InstanceType<typeof ClaudeSdkSession>) => void;
  const seam = () => Promise.reject(new Error("No provider call expected"));
  const stale = new ClaudeSdkSession(id, { seam, agentType: "assistant" });
  const other = new ClaudeSdkSession(supported, {
    seam,
    agentType: "assistant",
  });
  const bind = vi
    .spyOn(stale, "createRuntimeAdapter")
    .mockImplementation(failEffect);
  vi.spyOn(hub, "acquireById").mockImplementation((wanted) =>
    wanted === id
      ? new Promise((resolve) => {
          complete = resolve;
        })
      : Promise.resolve(other),
  );
  const send = connection.handle({
    type: "prompt",
    text: "original id",
    clientRequestId: "original",
  });
  setVisible(true);
  await connection.handle({ type: "loadSession", id: supported });
  complete(stale);
  await send;
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "error",
      failedPromptClientRequestId: "original",
      target: { type: "session", id },
      message: refusal,
    }),
  );
  expect(connection.viewingSessionId()).toBe(supported);
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(bind).not.toHaveBeenCalled();
  await connection.handle({ type: "setThinkingLevel", level: "high" });
  expect(other.nativeFacts().thinkingLevel).toBe("high");
  expect(sessionRuntime.get(supported)?.isDetached).toBe(false);
});
