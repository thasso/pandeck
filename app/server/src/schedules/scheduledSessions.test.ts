/**
 * The in-process start of a new-session occurrence (`startScheduledSession`,
 * plan §2b; AC18 IN1-IN6). The REAL schedule store, session store claim
 * (`claimScope` with its scheduled option), Project and Task stores, delivery
 * scheduler, scheduled prompts lane and canonical log. Labelled stand-ins:
 * - `createSession` registers a `FakeRuntimeDriver` under the id the harness
 *   would use (Claude: the supplied id; pi: a minted one) after the REAL
 *   scheduled claim; the engines' own creation is pinned in
 *   `harnesses/create.test.ts`;
 * - `resolveScheduledRuntime` answers per test; its real refusals and texts
 *   are pinned in `scheduledRuntime.test.ts`;
 * - the compaction window setter records its calls;
 * - an account's model list (`modelsForAccount`, `scheduledPromptSeams.ts`)
 *   and the fake driver's binding and account switch (`bindDriver`). The
 *   credential profiles, the turn door (`runtimePrompt.ts`), the account
 *   move and the pending runtime selection are real.
 *   pnpm --filter @assistant/server exec vitest run src/schedules/scheduledSessions.test.ts
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { SCHEDULE_INTERRUPTED_START_REASON } from "@assistant/shared/schedules";
import type {
  ScheduleNewSessionTarget,
  ScheduleRuntimeOverrides,
} from "@assistant/shared/schedules";
import * as hold from "../automaticTurnHold.ts";
import * as profiles from "../credentialProfiles.ts";
import { outgoing } from "../db/links.ts";
import { projectStore } from "../db/projectStore.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import type { NewSession } from "../harnesses/create.ts";
import { deleteProject, upsertProject } from "../projectRegistry.ts";
import * as sessionAccount from "../sessionAccount.ts";
import { setAccountMoveHostForTests } from "../sessionAccountMove.ts";
import * as compaction from "../sessionCompactionWindow.ts";
import {
  setPendingRuntimeHostForTests,
  setSessionPendingRuntime,
} from "../sessionPendingRuntime.ts";
import {
  archiveTask,
  createTask,
  deleteTask,
  readTask,
  updateTask,
} from "../tasks.ts";
import { claim, keyed, owed, row } from "../test/scheduledOccurrences.ts";
import {
  DEC1,
  DEC2,
  GRACE,
  cleanups,
  fixture,
  holdTurn,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import {
  drivers,
  offers,
  type LaneDriver,
} from "../test/scheduledPromptSeams.ts";
import { promptRuntimeSession } from "../session/runtimePrompt.ts";
import {
  forgetScheduledOpeningsForTests,
  openingsOwedInProcess,
} from "./scheduledOpenings.ts";
import {
  forgetScheduledAppendsForTests,
  recoverScheduledPromptsOnBoot,
  scheduledPromptHeader,
} from "./scheduledPrompts.ts";
import {
  ScheduledRuntimeRefusedError,
  type ScheduledRuntime,
} from "./scheduledRuntime.ts";
import {
  forgetScheduledStartsForTests,
  setScheduledSessionStepHookForTests,
  startScheduledSession,
} from "./scheduledSessions.ts";

const stand = vi.hoisted(() => ({
  created: [] as Array<{ spec: unknown; id: string }>,
  minted: 0,
  runtime: undefined as undefined | ((target: unknown) => unknown),
  /** Runs inside the creation await, after the claim registered the row. */
  duringCreate: undefined as undefined | (() => void),
}));

vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../session/runtimePrompt.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).runtimePromptMock(
    await load(),
  ),
);
vi.mock("../session/log/admittedUserEntry.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).readerMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);
vi.mock("../sessionCompactionWindow.ts", () => ({
  setSessionCompactionWindow: vi.fn(async (_id: string, tokens: number) => ({
    ok: true,
    tokens,
  })),
}));
vi.mock("../piSdk/models.ts", async (load) => ({
  ...(await load<typeof import("../piSdk/models.ts")>()),
  findModelForProfile: async (_profile: string, provider: string, id: string) =>
    ({ provider, id }) as never,
}));
vi.mock("./scheduledRuntime.ts", async (load) => {
  const real = await load<typeof import("./scheduledRuntime.ts")>();
  return {
    ...real,
    resolveScheduledRuntime: async (target: unknown) => {
      if (!stand.runtime) throw new Error("no runtime answer set");
      return stand.runtime(target);
    },
  };
});
vi.mock("../harnesses/create.ts", async (load) => {
  const real = await load<typeof import("../harnesses/create.ts")>();
  const { sessionStore: store } = await import("../db/sessionStore.ts");
  const lane = await import("../test/scheduledPromptLane.ts");
  return {
    ...real,
    createSession: async (spec: NewSession) => {
      const id =
        spec.harness === "claude-sdk"
          ? (spec.id ?? "missing-id")
          : `pi-minted-${++stand.minted}`;
      const model =
        spec.harness === "claude-sdk"
          ? { provider: "claude", id: spec.modelId }
          : spec.model;
      // The REAL scheduled claim, as both engines run it before registering.
      store.claimScope({
        id,
        harness: spec.harness,
        agentType: spec.agentType,
        ...(spec.scheduled
          ? {
              scheduled: {
                ...spec.scheduled,
                row: {
                  title: spec.title ?? "",
                  provider: model?.provider ?? "",
                  model: model?.id ?? "",
                  thinkingLevel: spec.thinkingLevel ?? "",
                  credentialProfileId: spec.credentialProfileId,
                },
              },
            }
          : {}),
      });
      stand.created.push({ spec, id });
      if (stand.duringCreate) {
        await Promise.resolve();
        stand.duringCreate();
      }
      return lane.seed(id) as never;
    },
  };
});

useScheduledLaneHooks();

let projectSeq = 0;
function project(): string {
  projectSeq += 1;
  const id = `sched-project-${projectSeq}`;
  upsertProject({
    id,
    name: `Scheduled ${projectSeq}`,
    key: `SP${projectSeq}`,
  });
  return id;
}

function runtime(
  harness: "pi" | "claude-sdk",
  extra: Partial<ScheduledRuntime> = {},
): ScheduledRuntime {
  return {
    agentType: "assistant",
    harness,
    provider: harness === "pi" ? "openai-compatible" : "claude",
    modelId: harness === "pi" ? "chosen" : "sonnet",
    thinkingLevel: harness === "pi" ? "off" : "low",
    credentialProfileId: "profile-scheduled",
    source: { model: "explicit", thinkingLevel: "explicit", account: "pinned" },
    ...extra,
  };
}

/** A claimed new-session occurrence at DEC1 (`once` unless repeating). */
function newSession(
  opts: {
    projectId?: string;
    taskId?: string;
    once?: boolean;
    runtime?: ScheduleRuntimeOverrides;
  } = {},
): ScheduleOccurrenceRecord {
  const target: ScheduleNewSessionTarget = {
    kind: "newSession",
    agentType: "assistant",
    projectId: opts.projectId ?? project(),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    runtime: opts.runtime ?? {
      provider: "openai-compatible",
      modelId: "chosen",
      thinkingLevel: "off",
    },
  };
  const created = scheduleStore.create(
    {
      name: "Roadmap update",
      prompt: "Update the roadmap",
      timing: opts.once
        ? { kind: "once", date: "2027-12-01", time: "09:00", timeZone: "UTC" }
        : { kind: "daily", time: "09:00", timeZone: "UTC" },
      target,
      createdBy: { kind: "user" },
    },
    DEC1 - 60_000,
  );
  return claim(created.id);
}

function linked(occurrenceId: string): string | undefined {
  return scheduleStore.linkedSessionForOccurrence(occurrenceId);
}

const CODEX = { provider: "openai-codex", id: "gpt-5.5" } as const;

/**
 * A real, enabled subscription account offering `CODEX` (its models list is
 * the `modelsForAccount` stand-in of `scheduledPromptSeams.ts`).
 */
function account(name: string): string {
  const p = profiles.createCredentialProfile({
    name,
    provider: "openai-codex",
  });
  writeFileSync(
    join(profiles.piAgentDir(p.id), "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "test-token",
        refresh: "test-refresh",
        expires: Date.now() + 86400_000,
      },
    }),
  );
  offers.set(p.id, { ...CODEX });
  cleanups.push(() => {
    profiles.setCredentialProfileEnabled(p.id, false);
  });
  return p.id;
}

/**
 * The fake driver of a created session, given the binding a real engine has:
 * its account and model, and an account switch that records where it went
 * (the engine's own switch is pinned in its store tests).
 */
function bindDriver(sessionId: string, profileId: string): string[] {
  const switched: string[] = [];
  const driver = drivers.get(sessionId)!;
  Object.assign(driver, {
    credentialProfileId: profileId,
    modelSelection: () => ({ model: { ...CODEX }, thinkingLevel: "off" }),
    switchAccount: async (next: string, admit: () => void) => {
      admit();
      switched.push(next);
      sessionStore.switchCredentialProfile(
        sessionId,
        driver.credentialProfileId!,
        next,
      );
      Object.assign(driver, { credentialProfileId: next });
    },
  });
  setAccountMoveHostForTests({ resident: async () => drivers.get(sessionId) });
  cleanups.push(() => setAccountMoveHostForTests(undefined));
  return switched;
}

/** Reset this file's stand-ins and the in-process start guard. */
function reset(): void {
  stand.created.length = 0;
  stand.runtime = undefined;
  stand.duringCreate = undefined;
  setScheduledSessionStepHookForTests(undefined);
  forgetScheduledStartsForTests();
  forgetScheduledOpeningsForTests();
  vi.mocked(compaction.setSessionCompactionWindow).mockClear();
}

describe("startScheduledSession: a new-session occurrence starts once, in this process", () => {
  for (const harness of ["pi", "claude-sdk"] as const) {
    it(`${harness}: resolves, creates a top-level session with the claim, initializes once, attaches and sends the opening`, async () => {
      reset();
      const f = fixture();
      const projectId = project();
      const task = createTask({
        title: "Roadmap",
        status: "todo",
        projectId,
        source: { createdBy: "user" },
      });
      stand.runtime = () => runtime(harness, { compactionWindow: 120_000 });
      const o = newSession({ projectId, taskId: task.id });
      await startScheduledSession(o);
      assert.equal(stand.created.length, 1);
      const { spec, id: S } = stand.created[0]!;
      const made = spec as NewSession;
      assert.equal(made.harness, harness);
      if (made.harness === "claude-sdk")
        assert.ok(made.id, "Claude: a supplied id");
      else assert.equal("id" in made, false, "pi mints its own id");
      assert.equal(made.title, "Roadmap update — Wed 1 Dec");
      assert.equal(made.worktree, undefined);
      assert.equal(made.cwd, undefined);
      assert.equal(made.credentialProfileId, "profile-scheduled");
      assert.deepEqual(made.promptEvidence, { projectId });
      // The row and link were committed by the claim; scope is the user's.
      assert.equal(sessionStore.get(S)?.scope, "user");
      assert.equal(linked(o.id), S);
      // Initialized once: Project pinned, Task edges and nudge, the window.
      assert.equal(projectStore.sessionProjectOf(S), projectId);
      const taskEdges = outgoing(
        { type: "task", id: task.id },
        "context",
      ).filter((e) => e.toId === S);
      assert.equal(taskEdges.length, 1);
      assert.equal(
        (taskEdges[0]?.metadata as { origin?: string } | undefined)?.origin,
        "task-start",
      );
      assert.equal(readTask(task.id)?.status, "doing");
      assert.deepEqual(
        vi.mocked(compaction.setSessionCompactionWindow).mock.calls,
        [[S, 120_000, { spawn: "definition" }]],
      );
      // Attached and sent: `started`, keyed once.
      await until(() => row(o.id).state === "started");
      assert.equal(row(o.id).sessionId, S);
      assert.equal(keyed(S, o.id).length, 1);
      assert.equal(scheduleStore.owesTarget(S, openingsOwedInProcess), false);
      // A second call is a no-op.
      await startScheduledSession(o);
      assert.equal(stand.created.length, 1);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 1);
    });
  }

  it("IN1 a permanent refusal on a once Schedule fails it and leaves nothing owed", async () => {
    for (const reason of [
      'Agent "roadmap" was not found.',
      "“Scheduled” is disabled.",
    ]) {
      reset();
      fixture();
      stand.runtime = () => {
        throw new ScheduledRuntimeRefusedError(reason);
      };
      const o = newSession({ once: true });
      await startScheduledSession(o);
      assert.equal(row(o.id).state, "failed");
      assert.equal(row(o.id).error, reason);
      assert.equal(row(o.id).sessionId, undefined);
      assert.equal(stand.created.length, 0);
      assert.equal(linked(o.id), undefined);
      assert.ok(scheduleStore.get(o.scheduleId)?.doneAtMs !== undefined);
    }
  });

  it("IN1 D3: a Project or Task gone before creation fails with its own reason and creates nothing", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    const gone = project();
    const o = newSession({ projectId: gone });
    deleteProject(gone);
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, `Project not found: ${gone}`);
    assert.equal(stand.created.length, 0);

    reset();
    stand.runtime = () => runtime("pi");
    const task = createTask({
      title: "Vanishing",
      status: "todo",
      source: { createdBy: "user" },
    });
    const t = newSession({ taskId: task.id });
    deleteTask(task.id);
    await startScheduledSession(t);
    assert.equal(row(t.id).state, "failed");
    assert.equal(row(t.id).error, `Task not found: ${task.id}`);
    assert.equal(stand.created.length, 0);
  });

  it("a resolved runtime whose definition turned developer, or names another persona, is refused before creation", async () => {
    reset();
    fixture();
    const agent = { name: "roadmap", persona: "developer" } as never;
    stand.runtime = () => runtime("pi", { agent });
    const o = newSession();
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "failed");
    assert.match(row(o.id).error ?? "", /can't start developer sessions/);
    assert.equal(stand.created.length, 0);
  });

  it("IN2 an initialization error fails the start as interrupted, once, with no retry", async () => {
    reset();
    const f = fixture();
    const task = createTask({
      title: "Link fails",
      status: "todo",
      source: { createdBy: "user" },
    });
    stand.runtime = () => runtime("pi");
    setScheduledSessionStepHookForTests((step) => {
      if (step === "init:task") throw new Error("task link failed");
    });
    const o = newSession({ taskId: task.id });
    await startScheduledSession(o);
    const S = stand.created[0]?.id;
    assert.ok(S);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, S);
    assert.ok(sessionStore.get(S), "the row is kept");
    assert.equal(linked(o.id), S, "and linked");
    assert.equal(openingsOwedInProcess.has(o.id), false);
    assert.equal(scheduleStore.owesTarget(S, openingsOwedInProcess), false);
    await startScheduledSession(o);
    assert.equal(stand.created.length, 1, "never a second session");
    await f.scheduler.wake(S);
    assert.equal(drivers.get(S)?.promptTexts.length, 0);
    assert.equal(keyed(S, o.id).length, 0);
  });

  it("IN3 D3: a Project or Task deleted during initialization fails with its own reason", async () => {
    for (const step of ["init:project", "init:task"] as const) {
      reset();
      const f = fixture();
      const projectId = project();
      const task = createTask({
        title: "Deleted",
        status: "todo",
        projectId,
        source: { createdBy: "user" },
      });
      stand.runtime = () => runtime("pi");
      setScheduledSessionStepHookForTests((at) => {
        if (at !== step) return;
        if (step === "init:project") deleteProject(projectId);
        else deleteTask(task.id);
      });
      const o = newSession({ projectId, taskId: task.id });
      await startScheduledSession(o);
      const S = stand.created[0]?.id;
      assert.ok(S);
      assert.equal(row(o.id).state, "failed");
      assert.equal(
        row(o.id).error,
        step === "init:project"
          ? `Project not found: ${projectId}`
          : `Task not found: ${task.id}`,
      );
      assert.equal(row(o.id).sessionId, S);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 0);
    }
  });

  // The owning deletes run while the compaction window applies, which awaits
  // the live engine; the setter is the labelled stand-in for that await.
  for (const harness of ["pi", "claude-sdk"] as const)
    for (const deleted of ["project", "task"] as const)
      it(`IN3 D3: a ${deleted} deleted while the limits apply fails with its own reason (${harness})`, async () => {
        const what = `${harness} ${deleted}`;
        reset();
        const f = fixture();
        const projectId = project();
        const task = createTask({
          title: "Deleted late",
          status: "todo",
          projectId,
          source: { createdBy: "user" },
        });
        stand.runtime = () => runtime(harness, { compactionWindow: 120_000 });
        vi.mocked(compaction.setSessionCompactionWindow).mockImplementationOnce(
          async (_id, tokens) => {
            await Promise.resolve();
            if (deleted === "project") deleteProject(projectId);
            else deleteTask(task.id);
            return { ok: true, tokens };
          },
        );
        const o = newSession({ projectId, taskId: task.id });
        await startScheduledSession(o);
        const S = stand.created[0]?.id;
        assert.ok(S, what);
        assert.equal(
          vi.mocked(compaction.setSessionCompactionWindow).mock.calls.length,
          1,
          `${what}: the deletion ran inside the limits await`,
        );
        // Terminal either way: a start that wrongly offered its opening ends
        // when the lane sends it.
        await until(() => row(o.id).state !== "claimed");
        assert.equal(row(o.id).state, "failed", what);
        assert.equal(
          row(o.id).error,
          deleted === "project"
            ? `Project not found: ${projectId}`
            : `Task not found: ${task.id}`,
          what,
        );
        assert.equal(row(o.id).sessionId, S, `${what}: the session is kept`);
        assert.ok(sessionStore.get(S), `${what}: its row is kept`);
        assert.equal(openingsOwedInProcess.has(o.id), false, what);
        await startScheduledSession(o);
        assert.equal(stand.created.length, 1, `${what}: no retry`);
        await f.scheduler.wake(S);
        assert.equal(drivers.get(S)?.promptTexts.length ?? 0, 0, what);
        assert.equal(keyed(S, o.id).length, 0, what);
      });

  // F005: deletions at every later await reach the opening's final
  // synchronous admission. Real stores, lane, scheduler, turn door and log;
  // each await is a labelled stand-in: creation (the `createSession`
  // stand-in, after the real claim), the lane's cold acquisition (the
  // fixture's `acquire`), and the turn door's entitlement check (the real
  // check, then the deletion, as R04 does).
  for (const at of ["create", "acquire", "door"] as const)
    for (const harness of ["pi", "claude-sdk"] as const)
      for (const deleted of ["project", "task"] as const)
        it(`IN3 D3: a ${deleted} deleted during the ${at} await fails the opening with its own reason (${harness})`, async () => {
          const what = `${at} ${harness} ${deleted}`;
          reset();
          const projectId = project();
          const task = createTask({
            title: "Deleted at an await",
            status: "todo",
            projectId,
            source: { createdBy: "user" },
          });
          const remove = () => {
            if (deleted === "project") deleteProject(projectId);
            else deleteTask(task.id);
          };
          let ran = 0;
          let parked: LaneDriver | undefined;
          const f = fixture({
            acquire: async (id) => {
              await Promise.resolve();
              if (at === "acquire" && parked && id === parked.sessionId) {
                remove();
                ran += 1;
                drivers.set(id, parked);
              }
              return drivers.get(id);
            },
          });
          stand.runtime = () => runtime(harness);
          if (at === "create")
            stand.duringCreate = () => {
              remove();
              ran += 1;
            };
          setScheduledSessionStepHookForTests((step) => {
            if (step !== "attached") return;
            const S = stand.created[0]!.id;
            if (at === "acquire") {
              // Not resident: the lane acquires it cold.
              parked = drivers.get(S);
              drivers.delete(S);
            }
            if (at === "door") {
              const real = sessionAccount.assertSessionModelEntitled;
              vi.spyOn(
                sessionAccount,
                "assertSessionModelEntitled",
              ).mockImplementationOnce(async (input) => {
                await real(input);
                remove();
                ran += 1;
              });
            }
          });
          const o = newSession({ projectId, taskId: task.id });
          await startScheduledSession(o);
          const S = stand.created[0]?.id;
          assert.ok(S, what);
          await until(() => row(o.id).state !== "claimed");
          assert.equal(ran, 1, `${what}: the deletion ran inside the await`);
          assert.equal(row(o.id).state, "failed", what);
          assert.equal(
            row(o.id).error,
            deleted === "project"
              ? `Project not found: ${projectId}`
              : `Task not found: ${task.id}`,
            what,
          );
          assert.equal(row(o.id).sessionId, S, `${what}: the session is kept`);
          assert.equal(linked(o.id), S, `${what}: and linked`);
          assert.ok(sessionStore.get(S), `${what}: its row is kept`);
          assert.equal(openingsOwedInProcess.has(o.id), false, what);
          await startScheduledSession(o);
          assert.equal(stand.created.length, 1, `${what}: no retry`);
          await f.scheduler.wake(S);
          assert.deepEqual(drivers.get(S)?.promptTexts ?? [], [], what);
          assert.equal(keyed(S, o.id).length, 0, what);
        });

  it("D3 a Task completed and archived at the opening's final admission still starts; an existing-session occurrence ignores D3", async () => {
    reset();
    const f = fixture();
    const projectId = project();
    const task = createTask({
      title: "Archived at the door",
      status: "todo",
      projectId,
      source: { createdBy: "user" },
    });
    stand.runtime = () => runtime("pi");
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      const real = sessionAccount.assertSessionModelEntitled;
      vi.spyOn(
        sessionAccount,
        "assertSessionModelEntitled",
      ).mockImplementationOnce(async (input) => {
        await real(input);
        updateTask(task.id, { status: "done" });
        archiveTask(task.id);
      });
    });
    const o = newSession({ projectId, taskId: task.id });
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    await until(() => row(o.id).state !== "claimed");
    assert.equal(row(o.id).state, "started");
    assert.equal(keyed(S, o.id).length, 1);
    // An existing-session occurrence into S: no D3, even with the Project gone.
    const existing = owed(S).occurrence;
    deleteProject(projectId);
    await f.scheduler.wake(S);
    await until(() => row(existing.id).state !== "claimed");
    assert.equal(row(existing.id).state, "delivered");
    assert.equal(keyed(S, existing.id).length, 1);
  });

  it("D3 a Task completed and archived while the limits apply still starts", async () => {
    reset();
    fixture();
    const projectId = project();
    const task = createTask({
      title: "Archived late",
      status: "todo",
      projectId,
      source: { createdBy: "user" },
    });
    stand.runtime = () => runtime("pi", { compactionWindow: 120_000 });
    vi.mocked(compaction.setSessionCompactionWindow).mockImplementationOnce(
      async (_id, tokens) => {
        await Promise.resolve();
        updateTask(task.id, { status: "done" });
        archiveTask(task.id);
        return { ok: true, tokens };
      },
    );
    const o = newSession({ projectId, taskId: task.id });
    await startScheduledSession(o);
    await until(() => row(o.id).state !== "claimed");
    const S = stand.created[0]!.id;
    assert.equal(row(o.id).state, "started");
    assert.equal(keyed(S, o.id).length, 1);
  });

  it("IN4 before admission, a running user turn holds the opening, which is sent once after it", async () => {
    reset();
    const f = fixture();
    stand.runtime = () => runtime("pi");
    let release: (() => void) | undefined;
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      const S = stand.created[0]!.id;
      const driver = drivers.get(S)!;
      release = holdTurn(driver);
      void promptRuntimeSession(driver, "U");
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    await until(() => drivers.get(S)!.isRunning);
    await f.scheduler.wake(S);
    assert.equal(row(o.id).state, "claimed");
    assert.equal(keyed(S, o.id).length, 0);
    release?.();
    await until(() => row(o.id).state === "started");
    assert.equal(keyed(S, o.id).length, 1);
  });

  it("IN5 killed after attach, before the append, the start fails as interrupted", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    const offered: string[] = [];
    setScheduledSessionStepHookForTests((step) => {
      if (step !== "attached") return;
      // A restart right here: this process's records are gone, then boot.
      forgetScheduledAppendsForTests();
      forgetScheduledOpeningsForTests();
      recoverScheduledPromptsOnBoot((id) => offered.push(id));
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.equal(row(o.id).sessionId, S);
    assert.deepEqual(offered, []);
    assert.equal(drivers.get(S)?.promptTexts.length, 0);
    assert.equal(keyed(S, o.id).length, 0);
  });

  it("IN6 a newer claim or a disable during the start ends it without an opening", async () => {
    for (const end of ["supersede", "disable"] as const) {
      reset();
      const f = fixture();
      stand.runtime = () => runtime("pi");
      let scheduleId = "";
      setScheduledSessionStepHookForTests((step) => {
        if (step !== "created") return;
        if (end === "supersede")
          assert.ok(scheduleStore.claimDue(scheduleId, DEC2, GRACE).claimed);
        else scheduleStore.setEnabled(scheduleId, false, DEC1, GRACE);
      });
      const o = newSession();
      scheduleId = o.scheduleId;
      await startScheduledSession(o);
      const S = stand.created[0]!.id;
      assert.equal(
        row(o.id).state,
        end === "supersede" ? "superseded" : "withdrawn",
      );
      assert.ok(sessionStore.get(S), "kept");
      assert.equal(linked(o.id), S, "and linked");
      assert.equal(openingsOwedInProcess.has(o.id), false);
      await f.scheduler.wake(S);
      assert.equal(keyed(S, o.id).length, 0);
      assert.equal(drivers.get(S)?.promptTexts.length, 0);
    }
  });

  it("a claim lost before creation creates nothing and settles nothing", async () => {
    reset();
    fixture();
    stand.runtime = () => runtime("pi");
    let scheduleId = "";
    setScheduledSessionStepHookForTests((step) => {
      if (step === "admit")
        scheduleStore.setEnabled(scheduleId, false, DEC1, GRACE);
    });
    const o = newSession();
    scheduleId = o.scheduleId;
    await startScheduledSession(o);
    assert.equal(row(o.id).state, "withdrawn");
    assert.equal(stand.created.length, 0);
    assert.equal(linked(o.id), undefined);
  });
});

describe("the opening of a new session: its context, its previous session, its account", () => {
  it("D7 carries the Project and Task context, and model-only the session the previous occurrence started", async () => {
    reset();
    fixture();
    const projectId = project();
    const task = createTask({
      title: "Weekly",
      status: "todo",
      projectId,
      source: { createdBy: "user" },
    });
    stand.runtime = () => runtime("pi");
    // Each created session's adapter takes attachments, as both engines do.
    setScheduledSessionStepHookForTests((at) => {
      if (at === "created")
        drivers.get(stand.created.at(-1)!.id)!.acceptsAttachments = true;
    });
    const first = newSession({ projectId, taskId: task.id });
    await startScheduledSession(first);
    const S1 = stand.created[0]!.id;
    await until(() => row(first.id).state === "started");
    const sent1 = drivers.get(S1)!;
    assert.equal(
      sent1.promptTexts[0]!.split("\n")[0],
      scheduledPromptHeader(first),
      "no earlier started occurrence: no previous-session link",
    );
    assert.ok((sent1.promptOptions[0]?.attachments?.length ?? 0) > 0);

    const second = claim(first.scheduleId, DEC2);
    assert.equal(second.previousSessionId, S1);
    await startScheduledSession(second);
    const S2 = stand.created[1]!.id;
    await until(() => row(second.id).state === "started");
    const sent2 = drivers.get(S2)!;
    assert.equal(
      sent2.promptTexts[0]!.split("\n")[0],
      `${scheduledPromptHeader(second)} · previous session pa://session/${S1}`,
    );
    assert.ok(sent2.promptTexts[0]!.endsWith("\n\nUpdate the roadmap"));
    assert.ok((sent2.promptOptions[0]?.attachments?.length ?? 0) > 0);
    // The durable opening is the clean prompt and its context attachments;
    // the header and the link are model-only.
    const [entry] = keyed(S2, second.id);
    assert.ok(entry);
    assert.deepEqual(
      entry.content.filter((block) => block.type === "text"),
      [{ type: "text", text: "Update the roadmap" }],
    );
    assert.ok(entry.content.some((block) => block.type !== "text"));
  });

  for (const when of ["after creation", "during the turn's last await"]) {
    it(`R04 a pinned account disabled ${when} fails the opening with its reason, before any append, never on the second eligible account`, async () => {
      reset();
      fixture();
      const pinned = account(`Pinned ${when}`);
      const second = account(`Second ${when}`);
      stand.runtime = () =>
        runtime("pi", {
          provider: CODEX.provider,
          modelId: CODEX.id,
          credentialProfileId: pinned,
        });
      let switched: string[] = [];
      setScheduledSessionStepHookForTests((at) => {
        const S = stand.created[0]?.id;
        if (at === "created") switched = bindDriver(S!, pinned);
        if (at !== "attached") return;
        if (when === "after creation")
          profiles.setCredentialProfileEnabled(pinned, false);
        else {
          // Stand-in for a disable that lands while the turn door awaits:
          // the real entitlement check runs, then the account is disabled.
          const real = sessionAccount.assertSessionModelEntitled;
          vi.spyOn(
            sessionAccount,
            "assertSessionModelEntitled",
          ).mockImplementation(async (input) => {
            await real(input);
            profiles.setCredentialProfileEnabled(pinned, false);
          });
        }
      });
      const o = newSession({
        runtime: {
          provider: CODEX.provider,
          modelId: CODEX.id,
          thinkingLevel: "off",
          credentialProfileId: pinned,
        },
      });
      await startScheduledSession(o);
      const S = stand.created[0]!.id;
      await until(() => row(o.id).state !== "claimed");
      assert.equal(row(o.id).state, "failed");
      assert.equal(
        row(o.id).error,
        `“Pinned ${when}” is disabled.`,
        "the pin check's own text",
      );
      assert.equal(row(o.id).sessionId, S);
      assert.deepEqual(switched, [], "never moved to the second account");
      assert.equal(sessionStore.get(S)?.credentialProfileId, pinned);
      assert.deepEqual(drivers.get(S)!.promptTexts, []);
      assert.equal(keyed(S, o.id).length, 0);
      assert.ok(second);
    });
  }

  it("R04 an Automatic opening whose account is disabled routes to the next eligible account on the same model", async () => {
    reset();
    fixture();
    const first = account("Automatic first");
    const next = account("Automatic next");
    stand.runtime = () =>
      runtime("pi", {
        provider: CODEX.provider,
        modelId: CODEX.id,
        credentialProfileId: first,
        source: {
          model: "explicit",
          thinkingLevel: "explicit",
          account: "automatic",
        },
      });
    let switched: string[] = [];
    setScheduledSessionStepHookForTests((at) => {
      const S = stand.created[0]?.id;
      if (at === "created") switched = bindDriver(S!, first);
      if (at === "attached") profiles.setCredentialProfileEnabled(first, false);
    });
    const o = newSession({
      runtime: {
        provider: CODEX.provider,
        modelId: CODEX.id,
        thinkingLevel: "off",
      },
    });
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    await until(() => row(o.id).state !== "claimed");
    assert.equal(row(o.id).state, "started", row(o.id).error);
    assert.deepEqual(switched, [next]);
    assert.equal(keyed(S, o.id).length, 1);
  });
});

describe("IN4 before admission: only a running turn and a Stop hold a new session's opening", () => {
  it("a Stop holds the opening, which Resume delivers once", async () => {
    reset();
    const f = fixture();
    stand.runtime = () => runtime("pi");
    setScheduledSessionStepHookForTests((at) => {
      if (at === "attached") hold.holdAutomaticTurns(stand.created[0]!.id);
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    cleanups.push(() => hold.deleteAutomaticTurnHold(S));
    await f.scheduler.wake(S);
    assert.equal(row(o.id).state, "claimed");
    assert.equal(keyed(S, o.id).length, 0);
    assert.ok(hold.resumeAutomaticTurns(S));
    await until(() => row(o.id).state === "started");
    await f.scheduler.wake(S);
    assert.equal(keyed(S, o.id).length, 1);
    assert.equal(drivers.get(S)!.promptTexts.length, 1);
  });

  it("an opening superseded while a Stop holds it is never sent after Resume", async () => {
    reset();
    const f = fixture();
    stand.runtime = () => runtime("pi");
    setScheduledSessionStepHookForTests((at) => {
      if (at === "attached") hold.holdAutomaticTurns(stand.created[0]!.id);
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    cleanups.push(() => hold.deleteAutomaticTurnHold(S));
    await f.scheduler.wake(S);
    claim(o.scheduleId, DEC2);
    assert.equal(row(o.id).state, "superseded");
    assert.equal(scheduleStore.owesTarget(S, openingsOwedInProcess), false);
    assert.ok(hold.resumeAutomaticTurns(S));
    await f.scheduler.wake(S);
    assert.deepEqual(drivers.get(S)!.promptTexts, []);
    assert.equal(keyed(S, o.id).length, 0);
  });

  it("a pending runtime selection that cannot apply fails the opening with its message; an existing-session occurrence keeps its hold", async () => {
    reset();
    const f = fixture();
    const pinned = account("Pending current");
    const chosen = account("Pending chosen");
    setPendingRuntimeHostForTests({
      stateChanged: async () => {},
      publishRows: async () => {},
      wake: () => {},
    });
    cleanups.push(() => setPendingRuntimeHostForTests(undefined));
    stand.runtime = () =>
      runtime("pi", {
        provider: CODEX.provider,
        modelId: CODEX.id,
        credentialProfileId: pinned,
      });
    const o = newSession({
      runtime: {
        provider: CODEX.provider,
        modelId: CODEX.id,
        thinkingLevel: "off",
        credentialProfileId: pinned,
      },
    });
    // A Stop keeps the opening back while the user picks a runtime that then
    // cannot apply; Resume offers it.
    setScheduledSessionStepHookForTests((at) => {
      const S = stand.created[0]?.id;
      if (at === "created") bindDriver(S!, pinned);
      if (at === "attached") hold.holdAutomaticTurns(S!);
    });
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    cleanups.push(() => hold.deleteAutomaticTurnHold(S));
    const existing = owed(S).occurrence;
    await setSessionPendingRuntime(
      S,
      { account: { kind: "account", id: chosen } },
      "user",
    );
    profiles.setCredentialProfileEnabled(chosen, false);
    assert.equal(row(o.id).state, "claimed");
    assert.ok(hold.resumeAutomaticTurns(S));
    await until(() => row(o.id).state !== "claimed");
    await f.scheduler.wake(S);
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).sessionId, S);
    assert.notEqual(row(o.id).error, SCHEDULE_INTERRUPTED_START_REASON);
    assert.ok(row(o.id).error);
    assert.equal(row(existing.id).state, "claimed", "existing: still a hold");
    assert.equal(keyed(S, o.id).length, 0);
    assert.deepEqual(drivers.get(S)!.promptTexts, []);
  });

  it("a session that cannot be acquired fails the opening with the acquisition reason; an existing-session occurrence stays owed", async () => {
    reset();
    const f = fixture();
    stand.runtime = () => runtime("pi");
    let existing: ScheduleOccurrenceRecord | undefined;
    setScheduledSessionStepHookForTests((at) => {
      if (at !== "attached") return;
      const S = stand.created[0]!.id;
      existing = owed(S).occurrence;
      // The session's harness no longer answers: acquisition returns nothing.
      drivers.delete(S);
    });
    const o = newSession();
    await startScheduledSession(o);
    const S = stand.created[0]!.id;
    await f.scheduler.wake(S);
    await until(() => row(o.id).state !== "claimed");
    assert.equal(row(o.id).state, "failed");
    assert.equal(row(o.id).error, "target session could not be resumed");
    assert.equal(row(o.id).sessionId, S);
    assert.equal(row(existing!.id).state, "claimed");
    assert.equal(keyed(S, o.id).length, 0);
  });
});
